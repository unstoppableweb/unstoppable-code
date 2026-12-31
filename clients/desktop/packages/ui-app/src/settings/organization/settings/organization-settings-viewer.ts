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

/**
 * What the settings store already knows about the viewer of an organization's
 * Settings, for the parts that draw before its page loads: the tab
 * placeholder's title and the route skeleton's cards. Light, so the route
 * skeleton can import it.
 */

/** The bootstrap's organization for this id, from the settings store. */
export function useBootstrapOrganization(
  organizationId: string,
): SettingsOrganizationBootstrap | null {
  const organization = useOptionalSettingsStore(
    (state) => selectSettingsBootstrap(state, organizationId).data,
  )?.organization;
  return organization?.id === organizationId ? organization : null;
}

const NO_MEMBERSHIPS: readonly SettingsOrganizationMembership[] = [];

/**
 * The viewer's memberships: from this organization's bootstrap, else the
 * account's. Without a store (web), none.
 */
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
  /** The Settings page the request opens. */
  readonly subtab: OrganizationSettingsSubtab;
  readonly role: OrganizationRole;
  readonly isPersonal: boolean;
}

/**
 * The page a Settings request opens and who is asking, as the loaded page
 * will resolve them: a bare or hidden `?tab=` opens the viewer's first page.
 * Reads the organization's bootstrap; without it, a cached detail or the
 * account bootstrap's membership gives the role and Personal flag.
 */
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
  // With nothing cached at all, the usual viewer of these pages.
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
      ? // Without the bootstrap's page flags, assume each page is on: the
        // role still picks the first page, and a requested page stays.
        visibleOrganizationSettingsSubtabs({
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
