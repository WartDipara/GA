import { decode, object, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { ActionStatus } from '../storage/ledger-states.js';
import type { Store } from '../storage/store.js';
import { canonical, type Fields } from '../utilities/values.js';
import { Capability, capabilityContracts, type CallOptions, type CapabilityRegistry } from './capability-registry.js';
import { LifecycleOperation, type DeviceLifecycle } from './device-lifecycle.js';
import type { ScreenReview } from './screen-review.js';

export const DeviceOperation = { Call: 'call', Install: 'install', Uninstall: 'uninstall', Perform: 'perform' } as const;
const mutationByOperation = new Map<string, string>([
  [DeviceOperation.Install, Capability.DeviceInstall],
  [DeviceOperation.Uninstall, Capability.DeviceUninstall],
  [DeviceOperation.Perform, Capability.DeviceExecute],
]);

export function deviceCapability(operation: string): string {
  const capability = mutationByOperation.get(operation);
  if (!capability) throw new FrameworkError(ErrorCode.METHOD_NOT_FOUND);
  return capability;
}

const maxDependencyDepth = 8;
const dispatchableCapabilities = new Set<string>([
  Capability.DeviceInstall, Capability.DeviceUninstall, Capability.DeviceExecute,
]);
const mutations = new Set<string>([
  ...dispatchableCapabilities, Capability.DeviceLifecycle, Capability.EmulatorActivate,
]);
const lifecycleCapabilities = new Set<string>([
  Capability.DeviceLifecycle, Capability.EmulatorSession, Capability.EmulatorActivate,
]);
const activationActions = new Set(['launch', 'return']);
type LifecycleIntent = NonNullable<DeviceLifecycle['current']>;

/** Checks which capability a caller may use and which recorded intent grants device access. */
export class CapabilityAuthorization {
  constructor(
    private readonly store: Store,
    private readonly runId: string,
    private readonly registry: CapabilityRegistry,
    private readonly lifecycle: DeviceLifecycle,
    private readonly screenReview: ScreenReview,
    private readonly admitAction?: () => void,
  ) {}

  directMutation(operation: string, capability: string, input: Fields): void {
    if (!this.registry.resolve(capability).mutating.includes(capability))
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    const contract = capabilityContracts[capability];
    if (contract) decode(contract[0], input);
    if (operation === DeviceOperation.Perform) {
      const task = this.store.input(this.runId);
      const request = decode('device-execute-request', input);
      if (task['kind'] !== 'gameplay' || request.package_name !== task['target'] ||
          canonical(request.sensitive_regions) !== canonical(this.screenReview.masks))
        throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
      try {
        this.screenReview.authorizeAction(request);
      } catch (error) {
        this.store.event(this.runId, 'gameplay.action.admission_denied', {
          action_type: request.action.type, dispatched: false,
          code: ErrorCode.DEVICE_ACTION_UNAPPROVED,
        });
        throw error;
      }
    }
    if (operation === DeviceOperation.Uninstall) {
      const task = this.store.input(this.runId);
      if (task['kind'] !== 'device_preparation' || task['adopt_existing'] === true ||
          input['package_name'] !== task['target'])
        throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    }
  }

  /** Bind mutations to the exact intent that opened the device access path. */
  authorizeCall(capability: string, input: Fields, options: CallOptions) {
    const lifecycle = this.lifecycle.current;
    if (capability === Capability.DeviceLifecycle && !lifecycle)
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    if (lifecycle && !lifecycleCapabilities.has(capability))
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    if (options.ancestry.includes(capability) || options.ancestry.length >= maxDependencyDepth)
      throw new FrameworkError(ErrorCode.DEPENDENCY_CYCLE);
    const plugin = this.registry.resolve(capability);
    if (capability === 'device.capture') {
      const request = decode('device-capture-request', input);
      const task = this.store.input(this.runId);
      if (task['kind'] !== 'gameplay' || request.package_name !== task['target'] ||
          canonical(request.sensitive_regions) !== canonical(this.screenReview.masks) ||
          canonical(request.reviewed_frames ?? []) !== canonical([...this.screenReview.frames.keys()]))
        throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    }
    const mutating = plugin.mutating.includes(capability);
    if (mutations.has(capability) && !mutating)
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    if (mutating) {
      if (lifecycle) this.authorizeLifecycle(capability, input, options, lifecycle);
      else this.authorizeAction(capability, options);
    }
    const authorization = { plugin, mutating };
    return authorization;
  }

  private authorizeLifecycle(capability: string, input: Fields, options: CallOptions, intent: LifecycleIntent): void {
    const direct = capability === Capability.DeviceLifecycle && options.ancestry.length === 0 &&
      canonical(input) === canonical(intent.input);
    const request = { session: intent.input.session, package_name: intent.input.package_name };
    const delegated = capability === Capability.EmulatorActivate &&
      intent.input.operation === LifecycleOperation.Restore && intent.dispatched &&
      canonical(options.ancestry) === canonical([Capability.DeviceLifecycle]) &&
      canonical(input) === canonical(request);
    if (!direct && !delegated) throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
  }

  private authorizeAction(capability: string, options: CallOptions): void {
    const action = this.store.latestAction(this.runId);
    const delegated = capability === Capability.EmulatorActivate;
    const expected = delegated ? ActionStatus.Unknown : ActionStatus.Prepared;
    if (!mutations.has(capability) || !action || action['action_id'] !== options.action ||
        action['status'] !== expected || action['run_id'] !== this.runId ||
        (delegated && canonical(options.ancestry) !== canonical([Capability.DeviceExecute])))
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
  }

  /** Return an acknowledgement only after the writer has committed the dispatch. */
  acknowledge(capability: string, actionId: string | null, input: Fields, payload: Fields): void {
    this.admitAction?.();
    const session = object(input['session']);
    const expected = { instance_id: session['instance_id'], serial: session['serial'] };
    if (capability === Capability.DeviceLifecycle && this.lifecycle.current &&
        !this.lifecycle.current.dispatched && canonical(payload) === canonical(expected)) {
      this.lifecycle.acknowledge(expected);
      return;
    }
    if (!dispatchableCapabilities.has(capability) || !actionId ||
        canonical(payload) !== canonical(expected))
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    this.store.command('dispatch_device_action', { run_id: this.runId, action_id: actionId });
  }

  delegatedAction(
    needed: string, capability: string, actionId: string | null, input: Fields, nested: Fields,
  ): string | null {
    if (needed !== Capability.EmulatorActivate) return null;
    const expected = { session: input['session'], package_name: input['package_name'] };
    if (canonical(nested) !== canonical(expected))
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    const fromExecute = capability === Capability.DeviceExecute &&
      activationActions.has(text(object(input['action'])['type']));
    const fromRestore = capability === Capability.DeviceLifecycle &&
      input['operation'] === LifecycleOperation.Restore && this.lifecycle.current?.dispatched;
    if (!fromExecute && !fromRestore) throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    return actionId;
  }
}
