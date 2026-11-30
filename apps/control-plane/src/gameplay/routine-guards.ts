import { checkpointHash } from '../utilities/hashing.js';
import type { View } from './perception.js';
import { GameplayRoute, Outcome, RoutineGuardKind, type RoutineCondition, type RoutineStep } from './routine-policy.js';
import type { Pending } from './types.js';

const routeReason = {
  unknown: 'unknown-state-or-new-goal',
  transition: 'display-transition',
  admitted: 'verified-preconditions',
  mismatch: 'routine-precondition-mismatch',
};

function matches(condition: RoutineCondition, view: View): boolean {
  const { observation, facts } = view;
  switch (condition.kind) {
    case RoutineGuardKind.Screen:
      return condition.value === facts.screen_key;
    case RoutineGuardKind.Image:
      return condition.value === observation.screenshot.sha256;
    case RoutineGuardKind.Control:
      return facts.candidates.some((candidate) => candidate.target_ref === condition.value);
    case RoutineGuardKind.ControlLabel:
      return observation.controls.some((control) => control.label.trim() === condition.value);
    case RoutineGuardKind.FocusedPackage:
      return observation.runtime.focused_display?.package_name === condition.value;
    case RoutineGuardKind.Alive:
      return observation.runtime.alive === (condition.value === 'true');
    default:
      return false;
  }
}

export function matchesConditions(conditions: readonly RoutineCondition[], view: View): boolean {
  return conditions.every((condition) => matches(condition, view));
}

export function verifiesLocalOutcome(pending: Pending, view: View): boolean {
  const allowedAction = pending.action.type === 'tap' || pending.action.type === 'back';
  const conditions = pending.local_after;
  if (pending.risk !== 'none' || !allowedAction || !conditions || !view.facts.stable) return false;
  const transition = conditions.some((condition) =>
    condition.kind === RoutineGuardKind.Screen && condition.value !== pending.screen_key);
  return transition && matchesConditions(conditions, view);
}

export function route(
  view: View, step?: Pick<RoutineStep, 'before'>, requireScreen = true,
): { route: GameplayRoute; reason: string } {
  if (!view.observation.runtime.focused_display)
    return { route: GameplayRoute.Wait, reason: routeReason.transition };
  if (!step) return { route: GameplayRoute.Plan, reason: routeReason.unknown };
  const screen = !requireScreen || step.before.some((condition) => condition.kind === RoutineGuardKind.Screen);
  if (view.facts.stable && screen && matchesConditions(step.before, view))
    return { route: GameplayRoute.Routine, reason: routeReason.admitted };
  return { route: GameplayRoute.Plan, reason: routeReason.mismatch };
}

export function processEvidence(view: View): string | null {
  const { boot_id, main_process } = view.observation.runtime;
  if (!main_process) return null;
  return checkpointHash([boot_id, main_process.pid, main_process.uid, main_process.start_ticks]);
}

export class RoutineExit {
  constructor(
    private readonly step: RoutineStep,
    private readonly pending: Pending,
    private readonly before: View,
    private readonly target: string | null,
  ) {}

  matches(view: View): boolean {
    if (this.target && (!view.facts.stable || !this.pending.routine_process ||
        this.pending.routine_process !== processEvidence(view) ||
        view.observation.runtime.focused_display?.package_name !== this.target)) return false;
    return matchesConditions(this.step.after, view);
  }

  assess(after: View): Outcome {
    if (!this.step.after.length) return Outcome.Unknown;
    const boot = this.pending.routine_boot_id ?? this.before.observation.runtime.boot_id;
    if (boot !== after.observation.runtime.boot_id)
      return this.target ? Outcome.Unknown : Outcome.Deviated;
    if (this.matches(after)) return Outcome.Verified;
    if (!this.target && after.facts.stable) return Outcome.Deviated;
    return Outcome.Unknown;
  }
}
