"""Declare command names, options, and help text."""

import argparse
from pathlib import Path


def parser():
    cli = argparse.ArgumentParser(
        prog="game-auto",
        description="Game testing framework: skills, plugins, and end-to-end tracing",
    )
    cli.add_argument(
        "--project",
        type=Path,
        default=Path.cwd(),
        help="Repository root (default: current directory)",
    )
    commands = cli.add_subparsers(dest="command", required=True)
    exploration = commands.add_parser("exploration", help="Inspect the recorded exploration graph")
    exploration.add_argument("run_id")
    exploration.add_argument("--format", choices=["json"], default="json")
    submit = commands.add_parser("submit", help="Submit canonical JSON or a UTF-8 text document")
    source = submit.add_mutually_exclusive_group(required=True)
    source.add_argument("--task", type=Path)
    source.add_argument("--document", type=Path, help="UTF-8 TXT or Markdown; copied at submission")
    submit.add_argument("--key", help="Idempotency key")
    intake = commands.add_parser("intake", help="Parse and validate a task without starting a game")
    intake.add_argument("task_id")
    preprocessing = commands.add_parser("preprocess", help="Download and inspect a JSON APK list")
    preprocessing.add_argument("--input", type=Path, required=True)
    ownership = preprocessing.add_mutually_exclusive_group()
    ownership.add_argument("--key", help="Idempotency key for the submitted APK list")
    ownership.add_argument("--task-id", help="Attach preprocessing to an existing task")
    workflow = commands.add_parser("workflow", help="Run the composed APK workflow in list order")
    workflow.add_argument("--input", type=Path, required=True, help="Private APK URL JSON file")
    workflow.add_argument("--instances", type=int, nargs="+", help="One dedicated instance per APK")
    workflow.add_argument("--credentials", default="default", help="Local credential reference")
    workflow.add_argument(
        "--goal",
        default="explore",
        choices=["login-and-interact", "explore", "advance-battle"],
    )
    workflow.add_argument(
        "--max-turns",
        type=int,
        help="Override gameplay.max_turns in config/application.toml; zero means unlimited",
    )
    workflow.add_argument("--stages", nargs="+", help="Override the configured stage composition")
    workflow.add_argument("--adopt-existing", action="store_true")
    workflow.add_argument(
        "--package-factory",
        action=argparse.BooleanOptionalAction,
        help="Require an accepted factory output before installation",
    )
    workflow.add_argument("--key", help="Idempotency key for submission")
    emulators = commands.add_parser(
        "emulators", help="Discover and inspect existing MuMu instances"
    )
    emulators.add_argument("--instance", type=int, help="MuMu instance index")
    emulators.add_argument("--task-id", help="Attach discovery to an existing task")
    observe = commands.add_parser("observe", help="Capture the focused Android display")
    observe.add_argument("--instance", type=int, required=True, help="MuMu instance index")
    observe.add_argument("--task-id", help="Attach observation to an existing task")
    device = commands.add_parser(
        "prepare-device", help="Install a ready APK in a dedicated instance"
    )
    device_source = device.add_mutually_exclusive_group(required=True)
    device_source.add_argument("--from-run", help="Preprocessing run ID")
    device_source.add_argument("--artifact-id", help="Published artifact ID")
    device.add_argument("--apk-index", type=int, help="Zero-based APK list index for --from-run")
    device.add_argument("--instance", type=int, required=True, help="Dedicated MuMu instance index")
    publish = commands.add_parser("factory-publish", help="Publish a device-accepted APK")
    publish.add_argument("acceptance_run", help="Successful activate-game run")
    publish.add_argument("--original-run", help="Original APK preprocessing execution")
    publish.add_argument("--original-index", type=int, help="Original APK index")
    publish.add_argument("--issue", help="Returned issue resolved by this replacement")
    inventory = commands.add_parser(
        "factory-inspect-engine", help="Inspect engine and ABI evidence"
    )
    inventory.add_argument("--from-run", required=True, help="Preprocessing run ID")
    inventory.add_argument("--apk-index", type=int, required=True, help="Zero-based APK list index")
    native = commands.add_parser(
        "factory-inspect-native", help="Prepare a verified library for offline native analysis"
    )
    native.add_argument("--from-run", required=True, help="Preprocessing run ID")
    native.add_argument("--apk-index", type=int, required=True, help="Zero-based APK list index")
    native.add_argument(
        "--abi", required=True, help="Exact Android ABI from factory-inspect-engine"
    )
    native.add_argument("--library", required=True, help="Exact shared library filename")
    catalog = commands.add_parser("artifacts", help="List available factory artifacts")
    catalog.add_argument("--package", help="Exact Android package name")
    catalog.add_argument("--before", type=int, help="Cursor from the preceding page")
    issues = commands.add_parser("factory-issues", help="List failures returned to the factory")
    issues.add_argument("--before", type=int, help="Cursor from the preceding page")
    isolate = commands.add_parser(
        "factory-isolate", help="Exclude a published artifact from selection"
    )
    isolate.add_argument("artifact_id")
    isolate.add_argument("--reason", required=True)
    release = commands.add_parser(
        "release-device", help="Release a settled reservation without deleting evidence or app data"
    )
    release.add_argument("reservation_run", help="Execution that originally reserved the instance")
    release.add_argument(
        "--apply", action="store_true", help="Apply the release; otherwise preview"
    )
    device.add_argument(
        "--adopt-existing",
        action="store_true",
        help="Bind an installed matching APK without reinstalling",
    )
    credentials = commands.add_parser(
        "credentials", help="Save credentials in the local DPAPI vault"
    )
    credentials.add_argument("profile", help="Local credential reference")
    play = commands.add_parser("play", help="Execute a gameplay task in a prepared workspace")
    play.add_argument("--prepared-run", required=True)
    play.add_argument("--credentials", default="default", help="Local credential reference")
    play.add_argument(
        "--goal",
        default="capture",
        choices=[
            "capture",
            "return-to-game",
            "activate-game",
            "routine",
            "login-and-interact",
            "explore",
            "advance-battle",
        ],
    )
    play.add_argument("--routine", type=Path, help="Guarded JSON routine, at most five steps")
    play.add_argument(
        "--max-turns",
        type=int,
        help="Override gameplay.max_turns in config/application.toml; zero means unlimited",
    )
    runs = commands.add_parser("runs", help="List recent runs with their task subjects and states")
    runs.add_argument("--limit", type=int, default=20)
    tasks = commands.add_parser("tasks", help="List business task workspaces")
    tasks.add_argument("--limit", type=int, default=20)
    task_status = commands.add_parser(
        "task-status", help="Rebuild a task's offline execution index"
    )
    task_status.add_argument("task_id")
    commands.add_parser("migrate-workspaces", help="Group legacy execution folders by task")
    cleanup = commands.add_parser("cleanup", help="Preview or delete task files and SQLite history")
    selection = cleanup.add_mutually_exclusive_group()
    selection.add_argument("--task-id", action="append", help="Task to remove; may be repeated")
    selection.add_argument("--all", action="store_true", help="All tasks, including orphan folders")
    selection.add_argument("--missing", action="store_true", help="Tasks whose folders are missing")
    cleanup.add_argument("--apply", action="store_true", help="Permanently apply the deletion")
    resume = commands.add_parser("resume")
    resume.add_argument("run_id")
    resume.add_argument("--input", type=Path, help="Original APK list if downloads need recovery")
    resume.add_argument(
        "--new-batch",
        action="store_true",
        help="Continue the same task with current code and pinned shared Skill versions",
    )
    report = commands.add_parser("report", help="Rebuild outcome reports without replaying work")
    report.add_argument("run_id", nargs="?")
    report.add_argument("--pending", action="store_true", help="Retry pending report publications")
    compare = commands.add_parser("compare-games", help="Compare cross-game acceptance evidence")
    compare.add_argument("first_run")
    compare.add_argument("second_run")
    for name in ("status", "cancel"):
        commands.add_parser(name).add_argument("run_id")
    provide = commands.add_parser(
        "provide", help="Add information to a blocked run without overwriting its original input"
    )
    provide.add_argument("run_id")
    provide.add_argument("--text", required=True)
    trace = commands.add_parser("trace")
    trace.add_argument("run_id")
    trace.add_argument("--follow", action="store_true")
    inspect = commands.add_parser("inspect")
    inspect.add_argument("run_id")
    inspect.add_argument("--span", required=True)
    context = commands.add_parser(
        "context", help="Inspect the read-only context projection and reported usage"
    )
    context.add_argument("run_id")
    context.add_argument(
        "--json", action="store_true", help="Print the complete browser read model"
    )
    export = commands.add_parser("export-trace")
    export.add_argument("run_id")
    export.add_argument("--format", choices=["html"], default="html")
    viewer = commands.add_parser("serve-trace", help="Poll task traces in a local read-only viewer")
    viewer.add_argument("run_id", nargs="?", help="Optional execution to open initially")
    viewer.add_argument(
        "--port", type=int, default=8767, help="Loopback port; zero selects a free port"
    )
    viewer.add_argument(
        "--interval", type=int, default=3, help="Polling interval, 1 through 60 seconds"
    )
    add_observability_commands(commands)
    return cli


