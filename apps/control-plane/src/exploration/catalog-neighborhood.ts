import type { Store } from '../storage/store.js';
import { catalogStatus, type Edge, type Element, type Record } from './catalog-records.js';
import { NeighborhoodCache } from './neighborhood-cache.js';

const limits = {
  entries: 8,
  elementBytes: 512 * 1024,
  edgeBytes: 128 * 1024,
  previewElements: 120,
  neighborPages: 4,
};

/** Caches committed page snapshots and warms a small neighborhood around the current page. */
export class CatalogNeighborhood {
  private readonly elementsCache = new NeighborhoodCache<Element>(limits.entries, limits.elementBytes);
  private readonly outgoingCache = new NeighborhoodCache<Edge>(limits.entries, limits.edgeBytes);
  private warmedPage: string | undefined;

  constructor(private readonly store: Store, private readonly scope: () => string) {}

  // Observed targets are scoped by page and observation; historical navigation uses page snapshots.
  elements(pageId: string, observationId?: string): Element[] {
    const { store } = this;
    const parent = { parent: pageId };
    if (observationId !== undefined)
      return store.exploration.list(this.scope(), 'element', { ...parent, observationId });
    const load = () => store.exploration.list(this.scope(), 'element', parent);
    return store.database.inTransaction ? load() : this.elementsCache.read(this.cacheKey(pageId), load);
  }

  // Adjacency includes only durable, verified edges. The planner checks element state separately.
  outgoing(pageId: string): Edge[] {
    const { store } = this;
    const load = () => store.exploration.list(this.scope(), 'edge', {
      fromPage: pageId, statuses: [catalogStatus.Verified],
    });
    return store.database.inTransaction ? load() : this.outgoingCache.read(this.cacheKey(pageId), load);
  }

  private cacheKey(pageId: string, preview = false): string {
    return JSON.stringify([this.scope(), pageId, preview]);
  }

  // Prefetch only the same bounded preview that can be sent to an agent.
  preview(pageId: string): Element[] {
    const { store } = this;
    const load = () => store.exploration.list(this.scope(), 'element', { parent: pageId, limit: limits.previewElements });
    return store.database.inTransaction
      ? load()
      : this.elementsCache.read(this.cacheKey(pageId, true), load);
  }

  // Warm a few one-hop pages for return-to-menu loops. Wide graphs load lazily.
  nearby(pageId: string): string[] {
    const neighbors = new Set<string>();
    for (const edge of this.outgoing(pageId)) {
      if (edge.data.to_page !== pageId) neighbors.add(edge.data.to_page);
      if (neighbors.size >= limits.neighborPages) break;
    }
    // Repeated calls on the same screen share the prefetch; new outgoing edges invalidate it.
    const key = this.cacheKey(pageId);
    if (!this.store.database.inTransaction && this.warmedPage !== key) {
      for (const neighbor of neighbors) this.preview(neighbor);
      this.warmedPage = key;
    }
    const result = [...neighbors];
    return result;
  }

  /** Evict touched pages. Reads bypass the cache until the transaction can no longer roll back. */
  invalidate(records: Record[]): void {
    for (const record of records) {
      if (record.kind === 'element' && record.parent_id !== null) {
        this.elementsCache.invalidate(this.cacheKey(record.parent_id));
        this.elementsCache.invalidate(this.cacheKey(record.parent_id, true));
      }
      if (record.kind === 'edge') {
        const key = this.cacheKey(record.data.from_page);
        this.outgoingCache.invalidate(key);
        if (this.warmedPage === key) this.warmedPage = undefined;
      }
    }
  }
}
