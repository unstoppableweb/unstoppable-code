import type { TurnPayerMatch } from '../canopy-runtime/daemon-chat-main-hosted-inputs';
import type { LocalComposerPress } from '../canopy-runtime/local-composer-press';
import { modelOfAnotherAgentRefusal } from '@canopy/core-runtime/node/agent/tools-on-turns';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import {
  agentIsBusy,
  chatUnread,
  CREDITS_CANNOT_JOIN,
  deviceHandOffRefusal,
  deviceSteerMissed,
  refusalFor,
  type ComposerSend,
} from '../lib/chat-send-refusals';
import {
  checkStoredChat,
  CHOICES_UNREAD_MESSAGE,
  withPendingInstructions,
  withStoredChoices,
  withoutDismissedSession,
} from '../lib/stored-send-settings';
import {
  getExecutionHarnessForModel,
  getProviderForModel,
  hasAnySelections,
  type ChatSendMessageRequest,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  isBotProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { isDisconnectedChatRead } from '../agent-runs/background-service-refusal';
import { takesSavedPlugins } from '../canopy-runtime/chat-send-wire-fields';
import {
  isModelOfAnotherAgent,
  isPersonsMessage,
  staysInMain,
} from '../canopy-runtime/chat-send-route-facts';
import { admitOwedHistory } from '../canopy-runtime/daemon-chat-owed-history-route';
import { SERVICE_BUSY_SEND_MESSAGE } from '../canopy-runtime/service-overload-repeat';
import {
  isChatTabFieldRead,
  mayOweEarlierMessages,
} from '../canopy-runtime/daemon-chat-tab-fields';
import { holdsDaemonLaunch } from '../canopy-runtime/daemon-chat-send-launch';
import {
  carriesOwedInstructions,
  daemonHostSendUnwired,
} from '../canopy-runtime/daemon-host-chat-send';
import {
  isMainHostedPromptSent,
  mainHostedTurnFor,
  mainHostedTurnsAvailable,
  pendingMainHostedTurn,
  reconcileMainHostedPrompt,
  runningMainHostedTurn,
  takesPatchedReply,
  unsentMainHostedPrompt,
  wasInstructionDelivered,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import { isLocalAutomationOpening } from '../canopy-runtime/staged-opening-files';
import {
  readChatTabsFile,
  withMainHostedChatReads,
} from '../lib/chat-tabs-reader';
import { isWakeRunning } from '../lib/hosted-wake';
import { assertInstructionsSaved } from '../lib/instruction-saves';
import {
  assertSendableAttachments,
  assertSendableFileNames,
  MessageRefusedBeforeSaveError,
} from '../lib/message-refusal';
import { getWorktreeAttachmentsDir } from '../lib/paths';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  awaitAssignmentsForUnpinnedTurn,
  resolveFreshPinHarness,
  withoutUnpinnedHarnessEcho,
} from '../models/fresh-pin-harness';
import { hasReadModelHarnessAssignments } from '../models/model-harness-read-state';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import {
  hasPersistentEffort,
  LegacyEffortRefusal,
} from '../remote-control/host/persistent-effort-compatibility';
import type {
  CoreChatTurnComposerBilling,
  VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import type {
  HostedTurnField,
  HostedTurnSettings,
} from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { assertStatedPayer } from './main-hosted-billing';

const PATCHED_REPLY_HARNESSES = [
  'cursor',
  'copilot',
  'opencode',
  'antigravity',
] as const;

const firstSends = new Map<string, string>();
const chatOf = ({
  projectId,
  worktreeId,
  chatId,
}: ChatSendMessageRequest): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

type SentTo = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;
type SentWith = Partial<
  Pick<ChatSendMessageRequest, 'executionHarness' | 'model' | 'providerType'>
>;

export function resetMainHostedSendChecksForTests(): void {
  firstSends.clear();
}

export async function liveSessionId(
  request: ChatSendMessageRequest,
  harness: string | undefined,
): Promise<string | undefined> {
  const { getSession, getSessionExecutionHarness, getSessionProviderType } =
    await import('@canopy/core-runtime/node/agent/session');
  const chat = [request.projectId, request.worktreeId, request.chatId] as const;
  const provider =
    request.providerType ??
    (request.model ? getProviderForModel(request.model) : undefined);
  const liveHarness = getSessionExecutionHarness(...chat);
  if (
    (provider && getSessionProviderType(...chat) !== provider) ||
    (harness && liveHarness && liveHarness !== harness)
  )
    return undefined;
  return getSession(...chat)?.getProviderSessionId?.();
}

async function runningSessionId({
  projectId,
  worktreeId,
  chatId,
}: ChatSendMessageRequest): Promise<string | undefined> {
  const { getSession } =
    await import('@canopy/core-runtime/node/agent/session');
  return getSession(projectId, worktreeId, chatId)?.getProviderSessionId?.();
}

async function onDaemon({ projectId, worktreeId, chatId }: SentTo): Promise<{
  readonly tab: PersistedChatTab | undefined;
  readonly status: string | undefined;
}> {
  const { readSessionChatScope } = await import('./session-chat-scope-reads');
  const { tabsFile, daemon } = await readSessionChatScope(
    projectId,
    worktreeId,
  );
  return {
    tab: tabsFile.tabs.find(({ id }) => id === chatId),
    status: daemon?.runtimeByChatId[chatId]?.status,
  };
}

function harnessOf(
  request: SentWith,
  tab: PersistedChatTab | undefined,
): string | undefined {
  return (
    request.executionHarness ??
    (request.model ? getExecutionHarnessForModel(request.model) : undefined) ??
    request.providerType ??
    (tab && isChatTabFieldRead(tab, 'executionHarness')
      ? tab.executionHarness
      : undefined) ??
    tab?.providerType
  );
}

function agentUnserved(
  request: ComposerSend,
  harness: string | undefined,
): Error | undefined {
  const patched = PATCHED_REPLY_HARNESSES.find((each) => each === harness);
  return patched && !takesPatchedReply(patched)
    ? refusalFor(
        request,
        new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'This agent cannot run on the background service yet. Choose a Claude or Codex model, then send again.',
          details: { reason: 'agent_unhosted' },
          retry: { kind: 'never' },
        }),
      )
    : undefined;
}

