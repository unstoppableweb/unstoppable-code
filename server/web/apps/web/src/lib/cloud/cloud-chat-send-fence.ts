import { randomUUID } from 'node:crypto';
import { Prisma } from '../../../generated/client';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from './cloud-errors';
import {
  assertChatCommandNotSuperseded,
  ChatSendSupersededError,
  ChatSendSupersedePendingError,
  coreCommandFencedRefusal,
  isCoreCommandFencedError,
  type ChatCommandFenceStore,
} from './cloud-chat-command-fence';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const log = loggerFor('cloud/chat-send-fence');

export const SEND_LEASE_MS = 5 * 60_000;
export const ARCHIVE_CLAIM_MS = 30_000;
export const ARCHIVE_CLAIM_MARGIN_MS = 10_000;
const CLAIM_POLL_MS = 250;

export interface SendFenceDb {
  $executeRaw(query: Prisma.Sql): Promise<number>;
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
}

const iso = (time: Date): string => time.toISOString();
const at = (time: Date): Prisma.Sql => Prisma.sql`${iso(time)}::timestamp(3)`;

function liveAdmissions(now: Date, exceptId?: string): Prisma.Sql {
  return Prisma.sql`COALESCE((
      SELECT jsonb_agg("admission") FROM jsonb_array_elements("turn_send_admissions") AS "admission"
      WHERE "admission"->>'until' > ${iso(now)}
        ${exceptId === undefined ? Prisma.empty : Prisma.sql`AND "admission"->>'id' <> ${exceptId}`}
    ), '[]'::jsonb)`;
}

export function sendEnterSql(
  chatExternalId: string,
  admissionId: string,
  now: Date,
): Prisma.Sql {
  const until = new Date(now.getTime() + SEND_LEASE_MS);
  return Prisma.sql`UPDATE "cloud_chats" SET
    "turn_send_admissions" = ${liveAdmissions(now, admissionId)}
      || jsonb_build_array(jsonb_build_object('id', ${admissionId}::text, 'until', ${iso(until)}::text))
    WHERE "external_id" = ${chatExternalId}::uuid
      AND "archived_at" IS NULL
      AND ("archive_claim_until" IS NULL OR "archive_claim_until" < ${at(now)})`;
}

export function sendExitSql(
  chatExternalId: string,
  admissionId: string,
  now: Date,
): Prisma.Sql {
  return Prisma.sql`UPDATE "cloud_chats" SET
    "turn_send_admissions" = ${liveAdmissions(now, admissionId)}
    WHERE "external_id" = ${chatExternalId}::uuid`;
}

