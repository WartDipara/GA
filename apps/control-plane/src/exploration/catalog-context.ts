import { decode, text } from '@game-automation/contracts';
import { parsed } from '../utilities/values.js';
import type { CatalogDirectory } from './catalog-directory.js';
import { catalogStatus, type Page } from './catalog-records.js';
import { destination } from './frontier.js';

const frontierSampleLimit = 30;
const knownPageLimit = 12;

export class CatalogContext {
  constructor(private readonly directory: CatalogDirectory) {}

  // Build the lead's bounded read model from page previews and a small frontier sample.
  build(): object {
    const session = this.directory.session();
    const current = session?.data.page_id;
    const page = this.directory.get('page', current);
    const neighbors = current ? this.directory.neighborhood.nearby(current) : [];
    const repository = this.directory.runtime.store.exploration;
    const elements = current ? this.directory.neighborhood.preview(current) : [];
    const frontier = repository.list(this.directory.key, 'element', { statuses: [catalogStatus.Pending], limit: frontierSampleLimit });
    const next = destination(this.directory);
    const feedbackRow = this.directory.runtime.store.eventRecords.latestExplorationRejection(this.directory.key);
    const feedback = feedbackRow ? decode('trace', parsed(feedbackRow['data'])) : null;
    const related = new Set([
      current, session?.data.root_page, next?.expectedPage, ...neighbors,
      ...frontier.map((element) => element.parent_id),
    ]);
    const knownPages: Page[] = [];
    for (const id of related) {
      const known = this.directory.get('page', id);
      if (known) knownPages.push(known);
      if (knownPages.length === knownPageLimit) break;
    }
    const result = {
      current_page: page
        ? {
            id: page.id,
            page_key: this.semanticKey(page),
            label: page.data.label,
            variant: page.data.variant,
            layout: page.data.layout,
            anchors: page.data.anchors.map((anchor) => anchor.key),
          }
        : null,
      known_pages: knownPages.map((page) => ({
        id: page.id,
        page_key: this.semanticKey(page),
        label: page.data.label,
        variant: page.data.variant,
      })),
      elements: elements.map((record) => ({
        id: record.id,
        key: record.data.semantic_key,
        label: record.data.label,
        container: record.data.container,
        item: record.data.item,
        kind: record.data.kind,
        status: record.status,
        availability: record.data.availability,
        risk: record.data.risk,
        condition: record.data.condition,
        verification: record.data.verification ?? null,
        verification_issue: record.data.verification_issue ?? '',
      })),
      frontier: frontier.map((record) => ({ id: record.id, page_id: record.parent_id, label: record.data.label })),
      root_page: session?.data.root_page ?? null,
      sweep_done: session?.data.sweep_done ?? false,
      authority: 'Memory is historical evidence; locate targets in the current observation',
      last_rejected_proposal: feedback
        ? {
            event_id: feedback.event_id,
            source_observation_id: feedback.payload['observation_id'],
            dispatched: false,
            reason: feedback.payload['reason'],
            required_correction: feedback.payload['required_correction'],
          }
        : null,
      recommendation: next
        ? {
            element_id: next.element.id,
            key: next.element.data.semantic_key,
            label: next.element.data.label,
            kind: next.element.data.kind,
            container: next.element.data.container,
            item: next.element.data.item,
            expected_page: next.expectedPage,
            navigating: next.navigating,
          }
        : null,
    };
    return result;
  }

  /** Older page records may still have their semantic key in the original planning trace. */
  private semanticKey(page: Page): string | null {
    if (page.data.semantic_key) return page.data.semantic_key;
    const taskId = text(this.directory.runtime.store.run(this.directory.runtime.runId)['task_id']);
    const row = this.directory.runtime.store.eventRecords.latestDecision(taskId, page.data.observation_id);
    const event = row ? decode('trace', parsed(row['data'])) : null;
    const view = event?.payload['exploration'];
    const key = view ? decode('exploration-view', view).page_key : null;
    return key;
  }
}
