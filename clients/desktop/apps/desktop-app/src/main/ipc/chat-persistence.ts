import {
  isDaemonRoutableWindowSender,
  unservedChatReader,
} from '../canopy-runtime/daemon-routable-caller';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  chatLifecycleScopeReserved,
  isDaemonServedWorkflowChatScope,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { isRetiredCodeReviewChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { retiredChatScopeReason } from '../lib/retired-chat-scope-guard';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  pairedChatRequest,
  pairedRequestForSender,
  pairedComputerMayClose,
  pairedDeviceMayMarkChats,
  PairedChatRefusedError,
  readChatForPairedComputer,
  type PairedChatRequest,
} from '../remote-control/host/paired-chat-access';
import {
  cutPairedArchivedTab,
  cutPairedTabsFile,
  cutRestoredFields,
  readTabsPastLostChanges,
} from '../remote-control/host/paired-chat-fields';
import {
  chatIdsOf,
  readPairedRestoredSettings,
  readPairedSendTimes,
  withPairedSendTimes,
} from '../remote-control/host/paired-send-times';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { IdentifierValidationError } from '../lib/identifier-validation-error';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import {
  IPC_CHANNELS,
  type ApprovalMode,
  type ArchivedChatSummary,
  type ChatAdhocMigrateTabsRequest,
  type ChatAdhocMigrateTabsResponse,
  type ChatArchiveTabRequest,
  type ChatFlushScopeRequest,
  type ChatForkOpenWorktreeTabsRequest,
  type ChatForkOpenWorktreeTabsResponse,
  type ChatForkedTabBinding,
  type ChatLoadTabsRequest,
  type ChatLoadArchivesRequest,
  type ChatMarkAllArchivesReadRequest,
  type ChatMarkArchiveReadRequest,
  type ChatReadArchiveRequest,
  type ChatReadArchiveResponse,
  type ChatRestoreArchiveRequest,
  type ChatRestoreArchiveResponse,
  type ChatTabsFile,
  type ChatCommandRequest,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { type ChatTabsWriteDelta } from '../lib/chat-tabs';
import {
  forkOpenWorktreeTabs,
  SourceApprovalChangedDuringBranchError,
} from '../lib/worktree-open-tabs-fork';
import { isPersistedChatTab } from '../lib/chat-tabs-reader';
import { normalizeWorkspaceChatsForInheritedPluginDefaults } from '../lib/inherited-plugin-defaults-normalization';
import { setBeforeProjectPluginDefaultsChangeHandler } from '../lib/workspace-persistence';
import { outsideW5CommitScope } from '../lib/w5-commit-scope';
import { outsideStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import { logMainProcessError } from '../lib/main-process-logging';
import { chatStateConstructionRefusal } from '../services/chat-state-construction-gate';
import { getPipelineRunChatLinks } from '../services/pipeline-run-chat-links';
import { isSessionChatArchived } from '../services/session-chat-scope-reads';
import { sendToWindow } from '../lib/window-send';
import { registerIpcHandler } from './register';
import {
  listChatArchivesOnDaemon,
  readChatWorkspaceType,
  routesChatArchiveReadToDaemon,
} from '../canopy-runtime/daemon-chat-archive-route';
import { archivedTabForWindow } from '../canopy-runtime/daemon-chat-stored-attachments';
import { readArchivedChatTabOnDaemon } from '../canopy-runtime/daemon-archived-chat-tab';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../canopy-runtime/core-chat-command-adapter';
import type { DesktopCanopyRuntimeAccessors } from './index';
import {
  validateId,
  validateMessageAnchorId,
  validateWorktreeChatScope,
} from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  getAdmittedChatStateService,
  getChatStateService,
} from '../services/chat-state-service';
import type { ChatStateCommandPort } from '@canopy/desktop-shared/types';
import {
  createChatScopeRoute,
  flushDaemonChatScope,
} from '../canopy-runtime/daemon-chat-scope-route';
import { restoreArchiveForPairedComputer } from '../canopy-runtime/paired-restore-dispatch';
import {
  closeChatForRemoteDevice,
  REMOTE_CLOSE_REVOKED_REASON,
  REMOTE_CLOSE_SCOPE_REASON,
} from '../canopy-runtime/remote-chat-close';
import { dispatchPairedMark } from '../canopy-runtime/paired-mark-dispatch';
import {
  REMOTE_SETTINGS_FIELD_REASON,
  REMOTE_SETTINGS_REVOKED_REASON,
} from '../canopy-runtime/remote-chat-settings-dispatch';
import { adhocMigrateTabsOnDaemon } from '../canopy-runtime/daemon-chat-adhoc-migrate-route';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { registerLedgerChatArchivedSource } from '../ledger/session-end-sweep-ports';
import {
  ACCOUNT_MCP_REF_LOADER_WAIT,
  normalizeAccountMcpSelections,
  normalizeAccountMcpTombstones,
} from '../mcp/account-catalog';
import { hasLegacyAccountMcpRefs } from '@canopy/desktop-shared/lib/effective-plugin-selections';

const COWORK_META_NUDGE_INTERVAL_MS = 1_000;
const coworkMetaNudges = new Map<
  string,
  { timer: NodeJS.Timeout | null; lastEmitMs: number }
>();

function scheduleCoworkMetaNudge(
  workspaceId: string,
  getWindow: () => BrowserWindow | null,
): void {
  let state = coworkMetaNudges.get(workspaceId);
  if (!state) {
    state = { timer: null, lastEmitMs: 0 };
    coworkMetaNudges.set(workspaceId, state);
  }
  if (state.timer) {
    return;
  }
  const nudgeState = state;
  const delay = Math.max(
    0,
    COWORK_META_NUDGE_INTERVAL_MS - (Date.now() - nudgeState.lastEmitMs),
  );
  nudgeState.timer = setTimeout(() => {
    nudgeState.timer = null;
    nudgeState.lastEmitMs = Date.now();
    sendToWindow(getWindow(), IPC_CHANNELS.standaloneChatMetaUpdated, {
      projectId: workspaceId,
    });
  }, delay);
}

export function nudgeCoworkWorkEntrySidebar(
  getWindow: () => BrowserWindow | null,
  projectId: string,
): void {
  if (isCoworkWorkspace(projectId)) {
    scheduleCoworkMetaNudge(projectId, getWindow);
  }
}

export function projectChatTabsMaterialization(
  getWindow: () => BrowserWindow | null,
  projectId: string,
  worktreeId: string,
  _data: ChatTabsFile,
  delta: ChatTabsWriteDelta | undefined,
): Promise<void> {
  nudgeCoworkWorkEntrySidebar(getWindow, projectId);
  try {
    getPipelineRunChatLinks().noteChatsMaterialized(
      { projectId, worktreeId },
      delta,
    );
  } catch (error) {
    logMainProcessError('Pipeline run chat link invalidation failed', error);
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  return Promise.resolve();
}

async function withAccountMcpTabRefs(
  tabsFile: ChatTabsFile,
): Promise<ChatTabsFile> {
  const legacy = (tab: PersistedChatTab): boolean =>
    hasLegacyAccountMcpRefs(tab.pluginSelections) ||
    hasLegacyAccountMcpRefs(tab.disabledGlobalPluginSelections);
  if (!tabsFile.tabs.some(legacy)) return tabsFile;
  return {
    ...tabsFile,
    tabs: await Promise.all(
      tabsFile.tabs.map(async (tab): Promise<PersistedChatTab> =>
        legacy(tab)
          ? {
              ...tab,
              pluginSelections: await normalizeAccountMcpSelections(
                tab.pluginSelections,
                undefined,
                ACCOUNT_MCP_REF_LOADER_WAIT,
              ),
              disabledGlobalPluginSelections:
                await normalizeAccountMcpTombstones(
                  tab.disabledGlobalPluginSelections,
                  ACCOUNT_MCP_REF_LOADER_WAIT,
                ),
            }
          : tab,
      ),
    ),
  };
}

async function readTabsForPairedComputer(
  runtime: DesktopCanopyRuntimeAccessors,
  request: PairedChatRequest,
  { projectId, worktreeId }: ChatLoadTabsRequest,
  chatId?: string,
): Promise<ChatTabsFile> {
  return readChatForPairedComputer({
    request,
    chat: { projectId, worktreeId, ...(chatId !== undefined && { chatId }) },
    liveOnly: chatId !== undefined,
    read: async (caller) => {
      const state = await readTabsPastLostChanges(
        { projectId, worktreeId },
        async () =>
          (
            await runtime.dispatcher.queryChatStateForLegacyIpc(
              { scope: { workspaceId: projectId, worktreeId } },
              { caller },
            )
          ).legacyResult,
      );
      const settings =
        chatId === undefined
          ? {}
          : await readPairedRestoredSettings(request, {
              projectId,
              worktreeId,
              chatId,
            });
      const tabsFile = await withAccountMcpTabRefs({
        ...state.tabsFile,
        tabs: state.tabsFile.tabs.map((tab) =>
          tab.id === chatId ? { ...tab, ...settings } : tab,
        ),
      });
      const times =
        chatId === undefined
          ? await readPairedSendTimes(
              request,
              { projectId, worktreeId },
              chatIdsOf(tabsFile),
            )
          : new Map<string, never>();
      return { ...state, tabsFile, times, settings };
    },
    cut: (state) => {
      if (state.projectId !== projectId || state.worktreeId !== worktreeId)
        throw new PairedChatRefusedError();
      const { tabsFile } = state;
      const cut = withPairedSendTimes(
        cutPairedTabsFile(
          {
            ...tabsFile,
            tabs: tabsFile.tabs.filter(
              ({ id }) => chatId === undefined || id === chatId,
            ),
          },
          { projectId, worktreeId },
        ),
        state.times,
      );
      return chatId === undefined
        ? cut
        : {
            ...cut,
            tabs: cut.tabs.map((tab) => ({
              ...tab,
              ...cutRestoredFields(state.settings),
            })),
          };
    },
  });
}

async function archiveOnDaemon(req: ChatLoadArchivesRequest): Promise<boolean> {
  return routesChatArchiveReadToDaemon(
    req.projectId,
    req.worktreeId,
    readChatWorkspaceType,
  );
}

const keepsArchiveOnDaemon = (scope: ChatLoadArchivesRequest): boolean =>
  isRetiredCodeReviewChatScope(scope.projectId) ||
  retiredChatScopeReason(scope.projectId, scope.worktreeId) === null;

async function archiveScopeOnDaemon(
  scope: ChatLoadArchivesRequest,
): Promise<boolean> {
  return (
    !isDaemonServedWorkflowChatScope(scope.projectId, scope.worktreeId) &&
    !chatLifecycleScopeReserved(scope.projectId, scope.worktreeId) &&
    keepsArchiveOnDaemon(scope) &&
    archiveOnDaemon(scope)
  );
}

async function archiveCommandOnDaemon(
  event: IpcMainInvokeEvent,
  scope: ChatLoadArchivesRequest,
  caller?: CanopyCallerDescriptor,
): Promise<boolean> {
  return (
    caller !== undefined &&
    !isRemoteBridgeSender(event.sender) &&
    isDaemonRoutableWindowSender(caller, event.sender.id) &&
    !chatLifecycleScopeReserved(scope.projectId, scope.worktreeId) &&
    (keepsArchiveOnDaemon(scope) ||
      isDaemonServedWorkflowChatScope(scope.projectId, scope.worktreeId)) &&
    archiveOnDaemon(scope)
  );
}

function resolveAdhocMigrateSender(
  event: IpcMainInvokeEvent,
  runtime: DesktopCanopyRuntimeAccessors | undefined,
): {
  readonly caller: CanopyCallerDescriptor | undefined;
  readonly senderId: number;
  readonly remoteBridge: boolean;
} {
  let caller: CanopyCallerDescriptor | undefined;
  try {
    caller = runtime?.resolveCaller(event);
  } catch {
    caller = undefined;
  }
  return {
    caller,
    senderId: event.sender.id,
    remoteBridge: isRemoteBridgeSender(event.sender),
  };
}

function refuseUnservedArchiveSender(
  event: IpcMainInvokeEvent,
  runtime: DesktopCanopyRuntimeAccessors | undefined,
): void {
  let caller: CanopyCallerDescriptor | undefined;
  try {
    caller = runtime?.resolveCaller(event);
  } catch {
    caller = undefined;
  }
  if (
    caller === undefined ||
    isRemoteBridgeSender(event.sender) ||
    !isDaemonRoutableWindowSender(caller, event.sender.id)
  )
    throw unservedChatReader();
}

function daemonArchiveTab(
  req: ChatReadArchiveRequest,
): Promise<ChatReadArchiveResponse['tab']> {
  return readArchivedChatTabOnDaemon({
    projectId: req.projectId,
    worktreeId: req.worktreeId,
    chatId: req.chatId,
    fullTranscript: req.fullTranscript === true,
  });
}

async function archiveSummaries(
  req: ChatLoadArchivesRequest,
): Promise<ArchivedChatSummary[]> {
  const scope = { projectId: req.projectId, worktreeId: req.worktreeId };
  if (!(await archiveOnDaemon(scope))) throw chatStateConstructionRefusal();
  return (await listChatArchivesOnDaemon(scope)).archives;
}

function chatStatePortOf(
  runtime: DesktopCanopyRuntimeAccessors | undefined,
): ChatStateCommandPort {
  const port = runtime?.dispatcher.daemonChatStatePort;
  if (!port) throw chatStateConstructionRefusal();
  return port;
}

let flushRoute: ReturnType<typeof createChatScopeRoute> | undefined;

export function registerChatPersistenceHandlers(
  _getWindow?: () => BrowserWindow | null,
  runtime?: DesktopCanopyRuntimeAccessors,
): void {
  registerLedgerChatArchivedSource((target, chatId) =>
    isSessionChatArchived(target.projectId, target.worktreeId, chatId),
  );
  setBeforeProjectPluginDefaultsChangeHandler(
    (workspaceId, previousDefaults, previousProjectTombstones) =>
      outsideStorageAdmission(() =>
        outsideW5CommitScope(() =>
          normalizeWorkspaceChatsForInheritedPluginDefaults(
            workspaceId,
            previousDefaults,
            previousProjectTombstones,
          ),
        ),
      ),
  );
  registerIpcHandler<[ChatLoadTabsRequest], ChatTabsFile>(
    IPC_CHANNELS.chatLoadTabs,
    async (event, req) => {
      const paired = runtime
        ? pairedChatRequest(event.sender, () => runtime.resolveCaller(event))
        : null;
      if (runtime && paired)
        return readTabsForPairedComputer(runtime, paired, req);
      const chatState = getAdmittedChatStateService();
      const state =
        chatState || !runtime
          ? await (chatState ?? getChatStateService()).getState(req)
          : (
              await runtime.dispatcher.queryChatStateForLegacyIpc(
                {
                  scope: {
                    workspaceId: req.projectId,
                    worktreeId: req.worktreeId,
                  },
                },
                { caller: runtime.resolveCaller(event) },
                { tabsOnly: true },
              )
            ).legacyResult;
      return withAccountMcpTabRefs(state.tabsFile);
    },
  );

  registerIpcHandler<[ChatFlushScopeRequest], void>(
    IPC_CHANNELS.chatFlushScope,
    async (_event, req) => {
      validateWorktreeChatScope(req.projectId, req.worktreeId);
      const chatState = getAdmittedChatStateService();
      if (chatState) {
        await chatState.flushScope(req.projectId, req.worktreeId);
        return;
      }
      const scope = { projectId: req.projectId, worktreeId: req.worktreeId };
      flushRoute ??= createChatScopeRoute();
      if (flushRoute.isDaemon(scope)) await flushDaemonChatScope(scope);
      else
        await getChatStateService().flushScope(
          scope.projectId,
          scope.worktreeId,
        );
    },
  );

  registerIpcHandler<
    [ChatForkOpenWorktreeTabsRequest],
    ChatForkOpenWorktreeTabsResponse
  >(IPC_CHANNELS.chatForkOpenWorktreeTabs, async (event, req) => {
    validateId(req.projectId, 'projectId');
    assertWritableScope(req.projectId);
    validateId(req.sourceWorktreeId, 'sourceWorktreeId');
    validateId(req.destinationWorktreeId, 'destinationWorktreeId');
    if (req.selectedTab) {
      validateId(req.selectedTab.sourceTabId, 'sourceTabId');
      validateId(req.selectedTab.destinationTab.id, 'destinationTab.id');
      if (
        req.selectedTab.destinationTab.messages.length !== 0 ||
        !isPersistedChatTab(req.selectedTab.destinationTab)
      )
        throw new Error('Selected branch metadata must be a valid empty tab');
      if (req.selectedTab.throughMessageId)
        validateMessageAnchorId(
          req.selectedTab.throughMessageId,
          'throughMessageId',
        );
    }
    let bindings: ReadonlyMap<string, ChatForkedTabBinding>;
    let daemonSelectedTabApprovalMode: ApprovalMode | undefined;
    try {
      bindings = await forkOpenWorktreeTabs({
        projectId: req.projectId,
        sourceWorktreeId: req.sourceWorktreeId,
        destinationWorktreeId: req.destinationWorktreeId,
        ...(req.selectedTab
          ? {
              selectedTab: req.selectedTab,
              onSelectedTabApprovalMode: (mode: ApprovalMode): void => {
                daemonSelectedTabApprovalMode = mode;
              },
            }
          : {}),
        forkPanelLayout: false,
        remoteCaller: isRemoteBridgeSender(event.sender),
      });
    } catch (error) {
      if (error instanceof SourceApprovalChangedDuringBranchError) {
        return error.unchecked
          ? { tabBindings: {} }
          : { tabBindings: {}, failureCode: 'source_approval_changed' };
      }
      throw error;
    }
    const tabBindings: Record<string, ChatForkedTabBinding> = {};
    for (const [sourceTabId, binding] of Array.from(bindings.entries())) {
      tabBindings[sourceTabId] = {
        destinationTabId: binding.destinationTabId,
        ...(binding.destinationFilePath
          ? { destinationFilePath: binding.destinationFilePath }
          : {}),
      };
    }
    const selectedTabApprovalMode = req.selectedTab
      ? (daemonSelectedTabApprovalMode ??
        (
          await chatStatePortOf(runtime).getState({
            projectId: req.projectId,
            worktreeId: req.destinationWorktreeId,
          })
        ).tabsFile.tabs.find(
          (tab) => tab.id === req.selectedTab?.destinationTab.id,
        )?.approvalMode)
      : undefined;
    return {
      tabBindings,
      ...(selectedTabApprovalMode ? { selectedTabApprovalMode } : {}),
    };
  });

  registerIpcHandler<
    [ChatAdhocMigrateTabsRequest],
    ChatAdhocMigrateTabsResponse
  >(IPC_CHANNELS.chatAdhocMigrateTabs, async (event, req) => {
    validateId(req.sourceWorkspaceId, 'sourceWorkspaceId');
    assertWritableScope(req.sourceWorkspaceId);
    validateId(req.sourceWorktreeId, 'sourceWorktreeId');
    validateId(req.destinationWorkspaceId, 'destinationWorkspaceId');
    assertWritableScope(req.destinationWorkspaceId);
    validateId(req.destinationWorktreeId, 'destinationWorktreeId');
    if (req.sourceRootRepoIdRewrite !== undefined) {
      validateId(req.sourceRootRepoIdRewrite, 'sourceRootRepoIdRewrite');
    }
    for (const [sourceRepoId, destinationRepoId] of Object.entries(
      req.selectedRepoIdRewrites,
    )) {
      validateId(sourceRepoId, 'selectedRepoIdRewrites source repo id');
      validateId(
        destinationRepoId,
        'selectedRepoIdRewrites destination repo id',
      );
    }
    const migrated = await adhocMigrateTabsOnDaemon(req, {
      ...resolveAdhocMigrateSender(event, runtime),
      reportCopies: true,
    });
    if (migrated === null) throw chatStateConstructionRefusal();
    return migrated;
  });

  registerIpcHandler<[ChatArchiveTabRequest], ArchivedChatSummary[]>(
    IPC_CHANNELS.chatArchiveTab,
    async (event, req) => {
      validateWorktreeChatScope(req.projectId, req.worktreeId);
      assertWritableScope(req.projectId);
      validateId(req.tabId, 'chatId');

      const archiveScope = {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
      };
      const paired = runtime
        ? pairedChatRequest(event.sender, () => runtime.resolveCaller(event))
        : null;
      if (runtime && paired) {
        if (!pairedComputerMayClose(paired))
          throw new Error(REMOTE_CLOSE_REVOKED_REASON);
        if (!(await archiveScopeOnDaemon(archiveScope)))
          throw new Error(REMOTE_CLOSE_SCOPE_REASON);
        const result = await closeChatForRemoteDevice({
          request: {
            schemaVersion: 1,
            commandId: randomUUID(),
            ...archiveScope,
            command: {
              type: 'chat.archive_tab',
              tabId: req.tabId,
              ...(req.unread ? { unread: true } : {}),
              ...(req.keepSession === true ? { keepSession: true } : {}),
            },
          },
          mayClose: () => pairedComputerMayClose(paired),
          options: createChatCommandDispatchOptions(
            chatStatePortOf(runtime),
            runtime.dispatcher,
            runtime.resolveCaller(event),
          ),
        });
        if (
          result.outcome !== 'applied' &&
          result.outcome !== 'already_applied'
        )
          throw new Error(result.reason ?? 'The chat could not be archived.');
        return archiveSummaries(req);
      }
      const caller =
        selectAgentHostRoute() === 'daemon'
          ? runtime?.resolveCaller(event)
          : undefined;
      if (
        runtime &&
        caller &&
        (await archiveCommandOnDaemon(event, archiveScope, caller))
      ) {
        const result = await dispatchTrustedChatCommand(
          {
            schemaVersion: 1,
            commandId: randomUUID(),
            ...archiveScope,
            command: {
              type: 'chat.archive_tab',
              tabId: req.tabId,
              ...(req.unread ? { unread: true } : {}),
              ...(req.keepSession === true ? { keepSession: true } : {}),
            },
          },
          {
            ...createChatCommandDispatchOptions(
              chatStatePortOf(runtime),
              runtime.dispatcher,
              caller,
            ),
            archiveHost: 'daemon',
          },
        );
        if (
          result.outcome !== 'applied' &&
          result.outcome !== 'already_applied'
        )
          throw new Error(result.reason ?? 'The chat could not be archived.');
        return archiveSummaries(req);
      }

      throw chatStateConstructionRefusal();
    },
  );

  registerIpcHandler<[ChatLoadArchivesRequest], ArchivedChatSummary[]>(
    IPC_CHANNELS.chatLoadArchives,
    async (event, req) => {
      if (!req || typeof req !== 'object')
        throw classifyError(
          new Error('Expected an archive listing request.'),
          'input.not_accepted',
        );
      try {
        validateWorktreeChatScope(req.projectId, req.worktreeId);
      } catch (error) {
        if (error instanceof IdentifierValidationError)
          throw classifyError(error, 'input.not_accepted');
        throw error;
      }

      if (!runtime && isRemoteBridgeSender(event.sender))
        throw new PairedChatRefusedError();
      const paired = runtime
        ? pairedRequestForSender(event.sender, () =>
            runtime.resolveCaller(event),
          )
        : null;
      const scope = { projectId: req.projectId, worktreeId: req.worktreeId };
      return paired
        ? readChatForPairedComputer({
            request: paired,
            chat: scope,
            read: () => archiveSummaries(scope),
            cut: (summaries) => summaries,
          })
        : archiveSummaries(scope);
    },
  );

  registerIpcHandler<[ChatReadArchiveRequest], ChatReadArchiveResponse>(
    IPC_CHANNELS.chatReadArchive,
    async (event, req) => {
      validateWorktreeChatScope(req.projectId, req.worktreeId);
      validateId(req.chatId, 'chatId');

      const paired =
        runtime && isRemoteBridgeSender(event.sender)
          ? pairedChatRequest(event.sender, () => runtime.resolveCaller(event))
          : null;
      if (!(await archiveOnDaemon(req))) throw chatStateConstructionRefusal();
      if (paired)
        return {
          tab: await readChatForPairedComputer({
            request: paired,
            chat: req,
            archivedOnly: true,
            read: () => daemonArchiveTab(req),
            cut: cutPairedArchivedTab,
          }),
        };
      refuseUnservedArchiveSender(event, runtime);
      return {
        tab: await archivedTabForWindow(req, await daemonArchiveTab(req)),
      };
    },
  );

  registerIpcHandler<[ChatRestoreArchiveRequest], ChatRestoreArchiveResponse>(
    IPC_CHANNELS.chatRestoreArchive,
    async (event, req) => {
      validateWorktreeChatScope(req.projectId, req.worktreeId);
      validateId(req.chatId, 'chatId');
      await guardBotEntry(req.projectId);

      const scope = { projectId: req.projectId, worktreeId: req.worktreeId };
      const paired = runtime
        ? pairedChatRequest(event.sender, () => runtime.resolveCaller(event))
        : null;
      if (runtime && paired && (await archiveScopeOnDaemon(scope)))
        return {
          tab: await restoreArchiveForPairedComputer({
            request: paired,
            chat: { ...scope, chatId: req.chatId },
            options: createChatCommandDispatchOptions(
              chatStatePortOf(runtime),
              runtime.dispatcher,
              runtime.resolveCaller(event),
            ),
            readArchive: () =>
              readChatForPairedComputer({
                request: paired,
                chat: { ...scope, chatId: req.chatId },
                archivedOnly: true,
                read: () =>
                  daemonArchiveTab({
                    ...scope,
                    chatId: req.chatId,
                    fullTranscript: false,
                  }),
                cut: cutPairedArchivedTab,
              }),
            readTabs: () =>
              readTabsForPairedComputer(runtime, paired, scope, req.chatId),
          }),
        };
      const caller = runtime?.resolveCaller(event);
      if (
        !runtime ||
        !caller ||
        !(await archiveCommandOnDaemon(event, scope, caller))
      )
        throw chatStateConstructionRefusal();
      const port = chatStatePortOf(runtime);
      await daemonArchiveTab({
        ...scope,
        chatId: req.chatId,
        fullTranscript: false,
      });

      const request: ChatCommandRequest = {
        schemaVersion: 1,
        commandId: randomUUID(),
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        command: {
          type: 'chat.restore_archive',
          archiveEntryId: req.chatId,
        },
      };
      const result = await dispatchTrustedChatCommand(request, {
        ...createChatCommandDispatchOptions(port, runtime.dispatcher, caller),
        archiveHost: 'daemon',
      });
      if (
        result.outcome !== 'applied' &&
        result.outcome !== 'already_applied'
      ) {
        throw new Error(result.reason ?? 'Archived chat could not be restored');
      }

      const tab = (await port.getState(scope)).tabsFile.tabs.find(
        (candidate) => candidate.id === req.chatId,
      );
      if (!tab) throw new Error('Archived chat could not be restored');
      return { tab };
    },
  );

  async function markArchivesRead(
    event: IpcMainInvokeEvent,
    req: ChatMarkAllArchivesReadRequest,
    chatId?: string,
  ): Promise<ArchivedChatSummary[]> {
    validateWorktreeChatScope(req.projectId, req.worktreeId);
    const scope = { projectId: req.projectId, worktreeId: req.worktreeId };
    const paired = runtime
      ? pairedChatRequest(event.sender, () => runtime.resolveCaller(event))
      : null;
    const command =
      chatId === undefined
        ? ({ type: 'chat.mark_all_archives_read' } as const)
        : ({
            type: 'chat.mark_archive_read',
            archiveEntryId: chatId,
            unread: false,
          } as const);
    if (runtime && paired) {
      const mayMark = (): boolean => pairedDeviceMayMarkChats(paired, false);
      if (!mayMark()) throw new Error(REMOTE_SETTINGS_REVOKED_REASON);
      if (!(await archiveScopeOnDaemon(scope)))
        throw new Error(REMOTE_SETTINGS_FIELD_REASON);
      const result = await dispatchPairedMark(
        { schemaVersion: 1, commandId: randomUUID(), ...scope, command },
        command,
        mayMark,
        createChatCommandDispatchOptions(
          chatStatePortOf(runtime),
          runtime.dispatcher,
          runtime.resolveCaller(event),
        ),
      );
      if (result.outcome !== 'applied' && result.outcome !== 'already_applied')
        throw new Error(result.reason ?? 'The chat could not be marked read.');
      return archiveSummaries(req);
    }
    const caller = runtime?.resolveCaller(event);
    if (
      !runtime ||
      !caller ||
      !(await archiveCommandOnDaemon(event, scope, caller))
    )
      throw chatStateConstructionRefusal();
    await dispatchTrustedChatCommand(
      { schemaVersion: 1, commandId: randomUUID(), ...scope, command },
      {
        ...createChatCommandDispatchOptions(
          chatStatePortOf(runtime),
          runtime.dispatcher,
          caller,
        ),
        archiveHost: 'daemon',
      },
    );
    return (await listChatArchivesOnDaemon(scope)).archives;
  }
  registerIpcHandler<[ChatMarkArchiveReadRequest], ArchivedChatSummary[]>(
    IPC_CHANNELS.chatMarkArchiveRead,
    async (event, req) => {
      validateId(req.chatId, 'chatId');
      return markArchivesRead(event, req, req.chatId);
    },
  );
  registerIpcHandler<[ChatMarkAllArchivesReadRequest], ArchivedChatSummary[]>(
    IPC_CHANNELS.chatMarkAllArchivesRead,
    (event, req) => markArchivesRead(event, req),
  );
}
