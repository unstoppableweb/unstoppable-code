import type { DesktopCanopyDispatcher } from './desktop-runtime';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from './core-chat-command-adapter';
import {
  daemonChatSnapshot,
  daemonTranscriptPage,
  daemonTranscriptBlocks,
} from './daemon-chat-view';
import { isLegacyChatEvent } from './daemon-chat-events-route';
import { legacyChatStateEvent } from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { logMainProcessError } from '../lib/main-process-logging';
import type {
  CanopyCallerDescriptor,
  CanopyQueryHandlerMap,
  CanopyQueryResult,
  CanopyStreamCursor,
  CanopyWorkspaceScope,
  CoreChatNoBillingSource,
  CoreChatRefusedInput,
  CoreChatRuntimeTurn,
  CoreChatTabSettings,
  CoreChatTabUsage,
  CoreChatTodoItem,
  CoreChatUsageLimit,
} from '@canopy/protocol/canopy-core';
import type {
  ChatStateCommandPort,
  ChatStateSnapshot,
  ChatRuntimeStatus,
  ChatTabUsage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  projectChatRuntime,
  projectChatRuntimeEvidence,
  chatQueuedInputs,
  projectChatTabFacts,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { persistedTabProvider } from '../lib/terminal-driven-chat';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  canopyInvalidArgumentError,
  canopyInternalError,
} from '@canopy/core-runtime/runtime/errors';
import {
  desktopChatReader,
  LOCAL_DESKTOP_AUTHORITY_ID,
} from './desktop-runtime-identity';
import { chatDisplayLabel, chatTabLabel } from '@canopy/protocol';
import type { ChatEventReplayLog } from '@canopy/core-runtime/node/chat/state/services/chat-event-replay-log';
import { unservedRevision } from './core-chat-read-adapter';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';

/**
 * CAN-9909 8a-H SC-5a: before a code review scope goes to the daemon, main's
 * own namespace reconciliation (its startup migration) settles, as main's
 * cold loads wait for it. The daemon refuses the scope until it has finished.
 */
async function qualifyReviewScope(projectId: string): Promise<void> {
  if (projectId !== CODE_REVIEW_CHAT_PROJECT_ID) return;
  const { ensureCodeReviewNamespaceQualification } =
    await import('../lib/code-review-storage-admission');
  await ensureCodeReviewNamespaceQualification();
}

export interface ChatStateProjectionCapture {
  captureState(result: ChatStateSnapshot): void;
}

type ChatStateQueries = Pick<
  CanopyQueryHandlerMap,
  'core.chat.snapshot.get' | 'core.chat.list'
>;
type CoreChatSnapshotGetResult = CanopyQueryResult<'core.chat.snapshot.get'>;
type CoreChatListResult = CanopyQueryResult<'core.chat.list'>;

function requireLocalScope(scope: CanopyWorkspaceScope): void {
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined &&
      scope.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID)
  ) {
    throw canopyCapabilityUnavailableError(
      'The selected chat authority or target is unavailable.',
    );
  }
}

/** The committed settings a client shows for a chat tab (CAN-4110 D9). */
export function projectChatTabSettings(
  tab: PersistedChatTab,
): CoreChatTabSettings {
  const speed = tab.modelConfig?.speed;
  const fastMode = tab.modelConfig?.fastMode ?? tab.codexFastModeEnabled;
  return {
    model: tab.model ?? null,
    providerId: tab.providerType ?? null,
    executionHarness: tab.executionHarness ?? null,
    modelSelectionMode: tab.modelSelectionMode === 'auto' ? 'auto' : 'manual',
    thinkingLevel: tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel ?? null,
    speed:
      typeof speed === 'string'
        ? speed
        : fastMode === true
          ? 'fast'
          : fastMode === false
            ? 'standard'
            : null,
    planMode: tab.planMode === true,
    approvalMode: tab.approvalMode ?? null,
    interfaceMode: tab.interfaceMode ?? null,
    customTitle: tab.customTitle ?? null,
  };
}

const MAX_TODO_ID_LENGTH = 512;

/** A descriptor's TODO items in their portable form, or undefined when it has none. */
export function projectChatTodos(
  items:
    | readonly {
        id: string;
        content: string;
        status: 'pending' | 'in_progress' | 'completed';
      }[]
    | undefined,
): CoreChatTodoItem[] | undefined {
  if (items === undefined) return undefined;
  // Model-authored ids are unbounded; one the schema rejects would fail the
  // whole snapshot, so that item is left out instead.
  return items
    .filter(({ id }) => id.length > 0 && id.length <= MAX_TODO_ID_LENGTH)
    .map(({ id, content, status }) => ({ id, content, status }));
}

function usageCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function isUsageProvider(provider: string): provider is 'claude' | 'codex' {
  return provider === 'claude' || provider === 'codex';
}

/** D13: committed usage as shown; malformed numbers read as 0. */
export function projectChatTabUsage(
  usage: ChatTabUsage | undefined,
): CoreChatTabUsage | undefined {
  if (usage === undefined) return undefined;
  return {
    contextTokens: usageCount(usage.contextTokens),
    contextWindow: usageCount(usage.contextWindow),
    maxOutputTokens: usageCount(usage.maxOutputTokens),
    inputTokens: usageCount(usage.inputTokens),
    outputTokens: usageCount(usage.outputTokens),
    cacheReadInputTokens: usageCount(usage.cacheReadInputTokens),
    cacheCreationInputTokens: usageCount(usage.cacheCreationInputTokens),
    totalCostUsd:
      Number.isFinite(usage.totalCostUsd) && usage.totalCostUsd >= 0
        ? usage.totalCostUsd
        : 0,
    durationMs: usageCount(usage.durationMs),
    durationApiMs: usageCount(usage.durationApiMs),
    numTurns: usageCount(usage.numTurns),
    model: typeof usage.model === 'string' ? usage.model.slice(0, 256) : '',
  };
}

/** D13: the last usage-limit banner without its message or request id. */
export function projectChatUsageLimit(
  tab: PersistedChatTab,
): CoreChatUsageLimit | undefined {
  const banner = tab.llmProviderUsageLimitBanner;
  if (
    !banner ||
    !isUsageProvider(banner.provider) ||
    persistedTabProvider(tab) === 'antigravity'
  )
    return undefined;
  return {
    provider: banner.provider,
    detectedAt: usageCount(banner.detectedAt),
    ...(banner.resetsAt === undefined
      ? {}
      : { resetsAt: usageCount(banner.resetsAt) }),
    dismissed:
      tab.dismissedLlmProviderUsageLimitBannerKey === banner.dismissKey,
  };
}

export function projectChatNoBillingSource(
  tab: PersistedChatTab,
): CoreChatNoBillingSource | undefined {
  const state = tab.aiCreditsNoBillingSource;
  if (!state || !isUsageProvider(state.provider)) return undefined;
  return {
    provider: state.provider,
    detectedAt: usageCount(state.detectedAt),
    ...(state.userMessageId === undefined
      ? {}
      : { userMessageId: state.userMessageId }),
    ...(state.signInResolves === true ? { signInResolves: true } : {}),
    ...ownerOf(state.billingOwner),
    ...(state.stamped === true ? { stamped: true } : {}),
  };
}

function projectChatRefusedInputs(
  tab: PersistedChatTab,
): CoreChatRefusedInput[] | undefined {
  const entries = (tab.aiCreditsRefusedInputs ?? []).flatMap((entry) =>
    typeof entry.userMessageId === 'string' &&
    entry.userMessageId !== '' &&
    typeof entry.detectedAt === 'number' &&
    isUsageProvider(entry.provider)
      ? [
          {
            userMessageId: entry.userMessageId,
            provider: entry.provider,
            detectedAt: usageCount(entry.detectedAt),
            ...(entry.signInResolves === true
              ? { signInResolves: true as const }
              : {}),
            ...ownerOf(entry.billingOwner),
          },
        ]
      : [],
  );
  return entries.length === 0 ? undefined : entries.slice(-16);
}

function projectChatTabExtras(
  tab: PersistedChatTab,
): Pick<
  CoreChatSnapshotGetResult['tabs']['items'][number],
  | 'settings'
  | 'todos'
  | 'taskTodos'
  | 'usage'
  | 'usageLimit'
  | 'noBillingSource'
  | 'refusedInputs'
  | 'facts'
> {
  if ((tab.kind ?? 'chat') !== 'chat') return {};
  const todos = projectChatTodos(tab.transcript?.todos);
  const taskTodos = projectChatTodos(tab.transcript?.taskTodos);
  const usage = projectChatTabUsage(tab.usage);
  const usageLimit = projectChatUsageLimit(tab);
  const noBillingSource = projectChatNoBillingSource(tab);
  const refusedInputs = projectChatRefusedInputs(tab);
  return {
    settings: projectChatTabSettings(tab),
    ...(todos === undefined ? {} : { todos }),
    ...(taskTodos === undefined ? {} : { taskTodos }),
    ...(usage === undefined ? {} : { usage }),
    ...(usageLimit === undefined ? {} : { usageLimit }),
    ...(noBillingSource === undefined ? {} : { noBillingSource }),
    ...(refusedInputs === undefined ? {} : { refusedInputs }),
    facts: projectChatTabFacts(tab),
  };
}

