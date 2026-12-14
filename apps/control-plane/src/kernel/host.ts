import { object, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError, frameworkError } from '@game-automation/contracts/errors';
import { ActionStatus } from '../storage/ledger-states.js';
import type { Store } from '../storage/store.js';
import { integer, optionalText, strings, uid, type Fields } from '../utilities/values.js';
import { CallRetries } from './call-retries.js';
import { CapabilityAuthorization, deviceCapability, DeviceOperation } from './capability-authorization.js';
import { CapabilityRegistry, type CallOptions } from './capability-registry.js';
import { DeviceLifecycle, LifecycleOperation } from './device-lifecycle.js';
import { HostTrace } from './host-trace.js';
import { PluginProcess } from './plugin-process.js';
import { PluginRequests } from './plugin-requests.js';
import { ScreenReview } from './screen-review.js';

/** Coordinates host services without exposing plugin transport or device authority to callers. */
export class Host {
  readonly screenReview: ScreenReview;
  private readonly registry: CapabilityRegistry;
  private readonly trace: HostTrace;
  private readonly application: Fields;
  private readonly workflowRun: string | null;
  private readonly deviceLifecycle: DeviceLifecycle;
  private readonly authorization: CapabilityAuthorization;
  private readonly retries: CallRetries;
  private readonly process: PluginProcess;
  private readonly requests: PluginRequests;

  get artifacts(): Set<string> {
    return this.trace.artifacts;
  }

  get failure(): FrameworkError | undefined {
    return this.trace.failure;
  }

  static fromManifest(
    store: Store, runId: string, manifest: Fields, signal: AbortSignal, admitAction?: () => void,
  ): Host {
    return new Host(store, runId, CapabilityRegistry.configuration(manifest), signal, admitAction);
  }

  constructor(
    private readonly store: Store,
    readonly runId: string,
    configuration: Fields,
    private readonly signal: AbortSignal,
    admitAction?: () => void,
  ) {
    this.application = object(configuration['application']);
    this.screenReview = new ScreenReview(store.input(runId), this.application);
    this.workflowRun = optionalText(store.input(runId)['workflow_run']);
    this.registry = new CapabilityRegistry(configuration['providers']);
    this.trace = new HostTrace(store, runId);
    this.deviceLifecycle = new DeviceLifecycle(store, runId, this.trace, signal);
    this.authorization = new CapabilityAuthorization(
      store, runId, this.registry, this.deviceLifecycle, this.screenReview, admitAction,
    );
    this.retries = new CallRetries(store, runId, this.application, this.registry, this.trace);
    this.process = new PluginProcess(this.application);
    this.requests = new PluginRequests(this.trace, this.authorization,
      (capability, input, options) => this.call(capability, input, options),
      (signal) => this.check(signal));
  }

  supports(capability: string): boolean {
    return this.registry.has(capability);
  }

  async lifecycle(value: Fields): Promise<void> {
    await this.deviceLifecycle.run(value, (capability, input, options) => this.call(capability, input, options));
  }

  private check(signal: AbortSignal = this.signal): void {
    if (this.failure) throw this.failure;
    if (this.store.database.failure) throw this.store.database.failure;
    this.store.checkCleanup();
    if (
      this.signal.aborted ||
      signal.aborted ||
      (this.deviceLifecycle.current?.input.operation !== LifecycleOperation.Close &&
        (this.store.run(this.runId)['cancel_requested'] ||
          (this.workflowRun && this.store.run(this.workflowRun)['cancel_requested'])))
    )
      throw new FrameworkError(ErrorCode.CANCELLED);
  }

  /** Prepare a durable action intent before opening an RPC path that can dispatch it. */
  async execute(
    operation: string,
    input: Fields,
    context: Fields,
    signal = this.signal,
  ): Promise<unknown> {
    const options: CallOptions = {
      parent: optionalText(context['parent_span_id']),
      timeout: context['timeout'] == null ? null : integer(context['timeout']),
      ancestry: strings(context['ancestry'] ?? []),
      span: optionalText(context['span_id']),
      action: null,
      signal,
    };
    if (operation === DeviceOperation.Call) return this.call(text(context['capability']), input, options);
    const capability = deviceCapability(operation);
    this.check();
    this.authorization.directMutation(operation, capability, input);
    const maximum = operation === DeviceOperation.Perform ? null : integer(this.application['max_actions']);
    if (maximum !== null && maximum <= 0) throw new FrameworkError(ErrorCode.BUDGET_EXHAUSTED);
    const span = uid('span');
    const reference = this.trace.artifact(
      `artifacts/${uid(operation === DeviceOperation.Perform ? 'action' : operation)}/input.json`,
      input,
    );
    const intent = {
      run_id: this.runId,
      instance_id: text(object(input['session'])['instance_id']),
      input_ref: reference,
      max_actions: maximum,
      span_id: span,
      capability,
    };
    const action = text(this.store.command('begin_device_action', intent));
    try {
      const result = object(
        await this.call(capability, input, { ...options, span, action, timeout: 0 }),
      );
      if (this.store.latestAction(this.runId)?.['status'] !== ActionStatus.Unknown)
        throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
      const status =
        operation !== DeviceOperation.Perform && result['status'] === ActionStatus.Rejected ? ActionStatus.Rejected : ActionStatus.Executed;
      this.store.command('finish_device_action', {
        run_id: this.runId,
        action_id: action,
        status,
        result,
      });
      const output = operation === DeviceOperation.Perform ? { ...result, action_id: action } : result;
      return output;
    } catch (error) {
      if (this.store.latestAction(this.runId)?.['status'] === ActionStatus.Prepared) {
        const result = { error: frameworkError(error).details(), dispatched: false };
        this.store.command('finish_device_action', {
          run_id: this.runId,
          action_id: action,
          status: ActionStatus.Rejected,
          result,
        });
      }
      throw error;
    }
  }

  private async call(capability: string, input: Fields, options: CallOptions): Promise<unknown> {
    this.check(options.signal);
    const { plugin, mutating } = this.authorization.authorizeCall(capability, input, options);
    return this.retries.run(capability, input, options, plugin, mutating,
      (signal) => this.check(signal),
      (timeout, ids) => {
        const scope = { plugin, capability, input, ids, options };
        return this.process.invoke(plugin, capability, input, {
          signal: options.signal,
          timeout,
          context: () => ({ task_id: this.store.run(this.runId)['task_id'], run_id: this.runId, ...ids }),
          check: (signal) => this.check(signal),
          inbound: (method, payload, signal) => this.requests.handle(method, payload, signal, scope),
          observe: (direction, message) => this.trace.rpc(direction, message, ids),
          stderr: (line) => this.trace.stderr(line, ids),
        });
      });
  }
}
