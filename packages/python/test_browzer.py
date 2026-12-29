import json
import os
import socket
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from unittest.mock import patch

import browzer
from browzer import BrowzerError, _Client, connect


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
        self.assertIn('engine="headless"', browzer.__doc__)
        self.assertIn('client.status()["hostedAvailable"]', browzer.__doc__)
        self.assertIn('client.session_create(engine="hosted")', browzer.__doc__)
        with service([welcome(1)]) as (path, _), connect("reader", path) as client:
            for doc in (browzer.__doc__, client.act.__doc__):
                self.assertIn("30 seconds", doc)
                self.assertIn("wait_for_review=False", doc)
            self.assertRegex(client.session_create.__doc__, r"headless.*status.*hostedAvailable.*hosted")
            self.assertRegex(client.session_create.__doc__, r"prompt\(\).*popup tab per click.*Shared saves only same-origin HTTPS or blob downloads.*iframe.*viewport")
            self.assertIn("Only the owner can choose files. Use handoff_request with the file and destination, wait for handback via control_status, then verify with a fresh snapshot without retrying the control.", client.act.__doc__)
            self.assertRegex(client.act.__doc__, r"scroll\(x, y, ref\?\).*relative.*CSS pixels")
            self.assertRegex(client.diagnostics.__doc__, r"name, bytes, state .*in_progress.*completed.*cancelled.*downloadId")
            self.assertRegex(client.diagnostics.__doc__, r"Trust the download state.*network.*ERR_ABORTED")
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

    @patch("time.time_ns", return_value=1_000_000_000)
    def test_act_approved_repeats_unchanged(self, _clock):
        tab = {"id": "survey", "ownership": {"generation": 3}}
        error = {"data": {"code": "approval_required", "approvalId": "p"}}
        review = {"id": "p", "status": "approved", "expiresAt": 1001}
        view = {"id": "new", "text": "button Done [ref=r2]\n",
                "elements": [{"tag": "button", "label": "Done", "ref": "r2"}]}
        result = {"actionResult": None, "observation": view}
        for kind, fields in [
            ("click", {"ref": "send"}), ("submit", {"ref": "field"}),
            ("drag", {"from": "a", "to": "b"}), ("goto", {"url": "https://survey.test"}),
            ("fill", {"ref": "name", "value": "Ada"}), ("select", {"ref": "region", "value": "West"}),
        ]:
            replies = [welcome(1), frame(2, error=error), frame(3, result=review), frame(4, result=result)]
            with self.subTest(kind=kind), service(replies) as (path, requests):
                with connect("reader", path) as client:
                    self.assertEqual(client.act(tab, kind, observe="snapshot", since="old", **fields), result)
                    self.assertEqual(client.find(tab, name="Done"), "r2")
                params = {"tabId": "survey", "generation": 3, "observe": "snapshot", "since": "old",
                          "action": {"kind": kind, **fields}}
                self.assertEqual([(r["method"], r["params"]) for r in requests[1:]], [
                    ("action_run", params), ("approval_status", {"approvalId": "p", "waitMs": 30000}),
                    ("action_run", params),
                ])

    def test_act_review_stops_without_live_approval(self):
        tab = {"id": "survey", "ownership": {"generation": 3}}
        error = {"data": {"code": "approval_required", "approvalId": "p"}}
        expired = "The owner did not answer in time. The action was not performed. Do not retry."
        for status, reason, expires, hint in [
            ("denied", "rejected", 60000, "The owner refused. Do not retry."),
            ("denied", "expired", 999, expired),
            ("denied", "cancelled", 60000, "The request was withdrawn."),
            ("denied", None, 60000, "Approval was not granted. Do not retry."),
            ("consumed", None, 60000, "Already attempted. Verify the result. Do not retry."),
            ("pending", None, 60000, "approval_status(approvalId=error.approvalId, waitMs=30000)"),
            ("approved", None, 1000, expired),
            ("approved", None, 999, expired),
            ("unknown", None, 60000, "Approval was not granted. Do not retry."),
        ]:
            review = {"id": "p", "status": status, "expiresAt": expires}
            if reason:
                review["reason"] = reason
            replies = [welcome(1), frame(2, error=error), frame(3, result=review)]
            with self.subTest(status=status, reason=reason, expires=expires), service(replies) as (path, requests):
                with connect("reader", path) as client, patch("time.time_ns", return_value=1_000_000_000):
                    with self.assertRaises(BrowzerError) as raised:
                        client.act(tab, "goto", url="http://localhost:8080")
                exc = raised.exception
                self.assertEqual(exc.code, "approval_required" if status == "pending" else "permission_denied")
                self.assertEqual((exc.status, exc.approvalId, exc.reason), (status, "p", reason))
                self.assertIn(hint, str(exc))
                self.assertNotIn("localOrigins", str(exc))
                self.assertEqual([r["method"] for r in requests[1:]], ["action_run", "approval_status"])

    @patch("time.time_ns", return_value=1_000_000_000)
    def test_act_repeat_error_propagates(self, _clock):
        tab = {"id": "survey", "ownership": {"generation": 3}}
        error = {"data": {"code": "approval_required", "approvalId": "p"}}
        review = {"id": "p", "status": "approved", "expiresAt": 60000}
        again = {"code": "approval_required", "approvalId": "another", "message": "Review again"}
        replies = [welcome(1), frame(2, error=error), frame(3, result=review), frame(4, error={"data": again})]
        with service(replies) as (path, requests), connect("reader", path) as client:
            with self.assertRaises(BrowzerError) as raised:
                client.act(tab, "click", ref="send")
            self.assertEqual(vars(raised.exception), again)
        self.assertEqual([r["method"] for r in requests[1:]], ["action_run", "approval_status", "action_run"])

    def test_act_immediate_errors(self):
        tab = {"id": "survey", "ownership": {"generation": 3}}
        data = {"code": "approval_required", "approvalId": "p", "message": "Review needed"}
        for kind, options, detail in [
            ("click", {"ref": "send", "wait_for_review": False}, data),
            ("click", {"ref": "send"}, {"code": "approval_required", "message": "No ID"}),
            ("click", {"ref": "send"}, {**data, "approvalId": ""}),
            ("click", {"ref": "send"}, {**data, "code": "permission_denied"}),
            ("snapshot", {}, data), ("text", {}, data), ("table", {}, data), ("wait", {"text": "Done"}, data),
        ]:
            replies = [welcome(1), frame(2, error={"data": detail})]
            with self.subTest(kind=kind, detail=detail), service(replies) as (path, requests):
                with connect("reader", path) as client, self.assertRaises(BrowzerError) as raised:
                    client.act(tab, kind, **options)
                self.assertEqual(vars(raised.exception), detail)
                self.assertEqual([r["method"] for r in requests[1:]], ["action_run"])
                self.assertNotIn("wait_for_review", requests[1]["params"]["action"])

    def test_act_no_review(self):
        tab = {"id": "survey", "ownership": {"generation": 3}}
        with service([welcome(1), frame(2, result=None)]) as (path, requests), connect("reader", path) as client:
            self.assertIsNone(client.act(tab, "click", ref="next"))
        self.assertEqual([r["method"] for r in requests[1:]], ["action_run"])

    def test_shared_guidance(self):
        self.assertIn("approval_status", str(BrowzerError("approval_required")))
        self.assertIn("Do not retry", str(BrowzerError("permission_denied")))
        message = "This file type cannot be exported."
        self.assertEqual(str(BrowzerError("permission_denied", message)), message)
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

    def test_local_navigation_guidance(self):
        tab = {"id": "t", "ownership": {"generation": 0}}
        denied = "permission_denied"
        for url, code, origin in [
            ("http://user:pass@127.2.3.4:8080/path?secret#fragment", denied, "http://127.2.3.4:8080"),
            ("https://LOCALHOST:443/", denied, "https://localhost"),
            ("http://%6cocalhost:80/", denied, "http://localhost"),
            ("http://app.localhost.:3000/", denied, "http://app.localhost.:3000"),
            ("http://[::1]:8000/", denied, "http://[::1]:8000"),
            ("http://127.1/", denied, "http://127.0.0.1"),
            ("http://127.0.0.1.:80/", denied, "http://127.0.0.1"),
            ("https://127.example.org/", denied, None),
            ("https://notlocalhost/", denied, None),
            ("http://192.168.1.1/", denied, None),
            ("http://[::2]/", denied, None),
            ("http://[::ffff:127.0.0.1]/", denied, None),
            ("http://localhost/", "timeout", None),
        ]:
            data = {"code": code, "approvalId": "a"}
            if "secret" in url:
                data["message"] = "Stopped."
            with self.subTest(url=url), service([welcome(1), frame(2, error={"data": data})]) as (path, _):
                with connect("reader", path) as client, self.assertRaises(BrowzerError) as raised:
                    client.act(tab, "goto", url=url)
                error = raised.exception
                self.assertEqual((error.code, error.approvalId), (code, "a"))
                hint = (' For pages on this machine, start a private session with '
                        f'localOrigins=["{origin}"].') if origin else ""
                self.assertEqual(str(error), str(BrowzerError(**data)) + hint)
                self.assertEqual(error.message, str(error))
        origin = "http://127.0.0.1:8080"
        replies = [welcome(1), frame(2, result={"id": "s"}), frame(3, result=tab), frame(4, result=None)]
        with service(replies) as (path, requests), connect("reader", path) as client:
            session = client.session_create(localOrigins=[origin])
            created = client.tab_create(sessionId=session["id"])
            self.assertIsNone(client.act(created, "goto", url=origin + "/ok"))
        self.assertEqual(requests[1]["params"], {"localOrigins": [origin]})
        self.assertEqual(requests[-1]["params"]["action"], {"kind": "goto", "url": origin + "/ok"})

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

    def test_canvas_click(self):
        from unittest.mock import Mock
        client = Mock()
        tab = {"id": "drawing", "ownership": {"generation": 3}}
        _Client.act(client, tab, "click", ref="map", offset={"x": 80, "y": 60})
        client.action_run.assert_called_with(
            tabId="drawing", generation=3, action={"kind": "click", "ref": "map", "offset": {"x": 80, "y": 60}}
        )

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

    def test_find_snapshot_labels_and_roles(self):
        tab = {"id": "form", "ownership": {"generation": 1}}
        elements = [
            {"tag": tag, "label": label, "ref": ref, "testId": None}
            for tag, label, ref in [("label", "Name", "l"), ("input", "Name", "a"),
                                    ("button", "Save", "b"), ("button", "Save draft", "c")]
        ]
        view = {"id": "one", "elements": elements,
                "text": "label Name [ref=l]\n  textbox Name [ref=a]\nbutton Save [ref=b]\nbutton Save draft [ref=c]\n"}
        label = {**view, "id": "two", "elements": elements[:1], "text": "label Name [ref=l]\n"}
        replies = [welcome(1), frame(2, result=view), frame(3, result=None), frame(4, result=label)]
        with service(replies) as (path, _), connect("reader", path) as client:
            with self.assertRaisesRegex(BrowzerError, "snapshot"):
                client.find(tab)
            client.act(tab, "snapshot")
            client.act(tab, "click", ref="a")
            self.assertEqual(client.find(tab, name="Name"), "a")
            self.assertEqual(client.find(tab, role="label"), "l")
            self.assertEqual(client.find(tab, role="textbox", text="ame"), "a")
            self.assertEqual(client.find(tab, role="input"), "a")
            self.assertEqual(client.find(tab, name="Save"), "b")
            near = 'button "Save" [b], button "Save draft" [c]'
            with self.assertRaises(BrowzerError) as error:
                client.find(tab, role="button", name="save")
            self.assertEqual(error.exception.code, "element_not_found")
            self.assertEqual(str(error.exception),
                             'No match for {"role":"button","name":"save"}. Near matches: ' + near)
            with self.assertRaises(BrowzerError) as error:
                client.find(tab, text="Save")
            self.assertEqual(error.exception.code, "invalid_request")
            self.assertEqual(str(error.exception), 'Ambiguous {"text":"Save"}. Near matches: ' + near)
            with self.assertRaisesRegex(BrowzerError, r'Near matches: label "Name" \[l\]'):
                client.find(tab, role="link")
            client.act(tab, "snapshot")
            self.assertEqual(client.find(tab, name="Name"), "l")

    def test_delta_and_observe_refresh_refs(self):
        tab = {"id": "form", "ownership": {"generation": 1}}

        def sample(ref, status):
            return {"id": ref, "title": "Form", "url": "https://example.test", "truncated": False,
                    "text": f"text [ref=page]\ntext {status}\n  textbox Name [ref={ref}]\n",
                    "elements": [{"tag": "input", "label": "Name", "ref": ref, "testId": None}]}

        first, second, third = sample("a", "Pending"), sample("b", "Ready"), sample("c", "Done")
        change = {**second, "prefix": 1, "suffix": 1, "lines": ["text Ready"], "refLines": [2]}
        del change["text"]
        observed = {"actionResult": None, "observation": {
            **change, "id": "c", "elements": third["elements"], "suffix": 0,
            "lines": ["text Done", "  textbox Name"]}}
        missed = {"actionResult": None, "observation": None, "observationError": "timeout"}
        blocked = {"actionResult": observed, "blockedOrigin": "https://other.test"}
        replies = [welcome(1)] + [frame(i, result=r) for i, r in enumerate(
            [first, change, blocked, missed, change], 2)]
        with service(replies) as (path, requests), connect("reader", path) as client:
            self.assertEqual(client.act(tab, "snapshot", delta=True), first)
            self.assertEqual(client.act(tab, "snapshot", delta=True), second)
            self.assertEqual(client.find(tab, role="textbox"), "b")
            result = client.act(tab, "fill", ref="b", value="Ada", observe="snapshot", delta=True)
            self.assertEqual(result, {**blocked, "actionResult": {**observed, "observation": third}})
            self.assertEqual(client.find(tab, role="textbox"), "c")
            self.assertEqual(client.act(tab, "click", ref="c", observe="snapshot", delta=True), missed)
            with self.assertRaisesRegex(BrowzerError, "snapshot"):
                client.find(tab)
            with self.assertRaisesRegex(BrowzerError, "invalid_request"):
                client.act(tab, "snapshot", delta=True)
        params = [r["params"] for r in requests[1:]]
        self.assertEqual(params[0]["action"], {"kind": "snapshot"})
        self.assertEqual(params[1]["action"], {"kind": "snapshot", "since": "a"})
        self.assertEqual([p.get("since") for p in params], [None, None, "b", "c", None])
        self.assertNotIn("since", params[4]["action"])

    def test_snapshot_baselines_by_tab(self):
        a = {"id": "a", "ownership": {"generation": 0}}
        b = {**a, "id": "b"}
        first = {"id": "one", "text": "text Start\n", "elements": [], "truncated": True}
        full = {**first, "id": "two", "text": "text Done\n", "truncated": False}
        raw = {"id": "three", "elements": [], "prefix": 1, "suffix": 0, "lines": [], "refLines": []}
        seen = {"actionResult": None, "observation": full}
        replies = [welcome(1)] + [frame(i, result=r) for i, r in enumerate(
            [first, seen, full, None, first, None, first, full, raw], 2)]
        with service(replies) as (path, requests), connect("reader", path) as client:
            client.act(a, "snapshot")
            client.act(b, "goto", url="https://example.test", observe="snapshot", delta=True)
            self.assertEqual(client.act(a, "snapshot", delta=True), full)
            client.act(a, "goto", url="https://example.test")
            client.act(a, "snapshot", delta=True)
            client.tab_close(tabId="a")
            client.act(a, "snapshot", delta=True)
            client.act(b, "snapshot", delta=True)
            self.assertEqual(client.act(b, "snapshot", since="manual", delta=True), raw)
            with self.assertRaisesRegex(BrowzerError, "snapshot"):
                client.find(b)
            with self.assertRaisesRegex(BrowzerError, "Near matches: none"):
                client.find(a)
        with self.assertRaisesRegex(BrowzerError, "snapshot"):
            client.find(a)
        self.assertEqual([r["params"]["action"].get("since") for r in requests
                          if r["method"] == "action_run"],
                         [None, None, "one", None, None, None, "two", "manual"])

    def test_stale_snapshot_no_retry_and_empty_delta(self):
        tab = {"id": "a", "ownership": {"generation": 1}}
        view = {"id": "one", "text": "text Loading\n", "elements": []}
        empty = {"id": "two", "elements": [], "prefix": 0, "suffix": 0, "lines": [], "refLines": []}
        error = {"code": -32000, "message": "stale_snapshot", "data": {"code": "stale_snapshot"}}
        replies = [welcome(1), frame(2, result=view), frame(3, error=error), frame(4, result=empty),
                   frame(5, result=view), b""]
        with service(replies) as (path, requests), connect("reader", path) as client:
            client.act(tab, "snapshot")
            with self.assertRaisesRegex(BrowzerError, "stale_snapshot"):
                client.act(tab, "snapshot", delta=True)
            self.assertEqual(client.act(tab, "snapshot", delta=True)["text"], "")
            client.act(tab, "snapshot")
            with self.assertRaisesRegex(BrowzerError, "action_failed"):
                client.act(tab, "snapshot")
            with self.assertRaisesRegex(BrowzerError, "snapshot"):
                client.find(tab)
        self.assertEqual([r["params"]["action"].get("since") for r in requests[1:]],
                         [None, "one", "one", None, None])

    def test_disconnected_submit(self):
        for options in ({}, {"observe": "snapshot"}):
            with service([welcome(1), b""]) as (path, _), connect("reader", path) as client:
                with self.assertRaises(BrowzerError) as raised:
                    client.action_run(tabId="t", generation=0, action={"kind": "submit", "ref": "r1"}, **options)
                self.assertEqual(raised.exception.code, "outcome_unknown")

    def test_resume_from_saved_token(self):
        session = {"task": {"state": "running"}}
        with service([welcome(2), frame(2, result=session), frame(3, result=[])]) as (path, requests):
            with connect("reader", path, resume_token="r1") as client:
                self.assertEqual(client.session_resume(sessionId="s"), session)
                self.assertEqual(client.tab_list(sessionId="s"), [])
        self.assertEqual(requests[0]["params"], {"name": "reader", "resumeToken": "r1"})
        self.assertEqual([r["method"] for r in requests], ["hello", "session_resume", "tab_list"])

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
