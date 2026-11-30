# Game testing workflow

## Workflow and roles

After the verified game launch, `play` enters the TypeScript testing workflow. The same workflow
serves login and interaction, reachable exploration, and native battle. Capture, foreground
return, explicit activation, and caller-supplied routines use the deterministic entry points.
The control plane owns state and device authorization. Plugins use JSON-RPC and handle device
access, image processing, credentials, and model transport as independent capabilities.

| Role | Responsibility |
| --- | --- |
| Test lead | Own the goal, select a Skill, request evidence, delegate an observation, or propose an action or a guarded battle plan. |
| Evidence judge | Independently assess the outcome of an action, observed identity or battle state, or the evidence for goal completion. |
| Interface worker | Read visible interface text, controls, and state from one screenshot. |
| Exploration worker | List visible entries and scroll candidates for the current viewport. |
| Comparison worker | Describe observable differences between a before and after image. |

Workers run only within a core Agent's one-question delegation. They return observations,
candidate explanations, and evidence gaps. Each returned fact cites an image passed to the worker.
The workflow handles one device action at a time. It persists the expected result and action
intent before dispatch, then checks local predicates or invokes the evidence judge. An unresolved
action remains in the ledger and blocks new device inputs until reconciled.

## Handoffs and Skills

For `advance-battle`, the test lead can propose one to five guarded taps in a single decision at a
visible victory. The routine executor resolves each later target from fresh accessible-control facts,
records the intent, and commits the next step only after matching stable exit evidence in the same
game process. On interruption it reuses the original pending action ID and checks fresh observations
before any further tap. The evidence judge accepts the complete sequence by citing the victory and
final observations and returning the visible next-stage marker. The verdict and goal completion are
committed together.

Trace records `gameplay.model.request` for each `ai.decide` invocation with role, configured model
and elapsed time. `gameplay.battle.plan` and `gameplay.battle.plan.execution` report separate model
call counts and total model-call time for planning and routine execution or acceptance, linked by
the plan event ID across recovery. These counts describe capability calls, including failed attempts.

A handoff includes the task goal, current observation, last verified milestone or interaction,
pending action, and a versioned index of retained execution records. The lead also receives bound
identity, subgoals, recent attempts, settled results, and user supplements. A judge receives the
specific question, action intent, recorded execution, and required observation IDs. A final verdict
needs every required citation. Missing evidence keeps the decision unknown and the action pending.
Each core response acknowledges the current handoff version. Key recorded exchanges are provided
up front. Both core roles can request a scoped transcript page by execution, call span, subgoal,
action, or observation. Each page is capped at 24 KiB of serialized UTF-8 JSON, and each excerpt at
1,536 bytes as an encoded JSON string. `next_before_sequence` pages backward. To continue one
record's text, reuse the filter with `before_sequence` set to its `seq + 1` and `offset` set to its
`next_offset`. Retained public model
messages and submitted inputs can be inspected without relying on the provider session. Missing
historical artifacts are recorded as unavailable.

Both core roles receive [Core agent execution](../skills/core-agent-execution/SKILL.md) every turn.
Role instructions and the active goal Skill are loaded by default. Entry, exploration,
battle, and recovery Skills can be requested by name. Workers receive only the assigned Skill.
A Skill can expose a game reference at `references/games/<package>/<version-code>.md` under its
own directory. The lead can request the matching reference if one is pinned in the batch. The
manifest digest, implementation files, shared Skills, references, and contracts are checked before
inference. Changed dependencies require a new batch. Submitted inputs preserve the actual text.

The lead receives sanitized images bounded to 1280 pixels on the long edge and 768 pixels on the
short edge. Each image declares its coordinate space. Perception targets and actions are expressed
in image pixels and validated when converted back to native coordinates. Reviewed images are the
only screenshot input. Raw screenshots remain in memory until the privacy gate decides their fate.
Device command status and authenticated entry are separate facts.
Use `game-auto provide <run_id> --text "..."` to add scoped user clarification before resuming the
owning workflow. Supplements cannot override kernel action restrictions.

Mandatory game or SDK entry terms for the configured test account are covered by the project's
standing authorization. The entry Skill checks required controls, avoids toggling accepted terms,
and distinguishes agreement acceptance from successful login. Optional consent and unrelated
contracts remain outside scope. Explicit task restrictions can narrow the authorization.

## Prepare and run

Choose an already-running dedicated MuMu instance from `game-auto emulators`. Its index identifies
a simulator, not a game character. Discovery prints its name and index. The provider resolves the
advertised ADB endpoint and verifies stable identity; the kernel never guesses a port.

```powershell
uv run --locked game-auto prepare-device --from-run <apk_run> --apk-index 0 --instance <index>
uv run --locked game-auto credentials default
uv run --locked game-auto play --prepared-run <device_run> --goal login-and-interact
uv run --locked game-auto play --prepared-run <device_run> --goal explore
uv run --locked game-auto play --prepared-run <device_run> --goal advance-battle
```

