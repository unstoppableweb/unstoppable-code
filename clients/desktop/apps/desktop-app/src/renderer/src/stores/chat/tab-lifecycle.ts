import { removeOwnChatDrafts } from '@/lib/chatDraftStorage';
import {
  promptStashScope,
  returnPromptStash,
  takePromptStash,
  type PromptStashEntry,
} from '@/lib/promptStashStorage';
import { forgetReturnedDraft, holdsSavedMessage } from './local-refusal';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type ApprovalMode,
  type ChatCommand,
  type ChatCreateTabCommand,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatTabSettingsPatch,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { getChatTabCloseBlocker, notifyCloseBlocked } from './close-guard';
import {
  beginNewChatClose,
  isCloseCurrent,
  isNewChatClosing,
  reopenClosingNewChat,
} from './closing-new-chats';
import { noteChatCreatedInSession } from './created-in-session';
import {
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
  getProviderForModel,
  isInheritingAgentModel,
  pinInheritingAgentModel,
  resolveProviderModelConfig,
  type WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  CoreChatDeleteParamsSchema,
  daemonChatReplacement,
} from '@canopy/protocol/canopy-core';
import { isCoworkChatTarget } from '@/lib/cowork';
import { newChatPluginDefaultsStamp } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  DEFAULT_CODEX_SPEED,
  mergeAgentModelConfig,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import { codexSpeedFields, withoutCodexSpeed } from './codex-speed';
import type { ClaudeTerminalClientState } from '@/stores/claudeTerminalStore';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import { useProjectsStore } from '../projectsStore';
import type { ChatState, ChatStateNotice } from './state';
import type { ChatTab, CreateTabTarget, WorktreeChatState } from './types';
import { worktreeKey } from './utils';
import {
  usesDesktopChatService,
  withRequiredPluginSelectionsForTarget,
} from './surface';
import {
  forgetClosedLayoutChoice,
  recordEntryTab,
  recordExplicitEntryTab,
} from './attention-landing-intent';
import {
  chatTabHasConversationContent,
  createEmptyTab,
  emptyWorktreeChat,
  getDefaultPlugins,
  isPristineChatTab,
  resolveTabProviderType,
  usesStampedChatDefault,
} from './tab-utils';
import { sanitizePluginSelectionsWithCachedSupport } from './plugin-provider-support';
import {
  requestTabDiscovery,
  resolveDiscoveryProviderType,
  scheduleEmptyTabPluginSelectionSanitization,
} from './discovery';
import {
  antigravityDefaultScope,
  resolveBillingSeed,
  resolveDefaultChatInterfaceMode,
  resolveDeferredToolsAllowedDefault,
  resolveTabDefaults,
} from './defaults';
import { hydratedKeys, recordWorktreeChatTouch } from './hydration';
import { chatStoreApi } from './store-ref';
import {
  beginOptimisticActiveTabSelection,
  confirmOptimisticActiveTabSelection,
  isScopeRevisionedLive,
  refreshChatScopeRevisioned,
  revisionedChatStateSupported,
  rollbackOptimisticActiveTabSelection,
  waitForChatScopeLive,
} from './slices/revisioned';
import { relabelFileTabs } from './persisted-tabs';
import {
  applyResolvedApprovalModeForNewTab,
  refreshCreationMode,
  confirmFirstChatMode,
  forgetChatPick,
  isNarrowerApprovalMode,
} from './approval-defaults';
import {
  isNewChatNeverSaved,
  knownChatRevision,
  oweTabCreation,
  owedTabCreationState,
  pendingTabCreation,
  pendingTabCreationDetails,
  refuseOwedTabCreation,
  registerPendingTabCreation,
  settleOwedTabCreation,
} from './pending-tab-creation';
import {
  createChatCommandEnvelope,
  type ChatCommandDisposition,
} from './revisioned-commands';
import {
  CHAT_CREATE_FAILED_TITLE,
  CHAT_STATE_COMMAND_FAILED_NOTICE,
  CHAT_STATE_COMMAND_FAILED_TITLE,
} from './revisioned-copy';
import {
  pruneClosedChatNotice,
  withCommandFailedNotice,
} from './chat-state-notices';
import { chatBackendFor, isCapabilityUnavailable } from './backend';
import { trackChatCommand } from './in-flight-chat-commands';
import { isWebCoreScope } from '@/lib/chat-authority';
import { draftHasContent } from '@/lib/chat-draft-content';
import {
  forgetUnsavedChat,
  keepUnsavedChat,
  unsavedChatsIn,
} from '@/lib/unsavedChats';
import { isCloudTaskDeleted } from './web-core/task-deletions';

export function shouldEmitNewChatStartedWatcher(
  tab: ChatTab | undefined,
): boolean {
  if (!tab || tab.kind === 'file') return false;
  if (tab.newChatStartedWatcherFiredAt) return false;
  return tab.newChatStartedWatcherPending === true || tab.messages.length === 0;
}

export function scheduleTaskBranchNamingFromInitialInput(
  projectId: string,
  worktreeId: string,
  chatId: string,
  text: string,
  selectedRepoId?: string,
): void {
  if (
    isCoworkChatTarget(projectId) ||
    isBotProjectId(projectId) ||
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    text.trim().length === 0
  ) {
    return;
  }

  useProjectsStore
    .getState()
    .enqueuePendingTaskBranchNaming(projectId, worktreeId, text, {
      chatId,
      ...(selectedRepoId ? { selectedRepoId } : {}),
    });
}

export function resolveNativeSendSdkSessionId(
  tab: ChatTab | undefined,
  terminalSnapshot: ClaudeTerminalClientState | undefined,
): string | undefined {
  const tabSessionId = tab?.sdkSessionId;
  const providerType = resolveTabProviderType(tab);
  if (providerType !== 'claude') {
    return tabSessionId;
  }
  const terminalSessionId =
    terminalSnapshot?.sdkSessionId ?? tab?.claudeTerminal?.sdkSessionId;
  if (!chatTabHasConversationContent(tab) && terminalSessionId) {
    return undefined;
  }
  return tabSessionId ?? terminalSessionId;
}

export function shouldStartFreshNativeAppAdvisorSessionAfterTerminal(
  sel: WorktreeSelection,
  tab: ChatTab | undefined,
  terminalSnapshot: ClaudeTerminalClientState | undefined,
): boolean {
  if (
    !isBotProjectId(sel.projectId) ||
    resolveTabProviderType(tab) !== 'claude'
  ) {
    return false;
  }
  return Boolean(terminalSnapshot?.sdkSessionId ?? tab?.claudeTerminal);
}

