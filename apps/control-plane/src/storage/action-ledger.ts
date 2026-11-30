import { text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { redact } from '../utilities/redaction.js';
import { integer, parsed, uid, type Fields } from '../utilities/values.js';
import type { ActionRepository } from './action-repository.js';
import { ActionStatus, RunStatus, unresolvedActionStatuses } from './ledger-states.js';
import type { Store } from './store.js';

const installCapability = 'device.install';
const actionEvents = {
  intent: 'action.intent',
  dispatched: 'action.dispatched',
  result: 'action.result',
};
const finishStatuses = new Set<string>([
  ActionStatus.Executed, ActionStatus.Rejected, ActionStatus.Verified, ActionStatus.Reconciled,
]);

/** State transitions and their evidence share the Store command transaction. */
export class ActionLedger {
  constructor(private readonly store: Store, private readonly repository: ActionRepository) {}

  latestAction(runId: string): Fields | null {
    const task = this.store.input(runId);
    const apkKey = `${String(task['source_run'])}:${String(task['apk_index'])}`;
    const row = this.repository.latest(apkKey, task['kind'] === 'gameplay');
    if (!row) return null;
    return this.actionReceipt(text(row.run_id), text(row.action_id), row);
  }

  deviceAction(runId: string, actionId: string): Fields | null {
    const row = this.repository.byId(runId, actionId);
    return row ? this.actionReceipt(runId, actionId, row) : null;
  }

  private actionReceipt(
    runId: string, actionId: string, row: { status: string | null; result: string | null },
  ): Fields {
    const receipt = {
      ...parsed(row.result), run_id: runId, action_id: actionId, status: text(row.status),
    };
    return receipt;
  }

  /** Leave a prepared receipt so recovery can tell whether the host ever approved dispatch. */
  begin(runId: string, params: Fields): string {
    this.checkRunning(runId);
    const instance = text(params['instance_id']);
    const capability = text(params['capability']);
    const reservedApk = this.store.reservations.reservedApk(instance);
    const task = this.store.input(runId);
    const apkKey = `${String(task['source_run'])}:${String(task['apk_index'])}`;
    if (reservedApk !== apkKey || !['device_preparation', 'gameplay'].includes(text(task['kind'])))
      throw new FrameworkError(ErrorCode.DEVICE_BINDING_CONFLICT);
    const count = this.repository.total(runId);
    if (params['max_actions'] != null && count >= integer(params['max_actions']))
      throw new FrameworkError(ErrorCode.BUDGET_EXHAUSTED);
    const pending = this.repository.hasUnresolvedForWorkspace(instance, apkKey);
    if (pending)
      throw new FrameworkError(
        capability === installCapability
          ? ErrorCode.DEVICE_INSTALL_UNKNOWN
          : ErrorCode.ACTION_ALREADY_DISPATCHED,
      );
    const actionId = uid('action');
    const spanId = text(params['span_id']);
    const details = {
      capability,
      input_ref: text(params['input_ref']),
      instance_id: instance,
      span_id: spanId,
    };
    const action = {
      run_id: runId,
      action_id: actionId,
      status: ActionStatus.Prepared,
      result: JSON.stringify(details),
    };
    this.repository.insert(action);
    this.store.event(runId, actionEvents.intent, { action_id: actionId, ...details }, { span_id: spanId });
    return actionId;
  }

  /** Mark the outcome unknown before the plugin can touch the device. */
  dispatch(runId: string, params: Fields): void {
    const { actionId, previous, details } = this.actionState(runId, params);
    this.checkRunning(runId);
    if (previous !== ActionStatus.Prepared) throw new FrameworkError(ErrorCode.INVALID_STATE);
    this.repository.update(runId, actionId, ActionStatus.Unknown);
    const payload = { action_id: actionId, ...details };
    this.store.event(runId, actionEvents.dispatched, payload, { span_id: text(details['span_id']) });
  }

  /** Accept a result only from an open ledger entry so settled evidence cannot be overwritten. */
  finish(runId: string, params: Fields): void {
    const { actionId, previous, details } = this.actionState(runId, params);
    const status = text(params['status']);
    if (
      !finishStatuses.has(status) ||
      !unresolvedActionStatuses.includes(previous) ||
      (previous === ActionStatus.Prepared && status !== ActionStatus.Rejected)
    )
      throw new FrameworkError(ErrorCode.INVALID_STATE);
    const result = { ...details, result: redact(params['result']) };
    this.repository.update(runId, actionId, status, JSON.stringify(result));
    this.store.event(
      runId,
      actionEvents.result,
      { action_id: actionId, from: previous, status, ...result },
      { span_id: text(details['span_id']) },
    );
  }

  private checkRunning(runId: string): void {
    const run = this.store.run(runId);
    if (run['status'] !== RunStatus.Running) throw new FrameworkError(ErrorCode.INVALID_STATE);
    if (run['cancel_requested']) throw new FrameworkError(ErrorCode.CANCELLED);
  }

  private actionState(runId: string, params: Fields) {
    const actionId = text(params['action_id']);
    const row = this.repository.byId(runId, actionId);
    if (!row) throw new FrameworkError(ErrorCode.INVALID_STATE);
    const state = { actionId, previous: text(row['status']), details: parsed(row['result']) };
    return state;
  }
}