function projectSnapshot(
  snapshot: ChatStateSnapshot,
  chatId?: string,
  eventsCursor?: CanopyStreamCursor,
): CoreChatSnapshotGetResult {
  const selectedTabs = chatId
    ? snapshot.tabsFile.tabs.filter((tab) => tab.id === chatId)
    : snapshot.tabsFile.tabs;
  const selectedArchives = chatId
    ? snapshot.archives.filter((archive) => archive.chatId === chatId)
    : snapshot.archives;
  const runtimeByChatId: CoreChatSnapshotGetResult['runtimeByChatId'] = {};
  for (const [id, runtime] of Object.entries(snapshot.runtimeByChatId)) {
    if (chatId && id !== chatId) continue;
    const projectedRuntime = projectChatRuntime(runtime);
    runtimeByChatId[id] = {
      status: projectedRuntime.status,
      queuedMessageIds: projectedRuntime.queuedMessageIds,
      queuedInputs: chatQueuedInputs(runtime),
      ...(projectedRuntime.lastActivityAt === undefined
        ? {}
        : { lastActivityAt: projectedRuntime.lastActivityAt }),
      ...(projectedRuntime.transientRetry === undefined
        ? {}
        : { transientRetry: projectedRuntime.transientRetry }),
      evidence: projectChatRuntimeEvidence(projectedRuntime),
    };
  }
  return {
    workspaceId: snapshot.projectId,
    worktreeId: snapshot.worktreeId,
    revision: snapshot.revision,
    ...(eventsCursor ? { eventsCursor } : {}),
    tabs: {
      activeTabId: snapshot.tabsFile.activeTabId,
      items: selectedTabs.map((tab) => ({
        ...(tab.trackedPlanImplementation === undefined
          ? {}
          : { trackedPlanImplementation: tab.trackedPlanImplementation }),
        chatId: tab.id,
        title: chatDisplayLabel({
          customTitle: tab.customTitle,
          fallback: tab.title,
        }),
        kind: tab.kind ?? 'chat',
        createdAt: tab.createdAt,
        ...(tab.unread === undefined ? {} : { unread: tab.unread }),
        ...(tab.providerType === undefined
          ? {}
          : { providerId: tab.providerType }),
        ...projectChatTabExtras(tab),
        ...(tab.transcript?.transcriptRevision === undefined
          ? {}
          : { transcriptRevision: tab.transcript.transcriptRevision }),
        storedTitle: tab.title,
        ...(tab.readOnly === undefined ? {} : { readOnly: tab.readOnly }),
      })),
    },
    archives: selectedArchives.map((archive) => ({
      chatId: archive.chatId,
      title: chatDisplayLabel({
        customTitle: archive.customTitle,
        fallback: archive.title,
      }),
      archivedAt: archive.archivedAt,
      createdAt: archive.createdAt,
      turnCount: archive.turnCount,
      unread: archive.unread,
      restorable: archive.restorable,
      storedTitle: archive.title,
      ...(archive.customTitle === undefined
        ? {}
        : { customTitle: archive.customTitle }),
      ...(archive.description === undefined
        ? {}
        : { description: archive.description }),
      ...(archive.providerType === undefined
        ? {}
        : { providerId: archive.providerType }),
      ...(archive.model === undefined ? {} : { modelId: archive.model }),
    })),
    runtimeByChatId,
    queue: snapshot.queue
      .filter((item) => !chatId || item.chatId === chatId)
      .map((item) => ({
        chatId: item.chatId,
        entries: item.queue.map((entry) => ({
          id: entry.id,
          origin: entry.origin,
          enqueuedAtMs: entry.enqueuedAtMs,
          revision: entry.revision ?? 1,
        })),
      })),
  };
}

export function listState(
  status: ChatRuntimeStatus | undefined,
): CoreChatListResult['items'][number]['state'] {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'starting':
    case 'streaming':
    case 'completing':
      return 'running';
    case 'awaiting_input':
      return 'awaiting_user';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}

