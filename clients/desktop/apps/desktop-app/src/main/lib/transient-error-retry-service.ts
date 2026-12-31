import { randomUUID } from 'node:crypto';
import { isLatestUserMessageAmbient } from '../app-advisor/ambient-turn-policy';
import type { BrowserWindow } from 'electron';
import {
  CHAT_TRANSIENT_RETRY_DELAYS_MS,
  CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS,
  classifyAgentFailure,
  isRetryableCodexTransportFailureEvent,
} from '@canopy/execution-engine/agent-failures';
import {
  computeUsageLimitResumePrompt,
  isLatestUserMessageHidden,
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
  type UsageLimitResumePrompt,
} from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import {
  IPC_CHANNELS,
  TRANSIENT_RETRY_STATE_EVENT_TYPE,
  getProviderForModel,
  isTerminalBackedInterfaceMode,
  type AgentProviderType,
  type ChatActiveSessionInfo,
  type ChatCommandEnvelope,
  type ChatCommandOutcome,
  type ChatCommandResult,
  type ChatSendMessageCommand,
  type ChatSendMessageRequest,
  type PersistedChatTab,
  type PersistedCommandReceipt,
  type TransientRetryStateEventData,
  type TransientRetryStateSnapshotEntry,
  type UsageLimitedChatTarget,
  isPipelineEditorTurnTarget,
} from '@canopy/desktop-shared/types';
import {
  getAllActiveSessionInfos,
  getSessionAiCreditsRoutedState,
  isSessionAiCreditsRouted,
} from '@canopy/core-runtime/node/agent/session';
import { getEffectiveClaudeChatInterfaceMode } from './claude-tui-chats';
import {
  getChatTurnAuditStatus,
  isRecord,
  isTerminalChatEventData,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { readChatTabsFile } from './chat-tabs-reader';
import { isTransientRetryEligibleTarget } from '@canopy/desktop-shared/node/lib/chat-targets';
import { logMainProcessWarn } from './main-process-logging';
import { readPreferencesFile } from './preferences-store';
import { sendToWindow } from './window-send';
import { isWorkflowChatScope } from '../pipeline-editor/workflow-scope-access';
import {
  electronChatRetryHostFacts,
  isChatRetryBusy,
} from './chat-retry-host-facts';
import {
  ChatRetryHeldError,
  createChatTransientRetryScheduler,
} from '@canopy/core-runtime/node/chat/transient-retry/scheduler';
import type {
  ChatRetryState,
  ChatTransientRetryScheduler,
} from '@canopy/core-runtime/node/chat/transient-retry/ports';
import { MAIN_MAY_HOST_CHATS } from '@canopy/desktop-shared/node/agent-host-route/main-chat-hosting';
import type { ChatStateService } from '../services/chat-state-service';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import type { RetryAccount } from '../services/main-hosted-retry-account';
import {
  bindMainHostedRetries,
  heldTurn,
  RetryNotRunError,
  type HeldTurn,
  type TurnAccounts,
} from '../canopy-runtime/main-hosted-retries';

export interface NonRetryableChatFailure {
  kind: 'non_retryable_failure';
  detail?: string;
}

interface TransientErrorRetryPreferences {
  autoRetryTransientErrorsChats: boolean;
}

export interface TransientErrorRetryServiceDependencies {
  readPreferences: () => Promise<TransientErrorRetryPreferences>;
  readChatTab: (
    target: UsageLimitedChatTarget,
  ) => Promise<PersistedChatTab | undefined>;
  getActiveSessions: () => readonly ChatActiveSessionInfo[];
  dispatchRetry: (
    target: UsageLimitedChatTarget,
    prompt: UsageLimitResumePrompt,
    userMessageId: string,
    getWindow: () => BrowserWindow | null,
    shouldContinue: () => boolean,
  ) => Promise<void>;
  emitState: (
    target: UsageLimitedChatTarget,
    data: TransientRetryStateEventData,
  ) => void;
}

interface InitializedRetryService {
  getWindow: () => BrowserWindow | null;
  dependencies: TransientErrorRetryServiceDependencies;
}

let initializedService: InitializedRetryService | null = null;
let scheduler: ChatTransientRetryScheduler | null = null;

type RetryActivityListener = (
  target: UsageLimitedChatTarget,
  active: boolean,
  retryUserMessageId?: string,
) => void;
const retryActivityListeners = new Set<RetryActivityListener>();

export function subscribeTransientRetryActivity(
  listener: RetryActivityListener,
): () => void {
  retryActivityListeners.add(listener);
  if (scheduler) scheduler.subscribeActivity(listener)();
  return (): void => {
    retryActivityListeners.delete(listener);
  };
}

function notifyRetryActivity(
  target: UsageLimitedChatTarget,
  active: boolean,
  retryUserMessageId?: string,
): void {
  for (const listener of Array.from(retryActivityListeners))
    listener(target, active, retryUserMessageId);
}

function retryAuditStatus(
  eventData: Record<string, unknown>,
): 'success' | 'failure' | 'cancelled' | 'interrupted' {
  if (eventData.type === 'codex' && isRecord(eventData.event)) {
    if (eventData.event.type === 'turn.failed') return 'failure';
    if (eventData.event.type === 'turn.completed') return 'success';
  }
  return getChatTurnAuditStatus(eventData);
}

function isRetryAgentActivityEvent(eventData: unknown): boolean {
  if (!isRecord(eventData)) return false;
  if (eventData.type === 'assistant') {
    if (typeof eventData.message === 'string') {
      return eventData.message.trim().length > 0;
    }
    if (!isRecord(eventData.message)) return false;
    if (typeof eventData.message.content === 'string') {
      return eventData.message.content.trim().length > 0;
    }
    if (!Array.isArray(eventData.message.content)) return false;
    return eventData.message.content.some((block) => {
      if (!isRecord(block)) return false;
      if (block.type === 'tool_use') return true;
      return typeof block.text === 'string' && block.text.trim().length > 0;
    });
  }
  if (eventData.type !== 'codex' || !isRecord(eventData.event)) {
    return false;
  }
  if (
    eventData.event.type !== 'item.started' &&
    eventData.event.type !== 'item.updated' &&
    eventData.event.type !== 'item.completed'
  ) {
    return false;
  }
  if (!isRecord(eventData.event.item)) return false;
  return [
    'agent_message',
    'command_execution',
    'file_change',
    'mcp_tool_call',
    'dynamic_tool_call',
    'collab_agent_tool_call',
    'web_search',
    'image_view',
  ].includes(String(eventData.event.item.type));
}

function isCodexCyberAccessProgramFailure(eventData: unknown): boolean {
  if (
    !isRecord(eventData) ||
    eventData.type !== 'codex' ||
    !isRecord(eventData.event) ||
    eventData.event.type !== 'turn.failed'
  ) {
    return false;
  }
  const error = eventData.event.error;
  if (
    !isRecord(error) ||
    typeof error.message !== 'string' ||
    error.message.length > 4_096 ||
    (error.codexErrorInfo !== undefined && error.codexErrorInfo !== 'other')
  ) {
    return false;
  }
  try {
    const body: unknown = JSON.parse(error.message);
    return (
      isRecord(body) &&
      body.type === 'error' &&
      body.status === 400 &&
      isRecord(body.error) &&
      body.error.type === 'invalid_request_error' &&
      body.error.code === 'unsupported_parameter' &&
      body.error.param === 'access_programs.cyber' &&
      body.error.message ===
        'The access_programs parameter is not enabled for this organization.'
    );
  } catch {
    return false;
  }
}

function isCodexTransportFailure(
  provider: AgentProviderType,
  events: readonly unknown[],
): boolean {
  return (
    provider === 'codex' &&
    isRetryableCodexTransportFailureEvent(events[events.length - 1])
  );
}

function isTransientFailure(
  target: UsageLimitedChatTarget,
  provider: AgentProviderType,
  events: readonly unknown[],
): boolean {
  const classification = classifyAgentFailure({
    provider,
    accountScope: isSessionAiCreditsRouted(
      target.projectId,
      target.worktreeId,
      target.chatId,
    )
      ? 'ai_credits'
      : 'native',
    events,
    error: events[events.length - 1],
  });
  if (classification) {
    return classification.kind === 'provider_temporarily_unavailable';
  }
  if (isCodexTransportFailure(provider, events)) return true;
  return (
    provider === 'codex' &&
    isCodexCyberAccessProgramFailure(events[events.length - 1]) &&
    getSessionAiCreditsRoutedState(
      target.projectId,
      target.worktreeId,
      target.chatId,
    ) === false
  );
}

function terminalFailureDetail(events: readonly unknown[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isRecord(event)) continue;
    if (typeof event.error === 'string' && event.error.trim().length > 0) {
      return event.error;
    }
    if (
      event.type === 'result' &&
      event.is_error === true &&
      typeof event.result === 'string' &&
      event.result.trim().length > 0
    ) {
      return event.result;
    }
    if (Array.isArray(event.errors)) {
      const message = event.errors.find(
        (candidate): candidate is string =>
          typeof candidate === 'string' && candidate.trim().length > 0,
      );
      if (message) return message;
    }
    if (event.type === 'codex' && isRecord(event.event)) {
      if (
        typeof event.event.message === 'string' &&
        event.event.message.trim().length > 0
      ) {
        return event.event.message;
      }
      if (
        typeof event.event.error === 'string' &&
        event.event.error.trim().length > 0
      ) {
        return event.event.error;
      }
    }
  }
  return undefined;
}

