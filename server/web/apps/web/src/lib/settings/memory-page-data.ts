import 'server-only';
import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';
import { TeamServiceError } from '@/lib/teams/team-service';
import {
  resolveMemoryExplorerAccess,
  type MemoryExplorerAccess,
} from '@/lib/memory-explorer/authz';
import { getFactDetail, listFacts } from '@/lib/memory-explorer/facts-service';
import {
  getConfigSnapshot,
  listIngestJobs,
  listSearchLog,
} from '@/lib/memory-explorer/ops-service';
import { getFactSourceTranscript } from '@/lib/memory-explorer/transcript-service';
import type {
  ExplorerFact,
  ExplorerFactDetail,
  ExplorerIngestJob,
  ExplorerIngestJobStatus,
  ExplorerMemoryConfigSnapshot,
  ExplorerSearchLogEntry,
  ExplorerSourceTranscript,
} from '@canopy/protocol/settings';
import {
  SETTINGS_NOT_FOUND,
  settingsReadOk,
  type SettingsReadOutcome,
} from './page-data-outcome';

export interface MemoryExplorerPageAccess {
  access: MemoryExplorerAccess;
  /** The rollout is on for this org; off renders the not-enabled state. */
  enabled: boolean;
}

/**
 * The explorer pages' gate for one explicit viewer. Every access failure
 * (non-member, personal org, role, lapsed org) is `not_found`, so the explorer
 * never distinguishes them. The rollout flag is reported, not enforced: the
 * pages render a not-enabled state with a 200.
 */
export async function readMemoryExplorerPageAccess(
  userId: number,
  orgId: string,
): Promise<SettingsReadOutcome<MemoryExplorerPageAccess>> {
  try {
    const access = await resolveMemoryExplorerAccess(userId, orgId);
    return settingsReadOk({
      access,
      enabled: await isOrganizationMemoryEnabled(orgId),
    });
  } catch (error) {
    if (error instanceof TeamServiceError) return SETTINGS_NOT_FOUND;
    throw error;
  }
}

export interface MemoryFactsFirstPage {
  initialFacts: ExplorerFact[];
  initialNextCursor: string | null;
}

/** `/organization/[orgId]/memory`: the first page of the fact corpus. */
export async function readMemoryFactsFirstPage(
  access: MemoryExplorerAccess,
): Promise<MemoryFactsFirstPage> {
  const initial = await listFacts(access.organizationId);
  return {
    initialFacts: initial.facts,
    initialNextCursor: initial.nextCursor,
  };
}

export interface MemoryOpsSnapshot {
  jobs: ExplorerIngestJob[];
  counts: Record<ExplorerIngestJobStatus, number>;
  searchEntries: ExplorerSearchLogEntry[];
  config: ExplorerMemoryConfigSnapshot;
}

/** `/organization/[orgId]/memory/ops`: ingest jobs, search log, and config. */
export async function readMemoryOpsSnapshot(
  access: MemoryExplorerAccess,
): Promise<MemoryOpsSnapshot> {
  const [jobs, searchLog, config] = await Promise.all([
    listIngestJobs(access.organizationId),
    listSearchLog(access.organizationId),
    getConfigSnapshot(access.organizationId),
  ]);
  return {
    jobs: jobs.jobs,
    counts: jobs.counts,
    searchEntries: searchLog.entries,
    config,
  };
}

export interface MemoryFactWithSource {
  detail: ExplorerFactDetail;
  transcript: ExplorerSourceTranscript | null;
}

/**
 * `/organization/[orgId]/memory/fact/[factId]`: the fact and one source's
 * transcript. With a selected `sourceId` the two reads run in parallel;
 * otherwise the first source's transcript is read, or `null` when the fact
 * has no source. An unknown fact or source is `not_found`.
 */
export async function readMemoryFactWithSource(
  access: MemoryExplorerAccess,
  factId: string,
  sourceId?: string,
): Promise<SettingsReadOutcome<MemoryFactWithSource>> {
  try {
    if (sourceId !== undefined) {
      const [detail, transcript] = await Promise.all([
        getFactDetail(access.organizationId, factId),
        getFactSourceTranscript(access.organizationId, factId, sourceId),
      ]);
      return settingsReadOk({ detail, transcript });
    }
    const detail = await getFactDetail(access.organizationId, factId);
    const firstSourceId = detail.sources[0]?.id;
    const transcript =
      firstSourceId === undefined
        ? null
        : await getFactSourceTranscript(
            access.organizationId,
            factId,
            firstSourceId,
          );
    return settingsReadOk({ detail, transcript });
  } catch (error) {
    if (error instanceof TeamServiceError) return SETTINGS_NOT_FOUND;
    throw error;
  }
}
