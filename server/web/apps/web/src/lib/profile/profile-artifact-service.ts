// ---------------------------------------------------------------------------
// Per-artifact publishing service for public profiles.
//
// A user opts individual artifacts (skills / runs / plans / pipelines) they
// authored (`createdByUserId === user.id`, any owner scope) onto their public
// profile. Content is pinned at publish time (CustomSkillPublicShare precedent):
// later source edits are NOT reflected until re-publish, and source deletion
// cascades to auto-unpublish. Exactly one source FK is set per row (DB CHECK).
//
// The run publish path NEVER selects `encryptedDiff`/`keyVersion`/`contentHash`
// — the encrypted diff cannot leak because it is never read.
//
// SKILL rows reference the existing CustomSkillPublicShare snapshot (Ryan Le's
// share row IS the pin): publishing pins current skill content into the share,
// then upserts the profile row; unpublishing removes only the profile listing.
// ---------------------------------------------------------------------------

import { Prisma, ProfileArtifactKind } from '../../../generated/client';
import { type ConcurrencyGate, UNBOUNDED_GATE } from '@/lib/concurrency';
import { prisma } from '@/lib/prisma';
import {
  PUBLIC_PIPELINE_PREVIEW_CHARS,
  pipelinePreviewNote,
} from '@/lib/pipelines/pipeline-size-limits';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import { isCanonicalUuid } from '@/lib/uuid';
import {
  SHARED_SKILL_SECRET_DETECTED_CODE,
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
  skillSharePath,
} from '@canopy/protocol/skills';
import { pipelineSharePath } from '@canopy/protocol/pipelines';
import {
  agentSharePath,
  automationSharePath,
  collectionSharePath,
  pluginSharePath,
  workspaceTemplateSharePath,
} from '@canopy/protocol';
import type { SharedRunRollup } from '@canopy/protocol/runs';
import type {
  PublicProfileArtifactCard,
  PublicProfileArtifactDetail,
  PublicProfileReusableSharedItem,
} from '@canopy/protocol/profile';
import {
  buildSkillSharePinData,
  scheduleSkillUpdateNotification,
} from '@/lib/skills/skill-service';
import { ProfileArtifactServiceError } from './profile-artifact-errors';
import {
  ARTIFACT_SEARCH_LIMIT,
  FEATURED_LIMIT_ERROR,
  MAX_FEATURED_ARTIFACTS,
  isProfileArtifactPathKind,
  type ListPublishableArtifactsResponse,
  type ListPublishedProfileArtifactsResponse,
  type ProfileArtifactPathKind,
  type PublishableArtifactItem,
  type PublishedProfileArtifactItem,
  type SearchPublishableArtifactsResponse,
} from './profile-publishing-contracts';

/** Newest-N sources listed per type in the manager. */
const LIST_LIMIT = 50;

/** Maximum page size for the account MCP list. Kept at the existing picker cap. */
export const PROFILE_ARTIFACT_PAGE_MAX_LIMIT = ARTIFACT_SEARCH_LIMIT;

export type ProfileArtifactPageView = 'publishable' | 'published';

export type ProfileArtifactPageItem = {
  kind: ProfileArtifactPathKind;
  id: string;
  title: string;
  updatedAt: string;
  published: boolean;
  publishedAt: string | null;
  publishedStale: boolean;
  sharePath?: string;
};

export type ProfileArtifactPage = {
  items: ProfileArtifactPageItem[];
  nextCursor: string | null;
};

export type ProfileArtifactPageRequest = {
  view?: ProfileArtifactPageView;
  kind?: string;
  q?: string;
  limit?: number;
  cursor?: string | null;
};

function kindForPath(pathKind: ProfileArtifactPathKind): ProfileArtifactKind {
  switch (pathKind) {
    case 'skills':
      return ProfileArtifactKind.SKILL;
    case 'runs':
      return ProfileArtifactKind.RUN;
    case 'plans':
      return ProfileArtifactKind.PLAN;
    case 'pipelines':
      return ProfileArtifactKind.PIPELINE;
  }
}

function requirePathKind(raw: string): ProfileArtifactPathKind {
  if (!isProfileArtifactPathKind(raw)) {
    throw new ProfileArtifactServiceError(404, 'Not found');
  }
  return raw;
}

function bigIntToNumber(value: bigint): number {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) {
    return 0;
  }
  return numeric;
}

function rollupFromRunRow(row: {
  inputTokens: bigint;
  outputTokens: bigint;
  cacheReadInputTokens: bigint;
  cacheCreationInputTokens: bigint;
  totalCostUsd: Prisma.Decimal | null;
  toolUseCount: number;
  turnCount: number;
  durationMs: number | null;
  provider: string;
  model: string | null;
  status: string;
}): SharedRunRollup {
  const rollup: SharedRunRollup = {
    inputTokens: bigIntToNumber(row.inputTokens),
    outputTokens: bigIntToNumber(row.outputTokens),
    cacheReadInputTokens: bigIntToNumber(row.cacheReadInputTokens),
    cacheCreationInputTokens: bigIntToNumber(row.cacheCreationInputTokens),
    totalCostUsd: row.totalCostUsd ? row.totalCostUsd.toNumber() : 0,
    toolUseCount: row.toolUseCount,
    turnCount: row.turnCount,
    provider: row.provider,
    status: row.status,
  };
  if (row.durationMs !== null) {
    rollup.durationMs = row.durationMs;
  }
  if (row.model !== null) {
    rollup.model = row.model;
  }
  return rollup;
}

// ===========================================================================
// Manager: list the caller's publishable artifacts + their publish state.
// ===========================================================================