function nonRetryableFailureAttention(
  target: UsageLimitedChatTarget,
  provider: AgentProviderType,
  events: readonly unknown[],
): NonRetryableChatFailure | null {
  const classification = classifyAgentFailure({
    provider,
    accountScope: isSessionAiCreditsRouted(
      target.projectId,
      target.worktreeId,
      target.chatId,
    )
      ? 'ai_credits'
      : 'native',
    events,
    error: events[events.length - 1],
  });
  if (classification !== null) return null;
  if (isCodexTransportFailure(provider, events)) return null;
  const detail = terminalFailureDetail(events);
  return {
    kind: 'non_retryable_failure',
    ...(detail ? { detail } : {}),
  };
}

async function readPersistedChatTab(
  target: UsageLimitedChatTarget,
): Promise<PersistedChatTab | undefined> {
  const failed = hostedRetries.get(retryKey(target));
  if (failed) {
    const { readMainHostedRetryTab } =
      await import('../services/main-hosted-retry');
    return readMainHostedRetryTab(target, failed);
  }
  const tabsFile = await readChatTabsFile(target.projectId, target.worktreeId, {
    chatIds: [target.chatId],
  });
  return tabsFile.tabs.find((tab) => tab.id === target.chatId);
}

const TRANSIENT_RETRY_SOURCE_ID = 'chat-transient-retry';

