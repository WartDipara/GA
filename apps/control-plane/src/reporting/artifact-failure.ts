import { decode } from '@game-automation/contracts';
import type { Store } from '../storage/store.js';
import { artifactFailureEvent } from '../storage/artifact-failures.js';
import { escapeHtml } from '../utilities/html.js';

const unavailable = 'Unrecorded';

function show(value: unknown): string {
  if (value === null || value === undefined) return unavailable;
  const content = typeof value === 'string' ? value : JSON.stringify(value);
  return escapeHtml(content);
}

function description(entries: [string, unknown][]): string {
  return `<dl>${entries.map(([label, value]) =>
    `<dt>${escapeHtml(label)}</dt><dd>${show(value)}</dd>`).join('')}</dl>`;
}

function references(values: string[], ordered = false): string {
  if (!values.length) return `<p>${unavailable}</p>`;
  const list = ordered ? 'ol' : 'ul';
  return `<${list}>${values.map((value) => `<li>${show(value)}</li>`).join('')}</${list}>`;
}

/** Render the recorded failure and its attributed verdict for the same state transition. */
export function artifactFailureReport(store: Store, runId: string, stateId?: string): string {
  if (!stateId) return '';
  const event = store.artifactFailures.current(runId, stateId);
  if (!event) return '';
  const facts = decode('artifact-failure-facts', event.payload);
  const feedback = store.artifactFailures.feedback(runId, event.event_id);
  const verdict = feedback.find((entry) => entry.kind === artifactFailureEvent.verdict);
  const pending = feedback.find((entry) => entry.kind === artifactFailureEvent.pending);
  const decision = verdict ? description([
    ['Agent', verdict.payload['role']],
    ['Classification', verdict.payload['classification']],
    ['Disposition', verdict.payload['disposition']],
    ['Reason', verdict.payload['reason']],
    ['Next action', verdict.payload['next_step']],
    ['Evidence references', verdict.payload['evidence_refs']],
  ]) : description([
    ['Status', 'Awaiting attribution'],
    ['Review detail', pending?.payload['error']],
  ]);
  const actual = description([
    ['Result', facts.status], ['Failure detail', facts.failure],
    ['Last verified checkpoint reference', facts.checkpoint],
    ['Last dispatched action', facts.last_dispatched_action],
    ['Actions awaiting reconciliation', facts.unresolved_actions],
  ]);
  const reproduction = description([
    ['Classification', facts.reproducibility], ['Occurrence time', facts.occurred_at],
    ['Occurrence rate', 'Comparable attempts have not been established'],
  ]);
  const environment = description([
    ['Accepted scenario', facts.scenario],
    ['Requested goal', facts.requested_goal ?? 'Unrecorded'], ['Device provider', 'MuMu'],
    ['Instance index', facts.device.instance_index], ['Instance ID', facts.device.instance_id],
    ['Artifact', facts.artifact_id], ['Factory revision', facts.revision],
    ['App version', facts.app_version], ['App version code', facts.app_version_code],
  ]);
  const steps = facts.reproduction_steps?.map((step) =>
    `${step.operation} (${step.event_id})`) ?? facts.reproduction_refs;
  const logs = facts.log_event_id
    ? description([['Process-scoped log window', facts.log_event_id]])
    : '<p>No log window is attached to this failure record.</p>';
  return `
<section aria-labelledby="artifact-failure">
<h2 id="artifact-failure">Artifact test failure</h2>
<h3>Recorded Reproduction Steps</h3>
<p>Device session and dispatched action references, in recorded order.</p>
${references(steps, true)}
<h3>Expected Result</h3><p>${show(facts.expected_result)}</p>
<h3>Actual Result</h3>${actual}
<h3>Reproducibility</h3>${reproduction}
<h3>Test Environment</h3>${environment}
<h3>Evidence</h3>
<p><a href="trace.html">Call trace</a></p>${logs}
${references(facts.evidence_refs)}
<h3>Core Agent Verdict</h3>${decision}
</section>`;
}
