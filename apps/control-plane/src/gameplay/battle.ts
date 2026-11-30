import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { BattlePhase, BattlePlanEvent } from './battle-policy.js';
import type { Runtime } from './runtime.js';
import type { Decision, Observation, Progress } from './types.js';

export class Battle {
  readonly data: NonNullable<Progress['battle']>;
  constructor(readonly runtime: Runtime) {
    this.data = runtime.progress.data.battle ??= {
      phase: BattlePhase.Unknown,
      stage: null,
      settlement: null,
      advances: [],
    };
  }

  update(proposal: Decision['battle_progress'], observation: Observation): void {
    if (!proposal) return;
    const current = observation.observation_id;
    if (!proposal.evidence_refs.includes(current))
      throw new FrameworkError(ErrorCode.AI_OUTPUT_INVALID, 'Battle evidence is missing');
    if (proposal.phase === BattlePhase.Active && !proposal.native_auto_observed)
      throw new FrameworkError(
        ErrorCode.GAMEPLAY_BLOCKED,
        'Native automatic battle is not supported by current evidence',
      );
    this.data.phase = proposal.phase;
    this.data.stage = proposal.stage || this.data.stage;
    this.runtime.record(BattlePlanEvent.Observed, proposal);
  }

  advance(
    settlement: NonNullable<Battle['data']['settlement']>, stage: string,
    observationId: string, source: string, observationRun = this.runtime.runId,
  ): void {
    const advancement = {
      from_stage: settlement.stage,
      to_stage: stage,
      settlement,
      observation_id: observationId,
      source,
      run_id: this.runtime.runId,
    };
    this.data.advances.push(advancement);
    this.data.settlement = null;
    this.data.stage = stage;
    this.runtime.record(BattlePlanEvent.Advanced, { ...advancement, observation_run: observationRun });
  }
}
