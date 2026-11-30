export const RunStatus = {
  Queued: 'queued',
  Running: 'running',
  Blocked: 'blocked',
  Failed: 'failed',
  Succeeded: 'succeeded',
  Cancelled: 'cancelled',
} as const;

export const terminalRunStatuses = new Set<string>([
  RunStatus.Succeeded, RunStatus.Failed, RunStatus.Cancelled,
]);

export const settledRunStatuses = new Set<string>([...terminalRunStatuses, RunStatus.Blocked]);

export const RunEvent = {
  Created: 'run.created',
  State: 'run.state',
  CancelRequested: 'run.cancel_requested',
  ReportRequested: 'report.requested',
} as const;

export const ActionStatus = {
  Prepared: 'prepared',
  Unknown: 'unknown',
  Executed: 'executed',
  Rejected: 'rejected',
  Verified: 'verified',
  Reconciled: 'reconciled',
} as const;

export const unresolvedActionStatuses: readonly string[] = [
  ActionStatus.Prepared, ActionStatus.Unknown, ActionStatus.Executed,
];
