"""Synchronous client for Browzer's local agent service.

client.act waits up to 30 seconds for owner review on goto, click, submit,
drag, fill and select. If approved before expiry, it repeats the same action once.
Pass wait_for_review=False to get approval_required immediately.
Raw operations such as action_run and download_export never wait for review.

Example for a local survey with a results table and a form. List each local
origin (scheme, host and nondefault port, no path) when creating the session.
The objective and final result each have a 120-character limit.

    from browzer import connect
    origin = "http://127.0.0.1:8080"
    with connect("reader") as client:
        session = client.session_create(objective="Submit the survey", localOrigins=[origin])
        try:
            tab = client.tab_create(sessionId=session["id"])  # Blank tab
            page = client.act(tab, "goto", url=origin + "/survey", observe="snapshot")
            view = page["observation"] or client.act(tab, "snapshot")
            print(view["title"], view["text"], client.act(tab, "text"))
            for table in client.table(tab)["tables"]:
                data = client.table(tab, table["ref"], all=True)
                print(data["columns"], data["rows"])

            client.act(tab, "snapshot")  # find uses the latest snapshot's refs
            client.act(tab, "fill", ref=client.find(tab, name="Name"), value="Ada", observe="snapshot")
            client.act(tab, "select", ref=client.find(tab, name="Region"), value="West", observe="snapshot")
            client.act(tab, "click", ref=client.find(tab, name="Send"), observe="snapshot")
            if not client.act(tab, "wait", text="Survey received")["met"]:
                raise RuntimeError("Submission unconfirmed")
        except Exception:
            client.session_close(sessionId=session["id"])  # Cancel unfinished work
            raise
        else:
            client.task_complete(taskId=session["task"]["id"], result="Survey received")

Sessions default to private with engine="headless". If client.status()["hostedAvailable"]
is true, use client.session_create(engine="hosted") to run in the Browzer app.

For a saved sign-in use
client.session_create(mode="profile", profile="Travel") with a name or ID
from client.profile_list(). Modes never grant site access or action permissions.

mode="shared" asks the owner for each HTTPS site per session. Without
the Browzer app it raises BrowzerError with code "mode_unavailable".
Shared sessions exclude localOrigins. On shared navigation, approval_required
can mean the owner must allow the site. For a blocked frame or redirect,
use goto on blockedOrigin from the reply or error to request access.
When handling review yourself, remember that an approvalId may belong to
another tab. While pending, leave the reviewed tab alone and only use
snapshot, text, table or wait with text on other tabs.
If approved, retry the reviewed action unchanged once before starting
another consequential action. For an export, include approvalId.
On denied, do not retry. A rejected review means the owner refused. An expired
review means the owner did not answer in time. A request can also be cancelled.
If reason is absent, do not guess. On consumed or permission_denied, do not
retry. Verify consumed actions before reporting success.

Save a report from a fresh private tab with a Download link, before task_complete.
Allowed types are pdf, txt, csv, json, xml, md, png, jpg, jpeg, gif, webp, zip,
docx, xlsx and pptx.

    from browzer import BrowzerError
    from time import sleep, time_ns
    client.act(tab, "snapshot")
    client.act(tab, "click", ref=client.find(tab, name="Download"))
    for _ in range(120):
        files = client.diagnostics(tabId=tab["id"]).get("downloads", [])
        if files and files[0]["state"] == "completed":
            break
        sleep(0.25)
    else:
        raise TimeoutError("Download did not complete")
    request = dict(tabId=tab["id"], generation=tab["ownership"]["generation"],
                   downloadId=files[0]["downloadId"])
    try:
        saved = client.download_export(**request)
    except BrowzerError as error:
        if error.code != "approval_required":
            raise
        review = client.approval_status(approvalId=error.approvalId, waitMs=30000)
        if review["status"] != "approved" or review["expiresAt"] <= time_ns() // 1_000_000:
            raise
        saved = client.download_export(**request, approvalId=error.approvalId)
    print(saved["path"])

To continue in a second process, securely pass client.resumeToken, session["id"]
and the socket path before disconnecting. Reconnect within 30 seconds with
connect(..., resume_token=...). For a session paused by disconnect, resume it
and refresh tab ownership before acting.

    with connect("reader", socket_path, resume_token=saved_token) as client:
        session = client.session_resume(sessionId=session_id)
        if session["task"]["state"] != "running":
            raise RuntimeError(session["task"]["state"])
        tabs = client.tab_list(sessionId=session_id)

A ? marks an optional keyword parameter in method and action docs.
"""

