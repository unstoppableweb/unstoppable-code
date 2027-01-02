import { CanopyOperationError } from '@canopy/core-runtime';
import { randomUUID } from 'node:crypto';
import {
  createChatArchiveEffects,
  type ChatArchiveBookkeepingPort,
  type ChatArchiveHostPorts,
  type ChatArchiveTarget,
  type CoreChatArchiveEffects,
} from '@canopy/core-runtime/node/chat/archive-effects';
import { settlePersistedInterruptedMessages } from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import { ChatStateRevisionConflictError } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import { hasPendingInputWork } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  isFreshArchivedStart,
  resumeArchivedChatMutations,
} from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';
import { scopeDiscardsUsedChats } from './chat-host-lifecycle-scopes';
import { launchingDrain } from './chat-turn-launch';
import {
  ChatTurnLaunchAttemptsUnreadableError,
  ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import { workflowScopeKind } from './chat-host-workflow-scopes';

type ArchiveParams = CanopyInstructionParams<'core.chat.archive'>;
type DeleteParams = CanopyInstructionParams<'core.chat.delete'>;
type ArchiveAction = ArchiveParams['action'];
type DeleteAction = DeleteParams['action'];
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type TransactOptions = Parameters<ChatStateV2Repository['transactWith']>[2];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export const DAEMON_CHAT_ARCHIVE_OPERATIONS = [
  'core.chat.archive',
  'core.chat.delete',
] as const;

export type DaemonChatCloseBlockReason =
  | 'delegates'
  | 'background'
  | 'terminal'
  | 'turn'
  | null;

export interface DaemonChatCloseTeardown {
  readonly keepSession: boolean;
  readonly archived: boolean;
}

export interface ChatCloseReceiptKey {
  readonly commandId: string;
  readonly fingerprint: string;
}

export interface DaemonChatArchivePorts {
  readonly beginClose?: (
    callerDeadline?: number,
    destroySession?: (target: ChatArchiveTarget) => Promise<unknown>,
    receipt?: ChatCloseReceiptKey,
  ) => DaemonChatCloseAttempt;
  readonly revokeCommitted?: (
    scope: ScopeKey,
    commandId: string,
    asked?: Set<string>,
  ) => Promise<void>;
  readonly orderRestore?: <T>(restore: () => Promise<T>) => Promise<T>;
  readonly prepareRestore?: (
    target: ChatArchiveTarget,
    callerDeadline?: number,
  ) => Promise<() => Promise<void>>;
  readonly prepareTabCreation?: (
    scope: ScopeKey,
    chatId: string,
  ) => (() => void) | undefined;
  readonly ownerNeedsUpdate?: () => boolean;
  readonly recordChatArchived?: ChatArchiveBookkeepingPort['recordChatArchived'];
  readonly revokeClosedChatSecrets?: (
    target: ChatArchiveTarget,
    cutoffMs?: number,
  ) => Promise<void>;
  readonly chatCloseBlockReason?: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => DaemonChatCloseBlockReason;
  readonly closeHooksAvailable?: () => boolean;
  readonly prepareClose?: (
    scope: ScopeKey,
    chatIds: readonly string[],
    keepSession?: boolean,
  ) => Promise<ReadonlyMap<string, DaemonChatCloseBlockReason>>;
  readonly bindChatOpen?: (
    isOpen: (target: ChatArchiveTarget) => Promise<boolean>,
    applied?: (
      target: ChatArchiveTarget,
      receipt: ChatCloseReceiptKey,
    ) => Promise<boolean | undefined>,
    appliedClose?: (target: ChatArchiveTarget, id: string) => Promise<boolean>,
  ) => void;
  readonly teardownClosedChat?: (
    target: ChatArchiveTarget,
    teardown: DaemonChatCloseTeardown,
  ) => Promise<void>;
}

export type DaemonChatCloseAttempt = Required<
  Pick<
    DaemonChatArchivePorts,
    'prepareClose' | 'chatCloseBlockReason' | 'teardownClosedChat'
  >
> & {
  readonly secretClose?: TransactOptions['secretClose'];
  publishing(targets: readonly ChatArchiveTarget[]): void;
  finish(): void | Promise<void>;
};

export function closeOwnerUpdateRequired(
  action: 'close' | 'restore' | 'connect',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      action === 'connect'
        ? "Couldn't connect while restored chats need secret cleanup. Update the desktop app and try again."
        : `Couldn't ${action} this chat. Update the desktop app and try again.`,
    details: { reason: 'close_owner_update_required' },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export function closedChatTargets(
  action: ArchiveAction | DeleteAction,
): { chatId: string; teardown: DaemonChatCloseTeardown }[] {
  switch (action.type) {
    case 'chat.archive_tab':
      return [
        {
          chatId: action.tabId,
          teardown: {
            keepSession: action.keepSession === true,
            archived: true,
          },
        },
      ];
    case 'chat.close_tab':
      return [
        {
          chatId: action.tabId,
          teardown: { keepSession: false, archived: action.mode === 'archive' },
        },
      ];
    case 'chat.close_tabs':
      return action.targets.map(({ tabId, mode }) => ({
        chatId: tabId,
        teardown: { keepSession: false, archived: mode === 'archive' },
      }));
    default:
      return [];
  }
}

export interface DaemonChatArchiveSkipCounts {
  ledgerHandback: number;
  deferredToolsReloadCancel: number;
  delegateWatcherRemoval: number;
}

export const REASON_CLOSE_ACTIVE_WORK =
  'The chat cannot be closed while it has active, queued, or pending plan work';
export const REASON_CLOSE_WAITING_MESSAGE =
  'A message is waiting to start in this chat. Wait for it to finish, then close the chat.';
export const REASON_CLOSE_BACKGROUND_WORK =
  'Background agents or workflows are still running in this chat. Stop them first.';
export const REASON_DISCARD_NOT_EMPTY =
  'Only a deliberately blank starter can be discarded';
export const REASON_DISCARD_SCOPE =
  'Only sentinel scopes that never archive can discard a used chat';
export const REASON_DUPLICATE_TARGET =
  'A tab can appear only once in a bulk close';

export const DAEMON_CHAT_ARCHIVE_REASONS: readonly string[] = [
  REASON_CLOSE_ACTIVE_WORK,
  REASON_CLOSE_WAITING_MESSAGE,
  REASON_CLOSE_BACKGROUND_WORK,
  REASON_DISCARD_NOT_EMPTY,
  REASON_DISCARD_SCOPE,
  REASON_DUPLICATE_TARGET,
];

export function archiveRevokesSecrets(
  action: ArchiveAction | DeleteAction,
  discards = false,
): boolean {
  const revokes = (mode: string): boolean =>
    mode === 'archive' || (discards && mode === 'discard');
  switch (action.type) {
    case 'chat.archive_tab':
      return true;
    case 'chat.close_tab':
      return revokes(action.mode);
    case 'chat.close_tabs':
      return action.targets.some(({ mode }) => revokes(mode));
    default:
      return false;
  }
}

type NamedId = readonly [id: string, label: string];

export function archiveActionIds(
  action: ArchiveAction | DeleteAction,
): NamedId[] {
  const ids: NamedId[] = [];
  switch (action.type) {
    case 'chat.archive_tab':
      ids.push([action.tabId, 'action.tabId']);
      break;
    case 'chat.restore_archive':
      ids.push([action.archiveEntryId, 'action.archiveEntryId']);
      if (action.targetTabId !== undefined)
        ids.push([action.targetTabId, 'action.targetTabId']);
      break;
    case 'chat.close_tab':
      ids.push([action.tabId, 'action.tabId']);
      if (action.replacementTabId !== undefined)
        ids.push([action.replacementTabId, 'action.replacementTabId']);
      break;
    case 'chat.close_tabs':
      action.targets.forEach(({ tabId }, index) =>
        ids.push([tabId, `action.targets[${String(index)}].tabId`]),
      );
      if (action.replacementTabId !== undefined)
        ids.push([action.replacementTabId, 'action.replacementTabId']);
      break;
  }
  return ids;
}

export interface ArchiveCommitOutcome {
  revision: number;
  outcome:
    | 'applied'
    | 'already_applied'
    | 'conflict'
    | 'not_found'
    | 'rejected';
  reason?: string;
  entityId?: string;
  archivedAt?: string;
}

interface Verdict {
  outcome: ArchiveCommitOutcome['outcome'];
  reason?: string;
  entityId?: string;
}

const ACTIVE_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function isEditableTab(tab: PersistedTab | undefined): boolean {
  return tab !== undefined && tab.kind !== 'file' && tab.readOnly !== true;
}

export function daemonActiveTabCloseSuccessor<
  Tab extends Pick<PersistedTab, 'id' | 'kind' | 'readOnly'>,
>(
  closedActiveTab: Pick<PersistedTab, 'kind'> | undefined,
  remaining: readonly Tab[],
  fallback: Tab | undefined,
  lastActiveEditableChatId: string | undefined,
): Tab | undefined {
  if (closedActiveTab?.kind === 'file') {
    const lastChat = remaining.find(
      (tab) => tab.id === lastActiveEditableChatId,
    );
    if (
      lastChat !== undefined &&
      lastChat.kind !== 'file' &&
      lastChat.readOnly !== true
    )
      return lastChat;
  }
  return fallback;
}

export function daemonIdleChatTurn(): {
  phase: 'idle';
  decisionPending: false;
  catchingUp: false;
  endedTurnIds: string[];
  background: { native: never[]; managed: { live: 0; queued: 0 } };
} {
  return {
    phase: 'idle',
    decisionPending: false,
    catchingUp: false,
    endedTurnIds: [],
    background: { native: [], managed: { live: 0, queued: 0 } },
  };
}

function rememberedEditableTabAfterClose(
  tabs: PersistedTab[],
  activeTabId: string,
  rememberedTabId: string | undefined,
): PersistedTab | undefined {
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  if (isEditableTab(activeTab)) return activeTab;
  const rememberedTab = tabs.find((tab) => tab.id === rememberedTabId);
  if (isEditableTab(rememberedTab)) return rememberedTab;
  return tabs.slice().reverse().find(isEditableTab);
}

export function countTurns(tab: PersistedTab): number {
  if (tab.transcript?.userMessageCount !== undefined)
    return tab.transcript.userMessageCount;
  return tab.messages.filter((message) => message.role === 'user').length;
}

type ChatRuntime = ChatState['runtimeByChatId'][string];

function archiveTurnFence(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  archivedAtMs: number,
): {
  version: 1;
  archiveEpoch: string;
  archivedAtMs: number;
  closedTurnId?: string;
  providerSessionId?: string;
} {
  const turn = runtime?.turn;
  const closedTurnId = turn?.current?.id ?? turn?.lastEnded?.id;
  return {
    version: 1,
    archiveEpoch: randomUUID(),
    archivedAtMs,
    ...(closedTurnId ? { closedTurnId } : {}),
    ...(tab.sdkSessionId ? { providerSessionId: tab.sdkSessionId } : {}),
  };
}

export interface ArchiveCommitContext {
  readonly repository: ChatStateV2Repository;
  readonly scope: ScopeKey;
  readonly commandId: string;
  readonly transact: TransactOptions;
  readonly now: () => number;
  readonly closeBlockReason: NonNullable<
    DaemonChatArchivePorts['chatCloseBlockReason']
  >;
  readonly unconfirmedUnderWay?: (chatId: string) => boolean;
  readonly launching?: (attemptRef: string) => boolean;
  readonly unansweredFrom?: number;
  readonly assertSameTab?: (tabId: string, revision: number) => void;
  readonly replacementTab: (tabId: string, createdAt: string) => PersistedTab;
  readonly assertPairedRestore?: () => Promise<void>;
  readonly assertPairedClose?: () => Promise<void>;
  readonly workflowRestore?: WorkflowRestoreRules;
  readonly keepsActiveTab?: boolean;
}

export interface WorkflowRestoreRules {
  readonly startRevision: number;
  readonly revokeSecrets: (chatIds: readonly string[]) => Promise<void>;
}

function holdsLeftoverAdmission(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  committed: ReadonlySet<string>,
): boolean {
  return (runtime?.queuedMessages ?? []).some(
    (message) =>
      message.admitting === true &&
      !committed.has(message.request.userMessageId) &&
      (!Object.prototype.hasOwnProperty.call(tab, 'messages') ||
        !tab.messages.some(({ id }) => id === message.request.userMessageId)),
  );
}

async function committedLeftoverAdmissions(
  ctx: ArchiveCommitContext,
  chatIds: readonly string[],
  { runtimeByChatId }: ChatState,
): Promise<ReadonlySet<string>> {
  const committed = new Set<string>();

  for (const chatId of chatIds)
    for (const message of runtimeByChatId[chatId]?.queuedMessages ?? [])
      if (
        message.admitting === true &&
        (await ctx.repository.hasMessage(
          ctx.scope,
          chatId,
          message.request.userMessageId,
        ))
      )
        committed.add(message.request.userMessageId);
  return committed;
}

export function holdsUnopenedMessage(
  attempts: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  exceptMessageId?: string,
): boolean {
  try {
    return (
      attempts
        ?.toLedger()
        .records.some(
          (record) =>
            record.chatId === chatId &&
            record.messageId !== exceptMessageId &&
            (record.state === 'admitted' || record.state === 'claimed') &&
            (record.stagedText !== undefined ||
              record.asyncAnswer !== undefined),
        ) === true
    );
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsUnreadableError) return false;
    throw error;
  }
}

export function mayHoldUnopenedMessage(
  attempts: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  exceptMessageId?: string,
): boolean {
  try {
    attempts?.toLedger();
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsUnreadableError) return true;
    throw error;
  }
  return holdsUnopenedMessage(attempts, chatId, exceptMessageId);
}

