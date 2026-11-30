"""Handle loopback HTTP requests and send the viewer's responses."""

import html
import sqlite3
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
from os import fstat
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.storage.store import Store

from .live_files import asset_response
from .live_responses import HTML, TEXT, Redirect, Response
from .live_routes import LiveRoutes
from .navigation import page_document, theme_document

HISTORY_LINK = '<p><a href="/reports/history.html">Return to task history</a></p>'
VIEWER_STYLESHEET = "cache/typescript/trace_ui.css"
SOCKET_IDLE_SECONDS = 15
FILE_CHUNK_BYTES = 64 * 1024


class TraceHandler(BaseHTTPRequestHandler):
    timeout = SOCKET_IDLE_SECONDS

    def log_message(self, format_string, *arguments):
        pass

    def do_GET(self):
        if not self._is_local_request():
            self._send(Response("Forbidden", TEXT, HTTPStatus.FORBIDDEN))
            return

        try:
            response = self._resolve()
        except FrameworkError as exc:
            status = (
                HTTPStatus.NOT_FOUND
                if exc.code == ErrorCode.NOT_FOUND
                else HTTPStatus.SERVICE_UNAVAILABLE
            )
            body = f"<p>{html.escape(str(exc.code))}</p>{HISTORY_LINK}"
            document = page_document("Record unavailable", body)
            response = Response(document, HTML, status)
        except (OSError, sqlite3.Error, ValueError):
            document = page_document("Trace temporarily unavailable", HISTORY_LINK)
            response = Response(document, HTML, HTTPStatus.SERVICE_UNAVAILABLE)
        self._send(response)

    def _resolve(self):
        parsed = urlsplit(self.path)
        path = unquote(parsed.path)
        root = self.server.project_root
        asset = asset_response(root, path)
        if asset is not None:
            return asset

        store = None
        try:
            if (root / "var/state.sqlite").is_file():
                store = Store.open_readonly(root)
                store.db.execute("BEGIN")
            routes = LiveRoutes(store, self.server.interval, self.server.projections)
            return routes.resolve(path, parse_qs(parsed.query))
        finally:
            # Keep a consistent snapshot during assembly and release it before socket writes.
            if store is not None:
                store.close()

    def _is_local_request(self):
        # A loopback listener still needs to reject cross-site requests from the browser.
        expected_host = f"127.0.0.1:{self.server.server_port}"
        origin = self.headers.get("Origin")
        fetch_site = self.headers.get("Sec-Fetch-Site")
        return (
            self.headers.get("Host") == expected_host
            and origin in (None, f"http://{expected_host}")
            and fetch_site in (None, "none", "same-origin")
        )

    def _send(self, response):
        try:
            self._write_response(response)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True

    def _write_response(self, response):
        if isinstance(response, Redirect):
            self.send_response(HTTPStatus.SEE_OTHER)
            self.send_header("Location", response.location)
            self.send_header("Content-Length", "0")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        content = response.body
        if isinstance(content, Path):
            try:
                source = content.open("rb")
            except OSError:
                self._write_response(Response("Evidence unavailable", TEXT, HTTPStatus.NOT_FOUND))
                return
            with source:
                remaining = fstat(source.fileno()).st_size
                if not self._write_headers(response, remaining):
                    return
                # An evidence download can be much larger than the browser's inline preview.
                while remaining:
                    chunk = source.read(min(FILE_CHUNK_BYTES, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
            return
        if response.content_type == HTML and VIEWER_STYLESHEET not in content:
            content = theme_document(content, "/")
        body = content.encode("utf-8") if isinstance(content, str) else content
        if self._write_headers(response, len(body)):
            self.wfile.write(body)

    def _write_headers(self, response, size):
        etag = response.etag
        unchanged = bool(etag and self.headers.get("If-None-Match") == etag)
        status = HTTPStatus.NOT_MODIFIED if unchanged else response.status
        self.send_response(status)
        self.send_header("Content-Type", response.content_type)
        if not unchanged:
            self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-cache" if etag else "no-store")
        if etag:
            self.send_header("ETag", etag)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if response.content_type != HTML:
            self.send_header("Content-Security-Policy", "default-src 'none'")
        self.end_headers()
        return not unchanged
