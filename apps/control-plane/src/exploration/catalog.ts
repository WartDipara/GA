import type { Runtime } from '../gameplay/runtime.js';
import type { Facts, Observation, Pending } from '../gameplay/types.js';
import { CatalogActions } from './catalog-actions.js';
import { CatalogContext } from './catalog-context.js';
import { CatalogDirectory } from './catalog-directory.js';
import type { Edge, Element, Inventory, Page, Record, Session } from './catalog-records.js';
import { InventoryIngest } from './inventory-ingest.js';

export { signature, type Edge, type Element, type Inventory, type Locator, type Page, type Record, type Scroll, type Session } from './catalog-records.js';

/** Provides the existing exploration interface and keeps each phase in its own object. */
export class Catalog {
  private readonly directory: CatalogDirectory;
  private readonly actions: CatalogActions;
  private readonly readModel: CatalogContext;
  private readonly inventory: InventoryIngest;

  constructor(readonly runtime: Runtime) {
    this.directory = new CatalogDirectory(runtime);
    this.actions = new CatalogActions(this.directory);
    this.readModel = new CatalogContext(this.directory);
    this.inventory = new InventoryIngest(this.directory);
  }

  get key(): string {
    return this.directory.key;
  }

  get<K extends Record['kind']>(kind: K, id: string | null | undefined) {
    return this.directory.get(kind, id);
  }

  session(): Session | undefined {
    return this.directory.session();
  }

  elements(pageId: string, observationId?: string): Element[] {
    return this.directory.elements(pageId, observationId);
  }

  outgoing(pageId: string): Edge[] {
    return this.directory.outgoing(pageId);
  }

  save(records: Record[]): void {
    this.directory.save(records);
  }

  context(): object {
    return this.readModel.build();
  }

  ingest(view: Inventory, observation: Observation, facts: Facts): Page | null {
    return this.inventory.ingest(view, observation, facts);
  }

  associate(
    pending: Pending, actionId: string, page: Page, mode?: NonNullable<Pending['exploration']>['mode'],
  ): void {
    this.actions.associate(pending, actionId, page, mode);
  }

  move(page: Page, observation: Observation): void {
    this.directory.move(page, observation);
  }

  reconcileLedger(actionId?: string): Promise<void> {
    return this.actions.reconcileLedger(actionId);
  }

  backTarget(page: Page, observation: Observation): Element {
    return this.directory.backTarget(page, observation);
  }

  outcome(pending: Pending, page: Page | null, observation: Observation, verified: boolean): void {
    this.actions.outcome(pending, page, observation, verified);
  }
}
