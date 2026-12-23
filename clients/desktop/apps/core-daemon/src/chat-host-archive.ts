import { randomUUID } from 'node:crypto';
import {
  createChatArchiveEffects,
  type ChatArchiveBookkeepingPort,
  type ChatArchiveHostPorts,
  type ChatArchiveTarget,
  type CoreChatArchiveEffects,
} from '@canopy/core-runtime/node/chat/archive-effects';
import { settlePersistedInterruptedMessages } from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import { hasPendingInputWork } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';

/**
 * The daemon side of `core.chat.archive` and `core.chat.delete` (CAN-9199
 * S23): which fields and actions it serves, the commits (the desktop
 * `ChatStateService`'s `closeTab`, `closeTabs` and `commitArchiveRestore`
 * for a non-workflow scope), and the archive bookkeeping ports
 * `withChatArchiveEffects` runs after a commit, as desktop does.
 *
 * Archive effect ports in the daemon:
 * - Ledger handback: the owner submits the keyed session-end transition
 *   through main's Ledger connection. Only a bare host skips it.
 * - Search index (`recordChatArchived`, `recordChatRestored`): served by the
 *   daemon chat search engine, which projects every committed repository
 *   change (`indexCommit`), archive and restore included.
 * - Deferred-tools reload cancel and delegate watcher removal run in
 *   main's teardown hook on a fresh manual archive only.
 * - Workflow scope check: every workflow scope is refused before this runs,
 *   so no served scope is a workflow's.
 * - Close hooks (CAN-9908): agent secrets, delegation and background-work
 *   state and provider sessions live in Electron main. The production daemon
 *   composes them over its owner channel (chat-host-close-hooks.ts): it reads
 *   main's close-blocking work before a close commits, revokes each closed
 *   chat's secrets and tears down its session after, and refuses every close
 *   while no owner serves them. Without those ports (tests, a bare host):
 * - Secret revocation: the daemon composes no revocation by default. A close that archives a chat
 *   (`chat.archive_tab`, a close in mode `archive`) must revoke its secrets
 *   and so refuses `capability_unavailable` with
 *   `details.reason: 'secret_revocation_unavailable'` before any I/O unless
 *   the host passes `revokeClosedChatSecrets`. Restores never revoke outside
 *   workflow scopes, a `discard_empty` close removes a chat with no messages
 *   and so no secrets (desktop revokes none either), and a `discard` close
 *   outside the sentinel scopes is always rejected.
 * - Session teardown after a close (held sends, live sessions): nothing to
 *   tear down, as the daemon hosts no provider sessions.
 */

type ArchiveParams = CanopyInstructionParams<'core.chat.archive'>;
type DeleteParams = CanopyInstructionParams<'core.chat.delete'>;
type ArchiveAction = ArchiveParams['action'];
type DeleteAction = DeleteParams['action'];
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type TransactOptions = Parameters<ChatStateV2Repository['transactWith']>[2];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

/** The archive and delete instructions the lifecycle module registers, sorted. */
export const DAEMON_CHAT_ARCHIVE_OPERATIONS = [
  'core.chat.archive',
  'core.chat.delete',
] as const;

/**
 * Close-blocking live work, as Electron main's close-block checker:
 * core-runtime's `chatCloseBlockReason` plus a running Claude terminal
 * automation turn (`terminal`).
 */
export type DaemonChatCloseBlockReason =
  | 'delegates'
  | 'background'
  | 'terminal'
  | null;

/** A closed chat's host session teardown: auto-archive keeps it (CAN-9908). */
export interface DaemonChatCloseTeardown {
  readonly keepSession: boolean;
  /** The close kept an archive entry (not a discard). */
  readonly archived: boolean;
}