export async function listPublishableArtifacts(
  userId: number,
): Promise<ListPublishableArtifactsResponse> {
  const [skills, runs, plans, pipelines, published] = await Promise.all([
    prisma.customSkill.findMany({
      where: { createdByUserId: userId },
      orderBy: { updatedAt: 'desc' },
      take: LIST_LIMIT,
      select: {
        id: true,
        externalId: true,
        name: true,
        updatedAt: true,
        publicShare: { select: { id: true, externalId: true } },
      },
    }),
    prisma.sharedRun.findMany({
      where: { createdByUserId: userId },
      orderBy: { updatedAt: 'desc' },
      take: LIST_LIMIT,
      select: { id: true, externalId: true, title: true, updatedAt: true },
    }),
    prisma.sharedPlan.findMany({
      where: { createdByUserId: userId },
      orderBy: { updatedAt: 'desc' },
      take: LIST_LIMIT,
      select: { id: true, externalId: true, title: true, updatedAt: true },
    }),
    prisma.pipeline.findMany({
      where: { createdByUserId: userId },
      orderBy: { updatedAt: 'desc' },
      take: LIST_LIMIT,
      select: { id: true, externalId: true, name: true, updatedAt: true },
    }),
    prisma.profilePublishedArtifact.findMany({
      where: { userId },
      select: {
        kind: true,
        updatedAt: true,
        createdAt: true,
        customSkillPublicShareId: true,
        sharedRunId: true,
        sharedPlanId: true,
        pipelineId: true,
      },
    }),
  ]);

  const publishedBySkillShare = new Map<number, (typeof published)[number]>();
  const publishedByRun = new Map<number, (typeof published)[number]>();
  const publishedByPlan = new Map<number, (typeof published)[number]>();
  const publishedByPipeline = new Map<number, (typeof published)[number]>();
  for (const row of published) {
    if (row.customSkillPublicShareId !== null) {
      publishedBySkillShare.set(row.customSkillPublicShareId, row);
    }
    if (row.sharedRunId !== null) {
      publishedByRun.set(row.sharedRunId, row);
    }
    if (row.sharedPlanId !== null) {
      publishedByPlan.set(row.sharedPlanId, row);
    }
    if (row.pipelineId !== null) {
      publishedByPipeline.set(row.pipelineId, row);
    }
  }

  function toItem(
    source: { externalId: string; title: string; updatedAt: Date },
    publishRow: (typeof published)[number] | undefined,
    sharePath?: string,
  ): PublishableArtifactItem {
    const item: PublishableArtifactItem = {
      id: source.externalId,
      title: source.title,
      updatedAt: source.updatedAt.toISOString(),
      published: publishRow !== undefined,
      publishedAt: publishRow ? publishRow.createdAt.toISOString() : null,
      publishedStale: publishRow
        ? source.updatedAt.getTime() > publishRow.updatedAt.getTime()
        : false,
    };
    if (sharePath !== undefined) {
      item.sharePath = sharePath;
    }
    return item;
  }

  return {
    skills: skills.map((skill) =>
      toItem(
        {
          externalId: skill.externalId,
          title: skill.name,
          updatedAt: skill.updatedAt,
        },
        skill.publicShare
          ? publishedBySkillShare.get(skill.publicShare.id)
          : undefined,
        skill.publicShare ? skillSharePath(skill.externalId) : undefined,
      ),
    ),
    runs: runs.map((run) =>
      toItem(
        {
          externalId: run.externalId,
          title: run.title,
          updatedAt: run.updatedAt,
        },
        publishedByRun.get(run.id),
      ),
    ),
    plans: plans.map((plan) =>
      toItem(
        {
          externalId: plan.externalId,
          title: plan.title,
          updatedAt: plan.updatedAt,
        },
        publishedByPlan.get(plan.id),
      ),
    ),
    pipelines: pipelines.map((pipeline) =>
      toItem(
        {
          externalId: pipeline.externalId,
          title: pipeline.name,
          updatedAt: pipeline.updatedAt,
        },
        publishedByPipeline.get(pipeline.id),
      ),
    ),
  };
}

// ===========================================================================
// Manager: published-only listing (the profile's "featured" set — small by
// definition) and per-kind search over the caller's sources for the picker.
// ===========================================================================

/**
 * The caller's currently-published listings, newest first. This is the set the
 * Featured work manager renders; unlike {@link listPublishableArtifacts} it is
 * bounded by what the user chose to publish, not by their total source count.
 */
export async function listPublishedProfileArtifacts(
  userId: number,
): Promise<ListPublishedProfileArtifactsResponse> {
  const rows = await prisma.profilePublishedArtifact.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    select: {
      kind: true,
      createdAt: true,
      updatedAt: true,
      customSkillPublicShare: {
        select: {
          pinnedName: true,
          skill: { select: { externalId: true, updatedAt: true } },
        },
      },
      sharedRun: {
        select: { externalId: true, title: true, updatedAt: true },
      },
      sharedPlan: {
        select: { externalId: true, title: true, updatedAt: true },
      },
      pipeline: { select: { externalId: true, name: true, updatedAt: true } },
    },
  });

  const items: PublishedProfileArtifactItem[] = [];
  for (const row of rows) {
    const publishedAt = row.createdAt.toISOString();
    if (row.kind === ProfileArtifactKind.SKILL) {
      const share = row.customSkillPublicShare;
      if (!share) {
        continue;
      }
      items.push({
        kind: 'skills',
        id: share.skill.externalId,
        title: share.pinnedName,
        publishedAt,
        publishedStale:
          share.skill.updatedAt.getTime() > row.updatedAt.getTime(),
        sharePath: skillSharePath(share.skill.externalId),
      });
    } else if (row.kind === ProfileArtifactKind.RUN && row.sharedRun) {
      items.push({
        kind: 'runs',
        id: row.sharedRun.externalId,
        title: row.sharedRun.title,
        publishedAt,
        publishedStale:
          row.sharedRun.updatedAt.getTime() > row.updatedAt.getTime(),
      });
    } else if (row.kind === ProfileArtifactKind.PLAN && row.sharedPlan) {
      items.push({
        kind: 'plans',
        id: row.sharedPlan.externalId,
        title: row.sharedPlan.title,
        publishedAt,
        publishedStale:
          row.sharedPlan.updatedAt.getTime() > row.updatedAt.getTime(),
      });
    } else if (row.kind === ProfileArtifactKind.PIPELINE && row.pipeline) {
      items.push({
        kind: 'pipelines',
        id: row.pipeline.externalId,
        title: row.pipeline.name,
        publishedAt,
        publishedStale:
          row.pipeline.updatedAt.getTime() > row.updatedAt.getTime(),
      });
    }
  }
  return { items };
}

/**
 * Case-insensitive title search over one kind of the caller's sources, newest
 * first, capped at {@link ARTIFACT_SEARCH_LIMIT}. Backs the Add work picker so
 * the manager never loads a user's full (potentially thousands-deep) history.
 * An empty query returns the newest sources as a browsable starting point.
 */
