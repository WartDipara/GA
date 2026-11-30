"""Assemble live reports while the caller's read-only snapshot is open."""

import hashlib
import html
import json
from base64 import b64encode
from pathlib import Path
from string import Template

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.storage.sql_queries import read_query
from game_automation.utilities.files import within

from .agent_trace import agent_view, render_retained_trace
from .history import execution_index, history_view, render_execution, render_history, task_document
from .live_feed import event_page
from .live_files import retained_file
from .navigation import decorate_document, page_document, theme_document
from .navigation_tree import live_workspace
from .task_session import task_session
from .trace_cache import view_revision
from .workspace import workspace_view

EVIDENCE_PREVIEW_BYTES = 512 * 1024
EVENT_PAGE_SIZE = 500
AGENT_DETAIL_VIEWS = {"sessions", "actions"}


def trace_url(task_id, run_id):
    return f"/tasks/{task_id}/executions/{run_id}/reports/trace.html"


def task_snapshot(store, task_id, *, after=-1, revision=0):
    executions = store.task_runs(task_id)
    for execution in executions:
        execution["trace_url"] = trace_url(task_id, execution["run_id"])
        execution["index_url"] = (
            f"/tasks/{task_id}/executions/{execution['run_id']}/reports/index.html"
        )
        execution["exploration_url"] = (
            f"/tasks/{task_id}/executions/{execution['run_id']}/reports/exploration.html"
        )
        inputs = store.run_task(execution["run_id"])
        execution["label"] = inputs.get("workflow_key", execution["mode"])
        execution["parent_run"] = inputs.get("workflow_run")
        execution["apk_name"] = inputs.get("metadata", {}).get("apkName")
        publication = store.events(execution["run_id"], kinds=("report.finished",), limit=1)
        requests = store.events(execution["run_id"], kinds=("report.requested",), limit=1)
        current = (
            publication
            and requests
            and (publication[0]["payload"]["request_id"] == requests[0]["payload"]["request_id"])
        )
        execution["report_publication"] = {
            "status": publication[0]["payload"].get("status") if current else "pending"
        }
    page = event_page(store, task_id, after, revision)
    source_ids = store.task(task_id).get("source_ids", [])
    source_count = len(source_ids)
    apk_label = "APK" if source_count == 1 else "APKs"
    snapshot = {
        "task_id": task_id,
        "title": f"{source_count} {apk_label}" if source_ids else "Game testing task",
        "executions": executions,
        **page,
    }
    return snapshot


def viewer_document(interval):
    assets = Path(__file__).parent / "web"
    script = "\n".join(
        (assets / name).read_text(encoding="utf-8") for name in ("live-charts.js", "live.js")
    )
    script_element = f"<script>{script}</script>"
    script_hash = b64encode(hashlib.sha256(script.encode()).digest()).decode("ascii")
    template = Template((assets / "live.template.html").read_text(encoding="utf-8"))
    document = template.substitute(
        interval=interval,
        script_hash=script_hash,
        script_element=script_element,
        style=(assets / "live.css").read_text(encoding="utf-8"),
    )
    return theme_document(document, "../../")


class LiveReports:
    """Build the viewer's documents and data from a single read snapshot."""

    def __init__(self, store, interval, projections):
        self.store = store
        self.interval = interval
        self.projections = projections

    def document(self, document, path):
        document = live_workspace(self.store, document, path)
        return theme_document(document, "/")

    def workspace(self, *, task_id=None, run_id=None):
        return json.dumps(workspace_view(self.store, task_id=task_id, run_id=run_id))

    def history(self):
        return render_history(self.store)

    def history_json(self):
        return json.dumps(history_view(self.store), ensure_ascii=self.store is None)

    def task(self, task_id):
        return task_document(self.store, task_id)

    def task_json(self, task_id):
        return json.dumps(task_snapshot(self.store, task_id))

    def viewer(self):
        return viewer_document(self.interval)

    def snapshot(self, task_id, after_values):
        """Skip assembly when the caller already has the current task revision."""
        row = self.store.db.execute(read_query("live-task-revision"), (task_id,)).fetchone()
        revision = row[0]
        if after_values == [str(revision)]:
            return None
        after = int(after_values[0]) if after_values else -1
        if after < -1:
            raise FrameworkError(ErrorCode.NOT_FOUND)
        snapshot = task_snapshot(self.store, task_id, after=after, revision=revision)
        return json.dumps(snapshot, ensure_ascii=False)

    def execution(self, run_id):
        document, _ = render_execution(self.store, run_id)
        return document

    def execution_json(self, run_id):
        return json.dumps(execution_index(self.store, run_id))

    def evidence(self, run_id, reference):
        """Keep the inline preview bounded while the download points to the full file."""
        file_path, content_type = retained_file(self.store, run_id, reference)
        source_link = html.escape("../" + reference, quote=True)
        body = (
            f'<p>{html.escape(reference)}</p><p><a href="{source_link}" download>'
            "Download retained file</a></p>"
        )
        if content_type.startswith("image/"):
            body += f'<img src="{source_link}" alt="Recorded screenshot">'
        else:
            with file_path.open("rb") as source:
                preview = source.read(EVIDENCE_PREVIEW_BYTES).decode("utf-8", errors="replace")
            body += f"<pre>{html.escape(preview)}</pre>"
            if file_path.stat().st_size > EVIDENCE_PREVIEW_BYTES:
                body += "<p>Preview truncated. Download retains the complete evidence.</p>"
        document = page_document("Recorded evidence", body)
        return decorate_document(self.store, run_id, document, "evidence.html")

    def trace(self, run_id):
        document = render_retained_trace(self.store, run_id)
        return decorate_document(self.store, run_id, document, "trace.html")

    def retained_document(self, run_id, relative):
        document = self.retained_text(run_id, relative)
        return self.decorate(run_id, relative, document)

    def retained_text(self, run_id, relative):
        return within(self.store.run_dir(run_id), relative).read_text("utf-8")

    def decorate(self, run_id, relative, document):
        return decorate_document(self.store, run_id, document, relative.rsplit("/", 1)[-1])

    def agent_trace(self, run_id, task_id, detail, after_values, before_values):
        revision = view_revision(self.store, task_id)
        if any(view not in AGENT_DETAIL_VIEWS for view in detail):
            raise FrameworkError(ErrorCode.NOT_FOUND)
        if after_values == [str(revision)]:
            return None
        if detail == ["sessions"] and before_values:
            view = agent_view(
                self.store,
                run_id,
                projector=self.projections,
                detail_views=detail,
                session_before=int(before_values[0]),
            )
        else:
            view = json.loads(self.retained_text(run_id, "reports/agent-trace.json"))
        view["revision"] = revision
        return json.dumps(view, ensure_ascii=False)

    def session(self, run_id, *, before, limit):
        page = task_session(self.store, run_id, before=before, limit=limit)
        return json.dumps(page)

    def events(self, run_id, span_id, after):
        if not span_id or after < 0:
            raise FrameworkError(ErrorCode.NOT_FOUND)
        events = []
        for event in self.store.iter_events(
            run_id, after=after, span=None if span_id == run_id else span_id
        ):
            events.append(event)
            if len(events) > EVENT_PAGE_SIZE:
                break
        # Read one extra row to tell whether the client needs another page.
        records = events[:EVENT_PAGE_SIZE]
        page = {
            "events": records,
            "has_more": len(events) > EVENT_PAGE_SIZE,
            "next_after": records[-1]["seq"] if records else after,
        }
        return json.dumps(page, ensure_ascii=False)