/** The host ports the archive commits and bookkeeping run over. */
export interface DaemonChatArchivePorts {
  /** Runs after the archive effects check the receipt against committed state. */
  readonly recordChatArchived?: ChatArchiveBookkeepingPort['recordChatArchived'];
  /**
   * Durably deletes a closed chat's agent secrets; rejects when it could
   * not. Absent while agent secrets live in Electron main's vault, and then
   * a close that archives a chat refuses before any I/O.
   */
  readonly revokeClosedChatSecrets?: (
    target: ChatArchiveTarget,
  ) => Promise<void>;
  /**
   * Live close-blocking work this process runs for a chat. The daemon hosts
   * no provider sessions or delegates, so by default there is none; the
   * durable runtime, queue, input and plan checks always run.
   */
  readonly chatCloseBlockReason?: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => DaemonChatCloseBlockReason;
  /**
   * CAN-9908: whether the close hooks that live in Electron main can run
   * now. When it answers false every close (not a restore) refuses
   * `capability_unavailable` before any I/O, so no client closes a chat
   * without its close-block check, secret revocation and teardown.
   */
  readonly closeHooksAvailable?: () => boolean;
  /**
   * CAN-9908: Electron main's live close-blocking work for the chats a close
   * names, by chat id (absent: none). When no chat blocks, manual closes
   * also fence delegation scopes. A failed prepare prevents the commit.
   */
  readonly prepareClose?: (
    scope: ScopeKey,
    chatIds: readonly string[],
    keepSession?: boolean,
  ) => Promise<ReadonlyMap<string, DaemonChatCloseBlockReason>>;
  /**
   * CAN-9908: the chat host binds its open-chat check here once, so a
   * deferred secret revocation is never run for a chat open again.
   */
  readonly bindChatOpen?: (
    isOpen: (target: ChatArchiveTarget) => Promise<boolean>,
  ) => void;
  /** CAN-9908: tears down a closed chat's host session. Never throws. */
  readonly teardownClosedChat?: (
    target: ChatArchiveTarget,
    teardown: DaemonChatCloseTeardown,
  ) => Promise<void>;
}

/** The tab ids a close action closes, each with its teardown (CAN-9908). */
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

/** Bookkeeping steps the daemon skipped as typed no-ops, by step. */
export interface DaemonChatArchiveSkipCounts {
  ledgerHandback: number;
  deferredToolsReloadCancel: number;
  delegateWatcherRemoval: number;
}

/** The fixed reasons archive and delete answer, as the desktop core. */
export const REASON_CLOSE_ACTIVE_WORK =
  'The chat cannot be closed while it has active, queued, or pending plan work';
/** core-runtime's `BACKGROUND_WORK_CHAT_REFUSAL`; the S23 golden pins them equal. */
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
  REASON_CLOSE_BACKGROUND_WORK,
  REASON_DISCARD_NOT_EMPTY,
  REASON_DISCARD_SCOPE,
  REASON_DUPLICATE_TARGET,
];

/** Whether a command closes a chat into the archive, which revokes its secrets. */
export function archiveRevokesSecrets(
  action: ArchiveAction | DeleteAction,
): boolean {
  switch (action.type) {
    case 'chat.archive_tab':
      return true;
    case 'chat.close_tab':
      return action.mode === 'archive';
    case 'chat.close_tabs':
      return action.targets.some(({ mode }) => mode === 'archive');
    default:
      return false;
  }
}

/** One id an action names, with its field path for the refusal message. */
type NamedId = readonly [id: string, label: string];

/** The tab ids an archive or delete action names, for id checks before I/O. */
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

/** A commit's answer before the lifecycle module adds the command id. */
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

/**
 * A commit's verdict, set inside the transaction callback. A declared-type
 * holder, so the reads after the commit see every outcome the callback can
 * set.
 */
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

/**
 * agent-transcript's `activeTabCloseSuccessor` (which the daemon may not
 * import; the S23 golden pins the two equal): closing an active file returns
 * to the chat last in use when it is still open, otherwise `fallback`.
 */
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

/**
 * agent-transcript's `serializeChatTurnState(initialChatTurnState())`, the
 * idle turn a restored chat starts with; the S23 golden pins the two equal.
 */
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

/** The desktop's `rememberedEditableTabAfterClose`. */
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

/** The desktop's `countTurns`; the workflow Library archive uses it too. */
export function countTurns(tab: PersistedTab): number {
  if (tab.transcript?.userMessageCount !== undefined)
    return tab.transcript.userMessageCount;
  return tab.messages.filter((message) => message.role === 'user').length;
}

type ChatRuntime = ChatState['runtimeByChatId'][string];

/**
 * The desktop's `archiveTurnFence` over the durable turn: the daemon hosts
 * no live turn handoff, so the persisted runtime turn is the only one.
 */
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
  /** The lifecycle module's transaction options (source, receipt, revision). */
  readonly transact: TransactOptions;
  readonly now: () => number;
  readonly closeBlockReason: NonNullable<
    DaemonChatArchivePorts['chatCloseBlockReason']
  >;
  /** A validated replacement chat, as `core.chat.create` builds one. */
  readonly replacementTab: (tabId: string, createdAt: string) => PersistedTab;
}

