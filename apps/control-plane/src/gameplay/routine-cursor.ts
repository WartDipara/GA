import { text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { canonical } from '../utilities/values.js';
import type { Runtime } from './runtime.js';
import type { Progress } from './types.js';

export function routineCursor(runtime: Runtime): NonNullable<Progress['routine_cursor']> {
  const { store, runId } = runtime;
  const progress = runtime.progress.data;
  const saved = progress.routine_cursor;
  const taskId = store.run(runId)['task_id'];
  const runs = new Set<string>();
  let owner = runId;
  for (;;) {
    if (runs.has(owner) || store.run(owner)['task_id'] !== taskId ||
        canonical(store.input(owner)) !== canonical(runtime.task))
      throw new FrameworkError(ErrorCode.INVALID_STATE, 'Invalid routine continuation');
    runs.add(owner);
    if (saved?.run_id === owner) return saved;
    const link = store.events(owner, { kinds: ['run.continued_from'], limit: 1 }).at(-1);
    if (!link) break;
    owner = text(link.payload['run_id']);
  }
  if ([...runs].some((id) => store.actionRecords.total(id) > 0))
    throw new FrameworkError(ErrorCode.ACTION_ALREADY_DISPATCHED, 'Routine has an action history without a durable step index');
  const cursor = { run_id: runId, next_step: 0, blocked: false };
  progress.routine_cursor = cursor;
  runtime.progress.save();
  return cursor;
}
