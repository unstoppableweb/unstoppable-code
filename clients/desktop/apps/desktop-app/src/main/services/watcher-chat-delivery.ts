import {
  getModelSource,
  isTerminalBackedInterfaceMode,
} from '@canopy/desktop-shared/types';
import { messageHasAgentActivity } from '@canopy/agent-transcript/lib/message-agent-activity';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isBotDecisionWatcher } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import type { MainHostedTurnTarget } from '../canopy-runtime/daemon-chat-provider-event-route';
import {
  asOneSend,
  whileSendIsWanted,
} from '../canopy-runtime/service-overload-repeat';
import { assertWritableScope } from '../lib/read-only-scope';
import { getEffectiveClaudeChatInterfaceMode } from '../lib/claude-tui-chats';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import { validateId } from '../lib/validation';
import type { ChatScopeKey } from './chat-state-contracts';
import { chatStateConstructionRefusal } from './chat-state-construction-gate';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';

export interface WatcherChatDelivery {
  projectId: string;
  worktreeId: string;
  chatId: string;
  watcherId: string;
  deliveryId: string;
  text: string;
  hiddenContextText?: string;
  watcherFired?: { kind: string };
  botModeOrigins?: StoredBotModeOrigins;
  heldSince?: string;
}

interface GeneratedWatcherMessageDelivery {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  text: string;
  hiddenContextText?: string;
  watcherFired?: { kind: string };
  watcherDeliveryId?: string;
  delegationNoticeBatchId?: string;
  botModeOrigins?: StoredBotModeOrigins;
  heldSince?: string;
  remoteInput?: boolean;
}

export type WatcherChatDeliveryOutcome =
  | 'submitted'
  | 'already_delivered'
  | 'terminal_presenter';

export type GeneratedWatcherMessageDeliveryOutcome =
  | WatcherChatDeliveryOutcome
  | 'parent_gone';

const DESTINATION_UNAVAILABLE = 'Watcher destination chat is not available.';

export class WatcherDestinationUnavailableError extends Error {
  constructor() {
    super(DESTINATION_UNAVAILABLE);
    this.name = 'WatcherDestinationUnavailableError';
  }
}

export class WatcherHeldTooLongError extends Error {}

const deliveryTails = new Map<string, Promise<void>>();

function deliveryKey(scope: ChatScopeKey, chatId: string): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
}

export function isTerminalBackedClaudeTab(tab: PersistedChatTab): boolean {
  const source = tab.model
    ? getModelSource(tab.model)
    : tab.providerType === 'claude' || tab.providerType === undefined
      ? 'claude-managed'
      : undefined;
  return (
    source === 'claude-managed' &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(tab.interfaceMode),
    )
  );
}

async function botSender(): Promise<{
  read: (
    target: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
  ) => Promise<Partial<ChatSendMessageRequest> | undefined>;
  send: (request: ChatSendMessageRequest) => Promise<void>;
}> {
  const [{ readHostedBotChat, sendHostedBotWatcher }, { storedChoices }] =
    await Promise.all([
      import('../app-advisor/hosted-bot-watcher'),
      import('../app-advisor/hosted-bot-senders'),
    ]);
  return {
    read: (target) => readHostedBotChat(target, storedChoices),
    send: sendHostedBotWatcher,
  };
}

const MAX_HELD_MS = 24 * 60 * 60_000;
const MAX_UNREAD_MS = 60 * 60_000;
const MAX_HELD_MESSAGES = 512;
const heldMessages = new Map<
  string,
  { since: number; reason: string; unreadSince?: number }
>();

const heldKey = ({
  projectId,
  worktreeId,
  chatId,
  userMessageId,
}: GeneratedWatcherMessageDelivery): string =>
  JSON.stringify([projectId, worktreeId, chatId, userMessageId]);

function firstHeldAt(
  delivery: GeneratedWatcherMessageDelivery,
): number | undefined {
  const stored = Date.parse(delivery.heldSince ?? '');
  const known = heldMessages.get(heldKey(delivery))?.since;
  if (!Number.isFinite(stored)) return known;
  return known === undefined ? stored : Math.min(stored, known);
}

