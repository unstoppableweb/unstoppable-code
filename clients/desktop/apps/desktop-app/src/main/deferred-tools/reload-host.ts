import type {
  DeferredToolReloadHost,
  DeferredToolReloadScope,
  DeferredToolReloadSnapshot,
} from '@canopy/core-runtime/node/agent/deferred-tools';
import { mergeDeferredToolsReloadAdditions } from '@canopy/desktop-shared/lib/chat-plugin-selections-merge';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE,
  DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE,
  isPipelineEditorChatScope,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  buildDeferredToolsReloadContinuation,
  type AgentProviderType,
  type AssistantMode,
  type ChatInterfaceMode,
  type ChatStateSnapshot,
  type ChatTabPluginSelections,
  type ChatUpdatePluginsRequest,
  type ChatUpdatePluginsResponse,
  type DeferredResourceSummary,
  type DeferredToolsReloadAdditions,
  type DeferredToolsReloadScopeKey,
  type PersistedChatMessage,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { armTurnLifecycleContinuation } from '@canopy/core-runtime/node/agent/session';
import {
  closeMainHostedTurn,
  runningMainHostedTurn,
  settleAndForgetMainHostedTurn,
  type MainHostedTurn,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import { withinStopDeadline } from '../lib/main-hosted-stop-deadline';
import { answerStopInTime } from '../canopy-runtime/daemon-chat-main-hosted-input-route';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  buildDeferredToolsCatalog,
  classifyLoadItems,
  encodeDeferredCatalogRef,
  encodeMcpRef,
  encodePluginRef,
  encodeSkillRef,
} from './catalog';
import {
  deferredToolsReloadCoordinator,
  getRegisteredResumeHandler,
  type DeferredToolsResumeHandler,
  type ReloadTurn,
} from './reload-coordinator';
import {
  hasToolsOff,
  readMainHostedReloadTab,
  takesMoreMainHostedTools,
} from './main-hosted-reload-tab';
import {
  isChatTabFieldRead,
  refuseUnreadTabFields,
} from '../canopy-runtime/daemon-chat-tab-fields';

export interface DesktopDeferredToolReloadPayload {
  readonly turn?: ReloadTurn;
  readonly providerType?: AgentProviderType;
  readonly assistantMode?: AssistantMode;
  readonly interfaceMode?: ChatInterfaceMode;
  readonly additions: DeferredToolsReloadAdditions;
  readonly enabledResources: readonly DeferredResourceSummary[];
  readonly hostedTurn?: MainHostedTurn;
}

const TURN_ENDED = 'The turn ended while tools loaded.';

type ReloadTab = Pick<PersistedChatTab, 'pluginSelections' | 'sdkSessionId'>;

export interface DesktopDeferredToolReloadHostDeps {
  revalidateCatalog(
    payload: DesktopDeferredToolReloadPayload,
  ): Promise<string | null>;
  readCanonicalTab(
    scope: DeferredToolsReloadScopeKey,
  ): Promise<ReloadTab | null>;
  readLiveTurnUserMessageId(
    scope: DeferredToolsReloadScopeKey,
  ): Promise<string | null>;
  applyChatPluginSelectionsUpdate(
    req: ChatUpdatePluginsRequest,
    signal: AbortSignal,
  ): Promise<ChatUpdatePluginsResponse>;
  resumeHandlerFor(
    scope: DeferredToolsReloadScopeKey,
  ): DeferredToolsResumeHandler | undefined;
  armContinuation(
    scope: DeferredToolsReloadScopeKey,
    cause: {
      userMessageId: string;
      spawnedBy: { toolUseId: string; toolsLoaded: true };
    } | null,
  ): void;
  ingestChatEvent(input: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    data: Record<string, unknown>;
    turnUserMessageId?: string;
    mutationId: string;
  }): Promise<void>;
  appendSystemNotice(
    scope: DeferredToolsReloadScopeKey,
    message: PersistedChatMessage,
    mutationId: string,
  ): Promise<void>;
  onTurnCancelled(
    scope: DeferredToolsReloadScopeKey,
    userMessageId: string,
  ): void;
  now(): number;
}