export function transientRetryCommandId(userMessageId: string): string {
  return `transient-retry-${userMessageId}`;
}

type RetryCommandPort = Pick<ChatStateService, 'command' | 'getCommandReceipt'>;

function unknownRetryOutcome(): Error {
  return new Error(
    'The automatic retry’s outcome is unknown, so it is not sent again.',
  );
}

function isAppliedOutcome(outcome: ChatCommandOutcome): boolean {
  return outcome === 'applied' || outcome === 'already_applied';
}

export async function sendRetryThroughCommandPort(
  port: RetryCommandPort,
  target: UsageLimitedChatTarget,
  prompt: UsageLimitResumePrompt,
  userMessageId: string,
): Promise<void> {
  if (isWorkflowChatScope(target.projectId, target.worktreeId)) {
    throw new Error('An automatic retry is never sent to a workflow chat');
  }
  const commandId = transientRetryCommandId(userMessageId);
  const envelope: ChatCommandEnvelope<ChatSendMessageCommand> = {
    schemaVersion: 1,
    commandId,
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    command: {
      type: 'chat.send_message',
      chatId: target.chatId,
      userMessageId,
      text: prompt.text,
      ...(prompt.fileReferences?.length
        ? { fileReferences: prompt.fileReferences }
        : {}),
      ...(prompt.attachmentPaths?.length
        ? { attachmentPaths: prompt.attachmentPaths }
        : {}),
      ...(prompt.attachmentPromptContexts?.length
        ? { attachmentPromptContexts: prompt.attachmentPromptContexts }
        : {}),
      inputMode: prompt.inputMode ?? 'typed',
      systemInitiation: {
        origin: {
          kind: 'system',
          sourceId: TRANSIENT_RETRY_SOURCE_ID,
          occurrenceKey: userMessageId,
        },
        initiationSource: 'automation',
      },
    },
  };
  let result: ChatCommandResult;
  try {
    result = await port.command(envelope);
  } catch (error) {
    let receipt: PersistedCommandReceipt | null;
    try {
      receipt = await port.getCommandReceipt({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        commandId,
      });
    } catch {
      throw unknownRetryOutcome();
    }
    if (receipt && isAppliedOutcome(receipt.outcome))
      throw unknownRetryOutcome();
    throw error;
  }
  if (!isAppliedOutcome(result.outcome)) {
    throw new Error(
      `The automatic retry was not accepted: ${result.reason ?? result.outcome}`,
    );
  }
  if (result.turnDispatch === 'failed') {
    throw new Error(
      `The automatic retry was not dispatched: ${result.reason ?? 'unknown'}`,
    );
  }
}

