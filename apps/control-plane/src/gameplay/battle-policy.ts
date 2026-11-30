import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import type { View } from './perception.js';
import { RoutineGuardKind } from './routine-policy.js';
import type { Action, Decision } from './types.js';

export const BattlePhase = {
  Unknown: 'unknown',
  Preparing: 'preparing',
  Active: 'active',
  Settlement: 'settlement',
} as const;

export const BattleResult = {
  Victory: 'victory',
} as const;

export enum BattlePlanEvent {
  Proposed = 'gameplay.battle.plan',
  Verdict = 'gameplay.battle.plan.verdict',
  Execution = 'gameplay.battle.plan.execution',
  AcceptanceReused = 'gameplay.battle.plan.acceptance.reused',
  Advanced = 'gameplay.battle.advanced',
  Observed = 'gameplay.battle.observed',
}

export const battlePolicy = {
  goal: 'advance-battle',
  disposition: 'battle_plan',
  victoryWithoutPlan: 'victory-requires-guarded-battle-plan',
  activeWaitSeconds: 30,
  incomplete: 'incomplete',
};

export const battleMessages = {
  completionRequiresPlan: 'Battle completion requires acceptance of the settlement routine',
  invalidContinuation: 'Invalid battle plan continuation',
  admission: 'Battle plan requires fresh victory and bound battle evidence',
  guards: 'Battle steps need a guarded tap and distinct exit evidence',
  missingTrace: 'Battle plan trace is missing',
  missingPlan: 'Battle plan is missing',
  blocked: 'Battle plan is blocked',
  missingFinal: 'Battle routine has no verified final observation',
  missingNextStage: 'Judge did not identify a different stage',
  acceptance: 'Verify that the settlement observation shows victory for the previous stage and ' +
    'the final routine observation shows a distinct next stage. Return the actual visible marker ' +
    'as battle_stage if verified. A reward screen, a generic control, or animation alone is insufficient.',
};

export type BattlePlan = NonNullable<Decision['battle_plan']>;
type Step = BattlePlan['steps'][number];

function hasTargetGuard(step: Step, index: number, screenKey: string): boolean {
  const targets = [step.target_ref, step.target_label, step.point].filter((value) => value !== null);
  if (targets.length !== 1) return false;
  if (step.point) return index === 0 && step.before.some((guard) =>
    guard.kind === RoutineGuardKind.Screen && guard.value === screenKey);
  const kind = step.target_ref ? RoutineGuardKind.Control : RoutineGuardKind.ControlLabel;
  const target = step.target_ref ?? step.target_label;
  return step.before.some((guard) => guard.kind === kind && guard.value === target);
}

export function validateBattleSteps(plan: BattlePlan, screenKey: string): void {
  for (const [index, step] of plan.steps.entries()) {
    const distinctExit = step.after.some((guard) => !step.before.some((before) =>
      before.kind === guard.kind && before.value === guard.value));
    if (!hasTargetGuard(step, index, screenKey) || !distinctExit)
      throw new FrameworkError(ErrorCode.AI_OUTPUT_INVALID, battleMessages.guards);
  }
}

export function resolveBattleTap(step: Step | undefined, view: View, target: string): Action {
  if (!step || view.observation.runtime.focused_display?.package_name !== target ||
      view.observation.sensitive_regions.length)
    throw new FrameworkError(ErrorCode.STALE_OBSERVATION);
  if (step.point) return tap(step.point[0], step.point[1], null);
  const matches = view.facts.candidates.filter((control) =>
    control.clickable && control.enabled !== false && !control.sensitive && (step.target_ref
      ? control.target_ref === step.target_ref : control.label.trim() === step.target_label));
  const control = matches[0];
  if (matches.length !== 1 || !control) throw new FrameworkError(ErrorCode.STALE_OBSERVATION);
  const [left, top, right, bottom] = control.bounds;
  return tap(Math.floor((left + right) / 2), Math.floor((top + bottom) / 2), control.bounds);
}

function tap(x: number, y: number, bounds: Action['bounds']): Action {
  const action: Action = {
    type: 'tap', x, y, bounds, end_x: 0, end_y: 0, duration_ms: 1, credential_field: null,
  };
  return action;
}
