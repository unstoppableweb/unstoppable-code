/**
 * Bot modes S7b (CAN-10159): the "Waiting for you" rows' route. Thin IPC over
 * the S6 approvals ops (`core.bots.approvals.list` and `.answer`, routed to
 * core-daemon by `daemon-bots-route.ts`); it adds no approval semantics.
 *
 * - U11: the sender must be the live main frame of one of this computer's
 *   app windows; the channels are `blocked` for Remote Control. With Bots or
 *   Bot modes off, a list is `unavailable` and an answer writes nothing.
 * - U1: {@link botApprovalRowView} is the only producer of a window's view:
 *   the store's row without its fingerprint, context key or notices, and the
 *   stored call only as `details`.
 * - U6/U7: the "now" note and the Always allow offer are computed here at
 *   read time with the same reads and functions RunApprovedAction and the
 *   gate decide by ({@link botApprovalNow}).
 * - An answer names the chat it was clicked in; only a row of that chat is
 *   answered.
 * - S10 (CAN-10160): a list also carries the acting Bot's counted approval
 *   outcomes for the streak card (`botApprovalNudgeOutcomes`).
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type {
  BotApprovalChat,
  BotApprovalRowView,
  BotApprovalsAnswerResponse,
  BotApprovalsListResponse,
  BotApprovalViewAlwaysAllow,
  BotApprovalViewNow,
} from '@canopy/desktop-shared/lib/bot-approvals';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { EffectiveBotMode } from '@canopy/protocol/bots/bot-mode';
import {
  botApprovalNudgeOutcomes,
  type BotModeNudgeOutcomes,
} from '@canopy/protocol/bots/bot-mode-nudge';
import {
  isBotModeExceptable,
  type BotApprovalAnswerParams,
  type BotApprovalAnswerResult,
  type BotApprovalRow,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  DEFAULT_BOT_MODE_GATE_DEPS,
  botApprovalContextKey,
  botModeAllowsGrant,
  botModeLetsCallRun,
  botModeOrgLimitHoldsExceptions,
  type BotModeGateDeps,
} from '../app-advisor/bot-mode-gate';
import {
  classifyStoredCall,
  storedToolKey,
} from '../app-advisor/run-approved-action';
import {
  answerBotApprovalInDaemon,
  listBotApprovalsInDaemon,
  onBotApprovalsChanged,
  type BotApprovalRouteFailure,
} from '../lib/daemon-bots-route';
import { validateId } from '../lib/validation';
import { sendToAllWindows } from '../lib/window-send';
import { registerIpcHandler } from './register';

function isValidId(value: string): boolean {
  try {
    validateId(value, 'id');
    return true;
  } catch {
    return false;
  }
}

const IdSchema = z.string().min(1).max(256).refine(isValidId);
const ChatSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});
const AnswerSchema = z
  .strictObject({
    chat: ChatSchema,
    approvalId: z.string().regex(/^bot_approval_[0-9a-f-]{36}$/),
    expectedRevision: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    decision: z.enum(['approved', 'declined']),
    alwaysAllow: z.boolean().optional(),
  })
  .refine(
    (answer) => answer.alwaysAllow !== true || answer.decision === 'approved',
  );

export interface BotApprovalHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  /** True while both Labs Bots and Bot modes are on (U11). */
  isEnabled: () => boolean;
  /**
   * The chat's rows, or null when approvals can't be read. Defaults to
   * core-daemon's `core.bots.approvals.list`; tests replace it.
   */
  list?: (chat: BotApprovalChat) => Promise<readonly BotApprovalRow[] | null>;
  /**
   * Every row, or null when approvals can't be read: the list handler keeps
   * the chat's for the rows and counts the Bot's for the streak card (S10).
   * Defaults to core-daemon's `core.bots.approvals.list`.
   */
  listAll?: () => Promise<readonly BotApprovalRow[] | null>;
  /** Main's clock for the streak card's window; tests pass a fake. */
  now?: () => Date;
  /**
   * The S6d answer; `chat` names who hears that the rows changed (U2).
   * Defaults to core-daemon's `core.bots.approvals.answer`.
   */
  answer?: (
    params: BotApprovalAnswerParams,
    chat: BotApprovalChat,
  ) => Promise<BotApprovalAnswerResult | BotApprovalRouteFailure>;
  /** The gate's reads, for the now-note and Always allow (U6, U7). */
  gate?: BotModeGateDeps;
}