function retryKey(target: UsageLimitedChatTarget): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

export interface FailedHostedTurn {
  readonly userMessageId: string;
  readonly inputs: readonly ChatSendMessageRequest[];
  readonly provider: AgentProviderType;
  readonly account: Promise<RetryAccount> | undefined;
  readonly usedOwnLogin: boolean;
}

const hostedRetries = new Map<string, FailedHostedTurn>();

const pairedAdmissions = new Map<string, Set<Promise<void>>>();

export function holdTransientRetryForPairedSend(
  target: UsageLimitedChatTarget,
): () => void {
  const key = retryKey(target);
  const holds = pairedAdmissions.get(key) ?? new Set<Promise<void>>();
  let release: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  holds.add(hold);
  pairedAdmissions.set(key, holds);
  return (): void => {
    if (!holds.delete(hold)) return;
    if (holds.size === 0) pairedAdmissions.delete(key);
    release();
  };
}

async function pairedAdmissionsEnd(
  target: UsageLimitedChatTarget,
): Promise<void> {
  const key = retryKey(target);
  for (
    let holds = pairedAdmissions.get(key);
    holds;
    holds = pairedAdmissions.get(key)
  )
    await Promise.all(holds);
}

async function dispatchPersistedRetry(
  target: UsageLimitedChatTarget,
  prompt: UsageLimitResumePrompt,
  userMessageId: string,
  shouldContinue: () => boolean,
  readChatTab: TransientErrorRetryServiceDependencies['readChatTab'],
): Promise<void> {
  const failed = hostedRetries.get(retryKey(target));
  if (failed) {
    const { dispatchMainHostedRetry } =
      await import('../services/main-hosted-retry');
    await pairedAdmissionsEnd(target);
    if (!shouldContinue()) return;
    await dispatchMainHostedRetry(
      target,
      prompt,
      userMessageId,
      failed,
      shouldContinue,
    );
    return;
  }
  if (isPipelineEditorTurnTarget(target.projectId, target.worktreeId))
    throw new Error('core-daemon tries the turns of workflow chats again.');
  if (!shouldContinue()) return;
  const currentTab = await readChatTab(target);
  if (!shouldContinue()) return;
  if (!currentTab || isLatestUserMessageHidden(currentTab.messages))
    throw new Error('Automatic retry requires a visible canonical input');
  const { getChatStateService } =
    await import('../services/chat-state-service');
  await pairedAdmissionsEnd(target);
  if (!shouldContinue()) return;
  await sendRetryThroughCommandPort(
    getChatStateService(),
    target,
    prompt,
    userMessageId,
  );
}

function emitRetryState(
  getWindow: () => BrowserWindow | null,
  target: UsageLimitedChatTarget,
  data: TransientRetryStateEventData,
): void {
  sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, {
    ...target,
    data,
  });
}

const retryRuntimeCommits = new Map<string, Promise<void>>();

export function commitRetryRuntimeState(
  target: UsageLimitedChatTarget,
  data: TransientRetryStateEventData,
): Promise<void> {
  if (!isChatStateConstructionAdmitted()) return Promise.resolve();
  const { type: _type, ...state } = data;
  void _type;
  const key = retryKey(target);
  const commit = (retryRuntimeCommits.get(key) ?? Promise.resolve())
    .then(async () => {
      const { getChatStateService } =
        await import('../services/chat-state-service');
      await getChatStateService().commitTransientRetryState(
        target,
        state.active ? state : null,
      );
    })
    .catch((error: unknown) => {
      logMainProcessWarn('Could not record the chat retry state', error);
    });
  retryRuntimeCommits.set(key, commit);
  void commit.then(() => {
    if (retryRuntimeCommits.get(key) === commit)
      retryRuntimeCommits.delete(key);
  });
  return commit;
}

