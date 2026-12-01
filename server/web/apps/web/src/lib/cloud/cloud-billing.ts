import { lockCloudWorkspace } from './cloud-lifecycle-service';
// ---------------------------------------------------------------------------
// Cloud chat billing: turn agentic-core's per-message gateway cost into AI-credit
// ledger movement.
//
// Core is the source of truth for what a turn cost, and it prices a message only
// after the turn completes — so spend is swept, not written inline. Two triggers
// feed the same `syncChatUsage`: the SSE proxy tees `event: message.finish` for
// near-real-time billing, and a cron sweep catches every chat whose stream was
// severed mid-turn (Kong cuts at ~300 s) or whose browser simply closed.
//
// Three invariants hold the whole thing up:
//   1. Every debit's `usageRequestId` is `agentic-core:<coreMessageId>` — the
//      ledger's own idempotency key, derived from a globally unique core id. Both
//      triggers can race, replay, or double-fire for free.
//   2. `CloudChat.billedThroughCoreMessageId` (the cursor) is only advanced past a
//      priced message AFTER its debit has resolved. A crash therefore re-walks the
//      message and re-bills it idempotently; it can never skip it.
//   3. An effectively archived chat leaves the sweep only after Core proves an
//      immutable terminal watermark, a from-start replay resolves every debit,
//      and one guarded update still sees the same archive/session/cursor state.
//
// The gate (`assertSpendableBalance`) is deliberately coarse: a pre-flight check
// that the wallet is not empty, not a reservation. Core delivers first and prices
// afterwards, so a single expensive turn can still overdraft — same
// deliver-then-debit posture as the LLM proxy.
// ---------------------------------------------------------------------------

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

/** Ledger `reason` stamped on every cloud-chat USAGE row. */
const CLOUD_CHAT_USAGE_REASON = 'cloud_chat_usage';

/** SSE event name core emits when a turn's message is finalized (and priced). */
const FINISH_EVENT = 'message.finish';

const DEFAULT_SWEEP_BATCH_SIZE = 50;
const MAX_SWEEP_BATCH_SIZE = 500;

const EMPTY_SYNC_RESULT: ChatUsageSyncResult = {
  billedMessages: 0,
  replayedMessages: 0,
  usageSettledChats: 0,
};

/**
 * Longest partial SSE line the tee will buffer while looking for a frame
 * boundary. `data:` payloads can be arbitrarily large, and the tee only ever
 * cares about a short `event:` line, so the carry is capped rather than allowed
 * to grow with the stream.
 */
const MAX_TEE_CARRY_CHARS = 4096;

/** Thrown by the spend gate when the wallet has nothing left to spend (→ HTTP 402). */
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

/**
 * A 0-credit Personal account reached this month's own-key compute cap
 * (`cloud-funding-policy.ts`). A subclass, so every site that handles an
 * unfunded send (402 mappings, sandbox stops, retry suppression, telemetry)
 * treats it the same way; its code and `resetsAt` tell the client why.
 */
export class CloudOwnKeyLimitError extends CloudBillingError {
  constructor(readonly resetsAt: Date) {
    super(
      "You've reached this month's limit for cloud chats on your own keys. Buy credits to keep going.",
      'OWN_KEY_COMPUTE_LIMIT',
    );
    this.name = 'CloudOwnKeyLimitError';
  }
}

/** The 402 body fields of an unfunded refusal. */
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
  /** Messages that wrote a fresh USAGE row — real, new spend. */
  readonly billedMessages: number;
  /**
   * Messages whose debit collapsed onto an existing row. Counted separately so
   * the sweep's headline number is new spend, not re-walked history: a chat
   * stuck behind an unpriced message replays its billed tail every pass, which
   * would otherwise inflate the metric that is supposed to expose the stall.
   */
  readonly replayedMessages: number;
  /** Effectively archived chats retired by a guarded terminal tombstone. */
  readonly usageSettledChats: number;
  /**
   * The pass could not bill everything: Core's messages were unreadable, or a
   * message is not priced yet. A later pass must try again (CAN-6105).
   */
  readonly incomplete?: true;
}

