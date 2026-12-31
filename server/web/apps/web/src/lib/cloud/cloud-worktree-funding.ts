import type { WorkspaceOwnerOrganizationRef } from '@/lib/work-owner/verified-work-owner';
import { assertCloudFunding } from './cloud-funding-policy';
import { assertCloudWorkOwner } from './cloud-work-owner';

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