async function tellingWhyRetryEnds<T>(
  target: UsageLimitedChatTarget,
  isCurrent: () => boolean,
  step: () => Promise<T>,
): Promise<T> {
  if (!hostedRetries.has(retryKey(target))) return step();
  try {
    return await step();
  } catch (error) {
    if (error instanceof ChatRetryHeldError) throw error;
    logMainProcessWarn('[chat-retry] A turn main ran was not retried', error);
    const reason = await import('../services/main-hosted-retry').then(
      ({ mainHostedRetryEndReason }) => mainHostedRetryEndReason(error),
      () => 'The automatic retry did not run. Send the message again.',
    );
    if (reason !== undefined && isCurrent()) {
      const { projectId, worktreeId, chatId } = target;
      sendToWindow(
        initializedService?.getWindow() ?? null,
        IPC_CHANNELS.chatEvent,
        {
          projectId,
          worktreeId,
          chatId,
          data: { type: 'error', error: reason },
        },
      );
    }
    throw error;
  }
}

function retryStateData(state: ChatRetryState): TransientRetryStateEventData {
  return { type: TRANSIENT_RETRY_STATE_EVENT_TYPE, ...state };
}

function persistedTabProvider(
  tab: PersistedChatTab,
  fallback: AgentProviderType,
): AgentProviderType {
  return (
    tab.providerType ??
    (tab.model ? (getProviderForModel(tab.model) ?? fallback) : fallback)
  );
}

function createElectronRetryScheduler(): ChatTransientRetryScheduler {
  const created = createChatTransientRetryScheduler<UsageLimitResumePrompt>(
    {
      preferences: {
        autoRetryTransientErrors: async () => {
          const service = initializedService;
          if (!service) return false;
          const preferences = await service.dependencies.readPreferences();
          return preferences.autoRetryTransientErrorsChats;
        },
      },
      hostFacts: {
        ...electronChatRetryHostFacts,
        isBusy: (target) =>
          !hostedRetries.has(retryKey(target)) &&
          isChatRetryBusy(
            initializedService?.dependencies.getActiveSessions() ?? [],
            target,
          ),
      },
      chatReads: {
        latestInput: async (target) => {
          const service = initializedService;
          if (!service) return null;
          const tab = await tellingWhyRetryEnds(
            target,
            () => hasActiveTransientRetryForChat(target),
            async () => {
              const read = await service.dependencies.readChatTab(target);
              if (
                read &&
                hostedRetries.has(retryKey(target)) &&
                isChatRetryBusy(
                  service.dependencies.getActiveSessions(),
                  target,
                )
              )
                throw new RetryNotRunError(
                  'The chat is already running a turn.',
                );
              return read;
            },
          );
          if (!tab) return null;
          return {
            visible:
              !isLatestUserMessageHidden(tab.messages) &&
              !isLatestUserMessageAmbient(tab.messages),
            provider: (fallback): AgentProviderType =>
              persistedTabProvider(tab, fallback),
            terminalBacked: isTerminalBackedInterfaceMode(
              getEffectiveClaudeChatInterfaceMode(tab.interfaceMode),
            ),
            resumePrompt: (): UsageLimitResumePrompt =>
              computeUsageLimitResumePrompt(tab.messages),
          };
        },
      },
      send: {
        send: async (target, prompt, userMessageId, shouldContinue) => {
          const service = initializedService;
          if (!service) return;
          await tellingWhyRetryEnds(target, shouldContinue, () =>
            service.dependencies.dispatchRetry(
              target,
              prompt,
              userMessageId,
              service.getWindow,
              shouldContinue,
            ),
          );
        },
      },
      state: {
        emit: (target, state) => {
          const held = hostedRetries.has(retryKey(target))
            ? heldTurn(target)
            : undefined;
          if (state.active && held?.userMessageId && !held.inputs) return;
          initializedService?.dependencies.emitState(
            target,
            retryStateData(state),
          );
        },
      },
      failurePolicy: {
        outcome: (eventData) =>
          isRecord(eventData) && isTerminalChatEventData(eventData)
            ? retryAuditStatus(eventData)
            : null,
        turnUserMessageId: (eventData) =>
          isRecord(eventData) &&
          typeof eventData.canopy_turn_user_message_id === 'string'
            ? eventData.canopy_turn_user_message_id
            : null,
        isAgentActivity: isRetryAgentActivityEvent,
        isTransient: isTransientFailure,
        attention: nonRetryableFailureAttention,
      },
      clock: {
        now: () => Date.now(),
        setTimer: (run, delayMs) => {
          const timer = setTimeout(run, delayMs);
          return (): void => clearTimeout(timer);
        },
      },
      newUserMessageId: () => randomUUID(),
    },
    {
      delaysMs: CHAT_TRANSIENT_RETRY_DELAYS_MS,
      maxAttempts: CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS,
      continuePrompt: {
        text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
        resendsUserMessage: false,
      },
    },
  );
  created.subscribeActivity((target, active, retryUserMessageId) => {
    if (!active) hostedRetries.delete(retryKey(target));
    notifyRetryActivity(target, active, retryUserMessageId);
  });
  return created;
}

