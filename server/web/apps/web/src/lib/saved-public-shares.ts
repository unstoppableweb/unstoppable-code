import { pipelineSharePath, skillSharePath } from '@canopy/protocol';
import { currentPipelineContentHashes } from '@/lib/pipelines/pipeline-content-hashes';
import { prisma } from '@/lib/prisma';
import type { PublicShareDirectoryItem } from '@/lib/public-share-directory';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';

export const SAVED_SHARE_SCAN_LIMIT = 50;

const PUBLIC_SNAPSHOT_SELECT = {
  pinnedName: true,
  pinnedDescription: true,
  pinnedContentHash: true,
  updatedAt: true,
  viewCount: true,
  installCount: true,
} as const;
const AUTHOR_SELECT = {
  select: { publicProfile: { select: { username: true, enabled: true } } },
} as const;

/**
 * Scan only the newest 50 saved copies per kind (copy updatedAt, then id),
 * retaining unedited current pins and returning at most 50 public snapshots.
 * This maximum-work policy deliberately allows stale/edited copies to consume
 * scan slots; older valid saves may be absent from the strip.
 */
export async function listSavedPublicShares(
  userId: number,
): Promise<PublicShareDirectoryItem[]> {
  // hasSavedSharedSkillCopy / hasSavedSharedPipelineCopy resolve one source
  // before querying its copies. Prisma cannot compare columns across these
  // relations in a list filter, so apply their same current-pin predicates
  // below, after selecting only this user's copies of live public sources.
  const [skills, pipelines] = await Promise.all([
    prisma.customSkill.findMany({
      take: SAVED_SHARE_SCAN_LIMIT,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      where: {
        ownerType: 'USER',
        ownerUserId: userId,
        savedFromSkill: {
          ...LIVE_OWNER_ORGANIZATION_FILTER,
          publicShare: { isNot: null },
        },
      },
      select: {
        savedFromContentHash: true,
        contentHash: true,
        savedFromSkill: {
          select: {
            externalId: true,
            createdByUser: AUTHOR_SELECT,
            publicShare: { select: PUBLIC_SNAPSHOT_SELECT },
          },
        },
      },
    }),
    prisma.pipeline.findMany({
      take: SAVED_SHARE_SCAN_LIMIT,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      where: {
        ownerType: 'USER',
        ownerUserId: userId,
        savedFromPipeline: {
          ...LIVE_OWNER_ORGANIZATION_FILTER,
          publicShare: { isNot: null },
        },
      },
      select: {
        id: true,
        savedFromContentHash: true,
        savedFromPackageDigest: true,
        // Compared with the pin so a user's edits never read as installed.
        contentHash: true,
        savedFromPipeline: {
          select: {
            externalId: true,
            createdByUser: AUTHOR_SELECT,
            publicShare: {
              select: {
                ...PUBLIC_SNAPSHOT_SELECT,
                packageLink: {
                  select: { package: { select: { digest: true } } },
                },
              },
            },
          },
        },
      },
    }),
  ]);
  const items: PublicShareDirectoryItem[] = [];
  for (const copy of skills) {
    const source = copy.savedFromSkill;
    const share = source?.publicShare;
    if (
      !source ||
      !share ||
      copy.savedFromContentHash !== share.pinnedContentHash ||
      copy.contentHash !== share.pinnedContentHash
    )
      continue;
    const profile = source.createdByUser.publicProfile;
    items.push({
      kind: 'skill',
      name: share.pinnedName,
      description: share.pinnedDescription,
      externalId: source.externalId,
      sharePath: skillSharePath(source.externalId),
      sharedAt: share.updatedAt.toISOString(),
      authorUsername: profile?.enabled ? profile.username : null,
      viewCount: share.viewCount,
      installCount: share.installCount,
    });
  }
  const pipelineContentHashes = await currentPipelineContentHashes(pipelines);
  for (const copy of pipelines) {
    const source = copy.savedFromPipeline;
    const share = source?.publicShare;
    if (
      !source ||
      !share ||
      copy.savedFromContentHash !== share.pinnedContentHash ||
      copy.savedFromPackageDigest !==
        (share.packageLink?.package.digest ?? '') ||
      pipelineContentHashes.get(copy.id) !== share.pinnedContentHash
    )
      continue;
    const profile = source.createdByUser.publicProfile;
    items.push({
      kind: 'pipeline',
      name: share.pinnedName,
      description: share.pinnedDescription,
      externalId: source.externalId,
      sharePath: pipelineSharePath(source.externalId),
      sharedAt: share.updatedAt.toISOString(),
      authorUsername: profile?.enabled ? profile.username : null,
      viewCount: share.viewCount,
      installCount: share.installCount,
    });
  }
  return items
    .sort(
      (a, b): number =>
        b.sharedAt.localeCompare(a.sharedAt) ||
        b.sharePath.localeCompare(a.sharePath),
    )
    .slice(0, SAVED_SHARE_SCAN_LIMIT);
}

