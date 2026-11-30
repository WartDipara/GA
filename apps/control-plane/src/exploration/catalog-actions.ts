import { setImmediate as yieldToKernel } from 'node:timers/promises';
import { decode, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { ActionStatus } from '../storage/ledger-states.js';
import type { Observation, Pending } from '../gameplay/types.js';
import type { CatalogDirectory } from './catalog-directory.js';
import { catalogStatus, signature, type Edge, type Element, type Page, type Record } from './catalog-records.js';
import { elementVerification } from './verification.js';

const reviewYieldInterval = 64;
const associationLimit = 2;
const uncertainAfterAttempts = 2;
const actionMode = {
  Target: 'target',
  Scroll: 'scroll',
  ExternalClose: 'external_close',
  Return: 'return',
} as const;
type RepairEvent = { kind: string; payload: object };

export class CatalogActions {
  constructor(private readonly directory: CatalogDirectory) {}

  private get runtime() {
    return this.directory.runtime;
  }

  /** Link the action to the observed target so recovery can find it without issuing another input. */
  associate(
    pending: Pending,
    actionId: string,
    page: Page,
    mode: NonNullable<Pending['exploration']>['mode'] = actionMode.Target,
  ): void {
    const action = pending.action;
    const elements = this.directory.elements(page.id, pending.observation_id);
    const candidates = elements
      .filter((element) => {
        const [left, top, right, bottom] = element.data.bounds;
        return (
          left <= action.x &&
          action.x < right &&
          top <= action.y &&
          action.y < bottom &&
          (action.type === 'swipe' ? element.data.kind === 'scroll' : element.data.kind === 'tap')
        );
      })
      .sort((a, b) => {
        const area = (element: Element): number =>
          (element.data.bounds[2] - element.data.bounds[0]) *
          (element.data.bounds[3] - element.data.bounds[1]);
        return area(a) - area(b);
      });
    const element = candidates[0];
    if (!element || !['tap', 'long_press', 'swipe'].includes(action.type)) return;
    element.status = catalogStatus.InProgress;
    element.data.action_id = actionId;
    pending.exploration ??= {
      workspace_key: this.directory.key,
      element_id: element.id,
      from_page: page.id,
      locator_id: element.data.locator_id,
      viewport: '',
      mode: action.type === 'swipe' ? actionMode.Scroll : mode,
    };
    this.directory.save([element]);
  }

  // Review stored proofs once at startup, or reconcile only the action whose receipt was recovered.
  async reconcileLedger(actionId?: string): Promise<void> {
    const { store } = this.runtime;
    const repository = store.exploration;
    let reviewed = 0;
    const records = [
      repository.review(this.directory.key, 'element', actionId),
      repository.review(this.directory.key, 'edge', actionId),
    ];
    for (const group of records) {
      for (const record of group) {
        if (record.kind === 'element') this.reconcileElement(record);
        else this.reconcileEdge(record);
        reviewed += 1;
        // Each repair is committed before yielding so cancellation cannot leave a transaction open.
        if (reviewed % reviewYieldInterval === 0) {
          await yieldToKernel();
          this.runtime.execution.check(this.runtime.runId);
        }
      }
    }
  }

  private reconcileElement(element: Element): void {
    const changes: Record[] = [];
    const events: RepairEvent[] = [];
    this.restoreAssociation(element, changes, events);
    if (element.status === catalogStatus.Verified || element.data.ever_verified) {
      const verification = elementVerification(this.runtime.store, this.directory.key, element);
      if (verification.status === catalogStatus.Verified) {
        if (JSON.stringify(element.data.verification) !== JSON.stringify(verification.proof)) {
          element.data.verification = verification.proof;
          element.data.ever_verified = true;
          changes.push(element);
          events.push({
            kind: 'exploration.verification.restored',
            payload: {
              element_id: element.id,
              ...verification.proof,
            },
          });
        }
      } else {
        const previous = element.status;
        if (previous === catalogStatus.Verified) element.status = catalogStatus.Unknown;
        element.data.ever_verified = false;
        element.data.verification = null;
        element.data.verification_issue = verification.reason;
        changes.push(element);
        const locators = this.runtime.store.exploration.list(this.directory.key, 'locator', { parent: element.id });
        for (const locator of locators) {
          if (!locator.data.active) continue;
          locator.status = catalogStatus.Stale;
          locator.data.active = false;
          locator.data.verified = false;
          changes.push(locator);
        }
        events.push({
          kind: 'exploration.verification.invalidated',
          payload: {
            element_id: element.id,
            action_id: element.data.action_id,
            previous_status: previous,
            status: element.status,
            reason: verification.reason,
            replayed: false,
          },
        });
      }
    }
    if (!changes.length) return;
    this.runtime.store.database.transaction(() => {
      this.directory.save(changes);
      for (const event of events) this.runtime.record(event.kind, { ...event.payload });
    });
  }

  /** Use the saved receipt to restore ownership after a stop between dispatch and projection. */
  private restoreAssociation(element: Element, changes: Record[], events: RepairEvent[]): void {
    const actionId = element.data.action_id;
    if (element.status !== catalogStatus.InProgress || !actionId) return;
    const { store, runId } = this.runtime;
    const taskId = text(store.run(runId)['task_id']);
    const row = store.actionRecords.forTask(taskId, actionId);
    if (!row) return;
    const ledgerStatus = text(row.status);
    if (ledgerStatus !== ActionStatus.Verified && ledgerStatus !== ActionStatus.Reconciled) return;

    element.status = element.data.kind === 'scroll' ? catalogStatus.Pending : catalogStatus.Unknown;
    const restored = elementVerification(store, this.directory.key, element, actionId);
    if (restored.status === catalogStatus.Verified && element.data.kind !== 'scroll') {
      element.status = catalogStatus.Verified;
      element.data.ever_verified = true;
      element.data.verification = restored.proof;
    }
    changes.push(element);
    events.push({
      kind: 'exploration.association.restored',
      payload: {
        element_id: element.id,
        action_id: actionId,
        ledger_status: ledgerStatus,
        status: element.status,
      },
    });
  }

  private reconcileEdge(edge: Edge): void {
    const element = this.directory.get('element', edge.data.element_id);
    const verification = element
      ? elementVerification(this.runtime.store, this.directory.key, element, edge.data.action_id)
      : null;
    if (verification?.status === catalogStatus.Verified &&
        verification.proof.after_observation_id === edge.data.observation_id)
      return;
    edge.status = catalogStatus.Invalidated;
    edge.data.verification_issue = verification?.status === catalogStatus.Unknown
      ? verification.reason : 'edge-observation-does-not-match-action';
    const evidence = {
      edge_id: edge.id, element_id: edge.data.element_id, action_id: edge.data.action_id,
      reason: edge.data.verification_issue,
    };
    this.runtime.store.database.transaction(() => {
      this.directory.save([edge]);
      this.runtime.record('exploration.edge.invalidated', evidence);
    });
  }

  /** Project the settled action into the catalog using the same transaction as the caller. */
  outcome(pending: Pending, page: Page | null, observation: Observation, verified: boolean): void {
    const link = pending.exploration;
    if (!link || link.workspace_key !== this.directory.key || !pending.action_id) return;
    const assigned = this.runtime.store.exploration.list(this.directory.key, 'element', {
      actionId: pending.action_id, limit: associationLimit,
    });
    if (assigned.length > 1) throw new FrameworkError(ErrorCode.INVALID_STATE);
    const element = assigned[0] ?? this.directory.get('element', link.element_id);
    if (!element) throw new FrameworkError(ErrorCode.INVALID_STATE);
    if (element.id !== link.element_id) {
      this.runtime.record('exploration.association.reconciled', {
        action_id: pending.action_id,
        previous_element_id: link.element_id,
        element_id: element.id,
      });
      link.element_id = element.id;
    }
    const locator = this.directory.get('locator', link.locator_id);
    const verification =
      verified && link.mode !== actionMode.ExternalClose
        ? elementVerification(this.runtime.store, this.directory.key, element, pending.action_id)
        : null;
    const proven = verification?.status === catalogStatus.Verified;
    if (proven) {
      element.data.verification = verification.proof;
      element.data.verification_issue = '';
    } else if (verification?.status === catalogStatus.Unknown) {
      element.data.verification_issue = verification.reason;
      this.runtime.record('exploration.verification.rejected', {
        element_id: element.id,
        action_id: pending.action_id,
        reason: verification.reason,
      });
    }
    element.data.child_page = page?.id ?? null;
    const changes: Record[] = [element];
    const firstVerification = proven && !element.data.ever_verified && link.mode !== actionMode.Scroll;
    if (proven && link.mode !== actionMode.Scroll) element.data.ever_verified = true;
    if (!verified) element.data.attempts += 1;
    if (link.mode === actionMode.Scroll) element.status = catalogStatus.Pending;
    else if (link.mode === actionMode.ExternalClose) element.status = catalogStatus.InProgress;
    else
      element.status = proven
        ? catalogStatus.Verified
        : verified || element.data.attempts >= uncertainAfterAttempts
          ? catalogStatus.Unknown
          : catalogStatus.Pending;
    if (locator && link.mode !== actionMode.ExternalClose && link.mode !== actionMode.Return) {
      locator.status = proven ? catalogStatus.Verified : catalogStatus.Stale;
      locator.data.verified = proven;
      locator.data.active = proven;
      changes.push(locator);
    }
    if (
      proven &&
      page &&
      pending.action.type !== 'swipe' &&
      ['tap', 'back', 'return'].includes(pending.action.type)
    ) {
      const edge = decode('exploration-record', {
        kind: 'edge',
        id: signature([link.from_page, element.id, page.id]),
        parent_id: link.from_page,
        status: catalogStatus.Verified,
        data: {
          from_page: link.from_page,
          to_page: page.id,
          element_id: element.id,
          action_id: pending.action_id,
          observation_id: observation.observation_id,
          action_type: pending.action.type,
        },
      });
      changes.push(edge);
    }
    const session = this.directory.session();
    if (firstVerification && session) {
      session.data.novelty += 1;
      session.data.sweep_done = false;
      changes.push(session);
    }
    this.directory.save(changes);
  }
}
