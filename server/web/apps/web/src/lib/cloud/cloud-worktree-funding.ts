// ---------------------------------------------------------------------------
// Cloud worktrees: the paid boundary before billed compute (REG-3022 C6,
// rulings R73 and R75). Server-only.
//
// A user request that mints a worktree sandbox (a new worktree, a
// provisioning retry, a rebuild and its retry) or wakes one (an archive's
// wake consent, the wake choice, a waking verification) checks the work owner
// and then the spendable balance, in that order, exactly as the Cowork
// eager mint does (`cloud-service.ts`). The callers run it after the
// refusals that cost nothing and before any GitHub read, claim or Core call.
// A replay of admitted work, a cancel and the sweep never call it.
// ---------------------------------------------------------------------------

import type { WorkspaceOwnerOrganizationRef } from '@/lib/work-owner/verified-work-owner';
import { assertCloudFunding } from './cloud-funding-policy';
import { assertCloudWorkOwner } from './cloud-work-owner';

/**
 * Refuses billed worktree compute the caller cannot fund: a work owner they
 * no longer belong to (`WorkOwnerRefusedError`), then an empty personal
 * wallet and owner pool (`CloudBillingError`).
 */
export async function assertWorktreeComputeFundable(
  userId: number,
  ownerOrganization: WorkspaceOwnerOrganizationRef | null,
): Promise<void> {
  await assertCloudWorkOwner(userId, ownerOrganization);
  await assertCloudFunding({
    userId,
    ownerOrganization,
    need: { kind: 'compute' },
  });
}
