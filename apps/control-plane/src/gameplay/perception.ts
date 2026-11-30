import { performance } from 'node:perf_hooks';
import { decode } from '@game-automation/contracts';
import { canonical } from '../utilities/values.js';
import { within } from '../utilities/files.js';
import type { Runtime } from './runtime.js';
import type { Facts, Observation } from './types.js';

export type View = { observation: Observation; facts: Facts };

const observationTiming = {
  settleIntervalMs: 500,
  maxSettleSamples: 5,
  waitIntervalMs: 2_000,
  maxWaitMs: 90_000,
  significantDifference: 0.08,
  cacheEntries: 4,
};

export class Perception {
  constructor(readonly runtime: Runtime) {}

  async analyze(observation: Observation, previous: Observation | null = null): Promise<Facts> {
    const key = `${observation.observation_id}:${previous?.observation_id ?? ''}`;
    const cached = this.runtime.cache.get(key);
    if (cached) {
      this.runtime.record('gameplay.perception.reused', {
        observation_id: observation.observation_id,
        source_event_id: cached.event,
      });
      return cached.facts;
    }
    const request = {
      image_path: within(this.runtime.directory, observation.evidence_ref),
      previous_image_path: previous ? within(this.runtime.directory, previous.evidence_ref) : null,
      controls: observation.controls,
      excluded_regions: observation.sensitive_regions,
    };
    const facts = decode(
      'perception-result',
      await this.runtime.call('perception.analyze', request),
    );
    const event = this.runtime.record('gameplay.perception', {
      observation_id: observation.observation_id,
      previous: previous?.observation_id ?? null,
      ...facts,
    });
    this.runtime.cache.set(key, { facts, event });
    const oldest = this.runtime.cache.keys().next().value;
    if (this.runtime.cache.size > observationTiming.cacheEntries && oldest) this.runtime.cache.delete(oldest);
    return facts;
  }

  async settle(before: Observation, ready = (view: View): boolean => view.facts.stable): Promise<View> {
    const started = performance.now();
    for (let attempt = 0; ; attempt += 1) {
      await this.runtime.pause(observationTiming.settleIntervalMs);
      const observation = await this.runtime.observe();
      const facts = await this.analyze(observation, before);
      const view = { observation, facts };
      if (ready(view) || attempt + 1 >= observationTiming.maxSettleSamples) {
        this.runtime.record('gameplay.wait', {
          duration_ms: Math.round(performance.now() - started),
          stable: facts.stable,
        });
        return view;
      }
      before = observation;
    }
  }

  async wait(before: Observation, minimumSeconds = 0): Promise<View> {
    const started = performance.now();
    for (;;) {
      await this.runtime.pause(observationTiming.waitIntervalMs);
      const observation = await this.runtime.observe();
      const facts = await this.analyze(observation, before);
      const changed =
        canonical(observation.runtime.focused_display) !==
          canonical(before.runtime.focused_display) ||
        observation.runtime.alive !== before.runtime.alive ||
        (facts.difference !== null && facts.difference >= observationTiming.significantDifference);
      const elapsed = performance.now() - started;
      if ((changed && elapsed >= minimumSeconds * 1000) || elapsed >= observationTiming.maxWaitMs) {
        this.runtime.record('gameplay.wait', {
          duration_ms: Math.round(elapsed),
          reason: 'known-transition',
          changed,
          ai_calls: 0,
        });
        const view = { observation, facts };
        return view;
      }
    }
  }
}
