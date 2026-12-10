'use client';

import { useMemo } from 'react';
import { useOptionalSettingsStore } from '@canopy/app-state/settings';
import type {
  OrganizationDetail,
  OrganizationRole,
  SettingsOrganizationMembership,
} from '@canopy/protocol/settings';
import { useOrganizationMemberships } from './settings/organization-settings-viewer';

/** What the header shows for an organization, from the best source known. */
export interface OrganizationHeaderModel {
  readonly id: string;
  readonly name: string;
  readonly logoUrl: string | null;
  readonly viewerRole: OrganizationRole;
  readonly isPersonal: boolean;
}

/**
 * What is known about an organization: from its detail when known (a tab
 * loaded it, or a change updated it), otherwise from the bootstrap
 * membership, otherwise `null`.
 */
export function organizationHeaderModel(
  organizationId: string,
  detail: OrganizationDetail | null,
  memberships: readonly SettingsOrganizationMembership[],
): OrganizationHeaderModel | null {
  if (detail !== null && detail.id === organizationId)
    return {
      id: detail.id,
      name: detail.name,
      logoUrl: detail.logoUrl,
      viewerRole: detail.viewerRole,
      isPersonal: detail.isPersonal === true,
    };
  const membership = memberships.find(
    (candidate) => candidate.id === organizationId,
  );
  if (membership === undefined) return null;
  return {
    id: membership.id,
    name: membership.name,
    logoUrl: membership.logoUrl ?? null,
    viewerRole: membership.role,
    isPersonal: membership.isPersonal,
  };
}

/**
 * The header model from the settings store's caches: the last detail any tab
 * loaded, else the bootstrap membership. Without a store (web), `null`.
 */
export function useOrganizationHeaderModel(
  organizationId: string,
): OrganizationHeaderModel | null {
  const detail = useOptionalSettingsStore(
    (state) => state.organizationDetails[organizationId],
  );
  const memberships = useOrganizationMemberships(organizationId);
  return useMemo(
    () => organizationHeaderModel(organizationId, detail ?? null, memberships),
    [organizationId, detail, memberships],
  );
}