export async function applyFallbackWorktreeChatState(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const key = `${projectId}/${worktreeId}`;
  const state = chatStoreApi().getState();
  if (state.worktreeChats[key]) {
    recordWorktreeChatTouch(key);
    return;
  }

  let fallbackState: WorktreeChatState;
  try {
    const modelDefaults = state.modelDefaults;
    const { model, providerType, thinkingLevel, modelConfig } =
      resolveTabDefaults(projectId, modelDefaults);
    const rawDefaultPluginSelections = getDefaultPlugins(
      projectId,
      worktreeId,
      state.worktreeDefaultPlugins,
    );
    const resolvedProviderType = model
      ? (getProviderForModel(model) ?? providerType)
      : providerType;
    fallbackState = emptyWorktreeChat({
      pluginSelections: sanitizePluginSelectionsWithCachedSupport(
        rawDefaultPluginSelections,
        resolvedProviderType,
      ),
      model,
      thinkingLevel,
      defaultChatInterfaceMode: resolveDefaultChatInterfaceMode(
        projectId,
        modelDefaults,
      ),
      modelConfig,
      deferredToolsAllowed: resolveDeferredToolsAllowedDefault(
        projectId,
        worktreeId,
        state.deferredToolsDefaults,
      ),
      billingSeed: resolveBillingSeed(modelDefaults, projectId),
      ...newChatPluginDefaultsStamp(projectId),
    });
  } catch {
    fallbackState = emptyWorktreeChat(newChatPluginDefaultsStamp(projectId));
  }

  const fallbackTabId = fallbackState.tabs[0]?.id;
  let installedFallback = false;
  chatStoreApi().setState((current) => {
    if (current.worktreeChats[key]) {
      return {};
    }
    installedFallback = true;
    return {
      worktreeChats: {
        ...current.worktreeChats,
        [key]: fallbackState,
      },
    };
  });

  if (installedFallback && fallbackTabId) {
    await applyResolvedApprovalModeForNewTab(
      { projectId, worktreeId },
      fallbackTabId,
      chatStoreApi().setState,
      chatStoreApi().getState,
    );
  }
  recordWorktreeChatTouch(key);
}

interface CreationAttempt {
  disposition: ChatCommandDisposition;
  notFound: boolean;
  refusedByHost?: true;
}

function sameSetting(a: unknown, b: unknown): boolean {
  const stable = (value: unknown): string =>
    JSON.stringify(value, (_key, entry: unknown) =>
      entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        ? Object.fromEntries(
            Object.entries(entry).sort(([x], [y]) =>
              x < y ? -1 : x > y ? 1 : 0,
            ),
          )
        : entry,
    ) ?? 'undefined';
  return stable(a) === stable(b);
}

const NEW_CHAT_SETTINGS_SOURCE = 'chat_tabs.new_chat_settings_since';

type WantedSettings = Pick<ChatTab, 'approvalMode' | 'planMode'>;

function wantedOf(tab: ChatTab): WantedSettings {
  return { approvalMode: tab.approvalMode, planMode: tab.planMode };
}

function narrowerApprovalMode(
  a: ApprovalMode | undefined,
  b: ApprovalMode | undefined,
): ApprovalMode | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return isNarrowerApprovalMode(b, a) ? b : a;
}

async function sendSettingsSince(
  scope: { projectId: string; worktreeId: string },
  current: ChatCreateTabCommand,
  earlier: readonly ChatCreateTabCommand[],
): Promise<'stored' | 'refused' | 'failed' | 'mode_failed'> {
  const changed = (field: keyof ChatCreateTabCommand): boolean =>
    earlier.some((sent) => !sameSetting(sent[field], current[field]));
  const backend = chatBackendFor(scope);
  const tabId = current.tabId;
  let refused = false;
  if (current.approvalMode !== undefined && changed('approvalMode')) {
    try {
      await backend.approvals.setMode({
        ...scope,
        chatId: tabId,
        mode: 'ask',
      });
      const key = worktreeKey(scope);
      confirmFirstChatMode(key, tabId, 'ask');
      chatStoreApi().setState((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return {};
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...wc,
              tabs: wc.tabs.map((tab): ChatTab =>
                tab.id === tabId && tab.approvalMode === current.approvalMode
                  ? { ...tab, approvalMode: 'ask' }
                  : tab,
              ),
            },
          },
        };
      });
    } catch (error: unknown) {
      reportClientAppError(error, { source: NEW_CHAT_SETTINGS_SOURCE });
      return 'mode_failed';
    }
  }
  const send = async (
    command: ChatCommand,
  ): Promise<'ok' | 'refused' | 'failed'> => {
    try {
      const result = await trackChatCommand(
        backend.chat.command(createChatCommandEnvelope(scope, command)),
      );
      return result.outcome === 'applied' ||
        result.outcome === 'already_applied'
        ? 'ok'
        : 'refused';
    } catch (error: unknown) {
      reportClientAppError(error, { source: NEW_CHAT_SETTINGS_SOURCE });
      return isCapabilityUnavailable(error) ? 'refused' : 'failed';
    }
  };
  const sendPatch = async (
    patch: ChatTabSettingsPatch,
  ): Promise<'ok' | 'refused' | 'failed'> =>
    Object.keys(patch).length === 0
      ? 'ok'
      : send({ type: 'chat.patch_tab_settings', tabId, patch });
  if (changed('planMode')) {
    const outcome = await sendPatch({ planMode: current.planMode === true });
    if (outcome !== 'ok') return 'failed';
  }
  const modelChanged = changed('model') || changed('providerType');
  if (
    modelChanged &&
    current.model !== undefined &&
    current.providerType !== undefined
  ) {
    const outcome = await send({
      type: 'chat.set_model',
      tabId,
      model: current.model,
      providerType: current.providerType,
    });
    if (outcome === 'failed') return 'failed';
    if (outcome === 'refused') refused = true;
  }
  for (const patch of [
    {
      ...(changed('title') && current.title ? { title: current.title } : {}),
      ...((changed('modelConfig') || modelChanged) && current.modelConfig
        ? { modelConfig: current.modelConfig }
        : {}),
      ...(changed('proposalMode') && current.proposalMode
        ? { proposalMode: current.proposalMode }
        : {}),
      ...(changed('pluginSelections') && current.pluginSelections
        ? { pluginSelections: current.pluginSelections }
        : {}),
      ...(changed('deferredToolsAllowed') &&
      current.deferredToolsAllowed !== undefined
        ? { deferredToolsAllowed: current.deferredToolsAllowed }
        : {}),
      ...(changed('interfaceMode')
        ? { interfaceMode: current.interfaceMode ?? null }
        : {}),
    },
    changed('selectedRepoId')
      ? { selectedRepoId: current.selectedRepoId ?? null }
      : {},
  ] satisfies ChatTabSettingsPatch[]) {
    const outcome = await sendPatch(patch);
    if (outcome === 'failed') return 'failed';
    if (outcome === 'refused') refused = true;
  }
  return refused ? 'refused' : 'stored';
}

