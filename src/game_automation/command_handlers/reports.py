"""Serve CLI reporting commands from committed state."""

import json
import time

from game_automation.cli_output import print_json, run_details
from game_automation.errors import ErrorCode, FrameworkError
from game_automation.observability import build_insights
from game_automation.reporting.execution import SETTLED_STATUSES
from game_automation.reporting.trace import export_trace as write_trace
from game_automation.utilities.files import FileLock

trace_poll_seconds = 0.25


def report(store, args):
    from game_automation.kernel.report_finalization import (
        finalize_reports,
        repair_pending_reports,
    )
    from game_automation.kernel.workflow.recovery import reconcile_interrupted_runs

    if bool(args.run_id) == args.pending:
        raise FrameworkError(ErrorCode.INVALID_CONTRACT, "Choose a run ID or --pending")
    with FileLock(store.var / "execution.lock"):
        reconcile_interrupted_runs(store)
        if args.pending:
            receipts = repair_pending_reports(store)
        else:
            receipts = [finalize_reports(store, args.run_id)]
    result = {"publications": receipts}
    if args.run_id:
        filename = (
            "gameplay.html" if store.run(args.run_id)["mode"] == "gameplay" else "execution.html"
        )
        result["report"] = str(store.run_dir(args.run_id) / "reports" / filename)
    print_json(result)
    return 0 if all(receipt["status"] == "complete" for receipt in receipts) else 2


def exploration(store, args):
    from game_automation.reporting.exploration import exploration_view

    print_json(exploration_view(store, args.run_id))


def compare_games(store, args):
    from game_automation.reporting.game_comparison import compare_games as compare

    print_json(compare(store, args.first_run, args.second_run))


def status(store, args):
    print_json(run_details(store, args.run_id))


def runs(store, args):
    print_json(store.list_runs(args.limit))


def tasks(store, args):
    print_json(store.list_tasks(args.limit))


def task_status(store, args):
    from game_automation.reporting.task_index import task_report

    print_json(task_report(store, args.task_id))


def inspect(store, args):
    events = store.events(args.run_id, span=args.span)
    if not events:
        raise FrameworkError(ErrorCode.NOT_FOUND)
    print_json(events)


def export_trace(store, args):
    print(write_trace(store, args.run_id))


def context(store, args):
    view = build_insights(store, args.run_id)
    if args.json:
        print_json(view)
    else:
        request_summaries = [
            {
                "id": request["id"],
                "source": request["source"],
                "status": request["status"],
                "summary_available": request["summary_available"],
            }
            for request in view["requests"]
        ]
        context_details = {
            "run": view["run"],
            "summary": view["summary"],
            "visibility": view["visibility"],
            "requests": request_summaries,
        }
        print_json(context_details)


def trace(store, args):
    after = 0
    while True:
        for event in store.iter_events(args.run_id, after):
            print(json.dumps(event, ensure_ascii=False), flush=True)
            after = event["seq"]
        state = store.run(args.run_id)["status"]
        if not args.follow or state in SETTLED_STATUSES:
            break
        time.sleep(trace_poll_seconds)
