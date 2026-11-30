import { sha256 } from '../utilities/hashing.js';
import { readFile } from 'node:fs/promises';
import { FileUsage } from '../storage/file-usage.js';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { decode, object, text, type ContractMap } from '@game-automation/contracts';
import { ErrorCode, FrameworkError, frameworkError } from '@game-automation/contracts/errors';
import { Host } from '../kernel/host.js';
import { requireDiskSpace } from '../utilities/disk.js';
import { integer, uid, type Fields } from '../utilities/values.js';
import { within } from '../utilities/files.js';
import { actionReserveMs } from '../workflow/deadline.js';
import type { Execution } from '../workflow/execution.js';
import { ProgressStore } from './progress.js';
import type { Action, Facts, Observation, Pending, RuntimeObservation } from './types.js';
import { Diagnostics } from './diagnostics.js';

const observationPollMs = 1000;
const defaultObservationRecoverySeconds = 30;

export class Runtime {
  readonly store;
  readonly directory: string;
  readonly host: Host;
  readonly diagnostics: Diagnostics;
  readonly usage: FileUsage;
  readonly cache = new Map<string, { facts: Facts; event: string }>();
  step: string | null = null;
  private started = 0;
  watchdog: { check(): void; observeProgress(proof: string): void } | null = null;

  constructor(
    readonly execution: Execution,
    readonly runId: string,
    readonly task: Fields,
    readonly manifest: Fields,
    readonly session: Fields,
    readonly credentialPath: string,
    readonly progress: ProgressStore,
    host: Host,
  ) {
    this.store = execution.store;
    this.directory = this.store.runDirectory(runId);
    this.host = host;
    this.usage = new FileUsage(this.directory);
    this.diagnostics = new Diagnostics(this);
  }

  check(): void {
    this.execution.check(this.runId);
    if (this.host.failure) throw this.host.failure;
    this.watchdog?.check();
  }

  record(kind: string, payload: Fields, span: string | null = this.step, parent: string | null = null): string {
    const event = this.store.event(this.runId, kind, payload, { span_id: span, parent_span_id: parent });
    return text(event['event_id']);
  }

  begin(reason: string): void {
    this.finish();
    this.step = uid('span');
    this.started = performance.now();
    this.record('gameplay.step.started', { capability: 'gameplay.step', reason });
  }

  finish(error?: unknown): void {
    if (!this.step) return;
    const failure = error === undefined ? null : frameworkError(error);
    const status = failure
      ? [ErrorCode.CANCELLED, ErrorCode.PREVIOUS_PROCESS_EXITED].includes(failure.code)
        ? 'incomplete'
        : 'failed'
      : 'completed';
    const payload: Fields = { duration_ms: Math.round(performance.now() - this.started) };
    if (failure) payload['error'] = failure.details();
    const span = this.step;
    this.step = null;
    if (!this.host.failure && !this.store.database.failure)
      this.record(`gameplay.step.${status}`, payload, span);
  }

  async call(
    capability: string,
    input: Fields,
    timeout: number | null = null,
    parent: string | null = this.step,
  ): Promise<unknown> {
    this.check();
    const context = { capability, parent_span_id: parent, timeout };
    try {
      return await this.host.execute('call', input, context);
    } finally {
      if (typeof input['workspace'] === 'string') await this.usage.track(input['workspace']);
      if (typeof input['destination'] === 'string') await this.usage.track(input['destination']);
    }
  }

  async pause(milliseconds: number): Promise<void> {
    this.check();
    const remaining = this.execution.deadline.remaining();
    const duration = remaining === null ? milliseconds : Math.min(milliseconds, Math.ceil(remaining));
    await delay(duration, undefined, { signal: this.execution.signal });
    this.check();
  }

  async admit(initial = false): Promise<void> {
    this.check();
    for (const path of this.host.artifacts) {
      await this.usage.track(path);
      this.host.artifacts.delete(path);
    }
    const settings = object(object(this.manifest['application'])['gameplay']);
    const eventBytes = this.store.eventBytes(this.runId);
    const remaining =
      integer(settings['evidence_budget_bytes']) - (await this.usage.total()) - 2 * eventBytes;
    const headroom = 128 * 1024 ** 2;
    if (remaining < headroom) throw new FrameworkError(ErrorCode.EVIDENCE_BUDGET);
    requireDiskSpace(
      this.directory,
      integer(settings['reserve_bytes']) + (initial ? remaining : headroom),
    );
  }

