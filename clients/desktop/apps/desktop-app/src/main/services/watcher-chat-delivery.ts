import {
  getModelSource,
  getProviderForChatModel,
  getProviderForModel,
  isTerminalBackedInterfaceMode,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { assertWritableScope } from '../lib/read-only-scope';
import { getEffectiveClaudeChatInterfaceMode } from '../lib/claude-tui-chats';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import { validateId } from '../lib/validation';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import type { ChatScopeKey } from './chat-state-contracts';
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
  /** The watcher row's stamp of its arming turn's Bots (CAN-10162 C3). */
  botModeOrigins?: StoredBotModeOrigins;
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
}

export type WatcherChatDeliveryOutcome =
  | 'submitted'
  | 'already_delivered'
  | 'terminal_presenter';

export type GeneratedWatcherMessageDeliveryOutcome =
  | WatcherChatDeliveryOutcome
  | 'parent_gone';

const DESTINATION_UNAVAILABLE = 'Watcher destination chat is not available.';

/**
 * CAN-9632: the destination chat can't take the message (`parent_gone`): no
 * live chat tab, a read-only or non-chat tab, a Bot's terminal-backed chat, or
 * a scope that takes no turns. Typed, so a caller decides from this result
 * where it was observed instead of re-reading the chat later.
 */
export class WatcherDestinationUnavailableError extends Error {
  constructor() {
    super(DESTINATION_UNAVAILABLE);
    this.name = 'WatcherDestinationUnavailableError';
  }
}
const deliveryTails = new Map<string, Promise<void>>();

/**
 * Electron specs read what main dispatched, including the hidden event
 * context that is never persisted. The build-time gate removes the caller.
 */
function recordE2eWatcherDelivery(
  delivery: GeneratedWatcherMessageDelivery,
): void {
  const globalKey = '__CANOPY_E2E_WATCHER_DELIVERIES__';
  const entry = {
    chatId: delivery.chatId,
    text: delivery.text,
    hiddenContextText: delivery.hiddenContextText ?? null,
  };
  const existing: unknown = Reflect.get(globalThis, globalKey);
  if (Array.isArray(existing)) {
    existing.push(entry);
    return;
  }
  Reflect.set(globalThis, globalKey, [entry]);
}

/**
 * Lets an Electron spec keep one chat's delivery pending before dispatch, as
 * a busy destination would: `{ chatId, released }` until `released` settles.
 * Main dispatches watcher messages itself, so an IPC hang cannot hold them.
 * The build-time gate removes the caller.
 */
async function waitForE2eWatcherDeliveryHold(chatId: string): Promise<void> {
  const hold: unknown = Reflect.get(
    globalThis,
    '__CANOPY_E2E_WATCHER_DELIVERY_HOLD__',
  );
  if (
    typeof hold === 'object' &&
    hold !== null &&
    Reflect.get(hold, 'chatId') === chatId
  ) {
    const released: unknown = Reflect.get(hold, 'released');
    if (released instanceof Promise) await released;
  }
}

function deliveryKey(scope: ChatScopeKey, chatId: string): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
}

/**
 * Whether the durable queue or the delivery ledger already holds this id.
 *
 * The runtime's `activeTurn` is deliberately not a receipt: it keeps naming a
 * turn whose dispatch was rejected before its prompt was persisted. A turn
 * that is really running is held by the live queue, which ignores a repeated
 * id at submit.
 */
function hasTrackedWatcherDelivery(
  tab: PersistedChatTab,
  userMessageId: string,
  runtime:
    | { queuedMessages?: Array<{ request: ChatSendMessageRequest }> }
    | undefined,
): boolean {
  if (
    runtime?.queuedMessages?.some(
      ({ request }) =>
        request.userMessageId === userMessageId ||
        request.consolidatedWatcherUserMessageIds?.includes(userMessageId) ===
          true,
    )
  ) {
    return true;
  }
  return (
    tab.inputDelivery?.rows.some(
      (row) =>
        row.id === userMessageId ||
        row.payload.userMessageId === userMessageId ||
        row.payload.consolidatedWatcherUserMessageIds?.includes(
          userMessageId,
        ) === true ||
        row.attempts.some(
          (attempt) =>
            attempt.rootUserMessageId === userMessageId ||
            attempt.payloadSnapshot?.userMessageId === userMessageId ||
            attempt.payloadSnapshot?.consolidatedWatcherUserMessageIds?.includes(
              userMessageId,
            ) === true,
        ),
    ) ?? false
  );
}

