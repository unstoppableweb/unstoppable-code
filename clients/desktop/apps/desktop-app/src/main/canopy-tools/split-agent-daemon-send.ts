import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import {
  hasAnySelections,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatSendMessageRequest,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  chatTurnBillingChoice,
  CORE_CHAT_MAX_INSTRUCTION_BYTES,
  sameChatTurnBillingChoice,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { findWorkerRoot } from '../agent-runs/turn-runs';
import {
  chatTurnApprovalRevision,
  chatTurnPolicyTierRevision,
} from '../agent-runs/turn-approval-revision';
import { carriesOnlyWireFields } from '../canopy-runtime/chat-send-wire-fields';
import { readHostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { isMainHostedForwardRoute } from '../canopy-runtime/daemon-chat-provider-event-route';
import {
  refusedClaimRan,
  replayNotSentKind,
  routeChatSendToDaemon,
} from '../canopy-runtime/daemon-chat-send-launch';
import { assertDaemonAppliesSessionRules } from '../canopy-runtime/daemon-chat-session-rule-route';
import { readSplitChatOnDaemon } from '../canopy-runtime/daemon-split-chat-read';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  readRepeatingWhileBusy,
  whileSendIsWanted,
} from '../canopy-runtime/service-overload-repeat';
import { chatUnreadWhileBusy } from '../lib/chat-send-refusals';
import { resolveCommittedChatApprovalMode } from '../lib/chat-turn-approval-authority';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isOutcomeUnknown } from '../lib/rebase-resolution-launch-error';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import { storedRouteFacts } from '../lib/stored-send-settings';
import { waitForWorktreeGitSetup } from '../lib/worktree-git-setup';
import type { ExistingTabDispatchOptions } from '../services/chat-service';
import { assertNotSplitLocked } from '../services/split-lock-service';

const SPLIT_FEATURE = 'split-agent';
const SEND_TRIES = 5;
export const SPLIT_RETRY_WAIT = { ms: 1_000 };
const BUSY: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const SPLIT_CALLER: Readonly<CanopyCallerDescriptor> = {
  principalId: 'local-desktop-user',
  clientInstanceId: `desktop-main:${SPLIT_FEATURE}`,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
};

interface SplitChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type SplitRoute = 'main' | 'daemon';

export type RunChatCommand = (
  request: ChatCommandRequest,
) => Promise<ChatCommandResult>;

type SplitSend = Omit<ChatSendMessageRequest, 'userMessageId'>;

interface SplitSendOptions {
  readonly signal: AbortSignal | undefined;
  readonly onTurnAccepted: () => void;
}

export class SplitStartUnconfirmedError extends Error {
  constructor(chatId: string) {
    super(
      `The new chat ${chatId} was created, but the app couldn't confirm that its first turn started. Check that chat before you start another one.`,
    );
    this.name = 'SplitStartUnconfirmedError';
  }
}

export class SplitTakenOverError extends Error {
  constructor(chatId: string) {
    super(
      `Someone continued the new chat ${chatId} before its first turn started, so the app didn't send that turn. The chat is still open. Don't start another one for the same task.`,
    );
    this.name = 'SplitTakenOverError';
  }
}

function daemonRequest(
  send: Partial<SplitSend>,
): Partial<ChatSendMessageRequest> {
  const sent: Partial<ChatSendMessageRequest> = { ...send };
  delete sent.turnSource;
  delete sent.sdkSessionId;
  delete sent.globalInstructionsSnapshot;
  delete sent.codexReconstructionSeedId;
  delete sent.claudeForkSession;
  delete sent.claudeForkResumeAt;
  delete sent.claudeForkStartsFresh;
  delete sent.claudeForkToolResults;
  delete sent.aiCreditsRouting;
  delete sent.subscriptionBillingOverride;
  return sent;
}

