'use client';

import {
  selectSettingsBootstrap,
  useOptionalSettingsStore,
} from '@canopy/app-state/settings';
import type {
  OrganizationRole,
  OrganizationSettingsSubtab,
  SettingsOrganizationBootstrap,
  SettingsOrganizationMembership,
} from '@canopy/protocol/settings';
import { visibleOrganizationSettingsSubtabs } from '@canopy/protocol/settings/organization-permissions';
import { resolveOrganizationSettingsSubtab } from '../../navigation/organization-nav-items';
import { organizationSettingsSubtabsFromBootstrap } from '../../navigation/settings-nav-bootstrap';

export function useBootstrapOrganization(
  organizationId: string,
): SettingsOrganizationBootstrap | null {
  const organization = useOptionalSettingsStore(
    (state) => selectSettingsBootstrap(state, organizationId).data,
  )?.organization;
  return organization?.id === organizationId ? organization : null;
}

const NO_MEMBERSHIPS: readonly SettingsOrganizationMembership[] = [];

export function useOrganizationMemberships(
  organizationId: string,
): readonly SettingsOrganizationMembership[] {
  const own = useOptionalSettingsStore(
    (state) => selectSettingsBootstrap(state, organizationId).data,
  );
  const account = useOptionalSettingsStore(
    (state) => selectSettingsBootstrap(state, null).data,
  );
  return (own ?? account)?.organizations ?? NO_MEMBERSHIPS;
}

export interface OrganizationSettingsViewer {
  readonly subtab: OrganizationSettingsSubtab;
  readonly role: OrganizationRole;
  readonly isPersonal: boolean;
}

export function useOrganizationSettingsViewer(
  organizationId: string,
  requested: OrganizationSettingsSubtab | null,
): OrganizationSettingsViewer {
  const organization = useBootstrapOrganization(organizationId);
  const detail = useOptionalSettingsStore(
    (state) => state.organizationDetails[organizationId],
  );
  const membership = useOrganizationMemberships(organizationId).find(
    (candidate) => candidate.id === organizationId,
  );
  const role =
    organization?.viewerRole ??
    detail?.viewerRole ??
    membership?.role ??
    'ADMIN';
  const isPersonal =
    organization?.isPersonal ??
    detail?.isPersonal ??
    membership?.isPersonal ??
    false;
  const visible =
    organization === null
      ? visibleOrganizationSettingsSubtabs({
          aiGatewayEnabled: true,
          viewerRole: role,
          lapsed: false,
          billingEnabled: true,
          canViewUsageStats: true,
          externalAgentsPolicy: false,
          personal: isPersonal,
        })
      : organizationSettingsSubtabsFromBootstrap(organization);
  return {
    subtab:
      resolveOrganizationSettingsSubtab(requested, visible) ??
      requested ??
      'general',
    role,
    isPersonal,
  };
}