Add `--adopt-existing` to preparation only for an already installed matching APK. Full SHA-256
must match; application data and cached login are preserved. No fictitious install is recorded.
Credentials are entered at hidden prompts and encrypted for the current Windows user with DPAPI.
Only the profile reference reaches the model and trace. Credential input uses an owned ADB process's
stdin, suppresses output, and currently supports ASCII values without whitespace.

`capture` and `return-to-game` are explicit observation/foreground goals. `activate-game` permits a
controlled start after confirmed process exit. Returning verifies the original process lifetime;
a replacement process cannot silently count as a successful foreground return. Emulator creation
and automatic restart are outside this release.

## Guards, progress and recovery

Actions bind an APK workspace, instance, boot, process lifetime, focused display, rotation and current
target region. Every intent is durable before dispatch authorization. Fresh target comparison
rejects obsolete proposals. A transport error after dispatch remains uncertain.

Resume observes the device first. Recognition caches, server progress and execution history remain
separate data. Unknown resource-consuming actions are never replayed. Observed deviations may be
reconciled without claiming the expectation succeeded. The original small account, server and role
remain bound across batches; identity changes require attention.

Pending actions follow the kernel ledger. A failure before dispatch clears the pending proposal
only when no intent was created or the new intent was rejected. Unknown/executed intents retain
their action IDs for reconciliation, including failed cached routines. No new proposal may replace
an unresolved one. A clear verdict commits with the original action and observation references
before the lead's next decision or exploration inventory validation. Resume reads that receipt
without repeating the verdict. An interrupted exploration projection rebuilds coverage from the
ledger and retains missing evidence as unknown. An interrupted verification keeps the original
action available for reconciliation. Unresolved installation intents return to device preparation.
The kernel leaves a game with unresolved input available for fresh observation.

```powershell
uv run --locked game-auto resume <run_id>
uv run --locked game-auto resume <run_id> --new-batch
```

Normal resume requires unchanged code and shared Skills. Use `--new-batch` after an update: it links a new batch
to the same task and restores scoped progress. A credential profile replaced in place cannot silently
reuse another account's progress. Stable recovery categories have a persisted two-round limit.
Three repeated state/goal observations enter stall handling.

Time limits still apply to individual commands and model requests. A workflow invocation allows
up to 1,000 cycles before a resume is required. Optional `--max-turns <n>` also bounds the number of
lead decisions. At either limit, the workflow can settle pending work and stops new dispatches.

## Local execution and native battle

Perception returns frame differences and accessible targets. Canvas semantics remain unknown when
local evidence cannot identify them. Stability does not establish loading completion. Known
transition and battle waiting use local observations without per-frame model calls.

During updates, the lead identifies the stage and reports visible bytes or percentages. The kernel
compares observations from the same running process and stage. It estimates remaining time from
measured progress, bounds the wait to 2–60 seconds and samples again. Missing or unchanged readings
use bounded backoff. Two corroborated, increasing Android control readings from the same
process and update stage reset the no-progress clock. Waits respect the task deadline and never
send device input. This path is
available while an action is unknown, with the lead limited to observations and waiting.

Connection errors suspend new input while the kernel observes again after 3 and 10 seconds. The
judge can verify a specific visible client rejection or recovery backed by the original and current
observations. A generic error that persists remains an unknown cause. Owned Logcat snapshots are
available as diagnostics.

`--goal routine --routine <file.json>` accepts `gameplay-routine`: at most five steps, each with a
screen guard and explicit before/after predicates. Learned routines additionally require exact
sanitized image matching and bind APK, identity, process and layout. Only observed, verified,
low-risk tap/back transitions are learned. Sensitive screens and resource consumption are excluded.
A standalone routine commits each verified step with its next-step index. An interrupted action
is reconciled from fresh evidence before the next step. A deviated step ends the routine. A
historical execution with action records and no durable step index cannot automatically resume.
Mismatch exits the learned fast path.

Native battle prefers existing automatic combat/navigation. Advancement requires an observed
victory settlement and a subsequent changed stage marker. Skill selection, waiting and disappearing
enemies do not establish a cleared level. Real payment, external recharge and account deletion are
prohibited; in-game resources are permitted within the task.

## Review screens and actions

The operator owns screen and action approval. The batch freezes the review in
`config/application.toml` under `gameplay.screen_reviews`, keyed by the exact APK SHA-256. The
Android plugin applies the configured pixel masks in memory and checks the SHA-256 of the complete
RGB PNG. An unrecognized frame is discarded. A reviewed frame is eligible for evidence storage
and model input. Existing captures must pass the same review before they can be sent to a model.
Foreground launch and return can use process and focus evidence without capturing an image.

