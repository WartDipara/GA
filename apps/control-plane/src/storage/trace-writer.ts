import { mkdirSync } from 'node:fs';
import { relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { decode, object, text, type ContractMap } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { atomicJson, within } from '../utilities/files.js';
import { redact } from '../utilities/redaction.js';
import { canonical, parsed, uid, type Fields } from '../utilities/values.js';
import type { Database } from './database.js';
import type { EventRepository } from './event-repository.js';
import { RunStatus } from './ledger-states.js';
import type { Store } from './store.js';

export interface TraceIds {
  span_id?: string | null;
  parent_span_id?: string | null;
  request_id?: string | null;
  event_id?: string | null;
}

const segmentEvent = {
  started: 'execution.segment.started',
  finished: 'execution.segment.finished',
  incomplete: 'execution.segment.incomplete',
};
const attemptCapability = 'workflow.attempt';
const writerHealthEvent = 'trace.writer.health';

export class TraceWriter {
  private readonly segments = new Map<
    string,
    { span: string; started: number; payload: ContractMap['execution-segment'] }
  >();

  constructor(
    private readonly store: Store,
    private readonly database: Database,
    private readonly events: EventRepository,
  ) {}

  segmentSpan(runId: string): string | null {
    return this.segments.get(runId)?.span ?? null;
  }

  /** Close an interrupted span before opening another so the trace shows where the process stopped. */
  beginSegment(runId: string): void {
    if (this.segments.has(runId)) throw new FrameworkError(ErrorCode.RUN_BUSY);
    const previous = this.store.events(runId, { kinds: [segmentEvent.started], limit: 1 }).at(-1);
    if (previous?.span_id) {
      const endings = this.store.events(runId, {
        kinds: [segmentEvent.finished, segmentEvent.incomplete],
        span: previous.span_id,
        limit: 1,
      });
      if (!endings.length) {
        const interrupted = decode('execution-segment', {
          ...previous.payload,
          status: 'unknown',
          duration_ms: null,
          error: { code: ErrorCode.PREVIOUS_PROCESS_EXITED },
        });
        this.event(runId, segmentEvent.incomplete, object(interrupted), {
          span_id: previous.span_id,
        });
      }
    }
    const payload = decode('execution-segment', {
      capability: attemptCapability,
      attempt_id: uid('attempt'),
      previous_span_id: previous?.span_id ?? null,
      status: RunStatus.Running,
      duration_ms: null,
    });
    const span = uid('span');
    this.event(runId, segmentEvent.started, object(payload), { span_id: span });
    this.segments.set(runId, { span, started: performance.now(), payload });
  }

  finishSegment(runId: string): void {
    const segment = this.segments.get(runId);
    if (!segment) return;
    try {
      const payload = decode('execution-segment', {
        ...segment.payload,
        status: this.store.run(runId)['status'],
        duration_ms: Math.round(performance.now() - segment.started),
      });
      this.event(runId, segmentEvent.finished, object(payload), { span_id: segment.span });
    } finally {
      this.segments.delete(runId);
    }
  }

  artifact(runId: string, reference: string, value: unknown): string {
    const started = performance.now();
    let failed = true;
    try {
      const directory = this.store.runDirectory(runId);
      mkdirSync(directory, { recursive: true });
      const path = within(directory, reference);
      atomicJson(path, redact(value));
      failed = false;
      return relative(directory, path).replaceAll('\\', '/');
    } catch (error) {
      this.database.failure ??= new FrameworkError(ErrorCode.TRACE_UNAVAILABLE, undefined, false, {
        cause: error,
      });
      throw this.database.failure;
    } finally {
      this.database.health.record('artifact_write', started, failed);
    }
  }

  health(runId: string, force = false): void {
    if (this.database.failure) return;
    const snapshot = this.database.health.snapshot(this.database.directory, force);
    if (snapshot) this.event(runId, writerHealthEvent, object(snapshot));
  }

  /** Persist a redacted event and accept repeated IDs only when they carry the same record. */
  event(runId: string, kind: string, payload: Fields, ids: TraceIds = {}): Fields {
    return this.database.transaction(() => {
      const taskId = this.store.run(runId)['task_id'];
      const started = performance.now();
      let failed = true;
      let encoded: string | undefined;
      let event: Fields;
      try {
        event = {
          event_id: ids.event_id || uid('evt'),
          task_id: taskId,
          run_id: runId,
          span_id: ids.span_id ?? null,
          parent_span_id:
            ids.parent_span_id ??
            (ids.span_id && ids.span_id !== this.segmentSpan(runId)
              ? this.segmentSpan(runId)
              : null),
          request_id: ids.request_id ?? null,
          kind,
          timestamp: new Date().toISOString(),
          payload: redact(payload),
        };
        encoded = JSON.stringify(event);
        failed = false;
      } finally {
        this.database.health.record(
          'event_encode',
          started,
          failed,
          encoded === undefined ? null : Buffer.byteLength(encoded),
        );
      }
      const previous = this.events.byId(text(event['event_id']));
      if (previous) {
        const old = parsed(previous['data']);
        const comparable = { ...event, timestamp: old['timestamp'] };
        if (canonical(old) !== canonical(comparable))
          throw new FrameworkError(ErrorCode.EVENT_ID_CONFLICT);
        return old;
      }
      const row = {
        event_id: text(event['event_id']),
        run_id: runId,
        span_id: ids.span_id ?? null,
        kind,
        data: encoded,
      };
      this.events.append(row);
      return event;
    });
  }

  /** Commit the whole batch before acknowledging it, so a rejected batch leaves no partial trace. */
  eventBatch(runId: string, value: unknown, ids: TraceIds): void {
    const entries = decode('plugin-event-batch', value);
    this.database.transaction(() => {
      for (const entry of entries) {
        this.event(runId, entry.kind, object(entry.payload), { ...ids, event_id: entry.event_id });
      }
    });
  }

}
