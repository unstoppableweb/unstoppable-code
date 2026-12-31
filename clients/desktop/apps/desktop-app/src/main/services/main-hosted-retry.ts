import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { ChatRetryHeldError } from '@canopy/core-runtime/node/chat/transient-retry/scheduler';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { narrowApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import {
  isTerminalBackedInterfaceMode,
  type ChatSendMessageRequest,
  type PersistedChatMessage,
  type PersistedChatTab,
  type UsageLimitedChatTarget,
} from '@canopy/desktop-shared/types';
import type { UsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { refusalReason } from '../agent-messaging/passing-refusals';
import {
  resolveBotEffectTarget,
  runResolvedBotEffect,
} from '../bots/bot-effect-admission';
import {
  botModeOriginsStamp,
  requestTurnBotModeOrigins,
} from '../bots/bot-mode-origins';
import { MainHostedDeliveryUnknownError } from '../canopy-runtime/daemon-chat-provider-event-route';
import { asOwnRetry } from '../canopy-runtime/own-usage-resume';
import {
  RetryNotRunError,
  RetrySupersededError,
  withRetrySend,
} from '../canopy-runtime/main-hosted-retries';
import { getEffectiveClaudeChatInterfaceMode } from '../lib/claude-tui-chats';
import { withStoredSendSettings } from '../lib/stored-send-settings';
import type { FailedHostedTurn } from '../lib/transient-error-retry-service';
import { isTurnHeldForBackgroundWorkError } from '../lib/turn-session-reuse';
import { ChatTurnBusyError } from './chat-queue-service';
import { dispatchLocalWorktreeChatMessage } from './chat-service';
import {
  assertKeepsBackgroundWork,
  BACKGROUND_WORK_RUNS,
  hasMainHostedLiveSession,
  readHostSendChat,
  readMainHostedChatTail,
  readMainHostedHostChat,
  readMainHostedStoredChat,
  type MainHostedHostChat,
} from './main-hosted-host-chat';
import {
  readRetryAccount,
  retryAccountChanged,
} from './main-hosted-retry-account';
import { mainSendsIntoServedChats } from './served-chat-dispatch';
import {
  daemonChatQueue,
  daemonChatTurnActive,
  readSessionChatScope,
} from './session-chat-scope-reads';

const CHAT_BUSY = 'The chat is already running a turn.';

async function readWhileLastInput(
  { projectId, worktreeId, chatId }: UsageLimitedChatTarget,
  { inputs, provider }: FailedHostedTurn,
): Promise<{ tab: PersistedChatTab; messages: PersistedChatMessage[] }> {
  const [{ tabsFile, daemon }, messages] = await Promise.all([
    readSessionChatScope(projectId, worktreeId),
    readMainHostedChatTail({ projectId, worktreeId, chatId }),
  ]);
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  const typed = messages.filter((message) => isRootUserTurnBoundary(message));
  const last = typed[typed.length - 1];
  if (
    !tab ||
    tab.readOnly ||
    (daemon && daemonChatQueue(daemon, chatId)?.queue.length) ||
    (last && !inputs.some(({ userMessageId }) => userMessageId === last.id))
  )
    throw new RetrySupersededError();
  if (daemon && daemonChatTurnActive(daemon, chatId))
    throw new RetryNotRunError(CHAT_BUSY);
  if (
    (tab.providerType ?? provider) === 'claude' &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(tab.interfaceMode),
    )
  )
    throw new RetryNotRunError('This chat is open in its terminal.');
  return { tab, messages: [...messages] };
}

export async function readMainHostedRetryTab(
  target: UsageLimitedChatTarget,
  failed: FailedHostedTurn,
): Promise<PersistedChatTab | undefined> {
  try {
    const { tab, messages } = await readWhileLastInput(target, failed);
    return { ...tab, messages };
  } catch (error) {
    if (error instanceof RetrySupersededError) return undefined;
    throw error;
  }
}

async function readRetryChat(target: UsageLimitedChatTarget): Promise<{
  readonly chat: MainHostedHostChat | undefined;
  readonly stored: boolean;
}> {
  if (mainSendsIntoServedChats(target.projectId))
    return { chat: await readHostSendChat(target), stored: false };
  if (!hasMainHostedLiveSession(target))
    return { chat: await readMainHostedStoredChat(target), stored: true };
  const chat = await readMainHostedHostChat(target);
  if (chat) await assertKeepsBackgroundWork(target, chat.options);
  return { chat, stored: false };
}

function retryRequest(
  { projectId, worktreeId, chatId }: UsageLimitedChatTarget,
  prompt: UsageLimitResumePrompt,
  userMessageId: string,
  { inputs }: FailedHostedTurn,
  options: Partial<ChatSendMessageRequest>,
): ChatSendMessageRequest {
  const last = inputs[inputs.length - 1];
  if (!last) throw new RetrySupersededError();
  const again = prompt.resendsUserMessage ? last : undefined;
  return {
    ...options,
    projectId,
    worktreeId,
    chatId,
    userMessageId,
    text: again?.text ?? prompt.text,
    fileReferences: again?.fileReferences,
    attachmentPaths: again?.attachmentPaths,
    attachmentPromptContexts: again?.attachmentPromptContexts,
    hiddenContext: again?.hiddenContext,
    inputMode: again?.inputMode ?? 'typed',
    initiationSource: 'automation',
    botModeOrigins: unionStoredBotModeOrigins(
      ...inputs.map((input) =>
        botModeOriginsStamp(requestTurnBotModeOrigins(input), null),
      ),
    ),
    approvalMode: inputs.reduce(
      (mode, { approvalMode }) => narrowApprovalMode(mode, approvalMode),
      options.approvalMode ?? 'ask',
    ),
  };
}

function isChatBusy(error: unknown): boolean {
  const reason = refusalReason(error);
  return (
    error instanceof ChatTurnBusyError ||
    reason === 'foreground_held' ||
    reason === 'not_first' ||
    reason === 'pinned_resume_queue_unserved'
  );
}

export async function dispatchMainHostedRetry(
  target: UsageLimitedChatTarget,
  prompt: UsageLimitResumePrompt,
  userMessageId: string,
  failed: FailedHostedTurn,
  shouldContinue: () => boolean,
): Promise<void> {
  const effectTarget = resolveBotEffectTarget({ projectId: target.projectId });
  if (effectTarget.kind === 'unresolved')
    throw new RetryNotRunError('This chat is not available.');
  const account = await failed.account;
  if (!account)
    throw new RetryNotRunError(
      "It isn't known which account the failed message ran on.",
    );
  const assertSameAccount = (): void => {
    if (retryAccountChanged(account, readRetryAccount(failed.provider)))
      throw new RetryNotRunError('Your account or organization changed.');
  };
  assertSameAccount();
  const { chat, stored } = await readRetryChat(target).catch(
    (error: unknown) => {
      throw error instanceof Error && error.message === BACKGROUND_WORK_RUNS
        ? new ChatRetryHeldError()
        : error;
    },
  );
  if (!chat) throw new RetrySupersededError();
  const built = retryRequest(
    target,
    prompt,
    userMessageId,
    failed,
    chat.options,
  );
  const request = asOwnRetry(
    stored ? await withStoredSendSettings(built) : built,
    failed.usedOwnLogin
      ? account.provider?.slice(failed.provider.length + 1)
      : undefined,
  );
  await readWhileLastInput(target, failed);
  if (!shouldContinue()) return;
  assertSameAccount();
  try {
    await withRetrySend(request, shouldContinue, () =>
      runResolvedBotEffect(effectTarget, undefined, () =>
        dispatchLocalWorktreeChatMessage(request, undefined, false, true),
      ),
    );
  } catch (error) {
    if (isChatBusy(error)) {
      await readWhileLastInput(target, {
        ...failed,
        inputs: [...failed.inputs, request],
      });
      throw new RetryNotRunError(CHAT_BUSY);
    }
    throw error;
  }
}

export function mainHostedRetryEndReason(error: unknown): string | undefined {
  if (error instanceof RetrySupersededError) return undefined;
  if (
    error instanceof CanopyOutcomeUnknownError ||
    error instanceof MainHostedDeliveryUnknownError ||
    (error instanceof CanopyOperationError &&
      error.runtimeCause instanceof CanopyOutcomeUnknownError)
  )
    return 'The automatic retry may already have been sent, so it is not sent again.';
  if (error instanceof CanopyOperationError)
    return `The automatic retry did not run. ${error.payload.message}`;
  if (
    error instanceof Error &&
    (error instanceof RetryNotRunError ||
      isTurnHeldForBackgroundWorkError(error))
  )
    return `The automatic retry did not run. ${error.message}`;
  return 'The automatic retry did not run. Send the message again.';
}
