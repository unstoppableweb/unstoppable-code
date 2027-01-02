import {
  CanopyOperationError,
  canopyInvalidArgumentError,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  BOT_OWNER_UNREAD_MESSAGE,
  type CanopyInstructionParams,
  type CoreChatAutomationGrants,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  PERSONAL_WORKSPACE_CONTEXT,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { automationGrantsFieldIn } from './bot-automation-grants';
import { isEmptyStarterTab, type PersistedChatTab } from './chat-host-ports';
import { rollbackHolds } from './chat-queued-row-sender';
import { withPackagePick } from './chat-turn-session-reuse';
import {
  provenAgentSendOf,
  type ProvenAgentSend,
} from './chat-turn-launch-features';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type AutomationRunSend = Pick<SendParams, 'chatId' | 'messageId' | 'hostSend'>;
type AutomationSend = AutomationRunSend & Pick<SendParams, 'agentSend'>;
type AutomationDispatch = NonNullable<ProvenAgentSend['automationDispatch']>;
type InitiatedOption = Pick<
  Parameters<ChatStateV2Repository['transactWith']>[2],
  'initiated'
>;

export function automationDispatchOf(
  params: Pick<SendParams, 'agentSend'>,
): AutomationDispatch | undefined {
  return provenAgentSendOf(params)?.automationDispatch;
}

export function dispatchedAutomationId(
  params: Pick<SendParams, 'agentSend'>,
): string | undefined {
  const send = provenAgentSendOf(params);
  const dispatch = send?.automationDispatch;
  if (!send || !dispatch) return undefined;
  const { kind, automationId } = send.provenance.sender;
  if (kind !== 'pipeline')
    return kind === 'project' || kind === 'bot'
      ? dispatch.scheduleId
      : undefined;
  return typeof automationId === 'string' &&
    (dispatch.scheduleId ?? automationId) === automationId
    ? automationId
    : undefined;
}

export const sendsAutomation = (params: AutomationSend): boolean =>
  params.hostSend?.automationRun !== undefined ||
  automationDispatchOf(params) !== undefined;

export function assertAutomationDispatchServed(params: SendParams): void {
  const send = provenAgentSendOf(params);
  const dispatch = send?.automationDispatch;
  if (!send || !dispatch) return;
  const { executionId } = send.provenance.sender;
  const automationId = dispatchedAutomationId(params);
  if (automationId === undefined)
    throw canopyInvalidArgumentError(
      'Only an automation’s own message carries its details.',
    );
  const { initiated, artifactRepublishAutomationId } = dispatch;
  if (
    initiated &&
    (initiated.origin.sourceId !== automationId ||
      (initiated.origin.occurrenceKey !== undefined &&
        initiated.origin.occurrenceKey !== executionId))
  )
    throw canopyInvalidArgumentError(
      'An automation’s message names another start than its own.',
    );
  if (
    artifactRepublishAutomationId !== undefined &&
    artifactRepublishAutomationId !== automationId
  )
    throw canopyInvalidArgumentError(
      'An automation republishes only its own shared artifact.',
    );
  if (!params.launchIntent)
    throw canopyInvalidArgumentError(
      'An automation’s message names the settings it runs with.',
    );
  if (params.stagePrompt)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'An automation’s message to this chat cannot be saved with its start notice yet.',
      details: {
        reason: 'unserved',
        unsupported: ['agentSend.automationDispatch'],
      },
      retry: { kind: 'never' },
    });
}

export function automationGrantsOf(
  params: Pick<SendParams, 'agentSend' | 'scope'>,
): {
  readonly automationGrants?: CoreChatAutomationGrants;
} {
  const {
    packageOverlay,
    pluginSelections,
    sharedConnectionWrites,
    artifactRepublishAutomationId,
  } = automationDispatchOf(params) ?? {};
  return automationGrantsFieldIn(params.scope.workspaceId, {
    ...(packageOverlay !== undefined && { packageOverlay }),
    ...(pluginSelections !== undefined && { pluginSelections }),
    ...(sharedConnectionWrites && { sharedConnectionWrites }),
    ...(artifactRepublishAutomationId !== undefined && {
      artifactRepublishAutomationId,
    }),
  });
}

export function withAutomationContext<Tab extends object>(
  tab: Tab,
  params: Pick<SendParams, 'agentSend' | 'scope'>,
): Tab {
  const { executionContext } = automationDispatchOf(params) ?? {};
  const { packageOverlay, pluginSelections } =
    automationGrantsOf(params).automationGrants ?? {};
  return withPackagePick(
    {
      ...tab,
      ...(executionContext !== undefined && { executionContext }),
      ...(pluginSelections !== undefined && { pluginSelections }),
    },
    packageOverlay,
  );
}

