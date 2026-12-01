import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { canonicalJson } from './audit';
import { TOOL_RESULT_MAX_BYTES } from './tool-errors';
import type { ServerAuthorizedToolContext } from './types';

export const CLOUD_WRITE_CLAIM_LEASE_SECONDS = 60;

const OPERATION_KEY_MAX_LENGTH = 128;
// Any returnable tool result fits; the DB's 128 KiB check leaves headroom for jsonb::text expansion.
const RESULT_JSON_MAX_BYTES = TOOL_RESULT_MAX_BYTES;
const RESULT_JSON_MAX_KIB = RESULT_JSON_MAX_BYTES / 1024;
const CLAIM_RETRY_LIMIT = 3;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CLOUD_WRITE_ID_NAMESPACE = '26ed97c2-1d23-4d95-918c-9ee13fcfc543';
const CLOUD_WRITE_ID_NAMESPACE_BYTES = Buffer.from(
  CLOUD_WRITE_ID_NAMESPACE.replace(/-/g, ''),
  'hex',
);

export type CloudWriteClaim =
  | { kind: 'new'; claimToken: string }
  | { kind: 'resume'; claimToken: string }
  | { kind: 'in_progress' }
  | { kind: 'replay'; result: unknown }
  | { kind: 'conflict' };

export class CloudWriteClaimLostError extends Error {
  constructor() {
    super('Write receipt claim was lost before completion.');
    this.name = 'CloudWriteClaimLostError';
  }
}

type ExistingReceipt = {
  argumentsHash: string;
  status: 'PENDING' | 'COMPLETED';
  resultJson: unknown;
  claimToken: string;
  claimIsLive: boolean;
};

function validateOperationKey(operationKey: string): void {
  const length = [...operationKey].length;
  if (length < 1 || length > OPERATION_KEY_MAX_LENGTH) {
    throw new TypeError(
      `Write operationKey must be 1 to ${OPERATION_KEY_MAX_LENGTH} characters.`,
    );
  }
}

/** SHA-256 hex of validated arguments in canonical key order. */
export function cloudWriteArgumentsHash(args: unknown): string {
  return createHash('sha256').update(canonicalJson(args), 'utf8').digest('hex');
}

