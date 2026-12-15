import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  canManageSharedResource,
  type SharedResourceOwnerRecord,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  CUSTOM_SKILL_INCLUDE,
  toSharedSkillDetail,
} from '@/lib/skills/skill-api';
import {
  hashRawCollection,
  rawCollectionWithCurrentSkills,
  sameCollectionPluginPins,
  storedCollectionPluginPins,
} from '@/lib/collections/collection-parser';
import type {
  CollectionShareOwner,
  CollectionShareScope,
  SharedCollectionDetail,
  SharedCollectionDocument,
  SharedCollectionSummary,
  SharedCollectionPublicShareInfo,
} from '@canopy/protocol/collections';
import { collectionSharePath } from '@canopy/protocol/collections';
import type { Prisma } from '../../../generated/client';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import { requiredPipelinePackageClientVersion } from '@canopy/protocol/pipelines';

export type {
  CollectionShareOwner,
  CollectionShareScope,
  CreateSharedCollectionRequest,
  DeleteSharedCollectionRequest,
  ListSharedCollectionsRequest,
  ListSharedCollectionsResponse,
  SharedCollectionDetail,
  SharedCollectionDocument,
  SharedCollectionSummary,
  UpdateSharedCollectionRequest,
} from '@canopy/protocol/collections';

export const SKILL_COLLECTION_INCLUDE = {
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
      // CAN-10044 rule C5: a refreshed pin reads as a stale link.
      pinnedReviewedPins: true,
      createdAt: true,
      updatedAt: true,
    },
  },
  // What public link freshness compares; the detail include loads full rows.
  customSkillLinks: {
    select: {
      customSkill: {
        select: { externalId: true, name: true, contentHash: true },
      },
    },
  },
} as const;

export const SKILL_COLLECTION_DETAIL_INCLUDE = {
  ...SKILL_COLLECTION_INCLUDE,
  customSkillLinks: {
    include: {
      customSkill: {
        include: CUSTOM_SKILL_INCLUDE,
      },
    },
  },
  packageLink: {
    select: {
      packageId: true,
      package: { select: { digest: true, manifest: true } },
    },
  },
} as const;

export type SkillCollectionSummaryRecord = Prisma.SkillCollectionGetPayload<{
  include: typeof SKILL_COLLECTION_INCLUDE;
}> &
  SharedResourceOwnerRecord;

export type SkillCollectionDetailRecord = Prisma.SkillCollectionGetPayload<{
  include: typeof SKILL_COLLECTION_DETAIL_INCLUDE;
}> &
  SharedResourceOwnerRecord;

export type SkillCollectionRecord =
  | SkillCollectionSummaryRecord
  | SkillCollectionDetailRecord;

export function toCollectionShareScope(
  collection: Pick<SkillCollectionRecord, 'ownerType'>,
): CollectionShareScope {
  switch (collection.ownerType ?? 'USER') {
    case 'USER':
      return 'private';
    case 'TEAM':
      return 'team';
    case 'ORGANIZATION':
      return 'organization';
  }
}

export function toCollectionOwnerApi(
  collection: Pick<
    SkillCollectionRecord,
    | 'ownerType'
    | 'ownerUser'
    | 'createdByUser'
    | 'ownerOrganizationTeam'
    | 'ownerOrganization'
  >,
): CollectionShareOwner {
  switch (collection.ownerType ?? 'USER') {
    case 'USER': {
      const ownerUser = collection.ownerUser ?? collection.createdByUser;
      return {
        type: 'user',
        id: ownerUser.externalId,
        name: ownerUser.name,
      };
    }
    case 'TEAM':
      if (!collection.ownerOrganizationTeam) {
        throw new Error('Team-owned Collection is missing owner team');
      }
      if (!collection.ownerOrganizationTeam.organization) {
        throw new Error('Team-owned collection is missing owner organization');
      }
      return {
        type: 'team',
        id: collection.ownerOrganizationTeam.externalId,
        name: collection.ownerOrganizationTeam.name,
        organization: {
          id: collection.ownerOrganizationTeam.organization.externalId,
          name: collection.ownerOrganizationTeam.organization.name,
        },
      };
    case 'ORGANIZATION':
      if (!collection.ownerOrganization) {
        throw new Error(
          'Organization-owned Collection is missing owner organization',
        );
      }
      return {
        type: 'organization',
        id: collection.ownerOrganization.externalId,
        name: collection.ownerOrganization.name,
      };
  }
}