/**
 * CAN-9199 CQ-2a: an `admitting` row an earlier writer left at a quit and
 * whose message is not in the transcript. The daemon queue recovers it as a
 * queued prompt, so it is pending work even with no durable queue id; a
 * close that archived it would lose the user's message.
 */
function holdsLeftoverAdmission(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  committed: ReadonlySet<string>,
): boolean {
  return (runtime?.queuedMessages ?? []).some(
    (message) =>
      message.admitting === true &&
      !committed.has(message.request.userMessageId) &&
      // Preflight has metadata only. In the transaction, the selected
      // page can also prove an admission completed after the lookup.
      (!Object.prototype.hasOwnProperty.call(tab, 'messages') ||
        !tab.messages.some(({ id }) => id === message.request.userMessageId)),
  );
}

/**
 * The leftover admissions of these chats whose message the transcript holds
 * anywhere, beyond the page a close transaction loads: they hold no prompt,
 * so they never block a close.
 */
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

/** Why a close target refuses inside the transaction, or null. */
function closeRefusal(
  ctx: ArchiveCommitContext,
  state: ChatState,
  tab: PersistedTab,
  mode: 'archive' | 'discard_empty' | 'discard',
  committed: ReadonlySet<string>,
): string | null {
  const runtime = state.runtimeByChatId[tab.id];
  const blockReason = ctx.closeBlockReason(
    ctx.scope.projectId,
    ctx.scope.worktreeId,
    tab.id,
  );
  const hasOtherActiveWork =
    (runtime !== undefined && ACTIVE_RUNTIME_STATUSES.has(runtime.status)) ||
    hasPendingInputWork(tab.inputDelivery) ||
    (runtime?.queuedMessageIds.length ?? 0) > 0 ||
    holdsLeftoverAdmission(tab, runtime, committed) ||
    tab.pendingPlanExit !== undefined;
  if (hasOtherActiveWork || blockReason !== null)
    return blockReason === 'background'
      ? REASON_CLOSE_BACKGROUND_WORK
      : REASON_CLOSE_ACTIVE_WORK;
  if (mode === 'discard_empty') {
    // The preflight uses index counts. Always recheck the selected
    // transcript inside the transaction before discarding anything.
    const count = Object.prototype.hasOwnProperty.call(tab, 'messages')
      ? tab.messages.length
      : (tab.transcript?.messageCount ?? tab.transcript?.committedMessageCount);
    if (count === undefined || count > 0) return REASON_DISCARD_NOT_EMPTY;
  }
  // Served scopes are never the plan-explore, code-review or pipeline editor
  // sentinels (their surfaces refuse first), so a used chat never discards.
  if (mode === 'discard') return REASON_DISCARD_SCOPE;
  return null;
}

/**
 * Reject invalid or busy batches before asking main to close delegation
 * scopes. The owner can call back into the daemon, so never wait for it under
 * the repository lock. Both commits recheck the targets inside the transaction.
 */
export async function prepareChatClose(
  ctx: ArchiveCommitContext,
  action: DeleteAction | Extract<ArchiveAction, { type: 'chat.archive_tab' }>,
  prepare: DaemonChatArchivePorts['prepareClose'],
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
    const reason = closeRefusal(ctx, state, tab, mode, committed);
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
  const blocked = await prepare?.(
    ctx.scope,
    ids,
    action.type === 'chat.archive_tab' && action.keepSession === true,
  );
  const prepared: ArchiveCommitContext = {
    ...ctx,
    closeBlockReason: (projectId, worktreeId, chatId) =>
      blocked?.get(chatId) ??
      ctx.closeBlockReason(projectId, worktreeId, chatId),
  };
  return action.type === 'chat.close_tabs'
    ? commitCloseTabs(prepared, action, committed)
    : commitCloseTab(prepared, action, committed);
}