async function revalidateCatalog(
  payload: DesktopDeferredToolReloadPayload,
): Promise<string | null> {
  const provider =
    payload.providerType === 'copilot'
      ? 'copilot'
      : payload.providerType === 'codex'
        ? 'codex'
        : payload.providerType === 'ollama'
          ? 'ollama'
          : payload.providerType === 'opencode'
            ? 'opencode'
            : payload.providerType === 'antigravity'
              ? 'antigravity'
              : 'claude';
  const catalog = await buildDeferredToolsCatalog({
    provider,
    pluginSelections: undefined,
  });
  const classified = classifyLoadItems(
    catalog,
    [
      ...payload.additions.skillRefs.map((ref) =>
        encodeDeferredCatalogRef(encodeSkillRef(ref.sourceId, ref.skillName)),
      ),
      ...payload.additions.pluginRefs.map((ref) =>
        encodeDeferredCatalogRef(
          encodePluginRef(ref.marketplaceId, ref.pluginName),
        ),
      ),
      ...payload.additions.mcpServerRefs.map((ref) =>
        encodeDeferredCatalogRef(encodeMcpRef(ref.serverId, ref.configId)),
      ),
    ],
    () => true,
  );
  if (classified.rejected.length > 0) {
    const rejected = classified.rejected[0];
    return `${rejected.ref}: ${rejected.message}`;
  }
  return null;
}

async function enableForMainHostedTurn(
  {
    projectId,
    worktreeId,
    chatId,
    pluginSelections,
    basedOnChatPlugins,
  }: ChatUpdatePluginsRequest,
  turn: MainHostedTurn,
  signal: AbortSignal,
): Promise<ChatUpdatePluginsResponse> {
  const [{ updateDaemonChatPlugins }, { destroySession, getSession }] =
    await Promise.all([
      import('../canopy-runtime/daemon-chat-sessions-route'),
      import('@canopy/core-runtime/node/agent/session'),
    ]);
  const sdkSessionId = getSession(
    projectId,
    worktreeId,
    chatId,
  )?.getProviderSessionId?.();
  const saved = await updateDaemonChatPlugins({
    projectId,
    worktreeId,
    chatId,
    pluginSelections,
    basedOnChatPlugins,
  });
  if (!saved) throw new Error('The chat tools could not be saved.');
  signal.throwIfAborted();
  if (!turn.isClaimed) throw new Error(TURN_ENDED);
  if (
    deferredToolsReloadCoordinator.hasActiveReload(turn.target) &&
    turn.inputs.handOverForReload()
  )
    deferredToolsReloadCoordinator.whenActiveReloadSettles(turn.target, () =>
      queueMicrotask(() => {
        if (turn.inputs.awaitingRun)
          void closeMainHostedTurn(turn, 'cancelled').catch(() => undefined);
      }),
    );
  await destroySession(projectId, worktreeId, chatId, {
    suppressObservabilityInterrupt: true,
    retainDelegations: true,
  });
  return { ...saved, ...(sdkSessionId ? { sdkSessionId } : {}) };
}

export async function saveToolsForNextMessage(
  scope: DeferredToolsReloadScopeKey,
  turn: MainHostedTurn,
  payload: DesktopDeferredToolReloadPayload,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = scope;
  if ((await revalidateCatalog(payload)) !== null) return false;
  const tab = await readMainHostedReloadTab(scope);
  if (!tab || !isChatTabFieldRead(tab, 'pluginSelections') || hasToolsOff(tab))
    return false;
  const { updateDaemonChatPlugins } =
    await import('../canopy-runtime/daemon-chat-sessions-route');
  if (runningMainHostedTurn(scope) !== turn) return false;
  const saved = await updateDaemonChatPlugins({
    projectId,
    worktreeId,
    chatId,
    pluginSelections: mergeDeferredToolsReloadAdditions(
      tab.pluginSelections,
      payload.additions,
      scope,
    ),
    basedOnChatPlugins: { pluginSelections: tab.pluginSelections },
  });
  return saved !== null;
}

