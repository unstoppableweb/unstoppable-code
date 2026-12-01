import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import { randomUUID } from 'node:crypto';
import { MEMORY_CONSTANTS } from '@canopy/memory-engine';
import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';

// Re-exported from the shared helper so existing importers (e.g. the telemetry
// enqueue path) keep a single source of truth with the worker.
export { messageOf } from './log-safe';

const MEMORY_EVENT_TYPES = new Set(['WORKTREE_CHAT', 'WORKTREE_PLAN_CHAT']);

export interface MemoryEpisodeCandidate {
  memoryExcluded?: boolean;
  organizationId: number | null;
  createdByUserId: number;
  ownerType: string;
  worktreeId: number;
  eventType: string;
  clientChatId: string | null;
  externalId: string;
}

export interface MemoryIngestJobClient {
  organization: {
    findMany(args: {
      where: { id: { in: number[] } };
      select: { id: true; externalId: true };
    }): Promise<Array<{ id: number; externalId: string }>>;
  };
  organizationUser: {
    findMany(args: {
      where: {
        OR: Array<{ organizationId: number; userId: number }>;
        organization?: { personalOwnerUserId: null; deletedAt: null };
      };
      select: {
        organizationId: true;
        userId: true;
        memoryExcluded: true;
      };
    }): Promise<
      Array<{
        organizationId: number;
        userId: number;
        memoryExcluded: boolean;
      }>
    >;
  };
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
}

export function eligibleMemoryEpisodes(
  candidates: MemoryEpisodeCandidate[],
): Array<{
  organizationId: number;
  worktreeId: number;
  episodeDiscriminator: string;
}> {
  const distinct = new Map<
    string,
    {
      organizationId: number;
      worktreeId: number;
      episodeDiscriminator: string;
    }
  >();
  for (const candidate of candidates) {
    const organizationId = candidate.organizationId;
    if (
      candidate.ownerType !== 'ORGANIZATION' ||
      candidate.memoryExcluded === true ||
      organizationId === null ||
      !MEMORY_EVENT_TYPES.has(candidate.eventType)
    ) {
      continue;
    }
    const episodeDiscriminator = candidate.clientChatId ?? candidate.externalId;
    const key = `${organizationId}\0${candidate.worktreeId}\0${episodeDiscriminator}`;
    distinct.set(key, {
      organizationId,
      worktreeId: candidate.worktreeId,
      episodeDiscriminator,
    });
  }
  return [...distinct.values()];
}

export async function enqueueMemoryEpisodes(
  candidates: MemoryEpisodeCandidate[],
  db: MemoryIngestJobClient,
  now: () => Date = () => new Date(),
): Promise<number> {
  const candidateEpisodes = eligibleMemoryEpisodes(candidates);
  const organizationIds = [
    ...new Set(candidateEpisodes.map((episode) => episode.organizationId)),
  ];
  const organizations =
    organizationIds.length === 0
      ? []
      : await db.organization.findMany({
          where: { id: { in: organizationIds }, ...VISIBLE_ORGANIZATION_WHERE },
          select: { id: true, externalId: true },
        });
  const enabled = await Promise.all(
    organizations.map(async (organization) => ({
      id: organization.id,
      enabled: await isOrganizationMemoryEnabled(organization.externalId),
    })),
  );
  const enabledOrganizationIds = new Set(
    enabled
      .filter((organization) => organization.enabled)
      .map((organization) => organization.id),
  );
  const enabledCandidates = candidates.filter(
    (candidate) =>
      candidate.organizationId !== null &&
      enabledOrganizationIds.has(candidate.organizationId),
  );
  const participantPairs = new Map<
    string,
    { organizationId: number; userId: number }
  >();
  for (const candidate of enabledCandidates) {
    if (candidate.organizationId === null) {
      continue;
    }
    participantPairs.set(
      `${candidate.organizationId}\0${candidate.createdByUserId}`,
      {
        organizationId: candidate.organizationId,
        userId: candidate.createdByUserId,
      },
    );
  }
  const participationRows =
    participantPairs.size === 0
      ? []
      : await db.organizationUser.findMany({
          where: {
            organization: VISIBLE_ORGANIZATION_WHERE,
            OR: [...participantPairs.values()],
          },
          select: {
            organizationId: true,
            userId: true,
            memoryExcluded: true,
          },
        });
  const excludedParticipants = new Set(
    participationRows
      .filter((row) => row.memoryExcluded)
      .map((row) => `${row.organizationId}\0${row.userId}`),
  );
  const participatingCandidates = enabledCandidates.filter(
    (candidate) =>
      candidate.organizationId !== null &&
      !excludedParticipants.has(
        `${candidate.organizationId}\0${candidate.createdByUserId}`,
      ),
  );
  const episodes = eligibleMemoryEpisodes(participatingCandidates);
  const notBefore = new Date(
    now().getTime() + MEMORY_CONSTANTS.JOB_DEBOUNCE_MS,
  );
  for (const episode of episodes) {
    // Single atomic upsert per episode: the read-decide-write is expressed as a
    // conditional in one statement, so concurrent ingests for the same episode
    // cannot race on a stale status. DEAD jobs are left untouched (the conflict
    // update is excluded by the WHERE), DONE/FAILED jobs are revived to PENDING
    // with a fresh attempt budget, and PENDING/RUNNING jobs only have their
    // debounce window pushed forward.
    await db.$executeRaw`
      INSERT INTO memory_ingest_jobs
        (id, organization_id, worktree_id, episode_discriminator, status, attempts, not_before, updated_at)
      VALUES
        (${randomUUID()}::uuid, ${episode.organizationId}, ${episode.worktreeId}, ${episode.episodeDiscriminator}, 'PENDING', 0, ${notBefore}, now())
      ON CONFLICT (organization_id, worktree_id, episode_discriminator) DO UPDATE
      SET not_before = EXCLUDED.not_before,
          status = CASE
            WHEN memory_ingest_jobs.status IN ('DONE', 'FAILED')
            THEN 'PENDING'::"MemoryIngestJobStatus"
            ELSE memory_ingest_jobs.status
          END,
          attempts = CASE
            WHEN memory_ingest_jobs.status IN ('DONE', 'FAILED') THEN 0
            ELSE memory_ingest_jobs.attempts
          END,
          updated_at = now()
      WHERE memory_ingest_jobs.status <> 'DEAD'
    `;
  }
  return episodes.length;
}