function newTabCreateCommand(
  sel: CreateTabTarget,
  latestTab: ChatTab,
  approvalMode: ApprovalMode | undefined,
  get: () => ChatState,
): ChatCreateTabCommand {
  const providerType = resolveTabProviderType(latestTab);
  return {
    type: 'chat.create_tab',
    tabId: latestTab.id,
    title: latestTab.title,
    ...(providerType ? { providerType } : {}),
    ...(latestTab.model ? { model: latestTab.model } : {}),
    ...(latestTab.defaultStampModel &&
    (isBotProjectId(sel.projectId) ||
      (usesStampedChatDefault(latestTab) &&
        antigravityDefaultScope(sel.projectId, get().modelDefaults)))
      ? { defaultStampModel: latestTab.defaultStampModel }
      : {}),
    ...(latestTab.modelConfig ? { modelConfig: latestTab.modelConfig } : {}),
    ...(latestTab.planMode ? { planMode: true } : {}),
    ...(latestTab.proposalMode ? { proposalMode: latestTab.proposalMode } : {}),
    ...(latestTab.pluginSelections
      ? { pluginSelections: latestTab.pluginSelections }
      : {}),
    ...(typeof latestTab.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: latestTab.deferredToolsAllowed }
      : {}),
    ...(latestTab.interfaceMode
      ? { interfaceMode: latestTab.interfaceMode }
      : {}),
    ...(latestTab.selectedRepoId
      ? { selectedRepoId: latestTab.selectedRepoId }
      : {}),
    ...((latestTab.approvalMode ?? approvalMode)
      ? { approvalMode: latestTab.approvalMode ?? approvalMode }
      : {}),
    ...(latestTab.aiCreditsRouting
      ? { aiCreditsRouting: latestTab.aiCreditsRouting }
      : {}),
    ...(typeof latestTab.subscriptionBillingOverride === 'boolean'
      ? {
          subscriptionBillingOverride: latestTab.subscriptionBillingOverride,
        }
      : {}),
  };
}

function closeEmptyChatFor(
  projectId: string,
  emptyChatId: string,
  create: ChatCreateTabCommand,
): Extract<ChatCommand, { type: 'chat.close_tab' }> {
  const close = {
    type: 'chat.close_tab',
    tabId: emptyChatId,
    mode: 'discard_empty',
  } as const;
  if (!usesDesktopChatService(projectId)) return close;
  const replaced = {
    ...close,
    replacementTabId: create.tabId,
    replacementTab: create,
  };
  const served = CoreChatDeleteParamsSchema.shape.action.safeParse(replaced);
  return served.success && daemonChatReplacement(served.data)
    ? replaced
    : close;
}

function markOwedTab(
  key: string,
  tabId: string,
  owed: boolean,
  created: boolean,
  ownNotice?: ChatStateNotice,
): void {
  chatStoreApi().setState((state) => {
    const scope = state.worktreeChats[key];
    const tab = scope?.tabs.find((candidate) => candidate.id === tabId);
    const notice = state.chatStateNotices[key];
    const dropNotice =
      created &&
      notice !== undefined &&
      (notice.failedCreateId === tabId || notice === ownNotice);
    const remark =
      tab !== undefined && (tab.pendingInitialCreation === true) !== owed;
    if (!scope || (!remark && !dropNotice)) return {};
    const chatStateNotices = { ...state.chatStateNotices };
    if (dropNotice) delete chatStateNotices[key];
    return {
      ...(remark
        ? {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...scope,
                tabs: scope.tabs.map((candidate): ChatTab =>
                  candidate.id === tabId
                    ? {
                        ...candidate,
                        pendingInitialCreation: owed ? true : undefined,
                      }
                    : candidate,
                ),
              },
            },
          }
        : {}),
      ...(dropNotice ? { chatStateNotices } : {}),
    };
  });
}

function markKeptHookTab(
  key: string,
  tabId: string,
  hookTabSave: ChatTab['hookTabSave'],
): void {
  chatStoreApi().setState((state) => {
    const scope = state.worktreeChats[key];
    if (!scope?.tabs.some((tab) => tab.id === tabId)) return {};
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: {
          ...scope,
          tabs: scope.tabs.map((tab): ChatTab =>
            tab.id === tabId ? { ...tab, hookTabSave } : tab,
          ),
        },
      },
    };
  });
}

export function saveKeptHookTab(
  target: WorktreeSelection,
  tabId: string,
  get: () => ChatState,
): void {
  const { projectId, worktreeId } = target;
  const scope = { projectId, worktreeId };
  if (
    !isScopeRevisionedLive(get(), projectId, worktreeId) &&
    !revisionedChatStateSupported()
  )
    return;
  const key = worktreeKey(scope);
  let maybeSaved = false;
  const create = async (): Promise<ChatCommandDisposition> => {
    if (!(await waitForChatScopeLive(projectId, worktreeId)))
      return 'transport_failed';
    const chats = get().worktreeChats[key];
    const tab = chats?.tabs.find((candidate) => candidate.id === tabId);
    if (!chats || !tab) return 'transport_failed';
    const savesBehind =
      chats.activeTabId !== '' &&
      chats.activeTabId !== tabId &&
      readRemoteControlContext().mode !== 'remote';
    const selection = beginOptimisticActiveTabSelection(
      projectId,
      worktreeId,
      chats.activeTabId,
    );
    let revision = 0;
    const answer: { sent?: true; outcome?: ChatCommandResult['outcome'] } = {};
    const onResult = (result: ChatCommandResult): void => {
      revision = result.revision;
    };
    const disposition = await get().dispatchChatCommand(
      scope,
      {
        ...newTabCreateCommand(scope, tab, undefined, get),
        ...(savesBehind ? { activate: false } : {}),
      },
      {
        onSubmit: (): void => {
          answer.sent = true;
        },
        onResult: (result): void => {
          onResult(result);
          answer.outcome = result.outcome;
        },
        failureNotice: {
          title: CHAT_CREATE_FAILED_TITLE,
          scope: 'worktree',
          failedCreateId: tabId,
        },
      },
    );
    if (disposition === 'accepted') {
      settleOwedTabCreation(projectId, worktreeId, tabId);
      markOwedTab(key, tabId, false, true);
      markKeptHookTab(key, tabId, undefined);
      const shown = get().worktreeChats[key]?.activeTabId;
      if (!savesBehind && shown && shown !== tabId)
        await get().dispatchChatCommand(
          scope,
          { type: 'chat.activate_tab', tabId: shown },
          { onResult, acceptNotFound: true },
        );
    } else if (answer.sent) {
      const refused =
        answer.outcome === 'rejected' || answer.outcome === 'not_found';
      if (refused)
        refuseOwedTabCreation(projectId, worktreeId, tabId, !maybeSaved);
      else maybeSaved = true;
      markOwedTab(
        key,
        tabId,
        true,
        true,
        answer.outcome === 'rejected' ? undefined : get().chatStateNotices[key],
      );
      markKeptHookTab(key, tabId, refused ? 'refused' : 'failed');
    }
    confirmOptimisticActiveTabSelection(
      projectId,
      worktreeId,
      selection,
      revision,
    );
    return disposition;
  };
  const save = (): void => {
    markKeptHookTab(key, tabId, 'pending');
    registerPendingTabCreation(projectId, worktreeId, tabId, create());
  };
  oweTabCreation(projectId, worktreeId, tabId, save);
  markOwedTab(key, tabId, true, false);
  keepStarterWithText(
    {
      ...scope,
      modelExplicitlyChosen: get().worktreeChats[key]?.tabs.find(
        ({ id }) => id === tabId,
      )?.modelExplicitlyChosen,
    },
    tabId,
  );
  save();
}

