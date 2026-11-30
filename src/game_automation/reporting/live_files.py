"""Find the viewer assets and retained evidence that may be served over HTTP."""

import hashlib

from game_automation.errors import ErrorCode, FrameworkError
from game_automation.utilities.files import within

from .live_responses import HTML, JSON, TEXT, Response

ASSETS = {
    "/cache/typescript/trace_ui.js": "text/javascript; charset=utf-8",
    "/cache/typescript/trace_ui.css": "text/css; charset=utf-8",
    "/cache/typescript/history_search.js": "text/javascript; charset=utf-8",
}

RETAINED_REPORTS = {
    "reports/gameplay.html",
    "reports/context.json",
    "reports/gameplay.json",
    "reports/execution.html",
    "reports/execution.json",
    "reports/publication.json",
    "reports/workflow.json",
    "reports/index.json",
    "reports/agent-trace.json",
    "reports/exploration.json",
}

EVIDENCE_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".txt": TEXT,
    ".log": TEXT,
    ".json": JSON,
}


def asset_response(root, path):
    content_type = ASSETS.get(path)
    if content_type is None:
        return None
    content = (root / "var" / path.lstrip("/")).read_bytes()
    etag = f'"{hashlib.sha256(content).hexdigest()}"'
    return Response(content, content_type, etag=etag)


def retained_file(store, run_id, relative):
    """Resolve retained evidence without exposing arbitrary files under the run directory."""
    directory = store.run_dir(run_id)
    file_path = within(directory, relative)
    content_type = EVIDENCE_TYPES.get(file_path.suffix.lower())
    if relative in RETAINED_REPORTS:
        content_type = HTML if relative.endswith(".html") else JSON
    elif content_type and file_path.is_relative_to(directory / "artifacts"):
        pass
    elif file_path.is_relative_to(directory / "calls") and file_path.name in (
        "input.json",
        "output.json",
    ):
        content_type = content_type or JSON
    else:
        raise FrameworkError(ErrorCode.NOT_FOUND)
    if not file_path.is_file():
        raise FrameworkError(ErrorCode.NOT_FOUND)
    result = (file_path, content_type)
    return result