export async function searchPublishableArtifacts(
  userId: number,
  rawPathKind: string,
  query: string,
): Promise<SearchPublishableArtifactsResponse> {
  const pathKind = requirePathKind(rawPathKind);
  const trimmed = query.trim();
  const titleFilter =
    trimmed.length > 0
      ? { contains: trimmed, mode: Prisma.QueryMode.insensitive }
      : undefined;

  if (pathKind === 'skills') {
    const skills = await prisma.customSkill.findMany({
      where: {
        createdByUserId: userId,
        ...(titleFilter && { name: titleFilter }),
      },
      orderBy: { updatedAt: 'desc' },
      take: ARTIFACT_SEARCH_LIMIT,
      select: {
        externalId: true,
        name: true,
        updatedAt: true,
        publicShare: {
          select: {
            id: true,
            profilePublishedArtifact: {
              select: { createdAt: true, updatedAt: true },
            },
          },
        },
      },
    });
    return {
      items: skills.map((skill) => {
        const publishRow = skill.publicShare?.profilePublishedArtifact ?? null;
        const item: PublishableArtifactItem = {
          id: skill.externalId,
          title: skill.name,
          updatedAt: skill.updatedAt.toISOString(),
          published: publishRow !== null,
          publishedAt: publishRow ? publishRow.createdAt.toISOString() : null,
          publishedStale: publishRow
            ? skill.updatedAt.getTime() > publishRow.updatedAt.getTime()
            : false,
        };
        if (skill.publicShare) {
          item.sharePath = skillSharePath(skill.externalId);
        }
        return item;
      }),
    };
  }

  const toItem = (
    source: { externalId: string; title: string; updatedAt: Date },
    publishRow: { createdAt: Date; updatedAt: Date } | null,
  ): PublishableArtifactItem => ({
    id: source.externalId,
    title: source.title,
    updatedAt: source.updatedAt.toISOString(),
    published: publishRow !== null,
    publishedAt: publishRow ? publishRow.createdAt.toISOString() : null,
    publishedStale: publishRow
      ? source.updatedAt.getTime() > publishRow.updatedAt.getTime()
      : false,
  });

  if (pathKind === 'runs') {
    const runs = await prisma.sharedRun.findMany({
      where: {
        createdByUserId: userId,
        ...(titleFilter && { title: titleFilter }),
      },
      orderBy: { updatedAt: 'desc' },
      take: ARTIFACT_SEARCH_LIMIT,
      select: {
        externalId: true,
        title: true,
        updatedAt: true,
        profilePublishedArtifact: {
          select: { createdAt: true, updatedAt: true },
        },
      },
    });
    return {
      items: runs.map((run) => toItem(run, run.profilePublishedArtifact)),
    };
  }

  if (pathKind === 'plans') {
    const plans = await prisma.sharedPlan.findMany({
      where: {
        createdByUserId: userId,
        ...(titleFilter && { title: titleFilter }),
      },
      orderBy: { updatedAt: 'desc' },
      take: ARTIFACT_SEARCH_LIMIT,
      select: {
        externalId: true,
        title: true,
        updatedAt: true,
        profilePublishedArtifact: {
          select: { createdAt: true, updatedAt: true },
        },
      },
    });
    return {
      items: plans.map((plan) => toItem(plan, plan.profilePublishedArtifact)),
    };
  }

  const pipelines = await prisma.pipeline.findMany({
    where: {
      createdByUserId: userId,
      ...(titleFilter && { name: titleFilter }),
    },
    orderBy: { updatedAt: 'desc' },
    take: ARTIFACT_SEARCH_LIMIT,
    select: {
      externalId: true,
      name: true,
      updatedAt: true,
      profilePublishedArtifact: {
        select: { createdAt: true, updatedAt: true },
      },
    },
  });
  return {
    items: pipelines.map((pipeline) =>
      toItem(
        {
          externalId: pipeline.externalId,
          title: pipeline.name,
          updatedAt: pipeline.updatedAt,
        },
        pipeline.profilePublishedArtifact,
      ),
    ),
  };
}

function compareArtifactPageItems(
  left: ProfileArtifactPageItem,
  right: ProfileArtifactPageItem,
): number {
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  if (left.kind === right.kind) return 0;
  return left.kind < right.kind ? -1 : 1;
}

/** Merge four already-sorted source pages without loading their full histories. */
function mergeArtifactPages(
  pages: readonly (readonly ProfileArtifactPageItem[])[],
  count: number,
): ProfileArtifactPageItem[] {
  const offsets = pages.map(() => 0);
  const merged: ProfileArtifactPageItem[] = [];

  while (merged.length < count) {
    let selectedPage = -1;
    let selectedItem: ProfileArtifactPageItem | undefined;
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      const candidate = pages[pageIndex]?.[offsets[pageIndex] ?? 0];
      if (
        candidate !== undefined &&
        (selectedItem === undefined ||
          compareArtifactPageItems(candidate, selectedItem) < 0)
      ) {
        selectedPage = pageIndex;
        selectedItem = candidate;
      }
    }
    if (selectedItem === undefined || selectedPage < 0) break;
    merged.push(selectedItem);
    offsets[selectedPage] = (offsets[selectedPage] ?? 0) + 1;
  }

  return merged;
}

async function requireOwnedArtifactCursor(
  userId: number,
  cursor: string,
): Promise<void> {
  const [skill, run, plan, pipeline] = await Promise.all([
    prisma.customSkill.findFirst({
      where: { externalId: cursor, createdByUserId: userId },
      select: { id: true },
    }),
    prisma.sharedRun.findFirst({
      where: { externalId: cursor, createdByUserId: userId },
      select: { id: true },
    }),
    prisma.sharedPlan.findFirst({
      where: { externalId: cursor, createdByUserId: userId },
      select: { id: true },
    }),
    prisma.pipeline.findFirst({
      where: { externalId: cursor, createdByUserId: userId },
      select: { id: true },
    }),
  ]);
  if (skill === null && run === null && plan === null && pipeline === null) {
    throw new ProfileArtifactServiceError(404, 'Not found');
  }
}

function pageItem(
  kind: ProfileArtifactPathKind,
  source: { externalId: string; title: string; updatedAt: Date },
  userId: number,
  publishRow:
    | { userId: number; createdAt: Date; updatedAt: Date }
    | null
    | undefined,
  sharePath?: string,
  publishedTitle?: string,
): ProfileArtifactPageItem {
  const publication = publishRow?.userId === userId ? publishRow : null;
  const item: ProfileArtifactPageItem = {
    kind,
    id: source.externalId,
    title:
      publication !== null && publishedTitle !== undefined
        ? publishedTitle
        : source.title,
    updatedAt: source.updatedAt.toISOString(),
    published: publication !== null,
    publishedAt: publication?.createdAt.toISOString() ?? null,
    publishedStale:
      publication !== null
        ? source.updatedAt.getTime() > publication.updatedAt.getTime()
        : false,
  };
  if (sharePath !== undefined) item.sharePath = sharePath;
  return item;
}

/**
 * Cursor-paged, caller-owned account artifact view. Each source kind is queried
 * in UUID order with one bounded look-ahead page, then k-way merged so page
 * boundaries remain stable across kinds. Existing route list functions retain
 * their established response and first-50 behavior.
 */
