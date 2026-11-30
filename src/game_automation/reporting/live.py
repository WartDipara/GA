"""Start the loopback-only viewer for committed task evidence."""

import sqlite3
from http.server import ThreadingHTTPServer
from threading import BoundedSemaphore

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.storage.store import Store

from .live_http import TraceHandler
from .trace_cache import TraceProjectionCache

MAX_VIEWER_REQUESTS = 16


class TraceServer(ThreadingHTTPServer):
    def __init__(self, address):
        self.slots = BoundedSemaphore(MAX_VIEWER_REQUESTS)
        super().__init__(address, TraceHandler)

    def process_request(self, request, client_address):
        # Take a slot before creating the thread so slow clients cannot build a worker queue.
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def serve_trace(root, run_id=None, *, port=8767, interval=3):
    if not 0 <= port <= 65535 or not 1 <= interval <= 60:
        raise FrameworkError(ErrorCode.TRACE_VIEWER_CONFIG)
    store = None
    try:
        task_id = None
        if run_id is not None:
            store = Store.open_readonly(root)
            task_id = store.run(run_id)["task_id"]
        with TraceServer(("127.0.0.1", port)) as server:
            server.project_root = root
            server.interval = interval
            server.projections = TraceProjectionCache()
            initial = f"/tasks/{task_id}/" if task_id else "/reports/history.html"
            print(f"Trace viewer: http://127.0.0.1:{server.server_port}{initial}", flush=True)
            print(f"Refresh interval: {interval}s. Press Ctrl+C to stop.", flush=True)
            if store is not None:
                store.close()
            store = None
            try:
                server.serve_forever(poll_interval=0.5)
            except KeyboardInterrupt:
                pass
    except (OSError, sqlite3.Error) as exc:
        raise FrameworkError(ErrorCode.TRACE_VIEWER_UNAVAILABLE) from exc
    finally:
        if store is not None:
            store.close()