export function createCoreChatStateAdapter(
  getPort: () => ChatStateCommandPort | null,
  capture?: ChatStateProjectionCapture,
  replay?: ChatEventReplayLog,
): ChatStateQueries {
  return {
    'core.chat.snapshot.get': async (
      params,
    ): Promise<CoreChatSnapshotGetResult> => {
      // A cloud chat's session (CAN-6509); desktop advertises no revision.
      if (params.revision !== undefined) throw unservedRevision();
      requireLocalScope(params.scope);
      const port = getPort();
      if (!port) throw new Error('Chat state service is unavailable.');
      const finishCursor = replay?.attach()
        ? replay.beginSnapshot({
            projectId: params.scope.workspaceId,
            worktreeId: params.scope.worktreeId,
          })
        : undefined;
      let snapshot: ChatStateSnapshot;
      try {
        snapshot = await port.getState({
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
        });
      } catch (error) {
        throw canopyInternalError('Chat state read failed.', error);
      }
      capture?.captureState(snapshot);
      return projectSnapshot(
        snapshot,
        params.chatId,
        finishCursor?.(snapshot.revision),
      );
    },
    'core.chat.list': async (params): Promise<CoreChatListResult> => {
      requireLocalScope(params.scope);
      const port = getPort();
      if (!port) throw new Error('Chat state service is unavailable.');
      const snapshot = await port.getState({
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
      });
      const cursorParts = params.cursor?.match(/^(0|[1-9]\d*):(0|[1-9]\d*)$/);
      const cursorRevision = cursorParts ? Number(cursorParts[1]) : 0;
      const offset = cursorParts ? Number(cursorParts[2]) : 0;
      if (
        (params.cursor !== undefined && cursorParts === null) ||
        !Number.isSafeInteger(cursorRevision) ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        throw canopyInvalidArgumentError('Invalid chat list cursor.');
      if (cursorParts && cursorRevision !== snapshot.revision)
        throw new CanopyOperationError({
          kind: 'conflict',
          message: 'Chat list changed; restart from the first page.',
          retry: { kind: 'never' },
        });
      const pageSize = params.pageSize ?? 100;
      const items: CoreChatListResult['items'] = [
        ...snapshot.tabsFile.tabs
          .filter((tab) => (tab.kind ?? 'chat') === 'chat')
          .map((tab) => ({
            chatId: tab.id,
            workspaceId: snapshot.projectId,
            worktreeId: snapshot.worktreeId,
            title: chatDisplayLabel({
              customTitle: tab.customTitle,
              fallback: tab.title,
            }),
            tabLabel: chatTabLabel(tab),
            state: listState(snapshot.runtimeByChatId[tab.id]?.status),
            revision: snapshot.revision,
            createdAt: tab.createdAt,
            ...(tab.providerType === undefined
              ? {}
              : { providerId: tab.providerType }),
            ...(tab.model === undefined ? {} : { modelId: tab.model }),
          })),
        ...snapshot.archives.map((archive) => ({
          chatId: archive.chatId,
          workspaceId: snapshot.projectId,
          worktreeId: snapshot.worktreeId,
          title: chatDisplayLabel({
            customTitle: archive.customTitle,
            fallback: archive.title,
          }),
          state: 'archived' as const,
          revision: snapshot.revision,
          createdAt: archive.createdAt,
        })),
      ];
      const page = items.slice(offset, offset + pageSize);
      const nextOffset = offset + page.length;
      return {
        items: page,
        nextCursor:
          nextOffset < items.length
            ? `${snapshot.revision}:${nextOffset}`
            : null,
      };
    },
  };
}

/**
 * One daemon chat scope as the compatibility port reads it, plus each
 * chat's canonical turn summary, which main's chat state view has no place
 * for (CAN-9908: the session snapshot's summary rows render it).
 */
export async function readDaemonChatScopeSnapshot(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  scope: { projectId: string; worktreeId: string },
  caller: CanopyCallerDescriptor,
): Promise<{
  state: ChatStateSnapshot;
  turnByChatId: Readonly<Record<string, CoreChatRuntimeTurn>>;
}> {
  await qualifyReviewScope(scope.projectId);
  const snapshot = await dispatcher.query(
    'core.chat.snapshot.get',
    { scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId } },
    { caller },
  );
  const turnByChatId: Record<string, CoreChatRuntimeTurn> = {};
  for (const [chatId, runtime] of Object.entries(snapshot.runtimeByChatId))
    if (runtime.turn) turnByChatId[chatId] = runtime.turn;
  return { state: daemonChatSnapshot(snapshot), turnByChatId };
}

/**
 * The installed compatibility port on a daemon-owned build. IPC itself still
 * uses each window's caller, capture and delivery barriers. Direct port users
 * have no window identity, so use main's own principal and never invent one.
 */
