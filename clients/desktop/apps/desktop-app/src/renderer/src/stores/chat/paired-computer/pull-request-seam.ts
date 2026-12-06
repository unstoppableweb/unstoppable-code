import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import type { PairedPrRefresh } from '../../githubStore';

/**
 * A paired task's pull request (CAN-7778) passes between the paired backend
 * and the GitHub store through this seam rather than an import: the GitHub
 * store reaches the chat store, which already imports the paired backend.
 * Importing githubStore from paired-computer/index.ts instead fails at
 * startup with a TDZ error; the local guard is
 * paired-computer/__scratch__/paired-computer-import-order.scratch.test.ts
 * (not in CI: the golden budget is full).
 */

/** Asks a paired task's computer for its pull request; false when unsent. */
export type PairedPullRequestRefresher = (
  scope: { readonly projectId: string; readonly worktreeId: string },
  refresh: PairedPrRefresh,
) => Promise<boolean>;

/** A paired task's pushed pull request status, already validated. */
export interface PairedPrStatusPush {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly status: WorktreePrStatus | null;
}

let refresher: PairedPullRequestRefresher | null = null;
let delivery: ((push: PairedPrStatusPush) => void) | null = null;

export function setPairedPullRequestRefresher(
  next: PairedPullRequestRefresher | null,
): void {
  refresher = next;
}

export function pairedPullRequestRefresher(): PairedPullRequestRefresher | null {
  return refresher;
}

/** Where its pushes land; the GitHub store registers on load. */
export function setPairedPrStatusDelivery(
  next: ((push: PairedPrStatusPush) => void) | null,
): void {
  delivery = next;
}

export function deliverPairedPrStatusPush(push: PairedPrStatusPush): void {
  delivery?.(push);
}
