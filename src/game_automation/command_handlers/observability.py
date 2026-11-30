"""CLI / JSON observability operations; the browser service remains read-only."""

import asyncio

from game_automation.cli_output import print_json
from game_automation.errors import ErrorCode, FrameworkError
from game_automation.kernel.agent_quality import (
    actor_reference,
    record_review,
)
from game_automation.kernel.agent_quality import (
    compare_traces as compare_retained_traces,
)
from game_automation.kernel.agent_quality import (
    export_dataset as write_dataset,
)
from game_automation.kernel.workflow.runner import execute, new_run
from game_automation.reporting.agent_trace import agent_view
from game_automation.reporting.diagnostics import trace_diagnostics, writer_health
from game_automation.reporting.otel_export import export_otlp
from game_automation.reporting.task_session import task_session
from game_automation.storage.trace_retention import apply_retention, pin_task, retention_plan


def trace_export(store, args):
    return export_otlp(store, args.run_id)


def trace_pin(store, args):
    return pin_task(store, args.run_id, args.pinned)


def trace_retention(store, args):
    if not args.apply:
        return retention_plan(store, args.days)
    from game_automation.reporting.history import write_history

    result = apply_retention(store, args.days)
    if result["cleanup"]["applied"]:
        write_history(store)
    return result


def trace_session(store, args):
    return task_session(store, args.run_id, before=args.before, limit=args.limit)


def trace_doctor(store, args):
    return trace_diagnostics(store, args.run_id)


def trace_health(store, args):
    return writer_health(store, args.run_id)


def agent_trace(store, args):
    return agent_view(store, args.run_id)


def review(store, args):
    return record_review(
        store,
        args.run_id,
        args.span,
        args.metric,
        args.label,
        args.evidence,
        args.note,
        args.actor_ref,
    )


def export_dataset(store, args):
    return write_dataset(store, args.task_id)


def compare_traces(store, args):
    return compare_retained_traces(store, args.first_run, args.second_run)


def trace_owner(store, args):
    payload = {"actor_ref": actor_reference(args.actor_ref)}
    store.event(args.run_id, "agent.actor_assigned", payload)
    return payload


def analyze_trace(store, args):
    if not args.question.strip() or len(args.question) > 4000:
        raise FrameworkError(
            ErrorCode.OBSERVABILITY_INVALID, "Question requires 1 to 4,000 characters"
        )
    task_id = store.run(args.run_id)["task_id"]
    task = {"kind": "trace_analysis", "source_run": args.run_id, "question": args.question}
    run_id = new_run(store, task_id, "analysis", task)
    asyncio.run(execute(store, run_id))
    result = {
        "run_id": run_id,
        "status": store.run(run_id)["status"],
        "report": str(store.run_dir(run_id) / "reports/analysis.json"),
    }
    print_json(result)
    return 0 if result["status"] == "succeeded" else 2