export function initTransientErrorRetryService(
  getWindow: () => BrowserWindow | null,
  overrides: Partial<TransientErrorRetryServiceDependencies> = {},
): void {
  const readChatTab = overrides.readChatTab ?? readPersistedChatTab;
  initializedService = {
    getWindow,
    dependencies: {
      readPreferences: overrides.readPreferences ?? readPreferencesFile,
      readChatTab,
      getActiveSessions:
        overrides.getActiveSessions ?? getAllActiveSessionInfos,
      dispatchRetry:
        overrides.dispatchRetry ??
        ((
          target,
          prompt,
          userMessageId,
          _getWindow,
          shouldContinue,
        ): Promise<void> =>
          dispatchPersistedRetry(
            target,
            prompt,
            userMessageId,
            shouldContinue,
            readChatTab,
          )),
      emitState:
        overrides.emitState ??
        ((target, data): void => {
          emitRetryState(getWindow, target, data);
          void commitRetryRuntimeState(target, data);
        }),
    },
  };
  scheduler ??= createElectronRetryScheduler();
  bindMainHostedRetries({
    snapshot: getTransientRetryStateSnapshot,
    end: endRetryOf,
    readAccounts: readTurnAccounts,
    turnOpened: ({ userMessageId, ...chat }) => {
      if (!scheduler?.awaitsOutcomeOf(chat, userMessageId))
        endRetryOf(chat, 'new-turn');
    },
    turnEnded: ({ userMessageId, ...chat }, outcome) => {
      const failed = hostedRetries.get(retryKey(chat));
      if (!failed || outcome === 'abandoned' || outcome === 'withdrawn') return;
      if (
        scheduler?.awaitsOutcomeOf(chat, userMessageId) ||
        (failed.userMessageId === userMessageId && outcome !== 'failed')
      )
        endRetryOf(chat, 'turn-ended');
    },
  });
  void registerTransientRetryLiveness();
}

function readTurnAccounts(): Promise<TurnAccounts> {
  const accounts = import('../services/main-hosted-retry-account').then(
    ({ readRetryAccount }): TurnAccounts => {
      const claude = readRetryAccount('claude');
      const codex = readRetryAccount('codex');
      return (provider) =>
        provider === 'codex'
          ? codex
          : provider === 'claude'
            ? claude
            : { ...claude, provider: undefined };
    },
  );
  accounts.catch(() => undefined);
  return accounts;
}

function endRetryOf(
  { projectId, worktreeId, chatId }: UsageLimitedChatTarget,
  reason: string,
  userMessageId?: string,
): boolean {
  const chat = { projectId, worktreeId, chatId };
  if (
    userMessageId !== undefined &&
    !scheduler?.awaitsOutcomeOf(chat, userMessageId)
  ) {
    const failed = hostedRetries.get(retryKey(chat));
    if (!failed) return scheduler?.cancelForTurn(chat, userMessageId) ?? false;
    if (failed.userMessageId !== userMessageId) return false;
  }
  const underWay =
    hasLiveTransientRetryState(chat) || hasActiveTransientRetryForChat(chat);
  scheduler?.cancel(chat, reason);
  return underWay;
}

