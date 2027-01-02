import { HOSTED_BACKGROUND_WORK_REFUSAL } from '@canopy/protocol/remote-control/channels';
import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { ChatTurnBusyError } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { WorkerPipelineHostResult } from '@canopy/protocol/canopy-core';
import { clampToLiveApprovalMode } from '../approvals/live-approval-modes';
import { assertBotChatScope } from '../bots/bot-chat-scope';
import {
  MainHostedPromptNotSentError,
  runningMainHostedTurn,
  unsentMainHostedPrompt,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import { refuseUnreadTabFields } from '../canopy-runtime/daemon-chat-tab-fields';
import {
  daemonHostSendUnwired,
  mainHostedHostSend,
} from '../canopy-runtime/daemon-host-chat-send';
import { resolvePersistedApprovalMode } from '../lib/approval-mode-resolution';
import { withMainHostedChatReads } from '../lib/chat-tabs-reader';
import { isTerminalBackedClaudeTab } from '../lib/terminal-driven-chat';
import { specialNativeSendHoldsForBackgroundWork } from '../lib/turn-session-reuse';
import {
  daemonChatTurnActive,
  readSessionChatScope,
} from '../services/session-chat-scope-reads';
import {
  askedOfDaemon,
  assertHostedBotSend,
  BotStillReplyingError,
  runAsHostedBotDelivery,
  storedHostedBotDelivery,
  type HostedBotDeliveryProgress,
} from './hosted-bot-turn';

type HostedBotChat = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId'
>;

type ReadStoredChoices = (
  target: HostedBotChat,
) => Promise<
  Pick<
    PersistedChatTab,
    | 'pluginSelections'
    | 'deferredToolsAllowed'
    | 'modelConfig'
    | 'providerType'
    | 'sdkSessionId'
    | 'globalInstructionsSnapshot'
    | 'claudeForkSessionOnNextSend'
  > & { readonly settingsModel?: string | null }
>;

function isAboutTheMessage({ payload }: CanopyOperationError): boolean {
  const { details } = payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === 'host_state_unwired'
  );
}

function mayPassWithTime(error: unknown): error is Error {
  if (error instanceof ChatTurnBusyError) return true;
  if (!(error instanceof CanopyOperationError)) return false;
  const { kind } = error.payload;
  return (
    (kind === 'capability_unavailable' && !isAboutTheMessage(error)) ||
    kind === 'unavailable' ||
    kind === 'deadline_exceeded'
  );
}

async function asHeld(error: unknown): Promise<unknown> {
  if (!mayPassWithTime(error)) return error;
  const { WatcherRecipientNotReadyError } =
    await import('./local-watcher-scheduler');
  return Object.assign(new WatcherRecipientNotReadyError(), {
    message: error.message,
    outcome: 'held' as const,
  });
}

export function heldWatcherOwnerFailure(
  error: unknown,
): Extract<WorkerPipelineHostResult, { status: 'failure' }> | null {
  if (!(error instanceof Error && 'outcome' in error)) return null;
  if (error.outcome !== 'held') return null;
  return {
    status: 'failure',
    failureReason: 'target_not_ready',
    message: 'The Bot chat cannot take this message yet.',
    outputs: {},
  };
}

function sessionToContinue(
  chatProvider: PersistedChatTab['providerType'],
  stored: Awaited<ReturnType<ReadStoredChoices>>,
): Pick<ChatSendMessageRequest, 'sdkSessionId' | 'globalInstructionsSnapshot'> {
  const { providerType, sdkSessionId, globalInstructionsSnapshot } = stored;
  if (
    sdkSessionId === undefined ||
    providerType !== chatProvider ||
    stored.claudeForkSessionOnNextSend === true
  )
    return {};
  return {
    sdkSessionId,
    ...(globalInstructionsSnapshot !== undefined && {
      globalInstructionsSnapshot,
    }),
  };
}