interface SavedPublicShareCandidates {
  skillExternalIds: readonly string[];
  pipelineExternalIds: readonly string[];
}

interface SavedPublicShareIds {
  skillExternalIds: Set<string>;
  pipelineExternalIds: Set<string>;
}

/**
 * Saved state for the shares on the displayed page, independent of the strip
 * cap. Two bounded steps so the row count is bounded by the page, not by the
 * viewer's history: first the CURRENT pin of every candidate (one share row
 * per source), then the viewer's copies matched on the exact provenance tuple
 * (source id, pinned content hash, package digest, and current content), which
 * the schema keys uniquely per user — a source republished many times leaves
 * many historical copies, and only the tuple match can be the installed one.
 */
export async function listSavedPublicShareIds(
  userId: number,
  candidates: SavedPublicShareCandidates,
): Promise<SavedPublicShareIds> {
  const result: SavedPublicShareIds = {
    skillExternalIds: new Set(),
    pipelineExternalIds: new Set(),
  };
  if (
    candidates.skillExternalIds.length === 0 &&
    candidates.pipelineExternalIds.length === 0
  )
    return result;
  const [skillPins, pipelinePins] = await Promise.all([
    candidates.skillExternalIds.length === 0
      ? []
      : prisma.customSkillPublicShare.findMany({
          where: {
            skill: {
              externalId: { in: [...candidates.skillExternalIds] },
              ...LIVE_OWNER_ORGANIZATION_FILTER,
            },
          },
          select: {
            pinnedContentHash: true,
            skill: { select: { id: true, externalId: true } },
          },
        }),
    candidates.pipelineExternalIds.length === 0
      ? []
      : prisma.pipelinePublicShare.findMany({
          where: {
            pipeline: {
              externalId: { in: [...candidates.pipelineExternalIds] },
              ...LIVE_OWNER_ORGANIZATION_FILTER,
            },
          },
          select: {
            pinnedContentHash: true,
            packageLink: { select: { package: { select: { digest: true } } } },
            pipeline: { select: { id: true, externalId: true } },
          },
        }),
  ]);
  const skillExternalIdBySourceId = new Map(
    skillPins.map((pin): [number, string] => [
      pin.skill.id,
      pin.skill.externalId,
    ]),
  );
  const pipelineExternalIdBySourceId = new Map(
    pipelinePins.map((pin): [number, string] => [
      pin.pipeline.id,
      pin.pipeline.externalId,
    ]),
  );
  const [skillCopies, pipelineCopies] = await Promise.all([
    skillPins.length === 0
      ? []
      : prisma.customSkill.findMany({
          where: {
            ownerType: 'USER',
            ownerUserId: userId,
            OR: skillPins.map((pin) => ({
              savedFromSkillId: pin.skill.id,
              savedFromContentHash: pin.pinnedContentHash,
              contentHash: pin.pinnedContentHash,
            })),
          },
          select: { savedFromSkillId: true },
        }),
    pipelinePins.length === 0
      ? []
      : prisma.pipeline.findMany({
          where: {
            ownerType: 'USER',
            ownerUserId: userId,
            OR: pipelinePins.map((pin) => ({
              savedFromPipelineId: pin.pipeline.id,
              savedFromContentHash: pin.pinnedContentHash,
              savedFromPackageDigest: pin.packageLink?.package.digest ?? '',
              // An edited copy fails this match (same guard as the lander).
              // Copies saved before `contentHash` was stored are checked below.
              OR: [
                { contentHash: pin.pinnedContentHash },
                { contentHash: null },
              ],
            })),
          },
          select: {
            id: true,
            savedFromPipelineId: true,
            savedFromContentHash: true,
            contentHash: true,
          },
        }),
  ]);
  for (const copy of skillCopies) {
    const externalId =
      copy.savedFromSkillId === null
        ? undefined
        : skillExternalIdBySourceId.get(copy.savedFromSkillId);
    if (externalId) result.skillExternalIds.add(externalId);
  }
  const pipelineCopyHashes = await currentPipelineContentHashes(pipelineCopies);
  for (const copy of pipelineCopies) {
    if (pipelineCopyHashes.get(copy.id) !== copy.savedFromContentHash) continue;
    const externalId =
      copy.savedFromPipelineId === null
        ? undefined
        : pipelineExternalIdBySourceId.get(copy.savedFromPipelineId);
    if (externalId) result.pipelineExternalIds.add(externalId);
  }
  return result;
}