export interface CloudUsageSweepResult {
  /** Current and superseded sessions scanned, including multiple sessions per chat. */
  readonly scannedChats: number;
  readonly billedMessages: number;
  readonly replayedMessages: number;
  /** Current or superseded sessions settled during this pass. */
  readonly usageSettledChats: number;
  /** More unsettled sessions than this batch covered; the next pass continues the drain. */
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

/**
 * The slice of the transcript this chat has not been billed for.
 *
 * A cursor that is no longer in the returned list (truncated transcript, purged
 * message) re-walks everything on purpose: the debits are idempotent by core
 * message id, so a replay costs nothing, while skipping would silently drop real
 * spend.
 */
function messagesAfterCursor(
  messages: readonly CoreMessage[],
  cursor: string | null,
): readonly CoreMessage[] {
  if (!cursor) return messages;
  const index = messages.findIndex((message) => message.id === cursor);
  return index === -1 ? messages : messages.slice(index + 1);
}

/**
 * Prove the legacy full replay still contains every durable Core message.
 * Cloud sessions mint dense 1-based sequences; imported or purged/gapped
 * histories fail closed and remain eligible for future sweeps.
 */
function replayCoversMessageWatermark(
  messages: readonly CoreMessage[],
  messageWatermark: string,
): boolean {
  if (!/^(0|[1-9][0-9]*)$/.test(messageWatermark)) return false;
  if (BigInt(messages.length) !== BigInt(messageWatermark)) return false;
  return messages.every((message, index) => message.sequence === index + 1);
}

// Not guarded "only if greater": concurrent
// syncs (SSE tee + cron overlap) can transiently regress the persisted
// cursor, and that's deliberately tolerated. The invariant is one-directional
// (never advances past an unbilled priced message) and replayed debits are
// idempotent on usageRequestId, so a regressed cursor just causes a harmless
// re-walk on the next pass. The usageSettledAt guard is different: once a
// terminal tombstone wins, no concurrent replay may regress its proven tail.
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

/**
 * Write the terminal tombstone only if every state component used to prove it
 * is still true at the database boundary.
 */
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

/** The token counts core reported for a message, as ledger metadata. */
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

/**
 * Bill every priced assistant message this chat has not been billed for yet, and
 * advance the billing cursor.
 *
 * Safe to call concurrently and repeatedly: duplicate debits collapse on
 * `usageRequestId`, and the cursor only ever moves forward over messages whose
 * debit already resolved.
 */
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
  // The provisioning saga claims a PENDING row with the sentinel empty session
  // id before Core mints anything, and a FAILED row keeps it. There is nothing
  // to bill and nothing to ask Core about: the id interpolates into
  // `/agent-sessions//messages`, an invalid request that can only ever fail and
  // then warn about a session that was never created. The sweep filters these
  // out at the query, so this is the second line — no other caller (the SSE
  // finish tee) can reintroduce the malformed request.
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
    // A session core no longer has (404) or a transient core outage must not
    // wedge the sweep — the next pass picks the chat up again.
    logger.warn('cloud usage sync could not read the core session', {
      chatExternalId,
      coreAgentSessionId: chat.coreAgentSessionId,
      error,
    });
    // A session Core no longer has bills nothing more: done. Anything else
    // is incomplete, so a turn-end retry tries again.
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
      // Terminal proof is an optimization boundary, not a billing dependency:
      // fail closed for retirement while still reconciling the readable list.
      logger.warn('cloud usage sync could not prove terminal settlement', {
        chatExternalId,
        coreAgentSessionId: chat.coreAgentSessionId,
        error,
      });
    }
  }

  options?.signal?.throwIfAborted();
  // A terminal replay always starts at the beginning. Every historical debit
  // is idempotent, and replaying all of them is what proves no earlier cursor
  // advancement skipped an unresolved price.
  const pending =
    terminalTailMessageId === undefined
      ? messagesAfterCursor(messages, chat.billedThroughCoreMessageId)
      : messages;

  let billedMessages = 0;
  let replayedMessages = 0;
  // Furthest position the cursor may legally reach this pass, and where it
  // actually sits. They diverge over an unpriced tail, which costs one write.
  let cursorTarget: string | null = null;
  let persistedCursor = chat.billedThroughCoreMessageId;
  // Set by the first not-yet-priced message: everything from there on stays
  // unbilled-from the cursor's point of view, so the next pass re-walks it.
  // Later priced messages are still billed now (idempotently), just not crossed.
  let blockedByMessageId: string | null = null;
  let fundingOrganizationIdPromise: Promise<number | null> | undefined;

  for (const coreMessage of pending) {
    options?.signal?.throwIfAborted();
    // Cross-repo dedupe contract: cowork harness messages keep their displayed
    // cost in Core. Before any model traffic, the scoped LLM proxy atomically
    // persists a durable pending-debit receipt with its ceiling reservation;
    // an immediate debit removes it, while the sweep retries any receipt left
    // by a later failure. The Core marker is therefore safe to skip here.
    if (coreMessage.costBilledViaLlmProxy) {
      if (blockedByMessageId === null) cursorTarget = coreMessage.id;
      continue;
    }
    // Classified at the wire boundary (`core-wire`), which is also where the
    // four-way semantics are pinned: `pending` blocks the cursor, `zero` and
    // `invalid` do not, and `invalid` still has to be shouted about here.
    const cost = coreMessage.cost;
    if (
      cost.kind === 'pending' ||
      (terminalTailMessageId !== undefined && cost.kind === 'invalid')
    ) {
      blockedByMessageId ??= coreMessage.id;
    }
    if (cost.kind === 'invalid') {
      // Detectability line against a core serialization change: this message's
      // spend is about to be dropped and the cursor moved past it, so the raw
      // value has to reach the logs or the loss leaves no trace anywhere.
      logger.warn('cloud usage sync skipped an uninterpretable core cost', {
        chatExternalId: chat.externalId,
        coreAgentSessionId: chat.coreAgentSessionId,
        coreMessageId: coreMessage.id,
        rawCostUsd: String(cost.raw),
      });
    }

    if (cost.kind === 'billable') {
      // The shared user-facing spend entry point, so cloud usage participates in
      // auto-top-up like every other debit (CAN-1838). An idempotent replay does
      // not re-fire the refill trigger, so a re-sweep of billed history cannot
      // storm the card.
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
          // The ledger records the model ID, not the whole snapshot core sends.
          ...(coreMessage.model ? { model: coreMessage.model.id } : {}),
          // The message's token counts, as core reported them (CAN-6180), so
          // a task's cost can show tokens. Rows billed before this have none.
          ...ledgerTokens(coreMessage.usage),
        },
      });
      options?.signal?.throwIfAborted();
      if (entry.idempotent) replayedMessages += 1;
      else billedMessages += 1;

      if (blockedByMessageId === null) {
        // Crash-safety: the cursor crosses a priced message only once its debit
        // has resolved. Never hoist this out of the loop.
        cursorTarget = coreMessage.id;
        if (await advanceCursor(chat, cursorTarget)) {
          persistedCursor = cursorTarget;
        }
      }
    } else if (blockedByMessageId === null) {
      cursorTarget = coreMessage.id;
    }
  }

  // Settled-but-uncharged tail (user turns, explicit zero-cost messages) after
  // the last debit: one write covers it, so a quiet chat costs a single query on
  // the next sweep.
  options?.signal?.throwIfAborted();
  if (cursorTarget !== null && cursorTarget !== persistedCursor) {
    if (await advanceCursor(chat, cursorTarget)) {
      persistedCursor = cursorTarget;
    }
  }

  // A chat that ends a pass blocked, with the cursor exactly where it started,
  // AND replays behind it is the pathological shape: core never priced a message,
  // so every pass re-walks and re-debits the same billed tail forever. Gated on
  // replays because the benign case — a turn still in flight, nothing after it —
  // has none, and warning on that would bury the real stall in noise.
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

