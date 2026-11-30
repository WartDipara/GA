import { text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { canonical } from '../utilities/values.js';
import type { Assessment } from './agents.js';
import { Perception, type View } from './perception.js';
import { routineCursor } from './routine-cursor.js';
import { matchesConditions, processEvidence, route, RoutineExit } from './routine-guards.js';
import {
  GameplayRoute, Outcome, routineMessages, routinePolicy, type PlannedRoutine, type RoutineStep,
} from './routine-policy.js';
import { settleAction } from './settlement.js';
import type { Runtime } from './runtime.js';
import type { Facts, Observation, Pending, Progress } from './types.js';

type Cursor = NonNullable<Progress['routine_cursor']>;
type Settled = Exclude<Outcome, typeof Outcome.Unknown>;

export class RoutineExecutor {
  private readonly perception: Perception;

  constructor(private readonly runtime: Runtime) {
    this.perception = new Perception(runtime);
  }

  async execute(
    initial: Observation, steps: RoutineStep[], facts?: Facts, planned?: PlannedRoutine,
  ): Promise<View> {
    if (!steps.length || steps.length > routinePolicy.maximumSteps)
      throw new FrameworkError(ErrorCode.INVALID_CONTRACT, routineMessages.invalidSize);
    const cursor = this.cursor(planned);
    if (cursor && (cursor.blocked || cursor.next_step > steps.length))
      throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED, routineMessages.invalidCursor);

    this.runtime.begin(routinePolicy.stepName);
    try {
      let view = facts ? { observation: initial, facts } : await this.perception.settle(initial);
      for (const [index, step] of steps.entries()) {
        if (cursor && index < cursor.next_step) continue;
        const pending = await this.resolvePending(view, step, index, cursor, planned);
        view = await this.reconcile(pending, view, step, index, cursor, planned);
      }
      this.runtime.finish();
      return view;
    } catch (error) {
      this.runtime.finish(error);
      throw error;
    }
  }

  private cursor(planned?: PlannedRoutine): Cursor | null {
    if (planned) return planned.cursor;
    if (this.runtime.task['goal'] === routinePolicy.standaloneGoal) return routineCursor(this.runtime);
    return null;
  }

  private async resolvePending(
    view: View, step: RoutineStep, index: number, cursor: Cursor | null, planned?: PlannedRoutine,
  ): Promise<Pending> {
    const pending = cursor ? this.runtime.progress.data.pending : null;
    if (!pending) return this.dispatch(view, step, index, cursor, planned);

    // A resumed step observes the original action. Resolving a fresh target would risk replay.
    const sameAction = planned
      ? pending.routine_plan_event === planned.cursor.event_id
      : canonical(pending.action) === canonical(step.action);
    if (!pending.action_id || pending.routine_step !== index || !pending.routine_boot_id || !sameAction)
      throw new FrameworkError(ErrorCode.ACTION_ALREADY_DISPATCHED, routineMessages.pendingMismatch);
    return pending;
  }

  private async dispatch(
    view: View, step: RoutineStep, index: number, cursor: Cursor | null, planned?: PlannedRoutine,
  ): Promise<Pending> {
    const { runtime } = this;
    const decision = route(view, step, !planned);
    runtime.record(routinePolicy.routeEvent, decision);
    if (decision.route !== GameplayRoute.Routine)
      throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED, routineMessages.entryMismatch);
    if (planned && matchesConditions(step.after, view))
      throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED, routineMessages.exitAlreadyMatched);

    const action = planned ? planned.resolve(view, index) : step.action;
    if (!action) throw new FrameworkError(ErrorCode.INVALID_CONTRACT, routineMessages.missingAction);
    const intent = this.intent(view, index, cursor, planned);
    await runtime.perform(action, view.observation, planned?.source ?? routinePolicy.dispatchSource,
      null, null, null, intent);
    const pending = runtime.progress.data.pending;
    if (!pending?.action_id) throw new FrameworkError(ErrorCode.INVALID_STATE);
    return pending;
  }

  private intent(view: View, index: number, cursor: Cursor | null, planned?: PlannedRoutine) {
    const intent: Partial<Pending> = {};
    if (cursor) {
      intent.routine_step = index;
      intent.routine_boot_id = view.observation.runtime.boot_id;
    }
    if (planned) {
      const process = processEvidence(view);
      if (!process) throw new FrameworkError(ErrorCode.STALE_OBSERVATION);
      intent.test_objective = planned.objective;
      intent.routine_process = process;
      intent.routine_plan_event = planned.cursor.event_id;
    }
    return intent;
  }

  private async reconcile(
    pending: Pending, view: View, step: RoutineStep, index: number,
    cursor: Cursor | null, planned?: PlannedRoutine,
  ): Promise<View> {
    const target = planned ? text(this.runtime.task['target']) : null;
    const exit = new RoutineExit(step, pending, view, target);
    const after = await this.perception.settle(view.observation, planned ? (sample) => exit.matches(sample) : undefined);
    const status = exit.assess(after);
    if (status === Outcome.Unknown) {
      this.runtime.record(routinePolicy.unknownEvent, {
        action_id: pending.action_id, source: routinePolicy.dispatchSource,
        observation_id: after.observation.observation_id, plan_event: planned?.cursor.event_id ?? null,
      });
      throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED, routineMessages.unresolved);
    }
    this.commit(pending, after, status, index, cursor, planned);
    if (status === Outcome.Deviated)
      throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED, routineMessages.exitDeviated);
    return after;
  }

  private commit(
    pending: Pending, after: View, status: Settled, index: number,
    cursor: Cursor | null, planned?: PlannedRoutine,
  ): void {
    const assessment: Assessment = {
      status,
      reason: status === Outcome.Verified ? routineMessages.exitMatched : routineMessages.exitDeviated,
      evidence_refs: [after.observation.observation_id], missing_evidence: [],
    };
    const checkpoint = cursor || status === Outcome.Verified
      ? () => this.advance(after, status, index, cursor, planned) : undefined;
    settleAction(this.runtime, pending, after.observation, assessment, routinePolicy.evidenceSource, checkpoint);
  }

  private advance(
    after: View, status: Settled, index: number,
    cursor: Cursor | null, planned?: PlannedRoutine,
  ): void {
    if (!cursor) return;
    cursor.blocked = status === Outcome.Deviated;
    if (cursor.blocked) return;
    cursor.next_step = index + 1;
    if (planned) {
      planned.cursor.after = {
        run_id: this.runtime.runId, observation_id: after.observation.observation_id,
      };
    }
  }
}
