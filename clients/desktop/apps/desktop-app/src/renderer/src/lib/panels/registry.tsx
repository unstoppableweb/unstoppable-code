import { lazy, Suspense } from 'react';
import { EmbeddedDiffFileTree } from '@/components/activity/EmbeddedDiffFileTree';
/* eslint-disable react-refresh/only-export-components */
import { RenderFaultProbe } from '@/lib/e2e-render-fault';
import { earlyAccessTitle } from '@/lib/earlyAccessTitles';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  isPanelKind,
  isModPanePanelInstance,
  isSessionBreakdownPanelInstance,
  isSubagentChatPanelInstance,
  PANEL_KINDS,
  SINGLETON_PANEL_KINDS,
  type PanelKind,
} from '@canopy/protocol';
import type {
  PanelContentProps,
  PanelDefinition,
} from '@canopy/ui-shared/panels';
import {
  PANEL_KIND_REPLAY_PRIVACY,
  replayBlockClassFor,
} from '@canopy/desktop-instrumentation/posthog-replay-surfaces';
import {
  WorkflowsIcon,
  BarChart4BarsIcon,
  PluginsIcon,
  LineChart1Icon,
  ChatIcon,
  ChatVisualsIcon,
  DataUsageIcon,
  FeedIcon,
  FilesIcon,
  FolderIcon,
  GlobeIcon,
  MultiRepoIcon,
  PipelineIcon,
  PlansIcon,
  SquarePlusIcon,
  TerminalIcon,
  ChangeDiagramIcon,
  TaskIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { AgentIcon } from '@canopy/ui-shared/icons';
import { useShallow } from 'zustand/react/shallow';
import type {
  ActivitySurface,
  AppAdvisorJson,
  FileTabViewMode,
  WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  useChatStore,
  useChatTabRenderState,
  useWorktreeChatRenderState,
  type ChatRenderTarget,
} from '@/stores/chatStore';
import { isEmptyFileTab } from '@/stores/chat/tab-utils';
import {
  resolveFileTreeVisible,
  useFileTabUiStore,
} from '@/stores/fileTabUiStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useDesktopFileTabDirty } from '@/lib/file-viewer/desktop-file-session-controller';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  isAuxPanelLayoutKey,
  makeWorktreePanelKey,
} from '@/stores/panelLayoutStore';
import { isInAppBrowserAvailable } from '@/lib/remote-control/in-app-browser-availability';
import { CHAT_VISUALS_PANEL_TITLE } from '@canopy/ui-app/panel-layout-store';
import { ClaudeModPaneView } from '@canopy/ui-app';
import { MOD_PANE_PANEL_NAME } from './mod-pane-panel-sync';
import {
  Surface,
  EmptyState,
  LoadingRegion,
  Heading,
} from '@canopy/ui-shared/components';
import { LoadingSpinner } from '@/components/shared/loading/spinners/LoadingSpinner';
import { WorktreeChatSurface } from '@/components/chat/WorktreeChatSurface';
import { getWorktreeChatSelection } from '@/components/chat/useWorktreeChatSurfaceState';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import {
  layoutScopeServesActivitySection,
  projectServesActivitySection,
  scopeServesActivitySection,
} from '@/lib/panels/scope-panel-kinds';
import { DesktopSharedFileViewer } from '@/components/chat/DesktopSharedFileViewer';
import { TerminalPanelSurface } from '@/components/terminal/TerminalPanelSurface';
import { SharedActivityPanelAdapter } from '@/components/activity/SharedActivityPanelAdapter';
import { ActivityCardChatLayout } from '@/components/activity/ActivityCardControl';
import {
  getActivitySectionDefinition,
  getActivitySectionsForSurface,
} from '@/components/activity/activity-sections';
import { panelSurfaceForWorktreeKey } from './panel-surface';
import {
  BOT_WORK_PANEL_ADD_LABEL,
  BOT_WORK_PANEL_TITLE,
  canAddBotWorkPanel,
} from './bot-work-panel';
import { PIPELINE_EXECUTION_PANEL_TITLE } from './pipeline-execution-panel-identity';
import { requestFilePanelPlacementAsSibling } from './chat-panel-sync';
import { ActivitySectionChromeContext } from '@/components/shared/panel-section';
import { FilesTreeTab } from '@/components/activity/FilesTreeTab';
import { useHiddenRailContentMounted } from '@/components/activity/useHiddenRailContentMounted';
import { BrowserPanelSurface } from '@/components/browser/BrowserPanelSurface';
import { UsagePanel } from '@/components/panels/usage/UsagePanel';
import { usePanelWorktreeSelection } from './panel-worktree-context';
import { usePanelHostState } from './panel-host-context';
import {
  useDocumentVisible,
  usePanelOwnerDocument,
} from './panel-owner-document';
import {
  isUsagePanelVariant,
  USAGE_PANEL_VARIANTS,
  USAGE_PANEL_VARIANT_LABELS,
} from './usage-variants';
import {
  isAutomationsPanelVariant,
  AUTOMATIONS_PANEL_VARIANTS,
  AUTOMATIONS_PANEL_VARIANT_LABELS,
} from './automations-variants';
import {
  Button,
  DelayedLoadingPlaceholder,
  HeaderActionButton,
  LedgerThreadListSkeleton,
  Notice,
} from '@canopy/ui-shared/components';
import { formatShortcut as formatShortcutHint } from '@canopy/ui-shared/lib/shortcuts';
import { CostIcon } from '@canopy/ui-shared/components/cost';
import type { PlanPanelHostProps } from '@/components/plan-explore/PlanPanelHost';
import {
  SUBAGENT_CHAT_PANEL_FALLBACK_TITLE,
  SUBAGENTS_PANEL_TITLE,
} from './subagent-panel-identity';
import { NewTabPanel } from '@/components/panels/NewTabPanel';
import { pairedTaskHidesPanelKind } from './paired-computer-support';

export interface DesktopPanelDefinition extends PanelDefinition<ReactNode> {
  readonly kind: PanelKind;
  readonly singleton: boolean;
}

function useSelectedWorktree(): WorktreeSelection | null {
  const panelWorktree = usePanelWorktreeSelection();
  return useChatStore(
    useShallow((s): WorktreeSelection | null =>
      panelWorktree !== undefined
        ? panelWorktree
        : getWorktreeChatSelection(s.selectedWorktree),
    ),
  );
}

const PANEL_CONTENT_FRAME_CLASS =
  'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden';

