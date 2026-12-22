/**
 * RunApprovedAction (CAN-10157 S6c): runs the one call the person approved,
 * at most once. It runs the STORED call, never model input: the model names
 * only the approval. Before it claims the grant it reads the Bot, the mode
 * and the chat's context again (R7); the claim is the store's locked
 * `approved -> claimed` write, which also compares the context key (R4, R5). The stored call then runs through the
 * normal tool route, whose gate lets exactly that call past "needs approval".
 *
 * Every answer is a fixed sentence: nothing from the call or the arguments
 * is echoed (R10).
 */
import {
  APP_ADVISOR_TOOL_KEYS,
  type AppAdvisorToolKey,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import {
  classifyBotAction,
  type BotActionClassification,
} from '@canopy/desktop-shared/lib/bot-mode-action-classes';
import type { BotApprovalRow } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { CanopyInjectedToolTextResult } from '../canopy-tools/core';
import { BOT_MODE_LABELS } from '../bots/bot-mode-instructions';
import { isLedgerRecordedAppAdvisorAction } from './action-router';
import {
  DEFAULT_BOT_MODE_GATE_DEPS,
  botApprovalContextKey,
  botCallFingerprint,
  botModeAllowsGrant,
  readCarriedBotMode,
  type BotChat,
  type BotModeGateDeps,
  type BotModeGrant,
} from './bot-mode-gate';
import { dispatchActionSchema, runApprovedActionSchema } from './definitions';
import {
  appAdvisorCallTransport,
  type AppAdvisorCallTransport,
} from './streamed-calls';

/** The MCP proxy's transport for a RunApprovedAction call (S6c review r2). */
export interface ApprovedRunTransport {
  readonly transport: AppAdvisorCallTransport;
  /** The stored call it was picked for; null when none could be read. */
  readonly fingerprint: string | null;
}

/** How this RunApprovedAction call's reply travels (S6c review r2). */
export interface ApprovedRunReply {
  /**
   * Set by the MCP proxy: the stored call whose direct transport this
   * reply has, or null when it couldn't read one. A different stored call
   * is refused before its claim. Absent off the proxy (no HTTP reply).
   */
  readonly transportFor?: string | null;
  /** Aborts when the turn stops, or when the client leaves for a call whose direct call stops then. */
  readonly signal?: AbortSignal;
}

export type RunApprovedCall = (
  key: AppAdvisorToolKey,
  args: unknown,
  grant: BotModeGrant,
) => Promise<CanopyInjectedToolTextResult>;

const TEXT = Object.freeze({
  off: "RunApprovedAction isn't available because Bot modes are off. Nothing ran.",
  invalid:
    'RunApprovedAction needs the approvalId from an approval message. Nothing ran.',
  modeUnavailable:
    "This Bot's mode couldn't be read, so the approved action didn't run.",
  unavailable:
    "Approvals couldn't be read, so the approved action didn't run. Try again later.",
  notFound: 'No approval with that id exists in this chat. Nothing ran.',
  pending:
    "The person hasn't answered this approval yet. Nothing ran; you'll get a message when they answer.",
  declined:
    'The person declined this action. Nothing ran; continue without it.',
  used: 'This approval was already used by an earlier call; this call ran nothing. Check the current state before asking again.',
  lapsed:
    'This approval is no longer usable. Nothing ran; call the action again if it is still needed, to ask again.',
  contextChanged:
    'This approval was given in another workspace or account. Nothing ran; call the action again if it is still needed, to ask in this one.',
  noToolUseId:
    "This call has no call id, so the approval can't be used. Nothing ran.",
  cannotRun: "This approval's stored action can't run. Nothing ran.",
  outcomeUnknown:
    "The approval couldn't be confirmed, so the action didn't run. The approval may already be used.",
  transportStale:
    "This approval's action couldn't be matched to this call's connection. Nothing ran; the approval stays unused. Call RunApprovedAction again.",
  stopped:
    'This call was stopped before the approval was used. Nothing ran; the approval stays unused.',
  /** Added to a failed run's answer: the grant was spent by the claim. */
  spent:
    'This approval is now used; call the action again if it is still needed, to ask again.',
});

function refuse(text: string): CanopyInjectedToolTextResult {
  return { text, isError: true };
}

function blocked(mode: keyof typeof BOT_MODE_LABELS): string {
  return `This Bot is on ${BOT_MODE_LABELS[mode]}, which doesn't allow this action now. Nothing ran; the approval stays unused.`;
}

/** The stored call's tool, or null for an unknown tool or RunApprovedAction itself. */
export function storedToolKey(toolKey: string): AppAdvisorToolKey | null {
  const key = APP_ADVISOR_TOOL_KEYS.find((candidate) => candidate === toolKey);
  return key === undefined || key === 'run_approved_action' ? null : key;
}

/**
 * The stored call's class now, and whether the action-runs ledger replays
 * it. The "Waiting for you" row reads the same class (CAN-10159 U6).
 */
export function classifyStoredCall(
  key: AppAdvisorToolKey,
  call: unknown,
): { actionClass: BotActionClassification; replayable: boolean } | null {
  if (key !== 'dispatch_action')
    return { actionClass: classifyBotAction(key), replayable: false };
  const parsed = dispatchActionSchema.safeParse(call);
  if (!parsed.success) return null;
  return {
    actionClass: classifyBotAction(key, parsed.data.action),
    replayable: isLedgerRecordedAppAdvisorAction(parsed.data.action),
  };
}

/** Why a row can't be claimed by this call, or null when it can be tried. */
function rowRefusal(
  row: BotApprovalRow,
  toolUseId: string | undefined,
): string | null {
  switch (row.state) {
    case 'approved':
      return null;
    case 'pending':
      return TEXT.pending;
    case 'declined':
      return TEXT.declined;
    case 'claimed':
      // A re-delivered call: the claim decides whether it joins a replay.
      return toolUseId && row.claimedBy?.toolUseId === toolUseId
        ? null
        : TEXT.used;
    case 'expired':
    case 'stale':
      return TEXT.lapsed;
  }
}

/**
 * The transport a RunApprovedAction call takes: its approval's stored call's
 * direct transport (`appAdvisorCallTransport`). The MCP proxy reads this to
 * pick the transport before the call runs, and passes the fingerprint on;
 * `runApprovedAction` runs only that stored call, so a wrong or missing
 * pick spends nothing.
 */
export async function approvedRunTransport(
  chat: BotChat,
  rawArgs: unknown,
  admittedTurn: boolean,
  deps: BotModeGateDeps = DEFAULT_BOT_MODE_GATE_DEPS,
): Promise<ApprovedRunTransport> {
  const unread: ApprovedRunTransport = {
    transport: 'buffered',
    fingerprint: null,
  };
  const parsed = runApprovedActionSchema.safeParse(rawArgs);
  if (!parsed.success) return unread;
  let rows: readonly BotApprovalRow[] | null;
  try {
    rows = await deps.approvals.list(chat);
  } catch {
    return unread;
  }
  const row = rows?.find(
    (candidate) =>
      candidate.approvalId === parsed.data.approvalId &&
      candidate.surface === 'app-action',
  );
  if (row === undefined) return unread;
  return {
    transport: appAdvisorCallTransport(row.toolKey, row.call, admittedTurn),
    fingerprint: row.fingerprint,
  };
}

export async function runApprovedAction(
  chat: BotChat,
  rawArgs: unknown,
  toolUseId: string | undefined,
  run: RunApprovedCall,
  deps: BotModeGateDeps = DEFAULT_BOT_MODE_GATE_DEPS,
  reply: ApprovedRunReply = {},
): Promise<CanopyInjectedToolTextResult> {
  if (!deps.isEnabled()) return refuse(TEXT.off);
  const parsed = runApprovedActionSchema.safeParse(rawArgs);
  if (!parsed.success) return refuse(TEXT.invalid);
  const { approvalId } = parsed.data;
  let botId: BotId;
  let mode: keyof typeof BOT_MODE_LABELS;
  let contextKey: string;
  try {
    botId = await deps.resolveActingBot(chat.projectId);
    const context = await deps.readContext(botId);
    // The lowest mode of this Bot and the Bots that started its turn
    // (CAN-10162), so a starter lowered since the approval keeps it unused.
    mode = (await readCarriedBotMode(chat, botId, context, deps)).mode;
    contextKey = botApprovalContextKey(
      botId,
      chat,
      context,
      await deps.readAccountId(),
    );
  } catch {
    return refuse(TEXT.modeUnavailable);
  }
  let rows: readonly BotApprovalRow[] | null;
  try {
    rows = await deps.approvals.list(chat);
  } catch {
    rows = null;
  }
  if (rows === null) return refuse(TEXT.unavailable);
  const row = rows.find(
    (candidate) =>
      candidate.approvalId === approvalId &&
      candidate.surface === 'app-action' &&
      candidate.botId === botId &&
      candidate.chat.projectId === chat.projectId &&
      candidate.chat.worktreeId === chat.worktreeId &&
      candidate.chat.chatId === chat.chatId,
  );
  if (!row) return refuse(TEXT.notFound);
  const notClaimable = rowRefusal(row, toolUseId);
  if (notClaimable !== null) return refuse(notClaimable);
  const key = storedToolKey(row.toolKey);
  const stored = key === null ? null : classifyStoredCall(key, row.call);
  if (key === null || stored === null) return refuse(TEXT.cannotRun);
  // R7: a mode that now blocks the call leaves the grant unclaimed.
  if (!botModeAllowsGrant(stored.actionClass, mode))
    return refuse(row.state === 'claimed' ? TEXT.used : blocked(mode));
  // R11: the reply travels as a direct call of the stored action would, so
  // it runs only the stored call its transport was picked for. Both refusals
  // below come before the claim, so the grant stays unused.
  if (
    reply.transportFor !== undefined &&
    reply.transportFor !== row.fingerprint
  )
    return refuse(row.state === 'claimed' ? TEXT.used : TEXT.transportStale);
  if (reply.signal?.aborted === true)
    return refuse(row.state === 'claimed' ? TEXT.used : TEXT.stopped);
  let claim: Awaited<ReturnType<BotModeGateDeps['approvals']['claim']>>;
  try {
    claim = await deps.approvals.claim({
      approvalId,
      botId,
      chat: {
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
      },
      contextKey,
      toolUseId: toolUseId ? toolUseId : null,
      replayable: stored.replayable,
    });
  } catch {
    return refuse(TEXT.outcomeUnknown);
  }
  switch (claim.kind) {
    case 'claimed': {
      // Run the row the locked claim returned, and only if it is still the
      // call that was classified above.
      const claimed = claim.row;
      if (
        claimed.toolKey !== key ||
        botCallFingerprint(key, claimed.call) !== row.fingerprint
      )
        return refuse(TEXT.cannotRun);
      const result = await run(key, claimed.call, {
        key,
        args: claimed.call,
      });
      return result.isError === true
        ? { ...result, text: `${result.text}\n${TEXT.spent}` }
        : result;
    }
    case 'refused':
      switch (claim.reason) {
        case 'not_found':
          return refuse(TEXT.notFound);
        case 'context_changed':
          return refuse(TEXT.contextChanged);
        case 'not_approved':
          return refuse(TEXT.lapsed);
        case 'already_used':
          return refuse(TEXT.used);
        case 'no_tool_use_id':
          return refuse(TEXT.noToolUseId);
      }
      return refuse(TEXT.cannotRun);
    case 'unavailable':
      return refuse(TEXT.unavailable);
    case 'outcome_unknown':
      return refuse(TEXT.outcomeUnknown);
  }
}
