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
import { createChatTransientRetryScheduler } from '@canopy/core-runtime/node/chat/transient-retry/scheduler';
import type {
  ChatRetryState,
  ChatTransientRetryScheduler,
} from '@canopy/core-runtime/node/chat/transient-retry/ports';
import type { ChatStateService } from '../services/chat-state-service';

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

/** Observe main-owned retry work independently of renderer-only banner events. */
export function subscribeTransientRetryActivity(
  listener: RetryActivityListener,
): () => void {
  retryActivityListeners.add(listener);
  // The scheduler replays its live and pending retries to a new subscriber.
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

/**
 * Codex can intermittently reject its automatic cyber access-program selection
 * during ordinary work. A same-thread continuation has recovered this exact
 * failure. Keep the exception local to bounded chat recovery: classifying it
 * globally would also retry pipeline steps and background helper operations.
 */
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
  // Parse the provider's complete JSON error, not a substring in tool output,
  // diagnostic prose, or an earlier nonterminal event.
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

/**
 * The Codex app-server transport failed this chat before or around its turn:
 * an unanswered thread start or resume, a resume refused while the thread was
 * still closing, or a shared restart on behalf of another chat. The session
 * marks these on the terminal event. Like the cyber exception above, this is
 * chat-only policy: pipelines and background helpers resume differently.
 */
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
    // Unknown routing is not evidence of a native session.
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
  // Authentication and usage limits have their own richer attention sources;
  // retryable provider outages remain automation concerns. Only an otherwise
  // unclassified terminal failure asks the human to inspect the run.
  if (classification !== null) return null;
  // A Codex transport failure is retried like a provider outage.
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
  const tabsFile = await readChatTabsFile(target.projectId, target.worktreeId, {
    chatIds: [target.chatId],
  });
  return tabsFile.tabs.find((tab) => tab.id === target.chatId);
}

/** The fixed source of every retry's system initiation (CAN-7735). */
const TRANSIENT_RETRY_SOURCE_ID = 'chat-transient-retry';

/** One attempt's command id; its receipt is read back under the same key. */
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

/**
 * Sends one attempt through the chat state command port. A reply lost after
 * the command left is settled by one receipt read. A receipt that says the
 * command applied still leaves the outcome unknown, because only the lost
 * reply says whether its turn was dispatched, so the attempt is never sent
 * again (W3). A failed read is unknown too.
 */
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
  // Admitted, but no provider turn runs, so no outcome event will settle it.
  if (result.turnDispatch === 'failed') {
    throw new Error(
      `The automatic retry was not dispatched: ${result.reason ?? 'unknown'}`,
    );
  }
}

function retryKey(target: UsageLimitedChatTarget): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

const pairedAdmissions = new Map<string, Set<Promise<void>>>();

/** Hold the last step before retry submission. The scheduler still owns cancellation. */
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

