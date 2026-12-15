/**
 * Turn-level thumbs up/down feedback service (CAN-1521).
 *
 * Every exported function returns a {@link FeedbackServiceResult} (the
 * retention run, a {@link TurnFeedbackRetentionRunResult}) and never throws,
 * so the route handlers stay thin transport adapters.
 *
 * Two invariants worth restating at the top of the file:
 *
 * 1. **Never store a plaintext comment.** When `isEncryptionConfigured()` is
 *    false the comment is dropped and the rating is still recorded — a lost
 *    comment is recoverable, a plaintext one is not.
 * 2. **Individual feedback is visible to its author and to system admins
 *    (`User.role === 'ADMIN'`) only.** `TurnFeedback.organizationId` exists for
 *    the BigQuery org slice and is explicitly *not* an ACL input. Do not add an
 *    org-admin read path against it.
 */

import {
  TelemetryAgentProvider,
  TelemetryChatMode as PrismaChatMode,
  TelemetryEventType as PrismaEventType,
  TurnFeedbackRating as PrismaRating,
  TurnFeedbackReasonCode as PrismaReason,
  type Prisma,
} from '../../../generated/client';
import {
  TELEMETRY_CHAT_MODES,
  TELEMETRY_EVENT_TYPES,
  TELEMETRY_PROVIDERS,
  type TelemetryChatMode,
  type TelemetryEventType,
  type TelemetryProvider,
} from '@canopy/protocol/telemetry';
import {
  TURN_FEEDBACK_RATINGS,
  TURN_FEEDBACK_REASONS,
  type TurnFeedbackDetailRecord,
  type TurnFeedbackRating,
  type TurnFeedbackReason,
  type TurnFeedbackSummary,
} from '@canopy/protocol/turn-feedback';
import {
  decryptSecret,
  encryptSecret,
  isSecretEncryptionConfigured,
} from '@/lib/telemetry/secret-encryption';
import type { FeedbackServiceResult } from '@/lib/feedback/feedback-service';
import { buildTurnFeedbackAad } from '@/lib/feedback/turn-feedback-encryption';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { ParsedTurnFeedbackRate } from '@/lib/feedback/turn-feedback-contracts';

const log = loggerFor('feedback/turn-feedback-service');

/** Comment retention window. Ratings themselves are kept indefinitely. */
export const TURN_FEEDBACK_COMMENT_RETENTION_DAYS = 90;

/**
 * `TurnFeedback.externalId` is a `@db.Uuid` column, so handing Prisma a
 * non-UUID string raises `P2023` rather than returning `null`. Every
 * feedback-id lookup screens the shape first and treats a malformed id as
 * "not found", so a trivially bad path segment produces the same 404 as an
 * unowned id instead of a 500 plus an error-log line.
 */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Prisma unique-constraint violation. Read structurally rather than with
 * `instanceof PrismaClientKnownRequestError`, matching
 * `guest-auth-service.ts` and `teams/route-support.ts`, so it stays true for
 * the mocked client the tests use.
 */
function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

// ===========================================================================
// Enum maps (protocol union -> Prisma enum). Explicit, no `as` casting —
// mirroring the `telemetry-service.ts` convention.
// ===========================================================================

const RATING_TO_DB: Record<TurnFeedbackRating, PrismaRating> = {
  up: PrismaRating.UP,
  down: PrismaRating.DOWN,
};

const REASON_TO_DB: Record<TurnFeedbackReason, PrismaReason> = {
  'incorrect-or-didnt-work': PrismaReason.INCORRECT_OR_DIDNT_WORK,
  'ignored-instructions': PrismaReason.IGNORED_INSTRUCTIONS,
  'changed-more-than-asked': PrismaReason.CHANGED_MORE_THAN_ASKED,
  'broke-something': PrismaReason.BROKE_SOMETHING,
  'got-stuck': PrismaReason.GOT_STUCK,
  'missed-context': PrismaReason.MISSED_CONTEXT,
  'unsafe-action': PrismaReason.UNSAFE_ACTION,
  other: PrismaReason.OTHER,
};

const PROVIDER_TO_DB: Record<TelemetryProvider, TelemetryAgentProvider> = {
  claude: TelemetryAgentProvider.CLAUDE,
  codex: TelemetryAgentProvider.CODEX,
  ollama: TelemetryAgentProvider.OLLAMA,
};

const CHAT_MODE_TO_DB: Record<TelemetryChatMode, PrismaChatMode> = {
  canopy: PrismaChatMode.CANOPY,
  terminal: PrismaChatMode.TERMINAL,
};