function holdsUnansweredSend(
  attempts: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  unansweredFrom: number | undefined,
): boolean {
  if (unansweredFrom === undefined) return false;
  try {
    return (
      attempts
        ?.toLedger()
        .records.some(
          (record) =>
            record.chatId === chatId &&
            (record.state === 'admitted' || record.state === 'claimed') &&
            record.admissionGeneration >= unansweredFrom,
        ) === true
    );
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsUnreadableError) return false;
    throw error;
  }
}

function holdsLaunchingDrain(
  ctx: ArchiveCommitContext,
  attempts: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
): boolean {
  const { launching } = ctx;
  if (!launching) return false;
  try {
    return launchingDrain(attempts, chatId, { launching }) !== undefined;
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsUnreadableError) return false;
    throw error;
  }
}

function nextGenerationOf(
  attempts: ChatTurnLaunchAttemptsView,
): number | undefined {
  try {
    return attempts.nextGeneration();
  } catch (error) {
    if (error instanceof ChatTurnLaunchAttemptsUnreadableError)
      return undefined;
    throw error;
  }
}

function closeRefusal(
  ctx: ArchiveCommitContext,
  state: ChatState,
  tab: PersistedTab,
  mode: 'archive' | 'discard_empty' | 'discard',
  committed: ReadonlySet<string>,
  attempts: ChatTurnLaunchAttemptsView | undefined,
): string | null {
  const runtime = state.runtimeByChatId[tab.id];
  const blockReason = ctx.closeBlockReason(
    ctx.scope.projectId,
    ctx.scope.worktreeId,
    tab.id,
  );
  const hasOtherActiveWork =
    ctx.unconfirmedUnderWay?.(tab.id) === true ||
    (runtime !== undefined && ACTIVE_RUNTIME_STATUSES.has(runtime.status)) ||
    hasPendingInputWork(tab.inputDelivery) ||
    (runtime?.queuedMessageIds.length ?? 0) > 0 ||
    runtime?.queuedMessages?.some(({ dispatching }) => dispatching === true) ===
      true ||
    holdsLeftoverAdmission(tab, runtime, committed) ||
    holdsLaunchingDrain(ctx, attempts, tab.id) ||
    tab.pendingPlanExit !== undefined;
  if (hasOtherActiveWork || blockReason !== null)
    return blockReason === 'background'
      ? REASON_CLOSE_BACKGROUND_WORK
      : REASON_CLOSE_ACTIVE_WORK;
  if (
    holdsUnopenedMessage(attempts, tab.id) ||
    holdsUnansweredSend(attempts, tab.id, ctx.unansweredFrom)
  )
    return REASON_CLOSE_WAITING_MESSAGE;
  if (mode === 'discard_empty') {
    const count = Object.prototype.hasOwnProperty.call(tab, 'messages')
      ? tab.messages.length
      : (tab.transcript?.messageCount ?? tab.transcript?.committedMessageCount);
    if (count === undefined || count > 0) return REASON_DISCARD_NOT_EMPTY;
  }
  if (mode === 'discard' && !scopeDiscardsUsedChats(ctx.scope.projectId))
    return REASON_DISCARD_SCOPE;
  return null;
}

