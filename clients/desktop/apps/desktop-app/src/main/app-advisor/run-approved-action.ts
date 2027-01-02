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
  forgetRealCall,
  forgetSettledCall,
  realCallOf,
  takeRealCall,
} from './held-real-calls';
import {
  appAdvisorCallTransport,
  type AppAdvisorCallTransport,
} from './streamed-calls';

export interface ApprovedRunTransport {
  readonly transport: AppAdvisorCallTransport;
  readonly fingerprint: string | null;
}

export interface ApprovedRunReply {
  readonly transportFor?: string | null;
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
  upload:
    "This approval is for a file upload, which RunApprovedAction can't run. If the upload call already returned, make the same upload call again; it's allowed once.",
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
  inputGone:
    'This action used a saved secret, and the app no longer has its real input, for example after a restart. Nothing ran. Call the action again, then run this approval.',
  outcomeUnknown:
    "The approval couldn't be confirmed, so the action didn't run. The approval may already be used.",
  transportStale:
    "This approval's action couldn't be matched to this call's connection. Nothing ran; the approval stays unused. Call RunApprovedAction again.",
  stopped:
    'This call was stopped before the approval was used. Nothing ran; the approval stays unused.',
  spent:
    'This approval is now used; call the action again if it is still needed, to ask again.',
});

function refuse(text: string): CanopyInjectedToolTextResult {
  return { text, isError: true };
}

function blocked(mode: keyof typeof BOT_MODE_LABELS): string {
  return `This Bot is on ${BOT_MODE_LABELS[mode]}, which doesn't allow this action now. Nothing ran; the approval stays unused.`;
}

export function storedToolKey(toolKey: string): AppAdvisorToolKey | null {
  const key = APP_ADVISOR_TOOL_KEYS.find((candidate) => candidate === toolKey);
  return key === undefined || key === 'run_approved_action' ? null : key;
}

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
      return toolUseId && row.claimedBy?.toolUseId === toolUseId
        ? null
        : TEXT.used;
    case 'expired':
    case 'stale':
      return TEXT.lapsed;
  }
}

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
  if (row.upload !== undefined) return refuse(TEXT.upload);
  forgetSettledCall(row);
  const notClaimable = rowRefusal(row, toolUseId);
  if (notClaimable !== null) return refuse(notClaimable);
  const key = storedToolKey(row.toolKey);
  const real = realCallOf(row);
  if (real === undefined)
    return refuse(row.state === 'claimed' ? TEXT.used : TEXT.inputGone);
  const stored = key === null ? null : classifyStoredCall(key, real);
  if (key === null || stored === null) return refuse(TEXT.cannotRun);
  if (!botModeAllowsGrant(stored.actionClass, mode))
    return refuse(row.state === 'claimed' ? TEXT.used : blocked(mode));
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
    forgetRealCall(approvalId);
    return refuse(TEXT.outcomeUnknown);
  }
  switch (claim.kind) {
    case 'claimed': {
      const claimed = claim.row;
      const input = takeRealCall(row);
      if (input === undefined) return refuse(TEXT.used);
      if (
        claimed.toolKey !== key ||
        botCallFingerprint(key, claimed.call) !== row.fingerprint
      )
        return refuse(TEXT.cannotRun);
      const result = await run(key, input, { key, args: input });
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
          forgetRealCall(approvalId);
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
      forgetRealCall(approvalId);
      return refuse(TEXT.outcomeUnknown);
  }
}
