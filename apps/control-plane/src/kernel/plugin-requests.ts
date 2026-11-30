import { object, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import type { TraceIds } from '../storage/store.js';
import type { Fields } from '../utilities/values.js';
import type { CapabilityAuthorization } from './capability-authorization.js';
import type { CallOptions, Plugin } from './capability-registry.js';
import type { HostTrace } from './host-trace.js';
import { HostMethod } from './plugin-protocol.js';

const persisted = { persisted: true };
type InvokeCapability = (capability: string, input: Fields, options: CallOptions) => Promise<unknown>;

interface PluginRequestContext {
  plugin: Plugin;
  capability: string;
  input: Fields;
  ids: TraceIds;
  options: CallOptions;
}

/** Handles requests from the child on the same call scope that granted its capabilities. */
export class PluginRequests {
  constructor(
    private readonly trace: HostTrace,
    private readonly authorization: CapabilityAuthorization,
    private readonly call: InvokeCapability,
    private readonly check: (signal: AbortSignal) => void,
  ) {}

  async handle(
    method: string, payload: Fields, signal: AbortSignal, context: PluginRequestContext,
  ): Promise<unknown> {
    this.check(signal);
    const { plugin, capability, input, ids, options } = context;
    if (method === HostMethod.Events) {
      this.trace.batch(payload, ids);
      return persisted;
    }
    if (method === HostMethod.Action) {
      this.authorization.acknowledge(capability, options.action, input, payload);
      return persisted;
    }
    if (method === HostMethod.Event) {
      const kind = text(payload['kind']);
      if (!/^(provider|ai|plugin)\./.test(kind)) throw new FrameworkError(ErrorCode.INVALID_EVENT);
      const fields = object(payload['payload'] ?? {});
      this.trace.pluginEvent(kind, fields, payload['event_id'], ids);
      return persisted;
    }
    if (method === HostMethod.Call) {
      const needed = text(payload['capability']);
      if (!plugin.required_capabilities.includes(needed) && !plugin.optional_capabilities.includes(needed))
        throw new FrameworkError(ErrorCode.CAPABILITY_DENIED, 'Undeclared plugin dependency');
      const nested = object(payload['input']);
      const action = this.authorization.delegatedAction(needed, capability, options.action, input, nested);
      const next = {
        parent: ids.span_id ?? null,
        timeout: null,
        ancestry: [...options.ancestry, capability],
        span: null,
        action,
        signal,
      };
      return this.call(needed, nested, next);
    }
    throw new FrameworkError(ErrorCode.METHOD_NOT_FOUND, method);
  }
}
