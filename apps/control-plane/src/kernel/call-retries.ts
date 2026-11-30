import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { decode, object } from '@game-automation/contracts';
import { ErrorCode, FrameworkError, frameworkError } from '@game-automation/contracts/errors';
import { ActionStatus } from '../storage/ledger-states.js';
import type { Store, TraceIds } from '../storage/store.js';
import { integer, uid, type Fields } from '../utilities/values.js';
import { Capability, capabilityContracts, type CallOptions, type CapabilityRegistry, type Plugin } from './capability-registry.js';
import type { HostTrace } from './host-trace.js';

const timing = { installGraceSeconds: 60, deviceSeconds: 120, modelGraceSeconds: 45, retryBackoffMs: 50 };
const incompleteErrors = new Set([
  ErrorCode.TIMEOUT, ErrorCode.PROCESS_EXITED, ErrorCode.CANCELLED, ErrorCode.DEVICE_INSTALL_UNKNOWN,
]);
const callEvent = {
  started: 'call.started',
  completed: 'call.completed',
  incomplete: 'call.incomplete',
  failed: 'call.failed',
  retry: 'call.retry',
};
type InvokeAttempt = (timeout: number, ids: TraceIds) => Promise<unknown>;

/** Retry only capabilities declared safe to repeat. A device mutation may have already happened. */
export class CallRetries {
  constructor(
    private readonly store: Store,
    private readonly runId: string,
    private readonly application: Fields,
    private readonly registry: CapabilityRegistry,
    private readonly trace: HostTrace,
  ) {}

  async run(
    capability: string, input: Fields, options: CallOptions, plugin: Plugin, mutating: boolean,
    check: (signal: AbortSignal) => void, invoke: InvokeAttempt,
  ): Promise<unknown> {
    const contract = capabilityContracts[capability];
    if (contract) decode(contract[0], input);
    const attempts =
      !mutating && plugin.retry_safe.includes(capability)
        ? integer(this.application['max_attempts'])
        : 1;
    const timeout = this.timeoutFor(capability, options.timeout);
    if (timeout < 0 || attempts < 1) throw new FrameworkError(ErrorCode.INVALID_CONTRACT);
    let retryOf: string | null = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      check(options.signal);
      const span = options.span && attempt === 1 ? options.span : uid('span');
      const ids: TraceIds = {
        span_id: span,
        parent_span_id: options.parent ?? this.store.segmentSpan(this.runId),
        request_id: uid('req'),
      };
      const started = performance.now();
      const inputRef = this.trace.artifact(`calls/${span}/input.json`, input);
      const payload = {
        capability,
        plugin: plugin.name,
        attempt,
        retry_of: retryOf,
        input_ref: inputRef,
        unavailable_optional_capabilities: plugin.optional_capabilities.filter(
          (item) => !this.registry.has(item),
        ),
      };
      this.trace.record(callEvent.started, payload, ids);
      try {
        const result = await invoke(timeout, ids);
        if (contract) decode(contract[1], result);
        const outputRef = this.trace.artifact(`calls/${span}/output.json`, result);
        this.trace.record(
          callEvent.completed,
          {
            capability,
            output_ref: outputRef,
            duration_ms: Math.round(performance.now() - started),
            attempt,
          },
          ids,
        );
        return result;
      } catch (error) {
        const failure = frameworkError(error);
        const incomplete =
          incompleteErrors.has(failure.code) ||
          (mutating && this.store.latestAction(this.runId)?.['status'] === ActionStatus.Unknown);
        const exception =
          error instanceof Error && !(error instanceof FrameworkError)
            ? { name: error.name, stack: error.stack ?? null }
            : null;
        this.trace.record(
          incomplete ? callEvent.incomplete : callEvent.failed,
          {
            capability,
            error: failure.details(),
            exception,
            attempt,
            duration_ms: Math.round(performance.now() - started),
          },
          ids,
        );
        if (attempt >= attempts || !failure.retryable) throw failure;
        retryOf = span;
        this.trace.record(callEvent.retry, { previous_span_id: span, next_attempt: attempt + 1 }, ids);
        await delay(timing.retryBackoffMs * attempt);
      }
    }
    throw new FrameworkError(ErrorCode.CALL_FAILED);
  }

  private timeoutFor(capability: string, requested: number | null): number {
    if (/^(device|emulator)\./.test(capability) && (requested === null || requested === 0)) {
      const settings = object(this.application['device']);
      if (capability === Capability.DeviceInstall)
        return integer(settings['install_timeout_seconds']) + timing.installGraceSeconds;
      return integer(settings['operation_timeout_seconds'] ?? timing.deviceSeconds);
    }
    if (requested !== null) return requested;
    if (capability === Capability.AiDecide)
      return integer(object(this.application['codex'])['timeout_seconds']) + timing.modelGraceSeconds;
    return integer(this.application['call_timeout_seconds']);
  }
}