export function modelRefusal(
  request: ChatSendMessageRequest,
  tab: PersistedChatTab | undefined,
): Error | undefined {
  if (request.turnOverride) return undefined;
  const saved =
    tab && isChatTabFieldRead(tab, 'executionHarness')
      ? tab.executionHarness
      : undefined;
  const agents =
    request.providerType || request.executionHarness
      ? [request.providerType, request.executionHarness]
      : [tab?.providerType, saved];
  const model = request.model ?? tab?.model;
  const agent = agents.find((each) => isModelOfAnotherAgent(each, model));
  return agent
    ? refusalFor(
        request,
        new CanopyOperationError({
          kind: 'capability_unavailable',
          message: modelOfAnotherAgentRefusal(agent),
          details: { reason: 'model_of_another_agent' },
          retry: { kind: 'never' },
        }),
      )
    : undefined;
}

export async function assertMainCanTake(
  request: ComposerSend & SentTo & SentWith,
): Promise<void> {
  if (
    isMainHostedPromptSent(request) ||
    runningMainHostedTurn(request, { includePending: true })
  )
    return;
  const read = await onDaemon(request).catch(() => undefined);
  if (!read) return;
  const refusal =
    agentUnserved(request, harnessOf(request, read.tab)) ??
    agentIsBusy(request, read.status);
  if (refusal) throw refusal;
}

function refusePersistentChat(tab: PersistedChatTab | undefined): void {
  if (!tab) return;
  if (!isChatTabFieldRead(tab, 'thinkingLevel')) throw chatUnread();
  if (hasPersistentEffort({ thinkingLevel: tab.thinkingLevel }))
    throw new LegacyEffortRefusal();
}