export async function registerTransientRetryLiveness(): Promise<void> {
  const { setTransientRetryLiveness } =
    await import('../services/chat-state-service');
  setTransientRetryLiveness(hasLiveTransientRetryState);
}

function noteHostedTurnEvent(
  target: UsageLimitedChatTarget,
  provider: AgentProviderType,
  eventData: unknown,
  { userMessageId, inputs, ranOnOwnLogin, accounts }: HeldTurn,
): NonRetryableChatFailure | null {
  const waitsForAnother = (): boolean =>
    hasActiveTransientRetryForChat(target) &&
    (userMessageId === undefined ||
      !scheduler?.awaitsOutcomeOf(target, userMessageId));
  if (!scheduler || waitsForAnother()) return null;
  const attention = scheduler.noteTurnEvent(target, provider, eventData);
  if (!waitsForAnother()) return attention;
  if (userMessageId === undefined || !inputs) {
    scheduler.cancel(target, 'not-repeatable');
    return attention;
  }
  const account = accounts?.then((of) => of(provider));
  account?.catch(() => undefined);
  hostedRetries.set(retryKey(target), {
    userMessageId,
    inputs,
    provider,
    account,
    usedOwnLogin: ranOnOwnLogin === provider,
  });
  return attention;
}

export function noteChatSessionEvent(
  target: UsageLimitedChatTarget,
  provider: AgentProviderType,
  eventData: unknown,
): NonRetryableChatFailure | null {
  if (!initializedService || !isTransientRetryEligibleTarget(target)) {
    return null;
  }
  if (isPipelineEditorTurnTarget(target.projectId, target.worktreeId))
    return null;
  const held = heldTurn(target);
  if (held || !MAIN_MAY_HOST_CHATS || hostedRetries.has(retryKey(target)))
    return noteHostedTurnEvent(target, provider, eventData, held ?? {});
  return scheduler?.noteTurnEvent(target, provider, eventData) ?? null;
}

export function hasLiveTransientRetryState(
  target: UsageLimitedChatTarget,
): boolean {
  return (scheduler?.snapshot() ?? []).some(
    (entry) =>
      entry.projectId === target.projectId &&
      entry.worktreeId === target.worktreeId &&
      entry.chatId === target.chatId,
  );
}

export function hasWaitingTransientRetry(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    scheduler?.hasWaiting(
      (target) =>
        target.projectId === projectId && target.worktreeId === worktreeId,
    ) ?? false
  );
}

export function getTransientRetryStateSnapshot(): TransientRetryStateSnapshotEntry[] {
  return (scheduler?.snapshot() ?? []).map(({ state, ...target }) => ({
    ...target,
    data: retryStateData(state),
  }));
}

export function hasActiveTransientRetryForChat(
  target: UsageLimitedChatTarget,
): boolean {
  return scheduler?.hasActive(target) ?? false;
}

export function cancelTransientRetryForChat(
  target: UsageLimitedChatTarget & { userMessageId?: string },
  reason: string,
): boolean {
  if (
    reason === 'queued-manual-send' &&
    target.userMessageId !== undefined &&
    scheduler?.awaitsOutcomeOf(target, target.userMessageId)
  ) {
    return false;
  }
  return scheduler?.cancel(target, reason) ?? false;
}

function cancelTransientRetriesMatching(
  matches: (target: UsageLimitedChatTarget) => boolean,
  reason: string,
): void {
  scheduler?.cancelMatching(matches, reason);
}

export function cancelTransientRetriesForWorkspaceChat(
  workspaceId: string,
  chatId: string,
  reason: string,
): void {
  cancelTransientRetriesMatching(
    (target): boolean =>
      target.projectId === workspaceId && target.chatId === chatId,
    reason,
  );
}

export function cancelTransientRetriesForChatId(
  chatId: string,
  reason: string,
): void {
  cancelTransientRetriesMatching(
    (target): boolean => target.chatId === chatId,
    reason,
  );
}

export function resetTransientRetryServiceForTests(): void {
  scheduler?.dispose();
  scheduler = null;
  initializedService = null;
  retryRuntimeCommits.clear();
  hostedRetries.clear();
  bindMainHostedRetries(undefined);
}
