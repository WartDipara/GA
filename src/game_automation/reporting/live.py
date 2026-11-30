"""Start the loopback-only viewer for committed task evidence."""

import sqlite3
from http.server import ThreadingHTTPServer

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.storage.store import Store

from .live_http import TraceHandler
from .trace_cache import TraceProjectionCache


def serve_trace(root, run_id=None, *, port=8767, interval=3):
    if not 0 <= port <= 65535 or not 1 <= interval <= 60:
        raise FrameworkError(ErrorCode.TRACE_VIEWER_CONFIG)
    store = None
    try:
        task_id = None
        if run_id is not None:
            store = Store.open_readonly(root)
            task_id = store.run(run_id)["task_id"]
        with ThreadingHTTPServer(("127.0.0.1", port), TraceHandler) as server:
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