export async function splitRouteOf(
  source: SplitChat,
  options: ExistingTabDispatchOptions,
  botModeOrigins: ChatSendMessageRequest['botModeOrigins'],
): Promise<SplitRoute> {
  const send = await storedRouteFacts(
    { ...source, deferredToolsAllowed: options.deferredToolsAllowed },
    'split_chat',
    {
      ...source,
      ...options,
      botModeOrigins,
      userMessageId: '',
      text: 'Continue',
      initiationSource: 'automation',
    },
  );
  if (isMainHostedForwardRoute({ send })) return 'main';
  if (options.pluginSelections && hasAnySelections(options.pluginSelections))
    throw canopyCapabilityUnavailableError(
      "This chat has its own plugins, and the background service can't use them in a new chat's first turn yet. Nothing was created.",
    );
  if ('modelSelectionMode' in options && options.modelSelectionMode === 'auto')
    throw canopyCapabilityUnavailableError(
      "This chat picks its model automatically, and the background service can't do that for a new chat yet. Nothing was created.",
    );
  if (!carriesOnlyWireFields({ ...daemonRequest(options), ...source }))
    throw canopyCapabilityUnavailableError(
      "This chat has a setting the background service can't use in a new chat yet. Nothing was created.",
    );
  await assertDaemonAppliesSessionRules({
    ...daemonRequest(options),
    ...source,
    userMessageId: '',
    text: '',
  });
  return 'daemon';
}

export function assertSplitCanBeSaved(
  options: ExistingTabDispatchOptions,
  cloned: PersistedChatTab,
  newWorktree: boolean,
): void {
  if (
    newWorktree &&
    options.sessionApprovalRules?.some(({ behavior }) => behavior !== 'allow')
  )
    throw canopyCapabilityUnavailableError(
      'This chat blocks a tool with its own approval rule, and that rule cannot be copied to a chat in a new worktree yet.',
    );
  const credits = options.aiCreditsRouting;
  if (!newWorktree && credits?.active && credits.scope === 'session')
    throw canopyCapabilityUnavailableError(
      'This chat uses AI Credits for this session only, and that choice cannot be carried to a new chat yet.',
    );
  if (
    cloned.pendingSystemInstructions?.some(
      (instruction) =>
        Buffer.byteLength(JSON.stringify(instruction)) >
        CORE_CHAT_MAX_INSTRUCTION_BYTES,
    )
  )
    throw canopyCapabilityUnavailableError(
      'The follow-up instruction is too long to save with the new chat. Shorten it and try again.',
    );
}

function notSaved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      "The new chat's task couldn't be saved, so its first turn wasn't started.",
    details: { reason: 'split_task_unsaved' },
    retry: { kind: 'never' },
  });
}

async function saveTask(
  chat: SplitChat,
  request: SplitSend,
  command: RunChatCommand,
): Promise<void> {
  const read = await readHostedTurnSettings(chat);
  if (read.status === 'unread' && read.busy) throw chatUnreadWhileBusy();
  if (
    read.status !== 'read' ||
    !read.answered.includes('pendingSystemInstructions') ||
    read.unreadable.includes('pendingSystemInstructions') ||
    read.unreadable.includes('providerSwitchSeedPending') ||
    read.stored.providerSwitchSeedPending === true ||
    read.unreadable.includes('deferredToolsAllowed') ||
    read.stored.deferredToolsAllowed === false
  )
    throw notSaved();
  const task = request.pendingSystemInstructions ?? [];
  const named = new Set(task.map(({ id }) => id));
  const waiting = (read.stored.pendingSystemInstructions ?? []).filter(
    ({ id }) => !named.has(id),
  );
  const forkedCodexThread = request.sdkSessionId;
  const { projectId, worktreeId, chatId } = chat;
  const saved = await command({
    schemaVersion: 1,
    commandId: randomUUID(),
    projectId,
    worktreeId,
    command: {
      type: 'chat.patch_tab_settings',
      tabId: chatId,
      patch: {
        pendingSystemInstructions: [...waiting, ...task],
        ...(forkedCodexThread ? { sdkSessionId: forkedCodexThread } : {}),
      },
    },
  });
  if (saved.outcome === 'applied' || saved.outcome === 'already_applied')
    return;
  logMainProcessWarn("[split-agent] Could not save a new chat's task", {
    outcome: saved.outcome,
    reason: saved.reason,
  });
  throw notSaved();
}