export function toSharedCollectionSummary(
  collection: SkillCollectionRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): SharedCollectionSummary {
  const publicShare: SharedCollectionPublicShareInfo | null =
    collection.publicShare
      ? {
          externalId: collection.publicShare.externalId,
          pinnedContentHash: collection.publicShare.pinnedContentHash,
          // Compared against the document publication would pin now, so a
          // skill edited since the last publish reads as a stale link.
          upToDate:
            collection.publicShare.pinnedContentHash ===
              hashRawCollection(
                rawCollectionWithCurrentSkills(
                  collection.rawCollection,
                  (collection.customSkillLinks ?? []).map(
                    (link) => link.customSkill,
                  ),
                ),
              ) &&
            // CAN-10044 rule C5: same content, so the row's members check
            // both pin sets; the link's are keyed to its own hash.
            sameCollectionPluginPins(
              storedCollectionPluginPins(
                collection.reviewedPins,
                collection.rawCollection,
              ),
              storedCollectionPluginPins(
                collection.publicShare.pinnedReviewedPins,
                collection.rawCollection,
                collection.publicShare.pinnedContentHash,
              ),
            ),
          sharePath: collectionSharePath(collection.externalId),
          createdAt: collection.publicShare.createdAt.toISOString(),
          updatedAt: collection.publicShare.updatedAt.toISOString(),
        }
      : null;
  return {
    id: collection.externalId,
    name: collection.name,
    description: collection.description,
    contentHash: hashRawCollection(collection.rawCollection),
    itemCounts: {
      skills: collection.skillCount,
      plugins: collection.pluginCount,
      customSkills: collection.customSkillCount,
    },
    shareScope: toCollectionShareScope(collection),
    owner: toCollectionOwnerApi(collection),
    createdBy: {
      id: collection.createdByUser.externalId,
      name: collection.createdByUser.name,
      email: collection.createdByUser.email ?? null,
    },
    createdAt: collection.createdAt.toISOString(),
    updatedAt: collection.updatedAt.toISOString(),
    canUpdate: canManageSharedResource(currentUser, collection, accessMode),
    canDelete: canManageSharedResource(currentUser, collection, accessMode),
    publicShare,
  };
}

export function toSharedCollectionDetail(
  collection: SkillCollectionDetailRecord,
  currentUser: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
  options: { clientPackageVersion?: number | null } = {},
): SharedCollectionDetail {
  const collectionDocument = JSON.parse(
    collection.rawCollection,
  ) as SharedCollectionDocument;

  const packageSummary = toPipelinePackageSummary(collection.packageLink);
  const packageReadable =
    packageSummary !== undefined &&
    options.clientPackageVersion !== null &&
    (options.clientPackageVersion === undefined ||
      options.clientPackageVersion >=
        requiredPipelinePackageClientVersion(
          collection.packageLink?.package.manifest,
        ));
  return {
    ...toSharedCollectionSummary(collection, currentUser, accessMode),
    rawCollection: collection.rawCollection,
    collection: collectionDocument,
    customSkills: (collection.customSkillLinks ?? []).map((link) =>
      toSharedSkillDetail(link.customSkill, currentUser, accessMode),
    ),
    distributionMode: packageReadable ? 'package' : 'definition_only',
    ...(packageReadable ? { package: packageSummary } : {}),
  };
}