export async function assertOrdinaryEffort(request: SentTo): Promise<void> {
  if (
    isMainHostedPromptSent(request) ||
    mainHostedTurnFor(request, request.userMessageId) ||
    holdsDaemonLaunch(request, request.userMessageId)
  )
    return;
  refusePersistentChat((await onDaemon(request)).tab);
}

function withoutUsedInstructions(
  send: ChatSendMessageRequest,
  stored: NonNullable<ChatSendMessageRequest['pendingSystemInstructions']>,
  paired: boolean,
  unstored: readonly string[],
): ChatSendMessageRequest {
  const named = send.pendingSystemInstructions;
  if (!named?.length) return send;
  const kept = paired
    ? stored.filter(({ id }) => named.some((each) => each.id === id))
    : named.filter(
        ({ id }) =>
          unstored.includes(id) || stored.some((each) => each.id === id),
      );
  return {
    ...send,
    pendingSystemInstructions: kept.length > 0 ? kept : undefined,
  };
}

function withoutDeliveredInstructions(
  send: ChatSendMessageRequest,
  stored: NonNullable<ChatSendMessageRequest['pendingSystemInstructions']>,
): ChatSendMessageRequest {
  const named = send.pendingSystemInstructions ?? [];
  const kept = named.filter(
    (each) =>
      stored.some(({ id, text }) => id === each.id && text === each.text) ||
      !wasInstructionDelivered(send, each),
  );
  return kept.length === named.length
    ? send
    : {
        ...send,
        pendingSystemInstructions: kept.length > 0 ? kept : undefined,
      };
}

async function isFullControlDesktop({
  bridgeId,
}: VoiceBridgeIdentity): Promise<boolean> {
  const { remoteBridgeIsFullControl } =
    await import('../remote-control/host/bridge-window');
  return remoteBridgeIsFullControl({ id: bridgeId });
}

export async function assertDaemonHoldsInstructions(
  request: ChatSendMessageRequest,
  bridge: VoiceBridgeIdentity,
): Promise<void> {
  const named = request.pendingSystemInstructions;
  if (!named?.length || !(await isFullControlDesktop(bridge))) return;
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(request);
  const stored =
    read.status === 'read' ? read.stored.pendingSystemInstructions : undefined;
  if (
    !named.every(({ id, text }) =>
      stored?.some((held) => held.id === id && held.text === text),
    )
  )
    throw new MessageRefusedBeforeSaveError(
      read.status === 'unread' && read.busy
        ? SERVICE_BUSY_SEND_MESSAGE
        : "An instruction this message carries isn't saved in the chat yet. Send it again in a moment.",
    );
}

export function assertOwnWorkspaceId({
  projectId,
}: Pick<ChatSendMessageRequest, 'projectId'>): void {
  if (projectId === STANDALONE_CHAT_PROJECT_ID)
    throw daemonHostSendUnwired(
      'This chat cannot run on the background service yet.',
    );
}

const BILLING_FIELDS = [
  'aiCreditsRouting',
  'subscriptionBillingOverride',
] as const satisfies readonly HostedTurnField[];

const answersBilling = (
  read: HostedTurnSettings,
): read is Extract<HostedTurnSettings, { status: 'read' }> =>
  read.status === 'read' &&
  BILLING_FIELDS.every(
    (field) =>
      read.answered.includes(field) && !read.unreadable.includes(field),
  );

const TURN_PAYER_READ_MS = 3_000;

export async function matchTurnPayer(
  turn: SentTo,
  showsSubscription: boolean,
): Promise<TurnPayerMatch> {
  const { turnPaysAsChosen, turnRunsOnCredits } =
    await import('../lib/turn-session-reuse');
  const pays = await turnPaysAsChosen(turn, turn.userMessageId, async () => {
    const { readHostedTurnSettings } =
      await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
    const read = await readHostedTurnSettings(turn, {
      timeoutMs: TURN_PAYER_READ_MS,
    });
    return answersBilling(read) ? read.stored : undefined;
  });
  if (showsSubscription && turnRunsOnCredits(turn, turn.userMessageId))
    return 'not-as-shown';
  return pays ? 'same' : 'other';
}

