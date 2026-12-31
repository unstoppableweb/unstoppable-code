import { lockCloudWorkspace } from './cloud-lifecycle-service';

import { prisma } from '@/lib/prisma';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import {
  creditsFromUsd,
  getSpendableBalance,
} from '@/lib/billing/ledger-service';
import {
  DebitWithOrgFallbackError,
  debitWithOrgFallback,
} from '@/lib/billing/debit-with-org-fallback';
import { loggerFor } from '@/lib/logger';
import {
  resolveScopedOrgPool,
  type FundingOrganization,
} from '@/lib/llm-proxy/billing-source';
import type { CoreMessage } from '@/lib/agentic-core/types';
import type { CloudCoreUsage } from '@/lib/cloud/core-wire';

const logger = loggerFor('cloud-billing');

const CLOUD_CHAT_USAGE_REASON = 'cloud_chat_usage';

const DEFAULT_SWEEP_BATCH_SIZE = 50;
const MAX_SWEEP_BATCH_SIZE = 500;

const EMPTY_SYNC_RESULT: ChatUsageSyncResult = {
  billedMessages: 0,
  replayedMessages: 0,
  usageSettledChats: 0,
};

export type CloudBillingErrorCode =
  | 'INSUFFICIENT_CREDITS'
  | 'OWN_KEY_COMPUTE_LIMIT';

export class CloudBillingError extends Error {
  readonly code: CloudBillingErrorCode;

  constructor(
    message: string,
    code: CloudBillingErrorCode = 'INSUFFICIENT_CREDITS',
  ) {
    super(message);
    this.name = 'CloudBillingError';
    this.code = code;
  }
}

export class CloudOwnKeyLimitError extends CloudBillingError {
  constructor(readonly resetsAt: Date) {
    super(
      "You've reached this month's limit for cloud chats on your own keys. Buy credits to keep going.",
      'OWN_KEY_COMPUTE_LIMIT',
    );
    this.name = 'CloudOwnKeyLimitError';
  }
}

export function cloudBillingErrorBody(error: CloudBillingError): {
  readonly code: CloudBillingErrorCode;
  readonly message: string;
  readonly resetsAt?: string;
} {
  return {
    code: error.code,
    message: error.message,
    ...(error instanceof CloudOwnKeyLimitError
      ? { resetsAt: error.resetsAt.toISOString() }
      : {}),
  };
}

export interface CloudUsageSweepOptions {
  readonly batchSize?: number;
}

export interface ChatUsageSyncResult {
  readonly billedMessages: number;
  readonly replayedMessages: number;
  readonly usageSettledChats: number;
  readonly incomplete?: true;
}

export interface CloudUsageSweepResult {
  readonly scannedChats: number;
  readonly billedMessages: number;
  readonly replayedMessages: number;
  readonly usageSettledChats: number;
  readonly hasMore: boolean;
}

interface UsageSweepRow {
  readonly externalId: string;
  readonly historyId?: number;
  readonly lastUsageSweptAt: Date | null;
}

interface BillableChat {
  readonly historyId?: number;
  readonly lifecycleRevision: number;
  readonly id: number;
  readonly externalId: string;
  readonly coreAgentSessionId: string;
  readonly billedThroughCoreMessageId: string | null;
  readonly usageSettledAt: Date | null;
  readonly archivedAt: Date | null;
  readonly workspace: {
    readonly id: number;
    readonly lifecycleRevision: number;
    readonly externalId: string;
    readonly archivedAt: Date | null;
    readonly ownerOrganization: FundingOrganization | null;
    readonly account: {
      readonly userId: number;
      readonly coreContextAccountId: string;
    };
  };
}

function messagesAfterCursor(
  messages: readonly CoreMessage[],
  cursor: string | null,
): readonly CoreMessage[] {
  if (!cursor) return messages;
  const index = messages.findIndex((message) => message.id === cursor);
  return index === -1 ? messages : messages.slice(index + 1);
}

function replayCoversMessageWatermark(
  messages: readonly CoreMessage[],
  messageWatermark: string,
): boolean {
  if (!/^(0|[1-9][0-9]*)$/.test(messageWatermark)) return false;
  if (BigInt(messages.length) !== BigInt(messageWatermark)) return false;
  return messages.every((message, index) => message.sequence === index + 1);
}

