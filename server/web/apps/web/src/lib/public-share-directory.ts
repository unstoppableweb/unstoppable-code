import {
  agentSharePath,
  automationSharePath,
  collectionSharePath,
  pipelineSharePath,
  pluginSharePath,
  skillSharePath,
  workspaceTemplateSharePath,
  validateSharedWorkspaceTemplateDocument,
} from '@canopy/protocol';
import { listMarketplaceSkills } from '@/lib/plugin-marketplaces/marketplace-skills';
import { prisma } from '@/lib/prisma';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';

import { PUBLIC_SHARE_CATEGORY_PAGE_SIZE } from './public-share-paths';
export {
  PUBLIC_SHARE_DIRECTORY_PATH,
  PUBLIC_SHARE_CATEGORY_PAGE_SIZE,
} from './public-share-paths';
export const PUBLIC_SHARE_LANDING_PREVIEW_SIZE = 10;

export type PublicShareDirectoryKind =
  | 'skill'
  | 'plugin'
  | 'pipeline'
  | 'agent'
  | 'blueprint'
  | 'automation';

export type PublicShareDirectorySort = 'recent' | 'popular';

export interface PublicShareDirectoryItem {
  kind: PublicShareDirectoryKind;
  name: string;
  description: string;
  sharePath: string;
  sharedAt: string;
  authorUsername: string | null;
  viewCount: number;
  installCount: number;
  curated?: boolean;
  externalId?: string;
  contentHash?: string;
  color?: string;
  sourceLabel?: string;
}

export interface PublicShareDirectoryPage {
  items: PublicShareDirectoryItem[];
  hasNextPage: boolean;
  counts: Record<PublicShareDirectoryKind, number>;
}

export interface PublicCollectionShareDirectoryPage {
  items: Array<Omit<PublicShareDirectoryItem, 'kind'> & { kind: 'collection' }>;
  hasNextPage: boolean;
  count: number;
}

function publicUsername(
  profile: { username: string; enabled: boolean } | null | undefined,
): string | null {
  return profile?.enabled ? profile.username : null;
}

const PUBLIC_PROFILE_SELECT = {
  select: { username: true, enabled: true },
} as const;

/** Navigation availability is independent of a filtered directory page. */
export async function getPublicShareAvailability(): Promise<{
  agents: boolean;
  projectTemplates: boolean;
}> {
  const [agents, templates] = await Promise.all([
    prisma.customAgentPublicShare.count({
      where: { agent: LIVE_OWNER_ORGANIZATION_FILTER },
    }),
    prisma.workspaceTemplateShare.count({
      where: { revokedAt: null, audience: 'PUBLIC' },
    }),
  ]);
  return { agents: agents > 0, projectTemplates: templates > 0 };
}

/**
 * Collection directory lane exposed independently until the frontend's mixed
 * Marketplace union adds the Collection card presentation.
 */
export async function listPublicCollectionShareDirectory({
  page = 1,
  query = '',
  sort = 'recent',
}: {
  page?: number;
  query?: string;
  sort?: PublicShareDirectorySort;
} = {}): Promise<PublicCollectionShareDirectoryPage> {
  const normalizedPage =
    Number.isSafeInteger(page) && page > 0 ? Math.floor(page) : 1;
  const skip = (normalizedPage - 1) * PUBLIC_SHARE_CATEGORY_PAGE_SIZE;
  const normalizedQuery = query.trim();
  const textFilter =
    normalizedQuery === ''
      ? {}
      : {
          OR: [
            {
              pinnedName: {
                contains: normalizedQuery,
                mode: 'insensitive' as const,
              },
            },
            {
              pinnedDescription: {
                contains: normalizedQuery,
                mode: 'insensitive' as const,
              },
            },
          ],
        };
  const where = {
    collection: LIVE_OWNER_ORGANIZATION_FILTER,
    ...textFilter,
  };
  const orderBy =
    sort === 'popular'
      ? [
          { viewCount: 'desc' as const },
          { updatedAt: 'desc' as const },
          { externalId: 'desc' as const },
        ]
      : [{ updatedAt: 'desc' as const }, { externalId: 'desc' as const }];
  const [count, shares] = await Promise.all([
    prisma.skillCollectionPublicShare.count({ where }),
    prisma.skillCollectionPublicShare.findMany({
      where,
      orderBy,
      skip,
      take: PUBLIC_SHARE_CATEGORY_PAGE_SIZE + 1,
      select: {
        pinnedName: true,
        pinnedDescription: true,
        updatedAt: true,
        viewCount: true,
        installCount: true,
        collection: { select: { externalId: true } },
        publishedByUser: {
          select: { publicProfile: PUBLIC_PROFILE_SELECT },
        },
      },
    }),
  ]);
  return {
    items: shares.slice(0, PUBLIC_SHARE_CATEGORY_PAGE_SIZE).map((share) => ({
      kind: 'collection' as const,
      name: share.pinnedName,
      description: share.pinnedDescription,
      sharePath: collectionSharePath(share.collection.externalId),
      sharedAt: share.updatedAt.toISOString(),
      authorUsername: publicUsername(share.publishedByUser?.publicProfile),
      viewCount: share.viewCount,
      installCount: share.installCount,
    })),
    hasNextPage: shares.length > PUBLIC_SHARE_CATEGORY_PAGE_SIZE,
    count,
  };
}

