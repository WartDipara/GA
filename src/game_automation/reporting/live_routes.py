"""Match viewer URLs and enforce access to task and execution reports."""

import hashlib
from http import HTTPStatus

from game_automation.errors import ErrorCode, FrameworkError

from .execution import SETTLED_STATUSES
from .live_files import RETAINED_REPORTS, retained_file
from .live_reports import LiveReports
from .live_responses import HTML, JSON, Redirect, Response

HISTORY_PAGES = ("/", "/reports/history.html")
HISTORY_DATA = ("/history.json", "/reports/history.json")
DETAILED_REPORTS = {
    "reports/trace.html",
    "reports/context.html",
    "reports/exploration.html",
    "reports/agent-trace.json",
    "reports/exploration.json",
    "reports/session.json",
}
RETAINED_DOCUMENTS = {"reports/context.html", "reports/exploration.html"}
EVIDENCE_PREVIEW = "reports/evidence.html"
DETAILED_PREVIEWS = DETAILED_REPORTS & RETAINED_REPORTS


class LiveRoutes:
    def __init__(self, store, interval, projections):
        self.store = store
        self.reports = LiveReports(store, interval, projections)

    def resolve(self, path, query):
        if path == "/reports/workspace.json":
            return Response(self.reports.workspace(), JSON)
        if path in HISTORY_PAGES:
            document = self.reports.history()
            return (
                self._document(document, path)
                if self.store is not None
                else Response(document, HTML)
            )
        if path in HISTORY_DATA:
            content = self.reports.history_json()
            etag = (
                f'"{hashlib.sha256(content.encode()).hexdigest()}"'
                if self.store is not None
                else None
            )
            return Response(content, JSON, etag=etag)
        if self.store is None:
            raise FrameworkError(ErrorCode.NOT_FOUND)

        parts = path.strip("/").split("/")
        if len(parts) < 2 or parts[0] != "tasks":
            raise FrameworkError(ErrorCode.NOT_FOUND)
        task_id = parts[1]
        self.store.task(task_id)
        return self._task(task_id, path, query)

    def _task(self, task_id, path, query):
        prefix = f"/tasks/{task_id}"
        if path == f"{prefix}/reports/workspace.json":
            return Response(self.reports.workspace(task_id=task_id), JSON)
        if path == f"{prefix}/reports/task.html":
            return self._document(self.reports.task(task_id), path)
        if path == f"{prefix}/reports/task.json":
            return Response(self.reports.task_json(task_id), JSON)
        if path == f"{prefix}/":
            return self._document(self.reports.viewer(), path)
        if path == f"{prefix}/snapshot":
            return self._revision(self.reports.snapshot(task_id, query.get("after")))

        executions = f"{prefix}/executions/"
        if not path.startswith(executions):
            raise FrameworkError(ErrorCode.NOT_FOUND)
        run_id, separator, relative = path[len(executions) :].partition("/")
        run = self.store.run(run_id)
        if not separator or run["task_id"] != task_id:
            raise FrameworkError(ErrorCode.NOT_FOUND)
        # Keep detailed reports behind settlement. While a run is active, the viewer has live data.
        if run["status"] not in SETTLED_STATUSES:
            if relative in DETAILED_REPORTS:
                if relative.endswith(".html"):
                    return Redirect(f"{prefix}/#run={run_id}")
                return self._awaiting_settlement()
            # A preview of a retained report should wait for the same checkpoint as its direct URL.
            if relative == EVIDENCE_PREVIEW and query.get("ref", [""])[0] in DETAILED_PREVIEWS:
                return self._awaiting_settlement()
        return self._execution(task_id, run_id, relative, path, query)

    def _execution(self, task_id, run_id, relative, path, query):
        reports = self.reports
        if relative == "reports/workspace.json":
            return Response(reports.workspace(run_id=run_id), JSON)
        if relative == "reports/index.html":
            return self._document(reports.execution(run_id), path)
        if relative == "reports/index.json":
            return Response(reports.execution_json(run_id), JSON)
        if relative == EVIDENCE_PREVIEW:
            reference = query.get("ref", [""])[0]
            return self._document(reports.evidence(run_id, reference), path)
        if relative == "reports/trace.html":
            return self._document(reports.trace(run_id), path)
        if relative in RETAINED_DOCUMENTS:
            return self._document(reports.retained_document(run_id, relative), path)
        if relative == "reports/exploration.json":
            return Response(reports.retained_text(run_id, relative), JSON)
        if relative == "reports/agent-trace.json":
            content = reports.agent_trace(
                run_id, task_id, query.get("detail", []), query.get("after"), query.get("before")
            )
            return self._revision(content)
        if relative == "reports/session.json":
            before = int(query.get("before", ["0"])[0])
            limit = int(query.get("limit", ["50"])[0])
            return Response(reports.session(run_id, before=before, limit=limit), JSON)
        if relative == "reports/events.json":
            span = query.get("span", [None])[0]
            after = int(query.get("after", ["0"])[0])
            return Response(reports.events(run_id, span, after), JSON)

        file_path, content_type = retained_file(self.store, run_id, relative)
        if content_type == HTML:
            document = reports.decorate(run_id, relative, file_path.read_text(encoding="utf-8"))
            return self._document(document, path)
        return Response(file_path.read_bytes(), content_type)

    def _document(self, document, path):
        return Response(self.reports.document(document, path), HTML)

    @staticmethod
    def _awaiting_settlement():
        return Response(
            "Detailed report awaits execution settlement", "text/plain", HTTPStatus.CONFLICT
        )

    @staticmethod
    def _revision(content):
        if content is None:
            return Response(b"", JSON, HTTPStatus.NO_CONTENT)
        return Response(content, JSON)
