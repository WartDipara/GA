import type { ContractMap } from '@game-automation/contracts';
import { sha256 } from '../utilities/hashing.js';

export type Record = ContractMap['exploration-record'];
export type Page = Extract<Record, { kind: 'page' }>;
export type Element = Extract<Record, { kind: 'element' }>;
export type Locator = Extract<Record, { kind: 'locator' }>;
export type Edge = Extract<Record, { kind: 'edge' }>;
export type Scroll = Extract<Record, { kind: 'scroll' }>;
export type Session = Extract<Record, { kind: 'session' }>;
export type Inventory = ContractMap['exploration-view'];

export const catalogStatus = {
  Active: 'active',
  Candidate: 'candidate',
  ExternalSkipped: 'external_skipped',
  InProgress: 'in_progress',
  Invalidated: 'invalidated',
  Limited: 'limited',
  Locked: 'locked',
  Pending: 'pending',
  Prohibited: 'prohibited',
  Scanned: 'scanned',
  Stale: 'stale',
  Unknown: 'unknown',
  Verified: 'verified',
} as const;

export function signature(value: unknown): string {
  return sha256(JSON.stringify(value));
}