function PanelContentFrame({
  kind,
  panelId,
  children,
}: {
  kind: PanelKind;
  panelId: string;
  children: ReactNode;
}): JSX.Element {
  const replayBlockClass = replayBlockClassFor(PANEL_KIND_REPLAY_PRIVACY[kind]);
  return (
    <div
      data-testid={`panel-content-${kind}`}
      data-panel-id={panelId}
      className={
        replayBlockClass
          ? `${replayBlockClass} ${PANEL_CONTENT_FRAME_CLASS}`
          : PANEL_CONTENT_FRAME_CLASS
      }
    >
      {children}
    </div>
  );
}

function PanelEmptyState(): JSX.Element {
  return (
    <div
      data-testid="panel-empty-state"
      className="flex min-h-0 flex-1 items-center justify-center"
    >
      <EmptyState
        title="Select a worktree to view this panel"
        tone="quiet"
        titleWeight="normal"
      />
    </div>
  );
}

function PanelNewTabContent(props: PanelContentProps): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  return selectedWorktree ? (
    <NewTabPanel
      panelId={props.panelId}
      worktreeKey={makeWorktreePanelKey(
        selectedWorktree.projectId,
        selectedWorktree.worktreeId,
      )}
    />
  ) : (
    <PanelEmptyState />
  );
}

function PanelMissingBindingState({ label }: { label: string }): JSX.Element {
  return (
    <div
      data-testid="panel-missing-binding"
      className="flex min-h-0 flex-1 items-center justify-center"
    >
      <EmptyState title={label} tone="quiet" titleWeight="normal" />
    </div>
  );
}

function PanelBindingLoadingState(): JSX.Element {
  return (
    <div
      data-testid="panel-binding-loading"
      className="flex min-h-0 flex-1 items-center justify-center"
    >
      <LoadingSpinner tone="secondary" />
    </div>
  );
}

const VisiblePanelChatContent = memo(function VisiblePanelChatContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const chatTabId = props.instance?.chatTabId;
  const chatTarget: ChatRenderTarget | null =
    selectedWorktree && chatTabId !== undefined
      ? {
          projectId: selectedWorktree.projectId,
          worktreeId: selectedWorktree.worktreeId,
          chatId: chatTabId,
        }
      : null;
  const worktreeChatLoaded = useWorktreeChatRenderState(
    chatTarget ? `${chatTarget.projectId}/${chatTarget.worktreeId}` : null,
    (worktreeChat) => worktreeChat !== undefined,
  );
  const boundTabExists = useChatTabRenderState(
    chatTarget,
    ({ tab }) => tab !== undefined && tab.kind !== 'file',
  );
  const chatBinding = { worktreeChatLoaded, boundTabExists };
  return selectedWorktree ? (
    chatTabId !== undefined && chatBinding.boundTabExists ? (
      <WorktreeChatSurface
        chatTabId={chatTabId}
        worktreeSelection={selectedWorktree}
        visible
        isActivePanel={props.isActive}
        isVisiblePanel={props.isVisible}
      />
    ) : chatTabId !== undefined && !chatBinding.worktreeChatLoaded ? (
      <PanelBindingLoadingState />
    ) : (
      <PanelMissingBindingState label="This chat is no longer open" />
    )
  ) : (
    <PanelEmptyState />
  );
});

const PanelChatContent = memo(function PanelChatContent(
  props: PanelContentProps,
): JSX.Element {
  return (
    <PanelContentFrame kind="chat" panelId={props.panelId}>
      <ActivityCardChatLayout
        panelId={props.panelId}
        chatTabId={props.instance?.chatTabId}
        active={props.isActive}
        visible={props.isVisible}
      >
        {props.isVisible ? <VisiblePanelChatContent {...props} /> : null}
      </ActivityCardChatLayout>
    </PanelContentFrame>
  );
});

interface BoundFileTabView {
  id: string;
  filePath: string;
  fileUnavailable?: true;
  fileViewMode?: FileTabViewMode;
  selectedRepoId?: string;
  recheckAfterWorktreeSetup?: boolean;
}

function ActiveFileTabUiStateReporter({
  tab,
  fileTreeVisible,
}: {
  tab: BoundFileTabView;
  fileTreeVisible: boolean;
}): null {
  const dirty = useDesktopFileTabDirty(tab.id);
  const value: AppAdvisorJson = {
    tabId: tab.id,
    path: tab.filePath,
    ...(tab.selectedRepoId ? { repoId: tab.selectedRepoId } : {}),
    mode: tab.fileViewMode ?? 'raw',
    dirty,
    fileTreeVisible,
  };
  useCurrentUiStateReporter('files.activeTab', value);
  return null;
}

function FileTabTreeToggleButton({
  tabId,
  visible,
}: {
  tabId: string;
  visible: boolean;
}): JSX.Element {
  const setFileTreeVisible = useFileTabUiStore((s) => s.setFileTreeVisible);
  const label = visible ? 'Hide file tree' : 'Show file tree';
  return (
    <HeaderActionButton
      iconOnly
      tone="neutral"
      stateStyle="toolbar"
      aria-pressed={visible}
      aria-label={label}
      data-testid="file-tab-tree-toggle"
      onClick={(): void => setFileTreeVisible(tabId, !visible)}
    >
      <MultiRepoIcon aria-hidden="true" />
    </HeaderActionButton>
  );
}

function UnavailableFileTabBody({
  tabId,
  treeVisible,
}: {
  tabId: string;
  treeVisible: boolean;
}): JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Surface variant="section" boundary="bottom">
        <div className="flex items-center justify-end gap-2 px-3 py-1.5 text-xs">
          <FileTabTreeToggleButton tabId={tabId} visible={treeVisible} />
        </div>
      </Surface>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <EmptyState
          testId="file-tab-unavailable-state"
          inset="none"
          title="This file isn't available right now"
          subtitle="Its folder may be disconnected or outside this workspace."
        />
      </div>
    </div>
  );
}

