"""Trusted local client; Python never opens a writable business database."""

import json
import os
import select
import shutil
import socket
import subprocess
import threading
import time

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.utilities.files import FileLock
from game_automation.utilities.values import digest, uid

MAX_MESSAGE = 8 * 1024 * 1024
HANDSHAKE_SECONDS = 5
STARTUP_SECONDS = 15
IO_SECONDS = 10


def verify_build(root):
    try:
        proof = json.loads((root / "var/cache/typescript/build.json").read_text(encoding="utf-8"))
        files = proof["files"]
        codex_stamp = "var/cache/typescript/codex-version.json"
        if not isinstance(files, dict) or not {
            "var/cache/typescript/control_plane.mjs", codex_stamp
        }.issubset(files):
            raise ValueError
        for relative, expected in files.items():
            path = (root / relative).resolve()
            if not path.is_relative_to(root) or digest(path.read_bytes()) != expected:
                raise ValueError
        version = json.loads((root / codex_stamp).read_text(encoding="utf-8"))["version"]
        if not isinstance(version, str) or not version:
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise FrameworkError(ErrorCode.TYPESCRIPT_BUILD_REQUIRED) from exc
    return version


class ControlClient:
    def __init__(self, root):
        self.root = root
        self.socket = None
        self.lock = threading.Lock()
        self.failure = None
        self.closed = False
        self.handler = None
        self.received = bytearray()
        self.fingerprint = digest((root / "var/cache/typescript/control_plane.mjs").read_bytes())

    def connect(self, *, timeout=HANDSHAKE_SECONDS):
        deadline = time.monotonic() + timeout
        if self.closed:
            raise FrameworkError(ErrorCode.CLOSED)
        endpoint_path = self.root / "var/cache/control-plane/endpoint.json"
        endpoint = json.loads(endpoint_path.read_text(encoding="utf-8"))
        if not isinstance(endpoint, dict):
            raise ValueError("Invalid control endpoint")
        port = endpoint.get("port")
        token = endpoint.get("token")
        if (
            type(port) is not int
            or not 1 <= port <= 65535
            or not isinstance(token, str)
            or not token
        ):
            raise ValueError("Invalid control endpoint")
        hello = {"token": token, "fingerprint": self.fingerprint}
        self.socket = socket.create_connection(
            ("127.0.0.1", port), timeout=self._remaining(deadline)
        )
        if self.closed:
            self.close()
            raise FrameworkError(ErrorCode.CLOSED)
        try:
            response = self.request("hello", hello, timeout=self._remaining(deadline))
            if not isinstance(response, dict) or response.get("fingerprint") != self.fingerprint:
                raise FrameworkError(ErrorCode.RUNTIME_CHANGED)
        except BaseException:
            self.close()
            raise
        return self

    @classmethod
    def start(cls, root):
        """Caller holds layout.lock. Never retry a submitted business request."""
        verify_build(root)
        if os.name != "nt":
            raise FrameworkError(ErrorCode.UNSUPPORTED_PLATFORM)
        existing = cls(root)._connect_available(HANDSHAKE_SECONDS)
        if existing is not None:
            return existing
        executable = shutil.which("node")
        if not executable:
            raise FrameworkError(ErrorCode.NODE_UNAVAILABLE)
        log_path = root / "var/logs/development.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        command = [executable, str(root / "var/cache/typescript/control_plane.mjs"), str(root)]
        with FileLock(root / "var/execution.lock"):
            process = subprocess.Popen(
                command,
                cwd=root,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            deadline = time.monotonic() + STARTUP_SECONDS
            while (remaining := deadline - time.monotonic()) > 0:
                client = cls(root)._connect_available(min(remaining, HANDSHAKE_SECONDS))
                if client is not None:
                    return client
                if process.poll() is not None:
                    break
                time.sleep(min(0.05, max(0, deadline - time.monotonic())))
        raise FrameworkError(ErrorCode.TRACE_UNAVAILABLE, "Cannot connect to the control plane")

    def _connect_available(self, timeout):
        try:
            return self.connect(timeout=timeout)
        except (OSError, ValueError, KeyError):
            return None
        except FrameworkError as exc:
            # Only transport failures during hello can be retried. Keep server refusals visible.
            if exc is not self.failure:
                raise
            return None

    @staticmethod
    def _remaining(deadline):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        return remaining

    def request(self, method, params, *, timeout=30):
        with self.lock:
            if self.failure is not None:
                raise self.failure
            if self.socket is None:
                raise FrameworkError(ErrorCode.CLOSED)
            connection = self.socket
            request_id = uid("control")
            envelope = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
            encoded = (json.dumps(envelope, ensure_ascii=False, allow_nan=False) + "\n").encode()
            if len(encoded) > MAX_MESSAGE:
                raise FrameworkError(ErrorCode.MESSAGE_TOO_LARGE)
            deadline = time.monotonic() + timeout if timeout is not None else None
            try:
                connection.settimeout(
                    IO_SECONDS if deadline is None else min(IO_SECONDS, self._remaining(deadline))
                )
                connection.sendall(encoded)
                while True:
                    line = self._receive(connection, deadline)
                    response = json.loads(line)
                    if not isinstance(response, dict) or "method" not in response:
                        break
                    if response.get("jsonrpc") != "2.0" or "id" not in response:
                        raise ValueError
                    self._handle(connection, response)
                if (
                    not isinstance(response, dict)
                    or response.get("jsonrpc") != "2.0"
                    or response.get("id") != request_id
                ):
                    raise ValueError
                if ("result" in response) == ("error" in response):
                    raise ValueError
                if "error" in response:
                    failure = response["error"]
                    if (
                        not isinstance(failure, dict)
                        or not isinstance(failure.get("message"), str)
                        or not isinstance(failure.get("data"), dict)
                    ):
                        raise ValueError
            except (OSError, ValueError, FrameworkError) as exc:
                self.failure = FrameworkError(
                    ErrorCode.TRACE_UNAVAILABLE,
                    "Control connection lost; request outcome is unknown and was not replayed",
                )
                self.close()
                raise self.failure from exc
            if "error" in response:
                details = response["error"].get("data", {})
                try:
                    code = ErrorCode(details.get("code"))
                except ValueError:
                    code = ErrorCode.RPC_ERROR
                raise FrameworkError(
                    code,
                    response["error"].get("message"),
                    retryable=details.get("retryable") is True,
                )
            return response.get("result")

    def _handle(self, connection, message):
        try:
            if self.handler is None:
                raise FrameworkError(ErrorCode.METHOD_NOT_FOUND)
            result = self.handler(message["method"], message.get("params", {}))
            response = {"jsonrpc": "2.0", "id": message["id"], "result": result}
        except BaseException as exc:
            failure = (
                exc
                if isinstance(exc, FrameworkError)
                else FrameworkError(
                    ErrorCode.CANCELLED
                    if isinstance(exc, KeyboardInterrupt)
                    else ErrorCode.INTERNAL_ERROR,
                    type(exc).__name__,
                )
            )
            details = {"code": -32000, "message": str(failure), "data": failure.as_dict()}
            response = {"jsonrpc": "2.0", "id": message["id"], "error": details}
        encoded = (json.dumps(response, ensure_ascii=False, allow_nan=False) + "\n").encode()
        if len(encoded) > MAX_MESSAGE:
            raise FrameworkError(ErrorCode.MESSAGE_TOO_LARGE)
        connection.sendall(encoded)

    def _receive(self, connection, deadline):
        while True:
            remaining = self._remaining(deadline) if deadline is not None else IO_SECONDS
            newline = self.received.find(b"\n")
            if newline >= 0:
                if newline >= MAX_MESSAGE:
                    raise ValueError
                line = bytes(self.received[: newline + 1])
                del self.received[: newline + 1]
                return line
            if len(self.received) >= MAX_MESSAGE:
                raise ValueError
            readable, _, _ = select.select([connection], [], [], min(IO_SECONDS, remaining))
            if not readable:
                if deadline is None:
                    # Liveness checks never resubmit the outstanding operation.
                    client = ControlClient(self.root).connect()
                    try:
                        client.request("status", {}, timeout=10)
                    finally:
                        client.close()
                continue
            chunk = connection.recv(65_536)
            if not chunk:
                raise ConnectionError
            self.received.extend(chunk)

    def close(self):
        self.closed = True
        if self.socket is not None:
            connection = self.socket
            self.socket = None
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            connection.close()