async function advanceCursor(
  chat: BillableChat,
  coreMessageId: string,
): Promise<boolean> {
  const where = {
    id: chat.historyId ?? chat.id,
    usageSettledAt: null,
    coreAgentSessionId: chat.coreAgentSessionId,
  };
  const data = { billedThroughCoreMessageId: coreMessageId };
  const updated =
    chat.historyId === undefined
      ? await prisma.cloudChat.updateMany({
          where: {
            ...where,
            archivedAt: chat.archivedAt,
            lifecycleRevision: chat.lifecycleRevision,
            workspace: {
              archivedAt: chat.workspace.archivedAt,
              lifecycleRevision: chat.workspace.lifecycleRevision,
            },
          },
          data,
        })
      : await prisma.cloudChatCoreSession.updateMany({ where, data });
  return updated.count === 1;
}

async function settleTerminalUsage(
  chat: BillableChat,
  terminalTailMessageId: string | null,
): Promise<boolean> {
  return prisma.$transaction(async (tx): Promise<boolean> => {
    await lockCloudWorkspace(tx, chat.workspace.id);
    const data = { usageSettledAt: new Date() };
    const where = {
      id: chat.historyId ?? chat.id,
      usageSettledAt: null,
      coreAgentSessionId: chat.coreAgentSessionId,
      billedThroughCoreMessageId: terminalTailMessageId,
    };
    const settled =
      chat.historyId === undefined
        ? await tx.cloudChat.updateMany({
            where: {
              ...where,
              archivedAt: chat.archivedAt,
              lifecycleRevision: chat.lifecycleRevision,
              workspace: {
                archivedAt: chat.workspace.archivedAt,
                lifecycleRevision: chat.workspace.lifecycleRevision,
              },
              OR: [
                { archivedAt: { not: null } },
                { workspace: { archivedAt: { not: null } } },
              ],
            },
            data,
          })
        : await tx.cloudChatCoreSession.updateMany({ where, data });
    return settled.count === 1;
  });
}

function ledgerTokens(
  usage: CloudCoreUsage | undefined,
): { tokens: Record<string, number> } | Record<string, never> {
  if (!usage) return {};
  const tokens: Record<string, number> = {};
  if (usage.inputTokens !== undefined) tokens.input = usage.inputTokens;
  if (usage.outputTokens !== undefined) tokens.output = usage.outputTokens;
  if (usage.cacheReadTokens !== undefined)
    tokens.cacheRead = usage.cacheReadTokens;
  if (usage.cacheWriteTokens !== undefined)
    tokens.cacheWrite = usage.cacheWriteTokens;
  if (usage.reasoningTokens !== undefined)
    tokens.reasoning = usage.reasoningTokens;
  return Object.keys(tokens).length > 0 ? { tokens } : {};
}