async function endMainHostedReload(
  turn: MainHostedTurn,
  requestId: string,
  text: string | null,
): Promise<void> {
  if (!turn.isClaimed) return;
  const { relayedStop } = turn.inputs;
  let stopHangs = false;
  if (relayedStop) {
    await answerStopInTime(relayedStop).catch(() => {
      stopHangs = true;
    });
    if (!turn.isClaimed) return;
  }
  turn.inputs.quiesce();
  turn.endsWithReload = true;
  try {
    try {
      await stopReloadSession(turn, requestId, stopHangs);
    } catch (error) {
      logMainProcessWarn(
        '[deferred-tools] Could not stop the reloading session',
        { requestId, error },
      );
    }
    if (text !== null && turn.isClaimed) {
      const { userMessageId } = turn.target;
      await turn
        .forward({
          data: {
            type: 'error',
            error: text,
            canopy_turn_user_message_id: userMessageId,
          },
          mutationId: `deferred-tools-reload:${requestId}:terminal`,
          turnUserMessageId: userMessageId,
        })
        .catch(() => undefined);
    }
  } finally {
    turn.endsWithReload = false;
    await settleAndForgetMainHostedTurn(
      turn,
      text === null ? 'cancelled' : 'failed',
    );
  }
}

async function stopReloadSession(
  turn: MainHostedTurn,
  requestId: string,
  stopHangs: boolean,
): Promise<void> {
  const { projectId, worktreeId, chatId } = turn.target;
  const [{ destroySession, getSession }, { cancelMainHostedSession }] =
    await withinStopDeadline(
      Promise.all([
        import('@canopy/core-runtime/node/agent/session'),
        import('../lib/chat-turn-cancel'),
      ]),
    );
  if (!turn.isClaimed) return;
  const session = getSession(projectId, worktreeId, chatId);
  if (!session) return;
  try {
    if (stopHangs) throw new Error('The session does not answer its cancel.');
    await withinStopDeadline(cancelMainHostedSession(session, turn.target));
  } catch (error) {
    logMainProcessWarn(
      '[deferred-tools] reloading turn did not stop; ending its session',
      { requestId, error },
    );
    if (
      !turn.isClaimed ||
      getSession(projectId, worktreeId, chatId) !== session
    )
      return;
    await withinStopDeadline(
      destroySession(projectId, worktreeId, chatId, {
        retainDelegations: true,
      }),
    );
  }
}

function daemonTab(
  { tabsFile }: ChatStateSnapshot,
  chatId: string,
): ReloadTab | null {
  const tab = tabsFile.tabs.find((candidate) => candidate.id === chatId);
  return tab ? reloadTabOf(refuseUnreadTabFields(tab)) : null;
}

function reloadTabOf(tab: PersistedChatTab): ReloadTab {
  return {
    pluginSelections: tab.pluginSelections,
    ...(isChatTabFieldRead(tab, 'sdkSessionId') && tab.sdkSessionId
      ? { sdkSessionId: tab.sdkSessionId }
      : {}),
  };
}