async function dispatchPersistedRetry(
  target: UsageLimitedChatTarget,
  prompt: UsageLimitResumePrompt,
  userMessageId: string,
  getWindow: () => BrowserWindow | null,
  shouldContinue: () => boolean,
  readChatTab: TransientErrorRetryServiceDependencies['readChatTab'],
): Promise<void> {
  if (!isPipelineEditorTurnTarget(target.projectId, target.worktreeId)) {
    if (!shouldContinue()) return;
    const currentTab = await readChatTab(target);
    if (!shouldContinue()) return;
    if (!currentTab || isLatestUserMessageHidden(currentTab.messages)) {
      throw new Error('Automatic retry requires a visible canonical input');
    }
    // Lazy loading keeps the chat state service out of this module's eager
    // import graph, as the session imports the retry service.
    const { getChatStateService } =
      await import('../services/chat-state-service');
    // A paired send can arrive during the tab read or lazy import. Recheck
    // overlapping admissions and Stop immediately before command submission.
    const key = retryKey(target);
    for (
      let holds = pairedAdmissions.get(key);
      holds;
      holds = pairedAdmissions.get(key)
    ) {
      await Promise.all(holds);
    }
    if (!shouldContinue()) return;
    await sendRetryThroughCommandPort(
      getChatStateService(),
      target,
      prompt,
      userMessageId,
    );
    return;
  }
  // Named debt (CAN-7735): a Pipeline Assistant retry keeps its own dispatch
  // until the daemon serves core.chat.message.send in full, because the
  // canonical send does not start that scope's runtime.
  // Lazy loading breaks the retry-service -> chat-service -> session ->
  // retry-service import cycle while preserving the canonical chat dispatch.
  const { buildExistingTabDispatchOptions } =
    await import('../services/chat-service');
  if (!shouldContinue()) return;
  const tabOptions = await buildExistingTabDispatchOptions(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  if (!shouldContinue()) return;
  const currentTab = await readChatTab(target);
  if (!shouldContinue()) return;
  if (!currentTab || isLatestUserMessageHidden(currentTab.messages)) {
    throw new Error('Automatic retry requires a visible canonical input');
  }
  const request: ChatSendMessageRequest = {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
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
    userMessageId,
    initiationSource: 'automation',
    inputMode: prompt.inputMode ?? 'typed',
    ...tabOptions,
  };
  // Keep the specialized runtime out of the retry service's eager import
  // graph while routing Pipeline Assistant retries through its canonical
  // system prompt, tools, model selection, and working directory.
  const { dispatchPipelineEditorChatMessage } =
    await import('../pipeline-editor/chat-service');
  if (!shouldContinue()) return;
  await dispatchPipelineEditorChatMessage(request, {
    getMainWindow: getWindow,
    toolSurfaces: { getMainWindow: getWindow },
    retryOfFailedTurn: true,
  });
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

/**
 * Records the retry state in the chat's runtime, so `core.chat.events` and
 * `core.chat.snapshot.get` carry it (CAN-7735). Commits for one chat run in
 * order; a failed commit is logged and never holds up or fails the retry.
 */
export function commitRetryRuntimeState(
  target: UsageLimitedChatTarget,
  data: TransientRetryStateEventData,
): Promise<void> {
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

/**
 * Electron main's ports for the core chat retry scheduler (CAN-7735). Each
 * reads the dependencies current at call time, so a later init replaces them
 * without dropping the retries in flight.
 */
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
          isChatRetryBusy(
            initializedService?.dependencies.getActiveSessions() ?? [],
            target,
          ),
      },
      chatReads: {
        latestInput: async (target) => {
          const service = initializedService;
          if (!service) return null;
          const tab = await service.dependencies.readChatTab(target);
          if (!tab) return null;
          return {
            // An ambient Slack message (CAN-9801) is never replayed: a retry
            // would run someone else's text as an unrestricted turn.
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
          await service.dependencies.dispatchRetry(
            target,
            prompt,
            userMessageId,
            service.getWindow,
            shouldContinue,
          );
        },
      },
      state: {
        emit: (target, state) =>
          initializedService?.dependencies.emitState(
            target,
            retryStateData(state),
          ),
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
  created.subscribeActivity(notifyRetryActivity);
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
          getRetryWindow,
          shouldContinue,
        ): Promise<void> =>
          dispatchPersistedRetry(
            target,
            prompt,
            userMessageId,
            getRetryWindow,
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
  void registerTransientRetryLiveness();
}

/**
 * Tells the chat state service which chats a live retry backs, so runtime
 * recovery keeps their stored state and clears the rest (CAN-7735).
 */
export async function registerTransientRetryLiveness(): Promise<void> {
  const { setTransientRetryLiveness } =
    await import('../services/chat-state-service');
  setTransientRetryLiveness(hasLiveTransientRetryState);
}

export function noteChatSessionEvent(
  target: UsageLimitedChatTarget,
  provider: AgentProviderType,
  eventData: unknown,
): NonRetryableChatFailure | null {
  if (!initializedService || !isTransientRetryEligibleTarget(target)) {
    return null;
  }
  return scheduler?.noteTurnEvent(target, provider, eventData) ?? null;
}

/** Return the live retry state needed to hydrate a newly loaded renderer. */
/** Whether a live retry entry backs this chat's stored retry state (CAN-7735). */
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

export function getTransientRetryStateSnapshot(): TransientRetryStateSnapshotEntry[] {
  return (scheduler?.snapshot() ?? []).map(({ state, ...target }) => ({
    ...target,
    data: retryStateData(state),
  }));
}

/** Includes a retry whose async admission has begun but has no entry yet. */
export function hasActiveTransientRetryForChat(
  target: UsageLimitedChatTarget,
): boolean {
  return scheduler?.hasActive(target) ?? false;
}

export function cancelTransientRetryForChat(
  target: UsageLimitedChatTarget & { userMessageId?: string },
  reason: string,
): boolean {
  // The retry's own send can wait in the chat queue behind a hold. Draining
  // that row is the retry's dispatch, so it keeps the retry; a stop naming
  // the same input still ends it.
  if (
    reason === 'queued-manual-send' &&
    target.userMessageId !== undefined &&
    scheduler?.awaitsOutcomeOf(target, target.userMessageId)
  ) {
    return false;
  }
  return scheduler?.cancel(target, reason) ?? false;
}

/** Collect matching live and pending entries before cancellation mutates maps. */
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

/**
 * Unscoped standalone commands resolve their workspace asynchronously. Stop
 * every same-ID candidate before that scan so none can dispatch while target
 * resolution is pending.
 */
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
}