export async function syncChatUsage(
  chatExternalId: string,
  options?: { historyId?: number; signal?: AbortSignal },
): Promise<ChatUsageSyncResult> {
  options?.signal?.throwIfAborted();
  let chat: BillableChat | null = await prisma.cloudChat.findUnique({
    where: { externalId: chatExternalId },
    select: {
      id: true,
      lifecycleRevision: true,
      externalId: true,
      coreAgentSessionId: true,
      billedThroughCoreMessageId: true,
      usageSettledAt: true,
      archivedAt: true,
      workspace: {
        select: {
          id: true,
          lifecycleRevision: true,
          externalId: true,
          archivedAt: true,
          ownerOrganization: { select: { id: true, externalId: true } },
          account: { select: { userId: true, coreContextAccountId: true } },
        },
      },
    },
  });
  if (!chat) return EMPTY_SYNC_RESULT;
  if (options?.historyId !== undefined) {
    const history = await prisma.cloudChatCoreSession.findFirst({
      where: { id: options.historyId, chatId: chat.id },
    });
    if (!history) return EMPTY_SYNC_RESULT;
    chat = {
      ...chat,
      historyId: history.id,
      coreAgentSessionId: history.coreAgentSessionId,
      billedThroughCoreMessageId: history.billedThroughCoreMessageId,
      usageSettledAt: history.usageSettledAt,
      archivedAt: history.supersededAt,
    };
  }
  if (chat.usageSettledAt !== null) return EMPTY_SYNC_RESULT;
  if (!chat.coreAgentSessionId) return EMPTY_SYNC_RESULT;

  const { userId, coreContextAccountId } = chat.workspace.account;

  let messages: readonly CoreMessage[];
  let terminalTailMessageId: string | null | undefined;
  const facade = getCoreFacade();
  try {
    messages = await facade.listMessages(
      coreContextAccountId,
      chat.coreAgentSessionId,
      ...(options?.signal === undefined ? [] : [{ signal: options.signal }]),
    );
  } catch (error) {
    logger.warn('cloud usage sync could not read the core session', {
      chatExternalId,
      coreAgentSessionId: chat.coreAgentSessionId,
      error,
    });
    return error instanceof CoreApiError && error.status === 404
      ? EMPTY_SYNC_RESULT
      : { ...EMPTY_SYNC_RESULT, incomplete: true };
  }

  const effectivelyArchived =
    chat.archivedAt !== null || chat.workspace.archivedAt !== null;
  if (effectivelyArchived) {
    try {
      const tail = await facade.getTerminalTranscriptTail(
        coreContextAccountId,
        chat.coreAgentSessionId,
        ...(options?.signal === undefined ? [] : [{ signal: options.signal }]),
      );
      if (tail.terminalStable) {
        const replayTail = messages.at(-1)?.id ?? null;
        const coreTail = tail.messages.at(-1)?.id ?? null;
        const replayCoversWatermark = replayCoversMessageWatermark(
          messages,
          tail.messageWatermark,
        );
        if (replayTail !== coreTail || !replayCoversWatermark) {
          logger.warn('cloud usage sync terminal tail did not match replay', {
            chatExternalId,
            coreAgentSessionId: chat.coreAgentSessionId,
            messageWatermark: tail.messageWatermark,
            replayMessageCount: messages.length,
            replayTailSequence: messages.at(-1)?.sequence,
            coreTail,
            replayTail,
          });
        } else {
          terminalTailMessageId = coreTail;
        }
      }
    } catch (error) {
      logger.warn('cloud usage sync could not prove terminal settlement', {
        chatExternalId,
        coreAgentSessionId: chat.coreAgentSessionId,
        error,
      });
    }
  }

  options?.signal?.throwIfAborted();
  const pending =
    terminalTailMessageId === undefined
      ? messagesAfterCursor(messages, chat.billedThroughCoreMessageId)
      : messages;

  let billedMessages = 0;
  let replayedMessages = 0;
  let cursorTarget: string | null = null;
  let persistedCursor = chat.billedThroughCoreMessageId;
  let blockedByMessageId: string | null = null;
  let fundingOrganizationIdPromise: Promise<number | null> | undefined;

  for (const coreMessage of pending) {
    options?.signal?.throwIfAborted();
    if (coreMessage.costBilledViaLlmProxy) {
      if (blockedByMessageId === null) cursorTarget = coreMessage.id;
      continue;
    }
    const cost = coreMessage.cost;
    if (
      cost.kind === 'pending' ||
      (terminalTailMessageId !== undefined && cost.kind === 'invalid')
    ) {
      blockedByMessageId ??= coreMessage.id;
    }
    if (cost.kind === 'invalid') {
      logger.warn('cloud usage sync skipped an uninterpretable core cost', {
        chatExternalId: chat.externalId,
        coreAgentSessionId: chat.coreAgentSessionId,
        coreMessageId: coreMessage.id,
        rawCostUsd: String(cost.raw),
      });
    }

    if (cost.kind === 'billable') {
      fundingOrganizationIdPromise ??= resolveScopedOrgPool(
        chat.workspace.ownerOrganization,
      ).then((pool) =>
        pool.status === 'eligible' ? pool.organizationId : null,
      );
      const fundingOrganizationId = await fundingOrganizationIdPromise;
      options?.signal?.throwIfAborted();
      const entry = await debitWithOrgFallback({
        owner: { userId },
        fundingOrganizationId,
        actorUserId: userId,
        replayable: true,
        amountCredits: creditsFromUsd(cost.costUsd),
        reason: CLOUD_CHAT_USAGE_REASON,
        usageRequestId: `agentic-core:${coreMessage.id}`,
        metadata: {
          source: 'cloud-chat',
          workspaceExternalId: chat.workspace.externalId,
          chatExternalId: chat.externalId,
          coreAgentSessionId: chat.coreAgentSessionId,
          coreMessageId: coreMessage.id,
          costUsd: cost.costUsd,
          ...(coreMessage.model ? { model: coreMessage.model.id } : {}),
          ...ledgerTokens(coreMessage.usage),
        },
      });
      options?.signal?.throwIfAborted();
      if (entry.idempotent) replayedMessages += 1;
      else billedMessages += 1;

      if (blockedByMessageId === null) {
        cursorTarget = coreMessage.id;
        if (await advanceCursor(chat, cursorTarget)) {
          persistedCursor = cursorTarget;
        }
      }
    } else if (blockedByMessageId === null) {
      cursorTarget = coreMessage.id;
    }
  }

  options?.signal?.throwIfAborted();
  if (cursorTarget !== null && cursorTarget !== persistedCursor) {
    if (await advanceCursor(chat, cursorTarget)) {
      persistedCursor = cursorTarget;
    }
  }

  if (
    blockedByMessageId !== null &&
    persistedCursor === chat.billedThroughCoreMessageId &&
    replayedMessages > 0
  ) {
    logger.warn('cloud usage sync is stalled behind an unpriced core message', {
      chatExternalId: chat.externalId,
      coreAgentSessionId: chat.coreAgentSessionId,
      stuckCoreMessageId: blockedByMessageId,
      replayedMessages,
    });
  }

  options?.signal?.throwIfAborted();
  const usageSettledChats =
    terminalTailMessageId !== undefined &&
    blockedByMessageId === null &&
    persistedCursor === terminalTailMessageId &&
    (await settleTerminalUsage(chat, terminalTailMessageId))
      ? 1
      : 0;

  return {
    billedMessages,
    replayedMessages,
    usageSettledChats,
    ...(blockedByMessageId === null ? {} : { incomplete: true }),
  };
}

