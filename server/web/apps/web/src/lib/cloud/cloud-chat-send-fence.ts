// ---------------------------------------------------------------------------
// The fence between a cloud chat's sends and an agent's archive (CAN-6332).
//
// An agent's `chat.archive` refuses a chat that runs work, which Core's
// session status decides. A send makes the chat run only once Core accepts
// its turn, so a send dispatching while the archive reads Core would be
// archived as it starts. The fence closes that window without holding a
// lock across a Core call:
//
// - A send records an admission on the chat row immediately before its Core
//   dispatch, and only while the chat is neither archived nor claimed for an
//   archive. It removes its admission once the dispatch returns or throws.
// - An agent's archive claims its chats only while no send holds an
//   admission, reads Core, then archives in a transaction that checks the
//   claim never lapsed, since a lapsed one let sends in, and holds the chat
//   rows until it commits.
//
// Every turn a send dispatches is then either accepted by Core before the
// claim, so the archive's read sees it, or meets the claim or the archive
// and is not sent. Admissions and claims are leases, each with its own
// expiry, so a process that dies holding one stops blocking once it runs
// out. The user's own archive takes no claim: it may archive a running chat,
// as before.
//
// The rows are written with raw SQL so bookkeeping never moves `updated_at`,
// which item-group recency reads. Times are ISO strings from this process's
// clock, which compare in order as text.
// ---------------------------------------------------------------------------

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

/** How long a send's admission holds at most: well past one Core dispatch. */
export const SEND_LEASE_MS = 5 * 60_000;
/** How long an archive's claim holds at most: its Core read and its write. */
export const ARCHIVE_CLAIM_MS = 30_000;
/**
 * The claim an archive must have left to write: a margin for clock skew
 * between this process and one whose send reads the claim as lapsed.
 */
export const ARCHIVE_CLAIM_MARGIN_MS = 10_000;
/** How often a send waiting on an archive's claim reads the chat again. */
const CLAIM_POLL_MS = 250;

/** The database calls the fence makes; `prisma` outside tests. */
export interface SendFenceDb {
  $executeRaw(query: Prisma.Sql): Promise<number>;
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
}

const iso = (time: Date): string => time.toISOString();
const at = (time: Date): Prisma.Sql => Prisma.sql`${iso(time)}::timestamp(3)`;

/** The chat's admissions that have not lapsed by `now`, as a jsonb array. */
function liveAdmissions(now: Date, exceptId?: string): Prisma.Sql {
  return Prisma.sql`COALESCE((
      SELECT jsonb_agg("admission") FROM jsonb_array_elements("turn_send_admissions") AS "admission"
      WHERE "admission"->>'until' > ${iso(now)}
        ${exceptId === undefined ? Prisma.empty : Prisma.sql`AND "admission"->>'id' <> ${exceptId}`}
    ), '[]'::jsonb)`;
}

/**
 * Admits a send, or renews its admission, unless the chat is archived or
 * claimed. A renewal replaces the send's own entry, even one that lapsed.
 */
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

/** Removes a send's admission, and any that lapsed. */
export function sendExitSql(
  chatExternalId: string,
  admissionId: string,
  now: Date,
): Prisma.Sql {
  return Prisma.sql`UPDATE "cloud_chats" SET
    "turn_send_admissions" = ${liveAdmissions(now, admissionId)}
    WHERE "external_id" = ${chatExternalId}::uuid`;
}