  async observe(): Promise<Observation> {
    const settings = object(object(this.manifest['application'])['gameplay']);
    const recoverySeconds = integer(settings['observation_recovery_seconds'] ?? defaultObservationRecoverySeconds);
    if (recoverySeconds < 0 || recoverySeconds * 1000 > 2 ** 31 - 1)
      throw new FrameworkError(ErrorCode.WORKFLOW_INVALID, 'Invalid observation recovery time');
    let recoveryEnd: number | null = null;
    let lastFailure: FrameworkError | null = null;
    for (;;) {
      await this.admit();
      const recoveryTimeout = recoveryEnd === null
        ? 0 : Math.floor(this.observationRecoveryRemaining(recoveryEnd) / 1000);
      if (recoveryTimeout < 1 && lastFailure) throw lastFailure;
      try {
        const reference = `artifacts/${uid('observation')}`;
        const request = {
          session: this.session,
          package_name: this.task['target'],
          workspace: within(this.directory, reference),
          sensitive_regions: this.host.screenReview.masks,
          credential_path: this.credentialPath,
          reviewed_frames: [...this.host.screenReview.frames.keys()],
        };
        const result = decode(
          'device-capture-result',
          await this.call('device.capture', request, recoveryTimeout),
        );
        confirmSession(this.session, result.session);
        if (result.screenshot.file_name !== 'screen.png')
          throw new FrameworkError(ErrorCode.INVALID_SCREENSHOT);
        const image = await readFile(within(this.directory, `${reference}/screen.png`));
        if (
          image.length < 24 ||
          image.length !== result.screenshot.size_bytes ||
          image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
          image.readUInt32BE(16) !== result.screenshot.width ||
          image.readUInt32BE(20) !== result.screenshot.height ||
          sha256(image) !== result.screenshot.sha256
        )
          throw new FrameworkError(ErrorCode.INVALID_SCREENSHOT);
        this.host.screenReview.requireFrame(result.screenshot.sha256);
        const observation = {
          ...result,
          observation_id: uid('obs'),
          observed_at_ms: Date.now(),
          evidence_ref: `${reference}/screen.png`,
        };
        this.record('gameplay.observation', observation);
        return observation;
      } catch (error) {
        if (!(error instanceof FrameworkError)) throw error;
        this.check();
        // A timed-out recheck still leaves the original safety or observation failure unresolved.
        if (error.code === ErrorCode.TIMEOUT && lastFailure) throw lastFailure;
        const transientPrivacy = error.code === ErrorCode.SCREEN_PRIVACY_UNVERIFIED && error.retryable;
        if (error.code !== ErrorCode.DEVICE_OBSERVATION_UNSTABLE && !transientPrivacy) throw error;
        lastFailure = error;
        recoveryEnd ??= performance.now() + recoverySeconds * 1000;
        const remaining = this.observationRecoveryRemaining(recoveryEnd);
        if (remaining < observationPollMs * 2) throw error;
        // Leave room for another capture as well as the poll delay.
        this.record('gameplay.observation.retry', { reason: error.code, remaining_ms: Math.floor(remaining) });
        await this.pause(observationPollMs);
      }
    }
  }

  private observationRecoveryRemaining(end: number): number {
    const taskRemaining = this.execution.deadline.remaining();
    const available = taskRemaining === null ? Infinity : taskRemaining - actionReserveMs;
    return Math.max(0, Math.min(end - performance.now(), available));
  }

  async observeRuntime(): Promise<RuntimeObservation> {
    const request = { session: this.session, package_name: this.task['target'] };
    const result = decode('device-runtime-result', await this.call('device.runtime', request, 0));
    confirmSession(this.session, result.session);
    const observation = { observation_id: uid('obs'), runtime: result.runtime };
    this.record('gameplay.runtime.observed', observation);
    return observation;
  }

