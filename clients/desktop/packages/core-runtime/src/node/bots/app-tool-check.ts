import { isBotModeAbove, type BotMode } from '@canopy/protocol/bots/bot-mode';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import {
  BotApprovalRequestSchema,
  BotToolFactsSchema,
  isBotModeExceptable,
  type BotApprovalRequest,
  type BotApprovalRow,
  type BotToolCheckResult,
  type BotToolFacts,
  type BotTurnOrigins,
} from '@canopy/protocol/canopy-core';
import type { BotApprovalStore } from './approval-store';
import {
  heldTurnOrigins,
  storedBotCall,
  type BotToolSources,
} from './tool-check';
import {
  asStoredCall,
  BOT_MODE_MATRIX,
  BOT_MODE_SHELL_ROW,
  botApprovalContextKey,
  botCallFingerprint,
  refusalMessage,
  type BotModeRefusalReason,
} from './tool-mode';

type BotChat = BotApprovalRequest['chat'];

export interface BotAppToolRule {
  readonly actionClass: 'read' | 'local-change' | 'shell';
  readonly mailTurnRead: boolean;
}

export type BotAppToolRules = ReadonlyMap<string, BotAppToolRule>;

export interface BotAppToolCall {
  readonly chat: BotChat;
  readonly tool: string;
  readonly input: unknown;
  readonly toolUseId: string | null;
}

export interface BotAppToolPorts {
  readonly sources: BotToolSources | undefined;
  readonly store: Pick<
    BotApprovalStore,
    'resolve' | 'claim' | 'list' | 'exceptions'
  >;
  readonly rules: BotAppToolRules;
}

interface HeldBotMode {
  readonly facts: BotToolFacts;
  readonly origins: BotToolFacts['origins'];
  readonly mode: BotMode;
  readonly carried: boolean;
  readonly startedByBot: boolean;
}

const actionKeyOf = (tool: string): string => `tool:${tool}`;

async function readHeldMode(
  chat: BotChat,
  botId: BotId,
  sources: BotToolSources,
  turn: BotTurnOrigins,
  signal: AbortSignal,
): Promise<HeldBotMode | null> {
  const facts = BotToolFactsSchema.parse(await sources.readFacts(chat, turn));
  const origins = heldTurnOrigins(facts.origins, turn, botId);
  if (
    signal.aborted ||
    origins === null ||
    facts.chat.projectId !== chat.projectId ||
    facts.chat.worktreeId !== chat.worktreeId ||
    facts.chat.chatId !== chat.chatId
  )
    return null;
  let { mode } = facts;
  if (origins.kind === 'floor') mode = 'read-only';
  else
    for (const origin of origins.bots)
      if (origin.botId !== botId && isBotModeAbove(mode, origin.mode))
        mode = origin.mode;
  return {
    facts,
    origins,
    mode,
    carried: mode !== facts.mode,
    startedByBot:
      origins.kind === 'floor' ||
      origins.bots.some((origin) => origin.botId !== botId),
  };
}

async function isAlwaysAllowed(
  { facts, startedByBot }: HeldBotMode,
  botId: BotId,
  actionKey: string,
  actionClass: BotAppToolRule['actionClass'],
  store: Pick<BotApprovalStore, 'exceptions'>,
): Promise<boolean> {
  const { context } = facts;
  if (
    startedByBot ||
    facts.orgLimited !== false ||
    !isBotModeExceptable(actionClass, actionKey)
  )
    return false;
  const exceptions = await store.exceptions().catch(() => []);
  return exceptions.some(
    (exception) =>
      exception.botId === botId &&
      exception.actionKey === actionKey &&
      exception.actionClass === actionClass &&
      (exception.scope.kind === 'organization'
        ? context.kind === 'organization' &&
          context.organizationId === exception.scope.organizationId
        : context.kind === 'personal'),
  );
}