export function automationInitiation(
  params: Pick<SendParams, 'agentSend' | 'chatId' | 'messageId' | 'scope'>,
  timestamp: number,
): InitiatedOption {
  const initiated = automationDispatchOf(params)?.initiated;
  return initiated && !isBotProjectId(params.scope.workspaceId)
    ? {
        initiated: {
          type: 'chat.initiated',
          chatId: params.chatId,
          userMessageId: params.messageId,
          origin: initiated.origin,
          presentation: initiated.presentation,
          acceptedAt: new Date(timestamp).toISOString(),
        },
      }
    : {};
}

export async function assertAutomationRunMaySend(
  dataRoot: string,
  params: AutomationSend,
): Promise<void> {
  const run = params.hostSend?.automationRun;
  const scheduleId = run?.scheduleId ?? dispatchedAutomationId(params);
  if (
    scheduleId === undefined ||
    !(await rollbackHolds(dataRoot, { nativeAutomationScheduleId: scheduleId }))
  )
    return;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'This schedule is on hold, so its message was not sent.',
    details: { reason: 'schedule_held', effects: 'none' },
    retry: { kind: 'never' },
  });
}

export function assertAutomationRunMayWait(
  { hostSend }: AutomationRunSend,
  chat: { readonly executionContext?: string },
): void {
  const run = hostSend?.automationRun;
  if (!run || run.executionContext === (chat.executionContext ?? 'personal'))
    return;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This chat is busy, and this schedule runs for another account or organization than the chat last did. Nothing was sent.',
    details: { reason: 'automation_owner_differs', effects: 'none' },
    retry: { kind: 'never' },
  });
}

const ownerRefused = (reason: string, message: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    details: { reason, effects: 'none' },
    retry: { kind: 'never' },
  });

function ownerIn(context: unknown): WorkspaceContext | null {
  if (context === undefined) return PERSONAL_WORKSPACE_CONTEXT;
  return typeof context === 'string' ? parseWorkspaceContext(context) : null;
}

export function botAutomationOwner(
  params: AutomationSend & Pick<SendParams, 'scope'>,
): WorkspaceContext | undefined {
  const run = params.hostSend?.automationRun ?? automationDispatchOf(params);
  if (!run || !isBotProjectId(params.scope.workspaceId)) return undefined;
  const owner = ownerIn(run.executionContext);
  if (owner) return owner;
  throw ownerRefused(
    'automation_owner_unread',
    "Couldn't read which account or organization this automation runs for, so its message was not sent.",
  );
}

export function assertBotChatTakesAutomation(
  owner: WorkspaceContext | undefined,
  chat: PersistedChatTab,
  hasQueuedMessages: boolean,
): void {
  if (!owner) return;
  const { executionContext } = chat;
  if (
    executionContext === undefined &&
    !hasQueuedMessages &&
    isEmptyStarterTab(chat)
  )
    return;
  const recorded = ownerIn(executionContext);
  if (!recorded)
    throw ownerRefused('bot_owner_unread', BOT_OWNER_UNREAD_MESSAGE);
  if (!isSameWorkspaceContext(recorded, owner))
    throw ownerRefused(
      'automation_owner_differs',
      'This Bot chat belongs to another account or organization than this automation, so its message was not sent.',
    );
}

export function botChatChangedOwner(
  projectId: string,
  chat: { readonly executionContext?: string },
  sentOwner: WorkspaceContext | undefined,
): boolean {
  if (!sentOwner || !isBotProjectId(projectId)) return false;
  const owner = ownerIn(chat.executionContext);
  return owner !== null && !isSameWorkspaceContext(owner, sentOwner);
}

export function automationRunRowFacts({
  messageId,
  hostSend,
}: AutomationRunSend): {
  readonly nativeAutomationRunInputId?: string;
  readonly nativeAutomationScheduleId?: string;
  readonly automationName?: string;
} {
  const run = hostSend?.automationRun;
  if (!run) return {};
  return {
    nativeAutomationRunInputId: messageId,
    nativeAutomationScheduleId: run.scheduleId,
    ...(run.automationName && { automationName: run.automationName }),
  };
}

export const automationStartNotice = (
  chatId: string,
  messageId: string,
  automationName: string | undefined,
  timestamp: number,
): ChatMutation => {
  const activityName = automationName?.trim();
  return {
    type: 'message.upserted',
    chatId,
    message: {
      id: `${messageId}-automation-info`,
      role: 'system',
      timestamp,
      blocks: [
        {
          type: 'automation_info',
          timestamp,
          ...(activityName && { activityName }),
        },
      ],
    },
  };
};

export function automationRunMutations(
  { chatId, messageId, hostSend, agentSend }: AutomationSend,
  timestamp: number,
): ChatMutation[] {
  const run = hostSend?.automationRun ?? automationDispatchOf({ agentSend });
  if (!run) return [];
  const { executionContext } = run;
  return [
    automationStartNotice(chatId, messageId, run.automationName, timestamp),
    ...(executionContext === undefined
      ? []
      : [
          {
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: { executionContext },
          },
        ]),
  ];
}