/**
 * Pre-flight spend gate: refuse to start a chat or post a turn only when both
 * the personal wallet and the verified work owner's pool are empty. On-demand
 * allotment grants are applied by `getSpendableBalance` itself, so a wallet with
 * a fresh allotment passes without an org-pool query.
 *
 * Deliberately a non-atomic read, not a reservation: concurrent turns can each
 * pass on the same balance and overdraw. Accepted for this flag-gated rollout
 * because settlement is authoritative and self-healing — `syncChatUsage`
 * debits the real cost afterwards and `debitAndMaybeAutoTopUp` (mandated by
 * CAN-1838) covers the shortfall, so the worst case is a bounded overdraft on
 * one account rather than unbilled spend. Revisit if cloud chat leaves the
 * flag: the fix is an account-scoped in-flight reservation released on settle,
 * which needs a durable reservation row and is out of scope here.
 */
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

/**
 * Stamp a chat as swept. Runs on EVERY pass — billed or not, succeeded or not —
 * because the stamp is the drain order, not a success record: a chat whose core
 * session 404s must still move to the back of the queue or it parks at the head
 * and starves everything behind it forever.
 *
 * `updateMany` so a chat deleted mid-sweep is a no-op rather than a throw.
 */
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

/**
 * Sweep cloud chats for unbilled core usage, oldest-swept first.
 *
 * The ordering is the whole design. Selecting by recency re-picks whatever was
 * just swept (the sweep's own writes touch the row), so with more chats than one
 * batch the same head would be swept forever and the tail never at all.
 * Ordering by `lastUsageSweptAt` ascending — nulls, i.e. never-swept chats,
 * first — makes each pass a keyset drain: a chat just swept goes to the back.
 *
 * Selection stays deliberately broad (every unsettled chat with a minted
 * session, archived or not, no recency window). Effectively archived chats leave
 * the queue only through the terminal tombstone; live chats remain sweepable.
 */