import json
import os
import re
import socket
import time
from ipaddress import IPv6Address
from time import monotonic
from urllib.parse import unquote, urlsplit


_OPERATIONS = {
    "profile_list": "() -> list of profile IDs and names",
    "session_create": (
        "(engine?, mode?, profile?, objective?, identityId?, identity?, localOrigins?, viewport?, dialogs?)"
        ' -> session with id, task and engine. Private sessions default to engine="headless". '
        'Check client.status()["hostedAvailable"] before requesting engine="hosted". '
        'Hosted requires dialogs="dismiss" and no profile or identity. prompt() throws. '
        'One popup tab per click. Shared saves only same-origin HTTPS or blob downloads. No iframe clicks or fills. '
        'Screenshots must fit the viewport.'
    ),
    "session_status": "(sessionId) -> session with task state",
    "session_list": "() -> list of live sessions",
    "session_pause": "(sessionId) -> paused session",
    "session_resume": "(sessionId) -> resumed session",
    "session_close": "(sessionId) -> None, cancels unfinished work",
    "tab_create": "(sessionId) -> blank tab with id and ownership",
    "tab_list": "(sessionId, details?) -> list of tabs",
    "tab_close": "(tabId) -> None",
    "diagnostics": (
        "(tabId) -> console, errors, network and downloads. Shared sessions show download records only. "
        "downloads entries include name, bytes, state (in_progress, completed or cancelled) and downloadId when completed. "
        "Trust the download state even if network shows the request as aborted (net::ERR_ABORTED). "
        "Poll diagnostics while in_progress. Use downloadId for download_export only when completed."
    ),
    "download_export": "(tabId, generation, downloadId, approvalId?) -> path, name and bytes",
    "action_run": "(tabId, generation, action, since?, observe?) -> action result, see act",
    "approval_request": "(sessionId) -> pending approvalId",
    "approval_status": "(approvalId, waitMs?) -> id, status, expiresAt and optional reason",
    "handoff_request": "(tabId, reason, suggestedFile?) -> None. For uploads give the destination in reason and one filename without a path. The owner chooses a folder and confirms sharing.",
    "control_status": "(tabId, afterGeneration?, waitMs?) -> ownership with controller and generation",
    "task_progress": "(taskId, message) -> None",
    "task_complete": "(taskId, result?) -> None, records verified success and closes the session",
    "status": "() -> service health, limits and counts",
    "stop_task": "(taskId) -> None",
    "stop_all": "() -> None",
}
_MAX_REQUEST = 1024 * 1024
_MAX_RESPONSE = 16 * _MAX_REQUEST
_MAX_TABLE_PAGES = 100


class BrowzerError(Exception):
    """On emergency_stopped or pending_verification, do not retry. Tell your user."""

    def __init__(self, code, message=None, **details):
        self.code = code
        if code == "approval_required" and not message:
            message = "Check approval_status with approvalId. If approved, retry the reviewed action once unchanged."
        if code == "permission_denied" and not message:
            message = "Permission was not granted. Do not retry."
        self.message = message or code
        self.__dict__.update(details)
        super().__init__(self.message)


def _local_origin(url):
    """Mirror the CLI's local host check without exposing credentials or page paths."""
    try:
        parsed = urlsplit(url.replace("\\", "/"))
        host = unquote(parsed.hostname or "").lower()
        if ":" in host:
            if str(IPv6Address(host)) != "::1":
                return None
            host = "[::1]"
        elif host.removesuffix(".").rsplit(".", 1)[-1] != "localhost":
            host = socket.inet_ntoa(socket.inet_aton(host.removesuffix(".")))
            if not host.startswith("127."):
                return None
        port = parsed.port
        suffix = "" if port in (None, {"http": 80, "https": 443}[parsed.scheme]) else f":{port}"
        return f"{parsed.scheme}://{host}{suffix}"
    except (OSError, ValueError, KeyError):
        return None