export async function assertSpendableBalance(
  userId: number,
  ownerOrganization: FundingOrganization | null = null,
): Promise<void> {
  const balance = await getSpendableBalance({ userId });
  if (balance > 0) return;
  if ((await resolveScopedOrgPool(ownerOrganization)).status === 'eligible')
    return;
  throw new CloudBillingError('Not enough AI credits to continue.');
}

async function stampSwept(row: UsageSweepRow): Promise<void> {
  const data = { lastUsageSweptAt: new Date() };
  if (row.historyId !== undefined) {
    await prisma.cloudChatCoreSession.updateMany({
      where: { id: row.historyId },
      data,
    });
  } else {
    await prisma.cloudChat.updateMany({
      where: { externalId: row.externalId },
      data,
    });
  }
}

export async function runCloudUsageSweep(
  options: CloudUsageSweepOptions,
): Promise<CloudUsageSweepResult> {
  const batchSize = Math.min(
    Math.max(Math.trunc(options.batchSize ?? DEFAULT_SWEEP_BATCH_SIZE), 1),
    MAX_SWEEP_BATCH_SIZE,
  );

  const [currentRows, historyRows] = await Promise.all([
    prisma.cloudChat.findMany({
      where: {
        coreAgentSessionId: { not: '' },
        usageSettledAt: null,
      },
      orderBy: { lastUsageSweptAt: { sort: 'asc', nulls: 'first' } },
      take: batchSize + 1,
      select: { externalId: true, lastUsageSweptAt: true },
    }),
    prisma.cloudChatCoreSession.findMany({
      where: {
        coreAgentSessionId: { not: '' },
        usageSettledAt: null,
      },
      orderBy: { lastUsageSweptAt: { sort: 'asc', nulls: 'first' } },
      take: batchSize + 1,
      select: {
        id: true,
        lastUsageSweptAt: true,
        chat: { select: { externalId: true } },
      },
    }),
  ]);
  const rows: UsageSweepRow[] = [
    ...currentRows,
    ...historyRows.map((row): UsageSweepRow => ({
      externalId: row.chat.externalId,
      historyId: row.id,
      lastUsageSweptAt: row.lastUsageSweptAt,
    })),
  ];
  rows.sort(
    (left, right) =>
      (left.lastUsageSweptAt?.getTime() ?? -Infinity) -
      (right.lastUsageSweptAt?.getTime() ?? -Infinity),
  );
  const batch = rows.slice(0, batchSize);

  let billedMessages = 0;
  let replayedMessages = 0;
  let usageSettledChats = 0;
  for (const row of batch) {
    try {
      const result = await syncChatUsage(
        row.externalId,
        row.historyId === undefined ? undefined : { historyId: row.historyId },
      );
      billedMessages += result.billedMessages;
      replayedMessages += result.replayedMessages;
      usageSettledChats += result.usageSettledChats;
    } catch (error) {
      logger.warn('cloud usage sync failed for a chat', {
        chatExternalId: row.externalId,
        ...(row.historyId === undefined ? {} : { historyId: row.historyId }),
        error,
        ...(error instanceof DebitWithOrgFallbackError
          ? { failureCode: error.code, permanent: true }
          : {}),
      });
    } finally {
      try {
        await stampSwept(row);
      } catch (error) {
        logger.warn('cloud usage sweep could not stamp a chat', {
          chatExternalId: row.externalId,
          ...(row.historyId === undefined ? {} : { historyId: row.historyId }),
          error,
        });
      }
    }
  }

  return {
    scannedChats: batch.length,
    billedMessages,
    replayedMessages,
    usageSettledChats,
    hasMore: rows.length > batchSize,
  };
}
