import type { WorkspaceDriftSummary } from '../types';

/** One worktree's drift read: its summary, or `null` when the read failed. */
export interface WorkspaceDriftRead {
  readonly key: string;
  readonly summary: WorkspaceDriftSummary | null;
}

/**
 * The sidebar's drift map after a refresh (CAN-9910). A failed read (a
 * refused, timed-out or unreachable daemon) is not "no drift": the worktree
 * keeps the summary it had, and one with none stays unknown (no entry), so a
 * failure never clears a drift warning.
 */
export function mergeWorkspaceDriftReads(
  previous: Readonly<Record<string, WorkspaceDriftSummary>>,
  reads: readonly WorkspaceDriftRead[],
): Record<string, WorkspaceDriftSummary> {
  const next: Record<string, WorkspaceDriftSummary> = {};
  for (const { key, summary } of reads) {
    const known = summary ?? previous[key];
    if (known) next[key] = known;
  }
  return next;
}