export async function runCloudUsageSweep(
  options: CloudUsageSweepOptions,
): Promise<CloudUsageSweepResult> {
  const batchSize = Math.min(
    Math.max(Math.trunc(options.batchSize ?? DEFAULT_SWEEP_BATCH_SIZE), 1),
    MAX_SWEEP_BATCH_SIZE,
  );

  // One extra row is the `hasMore` probe. `lastUsageSweptAt` is the scan order;
  // the sentinel predicate rides along as a residual filter on the same scan.
  //
  // Deliberately NOT filtered on `archivedAt`. Archival revokes ACCESS; it does
  // not settle DEBTS. `archiveChat` is a soft delete that retains the Core
  // session and its transcript, so a chat archived with an unsettled cursor
  // still owes real spend. Once Core proves its immutable terminal tail, the
  // usage tombstone removes it from later passes.
  //
  // The alternative — settle synchronously before stamping `archivedAt` — was
  // rejected on purpose: it would make archival fail or block on Core
  // availability, so a user could not delete a chat while Core is down and a
  // settlement error would surface as a failed delete. Deletion must stay a
  // local write that always succeeds; reconciliation catches up behind it.
  //
  // The sentinel exclusion is at the QUERY, not just in `syncChatUsage`: a
  // never-swept row sorts FIRST, so a burst of in-flight or failed creates
  // would otherwise take the head of every batch and delay settlement for
  // genuinely billable chats. Filtered here they consume no slot at all, and
  // never being selected means they also never wedge the keyset drain — a
  // sentinel row simply is not part of the queue until Core mints its session.
  // The tombstone exclusion belongs here for the same reason: retired rows must
  // consume no drain slots at all.
  //
  // Deliberately NOT filtered on `provisioningState`: a PENDING row that
  // already minted a session owes real spend, which is exactly why the saga
  // persists the id before settling. The blank id is the discriminator.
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
  // Merge both queues before applying the shared limit. A superseded session
  // owes spend even while its parent chat remains active; failures in either
  // queue move to the back so neither queue can starve the other.
  const rows: UsageSweepRow[] = [
    ...currentRows,
    ...historyRows.map(
      (row): UsageSweepRow => ({
        externalId: row.chat.externalId,
        historyId: row.id,
        lastUsageSweptAt: row.lastUsageSweptAt,
      }),
    ),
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
      // One bad chat (ledger error, corrupt row) must not abort the sweep.
      logger.warn('cloud usage sync failed for a chat', {
        chatExternalId: row.externalId,
        ...(row.historyId === undefined ? {} : { historyId: row.historyId }),
        error,
        // A `DebitWithOrgFallbackError` is PERMANENT for this chat: the throw
        // escapes `syncChatUsage` before the cursor advances, so every later
        // sweep re-walks to the same message and fails identically, and the
        // funding plan is immutable by contract — recovery needs an operator.
        // Without this the stall is indistinguishable from a transient blip and
        // is only noticed at reconciliation. Mirrors the sandbox sweep.
        ...(error instanceof DebitWithOrgFallbackError
          ? { failureCode: error.code, permanent: true }
          : {}),
      });
    } finally {
      try {
        await stampSwept(row);
      } catch (error) {
        // Losing the stamp only costs this chat its turn at the back of the
        // queue; it must not take the rest of the batch down with it.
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

/** A rate-limited trigger with both a leading and a trailing edge. */
export interface TrailingDebounce {
  /** Request a run: immediate if the window is clear, otherwise deferred. */
  readonly trigger: () => void;
  /** Run any deferred call NOW and stop the timer (stream close / abort). */
  readonly flush: () => void;
}

/**
 * Rate-limit `run` to once per `intervalMs`, keeping the LAST call of a burst.
 *
 * Leading-edge-only debouncing silently drops that last call, which for usage
 * sync means the second of two turns finishing inside the same second is never
 * billed by the stream at all. The trailing timer is what makes the tee
 * self-sufficient rather than dependent on a sweep to clean up after it.
 *
 * `run` must not reject — callers own their error handling.
 */
export function createTrailingDebounce(
  run: () => void,
  intervalMs: number,
): TrailingDebounce {
  let lastRunAtMs = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const fire = (): void => {
    lastRunAtMs = Date.now();
    run();
  };

  return {
    trigger(): void {
      if (timer !== null) return; // already queued for the window boundary
      const waitMs = lastRunAtMs + intervalMs - Date.now();
      if (waitMs <= 0) {
        fire();
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        fire();
      }, waitMs);
    },
    flush(): void {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      fire();
    },
  };
}

/**
 * Pass-through transform over an SSE body that reports each `event: message.finish`
 * frame it sees. Chunks are enqueued BEFORE they are inspected and are never
 * rewritten, so the proxied stream stays byte-identical; detection is line-wise
 * over a bounded carry buffer so a frame split across chunk boundaries still
 * matches.
 *
 * `onFinish` is called synchronously inside `transform` — keep it non-blocking
 * (the SSE route fires a debounced, unawaited sync).
 */
export function createFinishFrameTee(
  onFinish: () => void,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const finishLine = new RegExp(`^event:\\s*${FINISH_EVENT}\\s*$`);
  let carry = '';

  const scan = (line: string): void => {
    if (finishLine.test(line)) onFinish();
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      carry += decoder.decode(chunk, { stream: true });
      const lines = carry.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) scan(line);
      if (carry.length > MAX_TEE_CARRY_CHARS) {
        // A single line longer than any `event:` line can be — keep only the
        // tail so an unterminated `data:` blob cannot grow without bound.
        carry = carry.slice(-MAX_TEE_CARRY_CHARS);
      }
    },
    flush() {
      if (carry.length > 0) scan(carry);
    },
  });
}