function heldTooLong(
  delivery: GeneratedWatcherMessageDelivery,
): Error | undefined {
  const since = firstHeldAt(delivery);
  if (
    delivery.watcherDeliveryId === undefined ||
    since === undefined ||
    Date.now() - since < MAX_HELD_MS
  )
    return undefined;
  const reason = heldMessages.get(heldKey(delivery))?.reason;
  return new WatcherHeldTooLongError(
    `The chat could not take the watcher's message for a day, so it was not sent.${reason ? ` ${reason}` : ''}`,
  );
}

async function held(
  delivery: GeneratedWatcherMessageDelivery,
  failure: unknown,
  unread = true,
): Promise<Error> {
  const reason = failure instanceof Error ? failure.message : String(failure);
  const since = firstHeldAt(delivery) ?? Date.now();
  const key = heldKey(delivery);
  const unreadSince = unread
    ? (heldMessages.get(key)?.unreadSince ?? Date.now())
    : undefined;
  heldMessages.set(key, { since, reason, unreadSince });
  const [oldest] = heldMessages.keys();
  if (heldMessages.size > MAX_HELD_MESSAGES && oldest !== undefined)
    heldMessages.delete(oldest);
  const ended =
    Date.now() - (unreadSince ?? 0) >= MAX_UNREAD_MS && heldTooLong(delivery);
  if (ended) return ended;
  const { WatcherRecipientNotReadyError } =
    await import('../app-advisor/local-watcher-scheduler');
  return Object.assign(new WatcherRecipientNotReadyError(), {
    message: `The chat cannot take the watcher's message yet. ${reason}`,
    outcome: 'held' as const,
    heldSince: new Date(since).toISOString(),
  });
}

export function heldBeforeDelivery(
  {
    deliveryId,
    ...delivery
  }: Pick<
    WatcherChatDelivery,
    'projectId' | 'worktreeId' | 'chatId' | 'deliveryId' | 'heldSince'
  >,
  failure: unknown,
): Promise<Error> {
  return held(
    {
      ...delivery,
      text: '',
      userMessageId: `watcher-${deliveryId}`,
      watcherDeliveryId: deliveryId,
    },
    failure,
  );
}

async function unsentOutcome(
  target: MainHostedTurnTarget,
  error: unknown,
): Promise<'not_sent' | 'stopped' | 'unconfirmed' | undefined> {
  const { unsentPromptOf } =
    await import('../canopy-runtime/daemon-chat-provider-event-route');
  const name = error instanceof Error ? error.name : undefined;
  const unsent = unsentPromptOf(target);
  if (name === 'MainHostedSendStoppedError' || unsent?.stopped)
    return 'stopped';
  if (unsent?.maybeSent) return 'unconfirmed';
  const details: unknown =
    error instanceof CanopyOperationError ? error.payload.details : undefined;
  const neverClaimed =
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'stopped_before_handoff';
  if (
    name === 'MainHostedPromptNotSentError' ||
    neverClaimed ||
    unsent?.claimed === false
  )
    return 'not_sent';
  return unsent ? 'unconfirmed' : undefined;
}

async function agentWorkedOn({
  userMessageId,
  ...chat
}: MainHostedTurnTarget): Promise<boolean> {
  const { readMainHostedChatTail } = await import('./main-hosted-host-chat');
  const messages = await readMainHostedChatTail(chat);
  const own = messages.findIndex(({ id }) => id === userMessageId);
  if (own < 0) return false;
  for (const message of messages.slice(own + 1)) {
    if (isRootUserTurnBoundary(message)) return false;
    if (messageHasAgentActivity(message)) return true;
  }
  return false;
}

async function readNativeChat(
  delivery: GeneratedWatcherMessageDelivery,
): Promise<
  { options: Partial<ChatSendMessageRequest>; terminal: boolean } | undefined
