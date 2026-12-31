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

export const TURN_FEEDBACK_COMMENT_RETENTION_DAYS = 90;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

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
  clientUserMessageId?: string;
  reason?: TurnFeedbackReason;
  comment?: string;
}

const OTHER_TURN = {
  ok: false,
  status: 409,
  error: 'Feedback belongs to another turn.',
} as const;

function ratesOtherTurn(
  row: { clientUserMessageId: string },
  clientUserMessageId: string | undefined,
): boolean {
  return (
    clientUserMessageId !== undefined &&
    row.clientUserMessageId !== clientUserMessageId
  );
}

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

    if (params.reason !== undefined && existing.rating !== 'DOWN') {
      return {
        ok: false,
        status: 400,
        error: 'A reason can only be attached to a thumbs-down rating.',
      };
    }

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

export async function deleteTurnFeedback(params: {
  userId: number;
  feedbackId: string;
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
  hasMore: boolean;
}

export const TURN_FEEDBACK_PURGE_DEFAULT_LIMIT = 5000;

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

const TURN_FEEDBACK_RETENTION_MAX_BATCHES = 5;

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
