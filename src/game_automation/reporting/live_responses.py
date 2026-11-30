"""Response values shared by the viewer routes and HTTP adapter."""

from dataclasses import dataclass
from http import HTTPStatus
from pathlib import Path

HTML = "text/html; charset=utf-8"
JSON = "application/json"
TEXT = "text/plain; charset=utf-8"


@dataclass(frozen=True)
class Response:
    body: str | bytes | Path
    content_type: str
    status: HTTPStatus = HTTPStatus.OK
    etag: str | None = None


@dataclass(frozen=True)
class Redirect:
    location: str
