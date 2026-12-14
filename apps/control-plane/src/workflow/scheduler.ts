import { performance } from 'node:perf_hooks';
import { object, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError, frameworkError } from '@game-automation/contracts/errors';
import { canonical, strings, uid, type Fields } from '../utilities/values.js';
import type { Event } from '../storage/store.js';
import { buildWorkflow, type Stage, type StageContext } from './assembly.js';
import { verifyWorkflowDevices } from './device-preflight.js';
import type { Execution } from './execution.js';
import { revalidateDeviceStage } from './revalidation.js';
import { isScreenSafetyError } from './state-policy.js';

export class Scheduler {
  private readonly children: Map<string, string>;
  private readonly previousChildren = new Map<string, string>();
  private readonly selections = new Map<string, string>();
  private readonly completed = new Set<string>();
  private readonly invalidated = new Map<string, string>();

  constructor(
    private readonly execution: Execution,
    readonly runId: string,
    private readonly task: Fields,
    private readonly sourceFile: string | null,
  ) {
    const store = execution.store;
    const continuation = store.events(runId, { kinds: ['run.continued_from'], limit: 1 }).at(-1);
    if (continuation) {
      const previous = text(continuation.payload['run_id']);
      const old = store.run(previous);
      if (
        old['mode'] !== 'workflow' ||
        old['task_id'] !== store.run(runId)['task_id'] ||
        canonical(store.input(previous)) !== canonical(task)
      )
        throw new FrameworkError(ErrorCode.WORKFLOW_INVALID, 'Continuation input differs');
      this.previousChildren = this.restoreStages(previous);
    }
    this.children = this.restoreStages(runId);
  }

  /** Recover durable bindings and unfinished attempts in event order.
   * Invalidated children remain reconciliation sources but cannot satisfy a stage again.
   */
  private restoreStages(runId: string): Map<string, string> {
    const store = this.execution.store;
    const current = runId === this.runId;
    const taskId = text(store.run(runId)['task_id']);
    const children = new Map<string, string>();
    const pending = new Map<string, Event>();
    const invalidated = new Set<string>();
    const history = store.events(runId, {
      kinds: [
        'workflow.stage.started', 'workflow.stage.bound', 'workflow.stage.completed',
        'workflow.stage.failed', 'workflow.stage.incomplete', 'workflow.stage.invalidated',
      ],
    });
    for (const event of history) {
      if (event.kind !== 'workflow.stage.invalidated') continue;
      const id = text(event.payload['child_run']);
      invalidated.add(id);
      if (current) {
        const key = text(event.payload['key']);
        this.invalidated.set(key, id);
        this.previousChildren.delete(key);
      }
    }
    const bind = (key: string, id: string): void => {
      if (invalidated.has(id) || children.get(key) === id) return;
      if (children.has(key))
        throw new FrameworkError(ErrorCode.WORKFLOW_INVALID, 'Duplicate stage execution');
      if (store.run(id)['task_id'] !== taskId || store.input(id)['workflow_key'] !== key)
        throw new FrameworkError(ErrorCode.WORKFLOW_INVALID, 'Stage binding differs from its input');
      children.set(key, id);
    };
    // A child may have committed just before the parent recorded its binding.
    for (const { id, key } of store.workflows.children(runId)) bind(text(key), id);
    for (const event of history) {
      const { kind, span_id: span, payload } = event;
      if (current && span) {
        if (kind === 'workflow.stage.started') pending.set(span, event);
        else if (kind === 'workflow.stage.completed' || kind === 'workflow.stage.failed' ||
                 kind === 'workflow.stage.incomplete') pending.delete(span);
      }
      if (kind !== 'workflow.stage.completed' && kind !== 'workflow.stage.bound') continue;
      const key = text(payload['key']);
      const child = payload['child_run'];
      if (child != null) {
        const id = text(child);
        if (invalidated.has(id)) continue;
        bind(key, id);
      }
      if (kind !== 'workflow.stage.completed') continue;
      if (typeof payload['selection'] === 'string') this.selections.set(key, payload['selection']);
      if (current) this.completed.add(key);
    }
    for (const [span, event] of pending) {
      const payload = { ...event.payload, status: 'unknown', duration_ms: null };
      const ids = { span_id: span, parent_span_id: event.parent_span_id, request_id: event.request_id };
      store.event(runId, 'workflow.stage.incomplete', payload, ids);
    }
    return children;
  }

