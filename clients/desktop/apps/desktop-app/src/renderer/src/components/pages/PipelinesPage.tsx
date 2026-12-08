import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '../../stores/featureFlagsStore';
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

export type ProjectContext = {
  cwd: string;
  worktree: { projectId: string; worktreeId: string; repoId?: string };
};
type ProjectContextResolution = {
  selectionKey: string;
  context?: ProjectContext;
};

/** Resolves the guard's answer for leaving the shown item; a failure keeps it. */
async function guardAllowsLeaving(): Promise<boolean> {
  const decision = askNavigationGuard('workflows-library');
  if (typeof decision === 'boolean') return decision;
  return decision.catch(() => false);
}

/**
 * Opens `target` in the edit shell once the unsaved-changes guard allows it,
 * for the pipeline assistant's tools, which must learn whether it opened.
 * Resolves the opened target (a new draft carries its key), or null when the
 * person kept editing. The guard also answers "kept editing" when another
 * item replaced its prompt or the shell unmounted, so a tool call never
 * waits on a prompt that is gone.
 */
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

/** Closes the edit shell onto the Library list, asking first when dirty. */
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

/**
 * Opens a new pipeline draft with a new assistant chat for it (CAN-4319).
 * A person who keeps the open item keeps its chat too.
 */
async function openNewPipelineDraft(): Promise<void> {
  const draft = withWorkflowDraftKey({ kind: 'pipeline', pipelineId: null });
  const itemKey = workflowEditKey(draft);
  requestPipelineAssistantNewChat(itemKey);
  const opened = await openGuardedWorkflowEdit(draft);
  if (opened === null) consumePipelineAssistantNewChatRequest(itemKey);
}

/** What the edit shell reports about the open pipeline. */
export interface WorkflowEditDetails {
  readonly title: string;
  readonly readOnly: boolean;
  /** For the assistant's empty chat; absent for a new workflow. */
  readonly assistant?: PipelineAssistantContext;
}

/**
 * The edit view bar's first crumb: where its way back goes. The Library is
 * a tab of the Workflows page, which the crumb names.
 */
function workflowEditCrumbLabel(target: WorkflowEditTarget): string {
  const label = workflowEditBackLabel(target);
  return label === 'Library' ? 'Workflows' : label;
}

interface WorkflowEditorAssistantProps {
  /** A new workflow: its empty chat offers starters. */
  readonly creating: boolean;
  /** The open saved workflow, for what its empty chat offers. */
  readonly assistantContext: PipelineAssistantContext | undefined;
  readonly widthPercent: number;
}

