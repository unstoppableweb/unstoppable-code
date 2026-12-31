import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  botTriggerLostMessageId,
  botTriggerLostText,
  botTriggerMessageId,
} from '@canopy/protocol/bots/bot-triggers';
import {
  CORE_CHAT_INGEST_GRANT,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import {
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';

type RecordLostBotTriggerAction = Extract<
  CanopyInstructionParams<'core.chat.update'>['action'],
  { type: 'chat.record_lost_bot_trigger' }
>;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

const REMOTE_SESSION = /^(remote-bridge:|remote-device:)/u;

export function assertLostBotTriggerCaller(
  caller: CanopyCallerDescriptor,
): void {
  if (
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes('core.chat.write') &&
    caller.grants.includes(CORE_CHAT_INGEST_GRANT) &&
    !REMOTE_SESSION.test(caller.principalId) &&
    !REMOTE_SESSION.test(caller.clientInstanceId)
  )
    return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: "Only this computer's app may record a Bot's lost trigger event.",
    details: { reason: 'lost_bot_trigger_caller' },
    retry: { kind: 'never' },
  });
}

export function lostBotTriggerMutations(
  current: Pick<ChatState, 'tabsFile' | 'runtimeByChatId'>,
  scope: ScopeKey,
  action: RecordLostBotTriggerAction,
  isPrimaryTab: (scope: ScopeKey, tab: PersistedTab) => boolean,
  timestamp: number,
): ChatMutation[] | 'not_found' {
  if (
    !isBotProjectId(scope.projectId) ||
    scope.worktreeId !== BOT_PRIMARY_SCOPE_ID
  )
    return 'not_found';
  const tab = current.tabsFile.tabs.find(({ id }) => id === action.tabId);
  if (!tab || tab.kind === 'file' || tab.readOnly || isPrimaryTab(scope, tab))
    return 'not_found';
  const inputId = botTriggerMessageId(action.eventKey);
  const rowId = botTriggerLostMessageId(action.eventKey);
  const inChat =
    tab.messages.some(({ id }) => id === inputId || id === rowId) ||
    tab.inputDelivery?.rows.some(
      ({ id, payload }) => id === inputId || payload.userMessageId === inputId,
    ) ||
    current.runtimeByChatId[tab.id]?.queuedMessages?.some(
      ({ request }) => request.userMessageId === inputId,
    );
  if (inChat) return [];
  return [
    {
      type: 'message.upserted',
      chatId: tab.id,
      message: {
        id: rowId,
        role: 'system',
        timestamp,
        blocks: [
          { type: 'text', text: botTriggerLostText(action), verbatim: true },
        ],
      },
    },
    {
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: { unread: true, attentionDismissedAt: null },
    },
  ];
}
