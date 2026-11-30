import type { Action, Decision, Progress } from './types.js';
import type { View } from './perception.js';

export const Outcome = {
  Unknown: 'unknown',
  Deviated: 'deviated',
  Verified: 'verified',
} as const;
export type Outcome = (typeof Outcome)[keyof typeof Outcome];

export const RoutineGuardKind = {
  Screen: 'screen',
  Image: 'image',
  Control: 'control',
  ControlLabel: 'control_label',
  FocusedPackage: 'focused_package',
  Alive: 'alive',
} as const;

export enum GameplayRoute {
  Plan = 'plan',
  Routine = 'routine',
  Wait = 'wait',
}

export const routinePolicy = {
  maximumSteps: 5,
  standaloneGoal: 'routine',
  stepName: 'guarded-routine',
  dispatchSource: 'routine',
  evidenceSource: 'local-predicates',
  routeEvent: 'gameplay.route',
  unknownEvent: 'gameplay.outcome.unknown',
};

export const routineMessages = {
  invalidSize: 'Routines require one to five steps',
  invalidCursor: 'The routine checkpoint cannot continue',
  pendingMismatch: 'Pending action differs from the routine step',
  entryMismatch: 'Routine preconditions changed',
  exitAlreadyMatched: 'Routine exit conditions already hold',
  missingAction: 'Routine action is missing',
  unresolved: 'Routine outcome requires reconciliation',
  exitMatched: 'Routine exit conditions matched',
  exitDeviated: 'Routine exit conditions deviated',
};

export type RoutineCondition = Decision['local_after'][number] |
  NonNullable<Decision['battle_plan']>['steps'][number]['before'][number];

export interface RoutineStep {
  action: Action | null;
  before: readonly RoutineCondition[];
  after: readonly RoutineCondition[];
}

export interface PlannedRoutine {
  cursor: NonNullable<Progress['battle_plan']>;
  source: string;
  objective: string;
  resolve: (view: View, index: number) => Action;
}