export async function listProfileArtifactPage(
  userId: number,
  request: ProfileArtifactPageRequest = {},
): Promise<ProfileArtifactPage> {
  const view = request.view ?? 'publishable';
  if (view !== 'publishable' && view !== 'published') {
    throw new ProfileArtifactServiceError(400, 'Invalid view');
  }

  const limit = request.limit ?? PROFILE_ARTIFACT_PAGE_MAX_LIMIT;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > PROFILE_ARTIFACT_PAGE_MAX_LIMIT
  ) {
    throw new ProfileArtifactServiceError(400, 'Invalid limit');
  }

  const cursor = request.cursor ?? null;
  if (cursor !== null) {
    if (!isCanonicalUuid(cursor)) {
      throw new ProfileArtifactServiceError(400, 'Invalid cursor');
    }
    await requireOwnedArtifactCursor(userId, cursor);
  }

  // The route interprets `kind` + `q` as its search mode. Without a kind it
  // ignores q; `view=published` takes precedence over both parameters.
  const searchKind =
    view === 'publishable' && request.kind !== undefined
      ? requirePathKind(request.kind)
      : undefined;
  const query = searchKind === undefined ? '' : (request.q ?? '').trim();
  const titleFilter =
    query.length > 0
      ? { contains: query, mode: Prisma.QueryMode.insensitive }
      : undefined;
  const take = limit + 1;
  const cursorFilter = cursor === null ? {} : { externalId: { gt: cursor } };
  const includeKind = (kind: ProfileArtifactPathKind): boolean =>
    searchKind === undefined || searchKind === kind;

  const [skills, runs, plans, pipelines] = await Promise.all([
    includeKind('skills')
      ? prisma.customSkill.findMany({
          where: {
            createdByUserId: userId,
            ...cursorFilter,
            ...(titleFilter && { name: titleFilter }),
            ...(view === 'published' && {
              publicShare: {
                is: {
                  profilePublishedArtifact: { is: { userId } },
                },
              },
            }),
          },
          orderBy: { externalId: 'asc' },
          take,
          select: {
            externalId: true,
            name: true,
            updatedAt: true,
            publicShare: {
              select: {
                pinnedName: true,
                profilePublishedArtifact: {
                  select: { userId: true, createdAt: true, updatedAt: true },
                },
              },
            },
          },
        })
      : Promise.resolve([]),
    includeKind('runs')
      ? prisma.sharedRun.findMany({
          where: {
            createdByUserId: userId,
            ...cursorFilter,
            ...(titleFilter && { title: titleFilter }),
            ...(view === 'published' && {
              profilePublishedArtifact: { is: { userId } },
            }),
          },
          orderBy: { externalId: 'asc' },
          take,
          select: {
            externalId: true,
            title: true,
            updatedAt: true,
            profilePublishedArtifact: {
              select: { userId: true, createdAt: true, updatedAt: true },
            },
          },
        })
      : Promise.resolve([]),
    includeKind('plans')
      ? prisma.sharedPlan.findMany({
          where: {
            createdByUserId: userId,
            ...cursorFilter,
            ...(titleFilter && { title: titleFilter }),
            ...(view === 'published' && {
              profilePublishedArtifact: { is: { userId } },
            }),
          },
          orderBy: { externalId: 'asc' },
          take,
          select: {
            externalId: true,
            title: true,
            updatedAt: true,
            profilePublishedArtifact: {
              select: { userId: true, createdAt: true, updatedAt: true },
            },
          },
        })
      : Promise.resolve([]),
    includeKind('pipelines')
      ? prisma.pipeline.findMany({
          where: {
            createdByUserId: userId,
            ...cursorFilter,
            ...(titleFilter && { name: titleFilter }),
            ...(view === 'published' && {
              profilePublishedArtifact: { is: { userId } },
            }),
          },
          orderBy: { externalId: 'asc' },
          take,
          select: {
            externalId: true,
            name: true,
            updatedAt: true,
            profilePublishedArtifact: {
              select: { userId: true, createdAt: true, updatedAt: true },
            },
          },
        })
      : Promise.resolve([]),
  ]);

  const skillItems = skills.map((skill) => {
    const item = pageItem(
      'skills',
      {
        externalId: skill.externalId,
        title: skill.name,
        updatedAt: skill.updatedAt,
      },
      userId,
      skill.publicShare?.profilePublishedArtifact,
      skill.publicShare ? skillSharePath(skill.externalId) : undefined,
      view === 'published' ? skill.publicShare?.pinnedName : undefined,
    );
    return item;
  });
  const runItems = runs.map((run) =>
    pageItem('runs', run, userId, run.profilePublishedArtifact ?? null),
  );
  const planItems = plans.map((plan) =>
    pageItem('plans', plan, userId, plan.profilePublishedArtifact ?? null),
  );
  const pipelineItems = pipelines.map((pipeline) =>
    pageItem(
      'pipelines',
      {
        externalId: pipeline.externalId,
        title: pipeline.name,
        updatedAt: pipeline.updatedAt,
      },
      userId,
      pipeline.profilePublishedArtifact ?? null,
    ),
  );

  const merged = mergeArtifactPages(
    [skillItems, runItems, planItems, pipelineItems],
    limit + 1,
  );
  const seenIds = new Set<string>();
  for (const item of merged) {
    if (seenIds.has(item.id)) {
      // A UUID-only cursor cannot safely resume between two kinds that share
      // the same source UUID. Fail closed instead of silently skipping one.
      throw new ProfileArtifactServiceError(
        409,
        'Artifact IDs must be unique across kinds for paging.',
      );
    }
    seenIds.add(item.id);
  }
  const items = merged.slice(0, limit);
  const hasMore = merged.length > limit;
  return {
    items,
    nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null,
  };
}

// ===========================================================================
// Snapshot builders (the exact public payload publish would pin).
// ===========================================================================

async function buildRunPreview(
  userId: number,
  sourceExternalId: string,
): Promise<{ detail: PublicProfileArtifactDetail; sourceId: number }> {
  // NB: `encryptedDiff` / `keyVersion` / `contentHash` are deliberately NOT
  // selected — the encrypted run diff must never reach a public payload.
  const run = await prisma.sharedRun.findUnique({
    where: { externalId: sourceExternalId },
    select: {
      id: true,
      createdByUserId: true,
      externalId: true,
      title: true,
      summary: true,
      inputTokens: true,
      outputTokens: true,
      cacheReadInputTokens: true,
      cacheCreationInputTokens: true,
      totalCostUsd: true,
      toolUseCount: true,
      turnCount: true,
      durationMs: true,
      provider: true,
      model: true,
      status: true,
    },
  });
  if (!run || run.createdByUserId !== userId) {
    throw new ProfileArtifactServiceError(404, 'Not found');
  }
  return {
    sourceId: run.id,
    detail: {
      kind: 'run',
      id: run.externalId,
      title: run.title,
      publishedAt: new Date(0).toISOString(),
      summary: run.summary ?? '',
      rollup: rollupFromRunRow(run),
    },
  };
}