export async function readHostedBotChat(
  target: HostedBotChat,
  readStoredChoices: ReadStoredChoices,
): Promise<Partial<ChatSendMessageRequest> | undefined> {
  const { projectId, worktreeId, chatId } = target;
  try {
    const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
    const row = tabsFile.tabs.find(({ id }) => id === chatId);
    if (!row || (row.kind ?? 'chat') !== 'chat' || row.readOnly)
      return undefined;
    const tab = refuseUnreadTabFields(row);
    if (isTerminalBackedClaudeTab(tab)) return undefined;
    const { model, providerType, thinkingLevel } = tab;
    const stored = await readStoredChoices(target);
    const {
      pluginSelections,
      deferredToolsAllowed,
      modelConfig,
      settingsModel,
    } = stored;
    if (settingsModel !== undefined && settingsModel !== (row.model ?? null))
      throw daemonHostSendUnwired("This chat's model was changed just now.");
    const contextWindow = modelConfig?.contextWindow;
    return {
      ...(model && { model }),
      ...(providerType && { providerType }),
      ...(thinkingLevel && { thinkingLevel }),
      ...sessionToContinue(providerType, stored),
      ...((row.modelConfig ?? contextWindow !== undefined) && {
        modelConfig: {
          ...row.modelConfig,
          ...(contextWindow !== undefined && { contextWindow }),
        },
      }),
      ...(pluginSelections && { pluginSelections }),
      deferredToolsAllowed: deferredToolsAllowed !== false,
      approvalMode: await resolvePersistedApprovalMode(
        projectId,
        worktreeId,
        clampToLiveApprovalMode(
          projectId,
          worktreeId,
          chatId,
          tab.approvalMode,
        ),
      ),
    };
  } catch (error) {
    throw await asHeld(error);
  }
}

export async function sendHostedBotWatcher(
  request: ChatSendMessageRequest,
): Promise<void> {
  const progress: HostedBotDeliveryProgress = { saving: false };
  try {
    await runAsHostedBotDelivery(
      'watcher',
      request,
      () => deliverHostedBotMessage(request),
      progress,
    );
  } catch (error) {
    if (unsentMainHostedPrompt(request) || progress.unstartedInDaemon)
      throw Object.assign(
        error instanceof Error
          ? error
          : new MainHostedPromptNotSentError('Its turn did not start.'),
        { outcome: 'unconfirmed' as const },
      );
    throw await asHeld(error);
  }
}

export async function deliverHostedBotMessage(
  request: ChatSendMessageRequest,
): Promise<void> {
  assertHostedBotSend(request, undefined);
  const [stored, feature] = storedHostedBotDelivery(request);
  if (feature) mainHostedHostSend(stored, feature);
  if (await runsHostedBotMessage(request)) return;
  const { dispatchLocalWorktreeChatMessage } =
    await import('../services/chat-service');
  try {
    await dispatchLocalWorktreeChatMessage(request);
  } catch (error) {
    throw error instanceof BotStillReplyingError
      ? new ChatTurnBusyError()
      : error;
  }
}

export async function runsHostedBotMessage(
  request: ChatSendMessageRequest,
): Promise<boolean> {
  await withMainHostedChatReads(request, () =>
    assertBotChatScope(request, 'send'),
  );
  const running = runningMainHostedTurn(request, { includePending: true });
  if (
    running?.promptSent &&
    running.target.userMessageId === request.userMessageId
  )
    return true;
  const { daemon } = await readSessionChatScope(
    request.projectId,
    request.worktreeId,
  );
  const ownTurn =
    !running &&
    daemon?.runningMessageIds?.[request.chatId] === request.userMessageId &&
    (askedOfDaemon(request) ??
      (await withMainHostedChatReads(request, async () =>
        (await import('./daemon-bot-turn')).daemonBotTurnSelection(request),
      ))) !== undefined;
  if (
    running ||
    (!ownTurn && daemon && daemonChatTurnActive(daemon, request.chatId))
  )
    throw new ChatTurnBusyError();
  if (await specialNativeSendHoldsForBackgroundWork(request))
    throw daemonHostSendUnwired(HOSTED_BACKGROUND_WORK_REFUSAL);
  return false;
}
