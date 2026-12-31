import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import type { PairedPrRefresh } from '../../githubStore';

export type PairedPullRequestRefresher = (
  scope: { readonly projectId: string; readonly worktreeId: string },
  refresh: PairedPrRefresh,
) => Promise<boolean>;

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

export function setPairedPrStatusDelivery(
  next: ((push: PairedPrStatusPush) => void) | null,
): void {
  delivery = next;
}

export function deliverPairedPrStatusPush(push: PairedPrStatusPush): void {
  delivery?.(push);
}
