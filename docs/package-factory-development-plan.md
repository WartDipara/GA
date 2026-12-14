# Package Factory and Game Testing Development Plan

This document specifies the target design and implementation order. Features described here
require implementation and acceptance evidence before they can be advertised as available.

The [workflow](workflow.md#package-routing) installs original APKs by default. The optional factory
route currently inspects the source and consumes explicitly linked, startup-accepted replacements
through the [artifact catalog](preprocessing.md#artifact-catalog). Automatic analysis, Hook builds
and probe acceptance remain future work. The design below describes the factory route.

## Goals and scope

- Run the package factory with the game testing workflow stopped. Its job ends when it publishes
  an accepted artifact or records a specific reason that publication is blocked.
- Run game testing with the package factory stopped. Discover suitable published artifacts
  dynamically, bind one artifact per execution, and test the requested scenario.
- Use verified engine events to reduce repeated screenshots and remote model calls in turn-based
  games. Start with one Cocos game and the transition from a victory settlement to the next stage.
- Produce reproducible English failure reports and route actionable packaging or probe issues back
  to the factory. Keep game defects, automation failures, environment failures, and unattributed
  observations visible in the test result.

Use the existing repository, TypeScript control plane, and single SQLite writer for the first
release. Share device adapters, storage interfaces, and contracts between the two workflows. Each
workflow owns its scheduling and business state. The artifact catalog and issue records are the
only business interfaces between them. Both workflows can stop independently. Publishing an
artifact or fixing an issue does not start a test unless the test-side scheduling policy requests it.
Share the existing device reservation policy so concurrent tasks cannot take over an in-use
instance. The first release does not require different services or simultaneous execution.

```mermaid
flowchart LR
    A["Acquire and validate APK"] --> Route{"Factory enabled?"}
    Route -->|"No"| G
    Route -->|"Yes"| B
    subgraph Factory["Package Factory"]
        B["Identify engine and select adapter"]
        B --> C["Analyze with IDA and validate the observation plan"]
        C --> D["Build and verify the candidate on a device"]
        D -->|"Accepted for a declared scope"| E["Publish immutable artifact"]
    end
    subgraph Storage["Shared storage interfaces"]
        Catalog["Artifact catalog and file references"]
        Issues["Issue records and evidence references"]
    end
    subgraph Testing["Game Testing"]
        F["Discover and bind an artifact"] --> G["Execute and verify the scenario"]
        G --> H["Generate the factual report"]
        H --> I["Record the core agent verdict"]
    end
    E --> Catalog
    Catalog --> F
    I -->|"Actionable packaging or probe issue"| Issues
    Issues -.->|"Factory claims when available"| C
```

## 1. Package factory

| Component | Responsibility | Output or stop condition |
| --- | --- | --- |
| Acquisition and source registration | Reuse APK download, resume, archive validation, and metadata inspection. Preserve the original package as the comparison baseline. | Source record with file reference, package name, app version, ABIs, signing identity, and source digest already produced during download. A failed acquisition remains resumable under the existing rules. |
| Engine analysis and routing | Detect the engine and runtime from libraries, resources, and metadata. Select the matching adapter for the observed build and ABI. | Evidence-backed engine profile and adapter selection. Conflicting markers or an unsupported runtime produce a specific blocking reason. |
| Engine adapter and resource preparation | Identify the libraries, scripts, and metadata needed for the requested observations. Reuse supported test interfaces, script events, and stable symbols when available. | A bounded set of analysis inputs with source references. If an encrypted resource is essential, use an authorized local reader or supplied key and document the exact dependency. Missing authorization or capability blocks that operation. |
| Native analysis | Use an independently configured factory agent and the appropriate engine Skill to query the managed IDA MCP. Ask one bounded analysis question at a time. | Candidate observation plan with IDA evidence references, business meaning, expected trigger, fields to collect, and acceptance condition. Record unresolved candidates and the next useful analysis step. |
| Plan validation | Resolve references against retained tool results. Check the exact library identity, ABI, target feature, function boundary, relevant entry characteristics, and supported instrumentation method. | A validated plan for the builder or a concrete rejection. An address supplied only in a model response cannot enter a build. |
| Probe build and APK packaging | Apply the validated plan through the engine adapter, build the probe, and package and sign a test artifact. Keep tool paths and signing configuration local. | A candidate APK with its build manifest. At activation, the probe must verify the loaded module and entry characteristics. Mismatch leaves the probe inactive and records the reason. |
| Device acceptance | Use the shared device adapter on a reserved instance. Check installation, startup, process identity, and each event needed by a declared scenario. | Acceptance records scoped to the exact artifact, environment, and capability. A candidate stays unpublished while a required check is blocked or fails. |
| Publication and rework | Register the accepted artifact. Claim eligible issue records from the test side and reuse their evidence when investigating a specific revision. | An immutable published manifest or a rework decision. A changed build is published as a new artifact, linked to the preceding revision and issue. |

Reuse the current [APK preprocessing pipeline](preprocessing.md) and [device adapter
rules](device-preparation.md). Factory acceptance uses those capabilities directly and does not
depend on a running game testing workflow.

### Native analysis and Skill constraints

Start with one factory analysis role. Its Skill controls which IDA queries are allowed, how to cite
results, when to request additional evidence, and how to hand off an unresolved observation. Load
engine-specific instructions only for the selected adapter. Store the actual tool responses and
the accepted plan by reference. A reusable analysis record is keyed by library identity, ABI,
adapter and analyzer revisions, and the requested observation. An engine label or app version
alone cannot authorize reuse of an observation point.

Run `game-auto factory-inspect-native --from-run RUN_ID --apk-index 0 --abi ABI --library LIBRARY`
to prepare a single library offline. The command verifies the APK against its preprocessing
checkpoint, checks the selected archive member and its ELF architecture, and writes the library
to the source execution workspace. The returned input ID, relative file reference, and library
digest identify the exact binary for analysis. This record establishes binary identity only.

The agent can choose a candidate and explain its reasoning. The validator, builder, device gate,
and publisher retain their own decision authority. Even a statically valid inline hook can fail at
runtime or report the wrong business event. Only consider it when a more stable observation
interface is unavailable. Probe data is read-only business evidence. Keep signing material,
decryption keys, account data, and full decrypted resources outside model inputs and reports.

### Factory acceptance and publication gates

For the first integration, or after changes that affect packaging or instrumentation, compare
these runs in the declared device environment:

1. **Original APK** establishes the observable baseline for the scenario.
2. **Candidate with the probe disabled** checks packaging and installation behavior independently
   of the observation code.
3. **Candidate with the probe enabled** must reach the scenario and emit the expected events.
   Compare event values and timing with an independent observation of the game.

For the first scenario, verify startup, an actual victory settlement for the old stage, and the
start of a different playable stage. Starting the process or completing the probe handshake
does not verify an event that has never fired. Keep optional observations that were not exercised
marked as unverified and outside the published capability list.

| Gate result | Required handling |
| --- | --- |
| All required conditions satisfied | Publish the artifact for the verified scenarios, ABIs, and environments. |
| An observed result contradicts a condition | Record the failed condition, observation, and reproduction context. Route the candidate to the appropriate factory step. |
| A named observation is absent | Record which condition it would resolve and where to obtain it. Acquire it while time permits. If unavailable, save the checkpoint and the exact blocking reason. |

For example, a victory screen with no settlement event is a missing probe event. A probe reporting
a victory while the game shows a defeat is conflicting evidence. Each case has a different
diagnostic step and neither permits that capability to be published. Verification establishes the
declared scope at delivery. Later failures can reopen the relevant artifact or capability.

## 2. Artifact catalog and data ownership

Use task-owned workspaces and store references through the existing control plane. Keep the APK
and its manifest immutable after publication. The registry can change availability and record
isolation without rewriting the manifest or deleting evidence from earlier executions.

| Record | Owner | Required data and behavior |
| --- | --- | --- |
| Artifact manifest | Package factory | Artifact ID, factory revision, original and processed APK references, actual file digests, app version, signing identity, target library fingerprint, ABI, adapter and probe versions, verified scenarios and capabilities, and acceptance references. |
| Catalog entry | Control plane | Artifact ID, compatibility fields, availability, manifest reference, and catalog revision. Expose entries only after the files and acceptance records have been written and verified. A crash before registration can leave an unpublished candidate. |
| Test artifact binding | Game testing | Execution ID, pinned artifact ID and revision, expected and installed package identities, environment, and selected scenario. Resolve eligibility against the current published state at selection. A new publication cannot replace an existing binding. |
| Failure report and disposition | Game testing | Test execution, artifact binding, factual observations, reproduction details, and an attributed verdict with evidence references. An eligible return references this record from the factory issue list. |
| Rework record | Package factory | Issue reference, reproduction and attribution evidence, affected artifact or capabilities, and any resulting new artifact ID. |

Use `.version` as a factory revision marker for fast lookup and change detection. The app's
`versionName` and `versionCode` are descriptive fields. A catalog revision represents changes to
the listing and lets a consumer refresh listings only when necessary. Reuse the source APK digest
calculated during download. Compute a real identity for newly built artifacts and verify exact
identities at trust boundaries, including installation and probe activation. Routine inventory
lookups do not reread the APK. Keep the target library fingerprint and entry verification for
native address reuse, even when the factory revision appears unchanged.

SQLite is the durable ledger for publication, isolation, failure disposition, device reservations,
action intents and outcomes, and resumable checkpoints. Preserve required call boundaries and
trace correlations. Store large IDA output, log windows, prompts, screenshots, and APKs under the
owning task as referenced files. Process repeated observations and heartbeats in memory. Retain
the measurements that establish a milestone, a change in decision, a stall, or a failure.

Consumers can read a bounded catalog listing by revision and open detailed evidence directly by
reference. Reuse the existing neighborhood cache for active exploration. Add a rebuildable
keyword or vector index only when finding related cases becomes a measured need. Retrieved
similarity can suggest where to look. Admission, action authorization, and verdicts require
current evidence. Implement new queries in the existing storage layer with typed mappings and
bound parameters. See [task workspaces](task-workspaces.md) and [project development rules](../AGENTS.md).

## 3. Game testing workflow

1. **Discover and bind.** Filter published artifacts by game, requested scenario and capability,
   ABI, and device environment. Accept an explicit artifact ID or select a matching published
   revision using a deterministic policy. If there is no match, return the missing capability or
   environment. A factory process need not be running to complete this lookup.
2. **Install, launch, and verify identity.** Check the installed artifact against the binding and
   confirm probe version, supported capabilities, and target process identity at handshake.
3. **Read observations.** Take a state snapshot and apply ordered events from the same process.
   On a sequence gap, restart, or disconnect, take a fresh snapshot and reconcile before continuing.
   Engine events contain only approved business fields. Screenshot capture and submission remain
   subject to the existing privacy gate.
4. **Execute and settle.** Run existing routines for known state transitions. `agent_tom` proposes
   another bounded route when local rules cannot proceed. The kernel validates device, identity,
   current state, and action permission before dispatch. A visible control or an engine event
   does not grant action permission. Commit the intent before execution and settle the outcome
   with post-action evidence. Use `agent_ray` when a result requires semantic interpretation.
5. **Close and report.** Commit the business outcome and report request together. Generate the
   factual report from trace and artifacts. Publish the report independently so a rendering error
   cannot change the result.

For the pilot scenario, verify victory for the original stage, execute an authorized transition,
and verify a different stage identity and a playable state. Prefer local verification for these
conditions. On uncertain dispatch, retain the original action ID, observe, and reconcile. Never
replay an action with an unknown outcome. A newly published artifact requires a new execution
batch, and does not settle earlier unknown actions. Reuse the current [gameplay workflow](gameplay.md)
and [report publication flow](report-finalization.md).

## 4. Failure report, verdict, and factory return

Code builds the factual report before routing. The core agent reads the report and the underlying
evidence and returns a structured verdict. The renderer appends the attributed verdict and its
references. The agent does not generate factual logs or fill missing measurements.

| Finding | Disposition |
| --- | --- |
| A probe mismatch, crash evidence linked to a specific probe or target, or a comparison implicates packaging or instrumentation | Record test failure and return the issue to the factory. Use suspected or confirmed according to the evidence. The factory owns final reproduction and attribution. |
| The original baseline reproduces the same defect, or the evidence matches a confirmed game issue | Record test failure with the game defect reference. Close the issue within game testing. |
| The game remains usable, but the automation cannot produce a valid next step or repeatedly chooses a known failed route | Record automation failure. Include the last checkpoint, proposals, and rejection reasons. Keep the issue in game testing. |
| Device, permission, privacy, model service, or budget blocks progression | Record the specific blocking condition and its evidence. Keep the issue in game testing. |
| The error is observed but its source is unresolved | Preserve the observed failure as unattributed. Name the unresolved condition and the evidence that could change the disposition. Collect new evidence within the allotted time or close with the recorded limitation. |

Require the verdict to cite supporting evidence, state its disposition, and give one concrete
action or reason to stop. Reject generic claims of insufficient evidence. Use deterministic
conditions to settle claims such as unchanged stage ID, missing event, or a rejected dispatch.
Avoid repeating a model request with the same evidence to obtain a different answer. A budget
expiry or invalid verdict leaves the recorded outcome intact and cannot trigger a return by itself.

```mermaid
sequenceDiagram
    participant T as Game Testing
    participant S as Artifact and Issue Store
    participant F as Package Factory

    T->>S: Bind published artifact A
    T->>T: Execute and record failure facts
    T->>T: Generate report and record core verdict
    opt Actionable factory issue
        T->>S: Submit artifact ID and evidence references
        F->>S: Claim issue when available
        F->>F: Reproduce and compare source and probe modes
        alt Packaging or probe defect
            F->>S: Record scope and isolate affected artifact
            F->>S: Publish accepted artifact B linked to the issue
            T->>S: Select B for a new run if the test policy requests it
        else Game defect or unresolved cause
            F->>S: Record the comparison results and next disposition
        end
    end
```

Send the artifact ID and evidence references. The factory already owns the original and processed
packages. If the installed identity differs from the catalog entry, document the discrepancy before
attempting to reproduce. Group repeated reports by artifact, scenario, and comparable fault
signature while retaining each occurrence. An isolated artifact or capability is excluded from
new selections in the affected scope. Other independent device executions can continue.

### English failure report format

```markdown
# [Game] <Short description of the observed issue>

## Reproduction Steps

Preconditions: <Starting state, enabled features, and account state if relevant>

1. <Reach the starting screen or checkpoint.>
2. <Execute the minimum steps needed.>
3. <Observe the result at the failure point.>

## Expected Result

<Expected outcome and the applicable requirement or evidence reference.>

## Actual Result

<Observed behavior, failing step, and game state.>

Last verified checkpoint: <Reference>
Action ID and outcome: <ID and state, if applicable>

## Reproducibility

- Classification: Always reproduced under tested conditions / Intermittent / Unconfirmed
- Occurrences: <Failures>/<Valid attempts under comparable conditions>
- Occurrence time: <Timestamp with timezone or approximate time window>
- Notes: <Relevant conditions or why reproducibility could not be confirmed>

## Test Environment

- Device: <Physical model or emulator provider and device profile>
- Android version / ABI: <Environment>
- Tested devices: <Actual coverage>
- Artifact ID: <Catalog ID>
- Factory revision (.version): <Revision>
- App version: <versionName> (<versionCode>)
- Credential profile: <Local vault reference for account-specific issues>

## Evidence

- Trace: <Run and event references>
- Observation: <Reference>
- Logs: <Reference and time window, or reason unavailable>
- Native crash: <Process, active probe, and crash evidence, when applicable>

## Core Agent Verdict

- Test result: Failed / Blocked
- Classification: Packaging or probe issue / Game defect / Automation failure /
  Environment or policy block / Unattributed
- Disposition: Return to Package Factory / Close in Game Testing
- Evidence and next step: <References and specific next action or reason to stop>
```

Record the real scope of devices and attempts. Intermittent issues require logs and the approximate
occurrence time for a complete evidence packet. If a log is unavailable, publish the observed
failure with that limitation. Routine, consistently reproduced issues may omit a log attachment.
For native crashes, retain available crash, process, and probe activation evidence even when the
failure is consistent. Account-specific reproduction uses the local credential vault reference.
Keep passwords and session secrets out of every report. Use separate reports for distinct symptoms
unless evidence establishes a shared cause.

## 5. Deadlines, recovery, and measurements

- Give factory processing, rework, and game testing independent persisted task deadlines. Bound
  each APK or scenario by its parent's remaining time, leaving room for other queued work.
- Share an observation deadline across waiting, capture, local analysis, and cleanup. Use state
  predicates and elapsed time for updates, network waits, and observation recovery. Reset a stall
  window only on verified progress for the relevant process and stage. Count attempts for
  diagnostics and reproducibility. Keep explicit bounds for resource use and unsafe actions.
- Before starting a remote model request or dispatching input, budget for preparation, model
  response, execution, post-action observation, any necessary verdict, and durable settlement.
  Use measured latency by role and operation when sufficient data exists. Stop new actions in
  time to protect result collection and cleanup. Distinguish cancellation from process exit in
  the trace and keep the reservation if a child has not been confirmed stopped.
- Store the checkpoint, artifact binding, and unresolved action before releasing an execution.
  Recover committed progress from records. A factory rework task has its own deadline and does
  not extend the original test deadline.
- Measure screenshots, remote calls and latency by role, action-to-settlement latency, verified
  scenario coverage, and unattributed incidents. Compare comparable executions and record missing
  measurements explicitly. Keep report rendering on its own budget.

Trace the input and result of each consequential gate, including the declared expectation, observed
value or evidence reference, and the reason for proceeding or stopping. Keep tool and model call
IDs, durations, and ownership. Investigation should be able to follow a single artifact from the
source and IDA results through publication, an action and verdict, and any returned issue.

## 6. Implementation increments

| Increment | Deliverable | Acceptance criteria |
| --- | --- | --- |
| **1. Independent artifact delivery** | Define versioned publication, catalog, and test-binding contracts. Reuse existing package and task storage, the single writer, and report infrastructure. Expose separate factory and test entry points. | The factory can complete publication while the test workflow is stopped. A test can discover and bind an eligible artifact with the factory stopped. Unpublished and isolated candidates cannot be selected. Restart and catalog refresh preserve committed bindings. Existing device acceptance evidence is required for a real artifact to appear as available. |
| **2. One verified probe and one scenario** | Select one Cocos turn-based game. Add its engine adapter, the factory analysis Skill, IDA evidence validation, a read-only settlement probe, and publication gates. Integrate the events with the existing victory-to-next-stage routine. | Run the original, disabled-probe, and enabled-probe comparisons in authorized business executions. Verify actual event semantics and reject an incompatible plan before activation. Confirm that structured observations can settle the intended transition and measure their effect on screenshots and model calls. |
| **3. Failure return and retest** | Add the English failure report contract and a structured disposition from `agent_ray`. Persist factory issues with artifact and evidence references. Link rework, replacement publication, and any requested retest. | Trace one actionable packaging or probe failure from report through factory verification and replacement to retest. Trace one automation failure that stays in game testing. Preserve unknown action IDs and earlier reports across both cases. |
| **4. Expand from measured results** | Extend verified scenarios, then select the next engine adapter using the pilot's coverage, failure distribution, and maintenance cost. Add retrieval or deployment infrastructure when a measured need justifies it. | Every additional capability has a declared scope, attributable evidence, and its own acceptance criteria. Record latency, call counts, and unresolved failure types without inferring unmeasured improvements. |

During implementation, use `contracts/v1` as the authority and generate protocol types from it.
Follow existing TypeScript and Python plugin boundaries. When a new flow replaces an active
implementation, remove the obsolete code and references in the same increment. Keep real historical
records readable. Maintain English code, Skills, configuration descriptions, and reports.

Development verification is compilation only under [AGENTS.md](../AGENTS.md). Verify maintained
TypeScript, Python, and JavaScript without inference or device execution. Run the explicit
device acceptance criteria separately as authorized business executions. Completion of the
pilot requires evidence of independent publication and discovery, correct settlement in the
chosen scenario, and a complete fault return and retest. Compilation alone cannot establish
those outcomes.
