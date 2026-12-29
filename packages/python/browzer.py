"""Synchronous client for Browzer's local agent service.

README
    from browzer import connect
    with connect("reader") as client:
        session = client.session_create(mode="private", objective="Read the survey")
        print(session["mode"])
        client.session_close(sessionId=session["id"])

Sessions default to private. For a saved sign-in use
client.session_create(mode="profile", profile="Travel") with a name or ID
from client.profile_list(). Modes never grant site access or action permissions.

mode="shared" asks the owner for each HTTPS site per session. Without
the Browzer app it raises BrowzerError with code "mode_unavailable".
On shared navigation, approval_required can mean the owner must allow
the site. On approval_required, call
client.approval_status(approvalId=error.approvalId, waitMs=30000).
On denied (including expiry) or permission_denied, do not retry.
If a frame or redirect was blocked, the reply includes blockedOrigin
alongside actionResult, or on BrowzerError. Use goto on that site to ask.
The approvalId may refer to another tab. While pending, poll again and use only snapshot, text,
table or wait with text on other tabs in the session. Other actions wait.
If approved, retry the reviewed action unchanged once before starting
another consequential action. For an export, include approvalId.
"""

import json
import os
import socket
from time import monotonic


_OPERATIONS = """
    profile_list session_create session_status session_list session_pause session_resume session_close
    tab_create tab_list tab_close diagnostics download_export action_run
    approval_request approval_status handoff_request control_status
    task_progress task_complete status stop_task stop_all
""".split()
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


def connect(name, socket_path=None):
    """Open one agent connection. Use one client per concurrent worker."""
    if socket_path is None:
        socket_path = os.getenv("BROWZER_SOCKET", os.path.expanduser("~/.browzer/service.sock"))
    return _Client(name, os.fspath(socket_path))


class _Client:
    def __init__(self, name, path, resume_token=None):
        self._name = name
        self._path = path
        self._sequence = 0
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

    def act(self, tab, kind, *, observe=None, since=None, **fields):
        """Use observe="snapshot" for an immediate read after a successful action.
        Pass since=previous["id"] with snapshot or observe to request changed lines.
        If observation is None, the action completed. Retry only the read.
        After handback, set tab["ownership"] = client.control_status(tabId=tab["id"]).
        """
        if since is not None and kind == "snapshot":
            fields["since"] = since
        return self.action_run(
            tabId=tab["id"],
            generation=tab["ownership"]["generation"],
            action={"kind": kind, **fields},
            **({"since": since} if since is not None and kind != "snapshot" else {}),
            **({"observe": observe} if observe is not None else {}),
        )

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
        return self._call(name, params)

    call.__name__ = name
    return call


for _name in _OPERATIONS:
    setattr(_Client, _name, _operation(_name))
