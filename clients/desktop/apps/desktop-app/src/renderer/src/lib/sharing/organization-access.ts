import {
  buildShareOrganizationAccess,
  type ShareOrganizationAccess,
} from '@canopy/protocol/sharing';
import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';

export function desktopOrganizationAccess(
  account: Pick<
    CanopyCloudAccountPublicState,
    'organizations' | 'orgBillingStates'
  >,
): ShareOrganizationAccess[] | undefined {
  if (
    account.organizations === undefined &&
    account.orgBillingStates === undefined
  ) {
    return undefined;
  }
  return buildShareOrganizationAccess(
    account.organizations ?? [],
    account.orgBillingStates ?? [],
  );
}
