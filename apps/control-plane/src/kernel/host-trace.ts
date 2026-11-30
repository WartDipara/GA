import { object, text } from '@game-automation/contracts';
import { frameworkError, type FrameworkError } from '@game-automation/contracts/errors';
import type { Store, TraceIds } from '../storage/store.js';
import { optionalText, type Fields } from '../utilities/values.js';
import { HostMethod } from './plugin-protocol.js';

const eventKind = { Session: 'ai.session', BatchRejected: 'rpc.batch.rejected', Stderr: 'plugin.stderr' } as const;

/** Owns call evidence for one host and remembers write failures so later calls stop. */
export class HostTrace {
  readonly artifacts = new Set<string>();
  failure: FrameworkError | undefined;

  constructor(private readonly store: Store, private readonly runId: string) {}

  record(kind: string, payload: Fields, ids: TraceIds): void {
    try {
      this.store.event(this.runId, kind, payload, ids);
      this.store.health(this.runId);
    } catch (error) {
      this.failure ??= frameworkError(error);
      throw this.failure;
    }
  }

  artifact(reference: string, value: unknown): string {
    const path = this.store.artifact(this.runId, reference, value);
    this.artifacts.add(path);
    return path;
  }

  batch(submission: Fields, ids: TraceIds): void {
    try {
      this.store.eventBatch(this.runId, submission['events'], ids);
    } catch (error) {
      if (!this.store.database.failure) this.record(eventKind.BatchRejected, { submitted: submission }, ids);
      this.failure ??= frameworkError(error);
      throw error;
    }
  }

  pluginEvent(kind: string, fields: Fields, eventId: unknown, ids: TraceIds): void {
    try {
      // A resumed agent uses this session pointer, so only move it if its source event lands too.
      this.store.database.transaction(() => {
        if (kind === eventKind.Session) {
          const session = { run_id: this.runId, role: fields['role'], thread_id: fields['thread_id'] };
          this.store.command('save_session', session);
        }
        const eventIds = { ...ids, event_id: optionalText(eventId) };
        this.store.event(this.runId, kind, fields, eventIds);
      });
    } catch (error) {
      this.failure ??= frameworkError(error);
      throw error;
    }
  }

  stderr(line: string, ids: TraceIds): void {
    this.record(eventKind.Stderr, { text: `${line}\n` }, ids);
  }

  /** Keep event IDs in the RPC envelope because the writer already retains each payload. */
  async rpc(direction: 'in' | 'out', message: Fields, ids: TraceIds): Promise<void> {
    await Promise.resolve();
    const recorded: Fields = { message };
    if (direction === 'in' && message['method'] === HostMethod.Events) {
      const entries = object(message['params'])['events'];
      if (
        Array.isArray(entries) &&
        entries.every(
          (entry: unknown) =>
            entry !== null &&
            typeof entry === 'object' &&
            !Array.isArray(entry) &&
            typeof object(entry)['event_id'] === 'string',
        )
      ) {
        const references = entries.map((entry: unknown) => ({
          event_id: text(object(entry)['event_id']),
        }));
        recorded['message'] = { ...message, params: { events: references } };
        recorded['event_payloads_referenced'] = true;
      }
    }
    this.record(`rpc.${direction}`, recorded, ids);
  }
}