Review an independently obtained, already sanitized reference for each supported screen state.
Inspect the action and its possible consequences in the game before approving it. Real payments,
account deletion and ambiguous confirmation actions are outside the permitted catalog. Maintain
references at the native resolution. Masks use `[left, top, right, bottom]` with exclusive right
and bottom edges. All frames in one APK review use those masks.

```powershell
uv run --locked python tools/screen-review-digest.py <reviewed-sanitized-png>
```

```toml
[gameplay.screen_reviews."<apk-sha256>"]
masks = [[40, 120, 320, 180]]

[gameplay.screen_reviews."<apk-sha256>".frames]
"<frame-sha256>" = ["tap:480:600", "back"]
```

An empty action list approves observation only. The execution layer matches the action key against
the reviewed frame, and Android verifies that the complete frame still matches before dispatch.
Keys use native pixels and durations in milliseconds. The supported forms are `back`,
`tap:x:y`, `long_press:x:y:duration`, `swipe:x:y:end_x:end_y:duration` and
`credential:field:x:y`. Credential entry also requires a covered field and a unique matching
native input control. Other gestures cannot cross a mask.

The pipeline runs without per-frame approvals. An unrecognized frame is discarded immediately
and recorded. After a transient error, fresh captures fit within `observation_recovery_seconds`
(30 seconds by default) and the remaining task time before its closing reserve. A missing
policy or persistent mismatch blocks the affected APK with the last
checkpoint and unresolved action ID. Other APKs on their own instances continue automatically.
The final workflow remains blocked while any APK lacks required evidence.

Use `game-auto resume <run_id> --new-batch` after changing the reusable policy. Resuming with the
same policy uses `game-auto resume <run_id>`. Both paths keep the original task deadline,
reuse verified progress and reconcile unresolved actions under their original IDs.

The approval is reusable for the same APK and screen state. A mask can cover a region that changes
between captures if the task and approved gesture do not depend on that region. Changes outside
the masks require another reviewed reference. The repository ships with an empty review catalog.

## Evidence and reports

Evidence defaults to 4 GiB plus a 2 GiB free-space reserve. Admission includes artifacts and a
conservative allowance for SQLite events/indexes. Exhaustion retains the last durable checkpoint
and blocks new actions. Logcat windows use verified package PIDs and monotonic process start times.
Unsupported formats, changed lifetimes and isolated renderers are explicit limitations. Emulator
and system processes are not mixed into the game stream.
Windows are bounded snapshots, not a claim of complete continuous log capture.

```powershell
uv run --locked game-auto report <run_id>
uv run --locked game-auto export-trace <run_id> --format html
uv run --locked game-auto compare-games <first_run> <second_run>
```

Gameplay JSON/HTML show agent nodes, decisions, action paths, before and after evidence, AI calls,
deterministic steps, waiting, correction and cache statistics. Rebuilding them never contacts devices
or models. A delegation span links the issuing core turn, scoped question, supplied observations,
worker turn, duration and result. Interrupted requests remain visible with their recorded status.
Large traces use bounded HTML previews; complete events remain in SQLite and `trace`
streams them. Large context views identify their limited event window. The existing context
projection remains inspired by dsh-context.

Each action exposes `execution_duration_ms` and `execution_status`, joined by its span to the
host's existing monotonic call timer. Timing includes device execution checks and plugin overhead;
it excludes AI node calls, subsequent waiting, log collection and outcome review. Failed/incomplete
calls retain their elapsed time. Missing terminal records remain unknown, never zero. The HTML
report lists the 20 longest measured actions and shows timing beside each action record. Rebuilding
older reports uses their original call measurements without operating the device.

Cross-game comparison requires different package identities, matching frozen runtime sources and
recorded goal completion. Verify same-role restoration, scoped interaction coverage and battle
advancement against the execution evidence. Measure cache efficiency separately.

The Codex adapter uses App Server stdio and an isolated HTTP Responses provider with existing
OpenAI authentication, leaving global settings unchanged. The build records the detected CLI
version in each new batch.

Set `model` and `reasoning_effort` in `config/application.toml`. The five tables under
`[gameplay.agents]` are keyed by routing ID, for example `agent_tom` and `agent_ray`. Set
`job_title` to bind each job to a single agent and `describ` to describe its scope. The runtime
uses that agent's ID for calls, delegation, sessions and traces. Each table requires its own model
and effort. Supported effort settings are
`low`, `medium`, `high`, `xhigh`, and `max`. Model-specific availability depends on the
configured provider. Settings are frozen when
a batch is created. Create a new batch to use edited settings when resuming. The `ai.runtime`
event records the requested settings and the values reported by Codex. Changes to the application
configuration require a rebuild before creating a new batch.

See the
[official provider configuration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server).
Development verification uses compilation/syntax checking only. No mock, smoke or synthetic
inference tests are used. Bounded real game tasks retain separate acceptance evidence.
