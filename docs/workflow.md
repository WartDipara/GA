# Composed APK workflow

The `workflow` CLI owns one business task and coordinates existing execution modules. It downloads
and inspects the complete APK list, then runs each APK's device and gameplay stages in input order.
Five download workers remain independent of the single active gameplay execution.

```powershell
uv run --locked game-auto workflow --input var/inputs/apks.json --instances 0 1
uv run --locked game-auto status <workflow_run_id>
uv run --locked game-auto trace <workflow_run_id> --follow
uv run --locked game-auto resume <workflow_run_id> --input var/inputs/apks.json
uv run --locked game-auto cancel <workflow_run_id>
```

The example requires two APK URLs and two distinct, already running MuMu instances with indices
0 and 1, assigned in URL order. Instance indices identify MuMu instances; they are not display IDs.
The scheduler does not create, boot, reset or recycle emulator instances. Existing device bindings
still enforce workspace isolation. Use a dedicated instance for each APK, including duplicate URLs.
When device preparation is selected, the workflow verifies each live instance and checks its
reservation before starting any APK downloads. A stopped owner's reservation is transferable. An
active owner's conflict identifies the owning task and execution status. Preparation acquires the
reservation atomically before installation or removal. A previous workspace's installed package
requires adoption or explicit release before takeover can remove it.

The default goal for new workflows is `explore`, using the encrypted local `default` credential
profile. It proceeds from login into reachable-content exploration. Use `--credentials <profile>`
and `--goal login-and-interact` or `--goal advance-battle` for an explicit alternative.
Existing submissions retain their recorded goal across resume and new batches.
`[gameplay].max_turns` in `config/application.toml` sets the default planning boundary for new
`workflow` and `play` submissions. Zero leaves planning unlimited; a positive integer bounds each
gameplay invocation. `--max-turns <count>` overrides that default, including `--max-turns 0`.
The resolved limit is recorded in the task input. Existing runs and new batches keep that recorded
value; editing the default does not rewrite historical inputs. A resume starts a fresh invocation
with the same limit, rather than granting a lifetime quota for the entire task. To change the limit
for prepared gameplay, start another `play --prepared-run <run_id> --goal explore` execution under
the same task, with the desired override; its verified progress and element catalog are retained.
`--adopt-existing` requires the installed APK fingerprint
to match, and preserves application data. Default fresh preparation removes an existing package
with the same package name, verifies its absence, then installs the downloaded APK. This clears
local app data; a resumed verified installation is retained. Completing the selected goal does not
establish whole-game coverage or battle settlement.

## Package routing

The default route installs the original APK. It keeps archive checks, AAPT2 metadata, file
identity, storage admission and device safeguards. It skips engine inventory, native analysis
and factory publication. Use `--package-factory` or `--no-package-factory` to override the
configured default for a new workflow. The resolved choice is part of the submitted input.
Resume and new batches retain it. Older submissions without the field use the original route.

