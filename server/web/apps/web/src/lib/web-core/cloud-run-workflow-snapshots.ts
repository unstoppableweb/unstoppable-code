// ---------------------------------------------------------------------------
// Workflow snapshots as cloud run definitions (CAN-6914, plan CP-46).
//
// A workflow that exists on one desktop only reaches the cloud as a
// snapshot its schedule pins (CAN-6183, P7): a converted chat automation's
// own workflow, for one. Its scheduled run reads it as
// `workflow-snapshot:<pipeline key>:<sha256>`:
//
// - the content hash pins the document the schedule pinned when it fired,
//   whatever the schedule pins by the time the run starts;
// - the pipeline key (the SHA-256 of the person and the desktop pipeline the
//   schedule belongs to) stays the same across the workflow's revisions, so
//   its pipeline data, kept per run owner and pipeline, carries over as it
//   does on desktop (`workflowSnapshotPipelineDataId`).
//
// - Only the snapshot's person reads it, and only for a run owner one of
//   their schedules that pins it runs for: their own schedules decide where
//   the workflow may run, as the schedule's create checked the owner.
// - A snapshot that runs with a capability package isn't served: the cloud
//   holds the package's digest, not the package, so it reads as missing.
// - It reports the `user` source, as desktop names a person's own
//   workflow, and a replay runs the pinned document as a project workflow's
//   does: there is no stored definition whose owner could move.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type { PipelineDefinition } from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  analyzeCloudRunDefinitionDocument,
  type CloudRunDefinitionGet,
} from '@/lib/web-core/cloud-run-definitions';
import { runOwnerContext } from '@/lib/web-core/cloud-run-owner-policy';
import { refuse } from '@/lib/web-core/operations';
import {
  WORKFLOW_SNAPSHOT_DEFINITION_PREFIX,
  parseWorkflowSnapshotDefinitionId,
  workflowSnapshotPipelineKey,
} from '@/lib/web-core/cloud-run-workflow-snapshot-ids';

export {
  WORKFLOW_SNAPSHOT_DEFINITION_PREFIX,
  workflowSnapshotDefinitionId,
} from '@/lib/web-core/cloud-run-workflow-snapshot-ids';