const NEW_CHAT_CLOSE_LIMIT_MS = 15_000;

async function discardNewChat(target: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<boolean> {
  const { projectId, worktreeId, chatId } = target;
  const key = worktreeKey(target);
  const api = chatStoreApi();
  const close = beginNewChatClose(key, chatId);
  const isLive = (): boolean =>
    api.getState().chatStateSync[key]?.phase === 'live';
  const giveUp = (): void => {
    if (!isCloseCurrent(close)) return close.end();
    close.end();
    if (close.live) refreshChatScopeRevisioned(projectId, worktreeId);
  };
  const timer = setTimeout(giveUp, NEW_CHAT_CLOSE_LIMIT_MS);
  try {
    if (!isLive())
      await new Promise<void>((resolve) => {
        const done = (): void => {
          stop();
          resolve();
        };
        const stop = api.subscribe(() => {
          if (!isLive()) return;
          close.live = true;
          done();
        });
        void close.settled.then(done);
      });
    if (!isCloseCurrent(close)) return false;
    close.live = true;
    await pendingTabCreation(projectId, worktreeId, chatId);
    if (!isCloseCurrent(close)) return false;
    close.sent = true;
    const outcome = await api.getState().dispatchChatCommand(
      { projectId, worktreeId },
      { type: 'chat.close_tab', tabId: chatId, mode: 'discard_empty' },
      {
        acceptNotFound: true,
        callerReportsFailure: true,
        onResult: (result): void => {
          if (result.outcome === 'applied' && isCloseCurrent(close))
            forgetChatPick(key, chatId);
        },
      },
    );
    if (outcome === 'rejected') giveUp();
    return outcome === 'accepted';
  } finally {
    clearTimeout(timer);
    close.end();
  }
}

function returnStashIfListedAgain(
  target: { projectId: string; worktreeId: string; chatId: string },
  entries: readonly PromptStashEntry[],
): () => void {
  const { projectId, worktreeId, chatId } = target;
  const key = worktreeKey(target);
  let rereading = false;
  const stop = chatStoreApi().subscribe((state, previous) => {
    const chats = state.worktreeChats[key];
    const sync = state.chatStateSync[key];
    if (
      chats === previous.worktreeChats[key] &&
      sync === previous.chatStateSync[key]
    )
      return;
    if (chats?.tabs.some((tab) => tab.id === chatId)) {
      stop();
      returnPromptStash(
        chatId,
        entries,
        promptStashScope(projectId, worktreeId),
      );
      return;
    }
    if (isNewChatClosing(key, chatId)) return;
    if (sync?.phase !== 'live') rereading = true;
    else if (rereading) stop();
  });
  return stop;
}

export function closeOwedNewChat(
  target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  },
  batch = false,
): boolean {
  const { projectId, worktreeId, chatId } = target;
  if (owedTabCreationState(projectId, worktreeId, chatId) === undefined)
    return false;
  const key = worktreeKey(target);
  const before = chatStoreApi().getState();
  const newChat = before.worktreeChats[key]?.tabs.find(
    (tab) => tab.id === chatId,
  );
  if (!newChat) return false;
  const blocker = getChatTabCloseBlocker(newChat, projectId, worktreeId);
  if (blocker !== null) {
    if (!batch) notifyCloseBlocked([blocker]);
    return !batch;
  }
  const neverSaved =
    newChat.pendingInitialCreation === true &&
    isNewChatNeverSaved(projectId, worktreeId, chatId);
  settleOwedTabCreation(projectId, worktreeId, chatId);
  forgetUnsavedChat(chatId);
  if (newChat.messages.length > 0 || chatTabHasConversationContent(newChat)) {
    markOwedTab(key, chatId, false, true);
    return false;
  }
  removeOwnChatDrafts(
    chatId,
    before.tabDrafts[chatId],
    ...(forgetReturnedDraft(chatId) ?? []),
  );
  const stashed = takePromptStash(chatId);
  forgetClosedLayoutChoice(key, [chatId]);
  let leftNoChat = false;
  chatStoreApi().setState((state) => {
    const scope = state.worktreeChats[key];
    const index = scope?.tabs.findIndex((tab) => tab.id === chatId) ?? -1;
    if (!scope || index < 0) return {};
    const tabs = relabelFileTabs(scope.tabs.filter((tab) => tab.id !== chatId));
    leftNoChat = !tabs.some((tab) => tab.kind !== 'file');
    const neighbour = tabs[Math.min(index, tabs.length - 1)]?.id;
    const editable = tabs.find((tab) => tab.kind !== 'file')?.id;
    const tabDrafts = { ...state.tabDrafts };
    const composerTextPresent = { ...state.composerTextPresent };
    const pendingEditorSelections = { ...state.pendingEditorSelections };
    const tabDraftRestoreFailures = { ...state.tabDraftRestoreFailures };
    delete tabDrafts[chatId];
    delete tabDraftRestoreFailures[chatId];
    delete composerTextPresent[chatId];
    delete pendingEditorSelections[chatId];
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: {
          ...scope,
          tabs,
          ...(scope.activeTabId === chatId
            ? { activeTabId: neighbour ?? '' }
            : {}),
          ...(scope.lastActiveEditableChatId === chatId
            ? { lastActiveEditableChatId: editable }
            : {}),
        },
      },
      chatStateNotices: pruneClosedChatNotice(
        state.chatStateNotices,
        key,
        tabs,
      ),
      tabDrafts,
      tabDraftRestoreFailures,
      composerTextPresent,
      pendingEditorSelections,
    };
  });
  if (neverSaved) forgetChatPick(key, chatId);
  else {
    const forgetStash =
      stashed.length > 0
        ? returnStashIfListedAgain(target, stashed)
        : undefined;
    void discardNewChat(target)
      .then((closed) => {
        if (closed) forgetStash?.();
      })
      .catch((error: unknown) => {
        reportClientAppError(error, {
          source: 'chat_tabs.close_owed_new_chat',
        });
      });
  }
  if (leftNoChat && !batch) {
    void chatStoreApi()
      .getState()
      .ensureWorktreeHasChatTab(
        { projectId, worktreeId },
        { preserveActiveTab: true },
      );
  }
  return true;
}

