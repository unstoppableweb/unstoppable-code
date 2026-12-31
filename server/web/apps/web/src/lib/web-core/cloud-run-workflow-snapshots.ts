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

export interface CloudRunWorkflowSnapshot {
  readonly document: string;
  readonly name: string;
  readonly sourcePipelineIds: readonly string[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CloudRunWorkflowSnapshotSource {
  read(input: {
    readonly contentHash: string;
    readonly runOwner: string;
    readonly userExternalId: string;
  }): Promise<CloudRunWorkflowSnapshot | null>;
}

const FiredPipelinesSchema = z.array(
  z.object({ sourcePipelineId: z.string().min(1).max(512).nullable() }),
);

const NOT_FOUND = (): Error =>
  refuse('not_found', 'This workflow was not found.', {
    code: 'core.pipeline.definitionNotFound',
  });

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
            take: 500,
          },
        },
      });
      if (row === null) return null;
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
