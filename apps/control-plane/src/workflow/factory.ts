import { decode, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { integer } from '../utilities/values.js';
import type { StageContext } from './assembly.js';
import type { Execution } from './execution.js';

/** Resolve an accepted replacement without letting a missing producer fall back to raw bytes. */
export async function selectFactoryOutput(
  execution: Execution, runId: string, context: StageContext, pinned: string | undefined,
): Promise<string> {
  const { store } = execution;
  const task = decode('workflow', store.input(runId));
  const source = text(context.outputs['preprocess']);
  const index = integer(context.apkIndex);
  const instance = integer(task.instances[index]);
  const instanceId = text(context.instanceId);
  const request = { task, stage: 'factory', outputs: context.outputs, apk_index: index };
  const metadata = decode('apk-metadata', await execution.tool('workflow_input', runId, request));
  execution.check(runId);
  const evidence = {
    source_run: source, apk_index: index, sha256: metadata.sha256,
    engine_profile: metadata.engine_profile, instance_index: instance, instance_id: instanceId,
  };
  store.event(runId, 'factory.input.inspected', evidence);
  const id = pinned ?? store.eventRecords.replacement(source, index, instance, instanceId);
  if (!id || (pinned && store.eventRecords.artifactIsolated(pinned)))
    throw new FrameworkError(ErrorCode.WORKFLOW_BLOCKED, pinned
      ? 'The selected factory revision is isolated'
      : `No accepted replacement for ${source} APK ${index} on instance ${instance}. Publish one and resume.`);
  const artifact = decode('published-artifact', store.command('artifact_lookup', { artifact_id: id }));
  if (artifact.instance_id !== instanceId || artifact.instance_index !== instance)
    throw new FrameworkError(ErrorCode.DEVICE_IDENTITY_CHANGED);
  const original = artifact.original;
  if (!original || original.run_id !== source || original.index !== index ||
      original.sha256 !== metadata.sha256 || artifact.package_name !== metadata.packageName ||
      artifact.sha256 === metadata.sha256 ||
      store.run(artifact.source_run)['task_id'] !== store.run(runId)['task_id'])
    throw new FrameworkError(ErrorCode.INVALID_CONTRACT, 'Factory output differs from its source');
  return artifact.artifact_id;
}
