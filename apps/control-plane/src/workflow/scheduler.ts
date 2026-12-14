import { performance } from 'node:perf_hooks';
import { object, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError, frameworkError } from '@game-automation/contracts/errors';
import { canonical, strings, uid, type Fields } from '../utilities/values.js';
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
  private readonly invalidated: Set<string>;

  constructor(
    private readonly execution: Execution,
    readonly runId: string,
    private readonly task: Fields,
    private readonly sourceFile: string | null,
  ) {
    const store = execution.store;
    this.invalidated = this.invalidatedChildren(runId);
    this.children = this.stageChildren(runId);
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
      this.restoreSelections(previous);
      this.previousChildren = this.stageChildren(previous);
      for (const [key, child] of this.previousChildren)
        if (this.invalidated.has(child)) this.previousChildren.delete(key);
    }
    for (const event of this.restoreSelections(runId)) {
      if (!this.invalidated.has(String(event.payload['child_run'])))
        this.completed.add(text(event.payload['key']));
    }
    for (const event of store.events(runId, { kinds: ['workflow.stage.started'] })) {
      const span = event.span_id;
      if (!span) continue;
      const closed = store.events(runId, {
        span,
        kinds: ['workflow.stage.completed', 'workflow.stage.failed', 'workflow.stage.incomplete'],
      });
      if (!closed.length)
        store.event(
          runId,
          'workflow.stage.incomplete',
          { ...event.payload, status: 'unknown', duration_ms: null },
          { span_id: span, parent_span_id: event.parent_span_id, request_id: event.request_id },
        );
    }
  }

  /** A resumed stage must keep its selected revision even if the catalog has advanced. */
  private restoreSelections(runId: string) {
    const events = this.execution.store.events(runId, { kinds: ['workflow.stage.completed'] });
    for (const { payload } of events) {
      if (typeof payload['selection'] === 'string')
        this.selections.set(text(payload['key']), payload['selection']);
    }
    return events;
  }

  private invalidatedChildren(runId: string): Set<string> {
    const children = new Set(
      this.execution.store
        .events(runId, { kinds: ['workflow.stage.invalidated'] })
        .map((event) => text(event.payload['child_run'])),
    );
    return children;
  }

  private stageChildren(runId: string): Map<string, string> {
    const store = this.execution.store;
    const children = new Map<string, string>();
    const taskId = text(store.run(runId)['task_id']);
    const invalidated = this.invalidatedChildren(runId);
    const bind = (key: string, id: string): void => {
      if (invalidated.has(id)) return;
      const run = store.run(id);
      const input = store.input(id);
      if (run['task_id'] !== taskId || input['workflow_key'] !== key)
        throw new FrameworkError(
          ErrorCode.WORKFLOW_INVALID,
          'Stage binding differs from its input',
        );
      const existing = children.get(key);
      if (existing && existing !== id)
        throw new FrameworkError(ErrorCode.WORKFLOW_INVALID, 'Duplicate stage execution');
      children.set(key, id);
    };
    for (const run of store.taskRuns(taskId)) {
      const id = text(run['id']);
      const input = store.input(id);
      if (input['workflow_run'] !== runId) continue;
      bind(text(input['workflow_key']), id);
    }
    // Reused children retain their original ownership; durable bindings connect later batches.
    for (const event of store.events(runId, {
      kinds: ['workflow.stage.bound', 'workflow.stage.completed'],
    })) {
      const child = event.payload['child_run'];
      if (child != null) bind(text(event.payload['key']), text(child));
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
        const invalidation = store
          .events(this.runId, { kinds: ['workflow.stage.invalidated'] })
          .findLast((event) => event.payload['key'] === key);
        const previous =
          this.previousChildren.get(key) ??
          (invalidation ? text(invalidation.payload['child_run']) : undefined);
        if (!child && previous && !this.invalidated.has(previous)) {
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
            this.invalidated.add(child);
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
    const { task, stages } = buildWorkflow(this.task);
    if (stages.some((stage) => stage.mode === 'gameplay')) {
      await this.execution.tool('workflow_credentials', this.runId, {
        profile: task.credential_profile,
      });
    }
    const context: StageContext = { outputs: {}, apkIndex: null };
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
    if (device) {
      const preparationRuns = task.instances.map((_, index) => {
        const key = `apk:${index}:${device.name}`;
        return this.children.get(key) ?? this.previousChildren.get(key);
      });
      await verifyWorkflowDevices(
        this.execution, this.runId, manifest, task.instances, preparationRuns,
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
        const item: StageContext = { outputs: { ...context.outputs }, apkIndex };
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