const SEND_AGAIN = 'Send it again when the reply ends.';

async function creditsMayPay(): Promise<boolean | undefined> {
  const { readPreferencesFileDetailed } =
    await import('../lib/preferences-store');
  const read = await readPreferencesFileDetailed().catch(() => undefined);
  if (!read || read.authority === 'unreadable') return undefined;
  const { aiCreditsRoutingMode, lastChatBillingFramework } = read.preferences;
  return (
    (aiCreditsRoutingMode ?? 'off') !== 'off' ||
    lastChatBillingFramework === 'ai-credits'
  );
}

export async function assertRightAccountPays(
  request: ChatSendMessageRequest,
  joins: boolean,
  localComposer?: LocalComposerPress,
): Promise<void> {
  const named = request.subscriptionBillingOverride === true;
  if (!joins && !named) return;
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(request);
  if (!answersBilling(read)) {
    if (read.status === 'unread' && read.disconnected)
      localComposer?.disconnected();
    localComposer?.assertFresh();
    throw new MessageRefusedBeforeSaveError(
      read.status === 'unread' && read.busy
        ? SERVICE_BUSY_SEND_MESSAGE
        : `This chat's billing choice could not be read just now, so nothing was sent. ${SEND_AGAIN}`,
    );
  }
  const { stored } = read;
  if (!joins && stored.subscriptionBillingOverride === true) return;
  if (stored.aiCreditsRouting?.active === true)
    throw new MessageRefusedBeforeSaveError(CREDITS_CANNOT_JOIN);
  if (joins && localComposer?.billing)
    try {
      await assertStatedPayer(
        {
          ...request,
          providerType: request.providerType ?? stored.providerType,
          aiCreditsRouting: stored.aiCreditsRouting,
          subscriptionBillingOverride: stored.subscriptionBillingOverride,
        },
        localComposer.billing,
      );
    } catch (error) {
      localComposer.assertNoEarlierAttempt();
      throw error;
    }
  if (!named && stored.subscriptionBillingOverride !== true) return;
  const credits = await creditsMayPay();
  if (credits === undefined) {
    localComposer?.assertFresh();
    throw new MessageRefusedBeforeSaveError(
      `This chat uses My subscription, and your AI Credits setting could not be read just now, so nothing was sent. ${SEND_AGAIN}`,
    );
  }
  if (credits)
    throw new MessageRefusedBeforeSaveError(
      `This chat uses My subscription, but a message sent while the agent is replying could be charged to AI Credits. ${SEND_AGAIN}`,
    );
}

export async function assertPluginsSaved(
  request: SentTo &
    Pick<ChatSendMessageRequest, 'pluginSelections' | 'remoteInput'>,
  localComposer?: LocalComposerPress,
): Promise<void> {
  const { pluginSelections: asked } = request;
  if (
    !asked ||
    !hasAnySelections(asked) ||
    request.remoteInput ||
    !takesSavedPlugins(request.projectId)
  )
    return;
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(request);
  if (
    read.status !== 'read' ||
    !read.answered.includes('pluginSelections') ||
    read.unreadable.includes('pluginSelections')
  ) {
    if (read.status === 'unread' && read.disconnected)
      localComposer?.disconnected();
    localComposer?.assertFresh();
    throw new MessageRefusedBeforeSaveError(
      read.status === 'unread' && read.busy
        ? SERVICE_BUSY_SEND_MESSAGE
        : CHOICES_UNREAD_MESSAGE,
    );
  }
  const saved = read.stored.pluginSelections;
  if (
    !saved ||
    !pluginSelectionsEqual(
      normalizePluginSelections(asked),
      normalizePluginSelections(saved),
    )
  ) {
    localComposer?.assertFresh();
    throw new MessageRefusedBeforeSaveError(
      "This message's plugins differ from the ones saved for this chat, so it was not sent. Check the chat's plugins, then send again.",
    );
  }
}

