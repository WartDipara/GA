import { decode, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import type { TestAgents } from './agents.js';
import type { Battle } from './battle.js';
import {
  BattlePhase, BattlePlanEvent, BattleResult, battleMessages, battlePolicy, resolveBattleTap,
  validateBattleSteps,
} from './battle-policy.js';
import type { View } from './perception.js';
import { modelDelta, type ModelMetrics } from './model-requests.js';
import { RoutineExecutor } from './routine.js';
import { processEvidence } from './routine-guards.js';
import type { Runtime } from './runtime.js';
import { Outcome } from './routine-policy.js';
import type { Decision, Progress } from './types.js';

type Cursor = NonNullable<Progress['battle_plan']>;

export class BattlePlans {
  constructor(
    private readonly runtime: Runtime,
    private readonly battle: Battle,
    private readonly agents: TestAgents,
  ) {}

  restore(): Cursor | null {
    const { runtime } = this;
    const cursor = runtime.progress.data.battle_plan;
    if (!cursor) return null;
    const taskId = runtime.store.run(runtime.runId)['task_id'];
    const seen = new Set<string>();
    let runId = runtime.runId;
    for (;;) {
      if (seen.has(runId) || runtime.store.run(runId)['task_id'] !== taskId)
        throw new FrameworkError(ErrorCode.INVALID_STATE, battleMessages.invalidContinuation);
      if (runId === cursor.run_id) return cursor;
      seen.add(runId);
      const link = runtime.store.events(runId, { kinds: ['run.continued_from'], limit: 1 }).at(-1);
      if (!link) break;
      runId = text(link.payload['run_id']);
    }
    if (!cursor.accepted)
      throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED, `Resume battle plan execution ${cursor.run_id}`);
    return null;
  }

  save(decision: Decision, view: View, metrics: ModelMetrics): Cursor {
    const { runtime, battle } = this;
    const plan = decision.battle_plan;
    const from = battle.data.stage;
    const observation = view.observation;
    const progress = runtime.progress.data;
    const process = processEvidence(view);
    if (!plan || !from || !process || !this.hasLiveContext(view) ||
        !this.claimsVictory(decision, from, observation.observation_id) ||
        (plan.next_stage !== null && (!plan.next_stage.trim() || plan.next_stage.trim() === from)))
      throw new FrameworkError(ErrorCode.AI_OUTPUT_INVALID, battleMessages.admission);

    validateBattleSteps(plan, view.facts.screen_key);

    return runtime.store.database.transaction(() => {
      const eventId = runtime.record(BattlePlanEvent.Proposed, {
        decision, from_stage: from, model_calls: metrics.calls, model_duration_ms: metrics.duration_ms,
      });
      const cursor: Cursor = {
        run_id: runtime.runId, event_id: eventId, next_step: 0, blocked: false, accepted: false, after: null,
        process,
      };
      progress.battle_plan = cursor;
      runtime.checkpoint(observation);
      return cursor;
    });
  }

  private hasLiveContext(view: View): boolean {
    const progress = this.runtime.progress.data;
    if (!progress.identity || progress.pending || progress.update_wait || progress.network_wait)
      return false;
    const { facts, observation } = view;
    return facts.stable && !observation.sensitive_regions.length &&
      observation.runtime.focused_display?.package_name === this.runtime.task['target'];
  }

  private claimsVictory(decision: Decision, stage: string, observationId: string): boolean {
    const phase = this.battle.data.phase;
    if (phase !== BattlePhase.Active && phase !== BattlePhase.Settlement) return false;
    const proposal = decision.battle_progress;
    if (proposal?.phase !== BattlePhase.Settlement || proposal.settlement_result !== BattleResult.Victory)
      return false;
    return (!proposal.stage || proposal.stage === stage) && proposal.evidence_refs.includes(observationId);
  }

  async execute(cursor: Cursor, view: View): Promise<void> {
    const { runtime, battle, agents } = this;
    if (cursor.accepted) {
      runtime.record(BattlePlanEvent.AcceptanceReused, { plan_event: cursor.event_id });
      return;
    }
    const committed = runtime.store.events(cursor.run_id, { kinds: [BattlePlanEvent.Proposed], limit: 1 }).at(-1);
    if (committed?.event_id !== cursor.event_id)
      throw new FrameworkError(ErrorCode.INVALID_STATE, battleMessages.missingTrace);
    const decision = decode('test-lead-decision', committed.payload['decision']);
    const plan = decision.battle_plan;
    if (!plan) throw new FrameworkError(ErrorCode.INVALID_STATE, battleMessages.missingPlan);
    const steps = plan.steps.map((step) => ({
      before: step.before, after: step.after,
      action: null,
    }));
    const started = agents.modelMetrics();
    let result = battlePolicy.incomplete;
    try {
      if (cursor.blocked || cursor.next_step > steps.length)
        throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED, battleMessages.blocked);
      if (cursor.next_step < steps.length) {
        view = await new RoutineExecutor(runtime).execute(view.observation, steps, view.facts, {
          cursor, source: agents.directory.agent('Test Lead').id, objective: decision.objective,
          resolve: (fresh, index) => {
            if (processEvidence(fresh) !== cursor.process)
              throw new FrameworkError(ErrorCode.STALE_OBSERVATION);
            return resolveBattleTap(plan.steps[index], fresh, text(runtime.task['target']));
          },
        });
      }
      const final = cursor.after;
      if (!final || runtime.progress.data.pending)
        throw new FrameworkError(ErrorCode.INVALID_STATE, battleMessages.missingFinal);
      const from = text(committed.payload['from_stage']);
      const settlement = {
        stage: from, observation_id: decision.observation_id, run_id: cursor.run_id, result: BattleResult.Victory,
      };
      const evidence = {
        settlement, expected_next_stage: plan.next_stage, final_observation: final,
        verified_steps: cursor.next_step,
      };
      const verdict = await agents.judge(view, battleMessages.acceptance, evidence, null,
        [settlement.observation_id, final.observation_id], true);
      const next = verdict.battle_stage?.trim();
      const newStage = next && next.normalize('NFKC').toLowerCase() !== from.trim().normalize('NFKC').toLowerCase();
      const qualified = verdict.status === Outcome.Verified && !newStage
        ? { ...verdict, status: Outcome.Unknown, reason: battleMessages.missingNextStage }
        : verdict;
      const receipt = { ...qualified, plan_event: cursor.event_id, final_observation: final };
      if (qualified.status !== Outcome.Verified || !next) {
        result = qualified.status;
        runtime.store.database.transaction(() => {
          runtime.record(BattlePlanEvent.Verdict, receipt);
          if (qualified.status === Outcome.Deviated) {
            cursor.blocked = true;
            runtime.progress.save();
          }
        });
        throw new FrameworkError(ErrorCode.GAMEPLAY_BLOCKED, qualified.reason);
      }
      const source = agents.directory.agent('Evidence Judge').id;
      runtime.store.database.transaction(() => {
        runtime.record(BattlePlanEvent.Verdict, receipt);
        battle.advance(settlement, next, final.observation_id, source, final.run_id);
        battle.data.phase = BattlePhase.Preparing;
        cursor.accepted = true;
        runtime.record('gameplay.goal.completed', {
          goal: runtime.task['goal'], objective: decision.objective, source,
          observation_id: final.observation_id, observation_run: final.run_id,
          evidence_refs: verdict.evidence_refs, identity: runtime.progress.data.identity,
          plan_event: cursor.event_id,
        });
        runtime.progress.save();
      });
      result = Outcome.Verified;
    } finally {
      if (!runtime.host.failure && !runtime.store.database.failure) {
        const metrics = modelDelta(started, agents.modelMetrics());
        runtime.record(BattlePlanEvent.Execution, {
          plan_event: cursor.event_id, result, verified_steps: cursor.next_step,
          model_calls: metrics.calls, model_duration_ms: metrics.duration_ms,
        });
      }
    }
  }
}