function EmptyFileTabBody({
  tabId,
  treeVisible,
}: {
  tabId: string;
  treeVisible: boolean;
}): JSX.Element {
  const openFileSearchPalette = useNavigationStore(
    (state) => state.openFileSearchPalette,
  );
  const panelWorktree = useSelectedWorktree();
  const mainWorktree = useChatStore(
    useShallow((s) => getWorktreeChatSelection(s.selectedWorktree)),
  );
  const ownerDocument = usePanelOwnerDocument();
  const inMainWindow =
    ownerDocument === undefined || ownerDocument === document;
  const canSearchFiles =
    inMainWindow &&
    panelWorktree !== null &&
    mainWorktree !== null &&
    panelWorktree.projectId === mainWorktree.projectId &&
    panelWorktree.worktreeId === mainWorktree.worktreeId;
  const openFileSearch = (): void => {
    if (panelWorktree !== null) {
      useChatStore.getState().switchTab(tabId, panelWorktree);
    }
    openFileSearchPalette();
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Surface variant="section" boundary="bottom">
        <div className="flex items-center gap-2 px-3 py-1.5 text-xs">
          <span className="min-w-0 flex-1 truncate fg-secondary">
            Open file
          </span>
          <FileTabTreeToggleButton tabId={tabId} visible={treeVisible} />
        </div>
      </Surface>
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center gap-2"
        data-testid="file-tab-empty-state"
      >
        <FolderIcon size="xl" className="fg-secondary/60" />
        <Heading level={3} variant="title">
          No file open
        </Heading>
        <p className="text-xs text-pretty fg-secondary">
          {canSearchFiles
            ? 'Pick one in the file tree, or search by name.'
            : 'Pick one in the file tree.'}
        </p>
        {canSearchFiles && (
          <Button
            className=""
            size="sm"
            shortcut={formatShortcutHint('open-file-search-palette')}
            onClick={openFileSearch}
            data-testid="file-tab-empty-open-file"
          >
            Open file
          </Button>
        )}
      </div>
    </div>
  );
}

const ChangeDiagramPanel = lazy(() =>
  import('@/components/code-review/ChangeDiagramPanel').then((module) => ({
    default: module.ChangeDiagramPanel,
  })),
);