  private async step(stage: Stage, context: StageContext): Promise<void> {
    const { store } = this.execution;
    this.execution.check(this.runId);
    const key = stage.perApk ? `apk:${String(context.apkIndex)}:${stage.name}` : stage.name;
    let child = this.children.get(key) ?? null;
    if (child && store.run(child)['mode'] !== stage.mode)
      throw new FrameworkError(ErrorCode.WORKFLOW_INVALID, 'Stage mode changed');
    if (this.completed.has(key)) {
      if (stage.mode !== null && (!child || store.run(child)['status'] !== 'succeeded'))
        throw new FrameworkError(
          ErrorCode.WORKFLOW_INVALID,
          'Completed stage has no successful bound execution',
        );
      if (!stage.revalidation && !stage.resolve) {
        context.outputs[stage.name] = child;
        return;
      }
    }
    const span = uid('span');
    const payload: Fields = {
      key,
      stage: stage.name,
      capability: `workflow.${stage.name}`,
      apk_index: context.apkIndex,
      status: 'running',
    };
    store.command('transition', { run_id: this.runId, status: 'running', stage: stage.name });
    store.event(this.runId, 'workflow.stage.started', payload, { span_id: span });
    const started = performance.now();
    let recovered = false;
    let revalidated = false;
    try {
      if (stage.resolve) {
        const selection = await stage.resolve(this.execution, this.runId, context, this.selections.get(key));
        payload['selection'] = selection;
        this.selections.set(key, selection);
      } else if (stage.mode === null)
        store.event(this.runId, 'workflow.report.requested', {
          publication: 'after_business_outcome',
        });
      else {
        const previous = this.invalidated.get(key) ?? this.previousChildren.get(key);
        if (!child && previous && !this.invalidated.has(key)) {
          const old = store.run(previous);
          if (old['mode'] !== stage.mode)
            throw new FrameworkError(ErrorCode.WORKFLOW_INVALID, 'Stage mode changed');
          if (old['status'] === 'succeeded') {
            child = previous;
            this.children.set(key, child);
            payload['reused_from_previous_batch'] = true;
          }
        }
        const source = child ?? previous;
        if (child && store.run(child)['status'] === 'succeeded' && stage.revalidation) {
          revalidated = true;
          const reusable = await revalidateDeviceStage(
            this.execution,
            this.runId,
            child,
            span,
            stage.revalidation,
          );
          if (!reusable) {
            store.event(
              this.runId,
              'workflow.stage.invalidated',
              { key, child_run: child, reason: 'current-device-state-changed' },
              { parent_span_id: span },
            );
            this.invalidated.set(key, child);
            this.children.delete(key);
            this.previousChildren.delete(key);
            this.completed.delete(key);
            delete payload['reused_from_previous_batch'];
            child = null;
          }
        }
        if (!child) {
          const args = {
            task: this.task,
            stage: stage.name,
            outputs: context.outputs,
            apk_index: context.apkIndex,
          };
          const input = object(await this.execution.tool('workflow_input', this.runId, args));
          input['workflow_run'] = this.runId;
          input['workflow_key'] = key;
          if (source && stage.mode === 'device')
            input['preparation_source_run'] = store.input(source)['preparation_source_run'] ?? source;
          child = await this.execution.create(
            text(store.run(this.runId)['task_id']),
            stage.mode,
            input,
            this.runId,
          );
          this.children.set(key, child);
          if (source) store.event(child, 'run.continued_from', { run_id: source });
        }
        payload['child_run'] = child;
        store.event(this.runId, 'workflow.stage.bound', payload, { span_id: span });
        let result = store.run(child);
        recovered = result['status'] === 'succeeded';
        if (!['succeeded', 'failed', 'cancelled'].includes(text(result['status'])))
          result = await this.execution.run(child, this.sourceFile);
        this.execution.check(this.runId);
        if (result['status'] !== 'succeeded') {
          payload['reason'] =
            store.events(child, { kinds: ['run.state'], limit: 1 }).at(-1)?.payload['reason'] ??
            null;
          const reason = object(payload['reason'] ?? {});
          const code = reason['code'];
          if (result['status'] === 'blocked' && isScreenSafetyError(code))
            throw new FrameworkError(code, 'Stage is paused at its screen safety boundary');
          throw new FrameworkError(
            ErrorCode.WORKFLOW_BLOCKED,
            `Stage ${stage.name} for APK ${String(context.apkIndex)}: ${child} is ${text(result['status'])}; inspect the child and resume the workflow`,
          );
        }
      }
      payload['duration_ms'] =
        recovered && !revalidated ? null : Math.round(performance.now() - started);
      if (revalidated) payload['revalidated'] = true;
      if (recovered) payload['recovered'] = true;
      payload['status'] = 'succeeded';
      store.event(this.runId, 'workflow.stage.completed', payload, { span_id: span });
      this.completed.add(key);
      context.outputs[stage.name] = payload['selection'] ?? child;
    } catch (error) {
      const failure = frameworkError(error);
      payload['duration_ms'] = Math.round(performance.now() - started);
      payload['status'] = isScreenSafetyError(failure.code) || failure.code === ErrorCode.WORKFLOW_BLOCKED
        ? 'blocked'
        : [ErrorCode.CANCELLED, ErrorCode.PREVIOUS_PROCESS_EXITED].includes(failure.code)
          ? 'incomplete'
          : 'failed';
      payload['error'] = failure.details();
      if (child) payload['child_status'] = store.run(child)['status'];
      store.event(this.runId, 'workflow.stage.failed', payload, { span_id: span });
      throw error;
    }
  }

