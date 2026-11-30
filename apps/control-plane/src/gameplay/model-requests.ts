import { performance } from 'node:perf_hooks';
import type { Fields } from '../utilities/values.js';
import type { Runtime } from './runtime.js';

export interface ModelMetrics {
  calls: number;
  duration_ms: number;
}

const capability = 'ai.decide';
const eventKind = 'gameplay.model.request';

/** Measures model capability calls separately from prompt assembly and response validation. */
export class ModelRequests {
  private calls = 0;
  private elapsed = 0;

  constructor(private readonly runtime: Runtime) {}

  snapshot(): ModelMetrics {
    return { calls: this.calls, duration_ms: this.elapsed };
  }

  async invoke(role: string, model: string, request: Fields, span: string, parent: string | null) {
    const started = performance.now();
    let returned = false;
    try {
      const value = await this.runtime.call(capability, request, null, span);
      returned = true;
      return value;
    } finally {
      const duration = Math.round(performance.now() - started);
      this.calls += 1;
      this.elapsed += duration;
      if (!this.runtime.host.failure && !this.runtime.store.database.failure) {
        const evidence = { role, model, duration_ms: duration, returned };
        this.runtime.record(eventKind, evidence, span, parent);
      }
    }
  }
}

export function modelDelta(start: ModelMetrics, end: ModelMetrics): ModelMetrics {
  const metrics = { calls: end.calls - start.calls, duration_ms: end.duration_ms - start.duration_ms };
  return metrics;
}