The factory route inserts a per-APK `factory` stage before `environment` and `prepare`. A composition
without installation remains unchanged. The stage checks the original bytes, records engine
and ABI evidence, then selects the newest available [accepted replacement](preprocessing.md#artifact-catalog)
for the original run, APK index, MuMu index and live instance ID. A recreated instance with the
same index cannot inherit acceptance. Missing output blocks the workflow before
installation. Other APKs follow the normal stop-on-block policy. No Hook builder ships with this
release. An operator can prepare and publish a separate build under the same task while the
workflow is blocked, then resume the parent. A successful selection pins its revision across
resume and continuation. Isolation blocks reuse of the selection. Start a fresh workflow for
a different selection.

The installable APK owns the device reservation and action history. On direct-route recovery,
preflight checks the downloaded workspace even when preparation has no child execution yet.
The factory route uses the replacement workspace once bound. Each replacement has its
own preprocessing item. Republishing the same file keeps outstanding actions attached to that
workspace. Gameplay checks the installed fingerprint and records progress by task, device, APK
hash and credential profile. Startup acceptance permits attempting another goal. Only evidence
from that goal can establish success.

Device process, foreground, screen safety and action checks apply on both routes. Process-scoped
log collection runs when the pinned provider offers `device.logs`. Gameplay records its monitoring
configuration in the trace and outcome report. Neither route currently enables engine events.
An unsupported stream produces no missing-event alarm or factory issue.

## Composition

`apps/control-plane/src/workflow/assembly.ts` owns the runtime composition. Each `Stage` declares
its execution mode, required predecessor outputs, scope and capabilities. The control plane
validates the same composition at task submission and execution. Python's `kernel/workflow/inputs.py`
only prepares inputs for the selected stage. The scheduler passes execution IDs between adapters
and requests local credential validation when the selected stages include gameplay. Capability
requirements and credential availability are checked before preprocessing starts.

The default composition is stored in `config/application.toml`:

```toml
[workflow]
enable_package_factory = false
stages = ["preprocess", "environment", "prepare", "launch", "play", "report"]
```

For a shorter execution, override the selection without editing modules:

```powershell
uv run --locked game-auto workflow --input var/inputs/apks.json --stages preprocess report
uv run --locked game-auto workflow --input var/inputs/apks.json --instances 0 --stages preprocess environment prepare report
```

The second example requires one APK. Download-only composition needs neither instances nor a
credential profile. Removing a prerequisite while retaining its consumer is rejected. APK-scoped
stages form one contiguous group so that each APK finishes that group before the next APK starts.
Batch stages may follow the group, but cannot consume an individual APK's output as a batch result.
To connect another existing module, register its runtime `Stage` and input adapter, then include its
name in the composition.

After a verified `launch`, `play` runs the [game testing workflow](gameplay.md). Its core Agent
nodes and device actions settle through the same task-owned state and event writer.

## Checkpoints and evidence

The scheduler holds the existing process execution lock across the entire workflow. Child stages
use the same lock ownership rather than acquiring it again. Each child inherits the parent's pinned
manifest and shared resource references; this does not copy Skills or contracts. Child runs remain
inside the same task's `executions/` directory. There are no new business tables or log files.

The frozen `[workflow].total_timeout_seconds` setting defaults to 3,600 seconds. The kernel
records one wall-clock deadline before loading the execution manifest. The deadline applies across
stages, APKs and standalone `play`. Resume and `--new-batch` inherit an existing deadline, including
elapsed downtime. Work that needs a fresh budget requires a new task. The last five seconds are
reserved for settlement and new device actions are denied. On expiry the kernel cancels remaining
business calls and blocks further dispatch. An already-issued Android command can have an unknown
outcome. Report rendering occurs after business settlement and has a separate lifecycle.

SQLite `workflow.stage.*` events record stage starts, child execution bindings, completions,
interruptions and failures. Each attempt has its own span and monotonic `duration_ms`. An interrupted
attempt has unknown duration. Recovering a child's already committed success does not invent a
duration for its earlier execution. Detailed action and model timings remain in the child trace.
`status` projects stage and child states separately; `reports/workflow.json` saves that checkpoint view.
The workflow HTML trace links to child traces, and the task report indexes all execution reports.
Offline status and export commands never invoke devices or models.

Reports are finalized after the owning execution's business state commits, including failures and
cancellations. The report stage requests this final publication rather than generating a premature
index. Renderer failures have their own publication state and cannot change a successful stage into
a failed one. Use `game-auto report <run_id>` or `game-auto report --pending` to repair files without
replaying business work. See [Report finalization](report-finalization.md).

Use `game-auto serve-trace <workflow_run_id>` in another terminal to poll the whole task every three
seconds. The local page shows all stage states and the latest 200 task events, including durations,
and links to detailed stage traces. Refresh, pause and interval controls are built in. See
[debugging](debugging.md) for read-only boundaries and custom ports.

Resume the owning workflow, not its child execution. Successfully checkpointed stages are skipped;
an incomplete or blocked child resumes using its original run and action ledger. Even a child
created just before a crash is rediscovered before another child can be created for that step.
Existing device reconciliation rules inspect unknown outcomes before taking further actions. A
screen safety block preserves the affected device and permits independent APKs to continue on their
own instances. The workflow remains blocked until those missing results are resolved. Other blocked,
failed or cancelled children stop progression to the next APK. A terminal child is not
automatically replaced or retried. Cancelling the workflow reaches the active child's host checks
and prevents later stages from starting.

Keep the original URL file available when downloads require recovery; signed download URLs are
not stored in the workflow submission. Changing code or shared dependencies requires a new batch.
`resume --new-batch` creates a fresh workflow execution using the existing submitted composition.
It links successful child executions from the preceding batch, preserving APK workspaces and
instance bindings. Unfinished stages get new executions under the current pinned implementation.
Device stages still reconcile earlier actions against fresh observations; a new batch never grants
permission to replay an unknown action. Only identical task inputs and stage modes can continue this
way. Historical failures remain intact. To change composition, submit a new workflow instead.

Recovery reconstructs stage bindings from both child ownership and committed binding events.
Reused children retain their original immutable inputs, including across multiple new batches.
A completed stage must resolve to a successful child of the expected mode and the same task;
missing or conflicting bindings block recovery rather than replaying a completed operation.
Stage failure events retain the actual error and separate child status. A successful child does
not make an interrupted parent stage successful.

The scheduler has been compiled, but batch installation and sequential gameplay require a separate,
explicit real task with the necessary instances. Compilation does not prove device behavior.