async function buildPlanPreview(
  userId: number,
  sourceExternalId: string,
): Promise<{ detail: PublicProfileArtifactDetail; sourceId: number }> {
  const plan = await prisma.sharedPlan.findUnique({
    where: { externalId: sourceExternalId },
    select: {
      id: true,
      createdByUserId: true,
      externalId: true,
      title: true,
      content: true,
    },
  });
  if (!plan || plan.createdByUserId !== userId) {
    throw new ProfileArtifactServiceError(404, 'Not found');
  }
  return {
    sourceId: plan.id,
    detail: {
      kind: 'plan',
      id: plan.externalId,
      title: plan.title,
      publishedAt: new Date(0).toISOString(),
      content: plan.content,
    },
  };
}

async function buildPipelinePreview(
  userId: number,
  sourceExternalId: string,
): Promise<{ detail: PublicProfileArtifactDetail; sourceId: number }> {
  const pipeline = await prisma.pipeline.findUnique({
    where: { externalId: sourceExternalId },
    select: {
      id: true,
      createdByUserId: true,
      externalId: true,
      name: true,
      description: true,
      rawPipeline: true,
    },
  });
  if (!pipeline || pipeline.createdByUserId !== userId) {
    throw new ProfileArtifactServiceError(404, 'Not found');
  }
  return {
    sourceId: pipeline.id,
    detail: {
      kind: 'pipeline',
      id: pipeline.externalId,
      title: pipeline.name,
      publishedAt: new Date(0).toISOString(),
      description: pipeline.description,
      rawPipeline: pipeline.rawPipeline,
    },
  };
}

/**
 * The exact payload a publish would pin, for the confirm dialog. RUN/PLAN/
 * PIPELINE only — the skill preview is served by the skill service (the share
 * row is already the pinned snapshot). 404 uniform when missing or not authored
 * by the caller.
 */
export async function previewProfileArtifact(
  userId: number,
  rawPathKind: string,
  sourceExternalId: string,
): Promise<PublicProfileArtifactDetail> {
  const pathKind = requirePathKind(rawPathKind);
  switch (pathKind) {
    case 'runs':
      return (await buildRunPreview(userId, sourceExternalId)).detail;
    case 'plans':
      return (await buildPlanPreview(userId, sourceExternalId)).detail;
    case 'pipelines':
      return (await buildPipelinePreview(userId, sourceExternalId)).detail;
    case 'skills':
      // Skill snapshots live on the CustomSkillPublicShare row; the manager
      // reads them directly via the skill service, not this endpoint.
      throw new ProfileArtifactServiceError(404, 'Not found');
  }
}

// ===========================================================================
// Publish / unpublish.
// ===========================================================================

/**
 * Guard the {@link MAX_FEATURED_ARTIFACTS} cap before publishing a *new* listing.
 * Re-publishing an already-featured artifact (`alreadyFeatured`) does not grow
 * the set, so it is always allowed — only net-new additions are capped. Throws a
 * 409 the route serializes into {@link FEATURED_LIMIT_ERROR}.
 */
async function assertFeaturedCapacity(
  userId: number,
  alreadyFeatured: boolean,
): Promise<void> {
  if (alreadyFeatured) {
    return;
  }
  const count = await prisma.profilePublishedArtifact.count({
    where: { userId },
  });
  if (count >= MAX_FEATURED_ARTIFACTS) {
    throw new ProfileArtifactServiceError(
      409,
      FEATURED_LIMIT_ERROR,
      'featured_limit',
    );
  }
}

/**
 * Publishing a skill to the profile makes its stored text public, and that
 * text may predate the secret check, so every publish checks it (CAN-7325).
 * The body matches the skill service's refusal: the skill, file and rule,
 * never the matched text.
 */
function assertProfileSkillHoldsNoSecret(
  skillName: string,
  rawSkill: string,
): void {
  const finding = scanSharedSkillForSecrets({
    skillName,
    files: [{ path: 'SKILL.md', text: rawSkill }],
  });
  if (finding === null) return;
  const message = sharedSkillSecretMessage(finding);
  throw new ProfileArtifactServiceError(
    422,
    message,
    SHARED_SKILL_SECRET_DETECTED_CODE,
    {
      error: message,
      code: SHARED_SKILL_SECRET_DETECTED_CODE,
      skillName: finding.skillName,
      file: finding.file,
      rule: finding.rule,
    },
  );
}

/**
 * Publish (upsert) an artifact snapshot onto the caller's profile. For SKILL,
 * pins current skill content into the CustomSkillPublicShare (creator-scoped via
 * `createdByUserId`) then upserts the profile row referencing the share.
 */
