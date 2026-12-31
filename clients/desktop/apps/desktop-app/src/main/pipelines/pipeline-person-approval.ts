import type {
  ApprovePipelineForSchedulesRequest,
  ApprovePipelineForSchedulesResult,
  Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import type {
  PipelineScheduleApprovalFacts,
  WorkflowProvenanceVia,
} from '@canopy/protocol/pipelines';
import {
  grantsAuthority,
  nativeGrantContentHash,
} from '../automations/chat-automation-native-grant';
import {
  readUserPipelineMetadata,
  recordPersonApprovalTakeover,
  recordUserPipelinePersonAuthored,
  setUserPipelinePersonApproval,
  type PipelineLocalMetadata,
  type PersonAuthorship,
  type PipelinePersonApproval,
} from './pipeline-local-metadata-store';
import { getStoredPipelineBySource } from './pipeline-service';
import { withPipelineScheduleGuard } from './pipeline-schedule-guard';
import { SCHEDULE_UNREADABLE_PACKAGE_MESSAGE } from '../automations/scheduled-workflow-refusal';

export async function currentPackageDigest(
  pipelineId: string,
): Promise<PackageLookup> {
  try {
    const { installedPipelinePackageDigest } =
      await import('./pipeline-package-service');
    return { digest: await installedPipelinePackageDigest(pipelineId) };
  } catch {
    return { unreadable: true };
  }
}

export type PackageLookup =
  | { digest: string | undefined }
  | { unreadable: true };

export function storedUserPipeline(
  pipelineId: string,
): { revision: number; content: Pipeline } | undefined {
  try {
    const stored = getStoredPipelineBySource('user', pipelineId);
    return stored.success && stored.data
      ? {
          revision: stored.data.info.revision ?? 0,
          content: stored.data.content,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

export function userPipelineContentHash(pipelineId: string): string | null {
  const stored = storedUserPipeline(pipelineId);
  return stored === undefined ? null : nativeGrantContentHash(stored.content);
}

function approvalRecorded(
  metadata: PipelineLocalMetadata | undefined,
  approval: PipelinePersonApproval,
): boolean {
  const recorded = metadata?.personApprovedDigest;
  return (
    recorded?.contentHash === approval.contentHash &&
    recorded.revision === approval.revision &&
    recorded.packageDigest === approval.packageDigest
  );
}

export async function stampPersonApproval(
  pipelineId: string,
  committedRevision: number,
): Promise<boolean> {
  const stored = storedUserPipeline(pipelineId);
  if (stored === undefined || stored.revision !== committedRevision)
    return false;
  const lookup = await currentPackageDigest(pipelineId);
  if ('unreadable' in lookup) return false;
  const current = lookup.digest;
  const metadata = await readUserPipelineMetadata(pipelineId);
  if (!metadata) return false;
  const previous = metadata.personApprovedDigest;
  const packageDigest =
    current !== undefined && previous?.packageDigest === current
      ? current
      : undefined;
  const approval: PipelinePersonApproval = {
    contentHash: nativeGrantContentHash(stored.content),
    revision: stored.revision,
    ...(packageDigest === undefined ? {} : { packageDigest }),
  };
  await setUserPipelinePersonApproval(pipelineId, approval, stored.revision);
  return approvalRecorded(await readUserPipelineMetadata(pipelineId), approval);
}

export async function stampPersonAuthored(
  pipelineId: string,
  committedRevision: number,
): Promise<void> {
  const stored = storedUserPipeline(pipelineId);
  if (stored === undefined || stored.revision !== committedRevision) return;
  await recordUserPipelinePersonAuthored(
    pipelineId,
    nativeGrantContentHash(stored.content),
  );
}

export async function restorePersonApproval(
  pipelineId: string,
  previous: PipelinePersonApproval | undefined,
  restoredRevision: number | undefined,
): Promise<void> {
  if (restoredRevision === undefined) return;
  const stored = storedUserPipeline(pipelineId);
  if (stored === undefined || stored.revision !== restoredRevision) return;
  await setUserPipelinePersonApproval(
    pipelineId,
    previous === undefined
      ? null
      : nativeGrantContentHash(stored.content) === previous.contentHash
        ? { ...previous, revision: stored.revision }
        : previous,
    stored.revision,
  );
}

export async function isPersonApprovedUserPipeline(
  pipelineId: string,
  admittedContent: unknown,
  packageDigest: string | undefined,
): Promise<boolean> {
  const metadata = await readUserPipelineMetadata(pipelineId);
  if (!metadata) return false;
  const approval = metadata.personApprovedDigest;
  return (
    metadata.agentAuthor === undefined &&
    approval !== undefined &&
    approval.contentHash === nativeGrantContentHash(admittedContent) &&
    approval.packageDigest === packageDigest
  );
}

export function readApprovedStoredUserPipeline(
  pipelineId: string,
  runPackage?: { digest: string },
): Promise<
  | { content: Pipeline; approved: boolean; packageUnreadable: boolean }
  | undefined
> {
  return withPipelineScheduleGuard(pipelineId, async () => {
    const stored = storedUserPipeline(pipelineId);
    if (stored === undefined) return undefined;
    const lookup: PackageLookup =
      runPackage ?? (await currentPackageDigest(pipelineId));
    const packageUnreadable = 'unreadable' in lookup;
    const approved =
      !('unreadable' in lookup) &&
      (await isPersonApprovedUserPipeline(
        pipelineId,
        stored.content,
        lookup.digest,
      ));
    return {
      content: stored.content,
      approved,
      packageUnreadable,
    };
  });
}

export function scheduleApprovalFacts(
  pipelineId: string,
): Promise<PipelineScheduleApprovalFacts | undefined> {
  return withPipelineScheduleGuard(pipelineId, async () => {
    const stored = storedUserPipeline(pipelineId);
    if (stored === undefined) return undefined;
    const lookup = await currentPackageDigest(pipelineId);
    if ('unreadable' in lookup) return undefined;
    return {
      approved: await isPersonApprovedUserPipeline(
        pipelineId,
        stored.content,
        lookup.digest,
      ),
      revision: stored.revision,
      contentDigest: nativeGrantContentHash(stored.content),
      packageDigest: lookup.digest ?? null,
    };
  });
}

export type RecordedScheduleApproval = ApprovePipelineForSchedulesResult & {
  authorship?: PersonAuthorship;
};

export function approvePipelineForSchedules(
  {
    pipelineId,
    revision,
    contentDigest,
    packageDigest,
    releaseAgentGrant,
  }: ApprovePipelineForSchedulesRequest,
  via: WorkflowProvenanceVia,
): Promise<RecordedScheduleApproval> {
  return withPipelineScheduleGuard(
    pipelineId,
    async (): Promise<RecordedScheduleApproval> => {
      const stored = storedUserPipeline(pipelineId);
      if (stored === undefined)
        return {
          success: false,
          refusal: 'not_found',
          error: 'This workflow could not be found.',
        };
      if (stored.revision !== revision)
        return {
          success: false,
          refusal: 'stale_revision',
          error: 'This workflow changed since it was loaded. Reload it first.',
        };
      if (nativeGrantContentHash(stored.content) !== contentDigest)
        return {
          success: false,
          refusal: 'content_mismatch',
          error: 'This workflow changed since it was loaded. Reload it first.',
        };
      const lookup = await currentPackageDigest(pipelineId);
      if ('unreadable' in lookup)
        return {
          success: false,
          refusal: 'package_mismatch',
          error: SCHEDULE_UNREADABLE_PACKAGE_MESSAGE,
        };
      const current = lookup.digest;
      const metadata = await readUserPipelineMetadata(pipelineId);
      if (!metadata)
        return {
          success: false,
          refusal: 'not_recorded',
          error: 'The approval could not be recorded.',
        };
      const after = storedUserPipeline(pipelineId);
      if (
        after === undefined ||
        after.revision !== revision ||
        nativeGrantContentHash(after.content) !== contentDigest
      )
        return {
          success: false,
          refusal: 'stale_revision',
          error: 'This workflow changed since it was loaded. Reload it first.',
        };
      if ((packageDigest ?? undefined) !== current)
        return {
          success: false,
          refusal: 'package_mismatch',
          error: 'This workflow changed since it was loaded. Reload it first.',
        };
      const agentGranted =
        metadata.agentAuthor !== undefined &&
        grantsAuthority(metadata.nativeGrant);
      if (agentGranted && releaseAgentGrant !== true)
        return {
          success: false,
          refusal: 'agent_granted',
          error:
            "This workflow runs with an agent's settings. Save it from its page to take it over, then approve it.",
        };
      const approval: PipelinePersonApproval = {
        contentHash: contentDigest,
        revision,
        ...(current === undefined ? {} : { packageDigest: current }),
      };
      await recordPersonApprovalTakeover(pipelineId, approval, via, metadata, {
        releaseGrant: agentGranted,
      });
      const recorded = await readUserPipelineMetadata(pipelineId);
      if (
        !approvalRecorded(recorded, approval) ||
        recorded?.agentAuthor !== undefined ||
        (agentGranted && recorded?.nativeGrant !== undefined)
      )
        return {
          success: false,
          refusal: 'not_recorded',
          error: 'The approval could not be recorded.',
        };
      return {
        success: true,
        data: {
          contentHash: contentDigest,
          revision,
          ...(current === undefined ? {} : { packageDigest: current }),
        },
        ...(recorded?.personAuthoredAt !== undefined &&
        recorded.personAuthoredContentHash !== undefined
          ? {
              authorship: {
                at: recorded.personAuthoredAt,
                contentHash: recorded.personAuthoredContentHash,
              },
            }
          : {}),
      };
    },
  );
}
