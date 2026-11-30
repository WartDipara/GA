"""Shared redaction and output formatting for command results."""

import sys

from game_automation.errors import ErrorCode
from game_automation.kernel.workflow.intake import intake_status
from game_automation.kernel.workflow.preprocessing import preprocessing_status
from game_automation.kernel.workflow.scheduler import workflow_status
from game_automation.utilities.redaction import redact
from game_automation.utilities.values import json_text


def print_json(value):
    print(json_text(redact(value)))


def run_details(store, run_id):
    from game_automation.reporting.execution import publication_status

    details = store.run(run_id)
    details["task_directory"] = str(store.task_dir(details["task_id"]))
    details["execution_directory"] = str(store.run_dir(run_id))
    details["intake"] = intake_status(store, run_id)
    for mode, kind, key in (
        ("device", "device.prepared", "device"),
        ("observation", "device.observed", "observation"),
    ):
        if details["mode"] == mode:
            matching = [event["payload"] for event in store.events(run_id, kinds=(kind,), limit=1)]
            details[key] = matching[-1] if matching else None
    if details["mode"] == "device":
        action = store.latest_device_action(run_id)
        details["installation"] = (
            {key: action[key] for key in ("run_id", "action_id", "status")} if action else None
        )
    if details["mode"] == "emulators":
        discoveries = store.events(run_id, kinds=("emulators.discovered",), limit=1)
        details["emulators"] = discoveries[-1]["payload"] if discoveries else None
    if details["mode"] == "preprocessing":
        details["apks"] = preprocessing_status(store, run_id)
        storage_events = store.events(run_id, kinds=("preprocessing.storage.checked",), limit=1)
        details["storage"] = storage_events[-1]["payload"] if storage_events else None
    if details["mode"] == "workflow":
        details["workflow"] = workflow_status(store, run_id)
    details["unknown_actions"] = store.unknown_actions(run_id)
    details["trace"] = str(store.run_dir(run_id) / "reports/trace.html")
    details["report_publication"] = publication_status(store, run_id)
    return details


def execution_result(store, run_id):
    details = run_details(store, run_id)
    print_json(details)
    if details["report_publication"]["status"] != "complete":
        print(
            "Warning: report publication is incomplete. Business state is preserved; "
            "use game-auto report to rebuild it without replaying work.",
            file=sys.stderr,
        )
    reasons = [
        event["payload"].get("reason")
        for event in store.events(run_id, kinds=("run.state",), limit=1)
    ]
    if details["mode"] == "workflow":
        child_reasons = [step.get("reason") for step in details["workflow"]["steps"]]
        reasons.extend(child_reasons)
    disk_warning_codes = (
        ErrorCode.DISK_SPACE_INSUFFICIENT,
        ErrorCode.DISK_SPACE_UNAVAILABLE,
        ErrorCode.DISK_BUDGET_EXCEEDED,
        ErrorCode.DEVICE_SPACE_INSUFFICIENT,
    )
    device_handoff_codes = (
        ErrorCode.DEVICE_BINDING_CONFLICT,
        ErrorCode.DEVICE_PACKAGE_CONFLICT,
        ErrorCode.DEVICE_RECONCILIATION_DETACHED,
    )
    for reason in reasons:
        if reason and reason.get("code") in disk_warning_codes:
            print(f"Warning: {reason['message']}", file=sys.stderr)
        if reason and reason.get("code") in device_handoff_codes:
            print(reason["message"], file=sys.stderr)
    return 0 if details["status"] == "succeeded" else 2
