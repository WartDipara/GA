import { statSync, existsSync } from 'node:fs';
import { decode, object, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { atomicText, within } from '../utilities/files.js';
import { canonical, integer, type Fields } from '../utilities/values.js';
import { ArtifactEvent } from './event-repository.js';
import type { Store } from './store.js';

/** Publish only the startup scope proven by an existing device execution. */
export class ArtifactCatalog {
  constructor(private readonly store: Store) {}

  /** A later attempt supersedes earlier success, even when the retry has not finished. */
  private readyItem(source: string, index: number) {
    const latest = this.store.events(source, {
      kinds: [
        'preprocessing.apk.queued', 'preprocessing.apk.started',
        'preprocessing.apk.ready', 'preprocessing.apk.blocked',
      ],
      reference: { field: 'apkIndex', value: index },
      limit: 1,
    }).at(-1);
    if (latest?.kind !== 'preprocessing.apk.ready' || latest.payload['status'] !== 'ready')
      throw new FrameworkError(ErrorCode.DEVICE_APK_REQUIRED);
    return latest.payload;
  }

  /** A replacement must own separate installable bytes within the same business task. */
  private original(runId: string, value: unknown, target: string, digest: string) {
    if (value === undefined) return undefined;
    const input = object(value);
    const source = text(input['run_id']);
    const index = integer(input['index']);
    const execution = this.store.run(source);
    if (execution['mode'] !== 'preprocessing' ||
        execution['task_id'] !== this.store.run(runId)['task_id'])
      throw new FrameworkError(ErrorCode.INVALID_STATE, 'Original APK belongs to another workspace');
    const item = this.readyItem(source, index);
    const metadata = decode('apk-metadata', item['metadata']);
    if (metadata.packageName !== target || metadata.sha256 === digest)
      throw new FrameworkError(ErrorCode.INVALID_CONTRACT,
        'A replacement requires distinct bytes for the same package');
    const original = { run_id: source, index, sha256: metadata.sha256 };
    return original;
  }

  publish(runId: string, issueId: string | null, origin: unknown) {
    const store = this.store;
    const task = store.input(runId);
    if (store.run(runId)['status'] !== 'succeeded' || task['kind'] !== 'gameplay' ||
        task['goal'] !== 'activate-game')
      throw new FrameworkError(ErrorCode.DEVICE_APK_REQUIRED, 'A successful activation is required');
    const sourceRun = text(task['source_run']);
    const apkIndex = integer(task['apk_index']);
    const metadata = decode('apk-metadata', task['metadata']);
    const source = this.readyItem(sourceRun, apkIndex);
    const installed = store.events(runId, { kinds: ['device.package.observed'], limit: 1 }).at(-1);
    const acceptance = store.events(runId, {
      kinds: ['gameplay.foreground.already_satisfied', 'gameplay.outcome'],
    }).findLast((event) => event.kind === 'gameplay.foreground.already_satisfied' ||
      (event.payload['source'] === 'device-runtime' && event.payload['status'] === 'verified'));
    if (!acceptance || installed?.payload['sha256'] !== metadata.sha256 ||
        object(source['metadata'])['sha256'] !== metadata.sha256)
      throw new FrameworkError(ErrorCode.DEVICE_APK_REQUIRED, 'Matching APK acceptance evidence is missing');
    const apkRef = text(source['apk_ref']);
    const apk = within(store.runDirectory(sourceRun), apkRef);
    if (!existsSync(apk) || statSync(apk).size !== metadata.sizeBytes)
      throw new FrameworkError(ErrorCode.LOCAL_APK_CHANGED);
    const original = this.original(runId, origin, metadata.packageName, metadata.sha256);
    const artifactId = `artifact_${runId}`;
    const previous = store.eventRecords.artifact(artifactId);
    if (previous) {
      const artifact = decode('published-artifact', previous);
      if ((artifact.rework_issue ?? null) !== issueId ||
          canonical(artifact.original ?? null) !== canonical(original ?? null))
        throw new FrameworkError(ErrorCode.INVALID_STATE, 'Publication provenance is immutable');
      return artifact;
    }
    if (issueId) {
      const issue = store.eventRecords.byId(issueId);
      const raw: unknown = issue ? JSON.parse(issue.data) : null;
      const returned = decode('trace', raw);
      if (returned.kind !== 'artifact.issue.returned' ||
          returned.task_id !== store.run(runId)['task_id'])
        throw new FrameworkError(ErrorCode.INVALID_STATE, 'Reference is not a returned issue');
      const replaced = decode('published-artifact',
        store.eventRecords.artifact(text(returned.payload['artifact_id'])));
      if (replaced.package_name !== metadata.packageName || replaced.sha256 === metadata.sha256 ||
          (replaced.original && canonical(replaced.original) !== canonical(original ?? null)))
        throw new FrameworkError(ErrorCode.INVALID_CONTRACT, 'Rework requires a new build of the affected package');
    }
    const directory = `artifacts/catalog/${artifactId}`;
    const manifestRef = `${directory}/manifest.json`;
    const manifest = decode('published-artifact', {
      artifact_id: artifactId, revision: runId, source_run: sourceRun,
      acceptance_run: runId, acceptance_event: acceptance.event_id,
      apk_index: apkIndex, apk_ref: apkRef, manifest_ref: manifestRef, package_name: metadata.packageName,
      sha256: metadata.sha256, instance_index: task['instance_index'],
      instance_id: task['instance_id'], scenario: 'activate-game',
      ...(original ? { original } : {}),
      ...(issueId ? { rework_issue: issueId } : {}),
    });
    atomicText(within(store.runDirectory(runId), `${directory}/.version`), `${manifest.revision}\n`);
    store.artifact(runId, manifestRef, manifest);
    store.event(runId, ArtifactEvent.Published, { ...manifest }, { event_id: artifactId });
    if (issueId)
      store.event(runId, 'artifact.issue.reworked', { issue_id: issueId, artifact_id: artifactId });
    return manifest;
  }

  isolate(id: string, reason: string): void {
    const artifact = this.available(id);
    this.store.event(artifact.acceptance_run, ArtifactEvent.Isolated, { artifact_id: id, reason });
  }

  list(params: Fields) {
    const target = params['target'] === undefined ? null : text(params['target']);
    const before = params['before'] === undefined ? null : integer(params['before']);
    const { rows, revision } = this.store.eventRecords.catalog(target, before, 51);
    const page = rows.slice(0, 50);
    const artifacts = page.map((row) => {
      const value: unknown = JSON.parse(row.data);
      return decode('published-artifact', object(value)['payload']);
    });
    const result = { artifacts, revision, next_before: rows.length > 50 ? page.at(-1)?.seq : null };
    return result;
  }

  issues(before: number | null) {
    const rows = this.store.eventRecords.factoryIssues(before, 51);
    const page = rows.slice(0, 50);
    const issues = page.map((row) => {
      const raw: unknown = JSON.parse(row.data);
      return decode('trace', raw);
    });
    const result = { issues, next_before: rows.length > 50 ? page.at(-1)?.seq : null };
    return result;
  }

  available(id: string) {
    const row = this.store.eventRecords.artifact(id);
    if (!row || this.store.eventRecords.artifactIsolated(id))
      throw new FrameworkError(ErrorCode.NOT_FOUND, 'Artifact is unavailable');
    return decode('published-artifact', row);
  }

  binding(spec: Fields) {
    const artifact = this.available(text(spec['artifact_id']));
    if (spec['source_run'] !== artifact.source_run || spec['apk_index'] !== artifact.apk_index ||
        spec['instance_index'] !== artifact.instance_index ||
        spec['target'] !== artifact.package_name || object(spec['metadata'])['sha256'] !== artifact.sha256 ||
        (spec['kind'] !== 'device_preparation' && spec['kind'] !== 'gameplay'))
      throw new FrameworkError(ErrorCode.INVALID_CONTRACT, 'Artifact scope does not match the run');
    const binding = {
      artifact_id: artifact.artifact_id,
      revision: artifact.revision,
      sha256: artifact.sha256,
      original: artifact.original ?? null,
      accepted_scenario: artifact.scenario,
      rework_issue: artifact.rework_issue ?? null,
    };
    return binding;
  }

  checkInstance(artifactId: string, instance: string): void {
    const row = this.store.eventRecords.artifact(artifactId);
    const artifact = decode('published-artifact', row);
    if (artifact.instance_id !== instance)
      throw new FrameworkError(ErrorCode.DEVICE_IDENTITY_CHANGED);
  }
}
