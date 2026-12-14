import { packageWorkspace } from './package-identity.js';
import { performance } from 'node:perf_hooks';
import { decode, object, text, type ContractMap } from '@game-automation/contracts';
import { ErrorCode, FrameworkError, frameworkError } from '@game-automation/contracts/errors';
import { previousClose } from '../storage/lifecycle.js';
import { ActionStatus, RunEvent, RunStatus, settledRunStatuses } from '../storage/ledger-states.js';
import type { Store } from '../storage/store.js';
import { canonical, uid, type Fields } from '../utilities/values.js';
import { Capability, type CallOptions } from './capability-registry.js';
import type { HostTrace } from './host-trace.js';

export const LifecycleOperation = { Close: 'close', Restore: 'restore' } as const;
const lifecycleTimeoutSeconds = 90;
type InvokeCapability = (capability: string, input: Fields, options: CallOptions) => Promise<unknown>;

interface LifecycleIntent {
  input: ContractMap['device-lifecycle-request'];
  span: string;
  dispatched: boolean;
}

/** Controls a single close or restore so a plugin cannot borrow another action's approval. */
export class DeviceLifecycle {
  private intent: LifecycleIntent | undefined;

  constructor(
    private readonly store: Store,
    private readonly runId: string,
    private readonly trace: HostTrace,
    private readonly signal: AbortSignal,
  ) {}

  get current(): Readonly<LifecycleIntent> | undefined {
    return this.intent;
  }

  /** Record dispatch before acknowledging it, just as the regular action ledger does. */
  acknowledge(expected: Fields): void {
    const intent = this.intent;
    if (!intent || intent.dispatched) throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    const payload = { operation: intent.input.operation, ...expected };
    const ids = { span_id: intent.span, parent_span_id: this.store.segmentSpan(this.runId) };
    this.trace.record('gameplay.lifecycle.dispatched', payload, ids);
    intent.dispatched = true;
  }

  async run(value: Fields, call: InvokeCapability): Promise<void> {
    if (this.intent) throw new FrameworkError(ErrorCode.RUN_BUSY);
    const input = decode('device-lifecycle-request', value);
    const task = this.store.input(this.runId);
    const state = text(this.store.run(this.runId)['status']);
    const bound = this.store
      .events(this.runId, { kinds: ['device.session.bound'], limit: 1 })
      .at(-1);
    const apkKey = this.store.reservations.reservedApk(input.session.instance_id);
    if (
      task['kind'] !== 'gameplay' ||
      input.package_name !== task['target'] ||
      input.sha256 !== object(task['metadata'])['sha256'] ||
      input.session.instance_id !== task['instance_id'] ||
      canonical(bound?.payload['request']) !== canonical(input.session) ||
      apkKey !== packageWorkspace(task) ||
      (input.operation === LifecycleOperation.Close
        ? !settledRunStatuses.has(state)
        : state !== RunStatus.Running || !previousClose(this.store, this.runId))
    )
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    const span = uid('span');
    const ids = { span_id: span, parent_span_id: this.store.segmentSpan(this.runId) };
    const started = performance.now();
    const inputRef = this.trace.artifact(`calls/${span}/input.json`, input);
    const intent = {
      capability: `gameplay.${input.operation}`,
      operation: input.operation,
      package_name: input.package_name,
      sha256: input.sha256,
      instance_id: input.session.instance_id,
      input_ref: inputRef,
      state_event_id:
        this.store.events(this.runId, { kinds: [RunEvent.State], limit: 1 }).at(-1)?.event_id ?? null,
    };
    this.trace.record('gameplay.lifecycle.started', intent, ids);
    this.intent = { input, span, dispatched: false };
    try {
      const options: CallOptions = {
        parent: span,
        timeout: lifecycleTimeoutSeconds,
        ancestry: [],
        span: null,
        action: null,
        signal: this.signal,
      };
      const result = decode(
        'device-lifecycle-result',
        await call(Capability.DeviceLifecycle, object(input), options),
      );
      const expected =
        input.operation === LifecycleOperation.Close
          ? ['closed', 'already_closed', 'not_installed']
          : ['restored', 'already_running'];
      if (
        result.session.instance_id !== input.session.instance_id ||
        result.session.serial !== input.session.serial ||
        result.before.package_name !== input.package_name ||
        result.after.package_name !== input.package_name ||
        ((result.status === 'closed' || result.status === 'restored') &&
          !this.intent.dispatched) ||
        (result.status === 'not_installed' && this.intent.dispatched) ||
        (input.operation === LifecycleOperation.Close &&
          result.after.processes.some((process) => !process.state.startsWith('Z'))) ||
        (input.operation === LifecycleOperation.Restore && !result.after.alive)
      )
        throw new FrameworkError(ErrorCode.INVALID_ADB_OUTPUT);
      if (!expected.includes(result.status))
        throw new FrameworkError(
          ErrorCode.GAMEPLAY_BLOCKED,
          'Target process lifecycle could not be verified',
        );
      const outputRef = this.trace.artifact(`calls/${span}/output.json`, result);
      this.trace.record(
        'gameplay.lifecycle.finished',
        {
          ...intent,
          status: result.status,
          dispatched: this.intent.dispatched,
          output_ref: outputRef,
          duration_ms: Math.round(performance.now() - started),
        },
        ids,
      );
    } catch (error) {
      this.trace.record(
        'gameplay.lifecycle.incomplete',
        {
          ...intent,
          status: ActionStatus.Unknown,
          dispatched: this.intent.dispatched,
          duration_ms: Math.round(performance.now() - started),
          error: frameworkError(error).details(),
        },
        ids,
      );
      throw error;
    } finally {
      this.intent = undefined;
    }
  }

}