/** A stable UUIDv5 for a cloud write resource or request. */
export function deterministicCloudWriteId(
  context: ServerAuthorizedToolContext,
  input: {
    toolName: string;
    operationKey: string;
    /** Existing cloud purposes stay byte-for-byte stable; remote tools use scoped step/attempt labels. */
    purpose: string;
  },
): string {
  validateOperationKey(input.operationKey);
  if (
    input.purpose.length < 1 ||
    input.purpose.length > 256 ||
    !/^[\x21-\x7e]+$/.test(input.purpose)
  ) {
    throw new TypeError(
      'Write purpose must be 1 to 256 printable ASCII characters.',
    );
  }
  const name = JSON.stringify([
    context.connection.externalId,
    input.toolName,
    input.operationKey,
    input.purpose,
  ]);
  const digest = createHash('sha1')
    .update(CLOUD_WRITE_ID_NAMESPACE_BYTES)
    .update(name, 'utf8')
    .digest();
  digest.writeUInt8((digest.readUInt8(6) & 0x0f) | 0x50, 6);
  digest.writeUInt8((digest.readUInt8(8) & 0x3f) | 0x80, 8);

  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Insert a request receipt if absent, then inspect the winning row. The
 * unique key, rather than process-local coordination, arbitrates concurrent
 * claims across web instances. Pending receipts can only be resumed after
 * their database-clock lease expires and the caller atomically takes it over.
 */
export async function claimCloudWriteReceipt(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; operationKey: string; argumentsHash: string },
): Promise<CloudWriteClaim> {
  validateOperationKey(input.operationKey);
  if (!SHA256_HEX_PATTERN.test(input.argumentsHash)) {
    throw new TypeError('Write argumentsHash must be lowercase SHA-256 hex.');
  }

  const db = context.db ?? prisma;

  for (let attempt = 0; attempt < CLAIM_RETRY_LIMIT; attempt += 1) {
    const claimToken = randomUUID();
    const inserted = await db.$queryRaw<
      Array<{ claimToken: string }>
    >(Prisma.sql`
      INSERT INTO "agent_cloud_write_receipts" (
        "agent_connection_id", "tool_name", "operation_key", "arguments_hash",
        "status", "claim_token", "claimed_at"
      ) VALUES (
        ${context.connection.id},
        ${input.toolName}, ${input.operationKey}, ${input.argumentsHash},
        'PENDING', ${claimToken}::uuid, now()
      )
      ON CONFLICT ("agent_connection_id", "tool_name", "operation_key") DO NOTHING
      RETURNING "claim_token" AS "claimToken"
    `);
    const [newClaim] = inserted;
    if (newClaim !== undefined) {
      return { kind: 'new', claimToken: newClaim.claimToken };
    }

    const existingRows = await db.$queryRaw<ExistingReceipt[]>(Prisma.sql`
      SELECT
        "arguments_hash" AS "argumentsHash",
        "status",
        "result_json" AS "resultJson",
        "claim_token" AS "claimToken",
        ("claimed_at" >= now() - (${CLOUD_WRITE_CLAIM_LEASE_SECONDS} * interval '1 second'))
          AS "claimIsLive"
      FROM "agent_cloud_write_receipts"
      WHERE "agent_connection_id" = ${context.connection.id}
        AND "tool_name" = ${input.toolName}
        AND "operation_key" = ${input.operationKey}
      LIMIT 1
    `);
    const [existing] = existingRows;
    // An abandon may delete a PENDING row after the conflicting insert waits
    // for its competing transaction. Retry the upsert in that narrow race.
    if (existing === undefined) continue;
    if (existing.argumentsHash !== input.argumentsHash) {
      return { kind: 'conflict' };
    }
    if (existing.status === 'PENDING') {
      if (existing.claimIsLive) return { kind: 'in_progress' };

      const resumedClaimToken = randomUUID();
      const resumedRows = await db.$queryRaw<Array<{ claimToken: string }>>(
        Prisma.sql`
          UPDATE "agent_cloud_write_receipts"
          SET
            "claim_token" = ${resumedClaimToken}::uuid,
            "claimed_at" = now(),
            "updated_at" = now()
          WHERE "agent_connection_id" = ${context.connection.id}
            AND "tool_name" = ${input.toolName}
            AND "operation_key" = ${input.operationKey}
            AND "status" = 'PENDING'
            AND "claim_token" = ${existing.claimToken}::uuid
            AND "claimed_at" < now() - (${CLOUD_WRITE_CLAIM_LEASE_SECONDS} * interval '1 second')
          RETURNING "claim_token" AS "claimToken"
        `,
      );
      const [resumedClaim] = resumedRows;
      if (resumedClaim !== undefined) {
        return { kind: 'resume', claimToken: resumedClaim.claimToken };
      }

      // A competing claimant or completion changed this row while we waited.
      // Read the new winner before reporting any execution permission.
      continue;
    }
    if (existing.status === 'COMPLETED') {
      return { kind: 'replay', result: existing.resultJson };
    }
  }

  throw new Error('Could not read a write receipt after a concurrent change.');
}

async function completeWithDatabase(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  input: {
    connectionId: number;
    toolName: string;
    operationKey: string;
    claimToken: string;
    serializedResult: string;
  },
): Promise<unknown> {
  const updated = await db.$queryRaw<Array<{ resultJson: unknown }>>(Prisma.sql`
    UPDATE "agent_cloud_write_receipts"
    SET
      "status" = 'COMPLETED',
      "result_json" = ${input.serializedResult}::jsonb,
      "completed_at" = now(),
      "updated_at" = now()
    WHERE "agent_connection_id" = ${input.connectionId}
      AND "tool_name" = ${input.toolName}
      AND "operation_key" = ${input.operationKey}
      AND "status" = 'PENDING'
      AND "claim_token" = ${input.claimToken}::uuid
    RETURNING "result_json" AS "resultJson"
  `);
  const [settled] = updated;
  if (settled !== undefined) return settled.resultJson;

  // This is a second statement in the same READ COMMITTED transaction so a
  // concurrent winner committed before our UPDATE is visible here.
  const completed = await db.$queryRaw<
    Array<{ resultJson: unknown }>
  >(Prisma.sql`
    SELECT "result_json" AS "resultJson"
    FROM "agent_cloud_write_receipts"
    WHERE "agent_connection_id" = ${input.connectionId}
      AND "tool_name" = ${input.toolName}
      AND "operation_key" = ${input.operationKey}
      AND "status" = 'COMPLETED'
    LIMIT 1
  `);
  const [winner] = completed;
  if (winner !== undefined) return winner.resultJson;

  throw new CloudWriteClaimLostError();
}

