import { isBotModeAbove } from '@canopy/protocol/bots/bot-mode';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import {
  BOT_NATIVE_ACTION_KEY_PREFIX,
  BotApprovalRequestSchema,
  BotToolCheckParamsSchema,
  BotToolFactsSchema,
  type BotToolCheckParams,
  type BotToolCheckResult,
  type BotToolFacts,
} from '@canopy/protocol/canopy-core';
import type { BotApprovalStore } from './approval-store';
import {
  BOT_MODE_MATRIX,
  BOT_MODE_SHELL_ROW,
  classifyBotNativeTool,
  isMailTurnNativeRead,
  botApprovalContextKey,
  botCallFingerprint,
  refusalMessage,
  storedNativeCall,
} from './tool-mode';

export interface BotToolSources {
  readonly approvalsChanged?: (chat: BotToolCheckParams['chat']) => void;
  readonly cwd: (botId: BotId) => string;
  readonly readFacts: (
    chat: BotToolCheckParams['chat'],
  ) => Promise<BotToolFacts>;
}

// CAN-9905: no ordinary approval is granted here. Only a native recheck of
// the same use may spend a matching held grant. Never retry a lost reply.
export async function checkBotTool(
  params: BotToolCheckParams,
  sources: BotToolSources | undefined,
  store: Pick<BotApprovalStore, 'resolve'>,
  signal?: AbortSignal,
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
    const facts = BotToolFactsSchema.parse(await sources.readFacts(chat));
    if (
      signal?.aborted ||
      facts.chat.projectId !== chat.projectId ||
      facts.chat.worktreeId !== chat.worktreeId ||
      facts.chat.chatId !== chat.chatId
    )
      return unavailable;

    const { origins, context, accountId } = facts;
    // A mail-triggered turn retains its egress hold with either switch off.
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
    const call = storedNativeCall(toolName, toolInput);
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
      fingerprint: botCallFingerprint(toolName, call),
      contextKey: botApprovalContextKey(botId, chat, context, accountId),
    });
    // Also invalidate on an ambiguous write. Never replay it here.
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