export async function publishProfileArtifact(
  userId: number,
  rawPathKind: string,
  sourceExternalId: string,
): Promise<PublicProfileArtifactDetail | null> {
  const pathKind = requirePathKind(rawPathKind);

  if (pathKind === 'skills') {
    await publishSkillArtifact(userId, sourceExternalId);
    return null;
  }

  if (pathKind === 'runs') {
    const { detail, sourceId } = await buildRunPreview(
      userId,
      sourceExternalId,
    );
    if (detail.kind !== 'run') {
      throw new ProfileArtifactServiceError(500, 'Unexpected artifact kind');
    }
    const existing = await prisma.profilePublishedArtifact.findUnique({
      where: { sharedRunId: sourceId },
      select: { id: true },
    });
    await assertFeaturedCapacity(userId, existing !== null);
    const rollupJson: Prisma.InputJsonValue = { ...detail.rollup };
    await prisma.profilePublishedArtifact.upsert({
      where: { sharedRunId: sourceId },
      create: {
        kind: ProfileArtifactKind.RUN,
        userId,
        sharedRunId: sourceId,
        pinnedTitle: detail.title,
        pinnedSummary: detail.summary,
        pinnedRunRollup: rollupJson,
      },
      update: {
        userId,
        pinnedTitle: detail.title,
        pinnedSummary: detail.summary,
        pinnedRunRollup: rollupJson,
      },
    });
    return detail;
  }

  if (pathKind === 'plans') {
    const { detail, sourceId } = await buildPlanPreview(
      userId,
      sourceExternalId,
    );
    if (detail.kind !== 'plan') {
      throw new ProfileArtifactServiceError(500, 'Unexpected artifact kind');
    }
    const existing = await prisma.profilePublishedArtifact.findUnique({
      where: { sharedPlanId: sourceId },
      select: { id: true },
    });
    await assertFeaturedCapacity(userId, existing !== null);
    await prisma.profilePublishedArtifact.upsert({
      where: { sharedPlanId: sourceId },
      create: {
        kind: ProfileArtifactKind.PLAN,
        userId,
        sharedPlanId: sourceId,
        pinnedTitle: detail.title,
        pinnedContent: detail.content,
      },
      update: {
        userId,
        pinnedTitle: detail.title,
        pinnedContent: detail.content,
      },
    });
    return detail;
  }

  // pipelines
  const { detail, sourceId } = await buildPipelinePreview(
    userId,
    sourceExternalId,
  );
  if (detail.kind !== 'pipeline') {
    throw new ProfileArtifactServiceError(500, 'Unexpected artifact kind');
  }
  const existing = await prisma.profilePublishedArtifact.findUnique({
    where: { pipelineId: sourceId },
    select: { id: true },
  });
  await assertFeaturedCapacity(userId, existing !== null);
  await prisma.profilePublishedArtifact.upsert({
    where: { pipelineId: sourceId },
    create: {
      kind: ProfileArtifactKind.PIPELINE,
      userId,
      pipelineId: sourceId,
      pinnedTitle: detail.title,
      pinnedSummary: detail.description,
      pinnedContent: detail.rawPipeline,
    },
    update: {
      userId,
      pinnedTitle: detail.title,
      pinnedSummary: detail.description,
      pinnedContent: detail.rawPipeline,
    },
  });
  return detail;
}

/**
 * Pin current skill content into its CustomSkillPublicShare (creating the share
 * if absent) and list it on the caller's profile. Creator-scoped by
 * `skill.createdByUserId` (the skill attribution anchor). Re-publish re-pins the
 * latest content so the profile listing and the share link never diverge.
 */