interface HostedSendChecks {
  readonly billing?: CoreChatTurnComposerBilling;
  readonly localComposer?: LocalComposerPress;
  readonly requireConnectedChoices?: boolean;
  readonly usageResume?: boolean;
  readonly instructions?: boolean;
  readonly startsNewSession?: boolean;
  readonly unstoredInstructionIds?: readonly string[];
  readonly stop?: AbortSignal;
}

export function assertOpeningFiles(request: ChatSendMessageRequest): void {
  assertSendableFileNames(request, true);
  const { projectId, worktreeId, attachmentPaths } = request;
  if (!attachmentPaths?.length) return;
  assertSendableAttachments(
    attachmentPaths,
    isCoworkWorkspace(projectId)
      ? getCoworkManagedSubdir(
          resolveWorktreeCwd(projectId, worktreeId, request.selectedRepoId),
          'attachments',
        )
      : getWorktreeAttachmentsDir(projectId, worktreeId),
  );
}

async function admitSend(
  request: ChatSendMessageRequest,
  {
    localComposer,
    requireConnectedChoices,
    usageResume = false,
    instructions = false,
    startsNewSession = false,
    unstoredInstructionIds = [],
  }: HostedSendChecks = {},
): Promise<ChatSendMessageRequest> {
  assertOwnWorkspaceId(request);
  const handOff = deviceHandOffRefusal(request, mainHostedTurnsAvailable());
  if (handOff) throw handOff;
  const missed = deviceSteerMissed(request);
  if (missed) throw missed;
  const retry = await reconcileMainHostedPrompt(request);
  if (isMainHostedPromptSent(request)) return request;
  const unsent = unsentMainHostedPrompt(request);
  if (
    unsent &&
    !(retry === 'usage_retry' && usageResume) &&
    !(
      retry === 'paired_retry' &&
      request.remoteInput &&
      request.sendWhileRunning === undefined
    )
  )
    throw unsent;
  request = withoutDismissedSession(request);
  const { getSession, sessionHasActiveTurnOrNativeWork } =
    await import('@canopy/core-runtime/node/agent/session');
  if (
    (request.startFreshSession &&
      sessionHasActiveTurnOrNativeWork(
        request.projectId,
        request.worktreeId,
        request.chatId,
      )) ||
    isWakeRunning(
      getSession(request.projectId, request.worktreeId, request.chatId),
    )
  ) {
    const { ChatTurnBusyError } = await import('./chat-queue-service');
    throw new ChatTurnBusyError();
  }
  assertInstructionsSaved(request);
  request = await withStoredChoices(
    request,
    localComposer,
    requireConnectedChoices,
  );
  const bridge = pendingMainHostedTurn(request)?.target.remoteBridge;
  if (bridge || isLocalAutomationOpening(request)) assertOpeningFiles(request);
  let serviceAway = false;
  const { tabs } = await withMainHostedChatReads(
    request,
    () => readChatTabsFile(request.projectId, request.worktreeId),
    localComposer ? (): never => localComposer.disconnected() : undefined,
    () => {
      serviceAway = true;
    },
  );
  const tab = tabs.find((candidate) => candidate.id === request.chatId);
  if (request.legacyCodexEffort && !isBotProjectId(request.projectId))
    refusePersistentChat(tab);
  admitOwedHistory(tab);
  const harness = harnessOf(request, tab);
  const unserved =
    agentUnserved(request, harness) ?? modelRefusal(request, tab);
  if (unserved) throw unserved;
  if (tab && !isChatTabFieldRead(tab, 'sessionApprovalRules'))
    throw chatUnread('before_save', serviceAway);
  if (tab && isChatTabFieldRead(tab, 'pendingSystemInstructions')) {
    const stored = tab.pendingSystemInstructions ?? [];
    if (bridge && (await isFullControlDesktop(bridge)))
      request = withoutDeliveredInstructions(request, stored);
    else {
      if (instructions || (!bridge && carriesOwedInstructions(request)))
        request = withPendingInstructions(request, stored);
      request = withoutUsedInstructions(
        request,
        stored,
        bridge !== undefined,
        unstoredInstructionIds,
      );
    }
  }
  if (request.sdkSessionId) return request;
  if (!tab) {
    firstSends.set(chatOf(request), request.userMessageId);
    return request;
  }
  const sdkSessionId =
    request.startFreshSession || startsNewSession
      ? undefined
      : await liveSessionId(request, harness);
  if (sdkSessionId) return { ...request, sdkSessionId };
  if (!isChatTabFieldRead(tab, 'providerSwitchSeedPending')) throw chatUnread();
  if (
    mayOweEarlierMessages(
      tab,
      firstSends.get(chatOf(request)) === request.userMessageId,
    )
  )
    throw canopyCapabilityUnavailableError(
      "This chat's earlier messages cannot be carried into a new session yet.",
    );
  return request;
}