/** Settle a pending receipt using the database clock; the first result wins. */
export async function completeCloudWriteReceipt(
  context: ServerAuthorizedToolContext,
  input: {
    toolName: string;
    operationKey: string;
    claimToken: string;
    result: unknown;
  },
): Promise<unknown> {
  validateOperationKey(input.operationKey);
  const serializedResult = JSON.stringify(input.result);
  if (serializedResult === undefined) {
    throw new TypeError('Write receipt result must be JSON serializable.');
  }
  if (Buffer.byteLength(serializedResult, 'utf8') > RESULT_JSON_MAX_BYTES) {
    throw new RangeError(
      `Write receipt result exceeds the ${RESULT_JSON_MAX_KIB} KiB UTF-8 JSON limit.`,
    );
  }

  const completionInput = {
    connectionId: context.connection.id,
    toolName: input.toolName,
    operationKey: input.operationKey,
    claimToken: input.claimToken,
    serializedResult,
  };
  const db = context.db ?? prisma;
  if ('$transaction' in db) {
    return db.$transaction((transaction) =>
      completeWithDatabase(transaction, completionInput),
    );
  }
  return completeWithDatabase(db, completionInput);
}

/** Read the pending receipt's progress only while this attempt still owns it. */
export async function readCloudWriteReceiptProgress(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; operationKey: string; claimToken: string },
): Promise<unknown | null> {
  validateOperationKey(input.operationKey);
  const db = context.db ?? prisma;
  const rows = await db.$queryRaw<Array<{ progressJson: unknown }>>(Prisma.sql`
    SELECT "result_json" AS "progressJson"
    FROM "agent_cloud_write_receipts"
    WHERE "agent_connection_id" = ${context.connection.id}
      AND "tool_name" = ${input.toolName}
      AND "operation_key" = ${input.operationKey}
      AND "status" = 'PENDING'
      AND "claim_token" = ${input.claimToken}::uuid
    LIMIT 1
  `);
  const [row] = rows;
  if (row === undefined || row.progressJson === null) return null;
  return row.progressJson;
}

/** Persist bounded JSON progress under the current pending claim. */
export async function writeCloudWriteReceiptProgress(
  context: ServerAuthorizedToolContext,
  input: {
    toolName: string;
    operationKey: string;
    claimToken: string;
    progress: unknown;
  },
): Promise<void> {
  validateOperationKey(input.operationKey);
  const serializedProgress = JSON.stringify(input.progress);
  if (serializedProgress === undefined) {
    throw new TypeError('Write receipt progress must be JSON serializable.');
  }
  if (Buffer.byteLength(serializedProgress, 'utf8') > RESULT_JSON_MAX_BYTES) {
    throw new RangeError(
      `Write receipt progress exceeds the ${RESULT_JSON_MAX_KIB} KiB UTF-8 JSON limit.`,
    );
  }
  const db = context.db ?? prisma;
  const updated = await db.$executeRaw(Prisma.sql`
    UPDATE "agent_cloud_write_receipts"
    SET "result_json" = ${serializedProgress}::jsonb,
      "updated_at" = now()
    WHERE "agent_connection_id" = ${context.connection.id}
      AND "tool_name" = ${input.toolName}
      AND "operation_key" = ${input.operationKey}
      AND "status" = 'PENDING'
      AND "claim_token" = ${input.claimToken}::uuid
  `);
  if (updated === 0) throw new CloudWriteClaimLostError();
}

/** Delete only an unsettled receipt, scoped to this connection, tool, and key. */
export async function abandonCloudWriteReceipt(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; operationKey: string; claimToken: string },
): Promise<void> {
  validateOperationKey(input.operationKey);
  const db = context.db ?? prisma;
  await db.$executeRaw(Prisma.sql`
    DELETE FROM "agent_cloud_write_receipts"
    WHERE "agent_connection_id" = ${context.connection.id}
      AND "tool_name" = ${input.toolName}
      AND "operation_key" = ${input.operationKey}
      AND "status" = 'PENDING'
      AND "claim_token" = ${input.claimToken}::uuid
  `);
}
