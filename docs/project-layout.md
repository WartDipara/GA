# Source layout

Top-level directories separate runtime instructions, protocols, plugin processes and framework code.
They do not mirror every workflow stage with an empty package or placeholder plugin.

```text
config/                         Application settings and capability/Skill bindings
contracts/v1/                   Shared JSON schemas and input examples
docs/                           Current architecture and operating instructions
plugins/<capability>/           Independent stdio process implementations and manifests
skills/<skill>/                 Shared runtime AI instructions and reference material
tools/                          Maintained build and contract-generation tools
apps/control-plane/src/
  service.ts                    TypeScript execution service
  kernel/
    host.ts                     Public entry point for capability calls and device actions
    capability-authorization.ts Capability admission and durable dispatch checks
    plugin-process.ts           One plugin process and its JSON-RPC transport per attempt
    plugin-requests.ts          Child RPC requests within the owning call scope
    call-retries.ts              Retry eligibility, deadlines and attempt correlation
    host-trace.ts                Capability call evidence and write-failure propagation
  storage/
    store.ts                    Command validation and the sole SQLite writer transaction
    run-state.ts                Execution state transitions and report requests
    action-ledger.ts            Device intent, dispatch and outcome transitions
    trace-writer.ts             Durable trace, execution segments and artifacts
  workflow/                     Batch scheduler, lifecycle and recovery
  exploration/
    catalog.ts                  Stable entry point for the exploration directory
    catalog-directory.ts        Identity-scoped catalog reads and writes
    catalog-neighborhood.ts     Bounded page previews and verified one-hop edges
    catalog-context.ts          Bounded planning context from retained evidence
    inventory-ingest.ts         Page, element and locator updates from one observation
    catalog-actions.ts          Action association, outcome projection and proof reconciliation
  gameplay/
    perception.ts               Observation sampling and low-cost visual facts
    routine.ts                  Shared routine execution, reconciliation and step settlement
    routine-guards.ts           Local predicates and exit evidence policy
    battle-plan.ts              Victory plan lifecycle and independent acceptance
    model-requests.ts           Model capability timing and request counts
  reporting/                    Publication policy, component timing and minimal outcome reports
  utilities/                    File, value, hashing, redaction and capacity helpers
packages/contracts/src/         Shared generated contract validation and structured errors
packages/plugin-sdk/src/        Bounded JSON-RPC streams and child-process lifecycle
src/game_automation/
  __init__.py                   Package version metadata only
  __main__.py                   python -m game_automation entry
  cli.py                        Command-line entry point and process errors
  cli_arguments.py              Command names, options and help text
  cli_dispatch.py               Command routing and store access policy
  command_handlers/             Workflow, report and observability command handlers
  contracts.py                  JSON Schema loading and validation
  errors.py                     Framework errors and default messages
  utilities/                    Shared filesystem, value, redaction and capacity helpers
  observability.py              Deterministic projection of recorded context and public events
  kernel/
    capability_router.py        Plugin registration and dependency routing
    plugin_host.py              Client of the TypeScript plugin host
    storage_policy.py           Storage budget configuration rules
    workflow/                   CLI inputs and leaf-stage adapters for TypeScript orchestration
  plugin_sdk/                   JSON-RPC, bounded commands, images and credential/privacy helpers
  prompting/                    Shared resource resolution and batch-pinned AI inputs
  reporting/
    live.py                     Loopback viewer startup
    live_http.py                HTTP request handling and read-only snapshots
    live_routes.py              Viewer routes and report access rules
    live_reports.py             Report documents and data assembled from committed evidence
    trace.py                    Offline execution/context report
    compact_trace.py            Bounded rendering for long traces
    gameplay.py                 Decisions, action timing and gameplay evidence
    task_index.py               Task-level execution and APK indexes
    game_comparison.py          Cross-game acceptance evidence comparison
    web/
      trace.template.html       Source template, distinct from generated trace.html reports
      dashboard.css
      dashboard.js
  storage/                      Read-only projections, writer client and task cleanup
var/                            Ignored local state, credentials, task artifacts and maintenance data
```

## Modules and package initializers

Use a module file for a single implementation rather than a directory containing only that
implementation and a forwarding initializer. Related multi-module areas use directories.

Python has supported implicit namespace packages since 3.3. Internal directories therefore do not
need empty `__init__.py` files in this Python 3.12 project. Imports name the defining module, for
example `game_automation.storage.store.Store` and `game_automation.kernel.workflow.runner.execute`.
There are no forwarding initializers that eagerly import a complete workflow or reporting stack.

The root `game_automation/__init__.py` remains because it exposes `__version__` and establishes the
regular root package. The wheel configuration explicitly includes `src/game_automation`, including
internal namespace directories and report assets. The console entry remains `game_automation.cli:main`.
`__main__.py` is the separate module entry point, not a package initializer.

See the [Python 3.12 import reference](https://docs.python.org/3.12/reference/import.html#namespace-packages)
and [PEP 420](https://peps.python.org/pep-0420/) for the language rules.

## Boundaries and generated data

Stateful workflow components own their dependencies and transitions. Repositories own data access
within the single writer. Device reservation policy lives in `storage/device-reservations.ts`.
Protocol schemas define serialized values. Domain enums and named constants make those values and
their local decision rules explicit at call sites.

The plugin host checks authorization before invoking a capability. A device dispatch commits its
ledger transition before the plugin receives an acknowledgement. The retry policy repeats only
non-mutating capabilities declared safe to retry. The previous plugin process is drained before
another attempt starts. Run transitions and their report requests share a transaction, as do
action transitions and their trace events.

Exploration sends page and element updates through the existing storage command. Reconciliation
commits each repair with its trace before yielding. The neighborhood cache serves committed page
snapshots, and transaction reads go straight to the repository so rolled-back data stays out of
the cache.

The CLI opens a store according to the selected command's access policy. The viewer handles each
request in its own read-only snapshot so report composition sees one consistent revision. HTTP
routing owns the readiness and ownership checks. Report builders consume the same snapshot.

Report rendering is separate from event collection and device authority. Source templates, CSS and
JavaScript stay together under `reporting/web/`; exported HTML lives under the selected execution's
`reports/` directory. Skills and contracts remain external shared dependencies, not copies in tasks.

Plugin directories remain independent process entry points. The kernel invokes their manifests;
other plugins must not import their internal implementations. Domain schemas retain their existing
v1 filenames, avoiding a directory-only protocol change. Configuration bindings remain under config/.

Code relocation changes pinned source hashes. Existing executions still need `--new-batch` after an
implementation update. Task records, credentials and evidence retain their original dependencies. See [task workspaces](task-workspaces.md) and [cleanup](cleanup.md) for local runtime data.
The [runtime data layout](runtime-data.md) separates shared operational logs, inputs, caches and
temporary developer output from persistent task state.

TypeScript is checked with `npm run check`; `npm run build` also creates shared bundles under
`var/cache/typescript/`. `contracts/v1` remains authoritative. Generated types, installed npm
dependencies and bundles are not task-local copies. Python remains managed by uv.

The root npm workspace manages these private packages with one lockfile. Dependencies point from
the control plane and Codex plugin to the SDK and contracts; contracts do not depend on either
application or plugin code. Package exports and ESLint enforce this direction. Shared protocols
stay under contracts/v1 and generated outputs stay in the shared cache. Do not add a second package
manager or build orchestrator until there is a concrete requirement for one.
