import { isApprovalMode } from '@canopy/protocol/approval-policy';
import { isCodexSpeed } from '@canopy/protocol/automations';
import type { CoreHookQueueChatPayload } from '@canopy/protocol/canopy-core';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import { isValidId } from '../identifiers';
import { isChatInterfaceMode } from '../preferences/domain/field-normalizers';
import { OperationLedgerRefusedError } from '../operations/ledger/errors';
import type { HookChatClaims } from './hook-chat-claims';
import type { HookQueueReconciliation } from './hook-queue';

const HARNESSES: readonly string[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
];

function readable(chat: CoreHookQueueChatPayload): boolean {
  const { identity, ids, modelConfig } = chat;
  const suffix = `${identity.operationId}-${identity.actionIndex}`;
  return (
    ids.chatId === `chat-hook-${suffix}` &&
    ids.userMessageId === `msg-hook-${suffix}` &&
    ids.queueId === `queued-hook-${suffix}` &&
    ids.hookInfoMessageId === `msg-hook-${suffix}-info` &&
    ids.unavailablePluginsMessageId === `msg-hook-${suffix}-unavailable` &&
    chat.chatId === ids.chatId &&
    chat.userMessageId === ids.userMessageId &&
    isValidId(ids.chatId) &&
    isValidId(ids.userMessageId) &&
    isValidId(chat.projectId) &&
    isValidId(chat.worktreeId) &&
    (chat.selectedRepoId === undefined || isValidId(chat.selectedRepoId)) &&
    HARNESSES.includes(chat.executionHarness) &&
    isThinkingLevel(modelConfig.thinkingLevel) &&
    isCodexSpeed(modelConfig.speed) &&
    isThinkingLevel(chat.thinkingLevel) &&
    (chat.retainedCodexSpeed === undefined ||
      isCodexSpeed(chat.retainedCodexSpeed)) &&
    (chat.approvalMode === undefined || isApprovalMode(chat.approvalMode)) &&
    (chat.interfaceMode === undefined ||
      isChatInterfaceMode(chat.interfaceMode))
  );
}

export async function reconcileQueuedHookChat(
  claims: Pick<HookChatClaims, 'lookup'>,
  chat: CoreHookQueueChatPayload,
): Promise<HookQueueReconciliation> {
  if (!readable(chat)) return { status: 'lost' };
  try {
    const claim = await claims.lookup({
      runOperationId: chat.identity.operationId,
      chatId: chat.chatId,
      userMessageId: chat.userMessageId,
      scope: { workspaceId: chat.projectId, worktreeId: chat.worktreeId },
    });
    return claim
      ? {
          status: 'started',
          outcome: { kind: 'chat', chatId: chat.chatId, result: 'started' },
        }
      : { status: 'not_started' };
  } catch (error) {
    if (
      error instanceof OperationLedgerRefusedError &&
      error.refusal === 'key-reused'
    )
      return { status: 'lost' };
    throw error;
  }
}