export async function prepareChatClose(
  ctx: ArchiveCommitContext,
  action: DeleteAction | Extract<ArchiveAction, { type: 'chat.archive_tab' }>,
  prepare: DaemonChatArchivePorts['prepareClose'],
): Promise<ArchiveCommitOutcome> {
  const watch = ctx.repository.watchRemovedTabs(ctx.scope);
  try {
    return await prepareWatchedClose(ctx, action, prepare, (tabId) =>
      watch.removed(tabId),
    );
  } finally {
    watch.stop();
  }
}

async function prepareWatchedClose(
  ctx: ArchiveCommitContext,
  action: DeleteAction | Extract<ArchiveAction, { type: 'chat.archive_tab' }>,
  prepare: DaemonChatArchivePorts['prepareClose'],
  removed: (tabId: string) => boolean,
): Promise<ArchiveCommitOutcome> {
  const targets =
    action.type === 'chat.close_tabs'
      ? action.targets
      : [
          {
            tabId: action.tabId,
            mode:
              action.type === 'chat.archive_tab'
                ? ('archive' as const)
                : action.mode,
          },
        ];
  const ids = targets.map(({ tabId }) => tabId);
  const state = await ctx.repository.getState(ctx.scope);
  const committed = await committedLeftoverAdmissions(ctx, ids, state);
  const attempts = new ChatTurnLaunchAttemptsView(
    await ctx.repository.getTurnLaunchAttempts(ctx.scope),
    0,
  );
  const revision = state.tabsFile.revision ?? 0;
  if (new Set(ids).size !== ids.length)
    return { revision, outcome: 'rejected', reason: REASON_DUPLICATE_TARGET };
  const tabs = new Map(state.tabsFile.tabs.map((tab) => [tab.id, tab]));
  for (const { tabId, mode } of targets) {
    const tab = tabs.get(tabId);
    if (!tab)
      return {
        revision,
        outcome: 'not_found',
        ...(action.type === 'chat.close_tabs' && { entityId: tabId }),
      };
    const reason = closeRefusal(ctx, state, tab, mode, committed, attempts);
    if (reason) return { revision, outcome: 'rejected', reason };
  }
  const replacementId =
    action.type === 'chat.archive_tab' ? undefined : action.replacementTabId;
  if (
    replacementId &&
    ids.length === state.tabsFile.tabs.length &&
    (await ctx.repository.hasRemovedTab(ctx.scope, replacementId))
  )
    return { revision, outcome: 'rejected' };
  await ctx.assertPairedClose?.();
  const unansweredFrom = nextGenerationOf(attempts);
  const blocked = await prepare?.(
    ctx.scope,
    ids,
    action.type === 'chat.archive_tab' && action.keepSession === true,
  );
  const prepared: ArchiveCommitContext = {
    ...ctx,
    assertSameTab: (tabId, current) => {
      if (removed(tabId))
        throw new ChatStateRevisionConflictError(revision, current);
    },
    ...(unansweredFrom !== undefined && { unansweredFrom }),
    closeBlockReason: (projectId, worktreeId, chatId) =>
      blocked?.get(chatId) ??
      ctx.closeBlockReason(projectId, worktreeId, chatId),
  };
  return action.type === 'chat.close_tabs'
    ? commitCloseTabs(prepared, action, committed)
    : commitCloseTab(prepared, action, committed);
}