function WorkflowEditorAssistant({
  creating,
  assistantContext,
  widthPercent,
}: WorkflowEditorAssistantProps): JSX.Element {
  return (
    <div
      className="min-h-0 shrink-0"
      style={{ width: `${widthPercent}%` }}
      data-testid="pipeline-chat-drawer"
      data-placement="start"
      data-workflow-edit-card=""
    >
      {/* Keep the full-height composer's controls above the shell status chip. */}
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

/**
 * Map a `PipelineInfo` row into the transport's source-aware
 * {@link PipelineEditorRow} so the assistant can `open` any visible row. The
 * optional locator fields carry whatever the row's source needs:
 * project rows carry `cwd` + `pipelineFilePath`; shared rows carry
 * `sharedRemoteId`; user/bundled rows are addressed by `pipelineId` alone.
 */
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

/**
 * What the page's list view works with: the pipelines it loaded and the row
 * handlers it owns. The Workflows Library (CAN-3981) draws its own table from
 * this instead of the page's `PipelineListView`.
 */
export interface PipelinesPageListApi {
  readonly pipelines: readonly PipelineInfo[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
  readonly shared: SharedCloudListState;
  readonly refreshSharedList: () => Promise<void>;
  /** Loads the next page of shared pipelines, when there is one. */
  readonly loadMoreSharedList: () => Promise<void>;
  readonly disabledPipelineIds: ReadonlySet<string>;
  readonly setPipelineEnabled: (id: string, enabled: boolean) => Promise<void>;
  /**
   * Opens a new pipeline (CAN-4319): the assistant chat beside the editor,
   * on a new chat, with no choice to make first.
   */
  readonly createNew: () => void;
  /** Starts the AI pipeline interview in a new chat. */
  readonly startInterview: () => void;
  readonly interviewPending: boolean;
  readonly edit: (pipeline: PipelineInfo) => void;
  /**
   * `callerShowsFailure`: asked when the delete fails, whether the caller's
   * confirmation still shows (and records) it, so the list's load error does
   * not also raise it.
   */
  readonly remove: (
    pipeline: PipelineInfo,
    options?: { callerShowsFailure?: () => boolean },
  ) => Promise<void>;
  readonly duplicate: (pipeline: PipelineInfo) => Promise<void>;
  readonly share: (pipeline: PipelineInfo) => void;
  /** Source-qualified `<source>:<id>` of the row whose Share is loading. */
  readonly sharePendingId: string | null;
  readonly shareError: string | null;
  /**
   * The open pipeline as the edit shell has loaded it, or `null` to clear
   * it: its name for the page's bar, so a rename shows there before it is
   * saved, and what its assistant's empty chat offers.
   */
  readonly reportEdit: (details: WorkflowEditDetails | null) => void;
  /**
   * Where the edit shell renders its actions: the edit view's bar (CAN-4319).
   * `null` until the bar mounts.
   */
  readonly editActionsTarget: HTMLElement | null;
  /** Project of the selected worktree, for project pipelines. */
  readonly projectId: string | undefined;
  /** The selected worktree's checkout, for project pipelines. */
  readonly projectContext: ProjectContext | undefined;
  /**
   * The selected worktree's checkout is still resolving, so a project
   * pipeline cannot open yet.
   */
  readonly projectContextPending: boolean;
  /**
   * Copies a pipeline and opens the copy, editable, in place of the one it
   * came from. Rejects when no copy was made.
   */
  readonly openDuplicate: (pipeline: PipelineInfo) => Promise<void>;
}

export interface PipelinesPageProps {
  /**
   * Draws the list view. Omit for the page's own `PipelineListView`. The
   * editor and the Share dialog stay with the
   * page either way.
   */
  readonly renderList?: (api: PipelinesPageListApi) => ReactNode;
}

export function PipelinesPage({
  renderList,
}: PipelinesPageProps = {}): JSX.Element {
  const contextEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyOrgProjectsEnabled.key),
  );
  const selectedWorktree = useChatStore((s) => s.selectedWorktree);
  // The edit shell (CAN-4072) shows a pipeline or an automation over the
  // list; this page keeps the assistant drawer beside it.
  const workflowEdit = useNavigationStore((s) => s.workflowEdit);
  const pipelineEditorOpen = workflowEdit?.kind === 'pipeline';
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
  // Where the edit shell puts its actions, in the edit view's bar.
  const [editActionsTarget, setEditActionsTarget] =
    useState<HTMLDivElement | null>(null);
  const {
    open: editViewOpen,
    openRef: editViewOpenRef,
    chatPercent: editChatPercent,
    setChatPercent: setEditChatPercent,
  } = useWorkflowEditView(pipelineEditorOpen);
  // CAN-3487: the main "New pipeline" action starts an AI interview in
  // a new Cowork chat. The flag stops a double click from opening two chats.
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
        // The page can remount while the preceding drag is still saving.
        await panelWidthSave;
        if (cancelled) return;
        const prefs = await window.api.loadPreferences();
        if (cancelled) return;
        if (prefs.workflowEditChatWidthPercent !== undefined) {
          setEditChatPercent(prefs.workflowEditChatWidthPercent);
        }
        setPanelWidthReady(true);
      } catch {
        // Keep the current layout when preferences cannot be read.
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
        .catch(() => {
          // The current drag still applies to this view when saving fails.
        });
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

  // ---------------------------------------------------------------------------
  // Row-level Share. The page owns the modal (mirroring `AutomationsPage`); a
  // row only raises the request. A list row carries `PipelineInfo`, so the full
  // definition is fetched on demand through the same source dispatch the editor
  // uses.
  // ---------------------------------------------------------------------------
  const { requestShare, shareGateModal } = useShareAccess();
  const [shareTarget, setShareTarget] = useState<PipelineData | null>(null);
  // Source-qualified (`<source>:<id>`), matching how rows are keyed: pipeline
  // ids are only unique per source, so a bare id would mark every same-id row
  // across sources as pending.
  const [sharePendingId, setSharePendingId] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);

  // Row Share loads the full pipeline document asynchronously while every other
  // row's Share button stays clickable, so two in-flight loads can race. Only
  // the most recent request may touch page state: without this guard a slow
  // first load can resolve last and silently retarget the open share modal at a
  // pipeline the user did not pick — one click from publishing the wrong one.
  // Same pattern as `SharePipelineModal`'s `analysisSeq`/`teamReqSeq` and
  // `usePipelineEditor`'s `cancelled` flag.
  const shareSeqRef = useRef(0);
  // `requestShare` never runs `proceed` synchronously: the connected path
  // defers it behind an account load, and the gated path defers it until the
  // user closes the cloud-connect modal. A `proceed` that lands after the page
  // left the list would allocate a *fresh* seq and therefore look current to
  // the guard below, so the seq check alone cannot cover it.
  const listViewActiveRef = useRef(true);

  const handleRowShare = useCallback(
    (info: PipelineInfo): void => {
      setShareError(null);
      // ALLOCATE the sequence here, at request time — do not merely snapshot it.
      // `requestShare` runs an independent async chain per call with no dedupe,
      // and no Share button is disabled while its gate is open, so two rows can
      // be gated at once. Allocating here makes the ordering click order: each
      // click claims a strictly higher number, so an earlier click is already
      // stale by the time its gate resolves and the LAST click wins regardless
      // of which gate resolves first. Merely snapshotting would let both clicks
      // capture the same value, hand the win to whichever IPC returned first,
      // and silently drop the other click.
      //
      // Leaving the list also bumps `shareSeqRef`, so the same comparison
      // cancels a request still sitting behind the gate when the user navigated
      // away — including one whose gate modal survived a round trip back to the
      // list, where the `listViewActiveRef` check alone would let it through.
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

  // Leaving the list (into the editor or a draft) must abandon any in-flight
  // row-Share load, otherwise a late resolve stacks this page-owned modal on
  // top of the editor's own SharePipelineModal.
  const listViewActive = workflowEdit === undefined;
  useClearWorkflowsKeyboardTarget(!listViewActive);
  useEffect(() => {
    const wasActive = listViewActiveRef.current;
    listViewActiveRef.current = listViewActive;
    if (listViewActive) {
      // Back from the shell: a save, rename or create there changed the list.
      if (!wasActive) void refresh();
      return;
    }
    shareSeqRef.current += 1;
    setSharePendingId(null);
    setShareTarget(null);
    setShareError(null);
  }, [listViewActive, refresh]);

  // ---------------------------------------------------------------------------
  // Page-mode controller registration for the renderer live-edit bridge. The
  // controller is registered once and reads the latest list/cwd through refs
  // so the bridge can open/list any visible row and navigate the edit shell.
  // ---------------------------------------------------------------------------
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
          // A project row of the selected checkout opens with its worktree,
          // as the Library's own link does (phase 01g2).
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
          // `pipelines` already merges user/bundled/project rows.
          ...pipelinesRef.current.map((info) =>
            toPipelineEditorRow(info, currentCwd),
          ),
          // Shared rows live in a separate cloud-backed substate, so merge the
          // rows currently loaded (the cloud list paginates via loadMoreShared).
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
  // Throws when nothing was deleted, so the caller's dialog stays open.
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
    // Share and Edit must resolve a row to the same document; both go
    // through `pipelineInfoToDocumentLocator` so they cannot drift.
    useNavigationStore.getState().openPipelineEdit({
      ...pipelineEditLinkFromLocator(
        pipelineInfoToDocumentLocator(pipeline, cwd),
      ),
      // Its checkout, so its assistant has the project workflow's own
      // chats, as the worktree panel's link does (phase 01g2).
      ...(pipeline.source === 'project' && projectContext
        ? { worktree: projectContext.worktree }
        : {}),
    });
  const handleOpenDuplicate = async (pipeline: PipelineInfo): Promise<void> => {
    const origin = useNavigationStore.getState().workflowEdit;
    const originKey = origin === undefined ? null : workflowEditKey(origin);
    const copy = await duplicatePipeline(pipeline);
    if (!copy) throw new Error('The workflow could not be duplicated.');
    // The copy is the user's own, so it opens editable. Back from it returns
    // to where the original would have. A user who left while the copy was
    // made stays where they went.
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
  // The bar's first crumb goes where the editor's Back would, asking first
  // about unsaved work.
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
        // The Library raises this as the reason under `Couldn't duplicate …`.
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
    />
  ) : null;
  const resizeRail = editViewOpen ? (
    // The gap between the edit view's cards resizes them the way a
    // worktree's panel gaps do: the same sash, whose handle shows on hover.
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
      {mainContent}
    </div>
  );

  return (
    <div
      className="relative flex h-full min-h-0 flex-col"
      data-testid="page-pipelines-root"
    >
      {/* An open pipeline is laid out like a worktree page (CAN-4319): its
          bar sits in the window's top bar row with where the person is, the
          way back and the workflow's actions, and the assistant and the
          editor below it are two cards. */}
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
      {/* Gated on the list view as well as on `shareTarget`: this modal is
          page-owned and renders outside `mainContent`, so without the gate a
          late share resolution could stack it on top of the editor's own
          `SharePipelineModal`. */}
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
            // A successful share adds a Shared row and updates the local
            // pipeline's sharing metadata, so both lists need refreshing.
            // The dialog stays open on its success notice until Done.
            void refresh();
            void refreshSharedList();
          }}
          onPublicLinkRemoved={() => void refreshSharedList()}
        />
      )}
    </div>
  );
}