/**
 * Newest public snapshots for the anonymous discovery directory.
 *
 * Reads only the already-pinned public-share columns used by the individual
 * `/share/*` landers. Source documents, raw skill/pipeline content, plugin
 * refs, and Agent instructions never cross this boundary. Organization-owned
 * resources use the same tombstone predicate as their detail pages so the
 * directory cannot advertise a link that the public resolver intentionally
 * made dark.
 *
 * Product decision (Brady/Sergii, 2026-08-31): this SEO directory
 * intentionally enumerates the newest globally shared snapshots, including
 * shares that have not also been published on an enabled public profile. A
 * public-profile publication is therefore not a prerequisite for discovery
 * here; disabling or deleting the underlying public share remains the way to
 * remove it from the directory.
 */
export async function listPublicShareDirectory({
  includeAgents,
  curatedBlueprintsOnly = false,
  kind,
  page = 1,
  query = '',
  sort = 'recent',
  brandExternalId,
}: {
  includeAgents: boolean;
  brandExternalId?: string;
  curatedBlueprintsOnly?: boolean;
  kind?: PublicShareDirectoryKind;
  page?: number;
  query?: string;
  sort?: PublicShareDirectorySort;
}): Promise<PublicShareDirectoryPage> {
  const normalizedPage =
    Number.isSafeInteger(page) && page > 0 ? Math.floor(page) : 1;
  const pageSize = kind
    ? PUBLIC_SHARE_CATEGORY_PAGE_SIZE
    : PUBLIC_SHARE_LANDING_PREVIEW_SIZE;
  const skip = kind ? (normalizedPage - 1) * pageSize : 0;
  const take = kind ? pageSize + 1 : pageSize;
  const normalizedQuery = query.trim();
  const publisherSkills = brandExternalId
    ? await listMarketplaceSkills(brandExternalId, normalizedQuery)
    : [];
  const publisherPage = publisherSkills.slice(skip, skip + take);
  const communitySkillSkip = Math.max(0, skip - publisherSkills.length);
  const communitySkillTake = kind
    ? Math.max(0, take - publisherPage.length)
    : take;
  const textFilter =
    normalizedQuery === ''
      ? {}
      : {
          OR: [
            {
              pinnedName: {
                contains: normalizedQuery,
                mode: 'insensitive' as const,
              },
            },
            {
              pinnedDescription: {
                contains: normalizedQuery,
                mode: 'insensitive' as const,
              },
            },
          ],
        };
  const agentTextFilter =
    normalizedQuery === ''
      ? {}
      : {
          OR: [
            {
              pinnedName: {
                contains: normalizedQuery,
                mode: 'insensitive' as const,
              },
            },
            {
              pinnedBaseModel: {
                contains: normalizedQuery,
                mode: 'insensitive' as const,
              },
            },
          ],
        };
  const blueprintFilter = {
    ...(curatedBlueprintsOnly ? { curated: true } : {}),
    revokedAt: null,
    audience: 'PUBLIC' as const,
    ...textFilter,
  };
  const orderBy =
    sort === 'popular'
      ? [
          { viewCount: 'desc' as const },
          { updatedAt: 'desc' as const },
          { externalId: 'desc' as const },
        ]
      : [{ updatedAt: 'desc' as const }, { externalId: 'desc' as const }];
  const [
    skillCount,
    pluginCount,
    pipelineCount,
    agentCount,
    blueprintCount,
    automationCount,
    skillShares,
    pluginShares,
    pipelineShares,
    agentShares,
    blueprintShares,
    automationShares,
  ] = await Promise.all([
    prisma.customSkillPublicShare.count({
      where: { skill: LIVE_OWNER_ORGANIZATION_FILTER, ...textFilter },
    }),
    prisma.sharedPluginPublicShare.count({
      where: { sharedPlugin: LIVE_OWNER_ORGANIZATION_FILTER, ...textFilter },
    }),
    prisma.pipelinePublicShare.count({
      where: { pipeline: LIVE_OWNER_ORGANIZATION_FILTER, ...textFilter },
    }),
    includeAgents
      ? prisma.customAgentPublicShare.count({
          where: {
            agent: LIVE_OWNER_ORGANIZATION_FILTER,
            ...agentTextFilter,
          },
        })
      : Promise.resolve(0),
    prisma.workspaceTemplateShare.count({
      where: blueprintFilter,
    }),
    prisma.automationPublicShare.count({
      where: { automation: LIVE_OWNER_ORGANIZATION_FILTER, ...textFilter },
    }),
    !kind || kind === 'skill'
      ? prisma.customSkillPublicShare.findMany({
          where: { skill: LIVE_OWNER_ORGANIZATION_FILTER, ...textFilter },
          orderBy,
          skip: communitySkillSkip,
          take: communitySkillTake,
          select: {
            pinnedName: true,
            pinnedDescription: true,
            updatedAt: true,
            viewCount: true,
            installCount: true,
            skill: {
              select: {
                externalId: true,
                createdByUser: {
                  select: { publicProfile: PUBLIC_PROFILE_SELECT },
                },
              },
            },
          },
        })
      : Promise.resolve([]),
    !kind || kind === 'plugin'
      ? prisma.sharedPluginPublicShare.findMany({
          where: {
            sharedPlugin: LIVE_OWNER_ORGANIZATION_FILTER,
            ...textFilter,
          },
          orderBy,
          skip,
          take,
          select: {
            pinnedName: true,
            pinnedDescription: true,
            updatedAt: true,
            viewCount: true,
            installCount: true,
            sharedPlugin: {
              select: {
                externalId: true,
                createdByUser: {
                  select: { publicProfile: PUBLIC_PROFILE_SELECT },
                },
              },
            },
          },
        })
      : Promise.resolve([]),
    !kind || kind === 'pipeline'
      ? prisma.pipelinePublicShare.findMany({
          where: {
            pipeline: LIVE_OWNER_ORGANIZATION_FILTER,
            ...textFilter,
          },
          orderBy,
          skip,
          take,
          select: {
            pinnedName: true,
            pinnedDescription: true,
            updatedAt: true,
            viewCount: true,
            installCount: true,
            pipeline: {
              select: {
                externalId: true,
                createdByUser: {
                  select: { publicProfile: PUBLIC_PROFILE_SELECT },
                },
              },
            },
          },
        })
      : Promise.resolve([]),
    includeAgents && (!kind || kind === 'agent')
      ? prisma.customAgentPublicShare.findMany({
          where: {
            agent: LIVE_OWNER_ORGANIZATION_FILTER,
            ...agentTextFilter,
          },
          orderBy,
          skip,
          take,
          select: {
            agent: { select: { externalId: true } },
            externalId: true,
            pinnedName: true,
            pinnedBaseModel: true,
            updatedAt: true,
            viewCount: true,
            installCount: true,
            publishedByUser: {
              select: { publicProfile: PUBLIC_PROFILE_SELECT },
            },
          },
        })
      : Promise.resolve([]),
    !kind || kind === 'blueprint'
      ? prisma.workspaceTemplateShare.findMany({
          where: blueprintFilter,
          orderBy,
          skip,
          take,
          select: {
            externalId: true,
            pinnedName: true,
            pinnedDescription: true,
            pinnedDocument: true,
            pinnedContentHash: true,
            updatedAt: true,
            viewCount: true,
            installCount: true,
            curated: true,
            createdByUser: {
              select: { publicProfile: PUBLIC_PROFILE_SELECT },
            },
          },
        })
      : Promise.resolve([]),
    !kind || kind === 'automation'
      ? prisma.automationPublicShare.findMany({
          where: { automation: LIVE_OWNER_ORGANIZATION_FILTER, ...textFilter },
          orderBy,
          skip,
          take,
          select: {
            automation: { select: { externalId: true } },
            externalId: true,
            pinnedName: true,
            pinnedDescription: true,
            updatedAt: true,
            viewCount: true,
            installCount: true,
            publishedByUser: {
              select: { publicProfile: PUBLIC_PROFILE_SELECT },
            },
          },
        })
      : Promise.resolve([]),
  ]);

  const sharesByKind = {
    skill: skillShares,
    plugin: pluginShares,
    pipeline: pipelineShares,
    agent: agentShares,
    blueprint: blueprintShares,
    automation: automationShares,
  };
  const hasNextPage =
    kind === 'skill'
      ? skip + pageSize < skillCount + publisherSkills.length
      : kind
        ? sharesByKind[kind].length > pageSize
        : false;
  // Landing and mixed-search previews retain space for both sources. Fill
  // spare community slots with publisher skills when fewer community rows
  // match; category pagination still uses the complete publisher-first list.
  const visiblePublisherSkills = publisherPage.slice(
    0,
    kind
      ? pageSize
      : Math.max(Math.ceil(pageSize / 2), pageSize - skillShares.length),
  );
  const visibleSkillShares = skillShares.slice(
    0,
    Math.max(0, pageSize - visiblePublisherSkills.length),
  );
  const visiblePluginShares = pluginShares.slice(0, pageSize);
  const visiblePipelineShares = pipelineShares.slice(0, pageSize);
  const visibleAgentShares = agentShares.slice(0, pageSize);
  const visibleBlueprintShares = blueprintShares.slice(0, pageSize);

  const visibleAutomationShares = automationShares.slice(0, pageSize);

  const items: PublicShareDirectoryItem[] = [
    ...(!kind || kind === 'skill' ? visiblePublisherSkills : []),
    ...visibleAutomationShares.map(
      (share): PublicShareDirectoryItem => ({
        kind: 'automation',
        name: share.pinnedName,
        description: share.pinnedDescription,
        sharePath: automationSharePath(share.automation.externalId),
        sharedAt: share.updatedAt.toISOString(),
        authorUsername: publicUsername(share.publishedByUser?.publicProfile),
        viewCount: share.viewCount,
        installCount: share.installCount,
      }),
    ),
    ...visibleSkillShares.map((share) => ({
      kind: 'skill' as const,
      name: share.pinnedName,
      description: share.pinnedDescription,
      sharePath: skillSharePath(share.skill.externalId),
      sharedAt: share.updatedAt.toISOString(),
      authorUsername: publicUsername(share.skill.createdByUser.publicProfile),
      viewCount: share.viewCount,
      installCount: share.installCount,
    })),
    ...visiblePluginShares.map((share) => ({
      kind: 'plugin' as const,
      name: share.pinnedName,
      description: share.pinnedDescription ?? '',
      sharePath: pluginSharePath(share.sharedPlugin.externalId),
      sharedAt: share.updatedAt.toISOString(),
      authorUsername: publicUsername(
        share.sharedPlugin.createdByUser.publicProfile,
      ),
      viewCount: share.viewCount,
      installCount: share.installCount,
    })),
    ...visiblePipelineShares.map((share) => ({
      kind: 'pipeline' as const,
      name: share.pinnedName,
      description: share.pinnedDescription,
      sharePath: pipelineSharePath(share.pipeline.externalId),
      sharedAt: share.updatedAt.toISOString(),
      authorUsername: publicUsername(
        share.pipeline.createdByUser.publicProfile,
      ),
      viewCount: share.viewCount,
      installCount: share.installCount,
    })),
    ...visibleAgentShares.map((share) => ({
      kind: 'agent' as const,
      name: share.pinnedName,
      description: `Shared agent using ${share.pinnedBaseModel}`,
      sharePath: agentSharePath(share.agent.externalId),
      sharedAt: share.updatedAt.toISOString(),
      authorUsername: publicUsername(share.publishedByUser?.publicProfile),
      viewCount: share.viewCount,
      installCount: share.installCount,
    })),
    ...visibleBlueprintShares.flatMap((share) => {
      const parsed = validateSharedWorkspaceTemplateDocument(
        share.pinnedDocument,
      );
      if (!parsed.ok) return [];
      return [
        {
          kind: 'blueprint' as const,
          name: share.pinnedName,
          description: share.pinnedDescription,
          sharePath: workspaceTemplateSharePath(share.externalId),
          sharedAt: share.updatedAt.toISOString(),
          authorUsername: publicUsername(share.createdByUser.publicProfile),
          viewCount: share.viewCount,
          installCount: share.installCount,
          curated: share.curated,
          externalId: share.externalId,
          contentHash: share.pinnedContentHash,
          ...(parsed.document.color === undefined
            ? {}
            : { color: parsed.document.color }),
        },
      ];
    }),
  ].sort((a: PublicShareDirectoryItem, b: PublicShareDirectoryItem) => {
    if (a.sourceLabel || b.sourceLabel) {
      if (!a.sourceLabel) return 1;
      if (!b.sourceLabel) return -1;
      return (
        a.name.localeCompare(b.name) || a.sharePath.localeCompare(b.sharePath)
      );
    }
    if (sort === 'popular' && a.viewCount !== b.viewCount) {
      return b.viewCount - a.viewCount;
    }
    const sharedAtComparison = b.sharedAt.localeCompare(a.sharedAt);
    return sharedAtComparison !== 0
      ? sharedAtComparison
      : b.sharePath.localeCompare(a.sharePath);
  });

  return {
    items,
    hasNextPage,
    counts: {
      skill: skillCount + publisherSkills.length,
      plugin: pluginCount,
      pipeline: pipelineCount,
      agent: agentCount,
      blueprint: blueprintCount,
      automation: automationCount,
    },
  };
}