def add_observability_commands(commands):
    export_otlp_command = commands.add_parser(
        "trace-export", help="Write a metadata-only compressed OTLP/JSON export"
    )
    export_otlp_command.add_argument("run_id")
    retention = commands.add_parser(
        "trace-retention", help="Preview eligible old tasks; --apply uses coordinated cleanup"
    )
    retention.add_argument("--days", type=int)
    retention.add_argument("--apply", action="store_true")
    pin = commands.add_parser(
        "trace-pin", help="Protect or release a task from age-based retention"
    )
    pin.add_argument("run_id")
    choice = pin.add_mutually_exclusive_group(required=True)
    choice.add_argument("--pin", dest="pinned", action="store_true")
    choice.add_argument("--unpin", dest="pinned", action="store_false")
    session = commands.add_parser(
        "trace-session", help="Inspect a task's execution and recovery timeline"
    )
    session.add_argument("run_id")
    session.add_argument("--before", type=int, default=0)
    session.add_argument("--limit", type=int, default=50)
    doctor = commands.add_parser("trace-doctor", help="Check retained trace integrity without AI")
    doctor.add_argument("run_id")
    health = commands.add_parser("trace-health", help="Read recorded writer overhead measurements")
    health.add_argument("run_id")
    export = commands.add_parser("agent-trace", help="Export semantic Agent spans as JSON")
    export.add_argument("run_id")
    analyze = commands.add_parser("analyze-trace", help="Ask AI about retained execution evidence")
    analyze.add_argument("run_id")
    analyze.add_argument("--question", required=True)
    review = commands.add_parser("review", help="Append an evidence-backed human quality label")
    review.add_argument("run_id")
    review.add_argument("--span", required=True)
    review.add_argument(
        "--metric", choices=("accuracy", "tool_correctness", "task_completion"), required=True
    )
    review.add_argument("--label", choices=("pass", "fail", "unknown"), required=True)
    review.add_argument("--evidence", nargs="+", required=True)
    review.add_argument("--note", required=True)
    review.add_argument("--actor-ref", default="local_operator")
    dataset = commands.add_parser(
        "export-dataset", help="Rebuild a task's local human-label dataset"
    )
    dataset.add_argument("task_id")
    compare = commands.add_parser(
        "compare-traces", help="Compare recorded versions and quality coverage"
    )
    compare.add_argument("first_run")
    compare.add_argument("second_run")
    owner = commands.add_parser(
        "trace-owner", help="Associate an opaque caller reference with a run"
    )
    owner.add_argument("run_id")
    owner.add_argument("--actor-ref", required=True)