/** The archive entry a close writes, as the desktop's. */
function archiveEntry(
  state: ChatState,
  tab: PersistedTab,
  archivedAt: number,
  unread: boolean,
): ChatMutation {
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

/** The active-tab mutations after closing `closed` tabs, as the desktop's. */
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
    // An unread archive (auto-archive) has no evidence anyone saw the chat,
    // so neither is its successor marked seen (CAN-6014).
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

/**
 * `chat.archive_tab` and `chat.close_tab`: the desktop's `closeTab` for a
 * non-workflow scope, in one transaction.
 */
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
  const archivedAt = mode === 'archive' ? ctx.now() : undefined;
  const archivedAtIso =
    archivedAt === undefined ? undefined : new Date(archivedAt).toISOString();
  const verdict: Verdict = { outcome: 'applied' };
  const commit = await ctx.repository.transactWith(
    ctx.scope,
    (state, _revision, context) => {
      verdict.outcome = 'applied';
      verdict.reason = undefined;
      const tab = state.tabsFile.tabs.find(({ id }) => id === tabId);
      if (!tab) {
        verdict.outcome = 'not_found';
        return [];
      }
      const refusal = closeRefusal(ctx, state, tab, mode, committed);
      if (refusal !== null) {
        verdict.outcome = 'rejected';
        verdict.reason = refusal;
        return [];
      }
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
          : [archiveEntry(state, tab, archivedAt, archivedUnread)]),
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
    },
  );
  const settled = verdict.outcome;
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

/** `chat.close_tabs`: the desktop's `closeTabs` for a non-workflow scope. */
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
  const commit = await ctx.repository.transactWith(
    ctx.scope,
    (state, _revision, context) => {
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
        const refusal = closeRefusal(ctx, state, tab, target.mode, committed);
        if (refusal !== null) {
          verdict.outcome = 'rejected';
          verdict.reason = refusal;
          verdict.entityId = target.tabId;
          return [];
        }
        mutations.push({ type: 'tab.removed', tabId: target.tabId });
        if (target.mode === 'archive')
          mutations.push(archiveEntry(state, tab, archivedAt, false));
      }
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
    },
  );
  const settled = verdict.outcome;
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

/**
 * `chat.restore_archive`: the desktop's `commitArchiveRestore` for a
 * non-workflow scope. The daemon holds no live turn handoff to invalidate.
 */
export async function commitRestoreArchive(
  ctx: ArchiveCommitContext,
  action: Extract<ArchiveAction, { type: 'chat.restore_archive' }>,
): Promise<ArchiveCommitOutcome> {
  const targetTabId = action.targetTabId ?? action.archiveEntryId;
  const verdict: Verdict = { outcome: 'applied' };
  const commit = await ctx.repository.transactWith(
    ctx.scope,
    (current) => {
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
      const {
        autoArchive: _autoArchive,
        autoArchiveTurnId: _autoArchiveTurnId,
        role: _role,
        ...restoredTab
      } = entry.tab;
      void _autoArchive;
      void _autoArchiveTurnId;
      void _role;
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
        { type: 'tab.active_changed', activeTabId: targetTabId },
      ];
    },
    {
      ...ctx.transact,
      commandResult: {
        ...ctx.transact.commandResult,
        commandId: ctx.commandId,
        outcome: 'applied',
        entityId: targetTabId,
      },
      chatIds: [action.archiveEntryId],
      fullTranscript: targetTabId !== action.archiveEntryId,
    },
  );
  let settled = verdict.outcome;
  if (!commit.applied && settled === 'applied') settled = 'already_applied';
  return { revision: commit.revision, outcome: settled, entityId: targetTabId };
}

/**
 * The daemon's archive bookkeeping: core-runtime's effects over the daemon's
 * steps, and the host ports `withChatArchiveEffects` checks. `skipped`
 * counts the steps the daemon answers as no-ops.
 */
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
    // The search index follows the committed archive through the chat
    // search engine's commit projection. Main submits the Ledger intent.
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
    // The commit projection indexes the restored chat.
    recordChatRestored: () => undefined,
  };
  const revoke = ports.revokeClosedChatSecrets;
  return {
    effects: createChatArchiveEffects({
      loadBookkeeping: () => Promise.resolve(bookkeeping),
      logError,
    }),
    host: {
      // Workflow scopes refuse before any commit, so none reaches here.
      isWorkflowChatScope: () => false,
      revokeClosedChatSecrets: async (target): Promise<void> => {
        if (!revoke) {
          // Unreachable: a close that archives refuses without the port.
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
