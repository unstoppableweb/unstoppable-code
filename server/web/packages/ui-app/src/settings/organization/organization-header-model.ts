'use client';

import { useMemo } from 'react';
import { useOptionalSettingsStore } from '@canopy/app-state/settings';
import type {
  OrganizationDetail,
  OrganizationRole,
  SettingsOrganizationMembership,
} from '@canopy/protocol/settings';
import { useOrganizationMemberships } from './settings/organization-settings-viewer';

export interface OrganizationHeaderModel {
  readonly id: string;
  readonly name: string;
  readonly logoUrl: string | null;
  readonly viewerRole: OrganizationRole;
  readonly isPersonal: boolean;
}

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