function withoutAutoArchive(tab: PersistedTab): PersistedTab {
  const unmarked = { ...tab };
  delete unmarked.autoArchive;
  delete unmarked.autoArchiveTurnId;
  return unmarked;
}

export function reopenAutoArchivedChat(
  current: ChatState,
  chatId: string,
  start: { readonly id: string; readonly startedAtMs: number },
):
  | {
      readonly state: ChatState;
      readonly mutations: ChatMutation[];
      readonly keepClosed: ChatMutation[];
    }
  | undefined {
  const { tabsFile, archivesFile, runtimeByChatId } = current;
  if (tabsFile.tabs.some(({ id }) => id === chatId)) return undefined;
  const entry = archivesFile.archived.find(({ tab }) => tab.id === chatId);
  if (
    !entry ||
    !isFreshArchivedStart(entry, {
      current: { ...start, origin: 'autonomous', pauses: [] },
    })
  )
    return undefined;
  return {
    state: {
      ...current,
      tabsFile: { ...tabsFile, tabs: [...tabsFile.tabs, entry.tab] },
      runtimeByChatId: {
        ...runtimeByChatId,
        [chatId]: {
          status: 'idle',
          queuedMessageIds: [],
          turn: daemonIdleChatTurn(),
        },
      },
    },
    mutations: resumeArchivedChatMutations(entry),
    keepClosed: [
      {
        type: 'archive.upserted',
        entry: { ...entry, tab: withoutAutoArchive(entry.tab) },
      },
    ],
  };
}