const DEFAULT_DEPS: DesktopDeferredToolReloadHostDeps = {
  revalidateCatalog,
  readCanonicalTab: async ({ projectId, worktreeId, chatId }) => {
    const scope = { projectId, worktreeId, chatId };
    if (runningMainHostedTurn(scope)) {
      const tab = await readMainHostedReloadTab(scope);
      return tab && reloadTabOf(tab);
    }
    const { getChatStateCommandPort } = await import('../ipc/chat-state');
    const port = getChatStateCommandPort();
    if (port) {
      return daemonTab(await port.getState(scope), chatId);
    }
    const { getActiveDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    const daemonPort = getActiveDesktopRuntime().daemonChatStatePort;
    if (!daemonPort) return null;
    return daemonTab(await daemonPort.getState(scope), chatId);
  },
  readLiveTurnUserMessageId: async (scope) => {
    const hosted = runningMainHostedTurn(scope);
    if (hosted) return hosted.target.userMessageId;
    const { getClaudeTerminalSessionService } =
      await import('../integration/claude-terminal-session-service');
    const terminalTurn =
      getClaudeTerminalSessionService().runningTurnUserMessageId(
        scope.projectId,
        scope.worktreeId,
        scope.chatId,
      );
    if (terminalTurn) return terminalTurn;
    const { getChatTurnOwnership } =
      await import('@canopy/core-runtime/node/chat/queue/chat-turn-ownership');
    const ownership = getChatTurnOwnership();
    if (!ownership.isBound()) return null;
    const snapshot = ownership.getSnapshot(scope);
    return (
      (
        snapshot.receipt?.state.current ??
        snapshot.committed?.state.current ??
        snapshot.receipt?.state.lastEnded ??
        snapshot.committed?.state.lastEnded
      )?.userMessageId ?? null
    );
  },
  applyChatPluginSelectionsUpdate: async (req, signal) => {
    const hosted = runningMainHostedTurn(req);
    if (hosted) return enableForMainHostedTurn(req, hosted, signal);
    if (!req.materializeCodexThread) {
      const { updateDaemonChatPlugins } =
        await import('../canopy-runtime/daemon-chat-sessions-route');
      const daemonResult = await updateDaemonChatPlugins(req);
      if (daemonResult !== null) return daemonResult;
    }
    const { applyChatPluginSelectionsUpdate } = await import('../ipc/chat');
    return applyChatPluginSelectionsUpdate(req);
  },
  resumeHandlerFor: getRegisteredResumeHandler,
  armContinuation: armTurnLifecycleContinuation,
  ingestChatEvent: async (input) => {
    const { getChatStateService } =
      await import('../services/chat-state-service');
    await getChatStateService().ingestProviderEvent(input);
  },
  appendSystemNotice: async (
    { projectId, worktreeId, chatId },
    message,
    mutationId,
  ) => {
    const { getChatStateService } =
      await import('../services/chat-state-service');
    await getChatStateService().updateCompatibilityTab(
      { projectId, worktreeId },
      chatId,
      (tab) =>
        tab.messages.some((entry) => entry.id === message.id)
          ? null
          : { ...tab, messages: [...tab.messages, message] },
      mutationId,
    );
  },
  onTurnCancelled: (scope, userMessageId) => {
    void import('../services/chat-queue-service')
      .then(({ getChatQueueService }) =>
        getChatQueueService().onTurnTerminal(scope, 'cancelled', userMessageId),
      )
      .catch((error: unknown) =>
        logMainProcessWarn(
          '[deferred-tools] interrupted turn queue release failed',
          error,
        ),
      );
  },
  now: Date.now,
};

function toDesktopScope(
  scope: DeferredToolReloadScope,
): DeferredToolsReloadScopeKey {
  return {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
}

const UNMATERIALIZED_PROJECT_IDS: ReadonlySet<string> = new Set([
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
]);

const PROVIDERS_ENDING_THEIR_TURN: ReadonlySet<AgentProviderType | undefined> =
  new Set<AgentProviderType | undefined>(['copilot', 'codex']);

interface PendingReload {
  base: ChatTabPluginSelections | undefined;
  tabSdkSessionId: string | undefined;
  merged?: ChatTabPluginSelections;
}

export function createDesktopDeferredToolReloadHost(
  overrides: Partial<DesktopDeferredToolReloadHostDeps> = {},
): DeferredToolReloadHost<DesktopDeferredToolReloadPayload> {
  const deps: DesktopDeferredToolReloadHostDeps = {
    ...DEFAULT_DEPS,
    ...overrides,
  };
  const pending = new Map<string, PendingReload>();
  const originatingTurns = new Map<string, Promise<string | null>>();
  const readOriginatingTurn = (
    requestId: string,
    scope: DeferredToolsReloadScopeKey,
  ): Promise<string | null> => {
    const read = deps
      .readLiveTurnUserMessageId(scope)
      .catch((error: unknown) => {
        logMainProcessWarn('[deferred-tools] originating turn read failed', {
          requestId,
          error,
        });
        return null;
      });
    originatingTurns.set(requestId, read);
    return read;
  };
  const turnGoesOn = ({
    scope,
    payload: { hostedTurn },
  }: DeferredToolReloadSnapshot<DesktopDeferredToolReloadPayload>): boolean =>
    hostedTurn === undefined ||
    runningMainHostedTurn(toDesktopScope(scope)) === hostedTurn;
  return {
    discard: (requestId) => {
      pending.delete(requestId);
      originatingTurns.delete(requestId);
    },
    materializationScope: (reload) =>
      isBotProjectId(reload.scope.workspaceId) ||
      UNMATERIALIZED_PROJECT_IDS.has(reload.scope.workspaceId) ||
      runningMainHostedTurn(toDesktopScope(reload.scope))
        ? null
        : reload.scope,
    revalidate: async (reload) => {
      if (!turnGoesOn(reload)) return TURN_ENDED;
      void readOriginatingTurn(reload.requestId, toDesktopScope(reload.scope));
      return deps.revalidateCatalog(reload.payload);
    },
    capture: async (reload) => {
      const scope = toDesktopScope(reload.scope);
      const tab = await deps.readCanonicalTab(scope);
      if (!tab) throw new Error('Chat tab was not found while updating tools');
      if (reload.payload.hostedTurn && !(await takesMoreMainHostedTools(scope)))
        throw new Error('The tools of this chat were turned off.');
      const tabSdkSessionId = runningMainHostedTurn(scope)
        ? undefined
        : tab.sdkSessionId;
      const userMessageId = await originatingTurns.get(reload.requestId);
      if (originatingTurns.delete(reload.requestId))
        pending.set(reload.requestId, {
          base: tab.pluginSelections,
          tabSdkSessionId,
        });
      return {
        userMessageId: userMessageId ?? null,
        sdkSessionId: tabSdkSessionId ?? null,
      };
    },
    enable: async (reload, _capture, signal) => {
      signal.throwIfAborted();
      if (!turnGoesOn(reload)) throw new Error(TURN_ENDED);
      const scope = toDesktopScope(reload.scope);
      const entry = pending.get(reload.requestId);
      const merged = mergeDeferredToolsReloadAdditions(
        entry?.base,
        reload.payload.additions,
        scope,
      );
      const isCodex =
        reload.payload.providerType === 'codex' &&
        !isPipelineEditorChatScope(scope.projectId, scope.worktreeId);
      const response = await deps.applyChatPluginSelectionsUpdate(
        {
          ...scope,
          pluginSelections: merged,
          basedOnChatPlugins: { pluginSelections: entry?.base },
          materializeCodexThread: isCodex,
          ...(isCodex && entry?.tabSdkSessionId
            ? { expectedCurrentThreadId: entry.tabSdkSessionId }
            : {}),
        },
        signal,
      );
      if (entry) entry.merged = merged;
      return { sdkSessionId: response.sdkSessionId ?? null };
    },
    resume: async (reload, input, signal) => {
      const scope = toDesktopScope(reload.scope);
      try {
        if (!turnGoesOn(reload)) throw new Error(TURN_ENDED);
        const handler = deps.resumeHandlerFor(scope);
        if (!handler) throw new Error('No reload resume handler registered.');
        deps.armContinuation(scope, {
          userMessageId: input.userMessageId,
          spawnedBy: { toolUseId: reload.toolCallId, toolsLoaded: true },
        });
        try {
          await handler({
            scope,
            requestId: reload.requestId,
            toolCallId: reload.toolCallId,
            userMessageId: input.userMessageId,
            continuationText: buildDeferredToolsReloadContinuation(),
            enabledResources: [...reload.payload.enabledResources],
            sdkSessionId: input.sdkSessionId ?? undefined,
            providerType: reload.payload.providerType,
            interfaceMode: reload.payload.interfaceMode,
            pluginSelections: pending.get(reload.requestId)?.merged,
            signal,
          });
        } catch (error) {
          deps.armContinuation(scope, null);
          throw error;
        }
      } finally {
        pending.delete(reload.requestId);
      }
    },
    settleInterruptedTurn: async (reload, settlement) => {
      pending.delete(reload.requestId);
      const { outcome, interrupted, suppressed } = settlement;
      const { requestId } = reload;
      const { hostedTurn, turn } = reload.payload;
      const scope = toDesktopScope(reload.scope);
      const original = originatingTurns.get(requestId);
      originatingTurns.delete(requestId);
      const hosted = runningMainHostedTurn(scope, { includePending: true });
      const step = async (
        name: 'run' | 'usage' | 'notice' | 'queue' | 'terminal',
        run: () => Promise<void> | void,
      ): Promise<void> => {
        try {
          await run();
        } catch (error) {
          logMainProcessWarn(
            '[deferred-tools] interrupted turn settlement failed',
            { requestId, step: name, error },
          );
        }
      };
      if (outcome === 'cancelled') turn?.endOrigin?.();
      if (suppressed && (suppressed.current?.() ?? true)) {
        if (!hosted) {
          await suppressed.deliver();
          return;
        }
        await step('terminal', suppressed.deliver);
      }
      if (
        !suppressed &&
        !interrupted &&
        !hostedTurn &&
        !PROVIDERS_ENDING_THEIR_TURN.has(reload.payload.providerType)
      )
        return;
      const text =
        outcome === 'enable_failed'
          ? DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE
          : outcome === 'resume_failed'
            ? DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE
            : null;
      const settleUsage = async (
        userMessageId: string | null,
      ): Promise<void> => {
        if (
          !userMessageId ||
          !(
            (interrupted && reload.state === 'resuming') ||
            (outcome === 'cancelled' && (interrupted || suppressed))
          ) ||
          !(
            isBotProjectId(scope.projectId) ||
            isPipelineEditorChatScope(scope.projectId, scope.worktreeId)
          )
        )
          return;
        const cancelled = outcome === 'cancelled';
        await step('usage', () =>
          getExecutionObservabilityIngest().completeChatTurn(
            scope.projectId,
            scope.worktreeId,
            scope.chatId,
            cancelled ? 'cancelled' : 'failure',
            cancelled ? undefined : 'Tool reload could not resume the chat.',
            { expectedUserMessageId: userMessageId },
          ),
        );
      };
      if (hostedTurn && hosted !== hostedTurn) return;
      if (hosted) {
        if (
          settlement.userMessageId === null ||
          settlement.userMessageId === hosted.target.userMessageId
        )
          await endMainHostedReload(hosted, requestId, text);
        await settleUsage(settlement.userMessageId);
        return;
      }
      const userMessageId =
        settlement.userMessageId ?? (await original) ?? null;
      if (
        outcome === 'cancelled' &&
        turn &&
        turn.userMessageId === userMessageId
      )
        await step('run', turn.settleRun);
      await settleUsage(userMessageId);
      if (text !== null)
        await step('notice', () =>
          deps.appendSystemNotice(
            scope,
            {
              id: `deferred-tools-reload:${requestId}:failure`,
              role: 'system',
              timestamp: deps.now(),
              blocks: [{ type: 'text', text }],
            },
            `deferred-tools-reload:${requestId}:notice`,
          ),
        );
      if (!userMessageId) return;
      await step('queue', () => deps.onTurnCancelled(scope, userMessageId));
      await step('terminal', () =>
        deps.ingestChatEvent({
          ...scope,
          data: {
            type: 'result',
            is_error: false,
            result: 'Cancelled',
            canopy_turn_user_message_id: userMessageId,
          },
          turnUserMessageId: userMessageId,
          mutationId: `deferred-tools-reload:${requestId}:terminal`,
        }),
      );
    },
  };
}
