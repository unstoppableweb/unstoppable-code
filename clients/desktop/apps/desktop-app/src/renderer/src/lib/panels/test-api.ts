import {
  clearRenderFault,
  failRender,
  type RenderFaultTarget,
} from '@/lib/e2e-render-fault';
import type {
  ISerializedPanelNode,
  PanelCollapseEdge,
  PanelDropEdge,
  PanelSplitDirection,
  SerializablePanelLayoutFile,
  SerializedPanelLayout,
  SerializedPanelNode,
} from '@canopy/protocol';
import type {
  BrowserCreateRequest,
  BrowserSessionSnapshot,
  ChatCommand,
  ShowFilesRendererRequest,
  ShowFilesRendererResult,
} from '@canopy/desktop-shared/types';
import type { PanelCollapseAffordance } from '@canopy/ui-shared/panels';
import {
  findPanelByInstanceKey,
  getAuxPanelLayoutOwnerKey,
  getPanelInstanceKey,
  getPanelLayoutViewModel,
  setPanelLayoutFixedTopology,
  usePanelLayoutStore,
  type PanelInstanceLocation,
  type PanelLayoutState,
} from '@/stores/panelLayoutStore';
import { getWorktreeCacheKey, useFileListStore } from '@/stores/fileListStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { useChatStore } from '@/stores/chatStore';
import { useBrowserStore } from '@/stores/browserStore';
import { requestBrowserPanel } from '@/lib/browserPanelActivation';
import { showFilesInRenderer } from '@/lib/show-files';
import { failNextWorkspaceLayoutModeSaveForE2e } from '@/stores/workspaceLayoutModeStore';
import {
  placeOrRevealContentPanel,
  type ContentPanelPlacementResult,
  type ContentPanelOpenResult,
} from './chat-panel-sync';
import { pipelineExecutionPanelSeed } from './pipeline-execution-panel-identity';
import {
  openPipelineExecutionPanel,
  type OpenPipelineExecutionRequest,
  type OpenPipelineExecutionResult,
} from './open-pipeline-execution';
import {
  openSubagentChatPanel,
  openSubagentsPanel,
  type OpenSubagentPanelOptions,
  type SubagentPanelScope,
} from './subagent-panel-open';
import type { SubagentChatPanelTarget } from './subagent-panel-identity';
import { useTerminalStore } from '@/stores/terminalStore';
import {
  probeLegacyTerminalPanelMaterializationForE2e,
  type LegacyTerminalPanelMaterializationProbe,
} from '@/components/terminal/terminalPanelMaterialization';

type PanelArrangement = 'even' | 'maximize' | 'expand';

interface TerminalMaterializationTestState extends LegacyTerminalPanelMaterializationProbe {
  readonly bucketRetained: boolean;
  readonly layoutPresent: boolean;
}

interface TerminalPlacementTestState {
  readonly sessionIds: string[];
  readonly bindings: { layoutKey: string; terminalId: string }[];
}

interface TerminalMaterializationTestProbe {
  read(): TerminalMaterializationTestState;
  touchStores(): void;
}