export async function checkBotAppTool(
  call: BotAppToolCall,
  ports: BotAppToolPorts,
  turn: BotTurnOrigins,
  signal: AbortSignal,
): Promise<BotToolCheckResult> {
  const { chat, tool, input, toolUseId } = call;
  const refused = (
    reason: BotModeRefusalReason,
    ...details: [
      mode: BotMode | null,
      actionClass?: BotAppToolRule['actionClass'] | 'external',
      approvalId?: string,
      carried?: boolean,
    ]
  ): BotToolCheckResult => ({ refusal: refusalMessage(reason, ...details) });
  const { sources, store } = ports;
  const rule = ports.rules.get(tool);
  const botId = botIdForProjectId(chat.projectId);
  let failure = refused('mode_unavailable', null);
  if (!rule || !botId || !sources || signal.aborted) return failure;
  const { actionClass, mailTurnRead } = rule;
  if (actionClass === 'read')
    return !mailTurnRead && turn.kind === 'floor' && turn.egress === 'held'
      ? refused('blocked', 'read-only', 'external', undefined, true)
      : { refusal: null };
  try {
    const held = await readHeldMode(chat, botId, sources, turn, signal);
    if (!held) return failure;
    const { facts, origins, mode, carried } = held;
    if (origins.kind === 'floor' && origins.egress === 'held')
      return refused(
        'blocked',
        'read-only',
        actionClass,
        undefined,
        !facts.enabled || carried,
      );
    if (!facts.enabled) return { refusal: null };
    const decision =
      actionClass === 'shell' && facts.shell
        ? BOT_MODE_SHELL_ROW[mode]
        : BOT_MODE_MATRIX[actionClass][mode];
    if (decision === 'allowed') return { refusal: null };
    if (decision === 'blocked')
      return refused('blocked', mode, actionClass, undefined, carried);
    if (actionClass === 'shell')
      return refused('needs_approval', mode, actionClass, undefined, carried);
    const actionKey = actionKeyOf(tool);
    if (await isAlwaysAllowed(held, botId, actionKey, actionClass, store))
      return signal.aborted ? failure : { refusal: null };
    failure = refused(
      'approval_unavailable',
      mode,
      actionClass,
      undefined,
      carried,
    );
    const stored = await storedBotCall(
      sources,
      chat,
      asStoredCall(input ?? {}),
      signal,
    );
    if (signal.aborted) return failure;
    const answer = await store
      .resolve(
        BotApprovalRequestSchema.parse({
          botId,
          chat,
          context: facts.context,
          surface: 'app-action',
          toolKey: tool,
          actionKey,
          actionClass,
          requestedMode: mode,
          call: stored,
          fingerprint: botCallFingerprint(tool, stored),
          contextKey: botApprovalContextKey(
            botId,
            chat,
            facts.context,
            facts.accountId,
          ),
        }),
        toolUseId,
      )
      .finally(() => sources.approvalsChanged?.(chat));
    if (signal.aborted) return failure;
    switch (answer.kind) {
      case 'awaiting':
        return refused(
          'awaiting_approval',
          mode,
          actionClass,
          answer.approvalId,
          carried,
        );
      case 'approved':
        return refused(
          'approved_use_run',
          mode,
          actionClass,
          answer.approvalId,
          carried,
        );
      case 'declined':
        return refused(
          'declined',
          mode,
          actionClass,
          answer.approvalId,
          carried,
        );
      default:
        return failure;
    }
  } catch {
    return failure;
  }
}

