import { decode, object, text } from '@game-automation/contracts';
import { RunEvent, RunStatus } from './ledger-states.js';
import type { Store } from './store.js';

export const artifactFailureEvent = {
  facts: 'artifact.test.failed',
  verdict: 'artifact.test.verdict',
  pending: 'artifact.test.verdict_pending',
  returned: 'artifact.issue.returned',
} as const;

const sourceKinds = [
  'device.package.observed', 'gameplay.foreground.already_satisfied', 'gameplay.outcome',
  'gameplay.safety.blocked', 'action.dispatched', 'action.result', 'call.failed', 'call.incomplete',
  'device.session.bound',
];

export class ArtifactFailures {
  constructor(private readonly store: Store) {}

  /** Freeze the failure facts during settlement so review and report recovery share one record. */
  capture(runId: string): void {
    const { store } = this;
    const task = store.input(runId);
    const artifactId = task['artifact_id'];
    if (typeof artifactId !== 'string') return;
    const run = store.run(runId);
    const mode = run['mode'];
    const status = run['status'];
    if ((mode !== 'device' && mode !== 'gameplay') ||
        (status !== RunStatus.Failed && status !== RunStatus.Blocked)) return;

    const state = store.events(runId, { kinds: [RunEvent.State], limit: 1 }).at(-1);
    if (!state || this.current(runId, state.event_id)) return;

    const artifact = decode('published-artifact', store.eventRecords.artifact(artifactId));
    const metadata = object(task['metadata']);
    const recent = store.events(runId, { kinds: sourceKinds, through: state.seq, limit: 18 });
    const checkpoint = recent.findLast((event) => event.kind === 'gameplay.foreground.already_satisfied' ||
      (event.kind === 'gameplay.outcome' && event.payload['status'] === 'verified'));
    const lastAction = recent.findLast((event) => event.kind === 'action.dispatched');
    const session = recent.findLast((event) => event.kind === 'device.session.bound');
    const bound = object(session?.payload['session'] ?? {});
    const dispatched = recent.filter((event) => event.kind === 'action.dispatched' ||
      event.kind === 'device.session.bound');
    const steps = dispatched.map((event) => {
      const capability = event.payload['capability'];
      const step = {
        operation: event.kind === 'device.session.bound'
          ? 'Device session bound'
          : typeof capability === 'string' ? capability : 'Device action dispatched',
        event_id: event.event_id,
      };
      return step;
    });
    const log = this.latestLog(runId, state.seq);
    const scenario = mode === 'device' ? 'install' : text(task['goal']);
    const facts = {
      artifact_id: artifactId,
      revision: artifact.revision,
      run_id: runId,
      state_event_id: state.event_id,
      status,
      scenario: artifact.scenario,
      requested_goal: scenario,
      expected_result: mode === 'device'
        ? 'The selected APK installs with the published identity'
        : `The selected game satisfies the requested goal: ${scenario}`,
      reproduction_refs: steps.map((step) => step.event_id),
      reproduction_steps: steps,
      occurred_at: state.timestamp,
      failure: state.payload['reason'] ?? null,
      device: {
        instance_index: artifact.instance_index,
        instance_id: typeof bound['instance_id'] === 'string' ? bound['instance_id'] : null,
      },
      app_version: typeof metadata['versionName'] === 'string' ? metadata['versionName'] : null,
      app_version_code: typeof metadata['versionCode'] === 'string' ? metadata['versionCode'] : null,
      checkpoint: checkpoint?.event_id ?? null,
      last_dispatched_action: lastAction?.payload['action_id'] ?? null,
      unresolved_actions: store.actionRecords.unresolvedForRun(runId),
      evidence_refs: [state.event_id, ...recent.map((event) => event.event_id)],
      log_event_id: log,
      reproducibility: 'Unconfirmed',
    };
    const validated = decode('artifact-failure-facts', facts);
    store.event(runId, artifactFailureEvent.facts, { ...validated });
  }

  private latestLog(runId: string, through: number): string | null {
    const event = this.store.events(runId, { kinds: ['gameplay.logs'], through, limit: 1 }).at(-1);
    const windows = event?.payload['windows'];
    if (!event || !Array.isArray(windows)) return null;
    const available = windows.some((value: unknown) => {
      if (value === null || typeof value !== 'object' || !('available' in value) ||
          !('text' in value)) return false;
      return value.available === true && typeof value.text === 'string' && value.text !== '';
    });
    return available ? event.event_id : null;
  }

  current(runId: string, stateId: string) {
    const event = this.store.events(runId, { kinds: [artifactFailureEvent.facts], limit: 1 }).at(-1);
    return event?.payload['state_event_id'] === stateId ? event : undefined;
  }

  feedback(runId: string, failureId: string) {
    const events = this.store.events(runId, {
      kinds: [artifactFailureEvent.verdict, artifactFailureEvent.pending, artifactFailureEvent.returned],
      reference: { field: 'failure', value: failureId },
      limit: 3,
    });
    return events;
  }

  evidence(runId: string, references: string[]) {
    const evidence = references.map((id) => {
      const row = this.store.eventRecords.byId(id);
      const value: unknown = row ? JSON.parse(row.data) : null;
      return decode('trace', value);
    }).filter((event) => event.run_id === runId);
    return evidence;
  }
}
