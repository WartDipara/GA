import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import type { Runtime } from '../gameplay/runtime.js';
import type { Observation } from '../gameplay/types.js';
import { uid } from '../utilities/values.js';
import { CatalogNeighborhood } from './catalog-neighborhood.js';
import { catalogStatus, signature, type Edge, type Element, type Page, type Record, type Session } from './catalog-records.js';

/** Looks up and writes pages, elements and session records within the current identity scope. */
export class CatalogDirectory {
  readonly neighborhood: CatalogNeighborhood;

  constructor(readonly runtime: Runtime) {
    this.neighborhood = new CatalogNeighborhood(runtime.store, () => this.key);
  }

  get key(): string {
    return `${this.runtime.progress.key}:exploration:${signature(this.runtime.progress.data.identity)}`;
  }

  // Resolve IDs in the current task and identity scope; other catalogs have separate keys.
  get<K extends Record['kind']>(kind: K, id: string | null | undefined) {
    return id ? this.runtime.store.exploration.get(this.key, kind, id) : undefined;
  }

  session(): Session | undefined {
    return this.get('session', 'current');
  }

  elements(pageId: string, observationId?: string): Element[] {
    return this.neighborhood.elements(pageId, observationId);
  }

  outgoing(pageId: string): Edge[] {
    return this.neighborhood.outgoing(pageId);
  }

  /** Send every record change through the writer so it can validate the proof and append trace. */
  save(records: Record[]): void {
    if (!records.length) return;
    const request = {
      run_id: this.runtime.runId,
      workspace_key: this.key,
      records,
      span_id: this.runtime.step,
    };
    this.runtime.store.command('exploration_commit', request);
    this.neighborhood.invalidate(records);
  }

  move(page: Page, observation: Observation): void {
    const session = this.session();
    if (!session) return;
    session.data.page_id = page.id;
    session.data.observation_id = observation.observation_id;
    this.save([session]);
  }

  backTarget(page: Page, observation: Observation): Element {
    const known = this.elements(page.id).find((element) => element.data.kind === 'back');
    if (known) return known;
    const display = observation.runtime.focused_display;
    if (!display) throw new FrameworkError(ErrorCode.STALE_OBSERVATION);
    const element: Element = {
      kind: 'element',
      id: uid('element'),
      parent_id: page.id,
      status: catalogStatus.Pending,
      data: {
        key: signature([page.id, 'system-back']),
        semantic_key: 'system-back',
        label: 'Android Back',
        container: 'system-navigation',
        item: '',
        kind: 'back',
        intent: 'close',
        bounds: [0, 0, display.width, display.height],
        risk: 'none',
        availability: 'enabled',
        condition: '',
        page_id: page.id,
        observation_id: observation.observation_id,
        locator_id: null,
        attempts: 0,
        action_id: null,
        child_page: null,
        ever_verified: false,
      },
    };
    this.save([element]);
    return element;
  }
}