interface CanopyPanelTestApi {
  captureTerminalMaterializationProbe(): TerminalMaterializationTestProbe;
  getTerminalPlacementState(): TerminalPlacementTestState;
  getSerializedLayout(): SerializedPanelLayout;
  failRender(target: RenderFaultTarget): void;
  clearRenderFault(target?: RenderFaultTarget): void;
  getActiveGroupId(): string | null;
  splitPanel(groupId: string, direction: PanelSplitDirection): string;
  focusPanel(groupId: string, panelId?: string): void;
  movePanel(panelId: string, targetGroupId: string, edge: PanelDropEdge): void;
  closeGroup(groupId: string): void;
  maximizeGroup(groupId: string, maximized: boolean): void;
  collapseGroup(groupId: string, collapsed: boolean): void;
  setFixedTopology(fixed: boolean): void;
  getCollapsedBranchCount(): number;
  getCollapseAffordance(groupId: string): PanelCollapseAffordance;
  getGroupCollapseHistory(groupId: string): GroupCollapseRecord[];
  arrangeGroups(arrangement: PanelArrangement, targetGroupId?: string): void;
  popOutPanel(groupId: string): Promise<string>;
  getAuxSerializedLayout(auxWindowId: string): SerializablePanelLayoutFile;
  failNextWorkspaceLayoutModeSave(): void;
  mergeBackWindow(auxWindowId: string): Promise<void>;
  simulateChatHydrationPending(): void;
  simulateDelayedChatActivation(activeTabId: string): void;
  holdChatCommandsAsRejected(commandType: ChatCommand['type']): void;
  releaseRejectedChatCommands(): void;
  holdChatSends(afterDispatch?: boolean): void;
  releaseHeldChatSends(): void;
  createBrowser(request: BrowserCreateRequest): Promise<BrowserSessionSnapshot>;
  getBrowserLifecycle(browserId: string): {
    hydrated: boolean;
    hydrationErrorPresent: boolean;
    known: boolean;
    live: boolean;
    active: boolean;
    status: BrowserSessionSnapshot['status'] | null;
    loading: boolean;
    lastErrorPresent: boolean;
  };
  requestBrowserPanel(
    browserId: string,
    originChatTabId: string,
    failInsertion?: boolean,
  ): Promise<boolean>;
  showFiles(
    request: ShowFilesRendererRequest,
  ): Promise<ShowFilesRendererResult>;
  getFileTreeScrollPosition(
    projectId: string,
    worktreeId: string,
  ): number | null;
  addPipelineExecutionPanel(
    request: PipelineExecutionPanelTestRequest,
  ): Promise<ContentPanelPlacementResult>;
  openPipelineExecution(
    request: OpenPipelineExecutionRequest,
  ): Promise<OpenPipelineExecutionResult>;
  openSubagentsPanel(
    options?: OpenSubagentPanelOptions,
  ): Promise<ContentPanelOpenResult>;
  openSubagentChatPanel(
    target: SubagentChatPanelTestTarget,
    options?: OpenSubagentPanelOptions,
  ): Promise<ContentPanelOpenResult>;
  findPipelineExecutionPanel(
    executionId: string,
    worktreeKey?: string,
  ): PanelInstanceLocation | null;
}

interface PipelineExecutionPanelTestRequest {
  readonly executionId: string;
  readonly worktreeKey?: string;
  readonly layoutKey?: string;
  readonly groupId?: string;
  readonly originChatTabId?: string;
  readonly originFileTabId?: string;
}

interface GroupCollapseRecord {
  readonly collapsed: PanelCollapseEdge | null;
  readonly auto: boolean;
}

type SubagentChatPanelTestTarget = Pick<
  SubagentChatPanelTarget,
  'rootChatId' | 'subagentId' | 'subagentKind' | 'title'
>;

declare global {
  interface Window {
    __canopyPanelTestApi?: CanopyPanelTestApi;
  }
}

function toSerializedNode(
  node: ISerializedPanelNode,
  orientation: 'horizontal' | 'vertical',
): SerializedPanelNode {
  if (node.type === 'leaf') {
    return {
      type: 'leaf',
      groupId: node.groupId,
      panels: node.panels.map((panel) => ({
        panelId: panel.panelId,
        kind: panel.kind,
        ...(panel.instance !== undefined ? { instance: panel.instance } : {}),
        ...(panel.pinned === true ? { pinned: true } : {}),
      })),
      activePanelId: node.activePanelId,
      size: node.size,
      visible: node.visible ?? true,
      maximized: node.maximized ?? false,
      collapsed: node.collapsed?.edge ?? null,
      ...(node.collapsed?.auto === true ? { collapsedAuto: true } : {}),
    };
  }
  const childOrientation =
    orientation === 'horizontal' ? 'vertical' : 'horizontal';
  return {
    type: 'branch',
    orientation,
    children: node.children.map((child) =>
      toSerializedNode(child, childOrientation),
    ),
    size: node.size,
    visible: node.visible ?? true,
  };
}