const EVENT_TYPE_TO_DB: Record<TelemetryEventType, PrismaEventType> = {
  worktree_chat: PrismaEventType.WORKTREE_CHAT,
  standalone_chat: PrismaEventType.STANDALONE_CHAT,
  app_advisor: PrismaEventType.APP_ADVISOR,
  pipeline_editor: PrismaEventType.PIPELINE_EDITOR,
  pipeline_agent_turn: PrismaEventType.PIPELINE_AGENT_TURN,
  pipeline_advisor: PrismaEventType.PIPELINE_ADVISOR,
  pr_generation: PrismaEventType.PR_GENERATION,
  commit_message_generation: PrismaEventType.COMMIT_MESSAGE_GENERATION,
  branch_naming: PrismaEventType.BRANCH_NAMING,
  cron_generation: PrismaEventType.CRON_GENERATION,
  automation_if_command_generation:
    PrismaEventType.AUTOMATION_IF_COMMAND_GENERATION,
  worktree_summary: PrismaEventType.WORKTREE_SUMMARY,
  chat_summary: PrismaEventType.CHAT_SUMMARY,
  archive_summary: PrismaEventType.ARCHIVE_SUMMARY,
  worktree_plan_chat: PrismaEventType.WORKTREE_PLAN_CHAT,
  worktree_plan_diagram: PrismaEventType.WORKTREE_PLAN_DIAGRAM,
};

function invert<Protocol extends string, Db extends string>(
  forward: Record<Protocol, Db>,
  values: readonly Protocol[],
): Map<Db, Protocol> {
  return new Map(values.map((value) => [forward[value], value]));
}

const RATING_FROM_DB = invert(RATING_TO_DB, TURN_FEEDBACK_RATINGS);
const REASON_FROM_DB = invert(REASON_TO_DB, TURN_FEEDBACK_REASONS);
const PROVIDER_FROM_DB = invert(PROVIDER_TO_DB, TELEMETRY_PROVIDERS);
const CHAT_MODE_FROM_DB = invert(CHAT_MODE_TO_DB, TELEMETRY_CHAT_MODES);
const EVENT_TYPE_FROM_DB = invert(EVENT_TYPE_TO_DB, TELEMETRY_EVENT_TYPES);

function ratingFromDb(value: PrismaRating): TurnFeedbackRating {
  return RATING_FROM_DB.get(value) ?? 'up';
}

const FEEDBACK_SELECT = {
  externalId: true,
  clientUserMessageId: true,
  clientChatId: true,
  rating: true,
  encryptedComment: true,
  keyVersion: true,
  provider: true,
  model: true,
  eventType: true,
  chatMode: true,
  appVersion: true,
  createdAt: true,
  updatedAt: true,
  reasons: { select: { reason: true } },
} as const;

type FeedbackRow = Prisma.TurnFeedbackGetPayload<{
  select: typeof FEEDBACK_SELECT;
}>;