> {
  const { projectId, worktreeId, chatId } = delivery;
  const { readHostSendChat } = await import('./main-hosted-host-chat');
  try {
    const chat = await readHostSendChat({ projectId, worktreeId, chatId });
    return (
      chat && {
        options: chat.options,
        terminal: isTerminalBackedClaudeTab(chat.tab),
      }
    );
  } catch (error) {
    let unread = false;
    const tab = await import('./session-chat-scope-reads')
      .then(({ readSessionChatSettings }) =>
        readSessionChatSettings(projectId, worktreeId, chatId),
      )
      .catch(() => {
        unread = true;
        return undefined;
      });
    if (tab && isTerminalBackedClaudeTab(tab))
      return { options: {}, terminal: true };
    throw await held(delivery, error, unread);
  }
}

async function staysInApp(request: ChatSendMessageRequest): Promise<boolean> {
  const { watcherSendOf } = await import('./chat-needs-main');
  return (await watcherSendOf(request)).needsMain;
}

function isRemoteDelivery({
  remoteInput,
  watcherFired,
}: GeneratedWatcherMessageDelivery): boolean {
  return remoteInput ?? isBotDecisionWatcher(watcherFired);
}

async function deliverMainHosted(
  delivery: GeneratedWatcherMessageDelivery,
  options?: { readonly canDeliver?: () => boolean },
): Promise<GeneratedWatcherMessageDeliveryOutcome> {
  const usageCleanupBefore = Date.now();
  const { projectId, worktreeId, chatId, userMessageId } = delivery;
  const target = { projectId, worktreeId, chatId };
  const hold = async (error: unknown, unread?: boolean): Promise<never> => {
    throw await held(delivery, error, unread);
  };
  const bot = isBotProjectId(projectId) ? await botSender() : undefined;
  const chat = await (bot
    ? bot
        .read(target)
        .then((options) => options && { options, terminal: false })
        .catch((error: unknown) => hold(error, false))
    : readNativeChat(delivery));
  if (!chat) return 'parent_gone';
  const { readTaskWatcherChats } =
    await import('../project-discovery/runtime-state');
  const chats = await readTaskWatcherChats(projectId, worktreeId).catch(hold);
  const known = chats.find((candidate) => candidate.chatId === chatId);
  if (
    known?.inputs.rows.some(({ inputId }) => inputId === userMessageId) ||
    known?.queuedInputs.some(({ inputId }) => inputId === userMessageId)
  )
    return 'already_delivered';
  if (options?.canDeliver && !options.canDeliver()) return 'parent_gone';
  if (chat.terminal) {
    const { mainHostedChatHas } = await import('./main-hosted-host-chat');
    const typed = await mainHostedChatHas(target, userMessageId).catch(hold);
    return typed ? 'already_delivered' : 'terminal_presenter';
  }
  const ended = heldTooLong(delivery);
  if (ended) throw ended;
  const request: ChatSendMessageRequest = {
    ...chat.options,
    ...target,
    userMessageId,
    text: delivery.text,
    hiddenContext: {
      kind: 'canopy-watcher-event',
      text: delivery.hiddenContextText ?? '',
    },
    watcherFired: delivery.watcherFired && { ...delivery.watcherFired },
    watcherDeliveryId: delivery.watcherDeliveryId,
    delegationNoticeBatchId: delivery.delegationNoticeBatchId,
    botModeOrigins: delivery.botModeOrigins,
    ...(isRemoteDelivery(delivery) && { remoteInput: true }),
    initiationSource:
      delivery.watcherFired?.kind === 'work-entry-auto-delete'
        ? 'unknown'
        : 'user',
  };
  if (bot) {
    await bot.send(request).catch(async (error: unknown): Promise<never> => {
      throw error instanceof Error && Reflect.get(error, 'outcome') === 'held'
        ? await held(delivery, error, false)
        : error;
    });
  } else if (
    (await import('../lib/workspace-registry')).isCoworkWorkspace(projectId) &&
    (await staysInApp(request))
  ) {
    const [
      { dispatchLocalWorktreeChatMessage },
      { ChatTurnBusyError },
      { isDaemonHostSendRefusal },
    ] = await Promise.all([
      import('./chat-service'),
      import('./chat-queue-access'),
      import('../canopy-runtime/daemon-host-chat-send'),
    ]);
    await dispatchLocalWorktreeChatMessage(
      request,
      undefined,
      false,
      undefined,
      'watcher-delivery',
    ).catch(async (error: unknown): Promise<never> => {
      if (error instanceof ChatTurnBusyError || isDaemonHostSendRefusal(error))
        throw await held(delivery, error, false);
      const outcome = await unsentOutcome({ ...target, userMessageId }, error);
      throw outcome && error instanceof Error
        ? Object.assign(error, { outcome })
        : error;
    });
  } else {
    const [
      { queueWatcherChatMessage },
      { ChatTurnBusyError },
      { isDaemonHostSendRefusal },
      { isRetryableForwardError },
    ] = await Promise.all([
      import('./chat-service'),
      import('./chat-queue-access'),
      import('../canopy-runtime/daemon-host-chat-send'),
      import('../canopy-runtime/electron-daemon-main-hosted-client'),
    ]);
    const taken = await queueWatcherChatMessage(request)
      .then(() => false)
      .catch(async (error: unknown): Promise<boolean> => {
        if (
          error instanceof ChatTurnBusyError ||
          isDaemonHostSendRefusal(error) ||
          isRetryableForwardError(error)
        )
          throw await held(delivery, error, false);
        const { mainHostedChatHas } = await import('./main-hosted-host-chat');
        if (await mainHostedChatHas(target, userMessageId).catch(hold))
          return true;
        const outcome = await unsentOutcome(
          { ...target, userMessageId },
          error,
        );
        throw outcome && error instanceof Error
          ? Object.assign(error, { outcome })
          : error;
      });
    if (taken) return 'already_delivered';
  }
  const { wasClaimedByEarlierRun } =
    await import('../canopy-runtime/daemon-chat-provider-event-route');
  if (wasClaimedByEarlierRun({ ...target, userMessageId })) {
    const worked = await agentWorkedOn({ ...target, userMessageId }).catch(
      hold,
    );
    if (worked) return 'already_delivered';
    throw Object.assign(
      new Error(
        'The app closed before it was known whether the agent got this message, so it was not sent again.',
      ),
      { outcome: 'unconfirmed' as const },
    );
  }
  if (bot)
    await (
      await import('../lib/usage-limited-chats-registry')
    ).clearUsageLimitedChat(target, {
      onlyIfDetectedBefore: usageCleanupBefore,
    });
  return 'submitted';
}

