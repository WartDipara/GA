# APK preprocessing

## Artifact catalog

The initial catalog publishes an APK from a successful `activate-game` execution with matching
preprocessing metadata, installed APK identity, and foreground evidence. The current scope is
foreground activation on the same verified MuMu instance. Gameplay and native probe acceptance
are future increments.

```powershell
uv run --locked game-auto factory-publish <activation_run>
uv run --locked game-auto artifacts --package <package_name>
uv run --locked game-auto prepare-device --artifact-id <artifact_id> --instance <index> --adopt-existing
uv run --locked game-auto play --prepared-run <device_run> --goal activate-game
uv run --locked game-auto factory-isolate <artifact_id> --reason "<reason>"
```

Publication stores a manifest and `.version` under the acceptance execution and reuses the APK
owned by its preprocessing run. Listing returns up to 50 available entries, a catalog revision,
and a `next_before` cursor for `artifacts --before`. Catalog-bound runs inherit the source task
through the explicit artifact reference. Isolation excludes the artifact from future run creation.
Existing executions retain their recorded binding.

### Supplying a replacement

A blocked [factory workflow](workflow.md#package-routing) reports its original preprocessing
run and APK index. For a separately built candidate, use a new private input list containing
that candidate URL. Attach it to the original business task and use the assigned instance.
The example assumes one candidate and a dedicated instance. Normal installation can remove an
existing package and its data. Follow the [device preparation rules](device-preparation.md).

```powershell
uv run --locked game-auto preprocess --task-id <task_id> --input var/inputs/candidate.json
uv run --locked game-auto prepare-device --from-run <candidate_run> --apk-index 0 --instance <index>
uv run --locked game-auto play --prepared-run <device_run> --goal activate-game
uv run --locked game-auto factory-publish <activation_run> --original-run <original_run> --original-index <apk_index>
uv run --locked game-auto resume <workflow_run> --input var/inputs/apks.json
```

Both original fields are required together. The catalog verifies task ownership, matching package
names, different SHA-256 digests and the candidate's startup evidence. The operator declares the
build relationship. These checks do not establish how the candidate was built or which code it
contains. An ordinary publication without that relationship remains available by explicit ID.
The acceptance scenario and the requested test goal are separate fields in new failure records.

Engine inventory runs on the factory route or on demand before native library preparation.

```powershell
uv run --locked game-auto factory-inspect-engine --from-run <original_run> --apk-index <index>
```

The inventory records ABI coverage, engine candidates and supporting archive entries.
Older preprocessing metadata with an inventory remains readable. An absent engine indicates
missing or conflicting markers.
Probe capabilities require independent device evidence.

## Factory feedback

When a catalog-bound preparation or game execution fails, its execution report includes factual
failure evidence and the Evidence Judge's disposition when review completes within the deadline.
The failed state, factual record, and report request commit together. Open the execution's
Outcome report for the recorded reproduction references, expected and actual results, device
and APK versions, unresolved actions, and attribution status. The report marks comparable
attempts and unattached log evidence explicitly. An unavailable review leaves the execution
result intact. A return requires a cited package validation or installation rejection event.

```powershell
uv run --locked game-auto factory-issues
uv run --locked game-auto factory-publish <replacement_activation_run> --issue <issue_id>
```

A replacement must be a different accepted build of the affected package within the same task.
For a linked build, repeat its original run and index when publishing the replacement.
Its manifest and subsequent test bindings refer to the original issue. Publishing never starts
a retest automatically.

Preprocessing reads a JSON list, downloads each APK, and prepares compact metadata for device
preparation. Its output is an APK workspace and metadata. Live downloads and APK-tool behavior
are verified by recorded preprocessing executions.

## Input and commands

Put a private UTF-8 JSON file under local `var/inputs/`:

```json
{
  "apkUrls": ["https://example.com/game.apk"]
}
```

The interface accepts 1 through 1,000 HTTP(S) addresses in list order. Each list entry gets a
separate workspace, including repeated addresses or packages. URL userinfo, fragments, and
whitespace are rejected. The input file is limited to 4 MiB. No HTTP server or model call is
involved.

```powershell
uv run --locked game-auto preprocess --input var/inputs/apks.json
uv run --locked game-auto runs --limit 20
uv run --locked game-auto status <run_id>
uv run --locked game-auto trace <run_id> --follow
uv run --locked game-auto resume <run_id> --input var/inputs/apks.json
```

Keep the input file private and available for recovery. The framework stores ordered URL digests,
not URL copies. The plugin reads the caller-owned file and verifies the requested URL's digest
before use. Query credentials are never copied into recorded RPC inputs, traces, or checkpoints.
Changed URLs or list order require a new batch; `--input` may point to a moved file with the same
list. An optional `--key` deduplicates the submitted list; each preprocess command still creates a
new execution run.

## Prerequisites and disk admission

Each execution or recovery starts with `apk.preflight`. It resolves AAPT2, runs its `version`
command with a ten-second deadline, checks its identity, and records the result before any network
probe or APK download. Missing, invalid, or unstartable tools block the batch. Workers use the
resolved executable from that check; they do not independently choose another SDK version.

Before starting any APK download, the kernel asks `apk.plan` for every item's storage budget. Header
probes run with the configured worker limit. HEAD is preferred; if it cannot determine a size, a
streamed GET with `Range: bytes=0-0` inspects headers without reading or saving the body. If both
probes fail or size remains unknown, the full configured `max_apk_bytes` limit is budgeted for that
entry, rather than treating unknown size as zero. An oversized declared APK rejects the batch before
downloading.

Required free space is the sum of:

- All pending APK budgets, including queued entries and repeated URLs.
- A 10% margin on those budgets.
- 16 MiB per APK for work files, checkpoints, metadata, and tracing.
- A 2 GiB reserve that should remain free.

The last three settings are configurable in `[storage]` in `config/application.toml` and are frozen
with the run. They must be positive; the percentage must be 1 through 100. Disk checks use the run
directory's filesystem, rather than an assumed system drive. Every execution mode checks the reserve
before business work; APK preprocessing additionally estimates its whole batch. Run creation and
small tracking files precede admission.

`status` includes the latest `storage` estimate, item budgets, and their basis. Each complete check
has its own artifact and `preprocessing.storage.checked` event; recovery preserves earlier checks.
Insufficient space produces `DISK_SPACE_INSUFFICIENT`, a CLI warning with required and available
bytes, a blocked run, and exit code 2. No APK download worker starts for a rejected batch. Release
space and use the existing `resume --input` command to estimate again.

On recovery, an existing `application.apk` needs no download budget; the worker must still verify
its saved hash before reuse. A complete `download.part` also receives zero download budget when its
checkpoint records completion or its saved count equals the known total. This only permits local
verification: the worker checks the prefix hash and archive CRCs before promotion. Admission does
not claim that these checks already passed. Neither path needs a remote size probe. If the file
disappears or verification fails, no replacement download can spend that zero budget.

An archive that fails validation is marked invalid so the next admission can budget a fresh
download. Other partial files conservatively receive the full download budget, since a server may
require a restart. APKs are inspected without extracting their contents, and promotion from
`download.part` is a rename, so no second full APK copy is budgeted.

The admitted budget is also enforced against response headers and streamed bytes. A larger or
changed resource cannot silently exceed it: `DISK_BUDGET_EXCEEDED` blocks the batch for a new
estimate on resume. Each worker checks current free space before transfer and before every 256 KiB
write, allowing headroom for five concurrent chunks. A storage error stops queued dispatch and
cancels active workers. These checks do not reserve filesystem blocks against other applications;
sudden external consumption or hardware failure can still interrupt a write. Actual disk-full errors
are classified explicitly and checkpoints are retained when persistence remains possible.

## Downloads and recovery

The kernel maintains a FIFO queue with five workers by default. With 50 URLs, at most five APKs are
being processed and the other 45 wait initially. A slot is released after download, validation, and
metadata inspection finish or the item fails. Completion order can differ from input order; status
and the final summary retain input order. `preprocessing.download_workers` can reduce the worker
count from five down to one; values outside 1 through 5 are rejected.

Each active APK has its own plugin process and download worker thread. The thread owns its HTTP
client, files, checkpoint state, and metadata inspection. File hashing, ZIP inspection, and stdio
may use auxiliary threads; the limit controls APK workers, not the total OS thread count.

Downloads stream to `download.part`. Data is flushed and synced at 8 MiB, after 30 seconds when
another chunk arrives, and on transfer exit. An atomic checkpoint records the byte count and prefix
SHA-256. Recovery truncates bytes beyond the last checkpoint and verifies the saved prefix hash.
Completed APKs are hash-checked before local reuse. A local hash mismatch blocks the item rather
than silently trusting the file. The verified prefix hash state is reused for append operations and
retries instead of reading the whole prefix again. Before append, the worker checks file identity,
size, and modification time under its workspace lock.

Resumption uses Range and If-Range only with a strong ETag. Partial responses must agree on offset,
total length, ETag, and the final resource URL digest. A full response replaces the partial file;
changed resources or rejected ranges restart from zero. Servers without strong validators restart
instead of appending uncertain bytes. Transient network failures, HTTP 408/429, and server errors
retry automatically. Invalid client/proxy configuration and certificate validation failures are not
treated as transient network failures. Other item failures block the item; remaining items continue
unless the failure concerns storage, cancellation, tracing, or a missing AAPT2 tool.

Probes and downloads follow at most ten redirects explicitly. Intermediate responses are closed
without reading their bodies, and each target must use HTTP(S) without URL userinfo. Redirect events
contain hop counts and status codes, not raw URLs.

Queued items appear as `queued`, then `running`, `ready`, `blocked`, or `incomplete`. The kernel
reserves an individual span at enqueue time; interleaved progress and errors are matched by span
rather than by the most recently started APK. Single-item failures release their slot for the next
queued entry. Cancellation, trace persistence failure, or an unexpected kernel error stops new
dispatch and cancels the other workers before the run is finalized.

Ctrl+C leaves preprocessing blocked and resumable. The explicit `cancel` command is terminal.
Completed transfers awaiting archive inspection can finish locally on resume without another GET.
This also covers interruption after the final byte checkpoint but before the completion flag was
saved: a matching known total triggers local verification rather than a range request past EOF.
Unknown-length downloads without a saved completion flag are not assumed complete.

## Long-running execution and retries

By default, `apk_timeout_seconds`, `batch_timeout_seconds`, and `max_attempts` are zero. Zero
disables the corresponding overall duration or automatic attempt limit. A healthy download is not
stopped after one hour, and a batch is not stopped after one day. Positive values opt into hard
duration limits or a per-invocation attempt limit.

Individual network connect/read/write operations still use `request_timeout_seconds` (30 seconds by
default). This measures I/O inactivity rather than the complete file transfer's duration. Plugin
initialization and health checks retain their own 30-second deadlines, and AAPT2 commands have
separate finite deadlines. Cancellation and trace-persistence failure remain effective while a
download or retry wait is in progress.

Transient failures use exponential backoff, initially one second and capped by `retry_max_seconds`
(300 seconds by default). Successful byte progress resets this backoff. A valid server
`Retry-After`, whether seconds or an HTTP date, can request a longer wait; the backoff cap never
shortens that server wait. Failed attempts, scheduled waits, and active waits appear in the trace.
`status` exposes the current item's retry information. A waiting item retains its APK worker slot.

Checkpoints persist the next permitted attempt time and the backoff state, including failures before
the first body byte. Recovery observes that time instead of retrying immediately. Size probes
respect an existing cooldown without making another request. A probe that receives a retryable error
with `Retry-After` saves the cooldown, stops further probes for that entry, and uses the
conservative size limit for admission. After admission, the worker waits and proceeds automatically.
Recovery after a stopped process still uses the explicit `resume` command.

If a positive item deadline is configured and a wait will not fit, the item is blocked with
`DOWNLOAD_RETRY_DEFERRED`; its saved retry time survives. An unsupported numeric wait larger than
ten digits also blocks explicitly. The kernel's configured deadlines remain authoritative.

ZIP structure, manifest presence, and entry CRCs are checked before atomic promotion to
`application.apk`. The default size limit is 8 GiB; archive inspection also bounds entry count and
declared expansion size. SHA-256 identifies local bytes, not publisher authenticity. No signature
verification is claimed. Limits and deadlines are in the frozen preprocessing configuration.

## Metadata and isolation

Android SDK Build Tools must provide AAPT2. Resolution uses `GAME_AUTO_AAPT2`, the existing
`AAPT2_CMD` override, PATH, or SDK build-tools directories. Tool invocation uses an argument array.
The implementation follows the local utility's AAPT2 approach without importing that utility or
requiring its installation directory.

| Field                        | Meaning                                                                 |
| ---------------------------- | ----------------------------------------------------------------------- |
| `apkName`                    | Default application label; package name if no default label is reported |
| `packageName`                | Manifest package identifier                                             |
| `versionName`, `versionCode` | Values reported by AAPT2, or null when absent                           |
| `sizeBytes`, `sha256`        | Downloaded file size and content identity                               |

Each workspace is `var/tasks/<task_id>/executions/<run_id>/apks/apk_<index>/`, containing
`application.apk`,
`download.json`, `metadata.json`, and `work/tmp/`. A process handles one APK; work and temporary
directories are separate for every item. This is filesystem and process isolation, not an OS sandbox
or an isolated Android device. Remote filenames and package names never choose local paths.
The task's `apks/index.json` points to these workspaces. Device preparation and gameplay inherit
the preprocessing task; they do not create another business task or copy its APK.

An OS-owned `workspace.lock` covers the complete item operation. A second worker cannot rewrite the
same workspace while an earlier process still owns it, including during recovery after an
interrupted host. Worker events cross to the plugin's RPC event loop through thread-safe futures;
only that loop uses the stdio peer. SQLite and kernel state changes stay on the kernel event-loop
thread. Download threads never share a database connection or another APK's mutable state.

Installation and publication use the latest item checkpoint for the selected run and index.
A queued, running or blocked retry supersedes any earlier ready record. Detailed download
progress remains in the trace and status view.

The kernel validates metadata, writes each `metadata.json`, and publishes
`artifacts/preprocessing.json` as the batch summary. Status includes per-item results and the latest
recorded progress. Calls, retry attempts, checkpoints, and AAPT2 output remain inspectable through
the existing trace commands and offline HTML export. Failed trace persistence stops further work.

References: [HTTP range semantics](https://www.rfc-editor.org/rfc/rfc9110.html#name-range),
[Retry-After](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3),
[HTTPX streaming](https://www.python-httpx.org/async/#streaming-responses), and
[AAPT2](https://developer.android.com/tools/aapt2).
