import json
import os
import socket
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from unittest.mock import patch

from browzer import BrowzerError, connect


def frame(request_id, **fields):
    message = {"jsonrpc": "2.0", "id": request_id, **fields}
    return json.dumps(message, ensure_ascii=False).encode() + b"\n"


def welcome(n):
    return frame(1, result={"agentId": "a", "connectionId": f"c{n}", "resumeToken": f"r{n}"})


@contextmanager
def service(*connections):
    requests = []
    with (
        tempfile.TemporaryDirectory(dir="/tmp") as directory,
        socket.socket(socket.AF_UNIX) as listener,
    ):
        path = os.path.join(directory, "service.sock")
        listener.bind(path)
        listener.listen()
        listener.settimeout(5)

        def serve():
            for replies in connections:
                peer, _ = listener.accept()
                peer.settimeout(5)
                with peer, peer.makefile("rb") as reader:
                    for reply in replies:
                        requests.append(json.loads(reader.readline()))
                        parts = reply if isinstance(reply, tuple) else (reply,)
                        for part in parts:
                            peer.sendall(part)

        with ThreadPoolExecutor(max_workers=1) as pool:
            done = pool.submit(serve)
            yield path, requests
            done.result()


class ClientTests(unittest.TestCase):
    def test_agent_hello_and_call(self):
        session = {
            "id": "s",
            "task": {"id": "t", "agent": {"id": "a"}, "state": "running"},
            "identityId": None,
        }
        params = {"objective": "Read the coast survey", "localOrigins": ["http://127.0.0.1:8080"]}
        with service([welcome(1), frame(2, result=session)]) as (path, requests):
            with patch.dict(os.environ, BROWZER_SOCKET=path, BROWZER_CONTROL_TOKEN="unused"):
                with connect("reader") as client:
                    self.assertEqual(client.session_create(**params), session)
            client.close()
            with self.assertRaises(BrowzerError) as raised:
                client.status()
            self.assertEqual(raised.exception.code, "cancelled")
        self.assertEqual(requests, [
            {"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {"name": "reader"}},
            {"jsonrpc": "2.0", "id": 2, "method": "session_create", "params": params},
        ])

    def test_agent_surface(self):
        with service([welcome(1)]) as (path, _), connect("reader", path) as client:
            for name in (
                "approval_decide", "service_hold", "service_shutdown", "takeover",
                "grant_create", "events_subscribe", "call",
            ):
                self.assertFalse(hasattr(client, name), name)
            for name, allowed in json.loads(os.getenv("BROWZER_TEST_METHODS", "{}")).items():
                self.assertEqual(callable(getattr(client, name, None)), allowed, name)
        with self.assertRaises(TypeError):
            connect("reader", path, controlToken="unused")

    def test_error_details_and_next_request(self):
        data = {"code": "approval_required", "approvalId": "p", "message": "Confirm purchase"}
        error = {"code": -32000, "message": "approval_required", "data": data}
        pending = {"id": "p", "status": "pending", "expiresAt": 123}
        with service([welcome(1), frame(2, error=error), frame(3, result=pending)]) as (path, _):
            with connect("reader", path) as client:
                with self.assertRaises(BrowzerError) as raised:
                    client.action_run(tabId="t", generation=0, action={"kind": "click", "ref": "r1"})
                self.assertEqual(raised.exception.code, data["code"])
                self.assertEqual(raised.exception.message, data["message"])
                self.assertEqual(client.approval_status(approvalId=raised.exception.approvalId), pending)

    def test_shared_guidance(self):
        self.assertIn("approval_status", str(BrowzerError("approval_required")))
        self.assertIn("Do not retry", str(BrowzerError("permission_denied")))
        message = "Open Browzer to use your sign-ins, then try again."
        self.assertEqual(str(BrowzerError("mode_unavailable", message)), message)
        blocked = {"actionResult": None, "blockedOrigin": "https://example.com"}
        with service([welcome(1), frame(2, result=blocked)]) as (path, _), connect("reader", path) as client:
            self.assertEqual(client.action_run(tabId="t", generation=0, action={"kind": "reload"}), blocked)

    def test_error_without_custom_message(self):
        data = {"code": "busy", "capacity": {"resource": "sessions", "limit": 4}}
        error = {"code": -32000, "message": "busy", "data": data}
        with service([welcome(1), frame(2, error=error)]) as (path, _):
            with connect("reader", path) as client, self.assertRaises(BrowzerError) as raised:
                client.session_create()
        self.assertEqual(raised.exception.code, "busy")
        self.assertEqual(raised.exception.message, "busy")
        self.assertEqual(raised.exception.capacity, data["capacity"])

    def test_split_text_and_manual_handback(self):
        tab = {"id": "t", "ownership": {"generation": 2}}
        text = "Terns · " + "a" * 300_000
        reply = frame(2, result=text)
        cut = reply.index("·".encode()) + 1
        ownership = {"generation": 4, "controller": {"id": "a"}, "observers": []}
        replies = [
            welcome(1), (reply[:cut], reply[cut:]),
            frame(3, result=ownership), frame(4, result="Findings"),
        ]
        with service(replies) as (path, requests), connect("reader", path) as client:
            self.assertEqual(client.act(tab, "text"), text)
            tab["ownership"] = client.control_status(tabId="t")
            self.assertEqual(client.act(tab, "text", ref="r1"), "Findings")
        self.assertEqual(requests[1]["params"]["generation"], 2)
        self.assertEqual(requests[3]["method"], "action_run")
        self.assertEqual(requests[3]["params"], {
            "tabId": "t", "generation": 4, "action": {"kind": "text", "ref": "r1"},
        })

    def test_two_replies_in_one_write(self):
        # A duplicate hello reply must not satisfy the pending session_list request.
        pair = welcome(1) + frame(2, result=[])
        with service([welcome(1), pair]) as (path, requests), connect("reader", path) as client:
            self.assertEqual(client.session_list(), [])
        self.assertEqual(requests[1]["params"], {})

    def test_oversized_request_leaves_socket_usable(self):
        with service([welcome(1), frame(3, result=None)]) as (path, requests):
            with connect("reader", path) as client:
                with self.assertRaises(BrowzerError) as raised:
                    client.task_progress(taskId="t", message="鳥" * 350_000)
                self.assertEqual(raised.exception.code, "invalid_request")
                self.assertIsNone(client.task_progress(taskId="t", message="Reading the survey"))
        self.assertEqual([request["id"] for request in requests], [1, 3])

    def test_response_limit_excludes_newline(self):
        title = "Where the terns went at low tide"
        reply = frame(2, result=title)
        with service([welcome(1), reply, frame(3, result=title + "!")]) as (path, _):
            with connect("reader", path) as client, patch("browzer._MAX_RESPONSE", len(reply) - 1):
                tab = {"id": "t", "ownership": {"generation": 0}}
                self.assertEqual(client.act(tab, "text"), title)
                with self.assertRaises(BrowzerError) as raised:
                    client.act(tab, "text")
                self.assertEqual(raised.exception.code, "action_failed")

    def test_disconnect_before_newline(self):
        partial = frame(2, result=None).rstrip(b"\n")
        tab = {"tabId": "t", "generation": 0}
        cases = [
            ("status", {}, "cancelled"),
            ("tab_create", {"sessionId": "s"}, "action_failed"),
            ("action_run", {**tab, "action": {"kind": "text"}}, "action_failed"),
            ("action_run", {**tab, "action": {"kind": "drag", "from": "a", "to": "b"}}, "outcome_unknown"),
            ("action_run", {**tab, "action": {"kind": "click", "ref": "r1"}}, "outcome_unknown"),
        ]
        for method, params, code in cases:
            with self.subTest(code=code, method=method), service([welcome(1), partial]) as (path, _):
                with connect("reader", path) as client, self.assertRaises(BrowzerError) as raised:
                    getattr(client, method)(**params)
                self.assertEqual(raised.exception.code, code)

    def test_act_observation(self):
        tab = {"id": "cart", "ownership": {"generation": 3}}
        view = {"url": "http://127.0.0.1:8080", "title": "Cart", "text": "Saved",
                "truncated": False, "elements": []}
        seen = {"actionResult": None, "observation": view}
        missed = {"actionResult": None, "observation": None, "observationError": "timeout"}
        replies = [welcome(1), frame(2, result=seen), frame(3, result=missed)]
        with service(replies) as (path, requests), connect("reader", path) as client:
            self.assertEqual(client.act(tab, "fill", ref="field", value="Ada", observe="snapshot"), seen)
            self.assertEqual(client.act(tab, "submit", ref="send", observe="snapshot"), missed)
        for request, action in zip(requests[1:], [
            {"kind": "fill", "ref": "field", "value": "Ada"}, {"kind": "submit", "ref": "send"},
        ]):
            self.assertEqual(request["params"], {
                "tabId": "cart", "generation": 3, "observe": "snapshot", "action": action,
            })

    def test_table_list_and_single_page(self):
        tab = {"id": "orders", "ownership": {"generation": 3}}
        listing = {"tables": [{"ref": "xt1", "caption": "Orders", "total": 5}]}
        page = {"columns": ["Name"], "rows": [["…"]], "total": 5, "offset": 0,
                "truncated": True, "nextOffset": 1}
        replies = [welcome(1), frame(2, result=listing), frame(3, result=page), frame(4, result=page)]
        with service(replies) as (path, requests), connect("reader", path) as client:
            self.assertEqual(client.table(tab), listing)
            self.assertEqual(client.table(tab, "xt1"), page)
            self.assertEqual(client.table(tab, "xt1", offset=0), page)
        self.assertEqual([r["params"]["action"] for r in requests[1:]], [
            {"kind": "table"},
            {"kind": "table", "ref": "xt1"},
            {"kind": "table", "ref": "xt1", "offset": 0},
        ])

    def test_table_all_single_page(self):
        tab = {"id": "orders", "ownership": {"generation": 3}}
        page = {"columns": ["Name"], "rows": [["Ada"]], "total": 1, "offset": 0, "truncated": False}
        with service([welcome(1), frame(2, result=page)]) as (path, _), connect("reader", path) as client:
            self.assertEqual(client.table(tab, "xt1", all=True), page)

    def test_table_all_stops_without_cursor(self):
        tab = {"id": "orders", "ownership": {"generation": 3}}
        base = {"columns": ["Name"], "total": 7, "truncated": True}
        first = {**base, "offset": 2, "rows": [["Ada"], ["…"]], "nextOffset": 4}
        middle = {**base, "offset": 4, "rows": [["  B "]], "nextOffset": 6}
        blocked = {"actionResult": middle, "blockedOrigin": "https://other.test"}
        for truncated in (True, False):
            last = {**base, "offset": 6, "rows": [["Z"]], "truncated": truncated}
            replies = [welcome(1), frame(2, result=first), frame(3, result=blocked), frame(4, result=last)]
            with self.subTest(truncated=truncated), service(replies) as (path, requests):
                with connect("reader", path) as client:
                    self.assertEqual(client.table(tab, "xt1", offset=2, all=True), {
                        **last, "offset": 2, "rows": [["Ada"], ["…"], ["  B "], ["Z"]],
                    })
                self.assertEqual([r["params"] for r in requests[1:]], [
                    {"tabId": "orders", "generation": 3,
                     "action": {"kind": "table", "ref": "xt1", "offset": offset}}
                    for offset in (2, 4, 6)
                ])

    def test_table_all_leaves_cursor_after_100_pages(self):
        tab = {"id": "orders", "ownership": {"generation": 3}}
        base = {"columns": ["ID"], "total": 101, "truncated": True}
        rows = [[str(i)] for i in range(100)]
        replies = [welcome(1)] + [
            frame(i + 2, result={**base, "rows": [row], "offset": i, "nextOffset": i + 1})
            for i, row in enumerate(rows)
        ]
        with service(replies) as (path, requests), connect("reader", path) as client:
            self.assertEqual(client.table(tab, "xt1", all=True), {
                **base, "rows": rows, "offset": 0, "nextOffset": 100,
            })
        self.assertEqual(len(requests) - 1, 100)

        # A service error on page 100 must still reach the caller.
        error = {"code": -32000, "message": "stale_snapshot", "data": {"code": "stale_snapshot"}}
        replies[-1] = frame(101, error=error)
        with service(replies) as (path, _), connect("reader", path) as client:
            with self.assertRaises(BrowzerError) as raised:
                client.table(tab, "xt1", all=True)
            self.assertEqual(raised.exception.code, "stale_snapshot")

    def test_paste_ref_and_origins(self):
        tab = {"id": "orders", "ownership": {"generation": 3}}
        origins = {"sourceOrigin": "https://source.test", "targetOrigin": "https://target.test"}
        blocked = {"actionResult": origins, "blockedOrigin": "https://other.test"}
        error = {"code": -32000, "message": "approval_required",
                 "data": {"code": "approval_required", "approvalId": "review"}}
        replies = [welcome(1), frame(2, result=origins), frame(3, result=blocked), frame(4, error=error)]
        with service(replies) as (path, requests), connect("reader", path) as client:
            self.assertEqual(client.paste(tab, "field"), origins)
            self.assertEqual(client.paste(tab, "field"), {**origins, "blockedOrigin": "https://other.test"})
            with self.assertRaises(BrowzerError) as raised:
                client.paste(tab, "field")
            self.assertEqual(raised.exception.code, "approval_required")
            self.assertEqual(raised.exception.approvalId, "review")
        self.assertEqual([r["params"] for r in requests[1:]], [
            {"tabId": "orders", "generation": 3, "action": {"kind": "paste", "ref": "field"}},
        ] * 3)

    def test_snapshot_delta(self):
        from browzer import _Client
        from unittest.mock import Mock
        client = Mock()
        tab = {"id": "cart", "ownership": {"generation": 3}}
        _Client.act(client, tab, "snapshot", since="one")
        client.action_run.assert_called_with(tabId="cart", generation=3,
                                             action={"kind": "snapshot", "since": "one"})
        _Client.act(client, tab, "click", ref="add", observe="snapshot", since="two")
        client.action_run.assert_called_with(tabId="cart", generation=3, observe="snapshot",
                                             since="two", action={"kind": "click", "ref": "add"})

    def test_disconnected_submit(self):
        for options in ({}, {"observe": "snapshot"}):
            with service([welcome(1), b""]) as (path, _), connect("reader", path) as client:
                with self.assertRaises(BrowzerError) as raised:
                    client.action_run(tabId="t", generation=0, action={"kind": "submit", "ref": "r1"}, **options)
                self.assertEqual(raised.exception.code, "outcome_unknown")

    def test_reconnect_rotates_token_and_restarts_ids(self):
        with service([welcome(1)], [welcome(2)], [welcome(3)]) as (path, requests):
            first = connect("reader", path)
            first.close()
            with first.reconnect() as second, second.reconnect() as third:
                self.assertEqual(third.agentId, first.agentId)
                self.assertEqual(third.connectionId, "c3")
                self.assertEqual(third.resumeToken, "r3")
        for n, request in enumerate(requests[1:], 1):
            self.assertEqual(request, {
                "jsonrpc": "2.0", "id": 1, "method": "hello",
                "params": {"name": "reader", "resumeToken": f"r{n}"},
            })


@unittest.skipUnless(
    os.getenv("BROWZER_SOCKET") and os.getenv("BROWZER_TEST_ORIGIN"),
    "requires BROWZER_SOCKET and BROWZER_TEST_ORIGIN",
)
class IntegrationTests(unittest.TestCase):
    def test_article(self):
        origin = os.environ["BROWZER_TEST_ORIGIN"]
        with connect("reader") as client:
            session = client.session_create(objective="Read the coast survey", localOrigins=[origin])
            tab = client.tab_create(sessionId=session["id"])
            client.act(tab, "goto", url=origin + "/article")
            self.assertIn("Where the terns went at low tide", client.act(tab, "text"))
            client.task_complete(taskId=session["task"]["id"], result="Read the coast survey")
