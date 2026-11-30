import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import type { Facts, Observation } from '../gameplay/types.js';
import { uid } from '../utilities/values.js';
import type { CatalogDirectory } from './catalog-directory.js';
import { catalogStatus, signature, type Element, type Inventory, type Locator, type Page, type Record, type Session } from './catalog-records.js';

const enabledAvailability = 'enabled';
const prohibitedRisks = new Set(['real_payment', 'account_delete', 'unknown']);

type Candidate = Inventory['elements'][number];

function normalizedName(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

/** Converts one authenticated observation into catalog records. */
export class InventoryIngest {
  constructor(private readonly directory: CatalogDirectory) {}

  ingest(view: Inventory, observation: Observation, facts: Facts): Page | null {
    if (!view.authenticated || view.kind === 'external') return null;
    if (!view.inventory_complete && !view.elements.length) return null;
    const { runtime, key: workspace } = this.directory;
    const key = signature([normalizedName(view.page_key), normalizedName(view.variant)]);
    const previous = runtime.store.exploration.list(workspace, 'page', { key, limit: 1 })[0];
    const page: Page = {
      kind: 'page',
      id: previous?.id ?? uid('page'),
      parent_id: null,
      status: view.inventory_complete ? catalogStatus.Scanned : catalogStatus.Pending,
      data: {
        key,
        semantic_key: view.page_key,
        label: view.label,
        variant: view.variant,
        layout: view.layout,
        kind: view.kind,
        authenticated: true,
        root: previous?.data.root === true || view.is_root,
        scan_complete: view.inventory_complete,
        observation_id: observation.observation_id,
        anchors: view.anchors,
        recheck: false,
        motion_samples: (previous?.data.motion_samples ?? 0) + 1,
        noise_regions: [],
      },
    };
    // Keep page, target and session changes together so readers never see a partial inventory.
    const changes: Record[] = [page];
    let novelty = previous ? 0 : 1;
    const display = observation.runtime.focused_display;
    if (!display) throw new FrameworkError(ErrorCode.STALE_OBSERVATION);
    const layout = signature([
      view.layout, display.display_id, display.rotation_degrees, display.width, display.height,
    ]);
    const seen = new Set<string>();
    const elements = new Map(this.directory.elements(page.id).map((element) => [element.data.key, element]));
    const sealed = [...elements.values()].filter(
      (element) => element.data.kind === 'scroll' && this.directory.get('scroll', element.id)?.status === catalogStatus.Limited,
    );
    for (const candidate of view.elements) {
      const [left, top, right, bottom] = candidate.bounds;
      if (!(left < right && top < bottom && right <= display.width && bottom <= display.height))
        throw new FrameworkError(ErrorCode.AI_OUTPUT_INVALID, 'Invalid exploration target bounds');
      const targetKey = signature([
        page.id,
        normalizedName(candidate.container),
        normalizedName(candidate.item),
        normalizedName(candidate.key),
        candidate.kind,
      ]);
      if (seen.has(targetKey))
        throw new FrameworkError(
          ErrorCode.AI_OUTPUT_INVALID,
          'Duplicate exploration item identity',
        );
      seen.add(targetKey);
      const known = elements.get(targetKey);
      const status = this.elementStatus(candidate, known, sealed);
      if (!known || (status === catalogStatus.Pending && known.status !== catalogStatus.Pending)) novelty += 1;
      const element: Element = {
        kind: 'element',
        id: known?.id ?? uid('element'),
        parent_id: page.id,
        status,
        data: {
          ...candidate,
          key: targetKey,
          page_id: page.id,
          observation_id: observation.observation_id,
          semantic_key: candidate.key,
          locator_id: known?.data.locator_id ?? null,
          attempts: known?.data.attempts ?? 0,
          action_id: known?.data.action_id ?? null,
          child_page: known?.data.child_page ?? null,
          ever_verified: known?.data.ever_verified ?? known?.status === catalogStatus.Verified,
          verification: known?.data.verification ?? null,
          verification_issue: known?.data.verification_issue ?? '',
          ...(known?.data.supervision ? { supervision: known.data.supervision } : {}),
        },
      };
      const locator = this.newLocator(element, view, observation, layout);
      if (locator) {
        element.data.locator_id = locator.id;
        changes.push(locator);
      }
      changes.push(element);
    }
    page.data.noise_regions = this.noiseRegions(view, facts, previous?.data.noise_regions);
    const priorSession = this.directory.session();
    const session: Session = {
      kind: 'session',
      id: 'current',
      parent_id: null,
      status: catalogStatus.Active,
      data: {
        ...priorSession?.data,
        page_id: page.id,
        root_page: priorSession?.data.root_page ?? (view.is_root ? page.id : null),
        observation_id: observation.observation_id,
        identity_key: signature(runtime.progress.data.identity),
        sweep_done: novelty ? false : (priorSession?.data.sweep_done ?? false),
        novelty: (priorSession?.data.novelty ?? 0) + novelty,
      },
    };
    changes.push(session);
    this.directory.save(changes);
    return page;
  }

  private elementStatus(candidate: Candidate, known: Element | undefined, sealed: Element[]): Element['status'] {
    const prior = known?.status ?? catalogStatus.Pending;
    const [left, top, right, bottom] = candidate.bounds;
    const sealedRegion = sealed.some(({ data }) =>
      left >= data.bounds[0] && top >= data.bounds[1] &&
      right <= data.bounds[2] && bottom <= data.bounds[3],
    );
    if (prior === catalogStatus.Limited || prior === catalogStatus.ExternalSkipped) return prior;
    if (sealedRegion && prior === catalogStatus.Pending) return catalogStatus.Limited;
    if (candidate.availability !== enabledAvailability) return catalogStatus.Locked;
    if (prohibitedRisks.has(candidate.risk)) return catalogStatus.Prohibited;
    if (prior === catalogStatus.Locked) return catalogStatus.Pending;
    return prior;
  }

  /** Open a new locator when layout changes, since the old image no longer proves the tap position. */
  private newLocator(element: Element, view: Inventory, observation: Observation, layout: string): Locator | null {
    const prior = this.directory.get('locator', element.data.locator_id);
    if (prior?.data.active && prior.data.layout === layout) return null;
    const locator: Locator = {
      kind: 'locator',
      id: uid('locator'),
      parent_id: element.id,
      status: catalogStatus.Candidate,
      data: {
        element_id: element.id,
        page_id: element.data.page_id,
        layout,
        observation_id: observation.observation_id,
        source_run: this.directory.runtime.runId,
        image_ref: observation.evidence_ref,
        bounds: element.data.bounds,
        anchors: view.anchors,
        active: true,
        verified: false,
        viewport: view.viewport_key ?? '',
      },
    };
    return locator;
  }

  /** Keep recurring motion out of page matching, but never mask a region that covers a target. */
  private noiseRegions(
    view: Inventory, facts: Facts, previous: Page['data']['noise_regions'],
  ): NonNullable<Page['data']['noise_regions']> {
    const regions = (facts.motion_regions ?? []).filter((box) => {
      const recurrent = !previous ||
        previous.some((prior) => prior.every((value, index) => value === box[index]));
      const overTarget = view.elements.some(({ bounds }) =>
        box[0] < bounds[2] && box[2] > bounds[0] && box[1] < bounds[3] && box[3] > bounds[1],
      );
      return recurrent && !overTarget;
    });
    return regions;
  }
}