function subagentPanelScopeForWorktreeKey(
  worktreeKey: string,
): SubagentPanelScope | null {
  const ownerKey = getAuxPanelLayoutOwnerKey(worktreeKey) ?? worktreeKey;
  const separator = ownerKey.indexOf('/');
  if (separator <= 0 || separator === ownerKey.length - 1) return null;
  return {
    projectId: ownerKey.slice(0, separator),
    worktreeId: ownerKey.slice(separator + 1),
  };
}

const installedApis: CanopyPanelTestApi[] = [];

function syncWindowPanelTestApi(): void {
  const top = installedApis[installedApis.length - 1];
  if (top === undefined) {
    delete window.__canopyPanelTestApi;
  } else {
    window.__canopyPanelTestApi = top;
  }
}

export function installPanelTestApi(
  worktreeKey: string,
): (() => void) | undefined {
  if (!__CANOPY_E2E__) {
    return undefined;
  }

  const store = (): PanelLayoutState => usePanelLayoutStore.getState();
  const originalDispatchChatCommand =
    useChatStore.getState().dispatchChatCommand;
  const rejectedChatCommandReleases: Array<() => void> = [];
  const originalSendMessage = useChatStore.getState().sendMessage;
  const heldChatSendReleases: Array<() => void> = [];
  const subagentScope = subagentPanelScopeForWorktreeKey(worktreeKey);
  const failedPanelOpen: ContentPanelOpenResult = { status: 'failed' };
  const collapseHistory = new Map<string, GroupCollapseRecord[]>();
  const recordCollapseHistory = (state: PanelLayoutState): void => {
    const groups = state.layouts[worktreeKey]?.groups;
    if (groups === undefined) return;
    for (const [groupId, group] of Object.entries(groups)) {
      const record: GroupCollapseRecord = {
        collapsed: group.collapsed?.edge ?? null,
        auto: group.collapsed?.auto === true,
      };
      const history = collapseHistory.get(groupId) ?? [];
      const last = history[history.length - 1];
      if (last?.collapsed === record.collapsed && last.auto === record.auto) {
        continue;
      }
      history.push(record);
      collapseHistory.set(groupId, history);
    }
  };
  recordCollapseHistory(store());
  const stopCollapseHistory = usePanelLayoutStore.subscribe(
    recordCollapseHistory,
  );

  const api: CanopyPanelTestApi = {
    captureTerminalMaterializationProbe:
      (): TerminalMaterializationTestProbe => {
        const probe =
          probeLegacyTerminalPanelMaterializationForE2e(worktreeKey);
        if (!probe) throw new Error('No terminal materialization observer');
        return {
          read: (): TerminalMaterializationTestState => ({
            ...probe(),
            bucketRetained:
              useTerminalStore.getState().worktrees[worktreeKey] !== undefined,
            layoutPresent: store().layouts[worktreeKey] !== undefined,
          }),
          touchStores: (): void => {
            useTerminalStore.setState((state) => ({
              worktrees: { ...state.worktrees },
            }));
            usePanelLayoutStore.setState((state) => ({
              layouts: { ...state.layouts },
            }));
          },
        };
      },
    getTerminalPlacementState: (): TerminalPlacementTestState => ({
      sessionIds: Object.keys(
        useTerminalStore.getState().worktrees[worktreeKey]?.sessions ?? {},
      ),
      bindings: Object.entries(store().layouts).flatMap(([layoutKey, layout]) =>
        layoutKey === worktreeKey ||
        getAuxPanelLayoutOwnerKey(layoutKey) === worktreeKey
          ? Object.values(layout.groups).flatMap((group) =>
              (group.tabs ?? []).flatMap((tab) =>
                tab.kind === 'terminal' && tab.instance?.terminalId
                  ? [{ layoutKey, terminalId: tab.instance.terminalId }]
                  : [],
              ),
            )
          : [],
      ),
    }),
    failRender,
    clearRenderFault,
    getSerializedLayout: (): SerializedPanelLayout => {
      const file = store().serializeLayout(worktreeKey);
      if (!file) {
        throw new Error(`No panel layout for worktree ${worktreeKey}`);
      }
      const rootOrientation =
        file.grid.orientation === 1 ? 'horizontal' : 'vertical';
      return {
        root: toSerializedNode(file.grid.root, rootOrientation),
        width: file.grid.width,
        height: file.grid.height,
        activeGroupId: file.activeGroupId,
      };
    },
    getActiveGroupId: (): string | null =>
      getPanelLayoutViewModel(worktreeKey)?.activeGroupId ?? null,
    splitPanel: (groupId, direction): string => {
      const newGroupId = store().splitGroup(worktreeKey, groupId, direction);
      if (newGroupId === null) {
        throw new Error(`splitPanel failed for group ${groupId}`);
      }
      return newGroupId;
    },
    focusPanel: (groupId, panelId): void => {
      if (panelId !== undefined) {
        store().selectTab(worktreeKey, groupId, panelId);
      } else {
        store().focusGroup(worktreeKey, groupId);
      }
    },
    movePanel: (panelId, targetGroupId, edge): void => {
      store().movePanel(worktreeKey, panelId, targetGroupId, edge);
    },
    closeGroup: (groupId): void => {
      store().closeGroup(worktreeKey, groupId);
    },
    maximizeGroup: (groupId, maximized): void => {
      store().maximizeGroup(worktreeKey, groupId, maximized);
    },
    collapseGroup: (groupId, collapsed): void => {
      if (collapsed) {
        store().collapseGroup(worktreeKey, groupId);
      } else {
        store().expandGroup(worktreeKey, groupId);
      }
    },
    setFixedTopology: (fixed): void => {
      setPanelLayoutFixedTopology(worktreeKey, fixed);
    },
    getCollapsedBranchCount: (): number =>
      store().layouts[worktreeKey]?.controller.getCollapsedBranches?.()
        .length ?? 0,
    getCollapseAffordance: (groupId): PanelCollapseAffordance => {
      const model = store().layouts[worktreeKey]?.viewModel.groups.find(
        (group) => group.groupId === groupId,
      );
      return model?.collapseAffordance ?? { state: 'none' };
    },
    getGroupCollapseHistory: (groupId): GroupCollapseRecord[] => [
      ...(collapseHistory.get(groupId) ?? []),
    ],
    arrangeGroups: (arrangement, targetGroupId): void => {
      if (arrangement === 'even') {
        store().arrangeGroups(worktreeKey, 'even');
        return;
      }
      if (arrangement === 'maximize' && targetGroupId !== undefined) {
        store().maximizeGroup(worktreeKey, targetGroupId, true);
        return;
      }
      throw new Error(`arrangeGroups '${arrangement}' not implemented`);
    },
    popOutPanel: (groupId): Promise<string> => {
      const auxWindowId = usePanelWindowsStore
        .getState()
        .popOutGroup(worktreeKey, groupId);
      if (auxWindowId === null) {
        return Promise.reject(
          new Error(
            `popOutPanel rejected for group ${groupId} (window-bound tab, last group, or window open failure)`,
          ),
        );
      }
      return Promise.resolve(auxWindowId);
    },
    getAuxSerializedLayout: (auxWindowId): SerializablePanelLayoutFile => {
      const record = usePanelWindowsStore.getState().auxWindows[auxWindowId];
      if (record === undefined) {
        throw new Error(`Unknown auxiliary window ${auxWindowId}`);
      }
      const layout = store().serializeLayout(record.layoutKey);
      if (layout === null) {
        throw new Error(`No layout for auxiliary window ${auxWindowId}`);
      }
      return layout;
    },
    failNextWorkspaceLayoutModeSave: (): void => {
      failNextWorkspaceLayoutModeSaveForE2e();
    },
    mergeBackWindow: (auxWindowId): Promise<void> => {
      const windowsStore = usePanelWindowsStore.getState();
      if (windowsStore.auxWindows[auxWindowId] === undefined) {
        return Promise.reject(
          new Error(`mergeBackWindow: unknown aux window ${auxWindowId}`),
        );
      }
      windowsStore.mergeBack(auxWindowId);
      return Promise.resolve();
    },
    simulateChatHydrationPending: (): void => {
      useChatStore.setState((state) => {
        if (state.worktreeChats[worktreeKey] === undefined) {
          return state;
        }
        const worktreeChats = { ...state.worktreeChats };
        delete worktreeChats[worktreeKey];
        return { worktreeChats };
      });
    },
    simulateDelayedChatActivation: (activeTabId): void => {
      const separator = worktreeKey.indexOf('/');
      const projectId = worktreeKey.slice(0, separator);
      const worktreeId = worktreeKey.slice(separator + 1);
      const revision =
        useChatStore.getState().chatStateSync[worktreeKey]?.revision;
      if (revision === null || revision === undefined) {
        throw new Error(`Chat scope ${worktreeKey} is not revisioned`);
      }
      useChatStore.getState().handleChatStateChanged({
        schemaVersion: 1,
        eventId: `e2e-delayed-activation-${String(revision + 1)}`,
        occurredAt: new Date().toISOString(),
        projectId,
        worktreeId,
        baseRevision: revision,
        revision: revision + 1,
        changes: [{ type: 'tab.active_changed', activeTabId }],
      });
    },
    holdChatCommandsAsRejected: (commandType): void => {
      useChatStore.setState({
        dispatchChatCommand: (target, command, options) => {
          if (command.type !== commandType) {
            return originalDispatchChatCommand(target, command, options);
          }
          return new Promise((resolve) => {
            rejectedChatCommandReleases.push(() => {
              options?.rollback?.();
              resolve('rejected');
            });
          });
        },
      });
    },
    releaseRejectedChatCommands: (): void => {
      const releases = rejectedChatCommandReleases.splice(0);
      for (const release of releases) release();
      useChatStore.setState({
        dispatchChatCommand: originalDispatchChatCommand,
      });
    },
    holdChatSends: (afterDispatch = false): void => {
      useChatStore.setState({
        sendMessage: (...args) => {
          if (afterDispatch) {
            const released = new Promise<void>((resolve) => {
              heldChatSendReleases.push(resolve);
            });
            return originalSendMessage(...args).then(() => released);
          }
          return new Promise((resolve, reject) => {
            heldChatSendReleases.push(() => {
              originalSendMessage(...args).then(resolve, reject);
            });
          });
        },
        dispatchChatCommand: (target, command, options) => {
          if (command.type !== 'chat.send_message') {
            return originalDispatchChatCommand(target, command, options);
          }
          if (afterDispatch) {
            const released = new Promise<void>((resolve) => {
              heldChatSendReleases.push(resolve);
            });
            return originalDispatchChatCommand(target, command, options).then(
              (disposition) => released.then(() => disposition),
            );
          }
          return new Promise((resolve, reject) => {
            heldChatSendReleases.push(() => {
              originalDispatchChatCommand(target, command, options).then(
                resolve,
                reject,
              );
            });
          });
        },
      });
    },
    releaseHeldChatSends: (): void => {
      useChatStore.setState({
        sendMessage: originalSendMessage,
        dispatchChatCommand: originalDispatchChatCommand,
      });
      const releases = heldChatSendReleases.splice(0);
      for (const release of releases) release();
    },
    createBrowser: async (
      request: BrowserCreateRequest,
    ): Promise<BrowserSessionSnapshot> => {
      const separator = worktreeKey.indexOf('/');
      const projectId = worktreeKey.slice(0, separator);
      const worktreeId = worktreeKey.slice(separator + 1);
      if (
        request.projectId !== projectId ||
        request.worktreeId !== worktreeId
      ) {
        throw new Error(
          `Panel test API for ${worktreeKey} does not own browser request ${request.projectId}/${request.worktreeId}`,
        );
      }
      const snapshot = await window.api.browser.create(request);
      useBrowserStore.getState().registerBrowserSnapshot(snapshot);
      return snapshot;
    },
    getBrowserLifecycle: (browserId) => {
      const bucket = useBrowserStore.getState().worktrees[worktreeKey];
      const snapshot = bucket?.browsers[browserId];
      return {
        hydrated: bucket?.hydrated === true,
        hydrationErrorPresent: bucket?.hydrationError !== undefined,
        known: snapshot !== undefined,
        live: bucket?.live.has(browserId) === true,
        active: bucket?.activeBrowserId === browserId,
        status: snapshot?.status ?? null,
        loading: snapshot?.loading === true,
        lastErrorPresent: snapshot?.lastError !== undefined,
      };
    },
    requestBrowserPanel: async (
      browserId,
      originChatTabId,
      failInsertion = false,
    ): Promise<boolean> => {
      const separator = worktreeKey.indexOf('/');
      const projectId = worktreeKey.slice(0, separator);
      const worktreeId = worktreeKey.slice(separator + 1);
      if (!failInsertion) {
        return requestBrowserPanel(
          projectId,
          worktreeId,
          browserId,
          originChatTabId,
        );
      }

      const panelStore = store();
      const originalAddTab = panelStore.addTab.bind(panelStore);
      usePanelLayoutStore.setState({ addTab: () => null });
      try {
        return await requestBrowserPanel(
          projectId,
          worktreeId,
          browserId,
          originChatTabId,
        );
      } finally {
        usePanelLayoutStore.setState({ addTab: originalAddTab });
      }
    },
    showFiles: (request): Promise<ShowFilesRendererResult> =>
      showFilesInRenderer(request, 'main'),
    getFileTreeScrollPosition: (projectId, worktreeId): number | null =>
      useFileListStore.getState().fileTreeScrollPositions[
        getWorktreeCacheKey(projectId, worktreeId)
      ] ?? null,
    addPipelineExecutionPanel: async (
      request,
    ): Promise<ContentPanelPlacementResult> => {
      const ownerKey = request.worktreeKey ?? worktreeKey;
      const seed = pipelineExecutionPanelSeed(request.executionId);
      if (request.groupId === undefined) {
        const origin = {
          ...(request.originFileTabId !== undefined
            ? { fileTabId: request.originFileTabId }
            : {}),
          ...(request.originChatTabId !== undefined
            ? { chatTabId: request.originChatTabId }
            : {}),
        };
        return placeOrRevealContentPanel({
          worktreeKey: ownerKey,
          seed,
          origin,
        });
      }
      const layoutKey = request.layoutKey ?? ownerKey;
      const panelId = store().addTab(layoutKey, request.groupId, seed.kind, {
        panelId: seed.panelId,
        title: seed.title,
        instance: seed.instance,
      });
      if (panelId === null) {
        return { outcome: 'unavailable' };
      }
      return {
        outcome: 'placed',
        location: { layoutKey, groupId: request.groupId, panelId },
      };
    },
    openPipelineExecution: (request): Promise<OpenPipelineExecutionResult> =>
      openPipelineExecutionPanel(request),
    openSubagentsPanel: (options): Promise<ContentPanelOpenResult> =>
      subagentScope === null
        ? Promise.resolve(failedPanelOpen)
        : openSubagentsPanel(subagentScope, options),
    openSubagentChatPanel: (target, options): Promise<ContentPanelOpenResult> =>
      subagentScope === null
        ? Promise.resolve(failedPanelOpen)
        : openSubagentChatPanel(subagentScope, target, options),
    findPipelineExecutionPanel: (
      executionId,
      ownerKey = worktreeKey,
    ): PanelInstanceLocation | null =>
      findPanelByInstanceKey(
        ownerKey,
        getPanelInstanceKey({
          kind: 'pipeline-execution',
          instance: { executionId },
        }),
      ),
  };

  installedApis.push(api);
  syncWindowPanelTestApi();
  return (): void => {
    stopCollapseHistory();
    useChatStore.setState({
      dispatchChatCommand: originalDispatchChatCommand,
      sendMessage: originalSendMessage,
    });
    const index = installedApis.indexOf(api);
    if (index !== -1) {
      installedApis.splice(index, 1);
    }
    syncWindowPanelTestApi();
  };
}
