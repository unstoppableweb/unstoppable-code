import { isBotModeAbove } from '@canopy/protocol/bots/bot-mode';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import {
  BOT_NATIVE_ACTION_KEY_PREFIX,
  BotApprovalRequestSchema,
  BotToolCheckParamsSchema,
  BotToolFactsSchema,
  type BotToolCheckParams,
  type BotApprovalRequest,
  type BotToolCheckResult,
  type BotToolFacts,
  type BotTurnOrigins,
} from '@canopy/protocol/canopy-core';
import type { BotApprovalStore } from './approval-store';
import {
  BOT_MODE_MATRIX,
  BOT_MODE_SHELL_ROW,
  asStoredCall,
  classifyBotNativeTool,
  isMailTurnNativeRead,
  botApprovalContextKey,
  heldCallFingerprint,
  refusalMessage,
  storedNativeCall,
} from './tool-mode';

type HiddenCall = { readonly value: unknown } | undefined;

export interface BotToolSources {
  readonly approvalsChanged?: (chat: BotToolCheckParams['chat']) => void;
  readonly cwd: (botId: BotId) => string;
  readonly hideStored?: (
    chat: BotToolCheckParams['chat'],
    call: BotApprovalRequest['call'],
    signal?: AbortSignal,
  ) => HiddenCall | Promise<HiddenCall>;
  readonly readFacts: (
    chat: BotToolCheckParams['chat'],
    turn?: BotTurnOrigins,
  ) => Promise<BotToolFacts>;
}

export async function storedBotCall(
  sources: Pick<BotToolSources, 'hideStored'>,
  chat: BotToolCheckParams['chat'],
  call: BotApprovalRequest['call'],
  signal?: AbortSignal,
): Promise<BotApprovalRequest['call']> {
  if (!sources.hideStored) return call;
  const hidden = await sources.hideStored(chat, call, signal);
  if (!hidden) throw new Error('Saved secrets could not be hidden.');
  return asStoredCall(hidden.value);
}

export function heldTurnOrigins(
  facts: BotToolFacts['origins'],
  turn: BotTurnOrigins | undefined,
  botId: BotId,
): BotToolFacts['origins'] | null {
  if (turn === undefined || facts.kind === 'floor')
    return turn?.kind === 'floor' && turn.egress === 'held' ? turn : facts;
  if (turn.kind === 'floor') return turn;
  return turn.origins.every(
    (origin) =>
      origin === botId || facts.bots.some((bot) => bot.botId === origin),
  )
    ? facts
    : null;
}

export function admitsBotMessageWithoutToolChecks(
  facts: BotToolFacts,
  turn: BotTurnOrigins,
  botId: BotId,
): boolean {
  const origins = heldTurnOrigins(facts.origins, turn, botId);
  if (origins === null) return false;
  if (origins.kind === 'floor')
    return origins.egress !== 'held' && !(facts.enabled && facts.shell);
  return (
    !(facts.enabled && facts.shell) ||
    [facts.mode, ...origins.bots.map(({ mode }) => mode)].every(
      (mode) => mode === 'autopilot',
    )
  );
}

export async function checkBotTool(
  params: BotToolCheckParams,
  sources: BotToolSources | undefined,
  store: Pick<BotApprovalStore, 'resolve'>,
  signal?: AbortSignal,
  turn?: BotTurnOrigins,
): Promise<BotToolCheckResult> {
  const unavailable = { refusal: refusalMessage('mode_unavailable', null) };
  let failure = unavailable;
  const allow = { refusal: null };
  try {
    const { chat, toolName, toolInput, toolUseId } =
      BotToolCheckParamsSchema.parse(params);
    const botId = botIdForProjectId(chat.projectId);
    if (!botId || !sources || signal?.aborted) return unavailable;
    const action = await classifyBotNativeTool(
      toolName,
      toolInput,
      sources.cwd(botId),
    );
    if (signal?.aborted) return unavailable;
    if (
      action === 'read' &&
      Object.values(BOT_MODE_MATRIX.read).every(
        (decision) => decision === 'allowed',
      ) &&
      isMailTurnNativeRead(toolName, toolInput)
    )
      return allow;
    const facts = BotToolFactsSchema.parse(await sources.readFacts(chat, turn));
    if (
      signal?.aborted ||
      facts.chat.projectId !== chat.projectId ||
      facts.chat.worktreeId !== chat.worktreeId ||
      facts.chat.chatId !== chat.chatId
    )
      return unavailable;

    const { context, accountId } = facts;
    const origins = heldTurnOrigins(facts.origins, turn, botId);
    if (origins === null) return unavailable;
    if (
      origins.kind === 'floor' &&
      origins.egress === 'held' &&
      !(action === 'read' && isMailTurnNativeRead(toolName, toolInput))
    ) {
      return {
        refusal: refusalMessage(
          'blocked',
          'read-only',
          action,
          undefined,
          true,
        ),
      };
    }
    if (!facts.enabled || !facts.shell) return allow;
    let mode = facts.mode;
    if (origins.kind === 'floor') mode = 'read-only';
    else
      for (const origin of origins.bots) {
        if (origin.botId !== botId && isBotModeAbove(mode, origin.mode))
          mode = origin.mode;
      }
    const carried = mode !== facts.mode;
    const decision =
      action === 'shell'
        ? BOT_MODE_SHELL_ROW[mode]
        : BOT_MODE_MATRIX[action][mode];
    if (decision === 'allowed') return allow;
    if (decision === 'blocked')
      return {
        refusal: refusalMessage(
          action === 'unclassified' ? 'unclassified' : 'blocked',
          mode,
          action,
          undefined,
          carried,
        ),
      };
    if (!toolUseId)
      return {
        refusal: refusalMessage(
          'needs_approval',
          mode,
          action,
          undefined,
          carried,
        ),
      };
    failure = {
      refusal: refusalMessage(
        'approval_unavailable',
        mode,
        action,
        undefined,
        carried,
      ),
    };
    const named = storedNativeCall(toolName, toolInput);
    const call = turn
      ? await storedBotCall(sources, chat, named, signal)
      : named;
    if (signal?.aborted) return unavailable;
    const request = BotApprovalRequestSchema.parse({
      botId,
      chat,
      context,
      surface: 'native',
      toolKey: toolName,
      actionKey: BOT_NATIVE_ACTION_KEY_PREFIX + toolName,
      actionClass: action,
      requestedMode: mode,
      call,
      fingerprint: heldCallFingerprint(toolName, named, call),
      contextKey: botApprovalContextKey(botId, chat, context, accountId),
    });
    const answer = await store
      .resolve(request, toolUseId)
      .finally(() => sources.approvalsChanged?.(chat));
    if (signal?.aborted) return unavailable;
    if (answer.kind === 'claimed') return allow;
    return {
      refusal: refusalMessage(
        answer.kind === 'awaiting'
          ? 'awaiting_approval'
          : answer.kind === 'declined'
            ? 'declined'
            : 'approval_unavailable',
        mode,
        action,
        undefined,
        carried,
      ),
    };
  } catch {
    return failure;
  }
}