async function gitReady(
  { projectId, worktreeId }: SplitChat,
  signal: AbortSignal | undefined,
): Promise<void> {
  const setup = waitForWorktreeGitSetup(projectId, worktreeId);
  if (!setup) return;
  let stop = (): void => undefined;
  const stopped = new Promise<'cancelled'>((resolve) => {
    stop = (): void => resolve('cancelled');
    signal?.addEventListener('abort', stop, { once: true });
  });
  try {
    if (signal?.aborted) stop();
    const outcome = await Promise.race([setup, stopped]);
    signal?.throwIfAborted();
    if (outcome !== 'ready')
      throw new Error(
        "Couldn't start the new chat because Git setup failed in its worktree.",
      );
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

function claimStateOf(error: unknown): unknown {
  const details: unknown =
    error instanceof CanopyOperationError ? error.payload.details : undefined;
  return typeof details === 'object' && details !== null
    ? Reflect.get(details, 'claimState')
    : undefined;
}

type RefusedStart = 'ran' | 'never_ran' | 'refused' | 'unknown';

function refusedStart(error: unknown): RefusedStart {
  if (
    !(error instanceof CanopyOperationError) ||
    isOutcomeUnknown(error) ||
    error.payload.kind === 'unavailable'
  )
    return 'unknown';
  if (claimStateOf(error) !== undefined)
    try {
      return refusedClaimRan(error) ? 'ran' : 'never_ran';
    } catch {
      return 'unknown';
    }
  const replay = replayNotSentKind(error);
  if (replay !== undefined) return replay;
  return error.payload.retry.kind === 'never' ? 'refused' : 'unknown';
}

type ChatSince = 'cut_off' | 'taken_over' | 'settled';

async function chatSince(
  { projectId, worktreeId, chatId }: SplitChat,
  messageId: string,
  ours: ReadonlySet<string>,
): Promise<ChatSince> {
  const { tabs, runtimeByChatId, messages } = await readRepeatingWhileBusy(() =>
    readSplitChatOnDaemon({ projectId, worktreeId, chatId }),
  );
  const tab = tabs.items.find((each) => each.chatId === chatId);
  if (!tab) return 'settled';
  const cutOff = tab.saved?.interruptedTurns?.find(
    ({ userMessageId }) => userMessageId === messageId,
  );
  const runtime = runtimeByChatId[chatId];
  const forkedAt = tab.saved?.forkedFrom?.atMessageId;
  const last = messages
    .map(({ id }) => id === forkedAt || ours.has(id))
    .lastIndexOf(true);
  if (
    cutOff?.resumedBy !== undefined ||
    cutOff?.abandoned === true ||
    last < 0 ||
    messages.slice(last + 1).some(({ role }) => role !== 'system') ||
    (runtime !== undefined &&
      (BUSY.has(runtime.status) || runtime.queuedMessageIds.length > 0))
  )
    return 'taken_over';
  return cutOff && tab.saved?.lastAcceptedUserMessageId !== messageId
    ? 'cut_off'
    : 'settled';
}

async function assertKeepsPayer(
  chat: SplitChat,
  request: SplitSend,
): Promise<void> {
  if (!request.aiCreditsRouting?.active && !request.subscriptionBillingOverride)
    return;
  const { storedPayerChoice } = await import('../bots/bot-payer');
  const stored = await storedPayerChoice(chat).catch(() => 'unread' as const);
  const now = Date.now();
  if (
    typeof stored === 'string' ||
    !sameChatTurnBillingChoice(
      chatTurnBillingChoice(request, now),
      chatTurnBillingChoice(stored, now),
    )
  )
    throw canopyCapabilityUnavailableError(
      "The app couldn't confirm that the new chat uses the same provider as this one, so its first turn wasn't started.",
    );
}

async function sendOnce(
  chat: SplitChat,
  request: SplitSend,
  options: SplitSendOptions,
): Promise<void> {
  let message: ChatSendMessageRequest = {
    ...daemonRequest(request),
    ...chat,
    userMessageId: randomUUID(),
    text: request.text,
    deferredToolsAllowed: request.deferredToolsAllowed ?? true,
    initiationSource: 'automation',
  };
  const send = await storedRouteFacts(message, 'split_chat', message);
  if (isMainHostedForwardRoute({ send }))
    throw canopyCapabilityUnavailableError(
      "The new chat's settings changed. Its first turn cannot start on the background service.",
    );
  await assertKeepsPayer(chat, request);
  const ours = new Set([message.userMessageId]);
  const keepOpen = (reason: Error, cause: unknown): Error => {
    options.onTurnAccepted();
    return Object.assign(reason, { cause });
  };
  for (let tries = 1; ; tries += 1) {
    let reached = false;
    try {
      const sent = await routeChatSendToDaemon(message, {
        caller: () => SPLIT_CALLER,
        trustedHostSend: { feature: SPLIT_FEATURE, initiator: 'local' },
        ...(ours.size > 1 && { admittedSince: { userMessageIds: [] } }),
        send: (params, sendOptions) => {
          reached = true;
          return whileSendIsWanted({ stopped: options.signal }, () =>
            getDesktopCanopyRuntime().instruction(
              'core.chat.message.send',
              params,
              sendOptions,
            ),
          );
        },
        assertCanRun: () => Promise.resolve(),
        findWorkerRoot,
        resolveCwd: resolveWorktreeCwd,
        approvalRevision: chatTurnApprovalRevision,
        policyTierRevision: chatTurnPolicyTierRevision,
        committedApprovalMode: resolveCommittedChatApprovalMode,
        unnamedTakesCommittedMode: true,
      });
      if (sent === undefined)
        throw canopyCapabilityUnavailableError(
          'The background service is not ready to start the new chat.',
        );
      options.onTurnAccepted();
      return;
    } catch (error) {
      if (!reached && tries === 1) throw error;
      const start = reached ? refusedStart(error) : 'unknown';
      if (start === 'ran') {
        options.onTurnAccepted();
        return;
      }
      if (start === 'unknown') {
        if (tries >= SEND_TRIES)
          throw keepOpen(new SplitStartUnconfirmedError(chat.chatId), error);
        await delay(SPLIT_RETRY_WAIT.ms * tries);
        continue;
      }
      if (tries === 1) throw error;
      const since = await chatSince(chat, message.userMessageId, ours).catch(
        () => undefined,
      );
      if (since === undefined)
        throw keepOpen(new SplitStartUnconfirmedError(chat.chatId), error);
      if (since === 'taken_over')
        throw keepOpen(new SplitTakenOverError(chat.chatId), error);
      if (start !== 'never_ran' || since !== 'cut_off' || tries >= SEND_TRIES)
        throw error;
      options.signal?.throwIfAborted();
      message = { ...message, userMessageId: randomUUID() };
      ours.add(message.userMessageId);
    }
  }
}

export async function sendSplitThroughDaemon(
  request: SplitSend,
  options: SplitSendOptions,
  command: RunChatCommand,
): Promise<void> {
  const { projectId, worktreeId, chatId } = request;
  const chat = { projectId, worktreeId, chatId };
  const { signal } = options;
  signal?.throwIfAborted();
  assertChatScopeAcceptsTurns(projectId, worktreeId);
  await saveTask(chat, request, command);
  await gitReady(chat, signal);
  assertNotSplitLocked(projectId, worktreeId, 'starting an agent');
  signal?.throwIfAborted();
  await sendOnce(chat, request, options);
}