/** A pinned snapshot as a run reads it. */
export interface CloudRunWorkflowSnapshot {
  readonly document: string;
  /** The name of a schedule that pins it, for the definition's name. */
  readonly name: string;
  /** The desktop pipelines whose schedules for the run owner pin it. */
  readonly sourcePipelineIds: readonly string[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Where pinned snapshots are read; Prisma in production. */
export interface CloudRunWorkflowSnapshotSource {
  /**
   * The person's snapshot with this content hash and no package, when one
   * of their schedules for `runOwner` pins it; null otherwise.
   */
  read(input: {
    readonly contentHash: string;
    readonly runOwner: string;
    readonly userExternalId: string;
  }): Promise<CloudRunWorkflowSnapshot | null>;
}

/** The pipelines whose unsettled firings pin a snapshot. */
const FiredPipelinesSchema = z.array(
  z.object({ sourcePipelineId: z.string().min(1).max(512).nullable() }),
);

const NOT_FOUND = (): Error =>
  refuse('not_found', 'This workflow was not found.', {
    code: 'core.pipeline.definitionNotFound',
  });

/** The definition a snapshot read answers, as `user` workflows are named. */
function snapshotDefinition(
  definitionId: string,
  snapshot: CloudRunWorkflowSnapshot,
  owner: string,
): PipelineDefinition {
  return {
    definitionId,
    scope: {},
    source: 'user',
    owner,
    name: snapshot.name,
    description: '',
    icon: '',
    enabled: true,
    readonly: true,
    format: /^\s*[[{]/.test(snapshot.document) ? 'json' : 'yaml',
    revision: 0,
    checksum: `sha256:${createHash('sha256').update(snapshot.document, 'utf8').digest('hex')}`,
    document: snapshot.document,
    createdAt: snapshot.createdAt.toISOString(),
    updatedAt: snapshot.updatedAt.toISOString(),
    ...analyzeCloudRunDefinitionDocument(snapshot.document),
  };
}

/**
 * `get`, also reading `workflow-snapshot:` ids from `source` for the person
 * reading; every other id goes to `get` unchanged.
 */
export function withWorkflowSnapshots(
  get: CloudRunDefinitionGet,
  source: CloudRunWorkflowSnapshotSource,
): CloudRunDefinitionGet {
  return async (params, reader) => {
    if (!params.definitionId.startsWith(WORKFLOW_SNAPSHOT_DEFINITION_PREFIX))
      return get(params, reader);
    const parsed = parseWorkflowSnapshotDefinitionId(params.definitionId);
    if (parsed === null) throw NOT_FOUND();
    const { contentHash, pipelineKey } = parsed;
    if (runOwnerContext(params.owner) === null)
      throw refuse('invalid_argument', 'The run owner is not valid.');
    let snapshot: CloudRunWorkflowSnapshot | null;
    try {
      snapshot = await source.read({
        contentHash,
        runOwner: params.owner,
        userExternalId: reader.account.userExternalId,
      });
    } catch (error) {
      throw refuse('unavailable', "Couldn't check access to this workflow.", {
        code: 'core.pipeline.sourceUnavailable',
        retry: { kind: 'same_request', delayMs: 1_000 },
        cause: error,
      });
    }
    // A schedule of the named pipeline must pin it: the key names whose
    // pipeline data the run keeps.
    const { userExternalId } = reader.account;
    if (
      snapshot === null ||
      !snapshot.sourcePipelineIds.some(
        (pipelineId) =>
          workflowSnapshotPipelineKey(userExternalId, pipelineId) ===
          pipelineKey,
      )
    )
      throw NOT_FOUND();
    return {
      // The person's own workflow, as `definitionOwnerField` names one.
      definition: snapshotDefinition(params.definitionId, snapshot, 'personal'),
      packageDigest: null,
    };
  };
}

export const PRISMA_CLOUD_RUN_WORKFLOW_SNAPSHOTS: CloudRunWorkflowSnapshotSource =
  {
    async read({ contentHash, runOwner, userExternalId }) {
      const row = await prisma.cloudWorkflowSnapshot.findFirst({
        where: {
          pinKey: `${contentHash}:none`,
          user: { externalId: userExternalId },
        },
        select: {
          userId: true,
          document: true,
          createdAt: true,
          updatedAt: true,
          schedules: {
            where: { runOwner },
            select: { name: true, sourcePipelineId: true },
            orderBy: { id: 'asc' },
            // A person keeps at most 500 cloud schedules.
            take: 500,
          },
        },
      });
      if (row === null) return null;
      // A slot that fired before its schedule moved to another workflow
      // still runs the one it pinned (CAN-6914): its unsettled firing pins
      // it too, for the owner and pipeline it froze.
      // Each pipeline once, however many of its slots wait: the set is
      // bounded by the person's pipelines, never cut short.
      const fired = FiredPipelinesSchema.parse(
        await prisma.$queryRaw(Prisma.sql`
          SELECT DISTINCT f.launch ->> 'sourcePipelineId' AS "sourcePipelineId"
            FROM web_core_cloud_schedule_firings f
           WHERE f.user_id = ${row.userId}
             AND f.status IN ('WAITING'::"WebCoreCloudScheduleFiringStatus",
                              'LAUNCHING'::"WebCoreCloudScheduleFiringStatus")
             AND f.launch -> 'workflow' ->> 'contentHash' = ${contentHash}
             AND f.launch -> 'workflow' ->> 'packageDigest' IS NULL
             AND f.launch ->> 'runOwner' = ${runOwner}
        `),
      ).flatMap((pinned) =>
        pinned.sourcePipelineId === null ? [] : [pinned.sourcePipelineId],
      );
      const sourcePipelineIds = [
        ...new Set([
          ...row.schedules.map((schedule) => schedule.sourcePipelineId),
          ...fired,
        ]),
      ];
      if (sourcePipelineIds.length === 0) return null;
      return {
        document: row.document,
        name: row.schedules[0]?.name ?? 'Workflow',
        sourcePipelineIds,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    },
  };