export const BOT_APPROVED_TOOL_TEXT = Object.freeze({
  off: "RunApprovedAction isn't available because Bot modes are off. Nothing ran.",
  modeUnavailable:
    "This Bot's mode couldn't be read, so the approved action didn't run.",
  blocked:
    "This work's Bot mode doesn't allow this action now. Nothing ran; the approval stays unused.",
  pending:
    "The person hasn't answered this approval yet. Nothing ran; you'll get a message when they answer.",
  declined:
    'The person declined this action. Nothing ran; continue without it.',
  used: 'This approval was already used by an earlier call; this call ran nothing. Check the current state before asking again.',
  lapsed:
    'This approval is no longer usable. Nothing ran; call the action again if it is still needed, to ask again.',
  contextChanged:
    'This approval was given in another workspace or account. Nothing ran; call the action again if it is still needed, to ask in this one.',
  cannotRun: "This approval's stored action can't run. Nothing ran.",
  outcomeUnknown:
    "The approval couldn't be confirmed, so the action didn't run. The approval may already be used.",
  spent:
    'This approval is now used; call the action again if it is still needed, to ask again.',
});

export type BotApprovedToolClaim =
  | { readonly kind: 'elsewhere' }
  | { readonly kind: 'refused'; readonly text: string }
  | { readonly kind: 'run'; readonly tool: string; readonly input: unknown };

const ROW_REFUSALS: Readonly<
  Record<Exclude<BotApprovalRow['state'], 'approved'>, string>
> = {
  pending: BOT_APPROVED_TOOL_TEXT.pending,
  declined: BOT_APPROVED_TOOL_TEXT.declined,
  claimed: BOT_APPROVED_TOOL_TEXT.used,
  expired: BOT_APPROVED_TOOL_TEXT.lapsed,
  stale: BOT_APPROVED_TOOL_TEXT.lapsed,
};

export async function claimBotAppTool(
  request: {
    readonly chat: BotChat;
    readonly approvalId: string;
    readonly toolUseId: string;
  },
  ports: BotAppToolPorts,
  turn: BotTurnOrigins,
  signal: AbortSignal,
): Promise<BotApprovedToolClaim> {
  const { chat, approvalId, toolUseId } = request;
  const refuse = (
    text: keyof typeof BOT_APPROVED_TOOL_TEXT,
  ): BotApprovedToolClaim => ({
    kind: 'refused',
    text: BOT_APPROVED_TOOL_TEXT[text],
  });
  const { sources, store, rules } = ports;
  const row = (await store.list()).find(
    (candidate) =>
      candidate.approvalId === approvalId &&
      candidate.surface === 'app-action' &&
      candidate.chat.projectId === chat.projectId &&
      candidate.chat.worktreeId === chat.worktreeId &&
      candidate.chat.chatId === chat.chatId,
  );
  const rule = row && rules.get(row.toolKey);
  if (!row || !rule) return { kind: 'elsewhere' };
  const botId = botIdForProjectId(chat.projectId);
  if (!botId || !sources || row.botId !== botId)
    return refuse('modeUnavailable');
  let held: HeldBotMode | null;
  try {
    held = await readHeldMode(chat, botId, sources, turn, signal);
  } catch {
    held = null;
  }
  if (!held) return refuse('modeUnavailable');
  const { facts, mode } = held;
  if (!facts.enabled) return refuse('off');
  if (row.state !== 'approved')
    return { kind: 'refused', text: ROW_REFUSALS[row.state] };
  if (BOT_MODE_MATRIX[rule.actionClass][mode] === 'blocked')
    return refuse('blocked');
  let claim: Awaited<ReturnType<BotApprovalStore['claim']>>;
  try {
    claim = await store.claim({
      approvalId,
      botId,
      chat,
      contextKey: botApprovalContextKey(
        botId,
        chat,
        facts.context,
        facts.accountId,
      ),
      toolUseId,
      replayable: false,
    });
  } catch {
    return refuse('outcomeUnknown');
  } finally {
    sources.approvalsChanged?.(chat);
  }
  if (claim.kind === 'refused')
    return refuse(
      claim.reason === 'context_changed'
        ? 'contextChanged'
        : claim.reason === 'already_used'
          ? 'used'
          : 'lapsed',
    );
  return claim.row.toolKey === row.toolKey &&
    botCallFingerprint(row.toolKey, claim.row.call) === row.fingerprint
    ? { kind: 'run', tool: row.toolKey, input: claim.row.call }
    : refuse('cannotRun');
}
