import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { nextBotModeChangeRow } from '@canopy/protocol/bots/bot-mode-change';
import {
  CORE_CHAT_INGEST_GRANT,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import {
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';

type RecordBotModeChangeAction = Extract<
  CanopyInstructionParams<'core.chat.update'>['action'],
  { type: 'chat.record_bot_mode_change' }
>;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

const REMOTE_SESSION = /^(remote-bridge:|remote-device:)/u;

export function isLocalChatRowCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes('core.chat.write') &&
    caller.grants.includes(CORE_CHAT_INGEST_GRANT) &&
    !REMOTE_SESSION.test(caller.principalId) &&
    !REMOTE_SESSION.test(caller.clientInstanceId)
  );
}

export function assertBotModeRowCaller(caller: CanopyCallerDescriptor): void {
  if (isLocalChatRowCaller(caller)) return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: "Only this computer's app may record a Bot's mode change.",
    details: { reason: 'bot_mode_row_caller' },
    retry: { kind: 'never' },
  });
}

export function botModeRowMutations(
  current: ChatState,
  scope: ScopeKey,
  action: RecordBotModeChangeAction,
  isPrimaryTab: (scope: ScopeKey, tab: PersistedTab) => boolean,
  timestamp: number,
): ChatMutation[] | 'not_found' {
  if (
    !isBotProjectId(scope.projectId) ||
    scope.worktreeId !== BOT_PRIMARY_SCOPE_ID
  )
    return 'not_found';
  const tab = current.tabsFile.tabs.find(({ id }) => id === action.tabId);
  if (!tab || tab.kind === 'file' || !isPrimaryTab(scope, tab))
    return 'not_found';
  const message = nextBotModeChangeRow(
    tab.messages,
    action.before,
    action.mode,
    timestamp,
  );
  return message ? [{ type: 'message.upserted', chatId: tab.id, message }] : [];
}