function toSummary(row: FeedbackRow): TurnFeedbackSummary {
  const reason =
    row.reasons.length > 0
      ? REASON_FROM_DB.get(row.reasons[0].reason)
      : undefined;
  return {
    feedbackId: row.externalId,
    clientUserMessageId: row.clientUserMessageId,
    rating: ratingFromDb(row.rating),
    ...(reason === undefined ? {} : { reason }),
    hasComment: row.encryptedComment !== null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function commentExpiryFrom(now: Date): Date {
  return new Date(
    now.getTime() + TURN_FEEDBACK_COMMENT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );
}

export interface RecordTurnFeedbackParams {
  userId: number;
  organizationId?: number | null;
  request: ParsedTurnFeedbackRate;
}

/**
 * Step 1 of the flow: record (or re-record) the rating for one turn.
 *
 * Idempotent on `(userId, clientUserMessageId)`. A repeat call with a different
 * rating flips the thumb and clears any reason/comment the previous rating had
 * accumulated — the detail belongs to the rating it was given with.
 *
 * A repeat call carrying a *different* `clientChatId` than the stored row is a
 * **409**, not a merge: `nextMsgId()` resets its counter on renderer reload, so
 * two reloads minting their first id in the same millisecond produce the same
 * `clientUserMessageId` for two genuinely different turns. Silently merging
 * them would attribute one turn's feedback to another.
 */
export async function recordTurnFeedback(
  params: RecordTurnFeedbackParams,
): Promise<FeedbackServiceResult<TurnFeedbackSummary>> {
  const { userId, request } = params;
  try {
    const existing = await prisma.turnFeedback.findUnique({
      where: {
        userId_clientUserMessageId: {
          userId,
          clientUserMessageId: request.clientUserMessageId,
        },
      },
      select: { id: true, clientChatId: true, organizationId: true },
    });

    if (
      existing !== null &&
      existing.clientChatId !== null &&
      request.clientChatId !== undefined &&
      existing.clientChatId !== request.clientChatId
    ) {
      return {
        ok: false,
        status: 409,
        error:
          'This turn id is already rated in a different chat. Reload the chat and try again.',
      };
    }

    const metadata = {
      ...(request.clientChatId === undefined
        ? {}
        : { clientChatId: request.clientChatId }),
      ...(request.provider === undefined
        ? {}
        : { provider: PROVIDER_TO_DB[request.provider] }),
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.eventType === undefined
        ? {}
        : { eventType: EVENT_TYPE_TO_DB[request.eventType] }),
      ...(request.chatMode === undefined
        ? {}
        : { chatMode: CHAT_MODE_TO_DB[request.chatMode] }),
      ...(request.appVersion === undefined
        ? {}
        : { appVersion: request.appVersion }),
    };

    const row = await prisma.$transaction(async (tx) => {
      if (existing !== null) {
        await tx.turnFeedbackReason.deleteMany({
          where: { turnFeedbackId: existing.id },
        });
      }
      // Re-rating drops the previous reason/comment: the detail was given for
      // the previous rating and does not carry over.
      return tx.turnFeedback.upsert({
        where: {
          userId_clientUserMessageId: {
            userId,
            clientUserMessageId: request.clientUserMessageId,
          },
        },
        create: {
          userId,
          organizationId: params.organizationId ?? null,
          clientUserMessageId: request.clientUserMessageId,
          rating: RATING_TO_DB[request.rating],
          ...metadata,
        },
        update: {
          rating: RATING_TO_DB[request.rating],
          // Older clients send no owner claim. Preserve the prior attribution
          // on re-rate in that case; an explicit Personal claim still clears it.
          ...(params.organizationId === undefined
            ? {}
            : { organizationId: params.organizationId }),
          encryptedComment: null,
          keyVersion: null,
          commentExpiresAt: null,
          ...metadata,
        },
        select: FEEDBACK_SELECT,
      });
    });

    return { ok: true, value: toSummary(row) };
  } catch (error) {
    // Two concurrent first-time ratings for the same
    // (userId, clientUserMessageId) can both miss the `existing` read and race
    // into the create path; the loser trips the unique constraint. That is a
    // benign double-submit, not a server fault, so re-read and return the row
    // the winner wrote instead of surfacing a 500 the client would retry.
    if (isUniqueConstraintError(error)) {
      const settled = await prisma.turnFeedback.findUnique({
        where: {
          userId_clientUserMessageId: {
            userId,
            clientUserMessageId: request.clientUserMessageId,
          },
        },
        select: FEEDBACK_SELECT,
      });
      if (settled !== null) {
        return { ok: true, value: toSummary(settled) };
      }
    }
    log.error('failed to record turn feedback', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 500, error: 'Failed to record feedback.' };
  }
}

export interface AttachTurnFeedbackDetailParams {
  userId: number;
  feedbackId: string;
  /** When given, the row must rate this turn (the web core, CAN-4171). */
  clientUserMessageId?: string;
  reason?: TurnFeedbackReason;
  comment?: string;
}

/** A 409 for a hosted id that rates another of the caller's turns. */
const OTHER_TURN = {
  ok: false,
  status: 409,
  error: 'Feedback belongs to another turn.',
} as const;

/** Whether a row the caller owns rates a turn other than the one named. */
function ratesOtherTurn(
  row: { clientUserMessageId: string },
  clientUserMessageId: string | undefined,
): boolean {
  return (
    clientUserMessageId !== undefined &&
    row.clientUserMessageId !== clientUserMessageId
  );
}

/**
 * Step 2: amend an existing rating with the thumbs-down reason and/or comment.
 *
 * The row already exists from step 1, so this is a PATCH rather than a second
 * POST — which makes "skip never undoes the rating" the shape of the API rather
 * than a runtime guard, since skipping simply never calls this.
 *
 * The comment is overwritten unconditionally. There is no `contentHash`
 * short-circuit (as `TranscriptTurn` has): `transcript_turns.content_hash` is
 * published to Datastream, and a SHA-256 of a 15-character comment is
 * brute-forceable from the warehouse.
 */
export async function attachTurnFeedbackDetail(
  params: AttachTurnFeedbackDetailParams,
): Promise<FeedbackServiceResult<TurnFeedbackSummary>> {
  try {
    if (!isUuid(params.feedbackId)) {
      return { ok: false, status: 404, error: 'Feedback not found.' };
    }
    const existing = await prisma.turnFeedback.findUnique({
      where: { externalId: params.feedbackId },
      select: {
        id: true,
        userId: true,
        rating: true,
        clientUserMessageId: true,
      },
    });
    // 404 rather than 403 so the endpoint is not an existence oracle.
    if (existing === null || existing.userId !== params.userId) {
      return { ok: false, status: 404, error: 'Feedback not found.' };
    }
    if (ratesOtherTurn(existing, params.clientUserMessageId)) return OTHER_TURN;

    const wantsComment =
      params.comment !== undefined && params.comment.length > 0;
    if (wantsComment && existing.rating !== 'DOWN') {
      return {
        ok: false,
        status: 400,
        error: 'A comment can only be attached to a thumbs-down rating.',
      };
    }

    // The reason codes are the thumbs-down taxonomy, so the same rating gate
    // the comment gets applies here. Without it a `PATCH { reason }` against a
    // thumbs-up row is accepted and files a negative reason code under a
    // positive rating, which silently skews the reason rollup this child table
    // exists to keep clean. The DB CHECK only covers `encrypted_comment`, so
    // this guard is the enforcement point.
    if (params.reason !== undefined && existing.rating !== 'DOWN') {
      return {
        ok: false,
        status: 400,
        error: 'A reason can only be attached to a thumbs-down rating.',
      };
    }

    // The PATCH replaces the detail wholesale: whatever this request carries is
    // what the row ends up with. No content-hash short-circuit — see the
    // doc comment above.
    let commentWrite: {
      encryptedComment: string | null;
      keyVersion: string | null;
      commentExpiresAt: Date | null;
    } = {
      encryptedComment: null,
      keyVersion: null,
      commentExpiresAt: null,
    };
    let commentDropped = false;

    if (wantsComment && params.comment !== undefined) {
      if (isSecretEncryptionConfigured()) {
        const aad = buildTurnFeedbackAad(params.feedbackId);
        const { envelope, keyVersion } = encryptSecret(params.comment, aad);
        commentWrite = {
          encryptedComment: envelope,
          keyVersion,
          commentExpiresAt: commentExpiryFrom(new Date()),
        };
      } else {
        // Keep the rating, drop the comment. Never store plaintext.
        commentDropped = true;
        log.warn('dropping turn feedback comment: encryption not configured');
      }
    }

    const row = await prisma.$transaction(async (tx) => {
      await tx.turnFeedbackReason.deleteMany({
        where: { turnFeedbackId: existing.id },
      });
      if (params.reason !== undefined) {
        await tx.turnFeedbackReason.create({
          data: {
            turnFeedbackId: existing.id,
            reason: REASON_TO_DB[params.reason],
          },
        });
      }
      return tx.turnFeedback.update({
        where: { id: existing.id },
        data: commentWrite,
        select: FEEDBACK_SELECT,
      });
    });

    if (commentDropped) {
      log.info('turn feedback recorded without comment', {
        feedbackId: params.feedbackId,
      });
    }
    return { ok: true, value: toSummary(row) };
  } catch (error) {
    log.error('failed to attach turn feedback detail', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 500, error: 'Failed to save feedback detail.' };
  }
}

/**
 * List the caller's own ratings for one chat, so a reopened chat rehydrates its
 * thumbs. Never returns comment text.
 */
export async function listTurnFeedbackForChat(params: {
  userId: number;
  clientChatId: string;
}): Promise<FeedbackServiceResult<TurnFeedbackSummary[]>> {
  try {
    const rows = await prisma.turnFeedback.findMany({
      where: { userId: params.userId, clientChatId: params.clientChatId },
      orderBy: { createdAt: 'asc' },
      select: FEEDBACK_SELECT,
    });
    return { ok: true, value: rows.map(toSummary) };
  } catch (error) {
    log.error('failed to list turn feedback', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 500, error: 'Failed to load feedback.' };
  }
}

/**
 * Retract a rating the user cleared by clicking the selected thumb again.
 *
 * This exists because ratings rehydrate: the chat pulls the caller's rows back
 * on open, so a clear that only ever happened in renderer state would be
 * resurrected by the next fetch and read as the app un-doing the user's click.
 * The row is deleted rather than tombstoned — the reasons cascade with it, and
 * a retracted rating carries no signal worth keeping.
 *
 * Only the author can retract. Denial is a 404 for the same reason
 * {@link readTurnFeedback} uses one: no existence oracle for feedback ids.
 */
export async function deleteTurnFeedback(params: {
  userId: number;
  feedbackId: string;
  /** When given, the row must rate this turn (the web core, CAN-4171). */
  clientUserMessageId?: string;
}): Promise<FeedbackServiceResult<{ deleted: true }>> {
  try {
    if (!isUuid(params.feedbackId)) {
      return { ok: false, status: 404, error: 'Feedback not found.' };
    }
    const existing = await prisma.turnFeedback.findUnique({
      where: { externalId: params.feedbackId },
      select: { id: true, userId: true, clientUserMessageId: true },
    });
    if (existing === null || existing.userId !== params.userId) {
      return { ok: false, status: 404, error: 'Feedback not found.' };
    }
    if (ratesOtherTurn(existing, params.clientUserMessageId)) {
      return OTHER_TURN;
    }
    await prisma.turnFeedback.delete({ where: { id: existing.id } });
    return { ok: true, value: { deleted: true } };
  } catch (error) {
    log.error('failed to delete turn feedback', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 500, error: 'Failed to clear feedback.' };
  }
}

/**
 * Whether the caller has a rating of one turn by its client message id, in
 * any chat, for a client that never learned the hosted id (the web core,
 * CAN-4171). Scoped to the caller by the (user, message) key.
 */
export async function turnFeedbackStoredForMessage(params: {
  userId: number;
  clientUserMessageId: string;
}): Promise<FeedbackServiceResult<{ stored: boolean }>> {
  try {
    const row = await prisma.turnFeedback.findFirst({
      where: {
        userId: params.userId,
        clientUserMessageId: params.clientUserMessageId,
      },
      select: { id: true },
    });
    return { ok: true, value: { stored: row !== null } };
  } catch (error) {
    log.error('failed to read turn feedback', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 500, error: 'Failed to read feedback.' };
  }
}

export interface ReadTurnFeedbackParams {
  feedbackId: string;
  readerUserId: number;
  readerIsSystemAdmin: boolean;
}

/**
 * Read one feedback row including its decrypted comment.
 *
 * Authorized for the author and for system admins (`User.role === 'ADMIN'`)
 * only. **Organization admins are never authorized** — `organizationId` on the
 * row is an analytics dimension, not a grant. Denial is a 404 so the endpoint
 * cannot be used to probe which feedback ids exist.
 */
export async function readTurnFeedback(
  params: ReadTurnFeedbackParams,
): Promise<FeedbackServiceResult<TurnFeedbackDetailRecord>> {
  try {
    if (!isUuid(params.feedbackId)) {
      return { ok: false, status: 404, error: 'Feedback not found.' };
    }
    const row = await prisma.turnFeedback.findUnique({
      where: { externalId: params.feedbackId },
      select: { ...FEEDBACK_SELECT, userId: true },
    });
    if (
      row === null ||
      (row.userId !== params.readerUserId && !params.readerIsSystemAdmin)
    ) {
      return { ok: false, status: 404, error: 'Feedback not found.' };
    }

    let comment: string | undefined;
    if (row.encryptedComment !== null && row.keyVersion !== null) {
      try {
        comment = decryptSecret(
          row.encryptedComment,
          row.keyVersion,
          buildTurnFeedbackAad(row.externalId),
        );
      } catch (error) {
        // A comment that cannot be decrypted must not fail the whole read; the
        // rating and metadata are still useful.
        log.error('failed to decrypt turn feedback comment', {
          feedbackId: params.feedbackId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const provider =
      row.provider === null ? undefined : PROVIDER_FROM_DB.get(row.provider);
    const chatMode =
      row.chatMode === null ? undefined : CHAT_MODE_FROM_DB.get(row.chatMode);
    const eventType =
      row.eventType === null
        ? undefined
        : EVENT_TYPE_FROM_DB.get(row.eventType);

    return {
      ok: true,
      value: {
        ...toSummary(row),
        ...(comment === undefined ? {} : { comment }),
        ...(provider === undefined ? {} : { provider }),
        ...(row.model === null ? {} : { model: row.model }),
        ...(eventType === undefined ? {} : { eventType }),
        ...(chatMode === undefined ? {} : { chatMode }),
        ...(row.appVersion === null ? {} : { appVersion: row.appVersion }),
        ...(row.clientChatId === null
          ? {}
          : { clientChatId: row.clientChatId }),
      },
    };
  } catch (error) {
    log.error('failed to read turn feedback', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 500, error: 'Failed to load feedback.' };
  }
}

export interface PurgeExpiredTurnFeedbackCommentsResult {
  scrubbed: number;
  /**
   * True when the sweep stopped because it hit `limit` and more expired rows
   * remain. The caller can re-invoke to continue; each batch commits on its
   * own, so a timed-out run never loses the work it already did.
   */
  hasMore: boolean;
}

/**
 * Default per-invocation ceiling for the retention sweep.
 *
 * The route runs under `maxDuration = 30` and the CronJob calls it with
 * `curl --max-time 60` / `backoffLimit: 1`, so an unbounded `updateMany` over
 * a backlog can burn the whole budget and fail the job with nothing committed.
 * Batching bounds each statement and makes partial progress durable.
 */
export const TURN_FEEDBACK_PURGE_DEFAULT_LIMIT = 5000;

/**
 * Retention sweep: scrub comment ciphertext past its 90-day deadline while
 * leaving the rating, the reason, and the technical metadata in place. Those
 * are the aggregate signal and are kept indefinitely.
 *
 * There is no object storage in this feature, so there is no paired bucket
 * lifecycle rule — this sweep is the whole of retention.
 */
export async function purgeExpiredTurnFeedbackComments(params?: {
  now?: Date;
  limit?: number;
}): Promise<FeedbackServiceResult<PurgeExpiredTurnFeedbackCommentsResult>> {
  const now = params?.now ?? new Date();
  const limit = params?.limit ?? TURN_FEEDBACK_PURGE_DEFAULT_LIMIT;
  try {
    const where: Prisma.TurnFeedbackWhereInput = {
      encryptedComment: { not: null },
      commentExpiresAt: { lte: now },
    };
    // Select the batch first, then scrub exactly those ids. `updateMany` has no
    // `take`, so bounding the work means naming the rows. The partial index on
    // (comment_expires_at) where encrypted_comment is not null serves this
    // lookup.
    const batch = await prisma.turnFeedback.findMany({
      where,
      select: { id: true },
      orderBy: { commentExpiresAt: 'asc' },
      take: limit,
    });
    if (batch.length === 0) {
      return { ok: true, value: { scrubbed: 0, hasMore: false } };
    }
    const result = await prisma.turnFeedback.updateMany({
      where: { id: { in: batch.map((row) => row.id) } },
      data: {
        encryptedComment: null,
        keyVersion: null,
        commentExpiresAt: null,
      },
    });
    return {
      ok: true,
      value: { scrubbed: result.count, hasMore: batch.length === limit },
    };
  } catch (error) {
    log.error('failed to purge expired turn feedback comments', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 500, error: 'Retention sweep failed.' };
  }
}

export type TurnFeedbackRetentionRunResult =
  | { ok: true; scrubbed: number; hasMore: boolean }
  | {
      ok: false;
      status: number;
      error: string;
      scrubbedBeforeFailure: number;
    };

/** Batches one retention run drains before it stops; see below. */
const TURN_FEEDBACK_RETENTION_MAX_BATCHES = 5;

/**
 * One retention run, called by the `feedback/run-turn-feedback-retention`
 * route and the scheduler (CAN-7962). Drains in batches rather than one
 * unbounded statement. Each batch commits on its own, so if the backlog
 * outlasts the caller's budget the work already done survives and the next
 * scheduled run picks up where this one stopped. The batch cap keeps a single
 * run inside the route budget; `hasMore: true` tells the operator (and the
 * next run) that more remains.
 */
export async function runTurnFeedbackRetention(): Promise<TurnFeedbackRetentionRunResult> {
  let scrubbed = 0;
  let hasMore = false;
  for (let batch = 0; batch < TURN_FEEDBACK_RETENTION_MAX_BATCHES; batch += 1) {
    const result = await purgeExpiredTurnFeedbackComments();
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        error: result.error,
        scrubbedBeforeFailure: scrubbed,
      };
    }
    scrubbed += result.value.scrubbed;
    hasMore = result.value.hasMore;
    if (!hasMore) {
      break;
    }
  }
  return { ok: true, scrubbed, hasMore };
}