  async run(): Promise<void> {
    const { task, stages, directSource } = buildWorkflow(this.task);
    if (stages.some((stage) => stage.mode === 'gameplay')) {
      await this.execution.tool('workflow_credentials', this.runId, {
        profile: task.credential_profile,
      });
    }
    const context: StageContext = { outputs: {}, apkIndex: null, instanceId: null };
    const manifest = await this.execution.manifest(this.runId);
    const providers = Object.values(object(manifest['plugins'])).flatMap((plugin) =>
      strings(object(plugin)['capabilities']),
    );
    for (const stage of stages)
      for (const capability of stage.capabilities) {
        if (!providers.includes(capability))
          throw new FrameworkError(ErrorCode.MISSING_CAPABILITY, capability);
      }
    const plan = {
      stages: stages.map((stage) => stage.name),
      enable_package_factory: task.enable_package_factory ?? false,
      instances: task.instances,
      order: 'apk-list',
    };
    this.execution.store.event(this.runId, 'workflow.plan', plan);
    const device = stages.find((stage) => stage.mode === 'device');
    let instanceIds: string[] = [];
    if (device) {
      const source = directSource
        ? this.children.get(directSource) ?? this.previousChildren.get(directSource)
        : undefined;
      const preparationRuns = task.instances.map((_, index) => {
        const key = `apk:${index}:${device.name}`;
        return this.children.get(key) ?? this.previousChildren.get(key);
      });
      instanceIds = await verifyWorkflowDevices(
        this.execution, this.runId, manifest, task.instances, preparationRuns, source,
      );
    }
    let index = 0;
    const blockedApks: number[] = [];
    while (index < stages.length) {
      const stage = stages[index];
      if (!stage) throw new FrameworkError(ErrorCode.WORKFLOW_INVALID);
      if (!stage.perApk) {
        await this.step(stage, context);
        index++;
        continue;
      }
      let end = index;
      while (stages[end]?.perApk) end++;
      for (let apkIndex = 0; apkIndex < task.source_ids.length; apkIndex++) {
        const item: StageContext = {
          outputs: { ...context.outputs }, apkIndex, instanceId: instanceIds[apkIndex] ?? null,
        };
        try {
          for (const next of stages.slice(index, end)) await this.step(next, item);
        } catch (error) {
          if (!(error instanceof FrameworkError) || !isScreenSafetyError(error.code)) throw error;
          // The workflow uses a distinct instance per APK, so later APKs cannot disturb this one.
          blockedApks.push(apkIndex);
          this.execution.store.event(this.runId, 'workflow.apk.safety_blocked', {
            apk_index: apkIndex, instance_index: task.instances[apkIndex] ?? null, error: error.details(),
          });
        }
      }
      index = end;
    }
    if (blockedApks.length) {
      this.execution.store.event(this.runId, 'workflow.safety.incomplete', { apk_indices: blockedApks });
      throw new FrameworkError(ErrorCode.WORKFLOW_BLOCKED, 'One or more APKs remain paused at a safety boundary');
    }
  }
}
