import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  canManageSharedResource,
  type SharedResourceOwnerRecord,
} from '@/lib/shared-resources/shared-resource-auth';
import type {
  SharedSkillDetail,
  SharedSkillPublicShareInfo,
  SharedSkillSummary,
  SkillShareOwner,
  SkillShareScope,
} from '@canopy/protocol/skills';
import { skillSharePath } from '@canopy/protocol/skills';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import { requiredPipelinePackageClientVersion } from '@canopy/protocol/pipelines';
import type { Prisma } from '../../../generated/client';

export type {
  CreateSharedSkillRequest,
  DeleteSharedSkillRequest,
  ListSharedSkillsRequest,
  ListSharedSkillsResponse,
  SharedSkillDetail,
  SharedSkillPublicShareInfo,
  SharedSkillSummary,
  SkillShareOwner,
  SkillShareScope,
  UpdateSharedSkillRequest,
} from '@canopy/protocol/skills';

export const CUSTOM_SKILL_INCLUDE = {
  createdByUser: {
    select: {
      externalId: true,
      name: true,
      email: true,
    },
  },
  ownerUser: {
    select: {
      externalId: true,
      name: true,
    },
  },
  ownerOrganizationTeam: {
    select: {
      externalId: true,
      name: true,
      organizationId: true,
      organization: {
        select: {
          externalId: true,
          name: true,
        },
      },
    },
  },
  ownerOrganization: {
    select: {
      externalId: true,
      name: true,
    },
  },
  publicShare: {
    select: {
      externalId: true,
      pinnedContentHash: true,
      createdAt: true,
      updatedAt: true,
    },
  },
  savedFromSkill: {
    select: {
      externalId: true,
      name: true,
      createdByUser: {
        select: {
          name: true,
        },
      },
    },
  },
  packageLink: {
    select: {
      // `packageId` is what the public-share pin copies; the nested package
      // is what the detail DTO summarizes.
      packageId: true,
      package: {
        select: {
          digest: true,
          manifest: true,
        },
      },
    },
  },
} as const;

export type CustomSkillRecord = Prisma.CustomSkillGetPayload<{
  include: typeof CUSTOM_SKILL_INCLUDE;
}> &
  SharedResourceOwnerRecord;

export function toSkillShareScope(
  skill: Pick<CustomSkillRecord, 'ownerType'>,
): SkillShareScope {
  switch (skill.ownerType ?? 'USER') {
    case 'USER':
      return 'private';
    case 'TEAM':
      return 'team';
    case 'ORGANIZATION':
      return 'organization';
  }
}

export function toSkillOwnerApi(
  skill: Pick<
    CustomSkillRecord,
    | 'ownerType'
    | 'ownerUser'
    | 'createdByUser'
    | 'ownerOrganizationTeam'
    | 'ownerOrganization'
  >,
): SkillShareOwner {
  switch (skill.ownerType ?? 'USER') {
    case 'USER': {
      const ownerUser = skill.ownerUser ?? skill.createdByUser;
      return {
        type: 'user',
        id: ownerUser.externalId,
        name: ownerUser.name,
      };
    }
    case 'TEAM':
      if (!skill.ownerOrganizationTeam) {
        throw new Error('Team-owned skill is missing owner team');
      }
      if (!skill.ownerOrganizationTeam.organization) {
        throw new Error('Team-owned skill is missing owner organization');
      }
      return {
        type: 'team',
        id: skill.ownerOrganizationTeam.externalId,
        name: skill.ownerOrganizationTeam.name,
        organization: {
          id: skill.ownerOrganizationTeam.organization.externalId,
          name: skill.ownerOrganizationTeam.organization.name,
        },
      };
    case 'ORGANIZATION':
      if (!skill.ownerOrganization) {
        throw new Error(
          'Organization-owned skill is missing owner organization',
        );
      }
      return {
        type: 'organization',
        id: skill.ownerOrganization.externalId,
        name: skill.ownerOrganization.name,
      };
  }
}

export function toSharedSkillSummary(
  skill: CustomSkillRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): SharedSkillSummary {
  const publicShare: SharedSkillPublicShareInfo | null = skill.publicShare
    ? {
        externalId: skill.publicShare.externalId,
        pinnedContentHash: skill.publicShare.pinnedContentHash,
        upToDate: skill.publicShare.pinnedContentHash === skill.contentHash,
        sharePath: skillSharePath(skill.externalId),
        createdAt: skill.publicShare.createdAt.toISOString(),
        updatedAt: skill.publicShare.updatedAt.toISOString(),
      }
    : null;

  return {
    id: skill.externalId,
    name: skill.name,
    description: skill.description,
    contentHash: skill.contentHash,
    shareScope: toSkillShareScope(skill),
    owner: toSkillOwnerApi(skill),
    createdBy: {
      id: skill.createdByUser.externalId,
      name: skill.createdByUser.name,
      email: skill.createdByUser.email ?? null,
    },
    createdAt: skill.createdAt.toISOString(),
    updatedAt: skill.updatedAt.toISOString(),
    canUpdate: canManageSharedResource(currentUser, skill, accessMode),
    canDelete: canManageSharedResource(currentUser, skill, accessMode),
    publicShare,
    savedFrom: skill.savedFromSkill
      ? {
          id: skill.savedFromSkill.externalId,
          name: skill.savedFromSkill.name,
          createdByName: skill.savedFromSkill.createdByUser.name,
        }
      : null,
  };
}

export interface SharedSkillDetailOptions {
  /**
   * Package client version the caller declared, when this response crosses the
   * wire. A caller that cannot read every field of the manifest is served the
   * definition-only projection instead: a new share degrades on an old client,
   * it never errors.
   *
   * `undefined` means no wire negotiation applies (server-rendered pages and
   * other in-process callers), so the package is included as-is. A route that
   * serves a desktop client must pass this — see the v1 skill routes.
   */
  clientPackageVersion?: number | null;
}

export function toSharedSkillDetail(
  skill: CustomSkillRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
  options: SharedSkillDetailOptions = {},
): SharedSkillDetail {
  const summary = toPipelinePackageSummary(skill.packageLink);
  const readable =
    options.clientPackageVersion === undefined ||
    (options.clientPackageVersion !== null &&
      options.clientPackageVersion >=
        requiredPipelinePackageClientVersion(
          skill.packageLink?.package?.manifest,
        ));
  const includePackage = summary !== undefined && readable;
  return {
    ...toSharedSkillSummary(skill, currentUser, accessMode),
    rawSkill: skill.rawSkill,
    distributionMode: includePackage ? 'package' : 'definition_only',
    ...(includePackage ? { package: summary } : {}),
  };
}
