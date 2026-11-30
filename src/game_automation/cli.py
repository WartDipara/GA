"""CLI entry point and process-level error handling."""

import sqlite3
import sys

from game_automation.cli_arguments import parser
from game_automation.cli_dispatch import dispatch
from game_automation.errors import ErrorCode, FrameworkError
from game_automation.utilities.redaction import redact
from game_automation.utilities.values import json_text


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    args = parser().parse_args(argv)
    try:
        return dispatch(args)
    except KeyboardInterrupt:
        return 130
    except (FrameworkError, OSError, ValueError, sqlite3.Error) as exc:
        if isinstance(exc, sqlite3.Error):
            exc = FrameworkError(ErrorCode.TRACE_UNAVAILABLE)
        error = (
            exc.as_dict()
            if isinstance(exc, FrameworkError)
            else {"code": ErrorCode.LOCAL_ERROR, "message": str(exc)}
        )
        print(json_text(redact(error)), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