function archiveEntry(
  state: ChatState,
  closedTab: PersistedTab,
  archivedAt: number,
  { unread, byHand }: { readonly unread: boolean; readonly byHand: boolean },
): ChatMutation {
  const tab = byHand ? withoutAutoArchive(closedTab) : closedTab;
  const runtime = state.runtimeByChatId[tab.id];
  const messages = settlePersistedInterruptedMessages(
    tab.messages,
    archivedAt,
    runtime,
  );
  const finalizedTab = messages === tab.messages ? tab : { ...tab, messages };
  return {
    type: 'archive.upserted',
    entry: {
      tab: finalizedTab,
      archivedAt: new Date(archivedAt).toISOString(),
      turnFence: archiveTurnFence(finalizedTab, runtime, archivedAt),
      turnCount: countTurns(finalizedTab),
      ...(unread ? { unread: true } : {}),
    },
  };
}

function successorMutations(
  ctx: ArchiveCommitContext,
  state: ChatState,
  closed: ReadonlySet<string>,
  replacementTabId: string | undefined,
  archivedUnread: boolean,
  fallbackIndex: (remaining: PersistedTab[]) => PersistedTab | undefined,
): ChatMutation[] {
  if (replacementTabId && closed.size === state.tabsFile.tabs.length) {
    const replacement = ctx.replacementTab(
      replacementTabId,
      new Date(ctx.now()).toISOString(),
    );
    return [
      { type: 'tab.created', tab: replacement },
      { type: 'tab.active_changed', activeTabId: replacement.id },
    ];
  }
  if (!closed.has(state.tabsFile.activeTabId)) return [];
  const remaining = state.tabsFile.tabs.filter(({ id }) => !closed.has(id));
  const successor = daemonActiveTabCloseSuccessor(
    state.tabsFile.tabs.find(({ id }) => id === state.tabsFile.activeTabId),
    remaining,
    fallbackIndex(remaining),
    state.tabsFile.lastActiveEditableChatId,
  );
  if (!successor) return [];
  const remembered = rememberedEditableTabAfterClose(
    remaining,
    successor.id,
    state.tabsFile.lastActiveEditableChatId,
  );
  return [
    {
      type: 'tab.active_changed',
      activeTabId: successor.id,
      ...(remembered ? { lastActiveEditableChatId: remembered.id } : {}),
    },
    ...(successor.kind !== 'file' && !archivedUnread
      ? [
          {
            type: 'tab.metadata_patched' as const,
            tabId: successor.id,
            patch: { unread: false, attentionDismissedAt: ctx.now() },
          },
        ]
      : []),
  ];
}

