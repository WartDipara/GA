import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { within } from '../utilities/files.js';
import { optionalText, uid, type Fields } from '../utilities/values.js';
import { RunEvent, RunStatus, settledRunStatuses, terminalRunStatuses } from './ledger-states.js';
import type { Store } from './store.js';
import { runInputs, runs } from './tables.js';

const maxIdAttempts = 10;
const initialStage = 'intake';
const allowedTransitions = new Map<string, readonly string[]>([
  [RunStatus.Queued, [RunStatus.Running, RunStatus.Cancelled, RunStatus.Blocked]],
  [RunStatus.Running, [
    RunStatus.Running, RunStatus.Blocked, RunStatus.Failed, RunStatus.Succeeded, RunStatus.Cancelled,
  ]],
  [RunStatus.Blocked, [RunStatus.Running, RunStatus.Cancelled, RunStatus.Blocked]],
]);

/** Keeps business state and the corresponding report request in the same transaction. */
export class RunState {
  constructor(private readonly store: Store, private readonly orm: NodeSQLiteDatabase) {}

  get(runId: string): Fields {
    const run = this.orm.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run) throw new FrameworkError(ErrorCode.NOT_FOUND, 'Execution not found');
    return run;
  }

  /** Register the run and its input together so a committed run always has a submission. */
  create(taskId: string, spec: Fields, modeValue: unknown, name: string): string {
    const directory = within(join(this.store.root, 'var'), `tasks/${taskId}/executions`);
    mkdirSync(directory, { recursive: true });
    for (let attempt = 0; attempt < maxIdAttempts; attempt++) {
      const runId = uid('run');
      const path = within(directory, runId);
      if (
        this.orm.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).get() ||
        existsSync(path)
      )
        continue;
      mkdirSync(path);
      const timestamp = new Date().toISOString();
      const mode = text(modeValue);
      const row = {
        id: runId,
        task_id: taskId,
        mode,
        status: RunStatus.Queued,
        stage: initialStage,
        created_at: timestamp,
        updated_at: timestamp,
      };
      this.orm.insert(runs).values(row).run();
      this.orm
        .insert(runInputs)
        .values({ run_id: runId, spec: JSON.stringify(spec) })
        .run();
      this.store.event(runId, RunEvent.Created, { mode, name });
      return runId;
    }
    throw new FrameworkError(ErrorCode.RUN_ID_COLLISION);
  }

  cancel(runId: string): void {
    if (terminalRunStatuses.has(text(this.store.run(runId)['status']))) return;
    this.orm.update(runs).set({ cancel_requested: 1 }).where(eq(runs.id, runId)).run();
    this.store.event(runId, RunEvent.CancelRequested, {});
  }

  /** Record the state and report work together so a crash can't leave a settled run unreported. */
  transition(runId: string, params: Fields): void {
    const run = this.store.run(runId);
    const status = text(params['status']);
    const stage = optionalText(params['stage']) || text(run['stage']);
    if (!allowedTransitions.get(text(run['status']))?.includes(status)) {
      if (status === run['status']) return;
      throw new FrameworkError(
        ErrorCode.INVALID_STATE,
        `Cannot change ${text(run['status'])} to ${status}`,
      );
    }
    const state = this.store.event(runId, RunEvent.State, {
      from: run['status'],
      to: status,
      stage,
      reason: params['reason'] ?? null,
    });
    const update = { status, stage, updated_at: new Date().toISOString() };
    this.orm.update(runs).set(update).where(eq(runs.id, runId)).run();
    if (settledRunStatuses.has(status)) {
      const request = {
        request_id: uid('report'),
        state_event_id: state['event_id'],
        business_status: status,
      };
      this.store.event(runId, RunEvent.ReportRequested, request);
    }
  }

}