async function deliverWhileWanted(
  delivery: GeneratedWatcherMessageDelivery,
  options?: { readonly canDeliver?: () => boolean },
): Promise<GeneratedWatcherMessageDeliveryOutcome> {
  const gone = new WatcherDestinationUnavailableError();
  const assertWanted = (): void => {
    if (options?.canDeliver && !options.canDeliver()) throw gone;
  };
  try {
    return await whileSendIsWanted({ assertWanted }, () =>
      deliverMainHosted(delivery, options),
    );
  } catch (error) {
    if (error === gone) return 'parent_gone';
    throw error;
  }
}

async function enqueueGeneratedWatcherMessage(
  delivery: GeneratedWatcherMessageDelivery,
  options?: { readonly canDeliver?: () => boolean },
): Promise<GeneratedWatcherMessageDeliveryOutcome> {
  const scope = {
    projectId: delivery.projectId,
    worktreeId: delivery.worktreeId,
  };
  const key = deliveryKey(scope, delivery.chatId);
  const previous = deliveryTails.get(key) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      if (options?.canDeliver && !options.canDeliver()) {
        return 'parent_gone' as const;
      }
      const { routeTaskChatSettingsRead, TaskChatSettingsUnservedError } =
        await import('../project-discovery/runtime-state');
      const route = await routeTaskChatSettingsRead(
        delivery.projectId,
        delivery.worktreeId,
        delivery.chatId,
      ).catch(async (error: unknown): Promise<never> => {
        throw await held(delivery, error);
      });
      if (route.kind === 'missing' || route.kind === 'read_only')
        return 'parent_gone' as const;
      if (route.kind !== 'settings_unserved')
        throw chatStateConstructionRefusal();
      const { isMainHostedForwardRoute } =
        await import('../canopy-runtime/daemon-chat-provider-event-route');
      if (!isMainHostedForwardRoute({ send: {} }))
        throw new TaskChatSettingsUnservedError();
      const outcome = await deliverWhileWanted(delivery, options);
      heldMessages.delete(heldKey(delivery));
      return outcome;
    });
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  deliveryTails.set(key, settled);
  try {
    return await current;
  } finally {
    if (deliveryTails.get(key) === settled) deliveryTails.delete(key);
  }
}

