import type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
} from '@canopy/protocol/pipelines';
import type { OrganizationRole } from '@/lib/teams/types';

export type OrganizationApiItem = CanopyOrganizationSummary;
export type OrganizationTeamApiItem = CanopyTeamSummary;

export function toOrganizationApiItem(
  organization: {
    externalId: string;
    name: string;
    createdAt: Date;
    updatedAt: Date;
    automaticPersonalProjectConversionExcluded?: boolean;
    branding?: { logoUrl: string | null } | null;
    config?: { allowExternalContainerSharing: boolean } | null;
  },
  role?: OrganizationRole | null,
): OrganizationApiItem {
  return {
    id: organization.externalId,
    name: organization.name,
    ...(organization.automaticPersonalProjectConversionExcluded === undefined
      ? {}
      : {
          automaticPersonalProjectConversionExcluded:
            organization.automaticPersonalProjectConversionExcluded,
        }),
    ...(role ? { role } : {}),
    ...(typeof organization.branding?.logoUrl === 'string' &&
    organization.branding.logoUrl.length > 0
      ? { logoUrl: organization.branding.logoUrl }
      : {}),
    ...('config' in organization
      ? {
          allowExternalContainerSharing:
            organization.config?.allowExternalContainerSharing === true,
        }
      : {}),
    createdAt: organization.createdAt.toISOString(),
    updatedAt: organization.updatedAt.toISOString(),
  };
}

export function toOrganizationTeamApiItem(team: {
  externalId: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
  organization: {
    externalId: string;
    name: string;
    createdAt: Date;
    updatedAt: Date;
  };
}): OrganizationTeamApiItem {
  return {
    id: team.externalId,
    name: team.name,
    organization: toOrganizationApiItem(team.organization),
    createdAt: team.createdAt.toISOString(),
    updatedAt: team.updatedAt.toISOString(),
  };
}
