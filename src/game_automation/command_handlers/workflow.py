"""Translate workflow commands into task submissions and execution requests."""

import asyncio
import getpass
import json
import tomllib

from game_automation.cli_output import execution_result, print_json
from game_automation.contracts import validate
from game_automation.errors import ErrorCode, FrameworkError
from game_automation.kernel.workflow.gameplay import gameplay_task
from game_automation.kernel.workflow.intake import read_document
from game_automation.kernel.workflow.preprocessing import read_batch
from game_automation.kernel.workflow.runner import execute, new_run
from game_automation.kernel.workflow.scheduler import workflow_task
from game_automation.kernel.workflow.test_package import preparation_task
from game_automation.plugin_sdk.credentials import save_profile
from game_automation.utilities.files import FileLock


def planning_turn_limit(root, requested_limit):
    maximum = requested_limit
    if maximum is None:
        application = tomllib.loads((root / "config/application.toml").read_text(encoding="utf-8"))
        maximum = application.get("gameplay", {}).get("max_turns", 0)
    if isinstance(maximum, bool) or not isinstance(maximum, int) or maximum < 0:
        raise FrameworkError(
            ErrorCode.INVALID_CONTRACT,
            "The planning-turn limit must be a non-negative integer; zero means unlimited",
        )
    return maximum


def play(store, args):
    root = store.root
    routine = None
    if args.routine:
        routine = json.loads(args.routine.read_text(encoding="utf-8"))
        validate(root / "contracts/v1", "gameplay-routine", routine)
    if (args.goal == "routine") != (routine is not None):
        raise FrameworkError(ErrorCode.INVALID_CONTRACT, "Routine input and goal must match")
    task = gameplay_task(
        store,
        args.prepared_run,
        args.credentials,
        args.goal,
        routine["steps"] if routine else None,
        args.max_turns,
    )
    task_id = store.run(args.prepared_run)["task_id"]
    return start_execution(store, task_id, "gameplay", task)


def release_device(store, args):
    from game_automation.kernel.report_finalization import finalize_reports

    with FileLock(store.var / "execution.lock"):
        result = store.release_device(args.reservation_run, apply=args.apply)
        if args.apply:
            result["publication"] = finalize_reports(store, args.reservation_run)
    print_json(result)


def submit(store, args):
    root = store.root
    task = (
        read_document(args.document)
        if args.document
        else json.loads(args.task.read_text(encoding="utf-8-sig"))
    )
    validate(root / "contracts/v1", "document" if args.document else "task", task)
    print_json({"task_id": store.submit(task, args.key)})


def emulators(store, args):
    if args.instance is not None and args.instance < 0:
        raise FrameworkError(ErrorCode.DEVICE_SELECTION_REQUIRED, "Instance index is negative")
    task = {
        "kind": "emulator_discovery",
        "target": "mumu",
        "instance_index": args.instance,
        "capture": False,
    }
    task_id = args.task_id or store.submit(task)
    return start_execution(store, task_id, "emulators", task)


def observe(store, args):
    if args.instance < 0:
        raise FrameworkError(ErrorCode.DEVICE_SELECTION_REQUIRED)
    task = {
        "kind": "device_observation",
        "target": "mumu-observation",
        "instance_index": args.instance,
    }
    task_id = args.task_id or store.submit(task)
    return start_execution(store, task_id, "observation", task)


def prepare_device(store, args):
    if args.instance < 0:
        raise FrameworkError(ErrorCode.DEVICE_SELECTION_REQUIRED)
    if args.artifact_id and args.apk_index is not None:
        raise FrameworkError(ErrorCode.INVALID_CONTRACT, "--apk-index requires --from-run")
    if not args.artifact_id and args.apk_index is None:
        raise FrameworkError(ErrorCode.INVALID_CONTRACT, "--apk-index is required with --from-run")
    task = preparation_task(
        store, args.from_run, args.apk_index, args.instance, args.adopt_existing,
        artifact_id=args.artifact_id,
    )
    task_id = store.run(task["source_run"])["task_id"]
    return start_execution(store, task_id, "device", task)


def publish_artifact(store, args):
    if (args.original_run is None) != (args.original_index is None):
        raise FrameworkError(
            ErrorCode.INVALID_CONTRACT, "Provide both --original-run and --original-index"
        )
    original = None
    if args.original_run is not None:
        original = {"run_id": args.original_run, "index": args.original_index}
    return store.publish_artifact(args.acceptance_run, args.issue, original)


def list_artifacts(store, args):
    return store.list_artifacts(args.package, args.before)


def factory_issues(store, args):
    return store.factory_issues(args.before)


def isolate_artifact(store, args):
    store.isolate_artifact(args.artifact_id, args.reason)
    result = {"artifact_id": args.artifact_id, "available": False}
    return result


def workflow(store, args):
    root = store.root
    task = workflow_task(
        root,
        args.input,
        args.instances,
        args.credentials,
        args.goal,
        args.max_turns,
        args.stages,
        args.adopt_existing,
        args.package_factory,
    )
    task_id = store.submit(task, args.key)
    return start_execution(store, task_id, "workflow", task, args.input)


def preprocess(store, args):
    root = store.root
    submission = read_batch(args.input, root / "contracts/v1")
    task_id = args.task_id or store.submit(submission, args.key)
    return start_execution(store, task_id, "preprocessing", submission, args.input)


def intake(store, args):
    task_id = args.task_id
    return start_execution(store, task_id, "intake")


def resume(store, args):
    run_id = args.run_id
    if store.run_task(run_id).get("workflow_run"):
        raise FrameworkError(
            ErrorCode.WORKFLOW_INVALID, "Resume the owning workflow instead of its child"
        )
    if args.new_batch:
        previous = store.run(run_id)
        run_id = new_run(store, previous["task_id"], previous["mode"], store.run_task(args.run_id))
        store.event(run_id, "run.continued_from", {"run_id": args.run_id})
        print_json({"run_id": run_id, "continued_from": args.run_id})
    asyncio.run(execute(store, run_id, args.input))
    return execution_result(store, run_id)


def migrate_workspaces(store, args):
    from game_automation.storage.layout import relocate

    print_json(relocate(store))


def cleanup_tasks(store, args):
    from game_automation.reporting.history import write_history
    from game_automation.storage.cleanup import cleanup

    result = cleanup(
        store,
        args.task_id,
        all_tasks=args.all,
        missing=args.missing,
        apply=args.apply,
    )
    if args.apply:
        write_history(store)
    print_json(result)


def provide(store, args):
    store.supplement(args.run_id, args.text)
    print_json({"saved": True, "run_id": args.run_id})


def cancel(store, args):
    store.cancel(args.run_id)
    print_json({"cancel_requested": True, "run_id": args.run_id})


def credentials(store, args):
    username = getpass.getpass("Username (hidden): ")
    password = getpass.getpass("Password (hidden): ")
    save_profile(store.root, args.profile, username, password)
    result = {"saved": True, "profile": args.profile}
    print_json(result)


def start_execution(store, task_id, mode, task=None, source=None):
    # Print the IDs before doing any work so another terminal can follow the run.
    run_id = new_run(store, task_id, mode, task)
    identifiers = {"task_id": task_id, "run_id": run_id}
    print_json(identifiers)
    asyncio.run(execute(store, run_id, source))
    return execution_result(store, run_id)