export interface BotApprovalHandlers {
  list(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotApprovalsListResponse>;
  answer(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotApprovalsAnswerResponse>;
}

/**
 * What one read of a chat's rows decides by, read once per request: the
 * Bot acting for the chat (null when it is gone), the selected context and
 * account, and each context's effective mode (null when unreadable).
 */
export interface BotApprovalNowReads {
  readonly botId: BotId | null;
  readonly context: WorkspaceContext | null;
  readonly accountId: string | null;
  readonly mode: (
    botId: BotId,
    context: WorkspaceContext,
  ) => Promise<EffectiveBotMode | null>;
}

function contextKey(context: WorkspaceContext): string {
  return context.kind === 'organization'
    ? `organization\n${context.organizationId}`
    : 'personal';
}

/** The reads for one request; each mode is read at most once. */
export async function readBotApprovalNow(
  projectId: string,
  deps: BotModeGateDeps,
): Promise<BotApprovalNowReads> {
  const modes = new Map<string, Promise<EffectiveBotMode | null>>();
  const mode = (
    botId: BotId,
    context: WorkspaceContext,
  ): Promise<EffectiveBotMode | null> => {
    const key = `${botId}\n${contextKey(context)}`;
    let read = modes.get(key);
    if (read === undefined) {
      read = deps.readMode(botId, context).catch(() => null);
      modes.set(key, read);
    }
    return read;
  };
  const botId = await deps.resolveActingBot(projectId).catch(() => null);
  let context: WorkspaceContext | null = null;
  let accountId: string | null = null;
  try {
    context = await deps.readContext(botId);
    accountId = await deps.readAccountId();
  } catch {
    context = null;
  }
  return { botId, context, accountId, mode };
}

/**
 * U6: what the Bot's mode means for a waiting or approved row now, the first
 * that applies; null for none, and for a row that no longer waits or holds a
 * grant. Decided as RunApprovedAction decides (R7): the acting Bot, the
 * context key, the stored call's class now and the mode.
 */
export async function botApprovalNow(
  row: BotApprovalRow,
  reads: BotApprovalNowReads,
  deps: BotModeGateDeps = DEFAULT_BOT_MODE_GATE_DEPS,
): Promise<BotApprovalViewNow | null> {
  if (row.state !== 'pending' && row.state !== 'approved') return null;
  const { botId, context } = reads;
  if (botId === null || botId !== row.botId) return { kind: 'bot-gone' };
  if (context === null) return null;
  if (
    botApprovalContextKey(botId, row.chat, context, reads.accountId) !==
    row.contextKey
  )
    return { kind: 'other-context' };
  const effective = await reads.mode(botId, context);
  if (effective === null) return null;
  const key = storedToolKey(row.toolKey);
  const stored = key === null ? null : classifyStoredCall(key, row.call);
  if (stored === null) return null;
  const mode = effective.mode;
  if (!botModeAllowsGrant(stored.actionClass, mode))
    return { kind: 'wont-run', mode };
  if (
    row.state === 'pending' &&
    (await botModeLetsCallRun(
      stored.actionClass,
      row.actionKey,
      botId,
      context,
      effective,
      deps,
    ).catch(() => false))
  )
    return { kind: 'allowed-now', mode };
  return effective.cappedByOrg ? { kind: 'capped-by-org', mode } : null;
}

/**
 * U7: Always allow is offered only for an exceptable action, and is inert
 * while the organization's limit holds exceptions in the row's own context,
 * the scope its exception would get. A mode that can't be read there is
 * inert in an organization, as the gate treats an unread maximum.
 */
async function botApprovalAlwaysAllow(
  row: BotApprovalRow,
  reads: BotApprovalNowReads,
): Promise<BotApprovalViewAlwaysAllow> {
  if (!isBotModeExceptable(row.actionClass, row.actionKey))
    return { offered: false };
  // The row's own Bot only: a Bot that is gone reads as unread.
  const effective =
    reads.botId !== null && reads.botId === row.botId
      ? await reads.mode(reads.botId, row.context)
      : null;
  return {
    offered: true,
    orgLimitApplies:
      effective === null
        ? row.context.kind === 'organization'
        : botModeOrgLimitHoldsExceptions(effective),
  };
}

/** U1: the only producer of a window's view of a row. */
export function botApprovalRowView(
  row: BotApprovalRow,
  now: BotApprovalViewNow | null,
  alwaysAllow: BotApprovalViewAlwaysAllow,
): BotApprovalRowView {
  // The organization's limit is said once: the Always allow line names it.
  const shownNow =
    now?.kind === 'capped-by-org' &&
    alwaysAllow.offered &&
    alwaysAllow.orgLimitApplies
      ? null
      : now;
  return {
    approvalId: row.approvalId,
    revision: row.revision,
    state: row.state,
    actionClass: row.actionClass,
    requestedMode: row.requestedMode,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    grantExpiresAt: row.grantExpiresAt,
    answer:
      row.answer === null
        ? null
        : {
            decision: row.answer.decision,
            alwaysAllow: row.answer.alwaysAllow,
          },
    details: row.call,
    now: shownNow,
    alwaysAllow,
  };
}

async function viewOf(
  row: BotApprovalRow,
  reads: BotApprovalNowReads,
  deps: BotModeGateDeps,
): Promise<BotApprovalRowView> {
  const [now, alwaysAllow] = await Promise.all([
    botApprovalNow(row, reads, deps),
    botApprovalAlwaysAllow(row, reads),
  ]);
  return botApprovalRowView(row, now, alwaysAllow);
}

/**
 * S10 R1: the acting Bot's outcomes in the selected context and account,
 * counted with the same context key the gate and `botApprovalNow` use. Only
 * the class, the answer and its time reach the window.
 */
function nudgeOutcomes(
  all: readonly BotApprovalRow[],
  reads: BotApprovalNowReads,
  now: Date,
): BotModeNudgeOutcomes | null {
  const { botId, context, accountId } = reads;
  if (botId === null || context === null) return null;
  return botApprovalNudgeOutcomes(
    all,
    botId,
    (row) =>
      botApprovalContextKey(botId, row.chat, context, accountId) ===
      row.contextKey,
    now,
  );
}

function inChat(row: BotApprovalRow, chat: BotApprovalChat): boolean {
  return (
    row.chat.projectId === chat.projectId &&
    row.chat.worktreeId === chat.worktreeId &&
    row.chat.chatId === chat.chatId
  );
}

function refuseUntrusted(
  dependencies: BotApprovalHandlerDependencies,
  event: IpcMainInvokeEvent,
): void {
  if (!dependencies.isTrustedSender(event))
    throw new Error('Bot approvals answer only in this computer’s app window.');
}

export function createBotApprovalHandlers(
  dependencies: BotApprovalHandlerDependencies,
): BotApprovalHandlers {
  const gate = dependencies.gate ?? DEFAULT_BOT_MODE_GATE_DEPS;
  const now = dependencies.now ?? ((): Date => new Date());
  // The rows live on core-daemon (CAN-10157 S6); this route only projects.
  type Rows = Promise<readonly BotApprovalRow[] | null>;
  const list =
    dependencies.list ??
    ((chat: BotApprovalChat): Rows => listBotApprovalsInDaemon({ chat }));
  const listAll =
    dependencies.listAll ?? ((): Rows => listBotApprovalsInDaemon({}));
  const answer =
    dependencies.answer ??
    ((
      params: BotApprovalAnswerParams,
      chat: BotApprovalChat,
    ): Promise<BotApprovalAnswerResult | BotApprovalRouteFailure> =>
      answerBotApprovalInDaemon(params, chat));
  const listRows = async (
    chat: BotApprovalChat,
  ): Promise<readonly BotApprovalRow[] | null> => {
    const rows = await list(chat).catch(() => null);
    return rows === null ? null : rows.filter((row) => inChat(row, chat));
  };
  return {
    async list(event, request) {
      refuseUntrusted(dependencies, event);
      const parsed = ChatSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot approvals request.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      const chat = parsed.data;
      const all = await listAll().catch(() => null);
      if (all === null) return { kind: 'unavailable' };
      const rows = all.filter((row) => inChat(row, chat));
      const reads = await readBotApprovalNow(chat.projectId, gate);
      return {
        kind: 'ok',
        rows: await Promise.all(rows.map((row) => viewOf(row, reads, gate))),
        nudge: nudgeOutcomes(all, reads, now()),
      };
    },

    async answer(event, request) {
      refuseUntrusted(dependencies, event);
      const parsed = AnswerSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot approval answer.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      const { chat, approvalId, expectedRevision, decision, alwaysAllow } =
        parsed.data;
      const rows = await listRows(chat);
      if (rows === null) return { kind: 'unavailable' };
      if (!rows.some((row) => row.approvalId === approvalId))
        return { kind: 'not_found' };
      // U11: a switch turned off while the rows were read answers unavailable.
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      let result: BotApprovalAnswerResult | BotApprovalRouteFailure;
      try {
        result = await answer(
          {
            approvalId,
            expectedRevision,
            decision,
            ...(alwaysAllow === true ? { alwaysAllow: true } : {}),
          },
          chat,
        );
      } catch {
        // The write may have landed; the window reads the rows again.
        return { kind: 'outcome_unknown' };
      }
      switch (result.kind) {
        case 'ok':
        case 'changed':
        case 'already_answered':
        case 'expired':
        case 'not_eligible': {
          if (!inChat(result.row, chat)) return { kind: 'not_found' };
          const reads = await readBotApprovalNow(chat.projectId, gate);
          return {
            kind: result.kind,
            row: await viewOf(result.row, reads, gate),
          };
        }
        case 'not_found':
        case 'unavailable':
        case 'outcome_unknown':
          return { kind: result.kind };
      }
    },
  };
}

let stopChangeForwarding: (() => void) | null = null;

export function registerBotApprovalHandlers(
  dependencies: BotApprovalHandlerDependencies,
): void {
  const handlers = createBotApprovalHandlers(dependencies);
  // U2: every app window hears which chat's rows a write may have changed.
  stopChangeForwarding?.();
  stopChangeForwarding = onBotApprovalsChanged((chat) => {
    if (dependencies.isEnabled())
      sendToAllWindows(IPC_CHANNELS.botApprovalsChanged, chat);
  });
  registerIpcHandler<[unknown], BotApprovalsListResponse>(
    IPC_CHANNELS.botApprovalsList,
    (event, request) => handlers.list(event, request),
  );
  registerIpcHandler<[unknown], BotApprovalsAnswerResponse>(
    IPC_CHANNELS.botApprovalsAnswer,
    (event, request) => handlers.answer(event, request),
  );
}
