import {
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type {
  PipelineEditorOpenLocator,
  PipelineEditorRow,
} from '@canopy/desktop-shared/types';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import {
  usePipelineList,
  type PipelineEnabledOptions,
  type PipelineEnabledResult,
  type SharedCloudListState,
} from '../../hooks/usePipelineList';
import { PipelineListView } from '../pipeline/PipelineListView';
import { useClearWorkflowsKeyboardTarget } from '../workflows/workflowsTabContext';
import { PipelineChatPanel } from '../pipeline/PipelineChatPanel';
import { useCurrentUiStateReporter } from '../../hooks/useCurrentUiStateReporter';
import { useChatStore } from '../../stores/chatStore';
import {
  askNavigationGuard,
  runWithoutNavigationGuard,
  useNavigationStore,
} from '../../stores/navigationStore';
import {
  pipelineEditLinkFromLocator,
  withWorkflowDraftKey,
  workflowEditKey,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import {
  usePipelineEditorBridgeStore,
  type PipelineEditorControllerTarget,
  type PipelineEditorPageController,
} from '../../stores/pipelineEditorBridgeStore';
import {
  consumePipelineAssistantNewChatRequest,
  requestPipelineAssistantNewChat,
} from '@/lib/pipelineAssistantEvents';
import { startPipelineInterviewChat } from '@/lib/pipelineInterview';
import {
  WorkflowEditToolbar,
  type PipelineAssistantContext,
} from '@canopy/ui-app/workflows';
import { useWorkflowEditView } from './useWorkflowEditView';
import { workflowEditBackLabel } from '@/lib/workflows/edit-back';
import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';
import { SharePipelineModal } from '../pipeline/SharePipelineModal';
import { useShareAccess } from '../../hooks/useShareAccess';
import { SHARE_PIPELINE_GATE_CONTEXT } from '@/lib/share-gate-context';
import {
  fetchPipelineDocument,
  pipelineInfoToDocumentLocator,
} from '@/lib/pipelineDocument';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';

export type ProjectContext = {
  cwd: string;
  worktree: { projectId: string; worktreeId: string; repoId?: string };
};
type ProjectContextResolution = {
  selectionKey: string;
  context?: ProjectContext;
};

async function guardAllowsLeaving(): Promise<boolean> {
  const decision = askNavigationGuard('workflows-library');
  if (typeof decision === 'boolean') return decision;
  return decision.catch(() => false);
}

async function openGuardedWorkflowEdit(
  target: WorkflowEditTarget,
): Promise<WorkflowEditTarget | null> {
  const shown = useNavigationStore.getState().workflowEdit;
  const sameItem =
    shown !== undefined && workflowEditKey(shown) === workflowEditKey(target);
  if (!sameItem && !(await guardAllowsLeaving())) return null;
  runWithoutNavigationGuard((): void =>
    useNavigationStore.getState().openWorkflowEdit(target),
  );
  return useNavigationStore.getState().workflowEdit ?? null;
}

async function openPipelineEditor(
  target: Extract<WorkflowEditTarget, { kind: 'pipeline' }>,
): Promise<PipelineEditorControllerTarget | null> {
  const opened = await openGuardedWorkflowEdit(target);
  return opened?.kind === 'pipeline'
    ? {
        pipelineId: opened.pipelineId,
        draftKey: opened.draftKey,
        cwd: opened.cwd,
        pipelineFilePath: opened.filePath,
        sharedRemoteId: opened.sharedRemoteId,
      }
    : null;
}

async function leaveWorkflowEditForList(): Promise<boolean> {
  const navigation = useNavigationStore.getState();
  if (navigation.workflowEdit !== undefined && !(await guardAllowsLeaving())) {
    return false;
  }
  runWithoutNavigationGuard((): void => {
    useNavigationStore.getState().navigate('workflows-library');
    useNavigationStore.setState({ workflowEdit: undefined });
  });
  return true;
}

const MIN_PANEL_PERCENT = 20;
const MAX_PANEL_PERCENT = 65;
let panelWidthSave: Promise<void> | undefined;

async function openNewPipelineDraft(): Promise<void> {
  const draft = withWorkflowDraftKey({ kind: 'pipeline', pipelineId: null });
  const itemKey = workflowEditKey(draft);
  requestPipelineAssistantNewChat(itemKey);
  const opened = await openGuardedWorkflowEdit(draft);
  if (opened === null) consumePipelineAssistantNewChatRequest(itemKey);
}

export interface WorkflowEditDetails {
  readonly title: string;
  readonly readOnly: boolean;
  readonly assistant?: PipelineAssistantContext;
}

function workflowEditCrumbLabel(target: WorkflowEditTarget): string {
  const label = workflowEditBackLabel(target);
  return label === 'Library' ? 'Workflows' : label;
}

interface WorkflowEditorAssistantProps {
  readonly creating: boolean;
  readonly assistantContext: PipelineAssistantContext | undefined;
  readonly widthPercent: number;
  readonly unavailable: boolean;
}

function WorkflowEditorAssistant({
  creating,
  assistantContext,
  widthPercent,
  unavailable,
}: WorkflowEditorAssistantProps): JSX.Element {
  return (
    <div
      className="min-h-0 shrink-0"
      style={{ width: `${widthPercent}%` }}
      data-testid="pipeline-chat-drawer"
      data-placement="start"
      data-workflow-edit-card=""
      inert={unavailable}
    >
      <div className="flex h-full min-h-0 flex-col pb-12">
        <PipelineChatPanel
          creating={creating}
          {...(assistantContext ? { assistantContext } : {})}
        />
      </div>
    </div>
  );
}

function clampPanelPercent(percent: number): number {
  return Math.min(MAX_PANEL_PERCENT, Math.max(MIN_PANEL_PERCENT, percent));
}

function toPipelineEditorRow(
  info: PipelineInfo,
  cwd: string | undefined,
): PipelineEditorRow {
  return {
    pipelineId: info.id,
    name: info.name,
    source: info.source,
    readonly: info.readonly,
    ...(info.source === 'project' && cwd ? { cwd } : {}),
    ...(info.source === 'project' && info.filePath
      ? { pipelineFilePath: info.filePath }
      : {}),
    ...(info.source === 'shared' && info.remoteId
      ? { sharedRemoteId: info.remoteId }
      : {}),
  };
}

export interface PipelinesPageListApi {
  readonly pipelines: readonly PipelineInfo[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
  readonly shared: SharedCloudListState;
  readonly refreshSharedList: () => Promise<void>;
  readonly loadMoreSharedList: () => Promise<void>;
  readonly disabledPipelineIds: ReadonlySet<string>;
  readonly setPipelineEnabled: (
    id: string,
    enabled: boolean,
    options?: PipelineEnabledOptions,
  ) => Promise<PipelineEnabledResult>;
  readonly createNew: () => void;
  readonly startInterview: () => void;
  readonly interviewPending: boolean;
  readonly edit: (pipeline: PipelineInfo) => void;
  readonly remove: (
    pipeline: PipelineInfo,
    options?: { callerShowsFailure?: () => boolean },
  ) => Promise<void>;
  readonly duplicate: (pipeline: PipelineInfo) => Promise<void>;
  readonly share: (pipeline: PipelineInfo) => void;
  readonly sharePendingId: string | null;
  readonly shareError: string | null;
  readonly reportEdit: (details: WorkflowEditDetails | null) => void;
  readonly editActionsTarget: HTMLElement | null;
  readonly projectId: string | undefined;
  readonly projectContext: ProjectContext | undefined;
  readonly projectContextPending: boolean;
  readonly openDuplicate: (pipeline: PipelineInfo) => Promise<void>;
}

export interface PipelinesPageProps {
  readonly renderList?: (api: PipelinesPageListApi) => ReactNode;
}

export function PipelinesPage({
  renderList,
}: PipelinesPageProps = {}): JSX.Element {
  const contextEnabled = useCanopyOrgProjectsEnabled();
  const selectedWorktree = useChatStore((s) => s.selectedWorktree);
  const workflowEdit = useNavigationStore((s) => s.workflowEdit);
  const pipelineEditorOpen = workflowEdit?.kind === 'pipeline';
  const editorUnregistered = usePipelineEditorBridgeStore(
    (s) => s.editorController === null,
  );
  const selectedWorktreeKey = selectedWorktree
    ? `${selectedWorktree.projectId}\0${selectedWorktree.worktreeId}`
    : undefined;
  const [projectContextResolution, setProjectContextResolution] = useState<
    ProjectContextResolution | undefined
  >(undefined);
  const projectContext =
    selectedWorktreeKey !== undefined &&
    projectContextResolution?.selectionKey === selectedWorktreeKey
      ? projectContextResolution.context
      : undefined;
  const projectContextPending =
    selectedWorktreeKey !== undefined &&
    projectContextResolution?.selectionKey !== selectedWorktreeKey;
  const cwd = projectContext?.cwd;

  const [isResizing, setIsResizing] = useState(false);
  const [panelWidthReady, setPanelWidthReady] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<{
    divider: HTMLDivElement;
    pointerId: number;
    startX: number;
    startPercent: number;
    percent: number | null;
  } | null>(null);
  const {
    pipelines,
    loading,
    error,
    refresh,
    deletePipeline,
    duplicatePipeline,
    disabledPipelineIds,
    setPipelineEnabled,
    refreshSharedList,
    loadMoreShared,
    deleteSharedPipeline,
    setSharedFilters,
    shared,
  } = usePipelineList(cwd, projectContext?.worktree);

  const [editDetails, reportEdit] = useState<WorkflowEditDetails | null>(null);
  const [editActionsTarget, setEditActionsTarget] =
    useState<HTMLDivElement | null>(null);
  const {
    open: editViewOpen,
    openRef: editViewOpenRef,
    chatPercent: editChatPercent,
    setChatPercent: setEditChatPercent,
  } = useWorkflowEditView(pipelineEditorOpen);
  const [interviewPending, setInterviewPending] = useState(false);
  const interviewPendingRef = useRef(false);
  const handleStartInterview = useCallback((): void => {
    if (interviewPendingRef.current) return;
    interviewPendingRef.current = true;
    setInterviewPending(true);
    void startPipelineInterviewChat().finally(() => {
      interviewPendingRef.current = false;
      setInterviewPending(false);
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        await panelWidthSave;
        if (cancelled) return;
        const prefs = await window.api.loadPreferences();
        if (cancelled) return;
        if (prefs.workflowEditChatWidthPercent !== undefined) {
          setEditChatPercent(prefs.workflowEditChatWidthPercent);
        }
        setPanelWidthReady(true);
      } catch {
        if (!cancelled) setPanelWidthReady(true);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [setEditChatPercent]);

  const updateWidthFromPointer = useCallback(
    (clientX: number): void => {
      const resize = resizeRef.current;
      const container = containerRef.current;
      if (!resize || !container) return;
      if (!editViewOpenRef.current) return;
      const bounds = container.getBoundingClientRect();
      if (bounds.width <= 0) return;
      const deltaX = clientX - resize.startX;
      const percent = clampPanelPercent(
        resize.startPercent + (deltaX / bounds.width) * 100,
      );
      if (percent === (resize.percent ?? resize.startPercent)) return;
      resize.percent = percent;
      setEditChatPercent(percent);
    },
    [editViewOpenRef, setEditChatPercent],
  );

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0 || !panelWidthReady || resizeRef.current) return;
      event.preventDefault();
      const divider = event.currentTarget;
      divider.setPointerCapture(event.pointerId);
      resizeRef.current = {
        divider,
        pointerId: event.pointerId,
        startX: event.clientX,
        startPercent: editChatPercent,
        percent: null,
      };
      setIsResizing(true);
    },
    [editChatPercent, panelWidthReady],
  );

  const finishResize = useCallback(
    (commit: boolean): void => {
      const resize = resizeRef.current;
      if (!resize) return;
      resizeRef.current = null;
      setIsResizing(false);
      if (resize.divider.hasPointerCapture(resize.pointerId)) {
        resize.divider.releasePointerCapture(resize.pointerId);
      }
      if (resize.percent === null || resize.percent === resize.startPercent)
        return;
      if (!commit) {
        setEditChatPercent(resize.startPercent);
        return;
      }
      panelWidthSave = window.api
        .savePreferences({ workflowEditChatWidthPercent: resize.percent })
        .then((): undefined => undefined)
        .catch(() => {});
    },
    [setEditChatPercent],
  );

  const handleResizePointerMove = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const resize = resizeRef.current;
    if (resize?.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) === 0 || !editViewOpen) {
      finishResize(false);
      return;
    }
    updateWidthFromPointer(event.clientX);
  };

  const handleResizePointerUp = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const resize = resizeRef.current;
    if (resize?.pointerId !== event.pointerId || (event.buttons & 1) !== 0)
      return;
    finishResize(event.button === 0 && editViewOpen);
  };

  const handleResizePointerCancel = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    if (resizeRef.current?.pointerId === event.pointerId) finishResize(false);
  };

  useEffect((): (() => void) | undefined => {
    if (!isResizing) return undefined;

    const handleBlur = (): void => finishResize(false);
    const originalCursor = document.body.style.cursor;
    const originalUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('blur', handleBlur);

    return (): void => {
      window.removeEventListener('blur', handleBlur);
      document.body.style.cursor = originalCursor;
      document.body.style.userSelect = originalUserSelect;
    };
  }, [finishResize, isResizing]);

  useEffect(() => {
    let cancelled = false;

    async function loadCwd(): Promise<void> {
      if (!selectedWorktree) {
        setProjectContextResolution(undefined);
        return;
      }

      try {
        const worktree = {
          projectId: selectedWorktree.projectId,
          worktreeId: selectedWorktree.worktreeId,
        };
        const nextCwd = await window.api.getWorktreePath({
          projectId: worktree.projectId,
          worktreeId: worktree.worktreeId,
        });
        if (!cancelled) {
          setProjectContextResolution({
            selectionKey: `${worktree.projectId}\0${worktree.worktreeId}`,
            context: { cwd: nextCwd, worktree },
          });
        }
      } catch {
        if (!cancelled) {
          setProjectContextResolution({
            selectionKey: `${selectedWorktree.projectId}\0${selectedWorktree.worktreeId}`,
          });
        }
      }
    }

    void loadCwd();
    return (): void => {
      cancelled = true;
    };
  }, [selectedWorktree]);

  const { requestShare, shareGateModal } = useShareAccess();
  const [shareTarget, setShareTarget] = useState<PipelineData | null>(null);
  const [sharePendingId, setSharePendingId] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);

  const shareSeqRef = useRef(0);
  const listViewActiveRef = useRef(true);

  const handleRowShare = useCallback(
    (info: PipelineInfo): void => {
      setShareError(null);
      const requestSeq = ++shareSeqRef.current;
      requestShare(SHARE_PIPELINE_GATE_CONTEXT, () => {
        if (!listViewActiveRef.current || requestSeq !== shareSeqRef.current) {
          return;
        }
        const seq = requestSeq;
        setSharePendingId(`${info.source}:${info.id}`);
        void (async (): Promise<void> => {
          try {
            const loaded = await fetchPipelineDocument(info, cwd);
            if (seq !== shareSeqRef.current) {
              return;
            }
            if (loaded.error !== undefined || !loaded.data) {
              setShareError(loaded.error ?? 'Failed to load workflow');
              return;
            }
            setShareTarget(loaded.data);
          } finally {
            if (seq === shareSeqRef.current) {
              setSharePendingId(null);
            }
          }
        })();
      });
    },
    [cwd, requestShare],
  );

  const listViewActive = workflowEdit === undefined;
  useClearWorkflowsKeyboardTarget(!listViewActive);
  useEffect(() => {
    const wasActive = listViewActiveRef.current;
    listViewActiveRef.current = listViewActive;
    if (listViewActive) {
      if (!wasActive) void refresh();
      return;
    }
    shareSeqRef.current += 1;
    setSharePendingId(null);
    setShareTarget(null);
    setShareError(null);
  }, [listViewActive, refresh]);

  const registerPageController = usePipelineEditorBridgeStore(
    (s) => s.registerPageController,
  );
  const unregisterPageController = usePipelineEditorBridgeStore(
    (s) => s.unregisterPageController,
  );
  const pipelinesRef = useRef(pipelines);
  pipelinesRef.current = pipelines;
  const sharedRowsRef = useRef(shared.rows);
  sharedRowsRef.current = shared.rows;
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const projectContextRef = useRef(projectContext);
  projectContextRef.current = projectContext;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    const controller: PipelineEditorPageController = {
      openEditor: (
        locator: PipelineEditorOpenLocator,
      ): Promise<PipelineEditorControllerTarget | null> =>
        openPipelineEditor({
          kind: 'pipeline',
          pipelineId: locator.pipelineId ?? null,
          ...(locator.cwd !== undefined ? { cwd: locator.cwd } : {}),
          ...(locator.pipelineFilePath !== undefined
            ? { filePath: locator.pipelineFilePath }
            : {}),
          ...(locator.sharedRemoteId !== undefined
            ? { sharedRemoteId: locator.sharedRemoteId }
            : {}),
          ...(locator.cwd !== undefined &&
          locator.cwd === projectContextRef.current?.cwd
            ? { worktree: projectContextRef.current.worktree }
            : {}),
        }),
      openNewDraft: (): Promise<PipelineEditorControllerTarget | null> =>
        openPipelineEditor({
          kind: 'pipeline',
          pipelineId: null,
        }),
      goToList: async (): Promise<boolean> => {
        const left = await leaveWorkflowEditForList();
        if (left) void refreshRef.current();
        return left;
      },
      getPipelineRows: (): PipelineEditorRow[] => {
        const currentCwd = cwdRef.current;
        return [
          ...pipelinesRef.current.map((info) =>
            toPipelineEditorRow(info, currentCwd),
          ),
          ...sharedRowsRef.current.map((info) =>
            toPipelineEditorRow(info, currentCwd),
          ),
        ];
      },
    };
    registerPageController(controller);
    return (): void => {
      unregisterPageController(controller);
    };
  }, [registerPageController, unregisterPageController]);

  useEffect(() => {
    if (!editViewOpen) finishResize(false);
  }, [editViewOpen, finishResize]);
  useCurrentUiStateReporter('pipelines.chatPanel', {
    visible: editViewOpen,
    widthPercent: Math.round(editChatPercent),
  });
  const handleRowDelete = async (
    pipeline: PipelineInfo,
    options?: { callerShowsFailure?: () => boolean },
  ): Promise<void> => {
    const deleted =
      pipeline.source === 'shared'
        ? pipeline.remoteId !== undefined &&
          (await deleteSharedPipeline(pipeline.remoteId, options))
        : await deletePipeline(pipeline.id, options);
    if (!deleted) throw new Error('The workflow could not be deleted.');
  };
  const handleRowEdit = (pipeline: PipelineInfo): void =>
    useNavigationStore.getState().openPipelineEdit({
      ...pipelineEditLinkFromLocator(
        pipelineInfoToDocumentLocator(pipeline, cwd),
      ),
      ...(pipeline.source === 'project' && projectContext
        ? { worktree: projectContext.worktree }
        : {}),
    });
  const handleOpenDuplicate = async (pipeline: PipelineInfo): Promise<void> => {
    const origin = useNavigationStore.getState().workflowEdit;
    const originKey = origin === undefined ? null : workflowEditKey(origin);
    const copy = await duplicatePipeline(pipeline);
    if (!copy) throw new Error('The workflow could not be duplicated.');
    const shown = useNavigationStore.getState().workflowEdit;
    if ((shown === undefined ? null : workflowEditKey(shown)) !== originKey) {
      return;
    }
    useNavigationStore.getState().replaceWorkflowEdit({
      kind: 'pipeline',
      ...pipelineEditLinkFromLocator(pipelineInfoToDocumentLocator(copy, cwd)),
      ...(shown?.returnTo !== undefined ? { returnTo: shown.returnTo } : {}),
    });
  };
  const createNew = (): void => {
    void openNewPipelineDraft();
  };
  const leaveEditView = (): void => {
    useNavigationStore.getState().closeWorkflowEdit();
  };

  const mainContent = renderList ? (
    renderList({
      pipelines,
      loading,
      error,
      refresh,
      shared,
      refreshSharedList,
      loadMoreSharedList: loadMoreShared,
      disabledPipelineIds,
      setPipelineEnabled,
      createNew,
      startInterview: handleStartInterview,
      interviewPending,
      edit: handleRowEdit,
      remove: handleRowDelete,
      duplicate: async (pipeline) => {
        const copy = await duplicatePipeline(pipeline);
        if (!copy) throw new Error('No copy was made.');
      },
      share: handleRowShare,
      sharePendingId,
      shareError,
      reportEdit,
      editActionsTarget,
      projectId: projectContext?.worktree.projectId,
      projectContext,
      projectContextPending,
      openDuplicate: handleOpenDuplicate,
    })
  ) : (
    <PipelineListView
      onOpenImported={(id) =>
        useNavigationStore
          .getState()
          .openPipelineEdit({ pipelineId: id, source: 'user' })
      }
      pipelines={pipelines}
      loading={loading}
      error={error}
      onRefresh={refresh}
      onCreateNew={createNew}
      onStartInterview={handleStartInterview}
      interviewPending={interviewPending}
      onEdit={handleRowEdit}
      onDelete={async (id) => {
        await deletePipeline(id);
      }}
      onDuplicate={async (pipeline) => {
        await duplicatePipeline(pipeline);
      }}
      onShare={handleRowShare}
      sharePendingId={sharePendingId}
      actionError={shareError}
      disabledPipelineIds={disabledPipelineIds}
      onToggleEnabled={setPipelineEnabled}
      sharedState={shared}
      onSharedActivate={() => {
        void refreshSharedList();
      }}
      onSharedRefresh={refreshSharedList}
      onLoadMoreShared={loadMoreShared}
      onSharedFilterChange={setSharedFilters}
      onSharedDelete={async (remoteId) => {
        await deleteSharedPipeline(remoteId);
      }}
      onOpenAccountSettings={() => openCloudAccountSettings()}
    />
  );

  const editorAssistant = editViewOpen ? (
    <WorkflowEditorAssistant
      creating={
        workflowEdit?.kind === 'pipeline' && workflowEdit.pipelineId === null
      }
      assistantContext={editDetails?.assistant}
      widthPercent={editChatPercent}
      unavailable={pipelineEditorOpen && editorUnregistered}
    />
  ) : null;
  const resizeRail = editViewOpen ? (
    <div
      className={`canopy-sash vertical -translate-x-1/2 [--canopy-sash-size:8px] ${isResizing ? 'active' : ''}`}
      style={{
        left: `calc(${editChatPercent}% + var(--inset-card-gap, 0px) / 2)`,
      }}
      onPointerDown={handleResizePointerDown}
      onPointerMove={handleResizePointerMove}
      onPointerUp={handleResizePointerUp}
      onPointerCancel={handleResizePointerCancel}
      onLostPointerCapture={handleResizePointerCancel}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize workflow assistant"
      aria-disabled={!panelWidthReady}
      aria-valuemin={MIN_PANEL_PERCENT}
      aria-valuemax={MAX_PANEL_PERCENT}
      aria-valuenow={Math.round(editChatPercent)}
    />
  ) : null;
  const main = (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-testid="pipelines-main"
      {...(editViewOpen ? { 'data-workflow-edit-card': '' } : {})}
    >
      {editViewOpen && workflowEdit !== undefined ? (
        <WorkflowEditToolbar
          backLabel={workflowEditCrumbLabel(workflowEdit)}
          onLeave={leaveEditView}
          actionsRef={setEditActionsTarget}
          {...(editDetails !== null
            ? { title: editDetails.title, privateTitle: true }
            : {
                title:
                  workflowEdit.kind === 'pipeline' &&
                  workflowEdit.pipelineId === null
                    ? 'New workflow'
                    : WORKFLOW_ITEM_LABEL,
              })}
        />
      ) : null}
      {mainContent}
    </div>
  );

  return (
    <div
      className="relative flex h-full min-h-0 flex-col"
      data-testid="page-pipelines-root"
    >
      <div
        ref={containerRef}
        className="relative flex min-h-0 flex-1"
        {...(editViewOpen ? { 'data-testid': 'workflow-edit-cards' } : {})}
      >
        {editorAssistant}
        {main}
        {resizeRail}
      </div>

      {shareGateModal}
      {listViewActive && shareTarget && (
        <SharePipelineModal
          pipeline={shareTarget.content}
          localPipelineInfo={shareTarget.info}
          {...(contextEnabled && shareTarget.info.source === 'project'
            ? { worktree: projectContext?.worktree }
            : {})}
          onClose={() => setShareTarget(null)}
          onOpenAccountSettings={() => openCloudAccountSettings()}
          onShared={() => {
            void refresh();
            void refreshSharedList();
          }}
          onPublicLinkRemoved={() => void refreshSharedList()}
        />
      )}
    </div>
  );
}