export function restoreUnsavedChats(target: {
  projectId: string;
  worktreeId: string;
}): void {
  const { projectId, worktreeId } = target;
  if (!usesDesktopChatService(projectId) || !revisionedChatStateSupported())
    return;
  const key = worktreeKey(target);
  const { getState, setState } = chatStoreApi();
  let restoredAfter: string | undefined;
  for (const chat of unsavedChatsIn(projectId, worktreeId)) {
    if (
      getState().worktreeChats[key]?.tabs.some(({ id }) => id === chat.id) ||
      isNewChatClosing(key, chat.id)
    )
      continue;
    appendNewTab(
      { ...chat, restored: true, restoredAfter },
      setState,
      getState,
    );
    restoredAfter = chat.id;
  }
}

function keepChatUntilSaved(sel: CreateTabTarget, tab: ChatTab): void {
  keepUnsavedChat({
    projectId: sel.projectId,
    worktreeId: sel.worktreeId,
    id: tab.id,
    title: tab.title,
    model: tab.model,
    modelExplicitlyChosen: sel.modelExplicitlyChosen,
    thinkingLevel: tab.thinkingLevel,
    modelConfig: tab.modelConfig,
    interfaceMode: tab.interfaceMode,
    pluginSelections: tab.pluginSelections,
    selectedRepoId: tab.selectedRepoId,
    deferredToolsAllowed: tab.deferredToolsAllowed,
    planMode: tab.planMode,
    approvalMode: tab.approvalMode,
  });
}

export function keepStarterWithText(
  target: CreateTabTarget,
  tabId: string,
): void {
  if (!usesDesktopChatService(target.projectId)) return;
  const key = worktreeKey(target);
  let seen: readonly unknown[] = [];
  const stop = chatStoreApi().subscribe((state) => {
    const scope = state.worktreeChats[key];
    const tab = scope?.tabs.find(({ id }) => id === tabId);
    if (!tab?.pendingInitialCreation) {
      stop();
      if (scope) forgetUnsavedChat(tabId);
      return;
    }
    const now = [
      tab,
      state.composerTextPresent[tabId],
      state.tabDrafts[tabId],
    ] as const;
    if (now.every((value, index) => value === seen[index])) return;
    seen = now;
    if (
      state.composerTextPresent[tabId] === true ||
      draftHasContent(state.getTabDraft(tabId) ?? []) ||
      holdsSavedMessage(tabId)
    )
      keepChatUntilSaved(target, tab);
    else forgetUnsavedChat(tabId);
  });
}

