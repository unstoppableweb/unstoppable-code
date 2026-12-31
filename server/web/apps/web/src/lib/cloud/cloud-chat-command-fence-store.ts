import { Prisma } from '../../../generated/client';

export const PENDING_LEASE_SECONDS = 120;

export type ChatCommandFenceState = 'none' | 'pending' | 'settled';

export interface ChatCommandFenceStore {
  begin(
    chatExternalId: string,
    commandId: string,
    attemptId: string,
  ): Promise<boolean>;
  renew(
    chatExternalId: string,
    commandId: string,
    attemptId: string,
  ): Promise<boolean>;
  fenceState(
    chatExternalId: string,
    commandId: string,
  ): Promise<ChatCommandFenceState>;
  release(
    chatExternalId: string,
    commandId: string,
    attemptId: string,
  ): Promise<void>;
  settle(
    chatExternalId: string,
    commandId: string,
    attemptId: string,
  ): Promise<boolean>;
  sessionIds(chatExternalId: string): Promise<readonly string[]>;
}

const LEASE_CUTOFF = Prisma.sql`CURRENT_TIMESTAMP(3) - (${PENDING_LEASE_SECONDS}::int * INTERVAL '1 second')`;

const attemptRow = (
  chatExternalId: string,
  commandId: string,
  attemptId: string,
): Prisma.Sql => Prisma.sql`c."id" = f."chat_id"
  AND c."external_id" = ${chatExternalId}::uuid
  AND f."command_id" = ${commandId}
  AND f."attempt_id" = ${attemptId}::uuid`;

export interface ChatCommandFenceDb {
  $executeRaw(query: Prisma.Sql): Promise<number>;
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
}

export function createChatCommandFenceStore(
  db: ChatCommandFenceDb,
): ChatCommandFenceStore {
  return {
    async begin(chatExternalId, commandId, attemptId) {
      const written = await db.$executeRaw(Prisma.sql`
      INSERT INTO "cloud_chat_command_fences" ("chat_id", "command_id", "attempt_id")
      SELECT "id", ${commandId}, ${attemptId}::uuid FROM "cloud_chats"
      WHERE "external_id" = ${chatExternalId}::uuid`);
      return written === 1;
    },
    async renew(chatExternalId, commandId, attemptId) {
      const renewed = await db.$executeRaw(Prisma.sql`
      UPDATE "cloud_chat_command_fences" f SET "updated_at" = CURRENT_TIMESTAMP(3)
      FROM "cloud_chats" c
      WHERE ${attemptRow(chatExternalId, commandId, attemptId)}
        AND f."superseded_at" IS NULL
        AND f."updated_at" > ${LEASE_CUTOFF}`);
      return renewed === 1;
    },
    async fenceState(chatExternalId, commandId) {
      const [row] = await db.$queryRaw<
        { settled: boolean | null; pending: boolean | null }[]
      >(Prisma.sql`
      SELECT bool_or(f."superseded_at" IS NOT NULL) AS "settled",
        bool_or(f."superseded_at" IS NULL AND f."updated_at" > ${LEASE_CUTOFF}) AS "pending"
      FROM "cloud_chat_command_fences" f
      JOIN "cloud_chats" c ON c."id" = f."chat_id"
      WHERE c."external_id" = ${chatExternalId}::uuid
        AND f."command_id" = ${commandId}`);
      if (row?.settled === true) return 'settled';
      return row?.pending === true ? 'pending' : 'none';
    },
    async release(chatExternalId, commandId, attemptId) {
      await db.$executeRaw(Prisma.sql`
      DELETE FROM "cloud_chat_command_fences" f USING "cloud_chats" c
      WHERE ${attemptRow(chatExternalId, commandId, attemptId)}
        AND f."superseded_at" IS NULL`);
    },
    async settle(chatExternalId, commandId, attemptId) {
      const settled = await db.$executeRaw(Prisma.sql`
      UPDATE "cloud_chat_command_fences" f SET
        "superseded_at" = CURRENT_TIMESTAMP(3),
        "updated_at" = CURRENT_TIMESTAMP(3)
      FROM "cloud_chats" c
      WHERE ${attemptRow(chatExternalId, commandId, attemptId)}
        AND f."superseded_at" IS NULL
        AND f."updated_at" > ${LEASE_CUTOFF}`);
      return settled === 1;
    },
    async sessionIds(chatExternalId) {
      const rows = await db.$queryRaw<{ sessionId: string }[]>(Prisma.sql`
      SELECT "core_agent_session_id" AS "sessionId" FROM "cloud_chats"
      WHERE "external_id" = ${chatExternalId}::uuid
        AND "core_agent_session_id" IS NOT NULL
      UNION
      SELECT h."core_agent_session_id" AS "sessionId"
      FROM "cloud_chat_core_sessions" h
      JOIN "cloud_chats" c ON c."id" = h."chat_id"
      WHERE c."external_id" = ${chatExternalId}::uuid
        AND h."core_purged_at" IS NULL`);
      return rows.map((row) => row.sessionId);
    },
  };
}
