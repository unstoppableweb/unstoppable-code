// ---------------------------------------------------------------------------
// The retention sweep's store (CAN-6870, plan CP-53): reads one cloud run
// under the locks its writers take, in their order, and makes the sweep's
// writes in that transaction. See `cloud-run-retention.ts` for the rules.
//
// Lock order: the run's delegation rows (`FOR UPDATE`, as `withLeaseFence`,
// grants and renewals take them), then its operation row, then its
// supervision row. Every run record writer takes a delegation row before the
// operation row, or the operation row alone, and the supervisor's claim and
// saves take only the supervision row, so the sweep waits for a writer in
// flight and never deadlocks with one.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  CLOUD_RUN_CHILD_CAPABILITIES_OPERATION,
  cloudRunChildCapabilityPrincipal,
} from './cloud-run-child-capabilities';
import {
  CLOUD_RUN_SUPERVISION_PHASES,
  type CloudRunSupervisionPhase,
} from './cloud-run-supervision';
import {
  cloudRunObjectPrefix,
  type CloudRunCleanupFacts,
  type CloudRunCleanupSupervision,
  type CloudRunCleanupWrites,
  type CloudRunRetentionStore,
} from './cloud-run-retention';
import { WEB_CORE_PIPELINE_RUN_KIND } from './run-records';

const uuid = z.string().uuid();

const TERMINAL = Prisma.sql`('COMPLETED'::"WebCoreOperationStatus",
  'FAILED'::"WebCoreOperationStatus", 'CANCELLED'::"WebCoreOperationStatus")`;

/** A supervision that holds no incarnation, by its columns. */
const IDLE_SUPERVISION = Prisma.sql`(s."phase" = 'ENDED'::"WebCoreRunSupervisionPhase"
  OR (s."phase" = 'PAUSED'::"WebCoreRunSupervisionPhase"
      AND s."incarnation_id" IS NULL))`;

function phaseOf(row: string): CloudRunSupervisionPhase {
  const phase = CLOUD_RUN_SUPERVISION_PHASES.find(
    (candidate) => candidate.toUpperCase() === row,
  );
  if (phase === undefined) throw new Error(`Unknown supervision phase ${row}.`);
  return phase;
}

const CandidateRowsSchema = z.array(z.object({ id: z.string() }));

const DelegationRowsSchema = z.array(
  z.object({ id: z.number().int(), external_id: z.string() }),
);

const OperationRowsSchema = z.array(
  z.object({ status: z.string(), retain_until: z.date().nullable() }),
);

const SupervisionRowsSchema = z.array(
  z.object({
    id: z.number().int(),
    phase: z.string(),
    incarnation_id: z.string().nullable(),
    locked_until: z.date().nullable(),
    staged: z.boolean(),
  }),
);

const StrayRowsSchema = z.array(z.object({ object_key: z.string() }));

const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