export function createDaemonChatStatePort(
  dispatcher: DesktopCanopyDispatcher,
): ChatStateCommandPort {
  const caller = desktopChatReader('chat-state-port');
  const port: ChatStateCommandPort = {
    getState: async ({ projectId, worktreeId }) =>
      (
        await readDaemonChatScopeSnapshot(
          dispatcher,
          { projectId, worktreeId },
          caller,
        )
      ).state,
    getTranscriptPage: async ({
      projectId: workspaceId,
      worktreeId,
      chatId,
      standaloneHistory,
      ...params
    }) =>
      daemonTranscriptPage(
        await dispatcher.query(
          'core.chat.transcript.page',
          {
            ...params,
            scope: { workspaceId, worktreeId, chatId },
            standaloneHistory: standaloneHistory || undefined,
          },
          { caller },
        ),
      ),
    getTranscriptBlocks: async (
      {
        projectId: workspaceId,
        worktreeId,
        chatId,
        standaloneHistory,
        ...params
      },
      signal,
    ) =>
      daemonTranscriptBlocks(
        await dispatcher.query(
          'core.chat.transcript.blocks.page',
          {
            ...params,
            scope: { workspaceId, worktreeId, chatId },
            standaloneHistory: standaloneHistory || undefined,
          },
          { caller, signal },
        ),
      ),
    searchTranscript: (
      { projectId: workspaceId, worktreeId, chatId, target, query },
      signal,
    ) =>
      dispatcher.query(
        'core.chat.transcript.search',
        { scope: { workspaceId, worktreeId, chatId }, target, query },
        { caller, signal },
      ),
    // The dispatcher supplies its own request ID. IPC cancellation follows
    // the original abort signal.
    readToolOutput: (request, signal) => {
      const {
        projectId: workspaceId,
        worktreeId,
        chatId,
        requestId,
        standaloneHistory,
        ...params
      } = request;
      void requestId;
      return dispatcher.query(
        'core.chat.toolOutput.read',
        {
          ...params,
          scope: { workspaceId, worktreeId, chatId },
          standaloneHistory: standaloneHistory || undefined,
        },
        { caller, signal },
      );
    },
    readTranscriptContent: (request, signal) => {
      const {
        projectId: workspaceId,
        worktreeId,
        chatId,
        requestId,
        standaloneHistory,
        ...params
      } = request;
      void requestId;
      return dispatcher.query(
        'core.chat.content.read',
        {
          ...params,
          scope: { workspaceId, worktreeId, chatId },
          standaloneHistory: standaloneHistory || undefined,
        },
        { caller, signal },
      );
    },
    readVisual: async (
      {
        projectId: workspaceId,
        worktreeId,
        chatId,
        standaloneHistory,
        reference,
        ...params
      },
      signal,
    ) => {
      const { data, ...range } = await dispatcher.query(
        'core.chat.visual.read',
        {
          ...params,
          scope: { workspaceId, worktreeId, chatId },
          standaloneHistory: standaloneHistory || undefined,
          reference: {
            ...reference,
            heights: reference.heights?.map(([w, h]): [number, number] => [
              w,
              h,
            ]),
          },
        },
        { caller, signal },
      );
      const bytes = Buffer.from(data, 'base64');
      if (
        bytes.length !== range.length ||
        range.offset !== params.offset ||
        range.byteLength !== reference.byteLength ||
        range.sha256 !== reference.sha256
      )
        throw canopyInternalError();
      return { ...range, bytes };
    },
    // A legacy standalone-chat scope commands its cowork workspace's `home`
    // scope (CAN-9909 8a-H SC-2); routed reads canonicalise in
    // daemon-chat-route.ts `readChatOnDaemon`.
    command: (request, executionOptions) =>
      dispatchTrustedChatCommand(canonicalDaemonChatScope(request), {
        ...createChatCommandDispatchOptions(port, dispatcher, {
          ...caller,
          grants: ['core.chat.write'],
        }),
        daemonOnly: true,
        executionOptions,
      }),
    subscribe: (listener) => {
      const controller = new AbortController();
      const { signal } = controller;
      const opened = dispatcher.openStream(
        'core.chat.events',
        { scope: 'all' },
        {
          caller,
          signal,
          onFrame: (frame) => {
            if (
              !signal.aborted &&
              frame.kind === 'item' &&
              isLegacyChatEvent(frame.item)
            )
              listener(legacyChatStateEvent(frame.item));
          },
        },
      );
      void opened.catch((error: unknown) => {
        if (!signal.aborted)
          logMainProcessError('[chat-state] subscription failed', error);
      });
      return (): void => {
        controller.abort();
        void opened.then(
          (handle) => handle.close(),
          () => undefined,
        );
      };
    },
  };
  return port;
}

/** CAN-5727: a refusal's billed wallet, when it is within the wire bound. */
function ownerOf(owner: unknown): { billingOwner?: string } {
  return typeof owner === 'string' && owner.length > 0 && owner.length <= 80
    ? { billingOwner: owner }
    : {};
}