function PanelChangeDiagramContent(props: PanelContentProps): JSX.Element {
  const scope = useSelectedWorktree();
  return (
    <PanelContentFrame kind="change-diagram" panelId={props.panelId}>
      {scope ? (
        <Suspense
          fallback={
            <LoadingRegion
              layout="fill"
              slowNote="Still loading change diagram…"
            />
          }
        >
          <ChangeDiagramPanel {...scope} active={props.isVisible} />
        </Suspense>
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
}

const PipelineExecutionPanel = lazy(() =>
  import('@/components/panels/pipeline/PipelineExecutionPanel').then(
    (module) => ({ default: module.PipelineExecutionPanel }),
  ),
);

const PanelPipelineExecutionContent = memo(
  function PanelPipelineExecutionContent(
    props: PanelContentProps,
  ): JSX.Element {
    const scope = useSelectedWorktree();
    const hostVisible = usePanelHostState().visible !== false;
    const ownerDocument = usePanelOwnerDocument();
    const documentVisible = useDocumentVisible(ownerDocument);
    const visible = props.isVisible && hostVisible && documentVisible;
    const [shown, setShown] = useState(visible);
    if (visible && !shown) setShown(true);
    const executionId = props.instance?.executionId?.trim() ?? '';
    return (
      <PanelContentFrame kind="pipeline-execution" panelId={props.panelId}>
        {scope ? (
          executionId.length > 0 ? (
            shown ? (
              <Suspense
                fallback={
                  <LoadingRegion layout="fill" slowNote="Still loading run…" />
                }
              >
                <PipelineExecutionPanel
                  panelId={props.panelId}
                  executionId={executionId}
                  owner={scope}
                  visible={visible}
                  active={props.isActive}
                  ownerDocument={ownerDocument}
                />
              </Suspense>
            ) : null
          ) : (
            <div className="shrink-0 p-2">
              <Notice
                errorSource="panel-pipeline-execution-unbound"
                intent="destructive"
                data-testid="panel-pipeline-execution-unbound"
                className=""
              >
                This run tab is missing its run. Close it and open the run
                again.
              </Notice>
            </div>
          )
        ) : (
          <PanelEmptyState />
        )}
      </PanelContentFrame>
    );
  },
);

const PlanPanelHost = lazy(() =>
  import('@/components/plan-explore/PlanPanelHost').then((module) => ({
    default: module.PlanPanelHost,
  })),
);

const PlanDiagramPanelHost = lazy(() =>
  import('@/components/plan-explore/PlanPanelHost').then((module) => ({
    default: module.PlanDiagramPanelHost,
  })),
);

function PlanPanelBoundContent({
  kind,
  props,
}: {
  kind: 'plan' | 'plan-diagram';
  props: PanelContentProps;
}): JSX.Element {
  const scope = useSelectedWorktree();
  const hostVisible = usePanelHostState().visible !== false;
  const planId = props.instance?.planId?.trim();
  if (!scope) {
    return (
      <PanelContentFrame kind={kind} panelId={props.panelId}>
        <PanelEmptyState />
      </PanelContentFrame>
    );
  }
  if (planId === undefined || planId.length === 0) {
    return (
      <PanelContentFrame kind={kind} panelId={props.panelId}>
        <PanelMissingBindingState label="This plan panel is missing its plan" />
      </PanelContentFrame>
    );
  }
  const hostProps: PlanPanelHostProps = {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    planId,
    panelId: props.panelId,
    isActive: props.isActive,
    isVisible: props.isVisible && hostVisible,
  };
  return (
    <PanelContentFrame kind={kind} panelId={props.panelId}>
      <Suspense
        fallback={
          <LoadingRegion layout="fill" slowNote="Still loading plan…" />
        }
      >
        {kind === 'plan' ? (
          <PlanPanelHost {...hostProps} />
        ) : (
          <PlanDiagramPanelHost {...hostProps} />
        )}
      </Suspense>
    </PanelContentFrame>
  );
}

const DesktopChatVisualsPanel = lazy(() =>
  import('@/components/panels/chat-visuals/DesktopChatVisualsPanel').then(
    (module) => ({ default: module.DesktopChatVisualsPanel }),
  ),
);

const PanelChatVisualsContent = memo(function PanelChatVisualsContent(
  props: PanelContentProps,
): JSX.Element {
  const scope = useSelectedWorktree();
  const chatId = props.instance?.chatId;
  return (
    <PanelContentFrame kind="chat-visuals" panelId={props.panelId}>
      {!scope ? (
        <PanelEmptyState />
      ) : chatId === undefined || chatId.length === 0 ? (
        <PanelMissingBindingState label="This panel is missing its chat" />
      ) : (
        <Suspense
          fallback={
            <LoadingRegion layout="fill" slowNote="Still loading visuals…" />
          }
        >
          <DesktopChatVisualsPanel
            projectId={scope.projectId}
            worktreeId={scope.worktreeId}
            chatId={chatId}
          />
        </Suspense>
      )}
    </PanelContentFrame>
  );
});

const PanelPlanContent = memo(function PanelPlanContent(
  props: PanelContentProps,
): JSX.Element {
  return <PlanPanelBoundContent kind="plan" props={props} />;
});

const PanelPlanDiagramContent = memo(function PanelPlanDiagramContent(
  props: PanelContentProps,
): JSX.Element {
  return <PlanPanelBoundContent kind="plan-diagram" props={props} />;
});

const DesktopSubagentsPanelHost = lazy(() =>
  import('@/components/subagents/DesktopSubagentsPanelHost').then((module) => ({
    default: module.DesktopSubagentsPanelHost,
  })),
);

const DesktopSubagentChatPanelHost = lazy(() =>
  import('@/components/subagents/DesktopSubagentChatPanelHost').then(
    (module) => ({ default: module.DesktopSubagentChatPanelHost }),
  ),
);

function useSubagentPanelVisibility(isVisible: boolean): {
  readonly visible: boolean;
  readonly shown: boolean;
} {
  const hostVisible = usePanelHostState().visible !== false;
  const documentVisible = useDocumentVisible(usePanelOwnerDocument());
  const visible = isVisible && hostVisible && documentVisible;
  const [shown, setShown] = useState(visible);
  if (visible && !shown) setShown(true);
  return { visible, shown };
}

const PanelSubagentsContent = memo(function PanelSubagentsContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const { visible, shown } = useSubagentPanelVisibility(props.isVisible);
  const projectId = selectedWorktree?.projectId;
  const worktreeId = selectedWorktree?.worktreeId;
  const scope = useMemo(
    () =>
      projectId !== undefined && worktreeId !== undefined
        ? { projectId, worktreeId }
        : null,
    [projectId, worktreeId],
  );
  return (
    <PanelContentFrame kind="subagents" panelId={props.panelId}>
      {scope ? (
        shown ? (
          <Suspense
            fallback={
              <LoadingRegion
                layout="fill"
                slowNote="Still loading subagents…"
              />
            }
          >
            <DesktopSubagentsPanelHost
              scope={scope}
              isVisible={visible}
              isActive={props.isActive}
            />
          </Suspense>
        ) : null
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelSubagentChatContent = memo(function PanelSubagentChatContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const { visible, shown } = useSubagentPanelVisibility(props.isVisible);
  const projectId = selectedWorktree?.projectId;
  const worktreeId = selectedWorktree?.worktreeId;
  const scope = useMemo(
    () =>
      projectId !== undefined && worktreeId !== undefined
        ? { projectId, worktreeId }
        : null,
    [projectId, worktreeId],
  );
  const binding = {
    rootChatId: props.instance?.rootChatId,
    subagentId: props.instance?.subagentId,
    subagentKind: props.instance?.subagentKind,
  };
  if (!scope) {
    return (
      <PanelContentFrame kind="subagent-chat" panelId={props.panelId}>
        <PanelEmptyState />
      </PanelContentFrame>
    );
  }
  if (!isSubagentChatPanelInstance(binding)) {
    return (
      <PanelContentFrame kind="subagent-chat" panelId={props.panelId}>
        <PanelMissingBindingState label="This subagent chat is missing its subagent" />
      </PanelContentFrame>
    );
  }
  return (
    <PanelContentFrame kind="subagent-chat" panelId={props.panelId}>
      {shown ? (
        <Suspense
          fallback={
            <LoadingRegion
              layout="fill"
              slowNote="Still loading subagent chat…"
            />
          }
        >
          <DesktopSubagentChatPanelHost
            scope={scope}
            rootChatId={binding.rootChatId}
            subagentId={binding.subagentId}
            subagentKind={binding.subagentKind}
            panelId={props.panelId}
            isVisible={visible}
            isActive={props.isActive}
          />
        </Suspense>
      ) : null}
    </PanelContentFrame>
  );
});

const PanelFileDiffContent = memo(function PanelFileDiffContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const fileTabId = props.instance?.fileTabId;
  const loadTabsForTarget = useChatStore((s) => s.loadTabsForTarget);
  const worktreeChatLoaded = useWorktreeChatRenderState(
    selectedWorktree
      ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
      : null,
    (worktreeChat) => worktreeChat !== undefined,
  );
  useEffect(() => {
    if (!selectedWorktree || fileTabId === undefined || worktreeChatLoaded) {
      return;
    }
    void loadTabsForTarget(
      selectedWorktree.projectId,
      selectedWorktree.worktreeId,
    );
  }, [fileTabId, loadTabsForTarget, selectedWorktree, worktreeChatLoaded]);
  const fileTabTarget: ChatRenderTarget | null =
    selectedWorktree && fileTabId !== undefined
      ? {
          projectId: selectedWorktree.projectId,
          worktreeId: selectedWorktree.worktreeId,
          chatId: fileTabId,
        }
      : null;
  const boundTab = useChatTabRenderState(
    fileTabTarget,
    useShallow(({ tab }): BoundFileTabView | null => {
      if (!tab || tab.kind !== 'file') {
        return null;
      }
      return {
        id: tab.id,
        filePath: tab.filePath ?? '',
        ...(tab.filePath === undefined
          ? { fileUnavailable: true as const }
          : {}),
        ...(tab.fileViewMode ? { fileViewMode: tab.fileViewMode } : {}),
        ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
        ...(tab.recheckAfterWorktreeSetup
          ? { recheckAfterWorktreeSetup: true }
          : {}),
      };
    }),
  );
  const isActiveTab = useWorktreeChatRenderState(
    fileTabTarget
      ? `${fileTabTarget.projectId}/${fileTabTarget.worktreeId}`
      : null,
    (worktreeChat) =>
      fileTabId !== undefined && worktreeChat?.activeTabId === fileTabId,
  );
  const fileUnavailable = boundTab?.fileUnavailable === true;
  const isEmpty =
    boundTab !== null && boundTab.filePath === '' && !fileUnavailable;
  const boundTabId = boundTab?.id;
  const treeVisible = useFileTabUiStore((s) =>
    boundTabId !== undefined
      ? resolveFileTreeVisible(s.fileTreeVisibleByTabId, boundTabId, isEmpty)
      : false,
  );
  const treeMode = useFileTabUiStore((s) =>
    boundTabId
      ? (s.fileTreeModeByTabId[boundTabId] ??
        (boundTab?.fileViewMode === 'diff' ? 'diff' : 'file'))
      : 'file',
  );
  useEffect(() => {
    if (boundTabId)
      useFileTabUiStore.getState().initializeFileTreeMode(boundTabId, treeMode);
  }, [boundTabId, treeMode]);
  const setTreeMode = (mode: 'file' | 'diff'): void => {
    if (boundTabId)
      useFileTabUiStore.getState().setFileTreeMode(boundTabId, mode);
  };
  const treeRevealedPath = useFileTabUiStore((s) =>
    boundTabId !== undefined
      ? s.fileTreeRevealedPathByTabId[boundTabId]
      : undefined,
  );
  const treeDirectoryPath = useFileTabUiStore((s) =>
    boundTabId !== undefined
      ? s.fileTreeDirectoryPathByTabId[boundTabId]
      : undefined,
  );

  const handleTreeOpenFile = useCallback(
    (file: { absolutePath: string; filename: string }): void => {
      if (!selectedWorktree || fileTabId === undefined) return;
      const chat = useChatStore.getState();
      const key = `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`;
      const tab = chat.worktreeChats[key]?.tabs.find(
        (candidate) => candidate.id === fileTabId,
      );
      if (isEmptyFileTab(tab)) {
        const assigned = chat.assignFileTab(fileTabId, file, selectedWorktree);
        if (assigned === fileTabId) {
          useFileTabUiStore.getState().setFileTreeVisible(fileTabId, false);
        }
        return;
      }
      const openedTabId = chat.openFileTab(file, selectedWorktree);
      if (openedTabId !== null) {
        requestFilePanelPlacementAsSibling(openedTabId, fileTabId);
      }
    },
    [fileTabId, selectedWorktree],
  );

  return (
    <PanelContentFrame kind="file-diff" panelId={props.panelId}>
      {selectedWorktree ? (
        boundTab !== null ? (
          <>
            {isActiveTab && (
              <ActiveFileTabUiStateReporter
                tab={boundTab}
                fileTreeVisible={treeVisible}
              />
            )}
            <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
              <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                {fileUnavailable ? (
                  <UnavailableFileTabBody
                    tabId={boundTab.id}
                    treeVisible={treeVisible}
                  />
                ) : isEmpty ? (
                  <EmptyFileTabBody
                    tabId={boundTab.id}
                    treeVisible={treeVisible}
                  />
                ) : (
                  <DesktopSharedFileViewer
                    tabId={boundTab.id}
                    projectId={selectedWorktree.projectId}
                    worktreeId={selectedWorktree.worktreeId}
                    filePath={boundTab.filePath}
                    viewMode={boundTab.fileViewMode ?? 'raw'}
                    active={props.isVisible}
                    searchShortcutActive={props.isActive && props.isVisible}
                    trailingHeaderActions={
                      <FileTabTreeToggleButton
                        tabId={boundTab.id}
                        visible={treeVisible}
                      />
                    }
                    {...(boundTab.recheckAfterWorktreeSetup
                      ? { recheckAfterWorktreeSetup: true }
                      : {})}
                  />
                )}
              </div>
              {treeVisible && (
                <Surface
                  as="aside"
                  variant="section"
                  boundary="left"
                  className="flex w-64 shrink-0 flex-col overflow-hidden"
                  data-testid="file-tab-tree"
                >
                  {treeMode === 'diff' ? (
                    <EmbeddedDiffFileTree
                      projectId={selectedWorktree.projectId}
                      worktreeId={selectedWorktree.worktreeId}
                      tabId={boundTab.id}
                      currentFilePath={boundTab.filePath}
                      onModeChange={setTreeMode}
                    />
                  ) : (
                    <FilesTreeTab
                      key={boundTab.id}
                      projectId={selectedWorktree.projectId}
                      worktreeId={selectedWorktree.worktreeId}
                      uiStateScope={`file-tab:${boundTab.id}`}
                      onTreeModeChange={setTreeMode}
                      searchShortcutActive={false}
                      isVisible={props.isVisible}
                      onOpenFile={handleTreeOpenFile}
                      currentFilePath={boundTab.filePath || undefined}
                      initialDirectoryPath={
                        isEmpty ? treeDirectoryPath : undefined
                      }
                      revealInitialDirectory={
                        isEmpty &&
                        treeDirectoryPath !== undefined &&
                        treeRevealedPath !== treeDirectoryPath
                      }
                      onInitialDirectoryReveal={(directoryPath): void =>
                        useFileTabUiStore
                          .getState()
                          .markFileTreeRevealed(boundTab.id, directoryPath)
                      }
                      revealCurrentFileInitially={
                        boundTab.filePath !== '' &&
                        treeRevealedPath !== boundTab.filePath
                      }
                      onCurrentFileInitialReveal={(filePath): void =>
                        useFileTabUiStore
                          .getState()
                          .markFileTreeRevealed(boundTab.id, filePath)
                      }
                    />
                  )}
                </Surface>
              )}
            </div>
          </>
        ) : fileTabId !== undefined && !worktreeChatLoaded ? (
          <PanelBindingLoadingState />
        ) : (
          <PanelMissingBindingState label="This file is no longer open" />
        )
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelTerminalContent = memo(function PanelTerminalContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  return (
    <PanelContentFrame kind="terminal" panelId={props.panelId}>
      {selectedWorktree ? (
        <TerminalPanelSurface
          projectId={selectedWorktree.projectId}
          worktreeId={selectedWorktree.worktreeId}
          panelId={props.panelId}
          terminalId={props.instance?.terminalId}
          active={props.isActive && props.isVisible}
        />
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelActivityContent = memo(function PanelActivityContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  return (
    <PanelContentFrame kind="activity-section" panelId={props.panelId}>
      {selectedWorktree ? (
        <SharedActivityPanelAdapter worktreeSelection={selectedWorktree} />
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelBrowserContent = memo(function PanelBrowserContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const hostVisible = usePanelHostState().visible !== false;
  const browserId = props.instance?.browserId?.trim();
  return (
    <PanelContentFrame kind="browser" panelId={props.panelId}>
      {selectedWorktree ? (
        browserId !== undefined && browserId.length > 0 ? (
          <BrowserPanelSurface
            projectId={selectedWorktree.projectId}
            worktreeId={selectedWorktree.worktreeId}
            browserId={browserId}
            visible={props.isVisible && hostVisible}
          />
        ) : (
          <div className="shrink-0 p-2">
            <Notice
              errorSource="panel-browser-unbound"
              intent="destructive"
              data-testid="panel-browser-unbound"
              className=""
            >
              This Browser panel is missing its session binding.
            </Notice>
          </div>
        )
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelFileExplorerContent = memo(function PanelFileExplorerContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const hostVisible = usePanelHostState().visible !== false;
  const shown = props.isVisible && hostVisible;
  const treeMounted = useHiddenRailContentMounted(
    shown,
    selectedWorktree
      ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
      : null,
  );
  return (
    <PanelContentFrame kind="file-explorer" panelId={props.panelId}>
      {selectedWorktree ? (
        treeMounted ? (
          <FilesTreeTab
            key={`${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`}
            projectId={selectedWorktree.projectId}
            worktreeId={selectedWorktree.worktreeId}
            searchShortcutActive={props.isActive}
            isVisible={shown}
          />
        ) : null
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelActivityCardContent = memo(function PanelActivityCardContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const sectionId = props.instance?.sectionId;
  const scopeCapabilities = useScopeCapabilities({
    projectId: selectedWorktree?.projectId ?? '',
  });
  const section =
    sectionId !== undefined &&
    scopeServesActivitySection(scopeCapabilities, sectionId) &&
    projectServesActivitySection(selectedWorktree?.projectId ?? '', sectionId)
      ? getActivitySectionDefinition(sectionId)
      : undefined;
  return (
    <PanelContentFrame kind="activity-card" panelId={props.panelId}>
      {selectedWorktree ? (
        section ? (
          <div
            data-testid={`activity-card-section-${section.id}`}
            className="flex min-h-0 flex-1 flex-col"
          >
            <ActivitySectionChromeContext.Provider value="frameless">
              {section.render({
                projectId: selectedWorktree.projectId,
                worktreeId: selectedWorktree.worktreeId,
              })}
            </ActivitySectionChromeContext.Provider>
          </div>
        ) : (
          <div
            data-testid="activity-card-unknown-section"
            className="flex min-h-0 flex-1"
          >
            <EmptyState
              title="This activity section is no longer available"
              tone="quiet"
              titleWeight="normal"
            />
          </div>
        )
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelUsageContent = memo(function PanelUsageContent(
  props: PanelContentProps,
): JSX.Element {
  const localWorktree = useSelectedWorktree();
  const pairedChatSelection = useChatStore((s) => s.pairedChatSelection);
  const selectedWorktree = localWorktree ?? pairedChatSelection;
  const hostVisible = usePanelHostState().visible !== false;
  const documentVisible = useDocumentVisible(usePanelOwnerDocument());
  const variant = isUsagePanelVariant(props.instance?.variant)
    ? props.instance.variant
    : 'all';
  return (
    <PanelContentFrame kind="usage" panelId={props.panelId}>
      {selectedWorktree ? (
        <UsagePanel
          variant={variant}
          projectId={selectedWorktree.projectId}
          worktreeId={selectedWorktree.worktreeId}
          visible={props.isVisible && hostVisible && documentVisible}
        />
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const AutomationsPanel = lazy(() =>
  import('@/components/panels/automations/AutomationsPanel').then((module) => ({
    default: module.AutomationsPanel,
  })),
);

const PanelAutomationsContent = memo(function PanelAutomationsContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const variant = isAutomationsPanelVariant(props.instance?.variant)
    ? props.instance.variant
    : 'full';
  return (
    <PanelContentFrame kind="automations" panelId={props.panelId}>
      {selectedWorktree ? (
        <Suspense fallback={<LoadingRegion layout="fill" />}>
          <AutomationsPanel
            panelId={props.panelId}
            variant={variant}
            projectId={selectedWorktree.projectId}
            worktreeId={selectedWorktree.worktreeId}
          />
        </Suspense>
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const LedgerPanelHost = lazy(() =>
  import('@/components/panels/ledger/LedgerPanelHost').then((module) => ({
    default: module.LedgerPanelHost,
  })),
);

const CostPanelHost = lazy(() =>
  import('@/components/panels/cost/CostPanelHost').then((module) => ({
    default: module.CostPanelHost,
  })),
);

const DesktopBotWorkTab = lazy(() =>
  import('@/components/bots/DesktopBotWorkTab').then((module) => ({
    default: module.DesktopBotWorkTab,
  })),
);

const SessionBreakdownPanelHost = lazy(() =>
  import('@/components/panels/session-breakdown/SessionBreakdownPanelHost').then(
    (module) => ({ default: module.SessionBreakdownPanelHost }),
  ),
);

function LedgerPanelLoading(): JSX.Element {
  return (
    <div
      data-testid="ledger-panel-loading"
      className="flex min-h-0 min-w-0 flex-1 flex-col p-3"
    >
      <DelayedLoadingPlaceholder slowNote="Still loading the Feed…">
        <LedgerThreadListSkeleton density="panel" />
      </DelayedLoadingPlaceholder>
    </div>
  );
}

const PanelLedgerContent = memo(function PanelLedgerContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  return (
    <PanelContentFrame kind="ledger" panelId={props.panelId}>
      {selectedWorktree ? (
        <Suspense fallback={<LedgerPanelLoading />}>
          <LedgerPanelHost
            key={`${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`}
            projectId={selectedWorktree.projectId}
            worktreeId={selectedWorktree.worktreeId}
          />
        </Suspense>
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelCostContent = memo(function PanelCostContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  return (
    <PanelContentFrame kind="cost" panelId={props.panelId}>
      {selectedWorktree ? (
        <Suspense
          fallback={
            <LoadingRegion layout="fill" slowNote="Still loading cost…" />
          }
        >
          <CostPanelHost
            key={`${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`}
            projectId={selectedWorktree.projectId}
            worktreeId={selectedWorktree.worktreeId}
          />
        </Suspense>
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelBotWorkContent = memo(function PanelBotWorkContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  return (
    <PanelContentFrame kind="bot-work" panelId={props.panelId}>
      {selectedWorktree ? (
        <Suspense
          fallback={
            <LoadingRegion layout="fill" slowNote="Still loading Work…" />
          }
        >
          <DesktopBotWorkTab projectId={selectedWorktree.projectId} />
        </Suspense>
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelSessionBreakdownContent = memo(function PanelSessionBreakdownContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const instance = props.instance;
  return (
    <PanelContentFrame kind="session-breakdown" panelId={props.panelId}>
      {selectedWorktree && isSessionBreakdownPanelInstance(instance) ? (
        <Suspense
          fallback={
            <LoadingRegion
              layout="fill"
              slowNote="Still loading session breakdown…"
            />
          }
        >
          <SessionBreakdownPanelHost
            key={`${selectedWorktree.projectId}/${selectedWorktree.worktreeId}/${instance.chatId}`}
            projectId={selectedWorktree.projectId}
            worktreeId={selectedWorktree.worktreeId}
            chatId={instance.chatId}
          />
        </Suspense>
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

const PanelModPaneContent = memo(function PanelModPaneContent(
  props: PanelContentProps,
): JSX.Element {
  const selectedWorktree = useSelectedWorktree();
  const instance = props.instance;
  return (
    <PanelContentFrame kind="mod-pane" panelId={props.panelId}>
      {selectedWorktree && isModPanePanelInstance(instance) ? (
        <ClaudeModPaneView
          key={`${selectedWorktree.projectId}/${selectedWorktree.worktreeId}/${instance.chatId}/${instance.paneId}`}
          chat={{
            projectId: selectedWorktree.projectId,
            worktreeId: selectedWorktree.worktreeId,
            chatId: instance.chatId,
          }}
          paneId={instance.paneId}
        />
      ) : (
        <PanelEmptyState />
      )}
    </PanelContentFrame>
  );
});

export function getActivitySectionTitle(sectionId: string): string {
  return getActivitySectionDefinition(sectionId)?.title ?? sectionId;
}

export function getActivitySectionIcon(
  sectionId: string,
): JSX.Element | undefined {
  return getActivitySectionDefinition(sectionId)?.icon;
}

export const DESKTOP_PANEL_DEFINITIONS: Readonly<
  Record<PanelKind, DesktopPanelDefinition>
> = {
  chat: {
    kind: 'chat',
    title: 'Chat',
    icon: <ChatIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('chat'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelChatContent {...props} />
    ),
  },
  'file-diff': {
    kind: 'file-diff',
    title: 'Files',
    icon: <FilesIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('file-diff'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelFileDiffContent {...props} />
    ),
  },
  terminal: {
    kind: 'terminal',
    title: 'Terminal',
    icon: <TerminalIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('terminal'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelTerminalContent {...props} />
    ),
  },
  'activity-section': {
    kind: 'activity-section',
    title: 'Activity',
    icon: <LineChart1Icon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('activity-section'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelActivityContent {...props} />
    ),
  },
  browser: {
    kind: 'browser',
    title: 'Browser',
    icon: <GlobeIcon />,
    canPopOut: false,
    isWindowBound: true,
    singleton: SINGLETON_PANEL_KINDS.has('browser'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelBrowserContent {...props} />
    ),
  },
  'change-diagram': {
    kind: 'change-diagram',
    title: 'Change Diagram',
    icon: <ChangeDiagramIcon size="sm" />,
    canPopOut: true,
    isWindowBound: false,
    singleton: true,
    render: (props: PanelContentProps): ReactNode => (
      <PanelChangeDiagramContent {...props} />
    ),
  },
  'file-explorer': {
    kind: 'file-explorer',
    title: 'File Explorer',
    icon: <FolderIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('file-explorer'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelFileExplorerContent {...props} />
    ),
  },
  'activity-card': {
    kind: 'activity-card',
    title: 'Activity card',
    icon: <LineChart1Icon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('activity-card'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelActivityCardContent {...props} />
    ),
  },
  usage: {
    kind: 'usage',
    title: 'Usage',
    icon: <DataUsageIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('usage'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelUsageContent {...props} />
    ),
  },
  automations: {
    kind: 'automations',
    title: 'Workflows',
    icon: <WorkflowsIcon size="xl" />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('automations'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelAutomationsContent {...props} />
    ),
  },
  'pipeline-execution': {
    kind: 'pipeline-execution',
    title: PIPELINE_EXECUTION_PANEL_TITLE,
    icon: <PipelineIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('pipeline-execution'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelPipelineExecutionContent {...props} />
    ),
  },
  plan: {
    kind: 'plan',
    title: 'Plan',
    icon: <PlansIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('plan'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelPlanContent {...props} />
    ),
  },
  'plan-diagram': {
    kind: 'plan-diagram',
    title: 'Plan diagram',
    icon: <ChangeDiagramIcon size="sm" />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('plan-diagram'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelPlanDiagramContent {...props} />
    ),
  },
  'chat-visuals': {
    kind: 'chat-visuals',
    title: CHAT_VISUALS_PANEL_TITLE,
    icon: <ChatVisualsIcon />,
    canPopOut: false,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('chat-visuals'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelChatVisualsContent {...props} />
    ),
  },
  subagents: {
    kind: 'subagents',
    title: SUBAGENTS_PANEL_TITLE,
    icon: <AgentIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('subagents'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelSubagentsContent {...props} />
    ),
  },
  'subagent-chat': {
    kind: 'subagent-chat',
    title: SUBAGENT_CHAT_PANEL_FALLBACK_TITLE,
    icon: <AgentIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('subagent-chat'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelSubagentChatContent {...props} />
    ),
  },
  ledger: {
    kind: 'ledger',
    title: 'Feed',
    icon: <FeedIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('ledger'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelLedgerContent {...props} />
    ),
  },
  cost: {
    kind: 'cost',
    title: 'Cost',
    icon: <CostIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('cost'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelCostContent {...props} />
    ),
  },
  'bot-work': {
    kind: 'bot-work',
    title: BOT_WORK_PANEL_TITLE,
    icon: <TaskIcon />,
    canPopOut: false,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('bot-work'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelBotWorkContent {...props} />
    ),
  },
  'session-breakdown': {
    kind: 'session-breakdown',
    title: 'Session breakdown',
    icon: <BarChart4BarsIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('session-breakdown'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelSessionBreakdownContent {...props} />
    ),
  },
  'mod-pane': {
    kind: 'mod-pane',
    title: MOD_PANE_PANEL_NAME,
    icon: <PluginsIcon />,
    canPopOut: true,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('mod-pane'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelModPaneContent {...props} />
    ),
  },
  'new-tab': {
    kind: 'new-tab',
    title: 'New tab',
    icon: <SquarePlusIcon />,
    canPopOut: false,
    isWindowBound: false,
    singleton: SINGLETON_PANEL_KINDS.has('new-tab'),
    render: (props: PanelContentProps): ReactNode => (
      <PanelContentFrame kind="new-tab" panelId={props.panelId}>
        <PanelNewTabContent {...props} />
      </PanelContentFrame>
    ),
  },
};

export function getPanelDefinition(kind: PanelKind): DesktopPanelDefinition {
  return DESKTOP_PANEL_DEFINITIONS[kind];
}

export function renderPanelContent(props: PanelContentProps): ReactNode {
  if (!isPanelKind(props.kind)) {
    return (
      <div className="shrink-0 p-2">
        <Notice
          errorSource="panel-unknown-kind"
          intent="destructive"
          data-testid="panel-unknown-kind"
          className=""
        >
          Unknown panel kind: {props.kind}
        </Notice>
      </div>
    );
  }
  const content = getPanelDefinition(props.kind).render(props);
  return __CANOPY_E2E__ ? (
    <>
      <RenderFaultProbe target={`panel:${props.panelId}`} />
      {content}
    </>
  ) : (
    content
  );
}

export type AddablePanelGroup = 'usage' | 'automations' | 'session-breakdown';

export interface AddablePanelEntry {
  readonly kind: PanelKind;
  readonly instance?: Readonly<Record<string, string>>;
  readonly label: string;
  readonly icon: ReactNode;
  readonly group?: AddablePanelGroup;
}

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, '');
  const separator = Math.max(
    normalized.lastIndexOf('/'),
    normalized.lastIndexOf('\\'),
  );
  return separator === -1 ? normalized : normalized.slice(separator + 1);
}

export function listAddablePanels(
  worktreeKey: string,
  ledgerEnabled = useFeatureFlagsStore
    .getState()
    .isEnabled(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
): AddablePanelEntry[] {
  const entries: AddablePanelEntry[] = [];

  for (const kind of PANEL_KINDS) {
    const definition = DESKTOP_PANEL_DEFINITIONS[kind];
    if (pairedTaskHidesPanelKind(worktreeKey, kind)) continue;
    if (
      kind === 'change-diagram' &&
      panelSurfaceForWorktreeKey(worktreeKey) === 'cowork'
    )
      continue;
    if (kind === 'ledger' && !ledgerEnabled) continue;
    if (kind === 'bot-work') {
      if (canAddBotWorkPanel(worktreeKey))
        entries.push({
          kind,
          label: BOT_WORK_PANEL_ADD_LABEL,
          icon: definition.icon,
        });
      continue;
    }
    if (kind === 'browser') {
      if (isAuxPanelLayoutKey(worktreeKey) || !isInAppBrowserAvailable()) {
        continue;
      }
      entries.push({
        kind,
        label: earlyAccessTitle(definition.title),
        icon: definition.icon,
      });
      continue;
    }
    if (kind === 'subagents') {
      entries.push({
        kind,
        label: earlyAccessTitle(definition.title),
        icon: definition.icon,
      });
      continue;
    }
    if (!definition.singleton) {
      continue;
    }
    const instanceKey = getPanelInstanceKey({ kind, instance: undefined });
    if (findPanelByInstanceKey(worktreeKey, instanceKey) === null) {
      entries.push({
        kind,
        label: earlyAccessTitle(definition.title),
        icon: definition.icon,
      });
    }
  }

  const chatTabs =
    useChatStore.getState().worktreeChats[worktreeKey]?.tabs ?? [];
  for (const tab of chatTabs) {
    if (tab.kind === 'file') {
      const instance: Record<string, string> = {
        fileTabId: tab.id,
        ...(tab.filePath !== undefined ? { filePath: tab.filePath } : {}),
      };
      const instanceKey = getPanelInstanceKey({ kind: 'file-diff', instance });
      if (findPanelByInstanceKey(worktreeKey, instanceKey) === null) {
        entries.push({
          kind: 'file-diff',
          instance,
          label: tab.filePath ? basenameOf(tab.filePath) : tab.title,
          icon: DESKTOP_PANEL_DEFINITIONS['file-diff'].icon,
        });
      }
      continue;
    }
    const instance: Record<string, string> = { chatTabId: tab.id };
    const instanceKey = getPanelInstanceKey({ kind: 'chat', instance });
    if (findPanelByInstanceKey(worktreeKey, instanceKey) === null) {
      entries.push({
        kind: 'chat',
        instance,
        label: tab.title,
        icon: DESKTOP_PANEL_DEFINITIONS.chat.icon,
      });
    }
    const breakdownInstance: Record<string, string> = { chatId: tab.id };
    const breakdownKey = getPanelInstanceKey({
      kind: 'session-breakdown',
      instance: breakdownInstance,
    });
    if (findPanelByInstanceKey(worktreeKey, breakdownKey) === null) {
      entries.push({
        kind: 'session-breakdown',
        instance: breakdownInstance,
        label: tab.title,
        icon: DESKTOP_PANEL_DEFINITIONS['session-breakdown'].icon,
        group: 'session-breakdown',
      });
    }
  }

  for (const variant of USAGE_PANEL_VARIANTS) {
    const instance: Record<string, string> = { variant };
    const instanceKey = getPanelInstanceKey({ kind: 'usage', instance });
    if (findPanelByInstanceKey(worktreeKey, instanceKey) === null) {
      entries.push({
        kind: 'usage',
        instance,
        label: USAGE_PANEL_VARIANT_LABELS[variant],
        icon: DESKTOP_PANEL_DEFINITIONS.usage.icon,
        group: 'usage',
      });
    }
  }

  for (const variant of AUTOMATIONS_PANEL_VARIANTS) {
    const instance: Record<string, string> = { variant };
    const instanceKey = getPanelInstanceKey({ kind: 'automations', instance });
    if (findPanelByInstanceKey(worktreeKey, instanceKey) === null) {
      entries.push({
        kind: 'automations',
        instance,
        label: AUTOMATIONS_PANEL_VARIANT_LABELS[variant],
        icon: DESKTOP_PANEL_DEFINITIONS.automations.icon,
        group: 'automations',
      });
    }
  }

  const surface: ActivitySurface =
    panelSurfaceForWorktreeKey(worktreeKey) === 'cowork'
      ? 'cowork'
      : 'worktree';
  for (const section of getActivitySectionsForSurface(surface)) {
    if (section.id === 'cost') continue;
    if (!layoutScopeServesActivitySection(worktreeKey, section.id)) continue;
    const instance: Record<string, string> = { sectionId: section.id };
    const instanceKey = getPanelInstanceKey({
      kind: 'activity-card',
      instance,
    });
    if (findPanelByInstanceKey(worktreeKey, instanceKey) === null) {
      entries.push({
        kind: 'activity-card',
        instance,
        label: section.title,
        icon: section.icon,
      });
    }
  }

  return entries;
}
