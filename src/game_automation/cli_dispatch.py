"""Route parsed commands and open only the kind of store each command needs."""

from collections.abc import Callable
from dataclasses import dataclass
from enum import Enum, auto

from game_automation.cli_output import print_json
from game_automation.command_handlers import native, observability, reports, workflow
from game_automation.errors import ErrorCode, FrameworkError
from game_automation.storage.store import Store


class Access(Enum):
    WRITE = auto()
    READ = auto()
    CLEANUP = auto()
    RETENTION = auto()


@dataclass(frozen=True)
class Command:
    handler: Callable
    access: Access = Access.WRITE
    print_result: bool = False


COMMANDS = {
    "credentials": Command(workflow.credentials),
    "play": Command(workflow.play),
    "release-device": Command(workflow.release_device),
    "submit": Command(workflow.submit),
    "emulators": Command(workflow.emulators),
    "observe": Command(workflow.observe),
    "prepare-device": Command(workflow.prepare_device),
    "factory-publish": Command(workflow.publish_artifact, print_result=True),
    "factory-inspect-engine": Command(native.inspect_package, print_result=True),
    "factory-inspect-native": Command(native.prepare_input, print_result=True),
    "artifacts": Command(workflow.list_artifacts, print_result=True),
    "factory-issues": Command(workflow.factory_issues, print_result=True),
    "factory-isolate": Command(workflow.isolate_artifact, print_result=True),
    "workflow": Command(workflow.workflow),
    "preprocess": Command(workflow.preprocess),
    "intake": Command(workflow.intake),
    "resume": Command(workflow.resume),
    "report": Command(reports.report),
    "exploration": Command(reports.exploration, Access.READ),
    "compare-games": Command(reports.compare_games, Access.READ),
    "status": Command(reports.status, Access.READ),
    "runs": Command(reports.runs, Access.READ),
    "tasks": Command(reports.tasks, Access.READ),
    "task-status": Command(reports.task_status, Access.READ),
    "migrate-workspaces": Command(workflow.migrate_workspaces),
    "cleanup": Command(workflow.cleanup_tasks, Access.CLEANUP),
    "provide": Command(workflow.provide),
    "cancel": Command(workflow.cancel),
    "trace-export": Command(observability.trace_export, Access.READ, print_result=True),
    "trace-pin": Command(observability.trace_pin, print_result=True),
    "trace-retention": Command(observability.trace_retention, Access.RETENTION, print_result=True),
    "trace-session": Command(observability.trace_session, Access.READ, print_result=True),
    "trace-doctor": Command(observability.trace_doctor, Access.READ, print_result=True),
    "trace-health": Command(observability.trace_health, Access.READ, print_result=True),
    "agent-trace": Command(observability.agent_trace, Access.READ, print_result=True),
    "analyze-trace": Command(observability.analyze_trace),
    "review": Command(observability.review, print_result=True),
    "export-dataset": Command(observability.export_dataset, Access.READ, print_result=True),
    "compare-traces": Command(observability.compare_traces, Access.READ, print_result=True),
    "trace-owner": Command(observability.trace_owner, print_result=True),
    "inspect": Command(reports.inspect, Access.READ),
    "export-trace": Command(reports.export_trace, Access.READ),
    "context": Command(reports.context, Access.READ),
    "trace": Command(reports.trace, Access.READ),
}


def dispatch(args):
    root = args.project.resolve()
    if not (root / "config/application.toml").is_file():
        raise FrameworkError(ErrorCode.PROJECT_NOT_FOUND)
    if args.command in ("play", "workflow"):
        args.max_turns = workflow.planning_turn_limit(root, args.max_turns)
    if args.command == "serve-trace":
        from game_automation.reporting.live import serve_trace

        # The viewer opens a snapshot per request, so it has no use for a CLI store.
        serve_trace(root, args.run_id, port=args.port, interval=args.interval)
        return 0

    command = COMMANDS[args.command]
    readonly = command.access is Access.READ or (
        command.access is Access.RETENTION and not args.apply
    )
    store = (
        Store.open_readonly(root)
        if readonly
        else Store(root, allow_cleanup=command.access is Access.CLEANUP)
    )
    try:
        result = command.handler(store, args)
        if command.print_result:
            print_json(result)
            return 0
        return 0 if result is None else result
    finally:
        store.close()