async function commitCloseTab(
  ctx: ArchiveCommitContext,
  action: Extract<
    ArchiveAction | DeleteAction,
    { type: 'chat.archive_tab' } | { type: 'chat.close_tab' }
  >,
  committed: ReadonlySet<string>,
): Promise<ArchiveCommitOutcome> {
  const tabId = action.tabId;
  const mode = action.type === 'chat.archive_tab' ? 'archive' : action.mode;
  const archivedUnread =
    action.type === 'chat.archive_tab' && action.unread === true;
  const byHand = !(
    action.type === 'chat.archive_tab' && action.keepSession === true
  );
  const archivedAt = mode === 'archive' ? ctx.now() : undefined;
  const archivedAtIso =
    archivedAt === undefined ? undefined : new Date(archivedAt).toISOString();
  const verdict: Verdict = { outcome: 'applied' };
  const { assertPairedClose } = ctx;
  const commit = await ctx.repository.transactWith(
    ctx.scope,
    async (state, revision, context) => {
      verdict.outcome = 'applied';
      verdict.reason = undefined;
      const tab = state.tabsFile.tabs.find(({ id }) => id === tabId);
      if (!tab) {
        verdict.outcome = 'not_found';
        return [];
      }
      ctx.assertSameTab?.(tab.id, revision);
      const refusal = closeRefusal(
        ctx,
        state,
        tab,
        mode,
        committed,
        context.turnLaunchAttempts,
      );
      if (refusal !== null) {
        verdict.outcome = 'rejected';
        verdict.reason = refusal;
        return [];
      }
      await assertPairedClose?.();
      if (
        action.type === 'chat.close_tab' &&
        action.replacementTabId &&
        state.tabsFile.tabs.length === 1 &&
        context.hasRemovedTab(action.replacementTabId)
      ) {
        verdict.outcome = 'rejected';
        return [];
      }
      return [
        { type: 'tab.removed', tabId },
        ...(archivedAt === undefined
          ? []
          : [
              archiveEntry(state, tab, archivedAt, {
                unread: archivedUnread,
                byHand,
              }),
            ]),
        ...successorMutations(
          ctx,
          state,
          new Set([tabId]),
          action.type === 'chat.close_tab'
            ? action.replacementTabId
            : undefined,
          archivedUnread,
          (remaining) => remaining[remaining.length - 1],
        ),
      ];
    },
    {
      ...ctx.transact,
      commandResult: {
        ...ctx.transact.commandResult,
        commandId: ctx.commandId,
        outcome: 'applied',
        entityId: tabId,
        ...(archivedAtIso ? { archivedAt: archivedAtIso } : {}),
      },
      chatIds: [tabId],
      ...(assertPairedClose && { preparePublish: assertPairedClose }),
    },
  );
  const settled =
    !commit.applied && verdict.outcome === 'applied'
      ? 'already_applied'
      : verdict.outcome;
  return {
    revision: commit.revision,
    outcome: settled,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    ...(settled === 'applied' ? { entityId: tabId } : {}),
    ...(settled === 'applied' && archivedAtIso
      ? { archivedAt: archivedAtIso }
      : {}),
  };
}