async function publishSkillArtifact(
  userId: number,
  skillExternalId: string,
): Promise<void> {
  const skill = await prisma.customSkill.findUnique({
    where: { externalId: skillExternalId },
    select: {
      id: true,
      createdByUserId: true,
      rawSkill: true,
      contentHash: true,
      name: true,
      description: true,
      publicShare: {
        select: { profilePublishedArtifact: { select: { id: true } } },
      },
    },
  });
  if (!skill || skill.createdByUserId !== userId) {
    throw new ProfileArtifactServiceError(404, 'Not found');
  }
  // Enforce the cap before creating/pinning the public share, so an over-limit
  // publish never mints a live `/s/skills/...` link that isn't featured.
  await assertFeaturedCapacity(
    userId,
    skill.publicShare?.profilePublishedArtifact != null,
  );
  const pin = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM custom_skills WHERE id = ${skill.id} FOR UPDATE`;
    const current = await tx.customSkill.findUnique({
      where: { id: skill.id },
      select: {
        id: true,
        createdByUserId: true,
        ownerType: true,
        rawSkill: true,
        contentHash: true,
        name: true,
        description: true,
        publicShare: { select: { pinnedContentHash: true } },
      },
    });
    if (!current || current.createdByUserId !== userId) {
      throw new ProfileArtifactServiceError(404, 'Not found');
    }
    if (current.ownerType !== 'USER') {
      throw new ProfileArtifactServiceError(
        409,
        'Move this skill to Private before publishing its public link.',
        'skill_not_private',
      );
    }
    assertProfileSkillHoldsNoSecret(current.name, current.rawSkill);
    const pinData = buildSkillSharePinData(current);
    const share = await tx.customSkillPublicShare.upsert({
      where: { skillId: skill.id },
      create: {
        skillId: skill.id,
        ...pinData,
        publishedByUserId: userId,
      },
      update: {
        ...pinData,
        publishedByUserId: userId,
      },
      select: { id: true },
    });
    await tx.profilePublishedArtifact.upsert({
      where: { customSkillPublicShareId: share.id },
      create: {
        kind: ProfileArtifactKind.SKILL,
        userId,
        customSkillPublicShareId: share.id,
      },
      update: { userId },
    });
    return {
      priorPinnedHash: current.publicShare?.pinnedContentHash ?? null,
      pinnedContentHash: pinData.pinnedContentHash,
    };
  });
  if (pin.pinnedContentHash !== pin.priorPinnedHash) {
    scheduleSkillUpdateNotification(
      skill.id,
      pin.pinnedContentHash,
      userId,
      'public-pin',
    );
  }
}

/**
 * Remove an artifact from the caller's profile listing (idempotent). For SKILL,
 * this removes only the profile listing — the public share link stays live; a
 * separate explicit revoke kills the link (cascade removes the listing).
 */
export async function unpublishProfileArtifact(
  userId: number,
  rawPathKind: string,
  sourceExternalId: string,
): Promise<void> {
  const pathKind = requirePathKind(rawPathKind);
  const kind = kindForPath(pathKind);

  if (kind === ProfileArtifactKind.SKILL) {
    const skill = await prisma.customSkill.findUnique({
      where: { externalId: sourceExternalId },
      select: { createdByUserId: true, publicShare: { select: { id: true } } },
    });
    if (skill?.publicShare && skill.createdByUserId === userId) {
      await prisma.profilePublishedArtifact.deleteMany({
        where: { userId, customSkillPublicShareId: skill.publicShare.id },
      });
    }
    return;
  }

  const source = await resolveSourceId(kind, sourceExternalId);
  if (source === null) {
    return;
  }
  if (kind === ProfileArtifactKind.RUN) {
    await prisma.profilePublishedArtifact.deleteMany({
      where: { userId, sharedRunId: source },
    });
  } else if (kind === ProfileArtifactKind.PLAN) {
    await prisma.profilePublishedArtifact.deleteMany({
      where: { userId, sharedPlanId: source },
    });
  } else {
    await prisma.profilePublishedArtifact.deleteMany({
      where: { userId, pipelineId: source },
    });
  }
}

/**
 * Revoke the public share link for a skill the caller authored (a distinct
 * operation from {@link unpublishProfileArtifact}, which only removes the
 * profile listing). Deleting the `CustomSkillPublicShare` row cascade-removes
 * any profile listing for it AND breaks every previously shared `/s/skills/...`
 * link. Creator-scoped by `skill.createdByUserId`; idempotent (silent no-op when
 * there is no share or the caller is not the author).
 */
export async function revokeSkillArtifactShare(
  userId: number,
  skillExternalId: string,
): Promise<void> {
  const skill = await prisma.customSkill.findUnique({
    where: { externalId: skillExternalId },
    select: { id: true, createdByUserId: true },
  });
  if (!skill || skill.createdByUserId !== userId) {
    return;
  }
  await prisma.customSkillPublicShare.deleteMany({
    where: { skillId: skill.id },
  });
}

async function resolveSourceId(
  kind: ProfileArtifactKind,
  externalId: string,
): Promise<number | null> {
  if (kind === ProfileArtifactKind.RUN) {
    const row = await prisma.sharedRun.findUnique({
      where: { externalId },
      select: { id: true },
    });
    return row?.id ?? null;
  }
  if (kind === ProfileArtifactKind.PLAN) {
    const row = await prisma.sharedPlan.findUnique({
      where: { externalId },
      select: { id: true },
    });
    return row?.id ?? null;
  }
  if (kind === ProfileArtifactKind.PIPELINE) {
    const row = await prisma.pipeline.findUnique({
      where: { externalId },
      select: { id: true },
    });
    return row?.id ?? null;
  }
  return null;
}

// ===========================================================================
// Public read: cards for the profile page + one plan/pipeline detail.
// ===========================================================================

function parseRollupJson(
  value: Prisma.JsonValue | null,
): SharedRunRollup | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value;
  const num = (key: string): number => {
    const entry = record[key];
    return typeof entry === 'number' ? entry : 0;
  };
  const str = (key: string): string => {
    const entry = record[key];
    return typeof entry === 'string' ? entry : '';
  };
  const rollup: SharedRunRollup = {
    inputTokens: num('inputTokens'),
    outputTokens: num('outputTokens'),
    cacheReadInputTokens: num('cacheReadInputTokens'),
    cacheCreationInputTokens: num('cacheCreationInputTokens'),
    totalCostUsd: num('totalCostUsd'),
    toolUseCount: num('toolUseCount'),
    turnCount: num('turnCount'),
    provider: str('provider'),
    status: str('status'),
  };
  if (typeof record.durationMs === 'number') {
    rollup.durationMs = record.durationMs;
  }
  if (typeof record.model === 'string') {
    rollup.model = record.model;
  }
  return rollup;
}

/**
 * A published artifact is only publicly visible while the org that owns the
 * underlying resource is live (CAN-2220). Each clause is "this artifact is not
 * of that kind, OR its resource's owning org is not tombstoned"; ANDing all
 * four covers every `ProfileArtifactKind` without branching per query.
 */
const LIVE_OWNER_ORGANIZATION_CLAUSES = [
  {
    OR: [
      { customSkillPublicShareId: null },
      { customSkillPublicShare: { skill: LIVE_OWNER_ORGANIZATION_FILTER } },
    ],
  },
  {
    OR: [{ sharedRunId: null }, { sharedRun: LIVE_OWNER_ORGANIZATION_FILTER }],
  },
  {
    OR: [
      { sharedPlanId: null },
      { sharedPlan: LIVE_OWNER_ORGANIZATION_FILTER },
    ],
  },
  { OR: [{ pipelineId: null }, { pipeline: LIVE_OWNER_ORGANIZATION_FILTER }] },
];

/** Every globally shared reusable resource for a resolved profile user. */
export async function listAllPublicSharesForProfile(
  userId: number,
  gate: ConcurrencyGate = UNBOUNDED_GATE,
): Promise<PublicProfileReusableSharedItem[]> {
  const [
    skillShares,
    pipelineShares,
    automationShares,
    agentShares,
    collectionShares,
    pluginShares,
    templateShares,
  ] = await Promise.all([
    gate.run(() =>
      prisma.customSkillPublicShare.findMany({
        where: {
          publishedByUserId: userId,
          skill: LIVE_OWNER_ORGANIZATION_FILTER,
        },
        orderBy: { createdAt: 'desc' },
        select: {
          pinnedName: true,
          pinnedDescription: true,
          createdAt: true,
          skill: { select: { externalId: true } },
        },
      }),
    ),
    gate.run(() =>
      prisma.pipelinePublicShare.findMany({
        where: {
          publishedByUserId: userId,
          pipeline: LIVE_OWNER_ORGANIZATION_FILTER,
        },
        orderBy: { createdAt: 'desc' },
        select: {
          pinnedName: true,
          pinnedDescription: true,
          createdAt: true,
          pipeline: { select: { externalId: true } },
        },
      }),
    ),
    gate.run(() =>
      prisma.automationPublicShare.findMany({
        where: {
          publishedByUserId: userId,
          automation: LIVE_OWNER_ORGANIZATION_FILTER,
        },
        orderBy: { createdAt: 'desc' },
        select: {
          automation: { select: { externalId: true } },
          externalId: true,
          pinnedName: true,
          pinnedDescription: true,
          createdAt: true,
        },
      }),
    ),
    gate.run(() =>
      prisma.customAgentPublicShare.findMany({
        where: {
          publishedByUserId: userId,
          agent: LIVE_OWNER_ORGANIZATION_FILTER,
        },
        orderBy: { createdAt: 'desc' },
        select: {
          agent: { select: { externalId: true } },
          externalId: true,
          pinnedName: true,
          pinnedBaseModel: true,
          createdAt: true,
        },
      }),
    ),
    gate.run(() =>
      prisma.skillCollectionPublicShare.findMany({
        where: {
          publishedByUserId: userId,
          collection: LIVE_OWNER_ORGANIZATION_FILTER,
        },
        orderBy: { createdAt: 'desc' },
        select: {
          pinnedName: true,
          pinnedDescription: true,
          createdAt: true,
          collection: { select: { externalId: true } },
        },
      }),
    ),
    gate.run(() =>
      prisma.sharedPluginPublicShare.findMany({
        where: {
          publishedByUserId: userId,
          sharedPlugin: LIVE_OWNER_ORGANIZATION_FILTER,
        },
        orderBy: { createdAt: 'desc' },
        select: {
          pinnedName: true,
          pinnedDescription: true,
          createdAt: true,
          sharedPlugin: { select: { externalId: true } },
        },
      }),
    ),
    gate.run(() =>
      prisma.workspaceTemplateShare.findMany({
        where: {
          createdByUserId: userId,
          audience: 'PUBLIC',
          revokedAt: null,
        },
        orderBy: { createdAt: 'desc' },
        select: {
          externalId: true,
          pinnedName: true,
          pinnedDescription: true,
          createdAt: true,
        },
      }),
    ),
  ]);

  return [
    ...skillShares.map((share) => ({
      kind: 'skill' as const,
      name: share.pinnedName,
      description: share.pinnedDescription,
      sharePath: skillSharePath(share.skill.externalId),
      sharedAt: share.createdAt.toISOString(),
    })),
    ...pipelineShares.map((share) => ({
      kind: 'pipeline' as const,
      name: share.pinnedName,
      description: share.pinnedDescription,
      sharePath: pipelineSharePath(share.pipeline.externalId),
      sharedAt: share.createdAt.toISOString(),
    })),
    ...automationShares.map((share) => ({
      kind: 'automation' as const,
      name: share.pinnedName,
      description: share.pinnedDescription,
      sharePath: automationSharePath(share.automation.externalId),
      sharedAt: share.createdAt.toISOString(),
    })),
    ...agentShares.map((share) => ({
      kind: 'agent' as const,
      name: share.pinnedName,
      description: `Shared agent using ${share.pinnedBaseModel}`,
      sharePath: agentSharePath(share.agent.externalId),
      sharedAt: share.createdAt.toISOString(),
    })),
    ...collectionShares.map((share) => ({
      kind: 'collection' as const,
      name: share.pinnedName,
      description: share.pinnedDescription,
      sharePath: collectionSharePath(share.collection.externalId),
      sharedAt: share.createdAt.toISOString(),
    })),
    ...pluginShares.map((share) => ({
      kind: 'plugin' as const,
      name: share.pinnedName,
      description: share.pinnedDescription ?? '',
      sharePath: pluginSharePath(share.sharedPlugin.externalId),
      sharedAt: share.createdAt.toISOString(),
    })),
    ...templateShares.map((share) => ({
      kind: 'project-template' as const,
      name: share.pinnedName,
      description: share.pinnedDescription,
      sharePath: workspaceTemplateSharePath(share.externalId),
      sharedAt: share.createdAt.toISOString(),
    })),
  ].sort((a, b) => b.sharedAt.localeCompare(a.sharedAt));
}

/** Ordered (newest first) public artifact cards for a resolved profile user. */
export async function listPublicArtifactsForProfile(
  userId: number,
): Promise<PublicProfileArtifactCard[]> {
  const rows = await prisma.profilePublishedArtifact.findMany({
    where: { userId, AND: LIVE_OWNER_ORGANIZATION_CLAUSES },
    orderBy: { createdAt: 'desc' },
    select: {
      kind: true,
      externalId: true,
      pinnedTitle: true,
      pinnedSummary: true,
      pinnedRunRollup: true,
      createdAt: true,
      customSkillPublicShare: {
        select: {
          pinnedName: true,
          pinnedDescription: true,
          skill: { select: { externalId: true } },
        },
      },
    },
  });

  const cards: PublicProfileArtifactCard[] = [];
  for (const row of rows) {
    const publishedAt = row.createdAt.toISOString();
    if (row.kind === ProfileArtifactKind.SKILL) {
      const share = row.customSkillPublicShare;
      if (!share) {
        continue;
      }
      cards.push({
        kind: 'skill',
        id: share.skill.externalId,
        title: share.pinnedName,
        publishedAt,
        pinnedName: share.pinnedName,
        pinnedDescription: share.pinnedDescription,
        sharePath: skillSharePath(share.skill.externalId),
      });
    } else if (row.kind === ProfileArtifactKind.RUN) {
      const rollup = parseRollupJson(row.pinnedRunRollup);
      if (!rollup) {
        continue;
      }
      cards.push({
        kind: 'run',
        id: row.externalId,
        title: row.pinnedTitle,
        publishedAt,
        summary: row.pinnedSummary,
        rollup,
      });
    } else if (row.kind === ProfileArtifactKind.PLAN) {
      cards.push({
        kind: 'plan',
        id: row.externalId,
        title: row.pinnedTitle,
        publishedAt,
      });
    } else {
      cards.push({
        kind: 'pipeline',
        id: row.externalId,
        title: row.pinnedTitle,
        publishedAt,
        description: row.pinnedSummary,
      });
    }
  }
  return cards;
}

/**
 * The start of a published pipeline for its anonymous public page. A pipeline
 * can be 10 MiB, so read at most {@link PUBLIC_PIPELINE_PREVIEW_CHARS}
 * characters from the database and end a cut-off preview with a note.
 */
async function loadPublicPipelinePreview(artifactId: number): Promise<string> {
  const rows = await prisma.$queryRaw<
    Array<{ preview: string; total_bytes: number }>
  >`
    SELECT left(pinned_content, ${PUBLIC_PIPELINE_PREVIEW_CHARS}) AS preview,
           octet_length(pinned_content) AS total_bytes
    FROM profile_published_artifacts
    WHERE id = ${artifactId}
  `;
  const row = rows[0];
  if (!row) return '';
  const totalBytes = Number(row.total_bytes);
  return totalBytes > Buffer.byteLength(row.preview, 'utf8')
    ? `${row.preview}\n${pipelinePreviewNote(totalBytes)}\n`
    : row.preview;
}

/**
 * One published PLAN/PIPELINE detail by its publish-row externalId, scoped to a
 * resolved profile user. Returns null for RUN (card-only) or any miss — the
 * caller `notFound()`s. Profile-enabled/username resolution is the public
 * profile service's job; this takes the already-resolved userId.
 */
export async function getPublicArtifactDetail(
  userId: number,
  artifactExternalId: string,
): Promise<PublicProfileArtifactDetail | null> {
  const row = await prisma.profilePublishedArtifact.findFirst({
    where: {
      userId,
      externalId: artifactExternalId,
      AND: LIVE_OWNER_ORGANIZATION_CLAUSES,
    },
    select: {
      id: true,
      kind: true,
      externalId: true,
      pinnedTitle: true,
      pinnedSummary: true,
      createdAt: true,
    },
  });
  if (!row) {
    return null;
  }
  const publishedAt = row.createdAt.toISOString();
  if (row.kind === ProfileArtifactKind.PLAN) {
    const content = await prisma.profilePublishedArtifact.findUnique({
      where: { id: row.id },
      select: { pinnedContent: true },
    });
    return {
      kind: 'plan',
      id: row.externalId,
      title: row.pinnedTitle,
      publishedAt,
      content: content?.pinnedContent ?? '',
    };
  }
  if (row.kind === ProfileArtifactKind.PIPELINE) {
    return {
      kind: 'pipeline',
      id: row.externalId,
      title: row.pinnedTitle,
      publishedAt,
      description: row.pinnedSummary,
      rawPipeline: await loadPublicPipelinePreview(row.id),
    };
  }
  return null;
}