def connect(name, socket_path=None, resume_token=None):
    """Open one agent connection. Use one client per concurrent worker."""
    if socket_path is None:
        socket_path = os.getenv("BROWZER_SOCKET", os.path.expanduser("~/.browzer/service.sock"))
    return _Client(name, os.fspath(socket_path), resume_token)


def _restore(view, previous):
    """Expand a snapshot delta in the reply, keeping page-authored markers intact."""
    if "text" in view:
        return
    if previous is None:
        raise BrowzerError("invalid_request")
    refs = {e["ref"] for e in previous["elements"]}
    base = previous["text"][:-1].split("\n")
    for i, line in enumerate(base):
        marker = re.search(r" \[ref=([^\]]+)\]$", line)
        if marker and marker[1] in refs:
            base[i] = line[:marker.start()]
    lines = base[:view.pop("prefix")] + view.pop("lines") + base[len(base) - view.pop("suffix"):]
    for index, element in zip(view.pop("refLines"), view["elements"]):
        lines[index] += f' [ref={element["ref"]}]'
    view["text"] = "\n".join(lines) + "\n" if lines else ""


class _Client:
    def __init__(self, name, path, resume_token=None):
        self._name = name
        self._path = path
        self._sequence = 0
        self._snapshots = {}
        self._buffer = bytearray()
        self._socket = socket.socket(socket.AF_UNIX)
        try:
            self._socket.settimeout(5)
            self._socket.connect(path)
            hello = {"name": name}
            if resume_token is not None:
                hello["resumeToken"] = resume_token
            info = self._call("hello", hello)
            self.agentId = info["agentId"]
            self.connectionId = info["connectionId"]
            self.resumeToken = info["resumeToken"]
        except (OSError, KeyError, TypeError) as exc:
            self._socket.close()
            raise BrowzerError("cancelled") from exc
        except BaseException:
            self._socket.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()

    def close(self):
        self._snapshots.clear()
        if self._socket.fileno() == -1:
            return
        # The service makes the resume token available when it observes disconnect.
        try:
            self._socket.shutdown(socket.SHUT_WR)
            self._socket.settimeout(5)
            self._socket.recv(1)
        except OSError:
            pass
        finally:
            self._socket.close()

    def reconnect(self):
        """Return a new client. Call session_resume explicitly for paused sessions."""
        self.close()
        return _Client(self._name, self._path, self.resumeToken)

    def _wait_for_review(self, approval_id):
        review = self.approval_status(approvalId=approval_id, waitMs=30000)
        status, reason = review["status"], review.get("reason")
        if status == "approved" and review["expiresAt"] > time.time_ns() // 1_000_000:
            return
        code = "permission_denied"
        if status == "pending":
            code = "approval_required"
            message = ("The action has not run. Leave the reviewed tab alone. Check "
                       "client.approval_status(approvalId=error.approvalId, waitMs=30000). "
                       "If approved, repeat the reviewed action once unchanged.")
        elif status == "consumed":
            message = "Already attempted. Verify the result. Do not retry."
        elif status == "approved" or reason == "expired":
            message = "The owner did not answer in time. The action was not performed. Do not retry."
        elif reason == "rejected":
            message = "The owner refused. Do not retry."
        elif reason == "cancelled":
            message = "The request was withdrawn."
        else:
            message = "Approval was not granted. Do not retry."
        raise BrowzerError(code, message, approvalId=approval_id, status=status, reason=reason)

    def act(self, tab, kind, *, observe=None, since=None, delta=False, wait_for_review=True, **fields):
        """Pass the kind as a string and fields by keyword (? means optional).
        goto, click, submit, drag, fill and select wait up to 30 seconds for owner
        review and retry once unchanged if approved before expiry. Pass
        wait_for_review=False to get approval_required immediately. If review
        times out or fails, check the error's status, reason and approvalId.

        goto(url) -> None
        back() -> None
        forward() -> None
        reload() -> None
        wait(ms) -> None
        wait(text, absent?, timeoutMs?) -> {"met": bool}, False on timeout
        snapshot(since?, ref?) -> id, url, title, text, elements and truncated
        text(ref?, offset?) -> visible text as a string
        table(ref?, offset?) -> tables or columns and rows, see table()
        click(ref, offset?) -> None. Only canvas clicks accept offset={"x": 80, "y": 60} in CSS pixels from the padding box’s top-left.
        hover(ref) -> None
        paste(ref) -> sourceOrigin and targetOrigin
        drag(from, to) -> None, pass **{"from": start, "to": end}
        submit(ref) -> None
        fill(ref, value) -> None
        select(ref, value) -> None, use the option label or value
        scroll(x, y, ref?) -> None, relative CSS pixels on the page or element (positive x right, y down)
        screenshot(ref?, fullPage?, width?, height?) -> base64 PNG in result["base64"]

        Only the owner can choose files. Use handoff_request with the file and destination, wait for handback via control_status, then verify with a fresh snapshot without retrying the control.
        Snapshots omit typed values. text(ref) reads visible text, not a text box's value.
        Check page text that repeats it or use screenshot(ref=...) on a visible field.
        Screenshots are blocked while private fields are populated.
        Even right after your own fill, a field can show
        invalid:missing (required), invalid:format (type or pattern mismatch),
        invalid:range (length, bounds or step) or invalid:other (another validation error).
        Each snapshot replaces the refs. For actions returning None (except wait),
        observe="snapshot" returns actionResult and an immediate observation.
        The page may still be updating, so confirm with another snapshot or wait for
        known text with client.act(tab, "wait", text="Survey received").
        Never repeat a consequential action to check its outcome.
        With snapshot or observe, delta=True requests changed lines and returns full text.
        Pass since=previous["id"] instead to receive the raw reply.
        If observation is None, the action completed. Retry only the read.
        After handback, set tab["ownership"] = client.control_status(tabId=tab["id"]).
        """
        tab_id = tab["id"]
        reading = kind == "snapshot" or observe == "snapshot"
        previous = self._snapshots.get(tab_id)
        manual = since is not None
        if reading and delta and not manual and previous:
            since = previous.get("id")
        if since is not None and kind == "snapshot":
            fields["since"] = since
        request = dict(
            tabId=tab_id,
            generation=tab["ownership"]["generation"],
            action={"kind": kind, **fields},
            **({"since": since} if since is not None and kind != "snapshot" else {}),
            **({"observe": observe} if observe is not None else {}),
        )
        try:
            result = self.action_run(**request)
        except BrowzerError as error:
            if kind == "goto" and error.code == "permission_denied":
                origin = _local_origin(fields.get("url", ""))
                if origin:
                    error.message += (' For pages on this machine, start a private session with '
                                      f'localOrigins=[{json.dumps(origin)}].')
                    error.args = (error.message,)
            if (not wait_for_review or kind not in ("goto", "click", "submit", "drag", "fill", "select")
                    or error.code != "approval_required" or not getattr(error, "approvalId", None)):
                raise
            self._wait_for_review(error.approvalId)
            result = self.action_run(**request)
        if reading and isinstance(result, dict):
            value = result["actionResult"] if "blockedOrigin" in result else result
            view = value if kind == "snapshot" else value["observation"]
            if view is None or (manual and "text" not in view):
                self._snapshots.pop(tab_id, None)
            else:
                _restore(view, previous)
                self._snapshots[tab_id] = view
        elif kind in ("goto", "back", "forward", "reload"):
            self._snapshots.pop(tab_id, None)
        return result

    def find(self, tab, *, role=None, name=None, text=None):
        """Return a unique ref from the latest snapshot. Name is exact, text is a substring.

        An ambiguous match raises BrowzerError with near matches. If a link and a
        heading share a name, use client.find(tab, role="link", name="Findings").
        """
        view = self._snapshots.get(tab["id"])
        if view is None:
            raise BrowzerError("invalid_request", 'Call client.act(tab, "snapshot") before client.find()')
        elements = view["elements"]
        # Headless snapshots can expose the HTML tag in place of the role.
        lines = [line for line in view["text"].split("\n") if role and line.lstrip().startswith(role + " ")]
        candidates = [e for e in elements if role is None or role == e["tag"]
                      or any(line.endswith(f' [ref={e["ref"]}]') for line in lines)]
        hits = [e for e in candidates if (name is None or e["label"] == name)
                and (text is None or text in e["label"])]
        controls = [e for e in hits if e["tag"] != "label"] if role is None else hits
        if len(controls) == 1:
            return controls[0]["ref"]
        if len(hits) == 1:
            return hits[0]["ref"]
        query = {"role": role, "name": name, "text": text}
        detail = json.dumps({k: v for k, v in query.items() if v is not None},
                            ensure_ascii=False, separators=(",", ":"))
        near = ", ".join(f'{e["tag"]} "{e["label"]}" [{e["ref"]}]' for e in (hits or candidates or elements)[:5])
        reason = "Ambiguous" if hits else "No match for"
        raise BrowzerError("invalid_request" if hits else "element_not_found",
                           f"{reason} {detail}. Near matches: {near or 'none'}")

    def table(self, tab, ref=None, *, offset=None, all=False):
        """List tables or read one page of rows from a table ref.
        With all=True, follow nextOffset for up to 100 pages. Resume with
        offset=result["nextOffset"] if the result still has a cursor.
        """
        def read(**fields):
            result = self.act(tab, "table", **fields)
            return result.get("actionResult", result)

        if ref is None:
            return read()
        result = read(ref=ref, **({"offset": offset} if offset is not None else {}))
        if not all:
            return result
        start = result["offset"]
        rows = list(result["rows"])
        for _ in range(1, _MAX_TABLE_PAGES):
            if "nextOffset" not in result:
                break
            result = read(ref=ref, offset=result["nextOffset"])
            rows.extend(result["rows"])
        return {**result, "offset": start, "rows": rows}

    def paste(self, tab, ref):
        """Paste the task clipboard into a focused ref and return the source and target origins."""
        result = self.act(tab, "paste", ref=ref)
        if "blockedOrigin" in result:
            return {**result["actionResult"], "blockedOrigin": result["blockedOrigin"]}
        return result

    def _read(self, deadline):
        start = 0
        while True:
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise TimeoutError
            end = self._buffer.find(b"\n", start)
            if end > _MAX_RESPONSE or (end < 0 and len(self._buffer) > _MAX_RESPONSE):
                raise ValueError("response too large")
            if end >= 0:
                line = self._buffer[:end]
                del self._buffer[:end + 1]
                return json.loads(line)
            start = len(self._buffer)
            self._socket.settimeout(remaining)
            chunk = self._socket.recv(65536)
            if not chunk:
                raise ConnectionError("incomplete response")
            self._buffer.extend(chunk)

    def _call(self, method, params):
        if self._socket.fileno() == -1:
            raise BrowzerError("cancelled")
        self._sequence += 1
        request = {"jsonrpc": "2.0", "id": self._sequence, "method": method, "params": params}
        try:
            line = json.dumps(request, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            encoded = line.encode()
        except (TypeError, ValueError) as exc:
            raise BrowzerError("invalid_request") from exc
        if len(encoded) > _MAX_REQUEST:
            raise BrowzerError("invalid_request")

        timeout = 5 if method == "hello" else 45
        deadline = monotonic() + timeout
        try:
            self._socket.settimeout(timeout)
            self._socket.sendall(encoded + b"\n")
            while True:
                reply = self._read(deadline)
                if reply["jsonrpc"] != "2.0":
                    raise ValueError("unexpected JSON-RPC version")
                # ponytail: for event subscriptions, route notifications by params.id here.
                if reply.get("id") != self._sequence:
                    continue
                if "error" in reply:
                    raise BrowzerError(**reply["error"]["data"])
                return reply["result"]
        except (OSError, ValueError, KeyError, TypeError) as exc:
            self._socket.close()
            self._snapshots.clear()
            action = params.get("action") if method == "action_run" else None
            if isinstance(action, dict) and action.get("kind") in ("click", "drag", "submit"):
                code = "outcome_unknown"
            elif method in ("action_run", "tab_create"):
                code = "action_failed"
            else:
                code = "cancelled"
            raise BrowzerError(code) from exc


def _operation(name):
    def call(self, **params):
        result = self._call(name, params)
        if name == "tab_close":
            self._snapshots.pop(params["tabId"], None)
        return result

    call.__name__ = name
    call.__doc__ = name + _OPERATIONS[name]
    return call


for _name in _OPERATIONS:
    setattr(_Client, _name, _operation(_name))