/** A Claude chat shown in the terminal interface; Bot chats refuse these. */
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

async function deliverWithinScope(
  delivery: GeneratedWatcherMessageDelivery,
  scope: ChatScopeKey,
  options?: { readonly canDeliver?: () => boolean },
): Promise<GeneratedWatcherMessageDeliveryOutcome> {
  if (options?.canDeliver && !options.canDeliver()) {
    return 'parent_gone';
  }
  const usageCleanupBefore = Date.now();
  const state = (await import('./chat-state-service')).getChatStateService();
  const recovered = await state.recoverHostRuntime(scope);
  const tab = recovered.tabs.find(
    (candidate) => candidate.id === delivery.chatId,
  );
  if (!tab || (tab.kind ?? 'chat') !== 'chat' || tab.readOnly) {
    return 'parent_gone';
  }

  const terminalBacked = isTerminalBackedClaudeTab(tab);
  if (terminalBacked && isBotProjectId(delivery.projectId)) {
    return 'parent_gone';
  }

  if (
    (await state.hasTranscriptMessage(
      scope,
      delivery.chatId,
      delivery.userMessageId,
    )) ||
    (await state.hasMutation(
      scope,
      `${delivery.chatId}:${delivery.userMessageId}:accepted`,
    )) ||
    hasTrackedWatcherDelivery(
      tab,
      delivery.userMessageId,
      recovered.runtimeByChatId[delivery.chatId],
    )
  ) {
    return 'already_delivered';
  }

  if (terminalBacked) return 'terminal_presenter';

  const chatService = await import('./chat-service');
  let persistedOptions: Awaited<
    ReturnType<typeof chatService.buildExistingTabDispatchOptions>
  >;
  try {
    persistedOptions = await chatService.buildExistingTabDispatchOptions(
      delivery.projectId,
      delivery.worktreeId,
      delivery.chatId,
    );
  } catch (error) {
    if (
      error instanceof chatService.ExistingTabDispatchTargetNotFoundError ||
      (error instanceof Error && error.message === 'Target chat is readonly.')
    ) {
      return 'parent_gone';
    }
    throw error;
  }

  const model = persistedOptions.model ?? tab.model;
  const persistedHarness =
    persistedOptions.executionHarness ?? tab.executionHarness;
  const persistedProvider = persistedOptions.providerType ?? tab.providerType;
  // A per-turn echo: the chat already has its model, so the funnel's turn
  // routing re-derives it after the prompt is saved and never pins it.
  const executionHarness =
    persistedHarness ??
    (model
      ? resolveFreshPinHarness(model, { intent: 'turn-routing' })
      : undefined) ??
    (persistedProvider === 'codex' ||
    persistedProvider === 'cursor' ||
    persistedProvider === 'copilot'
      ? persistedProvider
      : 'claude');
  const modelProvider = model
    ? (getProviderForChatModel(model, executionHarness) ??
      getProviderForModel(model))
    : undefined;
  const providerType =
    executionHarness === 'cursor' || executionHarness === 'copilot'
      ? executionHarness
      : (persistedProvider ??
        modelProvider ??
        (executionHarness === 'claude' || executionHarness === 'codex'
          ? executionHarness
          : 'claude'));
  const { clampToLiveApprovalMode } =
    await import('../approvals/live-approval-modes');
  const { resolvePersistedApprovalMode } =
    await import('../lib/approval-mode-resolution');
  const approvalMode = await resolvePersistedApprovalMode(
    delivery.projectId,
    delivery.worktreeId,
    clampToLiveApprovalMode(
      delivery.projectId,
      delivery.worktreeId,
      delivery.chatId,
      tab.approvalMode,
    ),
  );
  const pendingSystemInstructions = tab.pendingSystemInstructions?.map(
    (instruction) => ({ ...instruction }),
  );
  const request: ChatSendMessageRequest = {
    ...persistedOptions,
    projectId: delivery.projectId,
    worktreeId: delivery.worktreeId,
    chatId: delivery.chatId,
    userMessageId: delivery.userMessageId,
    text: delivery.text,
    ...(model ? { model } : {}),
    ...(providerType ? { providerType } : {}),
    executionHarness,
    approvalMode,
    hiddenContext: {
      kind: 'canopy-watcher-event',
      text: delivery.hiddenContextText ?? '',
    },
    ...(delivery.watcherFired
      ? { watcherFired: { ...delivery.watcherFired } }
      : {}),
    ...(delivery.watcherDeliveryId !== undefined
      ? { watcherDeliveryId: delivery.watcherDeliveryId }
      : {}),
    ...(delivery.delegationNoticeBatchId !== undefined
      ? { delegationNoticeBatchId: delivery.delegationNoticeBatchId }
      : {}),
    ...(delivery.botModeOrigins !== undefined
      ? { botModeOrigins: delivery.botModeOrigins }
      : {}),
    ...(pendingSystemInstructions ? { pendingSystemInstructions } : {}),
    ...(isBotProjectId(delivery.projectId)
      ? { assistantMode: 'app-advisor' }
      : {}),
    initiationSource:
      delivery.watcherFired?.kind === 'work-entry-auto-delete'
        ? 'unknown'
        : 'user',
  };

  if (options?.canDeliver && !options.canDeliver()) {
    return 'parent_gone';
  }
  const target = { ...scope, chatId: delivery.chatId };
  (
    await import('@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service')
  )
    .getStoppedTurnResumeService()
    .invalidateForNewTurn(target, delivery.userMessageId);
  if (__CANOPY_E2E__) {
    recordE2eWatcherDelivery(delivery);
    await waitForE2eWatcherDeliveryHold(delivery.chatId);
  }
  if (options?.canDeliver && !options.canDeliver()) {
    return 'parent_gone';
  }
  await chatService.dispatchLocalWorktreeChatMessage(
    request,
    undefined,
    false,
    undefined,
    'watcher-delivery',
  );
  await (
    await import('../lib/usage-limited-chats-registry')
  ).clearUsageLimitedChat(target, { onlyIfDetectedBefore: usageCleanupBefore });
  return 'submitted';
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
      // CAN-10128: under the daemon route a served chat's presence and archive
      // answer come from the core snapshot, never main's recovered store, and
      // its settings are refused before main reconciles anything: the delivery
      // stays pending instead of being dropped as if the chat were gone. A
      // served chat therefore never reaches the delivered or terminal
      // presenter answers. CAN-6995: checked before main's chat state service
      // is asked for, which the flip refuses to build (`daemon_owned`).
      const { routeTaskChatSettingsRead, TaskChatSettingsUnservedError } =
        await import('../project-discovery/runtime-state');
      const route = await routeTaskChatSettingsRead(
        delivery.projectId,
        delivery.worktreeId,
        delivery.chatId,
      );
      if (route.kind === 'missing' || route.kind === 'read_only')
        return 'parent_gone' as const;
      if (route.kind === 'settings_unserved')
        throw new TaskChatSettingsUnservedError();
      const state = (
        await import('./chat-state-service')
      ).getChatStateService();
      return state.runWithScopeActivity(scope, () =>
        deliverWithinScope(delivery, scope, options),
      );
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

  return enqueueGeneratedWatcherMessage(delivery, options);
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
    watcherDeliveryId: delivery.deliveryId,
  });
  if (outcome === 'parent_gone') throw new WatcherDestinationUnavailableError();
  return outcome;
}