async function commitCloseTabs(
  ctx: ArchiveCommitContext,
  action: Extract<DeleteAction, { type: 'chat.close_tabs' }>,
  committed: ReadonlySet<string>,
): Promise<ArchiveCommitOutcome> {
  const archivedAt = ctx.now();
  const archivedAtIso = action.targets.some(({ mode }) => mode === 'archive')
    ? new Date(archivedAt).toISOString()
    : undefined;
  const verdict: Verdict = {
    outcome: 'applied',
    entityId: action.targets[0]?.tabId,
  };
  const { assertPairedClose } = ctx;
  const commit = await ctx.repository.transactWith(
    ctx.scope,
    async (state, revision, context) => {
      verdict.outcome = 'applied';
      verdict.reason = undefined;
      verdict.entityId = action.targets[0]?.tabId;
      const closed = new Set<string>();
      const mutations: ChatMutation[] = [];
      for (const target of action.targets) {
        if (closed.has(target.tabId)) {
          verdict.outcome = 'rejected';
          verdict.reason = REASON_DUPLICATE_TARGET;
          verdict.entityId = undefined;
          return [];
        }
        closed.add(target.tabId);
        const tab = state.tabsFile.tabs.find(({ id }) => id === target.tabId);
        if (!tab) {
          verdict.outcome = 'not_found';
          verdict.entityId = target.tabId;
          return [];
        }
        ctx.assertSameTab?.(tab.id, revision);
        const refusal = closeRefusal(
          ctx,
          state,
          tab,
          target.mode,
          committed,
          context.turnLaunchAttempts,
        );
        if (refusal !== null) {
          verdict.outcome = 'rejected';
          verdict.reason = refusal;
          verdict.entityId = target.tabId;
          return [];
        }
        mutations.push({ type: 'tab.removed', tabId: target.tabId });
        if (target.mode === 'archive')
          mutations.push(
            archiveEntry(state, tab, archivedAt, {
              unread: false,
              byHand: true,
            }),
          );
      }
      await assertPairedClose?.();
      if (
        action.replacementTabId &&
        closed.size === state.tabsFile.tabs.length &&
        context.hasRemovedTab(action.replacementTabId)
      ) {
        verdict.outcome = 'rejected';
        return [];
      }
      const previousActiveIndex = state.tabsFile.tabs.findIndex(
        ({ id }) => id === state.tabsFile.activeTabId,
      );
      mutations.push(
        ...successorMutations(
          ctx,
          state,
          closed,
          action.replacementTabId,
          false,
          (remaining) =>
            remaining[Math.min(previousActiveIndex, remaining.length - 1)],
        ),
      );
      return mutations;
    },
    {
      ...ctx.transact,
      commandResult: {
        ...ctx.transact.commandResult,
        commandId: ctx.commandId,
        outcome: 'applied',
        ...(action.targets[0]?.tabId
          ? { entityId: action.targets[0].tabId }
          : {}),
        ...(archivedAtIso ? { archivedAt: archivedAtIso } : {}),
      },
      chatIds: action.targets.map(({ tabId }) => tabId),
      ...(assertPairedClose && { preparePublish: assertPairedClose }),
    },
  );
  const settled =
    !commit.applied && verdict.outcome === 'applied'
      ? 'already_applied'
      : verdict.outcome;
  const settledEntity = verdict.entityId;
  return {
    revision: commit.revision,
    outcome: settled,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    ...(settledEntity ? { entityId: settledEntity } : {}),
    ...(settled === 'applied' && archivedAtIso
      ? { archivedAt: archivedAtIso }
      : {}),
  };
}