/** No admission on the row is live at `now`. */
function noLiveAdmission(now: Date): Prisma.Sql {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements("turn_send_admissions") AS "admission"
    WHERE "admission"->>'until' > ${iso(now)})`;
}

/**
 * Claims every chat for an archive, or none: each must be unarchived,
 * unclaimed, and have no live admission. Returns the claimed ids.
 */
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

/**
 * The chats whose claim is still this one, with at least the margin left,
 * so no send could have read it as lapsed; locked until the caller's
 * transaction ends. A cleared claim compares as unknown, so is not held.
 */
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

/** Releases the chats' claim, if it is still this one. */
export function archiveReleaseSql(
  chatExternalIds: readonly string[],
  held: Date,
): Prisma.Sql {
  return Prisma.sql`UPDATE "cloud_chats" SET "archive_claim_until" = NULL
    WHERE "external_id" = ANY(${[...chatExternalIds]}::uuid[])
      AND "archive_claim_until" = ${at(held)}`;
}

/** The chats a send holds a live admission to now. */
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

/** A send the fence refused because an agent archived its chat. */
export class ChatSendArchivedError extends CloudNotFoundError {
  constructor() {
    super('chat not found');
  }
}

/** A send the fence held past the archive claim's lease. */
export class ChatSendHeldError extends CloudLifecycleConflictError {
  constructor() {
    super('This chat is being archived. Reload and try again.');
  }
}

/**
 * Whether the fence refused a send, so Core never accepted it: an archive
 * took or held its chat, or its command was superseded or is being
 * superseded (CAN-6856), whether the chat's fence or Core's refused it.
 */
export function isChatSendFenceRefusal(error: unknown): boolean {
  return (
    error instanceof ChatSendArchivedError ||
    error instanceof ChatSendHeldError ||
    error instanceof ChatSendSupersededError ||
    error instanceof ChatSendSupersedePendingError
  );
}

/** Runs one Core request of a send; see {@link withChatSendFence}. */
export type ChatSendRequest = <R>(request: () => Promise<R>) => Promise<R>;

/**
 * Runs a send's Core dispatch under an admission. `dispatch` makes its Core
 * request through `send`, which admits the send again first, so a send whose
 * preparation outlasted its lease is not sent to a chat an archive took
 * meanwhile. A request that failed in a way Core may still accept keeps the
 * admission until its lease ends. A chat an agent is archiving holds the
 * send until the claim ends: a chat it archived refuses it as not found, as
 * a send to an archived chat is refused, and one it left sends it. Fence
 * refusals are {@link isChatSendFenceRefusal}.
 *
 * With a `commandId`, `send` also refuses a command the chat's user
 * superseded or is superseding (CAN-6856), immediately before each Core
 * request, after any session move the send made, and answers Core's own
 * fenced refusal the same way: see `cloud-chat-command-fence.ts`.
 */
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
    // Core may still accept a turn whose request timed out, was aborted or
    // failed in transit: the admission stays until its lease ends.
    if (!acceptanceUnknown) await leave(db, chatExternalId, admissionId);
  }
}

/**
 * Admits a send, waiting while an archive holds the chat: a chat it
 * archived refuses the send as not found.
 */
async function admit(
  db: SendFenceDb,
  chatExternalId: string,
  admissionId: string,
): Promise<void> {
  // A claim ends within its lease; the margin covers clock skew between
  // the process that wrote it and this one.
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

/**
 * Whether Core may yet accept a turn request that threw. Only Core's own
 * refusal (a 4xx other than a request timeout) settles that it did not; a
 * timeout, an abort for any reason, a failure in transit, a server error or
 * an answer Core gave in an unexpected shape may all follow an accepted turn.
 */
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
    // The admission's lease ends it instead.
    log.warn('cloud chat send admission was not removed', {
      chatExternalId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Why an archive could not claim its chats, or lost its claim. */
export class ChatArchiveClaimError extends Error {
  constructor(
    /**
     * A chat a send is dispatching to, or null when another archive holds
     * them or this archive's claim lapsed before it could write.
     */
    readonly sendingChatId: string | null,
  ) {
    super(
      sendingChatId === null
        ? 'The chat could not be held for the archive.'
        : `Chat ${sendingChatId} is starting a turn.`,
    );
    this.name = 'ChatArchiveClaimError';
  }
}

/**
 * Runs an archive with its chats claimed, so no send dispatches to them
 * until it returns. `run` writes the archive in a transaction and calls
 * `confirm` with it after the write: it locks the chats and throws
 * {@link ChatArchiveClaimError} unless the claim is still held, so a claim
 * that lapsed, which may have let a send in, rolls the archive back, and no
 * send is admitted until the transaction ends. Claiming throws the same
 * error when a send holds an admission to one of the chats, or another
 * archive holds them.
 */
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
      // The claim's lease ends it instead.
      log.warn('cloud chat archive claim was not released', {
        chatExternalIds,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