async function check(
  request: ChatSendMessageRequest,
  options?: HostedSendChecks,
): Promise<ChatSendMessageRequest> {
  try {
    const send = await admitSend(request, options);
    if (isMainHostedPromptSent(send)) return send;
    if (staysInMain(send)) {
      const busy = agentIsBusy(send, (await onDaemon(send)).status);
      if (busy) throw busy;
    }
    await checkStoredChat(
      send,
      {
        live: await runningSessionId(send),
        addedLive: send.sdkSessionId !== request.sdkSessionId,
      },
      options?.localComposer,
    );
    if (options?.billing) await assertStatedPayer(send, options.billing);
    return send;
  } catch (error) {
    if (
      options?.localComposer &&
      isDisconnectedChatRead(error) &&
      !unsentMainHostedPrompt(request)
    )
      options.localComposer.disconnected(error);
    throw staysInMain(request) ? refusalFor(request, error) : error;
  }
}

export async function onSavedHarness(
  request: ChatSendMessageRequest,
  stop: AbortSignal = new AbortController().signal,
): Promise<ChatSendMessageRequest> {
  if (hasReadModelHarnessAssignments()) return request;
  const readTab = async (): Promise<PersistedChatTab | undefined> =>
    (
      await withMainHostedChatReads(request, () =>
        readChatTabsFile(request.projectId, request.worktreeId),
      ).catch(() => undefined)
    )?.tabs.find(
      (tab) =>
        tab.id === request.chatId &&
        isChatTabFieldRead(tab, 'executionHarness'),
    );
  const waited = await awaitAssignmentsForUnpinnedTurn(request, readTab, stop);
  stop.throwIfAborted();
  const tab = waited ? waited.tab : await readTab();
  const model = request.model ?? tab?.model;
  if (
    model &&
    !tab?.executionHarness &&
    !request.executionHarnessChoice &&
    !request.turnOverride?.executionHarness
  )
    try {
      resolveFreshPinHarness(model, { intent: 'send' });
    } catch (error) {
      throw isPersonsMessage(request) ? error : chatUnread();
    }
  return waited ? withoutUnpinnedHarnessEcho(request, tab) : request;
}

export async function checkMainHostedSend(
  request: ChatSendMessageRequest,
  options?: HostedSendChecks,
): Promise<ChatSendMessageRequest> {
  if (isMainHostedPromptSent(request)) return request;
  request = await onSavedHarness(request, options?.stop);
  const send = await check(request, options);
  if (!send.sdkSessionId && !isMainHostedPromptSent(send))
    firstSends.set(chatOf(send), send.userMessageId);
  return send;
}

export async function assertMainHostedSendAdmitted(
  request: ChatSendMessageRequest,
): Promise<void> {
  await check(request);
}