export async function deliverGeneratedWatcherMessageToChat(
  delivery: GeneratedWatcherMessageDelivery,
  options?: { readonly canDeliver?: () => boolean },
): Promise<GeneratedWatcherMessageDeliveryOutcome> {
  if (options?.canDeliver && !options.canDeliver()) {
    return 'parent_gone';
  }
  delivery = canonicalDaemonChatScope(delivery);
  validateId(delivery.projectId, 'projectId');
  validateId(delivery.worktreeId, 'worktreeId');
  validateId(delivery.chatId, 'chatId');
  validateId(delivery.userMessageId, 'userMessageId');
  if (delivery.watcherDeliveryId !== undefined)
    validateId(delivery.watcherDeliveryId, 'watcherDeliveryId');
  if (delivery.delegationNoticeBatchId !== undefined) {
    validateId(delivery.delegationNoticeBatchId, 'delegationNoticeBatchId');
    if (delivery.delegationNoticeBatchId !== delivery.userMessageId)
      throw new Error(
        'A delegation notice batch ID must match its user message ID.',
      );
  }

  try {
    assertWritableScope(delivery.projectId);
    assertChatScopeAcceptsTurns(delivery.projectId, delivery.worktreeId);
  } catch {
    return 'parent_gone';
  }

  return asOneSend(() => enqueueGeneratedWatcherMessage(delivery, options));
}

export async function deliverWatcherMessageToChat(
  delivery: WatcherChatDelivery,
): Promise<WatcherChatDeliveryOutcome> {
  validateId(delivery.projectId, 'projectId');
  validateId(delivery.worktreeId, 'worktreeId');
  validateId(delivery.chatId, 'chatId');
  validateId(delivery.watcherId, 'watcherId');
  validateId(delivery.deliveryId, 'deliveryId');
  const userMessageId = `watcher-${delivery.deliveryId}`;
  validateId(userMessageId, 'userMessageId');
  assertWritableScope(delivery.projectId);
  assertChatScopeAcceptsTurns(delivery.projectId, delivery.worktreeId);

  const outcome = await deliverGeneratedWatcherMessageToChat({
    projectId: delivery.projectId,
    worktreeId: delivery.worktreeId,
    chatId: delivery.chatId,
    userMessageId,
    text: delivery.text,
    ...(delivery.hiddenContextText !== undefined
      ? { hiddenContextText: delivery.hiddenContextText }
      : {}),
    ...(delivery.watcherFired !== undefined
      ? { watcherFired: delivery.watcherFired }
      : {}),
    ...(delivery.botModeOrigins !== undefined
      ? { botModeOrigins: delivery.botModeOrigins }
      : {}),
    ...(delivery.heldSince !== undefined
      ? { heldSince: delivery.heldSince }
      : {}),
    watcherDeliveryId: delivery.deliveryId,
  });
  if (outcome === 'parent_gone') throw new WatcherDestinationUnavailableError();
  return outcome;
}
