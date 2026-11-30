import type { ContractMap } from '@game-automation/contracts';

export type Action = ContractMap['gameplay-action'];
export type Decision = ContractMap['test-lead-decision'];
export type Progress = ContractMap['gameplay-progress'];
export type Facts = ContractMap['perception-result'];
export type Observation = ContractMap['device-capture-result'] & {
  observation_id: string;
  observed_at_ms: number;
  evidence_ref: string;
};
export type RuntimeObservation = Pick<Observation, 'runtime' | 'observation_id'>;
export type Routine = ContractMap['gameplay-routine'];
export type Pending = NonNullable<Progress['pending']>;
export type Coordinates = ContractMap['planner-image-result'];
