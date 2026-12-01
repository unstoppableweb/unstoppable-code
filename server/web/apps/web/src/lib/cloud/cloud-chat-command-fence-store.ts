// The cloud chat command fence store (CAN-6856): the rows
// `cloud-chat-command-fence.ts` reads and writes. Kept free of the app's
// Prisma client and Core facade so the Web E2E store spec runs this exact
// SQL against a real PostgreSQL.

import { Prisma } from '../../../generated/client';

/** How long a running supersede's fence holds unless a step renews it. */
export const PENDING_LEASE_SECONDS = 120;

/**
 * A command's fence: settled once any supersede of it settled, pending while
 * any supersede of it runs (its lease live), none otherwise.
 */
export type ChatCommandFenceState = 'none' | 'pending' | 'settled';

/**
 * The chat rows supersede reads and writes; Prisma outside tests. Each
 * supersede attempt owns its own fence row, so one attempt's failure never
 * lifts the fence another attempt of the same command still holds.
 */
export interface ChatCommandFenceStore {
  /** Writes the attempt's pending fence; false when the chat is gone. */
  begin(
    chatExternalId: string,
    commandId: string,
    attemptId: string,
  ): Promise<boolean>;
  /**
   * Renews the attempt's lease; false once it lapsed or was released, which
   * a later renewal never revives, so the attempt can't settle.
   */
  renew(
    chatExternalId: string,
    commandId: string,
    attemptId: string,
  ): Promise<boolean>;
  fenceState(
    chatExternalId: string,
    commandId: string,
  ): Promise<ChatCommandFenceState>;
  /** Removes the attempt's pending fence; a settled one stays. */
  release(
    chatExternalId: string,
    commandId: string,
    attemptId: string,
  ): Promise<void>;
  /**
   * Settles the attempt's fence while its lease is live: true. False when it
   * lapsed or was released, since a send may have passed meanwhile.
   */
  settle(
    chatExternalId: string,
    commandId: string,
    attemptId: string,
  ): Promise<boolean>;
  /**
   * The chat's current session and every session it recorded leaving, read
   * at once; a session Core already purged can accept nothing and is left
   * out.
   */
  sessionIds(chatExternalId: string): Promise<readonly string[]>;
}

/** A pending row's lease cutoff, on the database's clock. */
const LEASE_CUTOFF = Prisma.sql`CURRENT_TIMESTAMP(3) - (${PENDING_LEASE_SECONDS}::int * INTERVAL '1 second')`;

/** The attempt's own row, joined to its chat. */
const attemptRow = (
  chatExternalId: string,
  commandId: string,
  attemptId: string,
): Prisma.Sql => Prisma.sql`c."id" = f."chat_id"
  AND c."external_id" = ${chatExternalId}::uuid
  AND f."command_id" = ${commandId}
  AND f."attempt_id" = ${attemptId}::uuid`;

/** The two raw queries the store makes; Prisma outside tests. */
export interface ChatCommandFenceDb {
  $executeRaw(query: Prisma.Sql): Promise<number>;
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
}

/**
 * The fence store over `db`. Its SQL is the store's whole guarantee (the
 * lease cutoff on the database's clock, one row per attempt, settled over
 * pending), so it runs as is against a real PostgreSQL in the Web E2E
 * `command-fence-store.spec.mjs`.
 */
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
      // A pending row's `updated_at` is its lease; a lapsed one stays lapsed.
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
      // One statement, so a session move, which updates the chat row and
      // records the session it left in one transaction, is seen whole.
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
