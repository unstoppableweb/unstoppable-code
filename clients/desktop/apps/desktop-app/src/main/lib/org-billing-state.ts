import type { CanopyOrgBillingState } from '@canopy/protocol/canopy-server';
import {
  isOrgTeamsLapsed,
  lapsedOrgNames,
} from '@canopy/desktop-shared/lib/org-billing-state-parsing';
import { loadCanopyCloudAccount } from './canopy-cloud-account-store';

export async function loadStoredOrgBillingStates(): Promise<
  CanopyOrgBillingState[]
> {
  try {
    return (await loadCanopyCloudAccount())?.orgBillingStates ?? [];
  } catch {
    return [];
  }
}

export async function isOrganizationTeamsLapsed(
  organizationId: string,
): Promise<boolean> {
  return isOrgTeamsLapsed(await loadStoredOrgBillingStates(), organizationId);
}

export async function resolveLapsedOrganizationNames(
  organizationIds: readonly string[],
): Promise<string[]> {
  return lapsedOrgNames(await loadStoredOrgBillingStates(), organizationIds);
}