export async function commitRestoreArchive(
  ctx: ArchiveCommitContext,
  action: Extract<ArchiveAction, { type: 'chat.restore_archive' }>,
  checkOwner?: () => Promise<void>,
): Promise<ArchiveCommitOutcome> {
  const targetTabId = action.targetTabId ?? action.archiveEntryId;
  const verdict: Verdict = { outcome: 'applied' };
  const { assertPairedRestore } = ctx;
  const workflow = ctx.workflowRestore;
  const commit = await ctx.repository.transactWith(
    ctx.scope,
    async (current, _revision, context) => {
      verdict.outcome = 'applied';
      const entry = current.archivesFile.archived.find(
        ({ tab }) => tab.id === action.archiveEntryId,
      );
      if (!entry) {
        verdict.outcome = current.tabsFile.tabs.some(
          ({ id }) => id === targetTabId,
        )
          ? 'already_applied'
          : 'not_found';
        return [];
      }
      if (current.tabsFile.tabs.some(({ id }) => id === targetTabId)) {
        verdict.outcome = 'conflict';
        return [];
      }
      await checkOwner?.();
      await assertPairedRestore?.();
      if (workflow)
        await workflow.revokeSecrets([
          targetTabId,
          ...(targetTabId !== entry.tab.id &&
          !current.tabsFile.tabs.some(({ id }) => id === entry.tab.id)
            ? [entry.tab.id]
            : []),
        ]);
      const {
        autoArchive: _autoArchive,
        autoArchiveTurnId: _autoArchiveTurnId,
        role: _role,
        ...restoredTab
      } = entry.tab;
      void _autoArchive;
      void _autoArchiveTurnId;
      void _role;
      const keepsActive =
        (ctx.keepsActiveTab === true ||
          (workflow !== undefined &&
            context.activeTabRevision > workflow.startRevision)) &&
        current.tabsFile.tabs.some(
          ({ id }) => id === current.tabsFile.activeTabId,
        );
      return [
        {
          type: 'archive.removed',
          archiveEntryId: entry.tab.id,
          chatId: entry.tab.id,
        },
        {
          type: 'tab.created',
          tab: { ...restoredTab, id: targetTabId },
          ...(targetTabId !== entry.tab.id
            ? { transcriptSourceChatId: entry.tab.id }
            : {}),
        },
        {
          type: 'runtime.patched',
          chatId: targetTabId,
          runtime: {
            status: 'idle',
            queuedMessageIds: [],
            turn: daemonIdleChatTurn(),
          },
        },
        ...(keepsActive
          ? []
          : [
              {
                type: 'tab.active_changed' as const,
                activeTabId: targetTabId,
              },
            ]),
      ];
    },
    {
      ...ctx.transact,
      ...(workflow && { requireDurableState: true }),
      commandResult: {
        ...ctx.transact.commandResult,
        commandId: ctx.commandId,
        outcome: 'applied',
        entityId: targetTabId,
      },
      chatIds: [action.archiveEntryId],
      fullTranscript: targetTabId !== action.archiveEntryId,
      ...(assertPairedRestore && { preparePublish: assertPairedRestore }),
    },
  );
  let settled = verdict.outcome;
  if (!commit.applied && settled === 'applied') settled = 'already_applied';
  return { revision: commit.revision, outcome: settled, entityId: targetTabId };
}

export function createDaemonChatArchiveEffects(
  ports: DaemonChatArchivePorts,
  logError: (message: string, error: unknown) => void,
): {
  effects: CoreChatArchiveEffects;
  host: ChatArchiveHostPorts;
  skipped: Readonly<DaemonChatArchiveSkipCounts>;
} {
  const skipped: DaemonChatArchiveSkipCounts = {
    ledgerHandback: 0,
    deferredToolsReloadCancel: 0,
    delegateWatcherRemoval: 0,
  };
  const bookkeeping: ChatArchiveBookkeepingPort = {
    recordChatArchived:
      ports.recordChatArchived ??
      (() => {
        skipped.ledgerHandback += 1;
      }),
    cancelArchivedChatDeferredToolsReload: () => {
      skipped.deferredToolsReloadCancel += 1;
    },
    removeArchivedChatDelegateWatchers: () => {
      skipped.delegateWatcherRemoval += 1;
    },
    recordChatRestored: () => undefined,
  };
  const revoke = ports.revokeClosedChatSecrets;
  return {
    effects: createChatArchiveEffects({
      loadBookkeeping: () => Promise.resolve(bookkeeping),
      logError,
    }),
    host: {
      isWorkflowChatScope: (projectId, worktreeId) =>
        workflowScopeKind({ projectId, worktreeId }) !== null,
      revokeClosedChatSecrets: async (target): Promise<void> => {
        if (ports.revokeCommitted) return;
        if (!revoke) {
          logError(
            '[core.chat.archive] No secret revocation is composed for ' +
              target.worktreeId +
              '/' +
              target.chatId,
            new Error('secret_revocation_unavailable'),
          );
          return;
        }
        try {
          await revoke(target);
        } catch (error) {
          logError(
            "[core.chat.archive] Couldn't delete a closed chat's secrets for " +
              target.worktreeId +
              '/' +
              target.chatId,
            error,
          );
        }
      },
      logError,
    },
    skipped,
  };
}