export function appendNewTab(
  sel: CreateTabTarget & { restoredAfter?: string | undefined },
  set: (
    partial:
      | ChatState
      | Partial<ChatState>
      | ((state: ChatState) => ChatState | Partial<ChatState>),
  ) => void,
  get: () => ChatState,
  id?: string,
): void {
  if (isCloudTaskDeleted(sel)) return;
  const key = worktreeKey(sel);
  const pluginDefaults = getDefaultPlugins(
    sel.projectId,
    sel.worktreeId,
    get().worktreeDefaultPlugins,
  );
  const resolvedDefaults =
    (sel.model && sel.thinkingLevel) || isWebCoreScope(sel.projectId)
      ? {}
      : resolveTabDefaults(sel.projectId, get().modelDefaults);
  const defaultModel = resolvedDefaults.model;
  const defaultProviderType = resolvedDefaults.providerType;
  const defaultThinking = resolvedDefaults.thinkingLevel;
  const defaultModelConfig = resolvedDefaults.modelConfig;
  const requestedModel =
    sel.model !== undefined && isInheritingAgentModel(sel.model)
      ? pinInheritingAgentModel(
          sel.model,
          defaultModel ??
            resolveTabDefaults(sel.projectId, get().modelDefaults).model,
        )
      : sel.model;
  const model = requestedModel ?? defaultModel;
  const selectedSpeed = readCodexSpeedRecord(
    sel.modelConfig,
    sel.codexFastModeEnabled,
  );
  const selectionModelConfig = mergeAgentModelConfig(defaultModelConfig, {
    ...withoutCodexSpeed(sel.modelConfig),
    ...(selectedSpeed === undefined ? {} : { speed: selectedSpeed }),
  });
  const thinkingLevel =
    sel.thinkingLevel ?? selectionModelConfig.thinkingLevel ?? defaultThinking;
  const provider = model
    ? (getProviderForModel(model) ??
      (sel.model === undefined ? defaultProviderType : undefined))
    : defaultProviderType;
  const modelConfig = provider
    ? resolveProviderModelConfig(
        provider,
        { thinkingLevel, modelConfig: selectionModelConfig },
        get().modelDefaults?.modelConfigDefaultsByProvider,
      )
    : {
        thinkingLevel:
          selectionModelConfig.thinkingLevel ?? thinkingLevel ?? 'high',
        ...codexSpeedFields(DEFAULT_CODEX_SPEED),
      };
  const pluginSelections = withRequiredPluginSelectionsForTarget(
    sel.projectId,
    sel.worktreeId,
    sel.pluginSelections ?? pluginDefaults,
  );
  const defaultChatInterfaceMode = resolveDefaultChatInterfaceMode(
    sel.projectId,
    get().modelDefaults,
  );
  const requestedInterfaceMode = sel.interfaceMode ?? defaultChatInterfaceMode;
  const baseTab = createEmptyTab({
    pluginSelections,
    model,
    thinkingLevel,
    defaultChatInterfaceMode: requestedInterfaceMode,
    modelConfig,
    providerTypeHint: provider,
    fastModeExplicit: selectedSpeed !== undefined,
    deferredToolsAllowed:
      sel.deferredToolsAllowed ??
      resolveDeferredToolsAllowedDefault(
        sel.projectId,
        sel.worktreeId,
        get().deferredToolsDefaults,
      ),
    billingSeed: resolveBillingSeed(get().modelDefaults, sel.projectId),
    modelExplicitlyChosen: sel.modelExplicitlyChosen === true,
    defaultStampModel: model,
    ...newChatPluginDefaultsStamp(sel.projectId),
  });
  const resolvedId = id ?? sel.id;
  const tab: ChatTab = {
    ...baseTab,
    ...(sel.planMode !== undefined ? { planMode: sel.planMode } : {}),
    ...(sel.approvalMode ? { approvalMode: sel.approvalMode } : {}),
    ...(resolvedId ? { id: resolvedId } : {}),
    ...(sel.title ? { title: sel.title } : {}),
    ...(sel.selectedRepoId && sel.selectedRepoId !== WORKSPACE_ROOT_REPO_ID
      ? { selectedRepoId: sel.selectedRepoId }
      : {}),
  };
  const retries = usesDesktopChatService(sel.projectId);
  const sync = get().chatStateSync[key];
  const restored = sel.restored === true;
  const newChat =
    retries &&
    (restored || !resolvedId || sel.newChatPress === true) &&
    !sel.replaceActiveEmpty;
  const waitForList =
    newChat &&
    sync?.phase !== 'live' &&
    (restored || sync !== undefined || !hydratedKeys.has(key)) &&
    revisionedChatStateSupported();
  const revisioned =
    waitForList || isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId);
  const explicitNewChat = newChat && !restored && !sel.automaticReplacement;
  if (explicitNewChat) {
    if (resolvedId) recordEntryTab(key, tab.id);
    else recordExplicitEntryTab(key, tab.id);
  }
  const activationToken = revisioned
    ? beginOptimisticActiveTabSelection(sel.projectId, sel.worktreeId, tab.id)
    : undefined;
  const earlierClose = reopenClosingNewChat(key, tab.id);
  let replacedEmptyTabId: string | undefined;
  noteChatCreatedInSession(tab.id);
  set((state) => {
    const wc = state.worktreeChats[key];
    const activeTab = wc?.tabs.find(
      (candidate) => candidate.id === wc.activeTabId,
    );
    const replaceActiveEmpty =
      sel.replaceActiveEmpty === true && isPristineChatTab(activeTab, state);
    replacedEmptyTabId = replaceActiveEmpty ? activeTab.id : undefined;
    const updated = {
      ...wc,
      tabs: replaceActiveEmpty
        ? (wc?.tabs.map((candidate) =>
            candidate.id === activeTab.id ? tab : candidate,
          ) ?? [tab])
        : [...(wc?.tabs ?? []), tab],
      activeTabId: tab.id,
      lastActiveEditableChatId: tab.id,
      ...(resolveTabProviderType(tab)
        ? { lastActiveChatProvider: resolveTabProviderType(tab) }
        : {}),
    };
    return {
      worktreeChats: { ...state.worktreeChats, [key]: updated },
      ...(replaceActiveEmpty && {
        chatStateNotices: pruneClosedChatNotice(
          state.chatStateNotices,
          key,
          updated.tabs,
        ),
      }),
    };
  });
  const keepsCopy = revisioned && newChat;
  if (keepsCopy) keepChatUntilSaved(sel, tab);
  const approvalModePromise = applyResolvedApprovalModeForNewTab(
    sel,
    tab.id,
    set,
    get,
  );
  if (replacedEmptyTabId !== undefined) {
    settleOwedTabCreation(sel.projectId, sel.worktreeId, replacedEmptyTabId);
    forgetUnsavedChat(replacedEmptyTabId);
  }
  const replacedTabCreation = replacedEmptyTabId
    ? pendingTabCreationDetails(
        sel.projectId,
        sel.worktreeId,
        replacedEmptyTabId,
      )
    : undefined;

  if (revisioned) {
    const scope = { projectId: sel.projectId, worktreeId: sel.worktreeId };
    let creationRevision: number | undefined;
    let submittedCommand: ChatCommandRequest | undefined;
    let recoverCreation: ((result: ChatCommandResult) => void) | undefined;
    const recovered =
      sel.projectId === PIPELINE_EDITOR_PROJECT_ID
        ? new Promise<ChatCommandResult>((resolve) => {
            recoverCreation = resolve;
          })
        : undefined;
    const sentCreates: ChatCreateTabCommand[] = [];
    let heldByHost: ChatCreateTabCommand | undefined;
    let waitNotice: ChatStateNotice | undefined;
    let replacedSettled = replacedEmptyTabId === undefined;
    let keepsRefused = false;
    const refusedInEditor = (disposition: ChatCommandDisposition): boolean => {
      if (
        disposition === 'conflict' &&
        sel.projectId === PIPELINE_EDITOR_PROJECT_ID
      )
        keepsRefused = true;
      return keepsRefused;
    };
    const listReadAgain = (): Promise<boolean> =>
      waitForChatScopeLive(sel.projectId, sel.worktreeId);
    const createFailureNotice = {
      title: CHAT_CREATE_FAILED_TITLE,
      scope: 'worktree',
      ...(retries && { failedCreateId: tab.id }),
    } as const;
    const forgetReplacedPick = (result: ChatCommandResult): void => {
      if (result.outcome === 'applied' && replacedEmptyTabId !== undefined)
        forgetChatPick(key, replacedEmptyTabId);
    };
    const previousSettled = async (): Promise<void> => {
      if (sel.restoredAfter === undefined) return;
      await Promise.allSettled([
        pendingTabCreation(sel.projectId, sel.worktreeId, sel.restoredAfter),
      ]);
    };
    const firstAttempt = async (): Promise<CreationAttempt> => {
      const approvalMode = await approvalModePromise;
      await previousSettled();
      if (earlierClose) {
        await earlierClose;
      }
      if (earlierClose || restored) {
        await refreshCreationMode(sel, tab.id, set, get);
        lastInheritedMode = tabIn(get())?.approvalMode;
      }
      const latestTab = get().worktreeChats[key]?.tabs.find(
        (candidate) => candidate.id === tab.id,
      );
      if (!latestTab || latestTab.kind === 'file') {
        return { disposition: 'transport_failed', notFound: false };
      }
      const command = newTabCreateCommand(sel, latestTab, approvalMode, get);
      sentCreates.push(command);
      let expectedRevision: number | undefined;
      let madeByClose = false;
      if (replacedEmptyTabId !== undefined) {
        const replacedCreationDisposition = await replacedTabCreation?.promise;
        if (
          replacedCreationDisposition === undefined ||
          replacedCreationDisposition === 'accepted'
        ) {
          const closeExpectedRevision =
            replacedTabCreation?.getRevision() ??
            knownChatRevision(
              key,
              replacedEmptyTabId,
              get().chatStateSync[key]?.revision,
            );
          const close = closeEmptyChatFor(
            sel.projectId,
            replacedEmptyTabId,
            command,
          );
          const closeDisposition = await get().dispatchChatCommand(
            scope,
            close,
            {
              ...(closeExpectedRevision === undefined
                ? {}
                : { expectedRevision: closeExpectedRevision }),
              acceptNotFound: true,
              onResult: (result): void => {
                forgetReplacedPick(result);
                expectedRevision = result.revision;
                madeByClose =
                  close.replacementTab !== undefined &&
                  result.outcome === 'applied';
              },
              failureNotice: createFailureNotice,
            },
          );
          if (refusedInEditor(closeDisposition)) {
            replacedSettled = true;
            expectedRevision = undefined;
            if (!(await listReadAgain()))
              return { disposition: closeDisposition, notFound: false };
          } else if (closeDisposition !== 'accepted') {
            return { disposition: closeDisposition, notFound: false };
          }
        }
        replacedSettled = true;
      }
      let notFound = false;
      const answer: { outcome?: ChatCommandResult['outcome'] } = {};
      const save = (): Promise<ChatCommandDisposition> =>
        get().dispatchChatCommand(scope, command, {
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          failureNotice: createFailureNotice,
          ...(recovered && {
            onSubmit: (
              command: ChatCommandRequest,
            ): Promise<ChatCommandResult> => {
              submittedCommand = command;
              return recovered;
            },
          }),
          onResult: (result): void => {
            creationRevision = result.revision;
            notFound = result.outcome === 'not_found';
            answer.outcome = result.outcome;
            if (madeByClose && result.outcome === 'already_applied')
              confirmFirstChatMode(key, tab.id, command.approvalMode);
          },
          ...(activationToken === undefined
            ? {}
            : {
                reconcile: (result): void =>
                  confirmOptimisticActiveTabSelection(
                    sel.projectId,
                    sel.worktreeId,
                    activationToken,
                    result.revision,
                  ),
                rollback: (): void => {
                  if (!retries) releaseActivation();
                },
              }),
        });
      let disposition = await save();
      if (
        expectedRevision !== undefined &&
        !notFound &&
        refusedInEditor(disposition) &&
        (await listReadAgain())
      ) {
        expectedRevision = undefined;
        disposition = await save();
      }
      return {
        disposition,
        notFound,
        ...(answer.outcome === 'rejected'
          ? { refusedByHost: true as const }
          : {}),
      };
    };

    const owed = { projectId: sel.projectId, worktreeId: sel.worktreeId };
    const releaseActivation = (): void => {
      if (activationToken !== undefined)
        rollbackOptimisticActiveTabSelection(
          sel.projectId,
          sel.worktreeId,
          activationToken,
        );
    };
    let stopWatching: (() => void) | undefined;
    let maybeSaved = false;
    const present = (state: ChatState): boolean =>
      state.worktreeChats[key]?.tabs.some(
        (candidate) => candidate.id === tab.id && candidate.kind !== 'file',
      ) === true;
    const settleOwed = (): void => {
      settleOwedTabCreation(owed.projectId, owed.worktreeId, tab.id);
      stopWatching?.();
      stopWatching = undefined;
    };
    const watch = (): void => {
      if (stopWatching) return;
      const isLoss = (phase: string | undefined): boolean =>
        phase !== 'live' && phase !== 'refreshing';
      let lost = waitForList || isLoss(get().chatStateSync[key]?.phase);
      const marked = tabIn(get());
      let kept: ChatTab | undefined;
      let wanted =
        marked?.pendingInitialCreation === true ? wantedOf(marked) : undefined;
      stopWatching = chatStoreApi().subscribe((state) => {
        const current = tabIn(state);
        if (!current && state.worktreeChats[key]) forgetUnsavedChat(tab.id);
        if (
          !current ||
          !owedTabCreationState(owed.projectId, owed.worktreeId, tab.id)
        ) {
          settleOwed();
          return;
        }
        if (current.pendingInitialCreation === true) {
          wanted = wantedOf(current);
          if (keepsCopy && current !== kept) {
            kept = current;
            keepChatUntilSaved(sel, current);
          }
        } else if (wanted !== undefined) {
          keepOwedThroughRead(current, wanted);
          return;
        }
        const phase = state.chatStateSync[key]?.phase;
        if (phase !== 'live') {
          if (isLoss(phase)) lost = true;
          return;
        }
        if (!lost) return;
        lost = false;
        queueMicrotask(() => {
          if (
            owedTabCreationState(owed.projectId, owed.worktreeId, tab.id) ===
            'owed'
          ) {
            void pendingTabCreation(owed.projectId, owed.worktreeId, tab.id);
          }
        });
      });
    };
    const tabIn = (state: ChatState): ChatTab | undefined =>
      state.worktreeChats[key]?.tabs.find(
        (candidate) => candidate.id === tab.id && candidate.kind !== 'file',
      );
    const keepOwedThroughRead = (
      current: ChatTab,
      wanted: WantedSettings,
    ): void => {
      const approvalMode = narrowerApprovalMode(
        wanted.approvalMode,
        current.approvalMode,
      );
      const planOn = wanted.planMode === true || current.planMode === true;
      heldByHost = newTabCreateCommand(sel, current, undefined, get);
      chatStoreApi().setState((state) => {
        const chats = state.worktreeChats[key];
        if (!chats) return {};
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...chats,
              tabs: chats.tabs.map((candidate): ChatTab =>
                candidate.id === tab.id
                  ? {
                      ...candidate,
                      pendingInitialCreation: true,
                      ...(approvalMode === undefined ? {} : { approvalMode }),
                      ...(planOn ? { planMode: true } : {}),
                    }
                  : candidate,
              ),
            },
          },
        };
      });
    };
    const settleAttempt = ({
      disposition,
      notFound,
      refusedByHost,
    }: CreationAttempt): void => {
      if (!retries && !keepsRefused) return;
      const state = get();
      if (
        disposition === 'accepted' ||
        !present(state) ||
        (disposition === 'conflict' && notFound)
      ) {
        settleOwed();
        if (disposition === 'accepted' || state.worktreeChats[key])
          forgetUnsavedChat(tab.id);
        markOwedTab(key, tab.id, false, disposition === 'accepted', waitNotice);
        if (disposition !== 'accepted') releaseActivation();
        return;
      }
      markOwedTab(key, tab.id, true, false);
      if (disposition === 'rejected' && refusedByHost === true) {
        oweTabCreation(
          owed.projectId,
          owed.worktreeId,
          tab.id,
          () => undefined,
        );
        refuseOwedTabCreation(
          owed.projectId,
          owed.worktreeId,
          tab.id,
          !maybeSaved,
        );
        stopWatching?.();
        stopWatching = undefined;
        return;
      }
      maybeSaved = true;
      oweTabCreation(owed.projectId, owed.worktreeId, tab.id, retry);
      watch();
    };
    let lastInheritedMode: ApprovalMode | undefined;
    function retry(): void {
      let retryRevision: number | undefined;
      const attempt = (async (): Promise<ChatCommandDisposition> => {
        const approvalMode = await approvalModePromise;
        if (waitForList && get().chatStateSync[key]?.phase !== 'live')
          return 'transport_failed';
        await previousSettled();
        const phase = get().chatStateSync[key]?.phase;
        if (waitForList && phase !== 'live' && phase !== 'refreshing')
          return 'transport_failed';
        let expectedRevision: number | undefined;
        if (!replacedSettled && replacedEmptyTabId !== undefined) {
          const closeDisposition = await get().dispatchChatCommand(
            scope,
            {
              type: 'chat.close_tab',
              tabId: replacedEmptyTabId,
              mode: 'discard_empty',
            },
            {
              acceptNotFound: true,
              onResult: (result): void => {
                forgetReplacedPick(result);
                expectedRevision = result.revision;
              },
              failureNotice: createFailureNotice,
            },
          );
          if (closeDisposition === 'transport_failed') {
            settleAttempt({ disposition: closeDisposition, notFound: false });
            return closeDisposition;
          }
          if (closeDisposition !== 'accepted') expectedRevision = undefined;
          replacedSettled = true;
        }
        if (
          heldByHost === undefined &&
          tabIn(get())?.approvalMode === (lastInheritedMode ?? approvalMode)
        ) {
          await refreshCreationMode(sel, tab.id, set, get);
          lastInheritedMode = tabIn(get())?.approvalMode;
        }
        const latestTab = get().worktreeChats[key]?.tabs.find(
          (candidate) => candidate.id === tab.id,
        );
        if (!latestTab || latestTab.kind === 'file') {
          settleOwed();
          return 'transport_failed';
        }
        let notFound = false;
        const answer: { outcome?: ChatCommandResult['outcome'] } = {};
        const command = newTabCreateCommand(sel, latestTab, approvalMode, get);
        sentCreates.push(command);
        const disposition = await get().dispatchChatCommand(scope, command, {
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          failureNotice: createFailureNotice,
          onResult: (result): void => {
            retryRevision = result.revision;
            notFound = result.outcome === 'not_found';
            answer.outcome = result.outcome;
          },
          ...(activationToken === undefined
            ? {}
            : {
                reconcile: (result): void =>
                  confirmOptimisticActiveTabSelection(
                    sel.projectId,
                    sel.worktreeId,
                    activationToken,
                    result.revision,
                  ),
              }),
        });
        if (disposition === 'accepted') {
          const now = get().worktreeChats[key]?.tabs.find(
            (candidate) => candidate.id === tab.id,
          );
          if (now && now.kind !== 'file') {
            const settings = await sendSettingsSince(
              scope,
              newTabCreateCommand(sel, now, approvalMode, get),
              answer.outcome === 'already_applied'
                ? heldByHost
                  ? [heldByHost]
                  : sentCreates.filter((sent) => sent !== command)
                : [command],
            );
            if (
              (settings === 'failed' || settings === 'mode_failed') &&
              waitNotice === undefined
            ) {
              chatStoreApi().setState((state) => {
                const written = withCommandFailedNotice(
                  state.chatStateNotices,
                  key,
                  {
                    kind: 'command_failed',
                    message: CHAT_STATE_COMMAND_FAILED_NOTICE,
                    title: CHAT_STATE_COMMAND_FAILED_TITLE,
                    chatId: tab.id,
                  },
                );
                if ('chatStateNotices' in written)
                  waitNotice = written.chatStateNotices[key];
                return written;
              });
            }
            if (settings === 'failed' || settings === 'mode_failed') {
              settleAttempt({ disposition: 'transport_failed', notFound });
              return 'transport_failed';
            }
            if (settings === 'refused')
              refreshChatScopeRevisioned(sel.projectId, sel.worktreeId);
          }
        }
        settleAttempt({
          disposition,
          notFound,
          ...(answer.outcome === 'rejected'
            ? { refusedByHost: true as const }
            : {}),
        });
        return disposition;
      })();
      registerPendingTabCreation(
        sel.projectId,
        sel.worktreeId,
        tab.id,
        attempt,
        () => retryRevision,
      );
    }

    if (waitForList && get().chatStateSync[key]?.phase !== 'live') {
      oweTabCreation(owed.projectId, owed.worktreeId, tab.id, retry);
      markOwedTab(key, tab.id, true, false);
      watch();
    } else {
      const creation = (async (): Promise<ChatCommandDisposition> => {
        const attempt = await firstAttempt();
        settleAttempt(attempt);
        return attempt.disposition;
      })();
      if (activationToken !== undefined && !retries) {
        void creation.then((disposition) => {
          if (disposition !== 'accepted') releaseActivation();
        });
      }
      registerPendingTabCreation(
        sel.projectId,
        sel.worktreeId,
        tab.id,
        creation,
        () => creationRevision,
        () => submittedCommand,
        recoverCreation,
      );
    }
  }
  if (!revisioned || waitForList) {
    void approvalModePromise.catch(() => undefined);
  }

  const failedFirstRead = waitForList && sync?.phase === 'refresh_error';
  if (
    !restored &&
    !hydratedKeys.has(key) &&
    (!failedFirstRead || explicitNewChat)
  ) {
    void get().loadTabsForTarget(sel.projectId, sel.worktreeId);
  }

  scheduleEmptyTabPluginSelectionSanitization({
    projectId: sel.projectId,
    worktreeId: sel.worktreeId,
    chatId: tab.id,
    providerType: resolveDiscoveryProviderType(tab),
  });
  requestTabDiscovery({
    projectId: sel.projectId,
    worktreeId: sel.worktreeId,
    chatId: tab.id,
    pluginSelections: tab.pluginSelections,
    providerType: resolveDiscoveryProviderType(tab),
  });
}
