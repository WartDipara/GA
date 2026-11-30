"""Handle loopback HTTP requests and send the viewer's responses."""

import html
import sqlite3
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, unquote, urlsplit

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.storage.store import Store

from .live_files import asset_response
from .live_responses import HTML, TEXT, Redirect, Response
from .live_routes import LiveRoutes
from .navigation import page_document, theme_document

HISTORY_LINK = '<p><a href="/reports/history.html">Return to task history</a></p>'
VIEWER_STYLESHEET = "cache/typescript/trace_ui.css"


class TraceHandler(BaseHTTPRequestHandler):
    def log_message(self, format_string, *arguments):
        pass

    def do_GET(self):
        if not self._is_local_request():
            self._send(Response("Forbidden", TEXT, HTTPStatus.FORBIDDEN))
            return

        store = None
        try:
            parsed = urlsplit(self.path)
            path = unquote(parsed.path)
            root = self.server.project_root
            asset = asset_response(root, path)
            if asset is not None:
                self._send(asset)
                return

            if (root / "var/state.sqlite").is_file():
                store = Store.open_readonly(root)
                # A report reads several tables. Pin them to one snapshot while the writer runs.
                store.db.execute("BEGIN")
            routes = LiveRoutes(store, self.server.interval, self.server.projections)
            response = routes.resolve(path, parse_qs(parsed.query))
            self._send(response)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except FrameworkError as exc:
            status = (
                HTTPStatus.NOT_FOUND
                if exc.code == ErrorCode.NOT_FOUND
                else HTTPStatus.SERVICE_UNAVAILABLE
            )
            body = f"<p>{html.escape(str(exc.code))}</p>{HISTORY_LINK}"
            document = page_document("Record unavailable", body)
            self._send(Response(document, HTML, status))
        except (OSError, sqlite3.Error, ValueError):
            document = page_document("Trace temporarily unavailable", HISTORY_LINK)
            self._send(Response(document, HTML, HTTPStatus.SERVICE_UNAVAILABLE))
        finally:
            if store is not None:
                store.close()

    def _is_local_request(self):
        # A loopback listener still needs to reject cross-site requests from the browser.
        expected_host = f"127.0.0.1:{self.server.server_port}"
        origin = self.headers.get("Origin")
        return self.headers.get("Host") == expected_host and origin in (
            None,
            f"http://{expected_host}",
        )

    def _send(self, response):
        if isinstance(response, Redirect):
            self.send_response(HTTPStatus.SEE_OTHER)
            self.send_header("Location", response.location)
            self.send_header("Content-Length", "0")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        content = response.body
        if response.content_type == HTML and VIEWER_STYLESHEET not in content:
            content = theme_document(content, "/")
        body = content.encode("utf-8") if isinstance(content, str) else content
        status = response.status
        etag = response.etag
        if etag and self.headers.get("If-None-Match") == etag:
            status = HTTPStatus.NOT_MODIFIED
            body = b""
        self.send_response(status)
        self.send_header("Content-Type", response.content_type)
        if status != HTTPStatus.NOT_MODIFIED:
            self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache" if etag else "no-store")
        if etag:
            self.send_header("ETag", etag)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        if response.content_type != HTML:
            self.send_header("Content-Security-Policy", "default-src 'none'")
        self.end_headers()
        self.wfile.write(body)