function noLiveAdmission(now: Date): Prisma.Sql {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements("turn_send_admissions") AS "admission"
    WHERE "admission"->>'until' > ${iso(now)})`;
}

export function archiveClaimSql(
  chatExternalIds: readonly string[],
  now: Date,
  until: Date,
): Prisma.Sql {
  return Prisma.sql`WITH "target" AS (
      SELECT "id",
        "archived_at" IS NULL
          AND ("archive_claim_until" IS NULL OR "archive_claim_until" < ${at(now)})
          AND ${noLiveAdmission(now)} AS "free"
      FROM "cloud_chats"
      WHERE "external_id" = ANY(${[...chatExternalIds]}::uuid[])
      FOR UPDATE
    )
    UPDATE "cloud_chats" SET "archive_claim_until" = ${at(until)}
    FROM "target"
    WHERE "cloud_chats"."id" = "target"."id"
      AND (SELECT count(*) FROM "target") = ${chatExternalIds.length}
      AND NOT EXISTS (SELECT 1 FROM "target" WHERE "target"."free" IS NOT TRUE)
    RETURNING "cloud_chats"."external_id"::text AS "externalId"`;
}

export function archiveHeldSql(
  chatExternalIds: readonly string[],
  held: Date,
  now: Date,
): Prisma.Sql {
  const latest = new Date(now.getTime() + ARCHIVE_CLAIM_MARGIN_MS);
  return Prisma.sql`SELECT "external_id"::text AS "externalId" FROM "cloud_chats"
    WHERE "external_id" = ANY(${[...chatExternalIds]}::uuid[])
      AND ("archive_claim_until" = ${at(held)}
        AND "archive_claim_until" > ${at(latest)}) IS TRUE
    FOR UPDATE`;
}

export function archiveReleaseSql(
  chatExternalIds: readonly string[],
  held: Date,
): Prisma.Sql {
  return Prisma.sql`UPDATE "cloud_chats" SET "archive_claim_until" = NULL
    WHERE "external_id" = ANY(${[...chatExternalIds]}::uuid[])
      AND "archive_claim_until" = ${at(held)}`;
}

function sendingSql(chatExternalIds: readonly string[], now: Date): Prisma.Sql {
  return Prisma.sql`SELECT "external_id"::text AS "externalId" FROM "cloud_chats"
    WHERE "external_id" = ANY(${[...chatExternalIds]}::uuid[])
      AND NOT ${noLiveAdmission(now)}`;
}

function archivedSql(chatExternalId: string): Prisma.Sql {
  return Prisma.sql`SELECT "archived_at" AS "archivedAt"
    FROM "cloud_chats" WHERE "external_id" = ${chatExternalId}::uuid`;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class ChatSendArchivedError extends CloudNotFoundError {
  constructor() {
    super('chat not found');
  }
}

export class ChatSendHeldError extends CloudLifecycleConflictError {
  constructor() {
    super('This chat is being archived. Reload and try again.');
  }
}

export function isChatSendFenceRefusal(error: unknown): boolean {
  return (
    error instanceof ChatSendArchivedError ||
    error instanceof ChatSendHeldError ||
    error instanceof ChatSendSupersededError ||
    error instanceof ChatSendSupersedePendingError
  );
}

export type ChatSendRequest = <R>(request: () => Promise<R>) => Promise<R>;

export async function withChatSendFence<T>(
  chatExternalId: string,
  dispatch: (send: ChatSendRequest) => Promise<T>,
  db: SendFenceDb = prisma,
  supersede: {
    readonly commandId?: string;
    readonly store?: ChatCommandFenceStore;
  } = {},
): Promise<T> {
  const admissionId = randomUUID();
  await admit(db, chatExternalId, admissionId);
  let acceptanceUnknown = false;
  const send: ChatSendRequest = async (request) => {
    await admit(db, chatExternalId, admissionId);
    await assertChatCommandNotSuperseded(
      chatExternalId,
      supersede.commandId,
      supersede.store,
    );
    try {
      return await request();
    } catch (error) {
      if (coreMayStillAccept(error)) acceptanceUnknown = true;
      if (supersede.commandId !== undefined && isCoreCommandFencedError(error))
        throw await coreCommandFencedRefusal(
          chatExternalId,
          supersede.commandId,
          supersede.store,
        );
      throw error;
    }
  };
  try {
    return await dispatch(send);
  } finally {
    if (!acceptanceUnknown) await leave(db, chatExternalId, admissionId);
  }
}

async function admit(
  db: SendFenceDb,
  chatExternalId: string,
  admissionId: string,
): Promise<void> {
  const deadline = Date.now() + ARCHIVE_CLAIM_MS + ARCHIVE_CLAIM_MARGIN_MS;
  while (
    (await db.$executeRaw(
      sendEnterSql(chatExternalId, admissionId, new Date()),
    )) !== 1
  ) {
    const [row] = await db.$queryRaw<{ archivedAt: Date | null }[]>(
      archivedSql(chatExternalId),
    );
    if (row === undefined || row.archivedAt !== null)
      throw new ChatSendArchivedError();
    if (Date.now() >= deadline) throw new ChatSendHeldError();
    await sleep(CLAIM_POLL_MS);
  }
}

export function coreMayStillAccept(error: unknown): boolean {
  return !(
    error instanceof CoreApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

async function leave(
  db: SendFenceDb,
  chatExternalId: string,
  admissionId: string,
): Promise<void> {
  try {
    await db.$executeRaw(sendExitSql(chatExternalId, admissionId, new Date()));
  } catch (error) {
    log.warn('cloud chat send admission was not removed', {
      chatExternalId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export class ChatArchiveClaimError extends Error {
  constructor(readonly sendingChatId: string | null) {
    super(
      sendingChatId === null
        ? 'The chat could not be held for the archive.'
        : `Chat ${sendingChatId} is starting a turn.`,
    );
    this.name = 'ChatArchiveClaimError';
  }
}

export async function withChatArchiveClaim<T>(
  chatExternalIds: readonly string[],
  run: (confirm: (tx: SendFenceDb) => Promise<void>) => Promise<T>,
  db: SendFenceDb = prisma,
): Promise<T> {
  const now = new Date();
  const held = new Date(now.getTime() + ARCHIVE_CLAIM_MS);
  const claimed = await db.$queryRaw<{ externalId: string }[]>(
    archiveClaimSql(chatExternalIds, now, held),
  );
  if (claimed.length !== chatExternalIds.length) {
    const sending = await db.$queryRaw<{ externalId: string }[]>(
      sendingSql(chatExternalIds, now),
    );
    throw new ChatArchiveClaimError(sending[0]?.externalId ?? null);
  }
  const confirm = async (tx: SendFenceDb): Promise<void> => {
    const still = await tx.$queryRaw<{ externalId: string }[]>(
      archiveHeldSql(chatExternalIds, held, new Date()),
    );
    if (still.length !== chatExternalIds.length)
      throw new ChatArchiveClaimError(null);
  };
  try {
    return await run(confirm);
  } finally {
    try {
      await db.$executeRaw(archiveReleaseSql(chatExternalIds, held));
    } catch (error) {
      log.warn('cloud chat archive claim was not released', {
        chatExternalIds,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
