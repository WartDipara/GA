import { existsSync, mkdirSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { join } from 'node:path';
import { decode, object, text, type ContractMap } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { ActionLedger } from './action-ledger.js';
import { ArtifactCatalog } from './artifact-catalog.js';
import { ArtifactFailures } from './artifact-failures.js';
import { ActionRepository } from './action-repository.js';
import { ExplorationRepository } from './exploration-repository.js';
import { Database } from './database.js';
import { DeviceReservations } from './device-reservations.js';
import { EventRepository, type EventQuery } from './event-repository.js';
import { RunState } from './run-state.js';
import { RunStatus } from './ledger-states.js';
import { TraceWriter, type TraceIds } from './trace-writer.js';
import { TaskRepository } from './task-repository.js';
import { WorkflowRepository } from './workflow-repository.js';
import { insertionOrder } from './sqlite-expressions.js';
import {
  eventUsage,
  explorationRecords,
  gameplayProgress,
  runInputs,
  runs,
  sessions,
  taskAliases,
  tasks,
} from './tables.js';
import { elementVerification } from '../exploration/verification.js';
import { atomicJson, within } from '../utilities/files.js';
import { canonical, integer, optionalText, parsed, strings, uid, type Fields } from '../utilities/values.js';
import { redact } from '../utilities/redaction.js';

export type { TraceIds } from './trace-writer.js';

type StorageMethod = ContractMap['kernel-command']['method'];
export type Event = ContractMap['trace'] & { seq: number };
function subject(task: Fields): string {
  if (task['kind'] === 'apk_batch' || task['kind'] === 'apk_workflow')
    return `${strings(task['source_ids']).length}-apks`;
  if (task['kind'] === 'document')
    return text(task['filename'])
      .replace(/^.*[\\/]/, '')
      .replace(/\.[^.]*$/, '');
  return typeof task['target'] === 'string' ? task['target'] : 'task';
}

export class Store {
  private readonly artifacts = new ArtifactCatalog(this);
  readonly artifactFailures = new ArtifactFailures(this);
  private readonly trace: TraceWriter;
  private readonly ledger: ActionLedger;
  private readonly runState: RunState;
  private readonly deviceReservations: DeviceReservations;

  get reservations(): Omit<DeviceReservations, 'reserve' | 'release'> {
    return this.deviceReservations;
  }

  private readonly databaseOwner: Database;
  private readonly actionRepository: ActionRepository;
  private readonly eventRepository: EventRepository;
  readonly exploration: ExplorationRepository;
  readonly workflows: WorkflowRepository;
  private readonly taskRecords: TaskRepository;

  private get orm() {
    return this.databaseOwner.orm;
  }

  get database(): Omit<Database, 'orm'> {
    return this.databaseOwner;
  }

  get actionRecords(): Omit<ActionRepository, 'insert' | 'update'> {
    return this.actionRepository;
  }

  get eventRecords(): Omit<EventRepository, 'append'> {
    return this.eventRepository;
  }
  constructor(readonly root: string) {
    this.databaseOwner = new Database(join(root, 'var'));
    this.deviceReservations = new DeviceReservations(this, this.orm);
    this.actionRepository = new ActionRepository(this.orm);
    this.eventRepository = new EventRepository(this.orm);
    this.trace = new TraceWriter(this, this.databaseOwner, this.eventRepository);
    this.ledger = new ActionLedger(this, this.actionRepository);
    this.runState = new RunState(this, this.orm);
    this.exploration = new ExplorationRepository(this.orm);
    this.workflows = new WorkflowRepository(this.orm);
    this.taskRecords = new TaskRepository(this.orm);
  }

  segmentSpan(runId: string): string | null {
    return this.trace.segmentSpan(runId);
  }

  beginSegment(runId: string): void {
    this.trace.beginSegment(runId);
  }

  finishSegment(runId: string): void {
    this.trace.finishSegment(runId);
  }

  artifact(runId: string, reference: string, value: unknown): string {
    return this.trace.artifact(runId, reference, value);
  }

  health(runId: string, force = false): void {
    this.trace.health(runId, force);
  }

  event(runId: string, kind: string, payload: Fields, ids: TraceIds = {}): Fields {
    return this.trace.event(runId, kind, payload, ids);
  }

  eventBatch(runId: string, value: unknown, ids: TraceIds): void {
    this.trace.eventBatch(runId, value, ids);
  }

  latestAction(runId: string): Fields | null {
    return this.ledger.latestAction(runId);
  }

  deviceAction(runId: string, actionId: string): Fields | null {
    return this.ledger.deviceAction(runId, actionId);
  }

  run(runId: string): Fields {
    return this.runState.get(runId);
  }

  input(runId: string): Fields {
    const row = this.orm
      .select({ spec: runInputs.spec })
      .from(runInputs)
      .where(eq(runInputs.run_id, runId))
      .get();
    if (!row) throw new FrameworkError(ErrorCode.NOT_FOUND, 'Execution input not found');
    return parsed(row['spec']);
  }

  events(runId: string, query: EventQuery = {}): Event[] {
    this.run(runId);
    const records = this.eventRecords.range(runId, query).map((row) => {
      const event = { ...decode('trace', parsed(row.data)), seq: row.seq };
      return event;
    });
    return records;
  }

  taskRuns(taskId: string): Fields[] {
    return this.orm
      .select()
      .from(runs)
      .where(eq(runs.task_id, taskId))
      .orderBy(insertionOrder(runs))
      .all();
  }

  watermark(runId: string): number {
    return this.eventRecords.watermark(runId);
  }

  eventBytes(runId: string): number {
    const row = this.orm
      .select({ size: eventUsage.size_bytes })
      .from(eventUsage)
      .where(eq(eventUsage.run_id, runId))
      .get();
    return row?.size ?? 0;
  }

  session(runId: string, role: string): string | null {
    const row = this.orm
      .select({ thread: sessions.thread_id })
      .from(sessions)
      .where(and(eq(sessions.run_id, runId), eq(sessions.role, role)))
      .get();
    return row?.thread ?? null;
  }

  progress(key: string): Fields | null {
    const row = this.orm
      .select()
      .from(gameplayProgress)
      .where(eq(gameplayProgress.workspace_key, key))
      .get();
    if (!row) return null;
    const progress = { run_id: row.run_id, data: parsed(row.data) };
    return progress;
  }

  private commitExploration(runId: string, params: Fields, ids: TraceIds): void {
    const key = text(params['workspace_key']);
    const taskId = text(this.run(runId)['task_id']);
    if (!key.startsWith(`${taskId}:`)) throw new FrameworkError(ErrorCode.INVALID_PATH);
    const values = params['records'];
    if (!Array.isArray(values)) throw new FrameworkError(ErrorCode.INVALID_CONTRACT);
    for (const value of values) {
      const record = decode('exploration-record', value);
      if (
        record.kind === 'element' &&
        (record.status === 'verified' || record.data.ever_verified)
      ) {
        const verification = elementVerification(this, key, record);
        if (verification.status !== 'verified')
          throw new FrameworkError(
            ErrorCode.INVALID_STATE,
            `Exploration verification rejected: ${verification.reason}`,
          );
        record.data.verification = verification.proof;
      }
      if (record.kind === 'edge' && record.status === 'verified') {
        const element = this.exploration.get(key, 'element', record.data.element_id);
        const verification =
          element
            ? elementVerification(this, key, element, record.data.action_id)
            : null;
        if (
          verification?.status !== 'verified' ||
          verification.proof.after_observation_id !== record.data.observation_id
        )
          throw new FrameworkError(ErrorCode.INVALID_STATE, 'Exploration edge proof is incomplete');
      }
      const row = {
        workspace_key: key,
        kind: record.kind,
        id: record.id,
        task_id: taskId,
        run_id: runId,
        data: JSON.stringify(record),
      };
      this.orm
        .insert(explorationRecords)
        .values(row)
        .onConflictDoUpdate({
          target: [
            explorationRecords.workspace_key,
            explorationRecords.kind,
            explorationRecords.id,
          ],
          set: { run_id: row.run_id, data: row.data },
        })
        .run();
      this.event(
        runId,
        `exploration.${record.kind}.updated`,
        {
          workspace_key: key,
          record,
        },
        ids,
      );
    }
  }

  taskSupplements(taskId: string): Fields[] {
    return this.eventRecords.taskEvents(taskId, 'task.supplement').map((row) => parsed(row.data));
  }

  runDirectory(runId: string): string {
    const taskDirectory = within(
      join(this.root, 'var'),
      `tasks/${text(this.run(runId)['task_id'])}`,
    );
    mkdirSync(taskDirectory, { recursive: true });
    const current = within(taskDirectory, `executions/${runId}`);
    const legacy = within(join(this.root, 'var'), `runs/${runId}`);
    if (existsSync(current) && existsSync(legacy))
      throw new FrameworkError(ErrorCode.WORKSPACE_CONFLICT);
    return existsSync(legacy) ? legacy : current;
  }

  checkCleanup(): void {
    if (existsSync(join(this.root, 'var/cleanup/pending.json')))
      throw new FrameworkError(ErrorCode.CLEANUP_PENDING);
  }

  private canonicalTask(taskId: string): string {
    const alias = this.orm
      .select({ owner: taskAliases.task_id })
      .from(taskAliases)
      .where(eq(taskAliases.alias_id, taskId))
      .get();
    return alias?.owner ?? taskId;
  }

  private task(taskId: string): Fields {
    const row = this.orm.select({ spec: tasks.spec }).from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) throw new FrameworkError(ErrorCode.NOT_FOUND, 'Task not found');
    return parsed(row.spec);
  }

  private writeTask(taskId: string): void {
    const directory = within(join(this.root, 'var'), `tasks/${taskId}`);
    atomicJson(join(directory, 'task.json'), { task_id: taskId, submission: this.task(taskId) });
  }

  private submit(params: Fields): string {
    this.checkCleanup();
    const spec = object(redact(params['spec']));
    const key = optionalText(params['key']);
    if (key) {
      const previous = this.orm
        .select({ id: tasks.id, spec: tasks.spec })
        .from(tasks)
        .where(eq(tasks.submission_key, key))
        .get();
      if (previous) {
        const prior = object(parsed(previous['spec']));
        // Before package routing, all workflows implicitly selected the downloaded APK.
        if (prior['kind'] === 'apk_workflow' && spec['kind'] === 'apk_workflow') {
          prior['enable_package_factory'] ??= false;
          spec['enable_package_factory'] ??= false;
        }
        if (canonical(prior) !== canonical(spec))
          throw new FrameworkError(ErrorCode.IDEMPOTENCY_CONFLICT);
        const taskId = this.canonicalTask(text(previous['id']));
        this.writeTask(taskId);
        return taskId;
      }
    }
    const label =
      subject(spec)
        .toLowerCase()
        .replaceAll(/[^a-z0-9._-]+/g, '-')
        .slice(0, 40)
        .replace(/^[._-]+|[._-]+$/g, '') || 'task';
    for (let attempt = 0; attempt < 10; attempt++) {
      const taskId = uid(`task_${label}`);
      const directory = within(join(this.root, 'var'), `tasks/${taskId}`);
      mkdirSync(join(this.root, 'var/tasks'), { recursive: true });
      if (
        this.orm.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).get() ||
        existsSync(directory)
      )
        continue;
      mkdirSync(directory);
      const row = {
        id: taskId,
        submission_key: key,
        spec: JSON.stringify(spec),
        created_at: new Date().toISOString(),
      };
      this.orm.insert(tasks).values(row).run();
      this.writeTask(taskId);
      return taskId;
    }
    throw new FrameworkError(ErrorCode.TASK_ID_COLLISION);
  }

  private createRun(params: Fields): string {
    this.checkCleanup();
    const taskId = this.canonicalTask(text(params['task_id']));
    const spec = params['spec'] == null ? this.task(taskId) : object(redact(params['spec']));
    this.task(taskId);
    const source = spec['prepared_run'] ?? spec['source_run'];
    this.artifacts.bind(spec);
    if (source && this.run(text(source))['task_id'] !== taskId)
      throw new FrameworkError(ErrorCode.INVALID_STATE, 'Execution source belongs to another task');
    const runId = this.runState.create(taskId, spec, params['mode'], subject(spec));
    if (typeof spec['artifact_id'] === 'string') {
      const artifact = this.artifacts.available(spec['artifact_id']);
      const binding = {
        artifact_id: artifact.artifact_id,
        revision: artifact.revision,
        sha256: artifact.sha256,
        original: artifact.original ?? null,
        accepted_scenario: artifact.scenario,
        rework_issue: artifact.rework_issue ?? null,
      };
      this.event(runId, 'artifact.bound', binding);
    }
    this.writeTask(taskId);
    return runId;
  }

  command(method: StorageMethod, params: Fields): unknown {
    const request = { method, input: params };
    return this.accept(request);
  }

  /** Validate a command and keep all its writes on the same connection and transaction. */
  accept(value: unknown): unknown {
    const command = decode('kernel-command', value);
    const method = command.method;
    const params = object(command.input);
    if (!['delete_tasks', 'compact'].includes(method)) this.checkCleanup();
    if (method === 'compact') {
      this.database.compact();
      return null;
    }
    if (method === 'artifact_list') return this.artifacts.list(params);
    if (method === 'artifact_lookup') return this.artifacts.available(text(params['artifact_id']));
    if (method === 'artifact_issues')
      return this.artifacts.issues(params['before'] === undefined ? null : integer(params['before']));
    return this.database.transaction(() => {
      if (method === 'artifact_publish')
        return this.artifacts.publish(
          text(params['run_id']), optionalText(params['issue_id']), params['original'],
        );
      if (method === 'artifact_isolate') {
        this.artifacts.isolate(text(params['artifact_id']), text(params['reason']));
        return null;
      }
      if (method === 'submit') return this.submit(params);
      if (method === 'create_run') return this.createRun(params);
      if (method === 'delete_tasks') {
        this.taskRecords.deleteOwned(strings(params['task_ids']));
        return null;
      }
      const runId = text(params['run_id']);
      const ids: TraceIds = {
        span_id: optionalText(params['span_id']),
        parent_span_id: optionalText(params['parent_span_id']),
        request_id: optionalText(params['request_id']),
        event_id: optionalText(params['event_id']),
      };
      switch (method) {
        case 'event':
          return this.event(runId, text(params['kind']), object(params['payload']), ids);
        case 'event_batch':
          this.eventBatch(runId, params['entries'], ids);
          break;
        case 'transition':
          this.runState.transition(runId, params);
          if (params['status'] === RunStatus.Failed || params['status'] === RunStatus.Blocked)
            this.artifactFailures.capture(runId);
          break;
        case 'save_session': {
          const role = text(params['role']);
          const threadId = text(params['thread_id']);
          const session = { run_id: runId, role, thread_id: threadId };
          this.orm
            .insert(sessions)
            .values(session)
            .onConflictDoUpdate({
              target: [sessions.run_id, sessions.role],
              set: { thread_id: threadId },
            })
            .run();
          this.event(runId, 'ai.session', { role, thread_id: threadId });
          break;
        }
        case 'cancel':
          this.runState.cancel(runId);
          break;
        case 'supplement': {
          const value = text(params['text']);
          if (!value.trim() || value.includes('\0') || Buffer.byteLength(value) > 200_000)
            throw new FrameworkError(ErrorCode.INVALID_DOCUMENT);
          const run = this.run(runId);
          if (run['mode'] === 'preprocessing')
            throw new FrameworkError(ErrorCode.APK_INPUT_REQUIRED);
          if (run['status'] !== RunStatus.Blocked) throw new FrameworkError(ErrorCode.INVALID_STATE);
          if (
            run['mode'] === 'intake' &&
            this.eventRecords.hasKind(runId, 'intake.accepted')
          )
            throw new FrameworkError(ErrorCode.INTAKE_NEW_RUN_REQUIRED);
          return this.event(runId, 'task.supplement', { text: value });
        }
        case 'reserve_device':
          this.artifacts.checkInstance(this.input(runId), text(params['instance_id']));
          this.deviceReservations.reserve(runId, params);
          break;
        case 'release_device':
          return this.deviceReservations.release(runId, params['apply'] === true);
        case 'begin_device_action':
          return this.ledger.begin(runId, params);
        case 'dispatch_device_action':
          this.ledger.dispatch(runId, params);
          break;
        case 'finish_device_action':
          this.ledger.finish(runId, params);
          break;
        case 'checkpoint': {
          const key = text(params['workspace_key']);
          const data = redact(params['data']);
          const checkpoint = { workspace_key: key, run_id: runId, data: JSON.stringify(data) };
          this.orm
            .insert(gameplayProgress)
            .values(checkpoint)
            .onConflictDoUpdate({
              target: gameplayProgress.workspace_key,
              set: { run_id: checkpoint.run_id, data: checkpoint.data },
            })
            .run();
          this.event(runId, 'gameplay.checkpoint', { workspace_key: key, progress: data });
          break;
        }
        case 'exploration_commit':
          this.commitExploration(runId, params, ids);
          break;
        default: {
          const unsupported: never = method;
          throw new FrameworkError(ErrorCode.METHOD_NOT_FOUND, unsupported);
        }
      }
      return null;
    });
  }
}