  async perform(
    action: Action,
    observation: Observation | RuntimeObservation,
    source = 'operator',
    targetGuard: string | null = null,
    pageGuard: ContractMap['perception-locate-result']['page_guard'] = null,
    exploration: Pending['exploration'] | null = null,
    intent: Omit<Partial<Pending>, 'action' | 'observation_id' | 'run_id' | 'image_ref'> = {},
  ): Promise<string> {
    await this.admit();
    this.execution.checkAction(this.runId);
    decode('gameplay-action', action);
    if (exploration) {
      const target = this.store.exploration.get(
        exploration.workspace_key, 'element', exploration.element_id,
      );
      const suspended = this.progress.data.exploration_supervisor;
      if (
        target &&
        (target.data.supervision?.quarantined ||
          (suspended?.scope === exploration.workspace_key &&
            suspended.feedback?.element_id === target.id))
      ) {
        this.record('exploration.supervision.dispatch_denied', {
          element_id: target.id,
          observation_id: observation.observation_id,
          reason: target.data.supervision?.quarantined ? 'quarantined-target' : 'recovery-required',
          dispatched: false,
        });
        throw new FrameworkError(
          ErrorCode.STALE_OBSERVATION,
          'Target suspended by exploration supervision; select another route',
        );
      }
    }
    const data = this.progress.data;
    const image = 'screenshot' in observation ? observation : null;
    if (data.pending)
      throw new FrameworkError(
        ErrorCode.ACTION_ALREADY_DISPATCHED,
        'Reconcile the pending action first',
      );
    const previousAction = this.store.latestAction(this.runId)?.['action_id'];
    if (action.type === 'credential') {
      if (!action.credential_field || !action.bounds)
        throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
      data.sensitive_regions.push(action.bounds);
    }
    if (action.type === 'launch') {
      if (observation.runtime.alive || data.recovery_rounds >= 2)
        throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED);
      data.recovery_rounds += 1;
    }
    data.pending = {
      ...intent,
      observation_id: observation.observation_id,
      action,
      run_id: this.runId,
      ...(image ? { image_ref: image.evidence_ref } : {}),
      step_id: this.step,
      ...(exploration ? { exploration } : {}),
    };
    this.progress.save();
    const request = {
      session: this.session,
      package_name: this.task['target'],
      runtime: observation.runtime,
      action,
      sensitive_regions: this.host.screenReview.masks,
      credential_path: this.credentialPath,
      ...(image ? {
        observation_path: within(this.directory, image.evidence_ref),
        reviewed_frame: image.screenshot.sha256,
      } : {}),
      target_guard: targetGuard,
      page_guard: pageGuard,
    };
    let result: Fields;
    try {
      result = object(await this.host.execute('perform', request, { parent_span_id: this.step }));
    } catch (error) {
      if (this.host.failure || this.store.database.failure) throw error;
      const latest = this.store.latestAction(this.runId);
      const created = latest && latest['action_id'] !== previousAction;
      if (!created || latest['status'] === 'rejected') {
        data.pending = null;
        this.record('gameplay.action.not_dispatched', {
          action_id: created ? latest['action_id'] : null,
          observation_id: observation.observation_id,
          error: frameworkError(error).details(),
        });
      } else {
        data.pending.action_id = text(latest['action_id']);
      }
      this.progress.save();
      throw error;
    }
    const actionId = text(result['action_id']);
    this.record('gameplay.action.origin', { action_id: actionId, source });
    data.pending.action_id = actionId;
    this.progress.save();
    this.diagnostics.request(actionId);
    return actionId;
  }

  outcome(runId: string, actionId: string, status: string, result: Fields): void {
    this.store.command('finish_device_action', {
      run_id: runId,
      action_id: actionId,
      status,
      result,
    });
  }

  checkpoint(observation: RuntimeObservation): void {
    this.progress.data.checkpoint = {
      run_id: this.runId,
      observation_id: observation.observation_id,
      runtime: observation.runtime,
    };
    this.progress.save();
  }
}

export function confirmSession(expected: Fields, actual: Fields): void {
  if (['instance_id', 'instance_index', 'serial'].some((key) => expected[key] !== actual[key]))
    throw new FrameworkError(ErrorCode.DEVICE_IDENTITY_CHANGED);
}