export const PRISMA_CLOUD_RUN_RETENTION_STORE: CloudRunRetentionStore = {
  async candidates({ now, orphanLeaseGraceMs, limit, exclude }) {
    const unrenewedSince = new Date(now.getTime() - orphanLeaseGraceMs);
    const left = exclude.filter((id) => uuid.safeParse(id).success);
    // Runs whose cleanup failed a moment ago, so the ones behind them go on.
    const included = Prisma.sql`NOT (o."external_id" = ANY(${left}::uuid[]))`;
    // Each kind of due work is bounded on its own, so one kind that keeps
    // finding runs not fenced yet never starves the others.
    const rows: unknown = await prisma.$queryRaw(Prisma.sql`
      SELECT "id" FROM (
        (SELECT o."external_id"::text AS "id"
         FROM "web_core_operations" AS o
         WHERE o."kind" = ${WEB_CORE_PIPELINE_RUN_KIND}
           AND ${included}
           AND o."parent_id" IS NULL
           AND o."retain_until" <= ${now}
           AND NOT EXISTS (
             SELECT 1 FROM "web_core_run_supervisions" AS s
             WHERE s."operation_id" = o."id"
               AND s."phase" <> 'ENDED'::"WebCoreRunSupervisionPhase")
         ORDER BY o."retain_until"
         LIMIT ${limit})
        UNION
        (SELECT o."external_id"::text AS "id"
         FROM "web_core_operations" AS o
         WHERE o."kind" = ${WEB_CORE_PIPELINE_RUN_KIND}
           AND ${included}
           AND o."status" IN ${TERMINAL}
           AND EXISTS (
             SELECT 1 FROM "web_core_execution_checkpoints" AS c
             WHERE c."operation_id" = o."id")
           AND NOT EXISTS (
             SELECT 1 FROM "web_core_run_supervisions" AS s
             WHERE s."operation_id" = o."id"
               AND s."phase" <> 'ENDED'::"WebCoreRunSupervisionPhase")
         LIMIT ${limit})
        UNION
        (SELECT o."external_id"::text AS "id"
         FROM "web_core_delegation_leases" AS l
         JOIN "web_core_delegations" AS d ON d."id" = l."delegation_id"
         JOIN "web_core_operations" AS o ON o."id" = d."parent_operation_id"
         LEFT JOIN "web_core_run_supervisions" AS s
           ON s."operation_id" = o."id"
         WHERE l."released_at" IS NULL
           AND ${included}
           AND (l."expires_at" IS NULL OR l."expires_at" <= ${unrenewedSince})
           -- A child run's lease is its run's to release, once the run ended
           -- (CAN-6868): an ended child may hold it until its detail is kept.
           AND (o."parent_id" IS NULL OR EXISTS (
             SELECT 1 FROM "web_core_operations" AS r
             WHERE r."external_id" = o."root_external_id"
               AND r."status" IN ${TERMINAL}))
           AND ((s."id" IS NULL AND o."status" IN ${TERMINAL})
                OR ${IDLE_SUPERVISION})
         LIMIT ${limit})
        UNION
        (SELECT o."external_id"::text AS "id"
         FROM "web_core_runner_credentials" AS c
         JOIN "web_core_delegation_leases" AS l ON l."id" = c."lease_id"
         JOIN "web_core_delegations" AS d ON d."id" = l."delegation_id"
         JOIN "web_core_operations" AS o ON o."id" = d."parent_operation_id"
         WHERE c."revoked_at" IS NULL AND l."released_at" IS NOT NULL
           AND ${included}
         LIMIT ${limit})
        UNION
        (SELECT o."external_id"::text AS "id"
         FROM "web_core_run_supervisions" AS s
         JOIN "web_core_operations" AS o ON o."id" = s."operation_id"
         WHERE s."staging_envelope" IS NOT NULL
           AND ${included}
           AND ${IDLE_SUPERVISION}
           AND (s."locked_until" IS NULL OR s."locked_until" < ${now})
         LIMIT ${limit})
      ) AS due
      LIMIT ${limit}
    `);
    return CandidateRowsSchema.parse(rows).map((row) => row.id);
  },

  async settle(operationId, now, apply) {
    const parsed = uuid.safeParse(operationId);
    if (!parsed.success) return null;
    return prisma.$transaction(async (tx) => {
      const run = await tx.webCoreOperation.findUnique({
        where: { externalId: parsed.data },
        select: { id: true, externalId: true },
      });
      if (run === null) return null;
      // 1. The delegations, as every executor write takes them.
      const delegations = DelegationRowsSchema.parse(
        await tx.$queryRaw(Prisma.sql`
          SELECT "id", "external_id"::text AS "external_id"
          FROM "web_core_delegations"
          WHERE "parent_operation_id" = ${run.id}
          ORDER BY "id"
          FOR UPDATE
        `),
      );
      // 2. The operation.
      const operation = OperationRowsSchema.parse(
        await tx.$queryRaw(Prisma.sql`
          SELECT "status"::text AS "status", "retain_until"
          FROM "web_core_operations" WHERE "id" = ${run.id}
          FOR UPDATE
        `),
      )[0];
      if (operation === undefined) return null;
      // 3. The supervision, as the supervisor's claim and saves take it.
      const supervisionRow = SupervisionRowsSchema.parse(
        await tx.$queryRaw(Prisma.sql`
          SELECT "id", "phase"::text AS "phase", "incarnation_id",
                 "locked_until",
                 ("staging_envelope" IS NOT NULL) AS "staged"
          FROM "web_core_run_supervisions"
          WHERE "operation_id" = ${run.id}
          FOR UPDATE
        `),
      )[0];
      // Its child runs' delegations, whose objects go with it (CAN-6868).
      const childDelegations = DelegationRowsSchema.parse(
        await tx.$queryRaw(Prisma.sql`
          SELECT d."id", d."external_id"::text AS "external_id"
          FROM "web_core_delegations" AS d
          JOIN "web_core_operations" AS o ON o."id" = d."parent_operation_id"
          WHERE o."root_external_id" = ${run.externalId}::uuid
            AND o."id" <> ${run.id}
          ORDER BY d."id"
        `),
      );
      const delegationKeys = delegations.map((row) => row.id);
      const leases = await tx.webCoreDelegationLease.findMany({
        where: { delegationId: { in: delegationKeys } },
        select: {
          id: true,
          leaseEpoch: true,
          releasedAt: true,
          expiresAt: true,
          _count: {
            select: { runnerCredentials: { where: { revokedAt: null } } },
          },
        },
        orderBy: { id: 'asc' },
      });
      const checkpoints = await tx.webCoreExecutionCheckpoint.findMany({
        where: { operationId: run.id },
        select: { id: true, objectKey: true },
        orderBy: { id: 'asc' },
      });
      const patterns = delegations.map(
        (row) => `${cloudRunObjectPrefix(row.external_id)}%`,
      );
      const stray = StrayRowsSchema.parse(
        await tx.$queryRaw(Prisma.sql`
          SELECT "object_key" FROM "web_core_execution_artifacts"
          WHERE "operation_id" = ${run.id}
            AND NOT ("object_key" LIKE ANY(${patterns}::text[]))
          UNION
          SELECT "object_key" FROM "web_core_execution_checkpoints"
          WHERE "operation_id" = ${run.id}
            AND NOT ("object_key" LIKE ANY(${patterns}::text[]))
        `),
      );
      const supervision: CloudRunCleanupSupervision | null =
        supervisionRow === undefined
          ? null
          : {
              phase: phaseOf(supervisionRow.phase),
              incarnationId: supervisionRow.incarnation_id,
              claimedUntil: supervisionRow.locked_until,
              staged: supervisionRow.staged,
            };
      const facts: CloudRunCleanupFacts = {
        operationId: run.externalId,
        terminal: TERMINAL_STATUSES.has(operation.status),
        retainUntil: operation.retain_until,
        supervision,
        delegationIds: delegations.map((row) => row.external_id),
        childDelegationIds: childDelegations.map((row) => row.external_id),
        leases: leases.map((lease) => ({
          key: lease.id,
          leaseEpoch: lease.leaseEpoch,
          releasedAt: lease.releasedAt,
          expiresAt: lease.expiresAt,
          openCredentials: lease._count.runnerCredentials,
        })),
        checkpoints: checkpoints.map((checkpoint) => ({
          key: checkpoint.id,
          objectKey: checkpoint.objectKey,
        })),
        strayObjectKeys: stray.map((row) => row.object_key),
      };
      const writes: CloudRunCleanupWrites = {
        async releaseLeases(keys, at) {
          const ids = keys.filter((key) =>
            leases.some((lease) => lease.id === key),
          );
          // An orphaned epoch ends as expired: no one renewed it.
          await tx.webCoreRunnerCredential.updateMany({
            where: { leaseId: { in: ids }, revokedAt: null },
            data: { revokedAt: at, revokeReason: 'EXPIRED', updatedAt: at },
          });
          await tx.webCoreDelegationLease.updateMany({
            where: { id: { in: ids }, releasedAt: null },
            data: { releasedAt: at, releaseReason: 'EXPIRED', updatedAt: at },
          });
        },
        async revokeCredentials(keys, at) {
          const ids = keys.filter((key) =>
            leases.some((lease) => lease.id === key),
          );
          await tx.$executeRaw(Prisma.sql`
            UPDATE "web_core_runner_credentials" AS c
            SET "revoked_at" = ${at}, "revoke_reason" = l."release_reason",
                "updated_at" = ${at}
            FROM "web_core_delegation_leases" AS l
            WHERE c."lease_id" = l."id" AND l."id" = ANY(${ids}::int[])
              AND c."revoked_at" IS NULL AND l."released_at" IS NOT NULL
          `);
        },
        async clearStaging() {
          if (supervisionRow === undefined) return;
          await tx.webCoreRunSupervision.update({
            where: { id: supervisionRow.id },
            data: {
              stagingIncarnationId: null,
              stagingEnvelope: null,
              stagingKeyVersion: null,
            },
          });
        },
        async deleteCheckpoints(keys) {
          await tx.webCoreExecutionCheckpoint.deleteMany({
            where: { id: { in: [...keys] }, operationId: run.id },
          });
        },
        async deleteRun() {
          // Model routes and host waits name the run without a key that
          // cascades; a wait's saved answer holds the reply text. A child
          // run's routes name the child (CAN-6868), so its tree's go too.
          const tree = await tx.webCoreOperation.findMany({
            where: { rootExternalId: run.externalId },
            select: { externalId: true },
          });
          await tx.webCoreCloudRunModelRoute.deleteMany({
            where: {
              operationId: {
                in: [run.externalId, ...tree.map((op) => op.externalId)],
              },
            },
          });
          await tx.webCoreCloudRunHostWait.deleteMany({
            where: { operationId: run.externalId },
          });
          // A same-target child's recorded capabilities (CAN-6868) are
          // kept by run until the run goes, for its tree's runs too.
          await tx.webCoreIdempotencyRecord.deleteMany({
            where: {
              operation: CLOUD_RUN_CHILD_CAPABILITIES_OPERATION.name,
              principal: {
                in: [run.externalId, ...tree.map((op) => op.externalId)].map(
                  cloudRunChildCapabilityPrincipal,
                ),
              },
            },
          });
          // Its delegations, epochs, credentials, events, artifacts,
          // checkpoints, admission and supervision cascade.
          await tx.webCoreOperation.delete({ where: { id: run.id } });
        },
      };
      return apply(facts, writes);
    });
  },
};
