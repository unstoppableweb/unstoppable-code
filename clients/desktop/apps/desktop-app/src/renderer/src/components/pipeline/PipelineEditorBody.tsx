import { Surface } from '@canopy/ui-shared/components';
import { focusPipelineAssistantComposer } from '@/lib/pipelineAssistantEvents';
import {
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  projectWorkflowStack,
  workflowStackEditableKeys,
  workflowStackPathJobs,
  workflowStackPathsOf,
} from '@canopy/pipeline-interop/workflow-designer';
import {
  readWorkflowSplit,
  readWorkflowRouterInput,
  routerLacksInput,
  setWorkflowRouterInput,
  workflowRouterReadsFile,
} from '@canopy/pipeline-interop/workflow-designer-split';
import { LoadingSpinner } from '../shared/loading/spinners/LoadingSpinner';
import { createJobId, type ValidationIssue } from '../../lib/pipelineEditor';
import {
  Notice,
  NoticeButton,
  NoticeList,
  NoticeListItem,
  type NoticeIntent,
  ResizeRailIndicator,
} from '@canopy/ui-shared/components';
import { PipelineReadDetail } from '@canopy/ui-app';
import {
  discardSetupDrafts,
  dropStaleTriggerAsksForDrafts,
  hasShownPendingWorkflowFields,
  mayRunBuiltinAction,
  moveSetupDrafts,
  parkedPendingWorkflowFieldKeys,
  releaseParkedWorkflowFields,
  subscribeRevealPendingWorkflowFields,
  SharedPipelineNotice,
  SplitSetup,
  TriggerAsksFor,
  WorkflowDesigner,
  WorkflowDesignerOutline,
  type WorkflowDesignerProps,
  WorkflowDetailsPanel,
  WorkflowTriggerPanel,
  workflowDesignerStepHeader,
  type TriggerAsksForModel,
  type WorkflowDetailsTab,
  type WorkflowTriggerSchedule,
} from '@canopy/ui-app/workflows';
import {
  designerOutlineRows,
  designerOutlineTrail,
  designerPanelMaxWidth,
  designerPanelWidth,
  designerSelectableSteps,
  designerStepPlacement,
  WorkflowDesignerStepLayout,
  type DesignerFocusRequest,
} from '@canopy/ui-app/workflows/designer';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import { PipelineIcon, PlayIcon } from '@canopy/ui-shared/icons/AppIcons';

/** Where a step object sits in the workflow, or null when it's gone. */
function findStepByObject(
  pipeline: Pipeline,
  step: object,
): { readonly jobId: string; readonly stepIndex: number } | null {
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const stepIndex = job.steps.findIndex((candidate) => candidate === step);
    if (stepIndex !== -1) return { jobId, stepIndex };
  }
  return null;
}
import { useDesignerTrigger } from './useDesignerTrigger';
import {
  PipelineSettingsPanel,
  type PipelineSettingsTriggerFacts,
} from './PipelineSettingsPanel';
import { RawYamlView } from './RawYamlView';
import type {
  EntryDetailReturnContext,
  PipelineReturnTarget,
} from '@/stores/navigationStore';
import { JobList } from './steps/JobList';
import { JobDetailPanel } from './steps/JobDetailPanel';
import {
  StepDetailPanel,
  type StepDetailSection,
  type StepSendAsField,
} from './steps/StepDetailPanel';
import { routerModelProblem } from '@/lib/designerAgentHarness';
import { DesignerModelChoice } from './DesignerModelChoice';
import { DesignerStepSettings } from './DesignerStepSettings';
import { DesignerStepSetup } from './DesignerStepSetup';

/** Why a router the Designer doesn't draw as paths stays read-only. */
const ROUTER_LOCK =
  'Other jobs follow this step’s routes, so change it in YAML.';
import { PipelineFlowDiagram } from '@/components/pipeline/flow/PipelineFlowDiagram';
import type { PipelineEditorSession } from './usePipelineEditorSession';
import { useDesignerEdits } from './useDesignerEdits';
import type { PipelineDraftReconciliation } from '@canopy/execution-engine/types/pipeline';
import type { Selection } from '../../hooks/usePipelineEditor';
import { workflowJobStructure } from '@canopy/pipeline-interop/workflow-designer-job-edits';
import {
  designerCardLines,
  pipelineRunsWorkflow,
} from '@/lib/designerCardLines';
import {
  runWorkflowCardNames,
  useReturnCount,
  useRunnableWorkflows,
} from '@/lib/runnableWorkflows';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';

const DEFAULT_DETAIL_WIDTH = 320;
/**
 * The Designer's details panel opens wider, as the design has it (CAN-7836),
 * when the stack keeps room for a whole card beside it; otherwise it opens
 * at List and Map's width, never narrower than before.
 */
const DEFAULT_DESIGNER_DETAIL_WIDTH = 384;
const MIN_DESIGNER_CANVAS_WIDTH = 352;
const MIN_DETAIL_WIDTH = 240;
const MAX_DETAIL_WIDTH = 600;

const DEFAULT_SETTINGS_WIDTH = 420;
const MIN_SETTINGS_WIDTH = 320;
const MAX_SETTINGS_WIDTH = 720;

function clampWidth(w: number): number {
  return Math.max(MIN_DETAIL_WIDTH, Math.min(MAX_DETAIL_WIDTH, Math.round(w)));
}

function clampSettingsWidth(w: number): number {
  return Math.max(
    MIN_SETTINGS_WIDTH,
    Math.min(MAX_SETTINGS_WIDTH, Math.round(w)),
  );
}

/**
 * Placement for the notices above the editor: the full width of the content
 * below them (CAN-4319), stacked with a small gap.
 */
const EDITOR_NOTICE_PLACEMENT = 'shrink-0';

function workflowReconciliationCopy(
  reason: PipelineDraftReconciliation['reason'],
): string {
  switch (reason) {
    case 'import_unreconciled':
      return 'This draft was already imported as a saved workflow. Reload the saved workflow before saving more changes.';
    case 'receipt_mismatch':
      return 'This draft was already saved, and the saved workflow changed on disk. Reload the saved workflow before saving more changes.';
    case 'revision_conflict':
      return 'This draft was already saved at a newer revision. Reload the saved workflow before saving more changes.';
    case 'registry_unavailable':
      return 'You can view this workflow while its recovery data is unavailable. Check again to resume saving.';
  }
}

/** One notice per validation severity, listing every issue at `path: message`. */
function ValidationIssuesNotice({
  intent,
  issues,
}: {
  intent: NoticeIntent;
  issues: ValidationIssue[];
}): JSX.Element {
  return (
    <Notice
      errorSource="validation-issues"
      intent={intent}
      title={`${String(issues.length)} validation ${
        issues.length === 1 ? 'issue' : 'issues'
      }`}
      className={EDITOR_NOTICE_PLACEMENT}
    >
      {/* A real list stays a list, 8px under the title. */}
      <NoticeList>
        {issues.map((issue, i) => (
          <NoticeListItem key={`${issue.type}-${i}`}>
            <span className="font-medium">{issue.path}:</span> {issue.message}
          </NoticeListItem>
        ))}
      </NoticeList>
    </Notice>
  );
}

export function PipelineReconciliationNotices({
  session,
}: {
  readonly session: PipelineEditorSession;
}): JSX.Element {
  const unavailable =
    session.reconciliationRequired?.reason === 'registry_unavailable';
  const reconciliationNotice = session.reconciliationRequired !== null && (
    <Notice
      intent="attention"
      title={
        unavailable ? 'Saving unavailable' : 'Reload required before saving'
      }
      className={EDITOR_NOTICE_PLACEMENT}
      data-testid="pipeline-editor-reconciliation-notice"
      actions={
        <NoticeButton
          variant="primary"
          disabled={session.reconciling}
          aria-busy={session.reconciling}
          data-testid="pipeline-editor-reconciliation-reload"
          onClick={(): void => {
            void session.reloadReconciled();
          }}
        >
          {unavailable ? 'Check again' : 'Reload saved workflow'}
        </NoticeButton>
      }
    >
      {workflowReconciliationCopy(session.reconciliationRequired.reason)}
    </Notice>
  );
  const reconciliationErrorNotice = session.reconciliationError !== null && (
    <Notice
      errorSource="pipeline-editor-reconciliation-error"
      intent="destructive"
      className={EDITOR_NOTICE_PLACEMENT}
      data-testid="pipeline-editor-reconciliation-error"
    >
      {session.reconciliationError}
    </Notice>
  );
  return (
    <>
      {reconciliationNotice}
      {reconciliationErrorNotice}
    </>
  );
}

export interface PipelineEditorNoticesProps {
  readonly showReconciliation?: boolean;
  readonly session: PipelineEditorSession;
  /** Editor region whose separation from the notices this group owns. */
  readonly children: ReactNode;
  /**
   * Offer Duplicate on the read-only notice. A host whose header carries
   * Duplicate turns this off. Defaults to `true`.
   */
  readonly showDuplicateAction?: boolean;
  /**
   * How many workflows use this pipeline (CAN-5782): from two, a notice says
   * an edit reaches all of them.
   */
  readonly sharedUserCount?: number;
  /**
   * Offer Duplicate on that notice (CAN-4224 phase 07). The host sets it
   * only where main would accept the copy: never for an installed workflow,
   * nor before it can tell.
   */
  readonly offerSharedDuplicate?: boolean;
  /**
   * Unsaved edits anywhere on the page, the pipeline's or its schedules'.
   * Defaults to the pipeline's own.
   */
  readonly pageDirty?: boolean;
}

/**
 * The notices above the editor toolbar: save and load errors, the read-only
 * explanation, a failed Duplicate and validation.
 */
export function PipelineEditorNotices({
  session,
  children,
  showDuplicateAction = true,
  showReconciliation = true,
  sharedUserCount = 0,
  offerSharedDuplicate = false,
  pageDirty = session.isDirty,
}: PipelineEditorNoticesProps): JSX.Element {
  const { pipelineInfo } = session;
  const duplicateAction =
    showDuplicateAction && session.readOnly && session.canDuplicate ? (
      <NoticeButton
        variant="primary"
        disabled={session.duplicating}
        aria-busy={session.duplicating}
        data-testid="pipeline-editor-duplicate"
        onClick={session.duplicate}
      >
        Duplicate
      </NoticeButton>
    ) : undefined;
  const duplicateErrorNotice = session.duplicateError !== null && (
    <Notice
      errorSource="pipeline-editor-duplicate-error"
      intent="destructive"
      className={EDITOR_NOTICE_PLACEMENT}
      data-testid="pipeline-editor-duplicate-error"
    >
      {session.duplicateError}
    </Notice>
  );
  const shareErrorNotice = session.shareError !== null && (
    <Notice
      errorSource="pipeline-editor-share-read-error"
      intent="destructive"
      className={EDITOR_NOTICE_PLACEMENT}
      data-testid="pipeline-editor-share-read-error"
    >
      {session.shareError}
    </Notice>
  );
  const errorNotice = session.error && (
    <Notice
      errorSource="pipeline-editor-notices-session"
      intent="destructive"
      className={EDITOR_NOTICE_PLACEMENT}
    >
      {session.error}
    </Notice>
  );

  if (session.readDefinition) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        {errorNotice}
        {session.validationErrors.length > 0 && (
          <ValidationIssuesNotice
            intent="destructive"
            issues={session.validationErrors}
          />
        )}
        <Notice
          intent="attention"
          role="none"
          title="Read-only workflow"
          className={EDITOR_NOTICE_PLACEMENT}
          actions={duplicateAction}
        >
          {pipelineInfo?.source === 'shared'
            ? 'Duplicate this shared workflow to make local changes.'
            : 'Duplicate it to make changes.'}
        </Notice>
        {duplicateErrorNotice}
        {shareErrorNotice}
        {children}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {showReconciliation && (
        <PipelineReconciliationNotices session={session} />
      )}
      {errorNotice}
      {duplicateErrorNotice}
      {shareErrorNotice}
      <SharedPipelineNotice
        count={sharedUserCount}
        {...(offerSharedDuplicate && session.canDuplicate
          ? {
              action: (
                <NoticeButton
                  // A copy is of the saved workflow: save or discard
                  // first, so it holds what the page shows.
                  disabled={session.duplicating || pageDirty}
                  aria-busy={session.duplicating}
                  data-testid="pipeline-editor-shared-duplicate"
                  onClick={session.duplicate}
                >
                  Duplicate
                </NoticeButton>
              ),
              ...(pageDirty
                ? {
                    actionNote: 'Save or undo your changes to duplicate it.',
                  }
                : {}),
            }
          : {})}
        className={EDITOR_NOTICE_PLACEMENT}
      />
      {/* RawYamlView owns validation in raw mode. */}
      {!session.isRawMode && session.validationErrors.length > 0 && (
        <ValidationIssuesNotice
          intent="destructive"
          issues={session.validationErrors}
        />
      )}
      {!session.isRawMode && session.validationWarnings.length > 0 && (
        <ValidationIssuesNotice
          intent="attention"
          issues={session.validationWarnings}
        />
      )}
      {children}
    </div>
  );
}

export interface PipelineEditorBodyProps {
  readonly session: PipelineEditorSession;
  readonly onPaneWidthChange?: (pane: HTMLElement, width: number) => void;
  readonly returnToEntryId?: string;
  readonly returnToEntryContext?: EntryDetailReturnContext;
  readonly returnToPipeline?: PipelineReturnTarget;
  readonly returnToMarketplace?: PipelineReturnTarget['returnToMarketplace'];
  /**
   * Values the steps' `inputs.*` stand for, such as a workflow page's first
   * schedule's (CAN-5782): a create step's sidebar group reads its project.
   */
  readonly inputValues?: Readonly<Record<string, string>>;
  /** What schedules the pipeline, for the Designer's trigger card. */
  readonly designerTrigger?: DesignerTriggerHost;
  /** A send step's "Send as" (CAN-7186), on a workflow page. */
  readonly stepSendAs?: (
    jobId: string,
    stepIndex: number,
  ) => StepSendAsField | undefined;
  /** What Settings' trigger list needs beyond the document (CAN-5782). */
  readonly triggerFacts?: PipelineSettingsTriggerFacts;
}

/**
 * What schedules a pipeline, and how to edit and add them, for the
 * Designer's trigger card (CAN-4224 phase 04). The host knows whether they
 * live on a workflow page or in automations.
 */
export interface DesignerTriggerHost {
  readonly schedules: readonly WorkflowTriggerSchedule[];
  /**
   * Adding edits the page's own schedules, saved with it, so it never
   * leaves the editor; otherwise adding opens the automation editor.
   */
  readonly addsInPlace: boolean;
  readonly onEditSchedule: (key: string) => void;
  readonly onAddSchedule?: (kind: 'schedule' | 'once') => void;
  /**
   * Opens a new schedule after the person's next save, or cancels that
   * (null). The host holds it, so it outlives a draft's first save, which
   * remounts the editor.
   */
  readonly onQueueScheduleAfterSave?: (
    kind: 'schedule' | 'once' | null,
  ) => void;
  /** The host saved the definition and still owns the queued navigation. */
  readonly isQueuedScheduleAwaitingNavigation?: () => boolean;
  readonly addBlockedReason?: string;
  /** Worktree hooks start the pipeline, which needs Run to stay on. */
  readonly startedByHooks: boolean;
  /**
   * The schedules and hooks above are loaded. Until they are, the card
   * can't tell that nothing needs Run.
   */
  readonly startersKnown: boolean;
  /**
   * The page schedule edited in the trigger's panel (CAN-7836 phase 07):
   * its Setup over the page's draft, saved with the page.
   */
  readonly editingSchedule?: {
    readonly key: string;
    readonly setup: ReactNode;
    readonly onDone: () => void;
    readonly onMore?: () => void;
  };
}

/**
 * The editor below its toolbar: loading and not-found states, the read-only
 * Flow/Details view, or the Flow/List/Raw editor with its detail panel and
 * the settings drawer. It fills the remaining height of a flex column.
 */
export function PipelineEditorBody({
  session,
  onPaneWidthChange,
  returnToEntryId,
  returnToEntryContext,
  returnToPipeline,
  returnToMarketplace,
  inputValues,
  designerTrigger,
  stepSendAs,
  triggerFacts,
}: PipelineEditorBodyProps): JSX.Element {
  const { editor, flowSource, selectionIsValid } = session;
  const designerEdits = useDesignerEdits(editor);
  const openTrigger = useCallback((): void => {
    editor.setSelection({ type: 'none' });
    editor.setActivePanel('steps');
  }, [editor]);
  const trigger = useDesignerTrigger(editor, designerTrigger, openTrigger);
  // Each view keeps its own width: the Designer's panel opens at 384 px,
  // List and Map keep 320 px, and a resize applies to the view it was made in.
  // A width is null until the person resizes the panel in that view.
  const [detailPanelWidths, setDetailPanelWidths] = useState<{
    readonly designer: number | null;
    readonly other: number | null;
  }>({ designer: null, other: null });
  const widthView = editor.mainView === 'designer' ? 'designer' : 'other';
  const [isResizing, setIsResizing] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  // The container mounts only once the draft has loaded, so its width is
  // observed from the element itself, not from the first render.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const attachContainer = useCallback(
    (element: HTMLDivElement | null): void => {
      containerRef.current = element;
      setContainer(element);
    },
    [],
  );
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  useEffect((): (() => void) | undefined => {
    if (!container || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries): void => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined) setContainerWidth(Math.round(width));
    });
    observer.observe(container);
    return (): void => observer.disconnect();
  }, [container]);
  const designerDefaultWidth =
    containerWidth === null ||
    containerWidth - DEFAULT_DESIGNER_DETAIL_WIDTH >= MIN_DESIGNER_CANVAS_WIDTH
      ? DEFAULT_DESIGNER_DETAIL_WIDTH
      : DEFAULT_DETAIL_WIDTH;
  const detailPanelWidth =
    detailPanelWidths[widthView] ??
    (widthView === 'designer' ? designerDefaultWidth : DEFAULT_DETAIL_WIDTH);
  // Measure only the primary column: the settings drawer is not view space.
  const [primaryColumn, attachPrimaryColumn] = useState<HTMLDivElement | null>(
    null,
  );
  const [paneWidth, setPaneWidth] = useState(0);
  useLayoutEffect((): (() => void) | undefined => {
    if (!primaryColumn) return undefined;
    const report = (width: number): void => {
      setPaneWidth(width);
      onPaneWidthChange?.(primaryColumn, width);
    };
    report(primaryColumn.clientWidth);
    const Observer = primaryColumn.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return undefined;
    const observer = new Observer((entries): void => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined) report(Math.round(width));
    });
    observer.observe(primaryColumn);
    return (): void => observer.disconnect();
  }, [primaryColumn, onPaneWidthChange]);
  const [focusRequest, setFocusRequest] = useState<DesignerFocusRequest | null>(
    null,
  );
  // A request is for the view that mounts or updates in the commit that
  // issues it: child effects run first and act on it, then this clears it,
  // so a rail or view mounted later never replays it.
  useEffect((): void => {
    if (focusRequest !== null) setFocusRequest(null);
  }, [focusRequest]);
  const jobReturnFocus = useRef<DesignerFocusRequest | null>(null);
  // The List and the drill-in rail are separate outline instances; groups
  // collapsed in one stay collapsed in the other and after a round trip.
  const [outlineCollapsed, setOutlineCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const latestWidthRef = useRef(DEFAULT_DETAIL_WIDTH);
  // The Designer panel's open tab (CAN-7836). The host keeps it, so an edit
  // that remounts the panel keeps the tab, and moving between cards keeps
  // it too. It starts on Setup each time the panel opens.
  const [designerTab, setDesignerTab] = useState<WorkflowDetailsTab>('setup');
  // A Setup draft left on another card (CAN-7836) holds a save and leaving
  // the editor while its step is still in the workflow. A save it holds
  // opens that card on Setup, where the draft shows.
  const parkedEditorRef = useRef(editor);
  parkedEditorRef.current = editor;
  // The trigger's Setup drafts (Asks for rows) are kept under this, for as
  // long as the editor is open: the trigger is never removed.
  const [triggerDraftKey] = useState(() => ({}));
  const openTriggerRef = useRef(trigger.card?.onSelect);
  openTriggerRef.current = trigger.card?.onSelect;
  // The trigger's Asks for, as the workflow has it now: none without a
  // workflow or trigger, as the step drafts above are dropped then too.
  const asksForModel: TriggerAsksForModel = trigger.asksFor?.model ?? {
    kind: 'held',
    reason: '',
  };
  const asksForModelRef = useRef(asksForModel);
  asksForModelRef.current = asksForModel;
  useEffect(() => {
    const pipeline = editor.pipeline;
    // A step that's gone takes its drafts with it, so undo brings it back
    // without the edit that was left behind.
    for (const key of parkedPendingWorkflowFieldKeys())
      if (
        key !== triggerDraftKey &&
        (pipeline === null || findStepByObject(pipeline, key) === null)
      )
        discardSetupDrafts(key);
    // The trigger stays, but an Asks for draft typed over a list that has
    // changed since (undo) goes, with the save it held.
    dropStaleTriggerAsksForDrafts(triggerDraftKey, asksForModelRef.current);
  }, [editor.pipeline, triggerDraftKey]);
  // Closing the editor releases them all: after the open card's Setup has
  // parked its own draft, which happens in the same unmount.
  useEffect(
    () => (): void =>
      queueMicrotask(() => releaseParkedWorkflowFields(() => false)),
    [],
  );
  useEffect(
    () =>
      subscribeRevealPendingWorkflowFields(() => {
        if (hasShownPendingWorkflowFields()) return;
        const current = parkedEditorRef.current;
        const pipeline = current.pipeline;
        if (pipeline === null) return;
        for (const key of parkedPendingWorkflowFieldKeys()) {
          // The trigger's own draft opens the trigger's panel.
          if (key === triggerDraftKey) {
            window.setTimeout(() => {
              current.setMainView('designer');
              current.setActivePanel('steps');
              openTriggerRef.current?.();
              setDesignerTab('setup');
            }, 0);
            return;
          }
          const at = findStepByObject(pipeline, key);
          if (at === null) continue;
          // After the open panel's own reveal, so its tab choice can't
          // override this one.
          window.setTimeout(() => {
            current.setMainView('designer');
            // Workflow settings hide the steps' panel: back to steps.
            current.setActivePanel('steps');
            current.setSelection({ type: 'step', ...at });
            setDesignerTab('setup');
          }, 0);
          return;
        }
      }),
    [triggerDraftKey],
  );
  const designerPanelOpen =
    editor.mainView === 'designer' &&
    (editor.selection.type !== 'none' || trigger.open);
  useEffect(() => {
    if (!designerPanelOpen) setDesignerTab('setup');
  }, [designerPanelOpen]);
  const [settingsPanelWidth, setSettingsPanelWidth] = useState(
    DEFAULT_SETTINGS_WIDTH,
  );
  const [isResizingSettings, setIsResizingSettings] = useState(false);

  // Resize logic: track mouse movement while dragging
  const updateWidthFromPointer = useCallback(
    (clientX: number): void => {
      const container =
        widthView === 'designer' ? primaryColumn : containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      // Panel is on the right side, so width = right edge - mouse X
      const newWidth = Math.min(
        clampWidth(rect.right - clientX),
        widthView === 'designer'
          ? designerPanelMaxWidth(paneWidth, session.designerView)
          : MAX_DETAIL_WIDTH,
      );
      latestWidthRef.current = newWidth;
      setDetailPanelWidths((current) => ({
        ...current,
        [widthView]: newWidth,
      }));
    },
    [widthView, primaryColumn, paneWidth, session.designerView],
  );

  const handleResizeMouseDown = useCallback(
    (e: React.MouseEvent): void => {
      e.preventDefault();
      setIsResizing(true);
      updateWidthFromPointer(e.clientX);
    },
    [updateWidthFromPointer],
  );

  useEffect((): (() => void) | undefined => {
    if (!isResizing) return undefined;

    const originalCursor = document.body.style.cursor;
    const originalUserSelect = document.body.style.userSelect;

    const handleMouseMove = (event: globalThis.MouseEvent): void => {
      updateWidthFromPointer(event.clientX);
    };

    const handleMouseUp = (): void => {
      setIsResizing(false);
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);

    return (): void => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = originalCursor;
      document.body.style.userSelect = originalUserSelect;
    };
  }, [isResizing, updateWidthFromPointer]);

  const updateSettingsWidthFromPointer = useCallback(
    (clientX: number): void => {
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      setSettingsPanelWidth(clampSettingsWidth(rect.right - clientX));
    },
    [],
  );

  const handleSettingsResizeMouseDown = useCallback(
    (e: React.MouseEvent): void => {
      e.preventDefault();
      setIsResizingSettings(true);
      updateSettingsWidthFromPointer(e.clientX);
    },
    [updateSettingsWidthFromPointer],
  );

  useEffect((): (() => void) | undefined => {
    if (!isResizingSettings) return undefined;

    const originalCursor = document.body.style.cursor;
    const originalUserSelect = document.body.style.userSelect;

    const handleMouseMove = (event: globalThis.MouseEvent): void => {
      updateSettingsWidthFromPointer(event.clientX);
    };

    const handleMouseUp = (): void => {
      setIsResizingSettings(false);
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);

    return (): void => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = originalCursor;
      document.body.style.userSelect = originalUserSelect;
    };
  }, [isResizingSettings, updateSettingsWidthFromPointer]);

  const handleSelectFlowJob = useCallback(
    (jobId: string): void => {
      editor.setSelection({ type: 'job', jobId });
    },
    [editor],
  );

  const handleSelectFlowStep = useCallback(
    (jobId: string, stepIndex: number): void => {
      editor.setSelection({ type: 'step', jobId, stepIndex });
    },
    [editor],
  );

  // The editable flow (CAN-4319) adds a step to the selected job, and the
  // first job of an empty workflow, then selects what it added so its panel
  // opens for editing.
  const handleAddFlowStep = useCallback(
    (jobId: string): void => {
      const job = editor.pipeline?.jobs[jobId];
      if (!job) return;
      const stepIndex = job.steps.length;
      editor.addStep(jobId);
      editor.setSelection({ type: 'step', jobId, stepIndex });
    },
    [editor],
  );

  // The designer reads only a projection of the draft (CAN-4224).
  const showingDesignerView = session.readDefinition
    ? session.readDetailView === 'designer'
    : editor.mainView === 'designer';
  const designerStack = useMemo(
    () =>
      editor.pipeline && showingDesignerView
        ? projectWorkflowStack(editor.pipeline)
        : null,
    [editor.pipeline, showingDesignerView],
  );
  // A Run another workflow card names its workflow as the step's picker
  // does, by its rules: this computer's saved and bundled workflows, listed
  // only while the workflow has such a step, and none where the picker
  // works by reference alone (a packaged workflow, or owners deciding).
  const runsWorkflows = useMemo(
    () => editor.pipeline !== null && pipelineRunsWorkflow(editor.pipeline),
    [editor.pipeline],
  );
  // As the step's Setup is told (`packaged` on `DesignerStepSetup`).
  const packagedWorkflow =
    triggerFacts?.packageInstalled === true ||
    editor.pipelineInfo?.distributionMode === 'package';
  const ownersDecide = useCanopyOrgProjectsEnabled();
  const workflowReturns = useReturnCount();
  const runnableWorkflows = useRunnableWorkflows(
    workflowReturns,
    runsWorkflows && !packagedWorkflow && !ownersDecide,
  );
  const workflowLabel = useMemo(
    () =>
      runWorkflowCardNames(runnableWorkflows, {
        packaged: packagedWorkflow,
        ownersDecide,
      }),
    [runnableWorkflows, packagedWorkflow, ownersDecide],
  );
  // Each card's detail and warning lines (CAN-7836 phase 08): the draft's
  // validation, as it is now, so they follow each edit. A read-only workflow
  // shows no warnings.
  const designerLines = useMemo(
    () =>
      editor.pipeline && editor.mainView === 'designer'
        ? designerCardLines(
            editor.pipeline,
            session.readOnly || editor.readonly ? [] : editor.validation,
            workflowLabel,
          )
        : undefined,
    [
      editor.pipeline,
      editor.mainView,
      editor.validation,
      editor.readonly,
      session.readOnly,
      workflowLabel,
    ],
  );
  // The saved workflow's read view shows the lines, without warnings.
  const readDesignerLines = useMemo(
    () =>
      editor.pipeline && session.readDetailView === 'designer'
        ? designerCardLines(editor.pipeline, [], workflowLabel)
        : undefined,
    [editor.pipeline, session.readDetailView, workflowLabel],
  );
  // In the Designer, only cards it shows as editable open the details panel:
  // a job it shows read-only (a matrix, say) stays out of reach (CAN-4224).
  const designerEditableKeys = useMemo(
    () => (designerStack ? workflowStackEditableKeys(designerStack) : null),
    [designerStack],
  );
  const selectionKey =
    editor.selection.type === 'step'
      ? `step:${editor.selection.jobId}:${String(editor.selection.stepIndex)}`
      : editor.selection.type === 'job'
        ? `job:${editor.selection.jobId}`
        : null;
  // A router's routes decide which jobs run. The Designer edits a router
  // only as a split it draws as paths, through the split's own panel; any
  // other router stays read-only. Matching on `uses` alone over-locks
  // rather than predicts.
  const selectedStep =
    editor.selection.type === 'step'
      ? editor.pipeline?.jobs[editor.selection.jobId]?.steps[
          editor.selection.stepIndex
        ]
      : undefined;
  // Decided from `uses` as it was when the card was selected in this view,
  // not as it is typed: a reference typed into Uses passes through partial
  // spellings such as `builtin/` that the fail-closed check would lock.
  // A Designer edit, undo or redo can put a different step at the selected
  // position, so each one decides the lock and mounts the panel again.
  const editRevision = `${String(designerEdits.revision)}.${String(editor.historyRevision)}`;
  const lockSelectionKey = `${editor.mainView}:${selectionKey ?? ''}:${editRevision}`;
  const [usesAtSelection, setUsesAtSelection] = useState<{
    readonly key: string;
    readonly uses: unknown;
  }>({ key: lockSelectionKey, uses: selectedStep?.uses });
  if (usesAtSelection.key !== lockSelectionKey)
    setUsesAtSelection({ key: lockSelectionKey, uses: selectedStep?.uses });
  const lockUses =
    usesAtSelection.key === lockSelectionKey
      ? usesAtSelection.uses
      : selectedStep?.uses;
  const selectedRouterInDesigner =
    editor.mainView === 'designer' &&
    typeof lockUses === 'string' &&
    mayRunBuiltinAction(lockUses, 'router');
  // A split the Designer draws as paths opens its own panel: its routes and
  // its paths' guards change only together, through the split's edits. A
  // split whose paths the stack shows read-only keeps the router's lock.
  const selectedPaths =
    designerStack !== null && editor.selection.type === 'step'
      ? workflowStackPathsOf(designerStack, editor.selection.jobId)
      : null;
  const selectedSplit =
    selectedPaths !== null && editor.pipeline
      ? readWorkflowSplit(editor.pipeline, selectedPaths.jobId)
      : null;
  const splitInPanel =
    selectedSplit !== null &&
    editor.selection.type === 'step' &&
    selectedSplit.routerStepIndex === editor.selection.stepIndex
      ? selectedSplit
      : null;
  // What the Designer's job panel holds back, worked out once per draft,
  // and only for a job it shows as editable: no other opens the panel.
  const selectedJobId =
    editor.selection.type === 'job' &&
    designerEditableKeys?.has(`job:${editor.selection.jobId}`) === true
      ? editor.selection.jobId
      : null;
  const selectedJobStructure = useMemo(
    () =>
      editor.mainView === 'designer' &&
      editor.pipeline &&
      selectedJobId !== null
        ? workflowJobStructure(editor.pipeline, selectedJobId)
        : null,
    [editor.mainView, editor.pipeline, selectedJobId],
  );
  const selectionReadOnlyInDesigner =
    designerEditableKeys !== null &&
    selectionKey !== null &&
    !designerEditableKeys.has(selectionKey);
  const { setSelection, setActivePanel } = editor;
  useEffect(() => {
    if (selectionReadOnlyInDesigner) setSelection({ type: 'none' });
  }, [selectionReadOnlyInDesigner, setSelection]);
  // Selecting a card opens its details panel, so it closes Settings.
  const closeTrigger = trigger.close;
  const selectInDesigner = useCallback(
    (selection: Selection): void => {
      jobReturnFocus.current =
        selection.type === 'job'
          ? { key: `job:${selection.jobId}`, jobId: selection.jobId }
          : null;
      closeTrigger();
      setSelection(selection);
      setActivePanel('steps');
    },
    [closeTrigger, setSelection, setActivePanel],
  );

  const handleAddFirstFlowJob = useCallback((): void => {
    if (!editor.pipeline) return;
    const jobId = createJobId(Object.keys(editor.pipeline.jobs));
    editor.addJob();
    editor.setSelection({ type: 'job', jobId });
  }, [editor]);

  if (editor.loading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="flex items-center gap-3">
          <LoadingSpinner tone="secondary" />
          <span className="text-s fg-secondary">Loading workflow…</span>
        </div>
      </div>
    );
  }

  if (!editor.pipeline) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <p className="text-s fg-secondary">Workflow not found.</p>
      </div>
    );
  }

  // The trigger's panel shows in the Designer while no card is selected.
  const triggerInPanel =
    trigger.open &&
    trigger.panel !== undefined &&
    editor.mainView === 'designer' &&
    editor.selection.type === 'none' &&
    editor.activePanel !== 'settings';
  const showDetailPanel =
    ((editor.selection.type === 'step' || editor.selection.type === 'job') &&
      selectionIsValid &&
      !selectionReadOnlyInDesigner &&
      editor.activePanel !== 'settings') ||
    triggerInPanel;
  const showSettingsDrawer = editor.activePanel === 'settings';

  // The panels' bodies, shared by List and Map (each framed in its own
  // header) and by the Designer's details panel (CAN-7836), which frames
  // them in its own header and splits a step's fields into its tabs.
  const inDesigner = editor.mainView === 'designer';
  const stepPanel = (section?: StepDetailSection): JSX.Element | null =>
    editor.selection.type === 'step' && !splitInPanel && editor.pipeline ? (
      <StepDetailPanel
        framed={!inDesigner}
        {...(section ? { section } : {})}
        // One panel per selected step, so nothing typed for
        // one step carries to the next.
        key={`${editor.selection.jobId}:${String(editor.selection.stepIndex)}:${editRevision}`}
        step={
          editor.pipeline.jobs[editor.selection.jobId]?.steps[
            editor.selection.stepIndex
          ]
        }
        stepIndex={editor.selection.stepIndex}
        jobId={editor.selection.jobId}
        onChange={(step) =>
          editor.updateStep(
            editor.selection.type === 'step' ? editor.selection.jobId : '',
            editor.selection.type === 'step' ? editor.selection.stepIndex : 0,
            step,
          )
        }
        onClose={() => editor.setSelection({ type: 'none' })}
        {...(inputValues ? { inputValues } : {})}
        {...(stepSendAs
          ? {
              sendAs: stepSendAs(
                editor.selection.jobId,
                editor.selection.stepIndex,
              ),
            }
          : {})}
        readonly={editor.readonly}
        {...(editor.mainView === 'designer'
          ? {
              onRenameId: (id: string | undefined) =>
                editor.selection.type === 'step'
                  ? designerEdits.renameStep(
                      editor.selection.jobId,
                      editor.selection.stepIndex,
                      id,
                    )
                  : null,
            }
          : {})}
        {...(selectedRouterInDesigner
          ? {
              lockedReason: ROUTER_LOCK,
            }
          : {})}
      />
    ) : null;
  const jobPanel = (): JSX.Element | null =>
    editor.selection.type === 'job' && editor.pipeline ? (
      <JobDetailPanel
        framed={!inDesigner}
        // Undo and redo restore the job under the panel: its
        // fields start again from what they restored.
        key={`${editor.selection.jobId}:${String(editor.historyRevision)}`}
        jobId={editor.selection.jobId}
        job={editor.pipeline.jobs[editor.selection.jobId]}
        allJobIds={Object.keys(editor.pipeline.jobs)}
        onChange={editor.updateJob}
        onRenameJob={editor.renameJob}
        onRemove={editor.removeJob}
        onClose={
          inDesigner
            ? closeDesignerPanel
            : () => editor.setSelection({ type: 'none' })
        }
        readonly={editor.readonly}
        {...(selectedJobStructure ? { structure: selectedJobStructure } : {})}
        {...(designerStack !== null &&
        workflowStackPathJobs(designerStack).has(editor.selection.jobId)
          ? {
              conditionLockedReason:
                'Set by the split this path belongs to. Rename the path in the split’s step.',
            }
          : {})}
      />
    ) : null;
  const splitPanel = (): JSX.Element | null => {
    if (editor.selection.type !== 'step' || !splitInPanel || !editor.pipeline)
      return null;
    const routerStep =
      editor.pipeline.jobs[splitInPanel.jobId]?.steps[
        splitInPanel.routerStepIndex
      ];
    if (routerStep === undefined) return null;
    const pipeline = editor.pipeline;
    return (
      <SplitSetup
        key={`${editor.selection.jobId}:${String(editor.selection.stepIndex)}:${editRevision}`}
        fields={{
          text: readWorkflowRouterInput(routerStep, 'text'),
          criteria: readWorkflowRouterInput(routerStep, 'criteria'),
          model: readWorkflowRouterInput(routerStep, 'model'),
          system_prompt: readWorkflowRouterInput(routerStep, 'system_prompt'),
        }}
        fromFile={workflowRouterReadsFile(routerStep)}
        draftKey={routerStep}
        paths={splitInPanel.paths}
        readonly={editor.readonly}
        missingInput={routerLacksInput(routerStep)}
        onFieldChange={(key, value) => {
          // Only that input, and nothing when it reads the same.
          const step = setWorkflowRouterInput(routerStep, key, value);
          if (step === routerStep) return;
          moveSetupDrafts(routerStep, step);
          editor.updateStep(
            splitInPanel.jobId,
            splitInPanel.routerStepIndex,
            step,
          );
        }}
        onRenamePath={(pathJobId, label) =>
          designerEdits.renamePath(splitInPanel.jobId, pathJobId, label)
        }
        onAddPath={() => {
          designerEdits.addPath(splitInPanel.jobId);
        }}
        onRemovePath={(pathJobId) =>
          designerEdits.removePath(splitInPanel.jobId, pathJobId)
        }
        modelProblem={(model) =>
          routerModelProblem(pipeline, routerStep.with, model)
        }
        renderModelPicker={({ model, select, defaultLabel, disabled }) => (
          <DesignerModelChoice
            pipeline={pipeline}
            model={model}
            select={select}
            defaultLabel={defaultLabel}
            tooltip="Model the split decides with"
            disabled={disabled}
          />
        )}
      />
    );
  };
  const stepPlacement = designerStepPlacement(paneWidth, session.designerView);
  const placement = editor.selection.type === 'none' ? 'beside' : stepPlacement;
  const closeDesignerPanel = (): void => {
    if (
      selectionKey !== null &&
      editor.selection.type !== 'none' &&
      (placement === 'drill-in' || editor.selection.type === 'job')
    ) {
      setFocusRequest({
        ...(editor.selection.type === 'job' && jobReturnFocus.current
          ? jobReturnFocus.current
          : { key: selectionKey, jobId: editor.selection.jobId }),
      });
    }
    jobReturnFocus.current = null;
    trigger.close();
    editor.setSelection({ type: 'none' });
  };
  const designerDetails = ((): JSX.Element | null => {
    if (!inDesigner) return null;
    if (triggerInPanel && trigger.panel)
      return (
        <WorkflowDetailsPanel
          label="Trigger"
          eyebrow="Trigger"
          title={trigger.card?.title ?? 'Trigger'}
          icon={<PlayIcon size="sm" aria-hidden="true" />}
          setup={
            <WorkflowTriggerPanel
              {...trigger.panel}
              {...(trigger.asksFor
                ? {
                    asksFor: (
                      <TriggerAsksFor
                        model={trigger.asksFor.model}
                        onChange={trigger.asksFor.onChange}
                        readonly={trigger.asksFor.readonly}
                        draftKey={triggerDraftKey}
                        onEditInYaml={() => session.setMainView('raw')}
                        resolveModelChoice={trigger.asksFor.resolveModelChoice}
                      />
                    ),
                  }
                : {})}
            />
          }
          tab={designerTab}
          onTabChange={setDesignerTab}
          onClose={trigger.close}
        />
      );
    if (editor.selection.type === 'step') {
      // Named as its card names it: by number, task and title.
      const header = designerStack
        ? workflowDesignerStepHeader(
            designerStack,
            editor.selection.jobId,
            editor.selection.stepIndex,
            {
              ...(designerEdits.editing
                ? { editing: designerEdits.editing }
                : {}),
              onSelectJob: (jobId: string): void => {
                selectInDesigner({ type: 'job', jobId });
                if (selectionKey !== null)
                  jobReturnFocus.current = { key: selectionKey, jobId };
              },
            },
          )
        : null;
      const number = header?.number ?? editor.selection.stepIndex + 1;
      const label = `Step ${String(number)}`;
      const frame = {
        label,
        cardKey: `step:${editor.selection.jobId}:${String(editor.selection.stepIndex)}`,
        eyebrow: header ? `${String(number)}. ${header.task}` : label,
        title: header?.title ?? label,
        icon: header?.icon ?? <PipelineIcon size="sm" aria-hidden="true" />,
        menuItems: header?.menuItems ?? [],
        tab: designerTab,
        onTabChange: setDesignerTab,
        onClose: closeDesignerPanel,
      };
      // A split's routes, action and ID change only through its paths, so
      // it has no Settings tab with a Step ID (CAN-4224 phase 03).
      if (splitInPanel)
        return <WorkflowDetailsPanel {...frame} setup={splitPanel()} />;
      return (
        <WorkflowDetailsPanel
          {...frame}
          setup={
            <DesignerStepSetup
              // One per selected step, as the step panel is.
              key={`${editor.selection.jobId}:${String(editor.selection.stepIndex)}:${editRevision}`}
              editor={editor}
              jobId={editor.selection.jobId}
              stepIndex={editor.selection.stepIndex}
              readonly={editor.readonly || selectedRouterInDesigner}
              fallback={stepPanel('setup')}
              action={stepPanel('action')}
              // As the settings panel reads it: the row's package install,
              // or a schedule's own.
              packaged={
                triggerFacts?.packageInstalled === true ||
                editor.pipelineInfo?.distributionMode === 'package'
              }
            />
          }
          settings={
            <>
              {selectedRouterInDesigner ? (
                <Notice intent="attention" role="none">
                  {ROUTER_LOCK}
                </Notice>
              ) : null}
              <DesignerStepSettings
                // One per selected step, so a draft or refusal never follows
                // to the next: an insert, move or remove can put another step
                // at the same position, and undo and redo restore it. A Step
                // ID or condition edit doesn't count, so typing keeps focus.
                key={`${editor.selection.jobId}:${String(editor.selection.stepIndex)}:${editRevision}`}
                editor={editor}
                designerEdits={designerEdits}
                jobId={editor.selection.jobId}
                stepIndex={editor.selection.stepIndex}
                readonly={editor.readonly || selectedRouterInDesigner}
              />
            </>
          }
        />
      );
    }
    if (editor.selection.type === 'job') {
      const job = editor.pipeline?.jobs[editor.selection.jobId];
      return (
        <WorkflowDetailsPanel
          label="Job"
          cardKey={`job:${editor.selection.jobId}`}
          eyebrow="Job settings"
          title={job?.name || editor.selection.jobId}
          icon={<PipelineIcon size="sm" aria-hidden="true" />}
          settings={jobPanel()}
          tab={designerTab}
          onTabChange={setDesignerTab}
          onClose={closeDesignerPanel}
        />
      );
    }
    return null;
  })();

  // One measured host and one canvas/outline switch serve both editors.
  // Read-only triggers must not inherit useDesignerTrigger's onSelect.
  const readDesigner = session.readDefinition !== null;
  const shownDesignerLines = readDesigner ? readDesignerLines : designerLines;
  const clearDesignerSelection = closeDesignerPanel;
  const designerProps: Pick<
    WorkflowDesignerProps,
    | 'stack'
    | 'selection'
    | 'cardLines'
    | 'trigger'
    | 'onSelectStep'
    | 'onSelectJob'
    | 'onEditInYaml'
  > | null =
    showingDesignerView && designerStack
      ? {
          stack: designerStack,
          selection: readDesigner ? { type: 'none' } : editor.selection,
          ...(shownDesignerLines ? { cardLines: shownDesignerLines } : {}),
          ...(trigger.card
            ? {
                trigger: readDesigner
                  ? {
                      title: trigger.card.title,
                      ...(trigger.card.detail !== undefined
                        ? { detail: trigger.card.detail }
                        : {}),
                      selected: false,
                      onDismiss: trigger.card.onDismiss,
                      stepEntries: trigger.card.stepEntries,
                      ...(trigger.card.stepFilters
                        ? { stepFilters: trigger.card.stepFilters }
                        : {}),
                    }
                  : { ...trigger.card, selected: triggerInPanel },
              }
            : {}),
          ...(readDesigner
            ? {}
            : {
                onSelectStep: (jobId: string, stepIndex: number): void =>
                  selectInDesigner({ type: 'step', jobId, stepIndex }),
                onSelectJob: (jobId: string): void =>
                  selectInDesigner({ type: 'job', jobId }),
                onEditInYaml: (): void => session.setMainView('raw'),
              }),
        }
      : null;
  const designerView = !designerProps ? null : !session.designerViewSettled ? (
    // Unsettled only while the saved choice loads.
    <div
      className="min-h-0 flex-1"
      data-testid="workflow-designer-view-pending"
    />
  ) : session.designerView === 'list' ? (
    <WorkflowDesignerOutline
      {...designerProps}
      focusRequest={focusRequest}
      collapsed={outlineCollapsed}
      onCollapsedChange={setOutlineCollapsed}
      columns="full"
      {...(readDesigner
        ? {}
        : {
            onClearSelection: clearDesignerSelection,
            ...(designerEditableKeys
              ? { editableKeys: designerEditableKeys }
              : {}),
            ...(designerEdits.editing
              ? { onAddFirstStep: designerEdits.editing.onAddFirstStep }
              : {}),
            ...(designerEdits.notice ? { notice: designerEdits.notice } : {}),
          })}
    />
  ) : (
    <WorkflowDesigner
      {...designerProps}
      focusRequest={focusRequest}
      onClearSelection={
        readDesigner ? (): void => undefined : clearDesignerSelection
      }
      {...(!readDesigner && designerEdits.editing
        ? { editing: designerEdits.editing }
        : {})}
      {...(!readDesigner && designerEdits.notice
        ? { notice: designerEdits.notice }
        : {})}
    />
  );

  const handleDesignerDetailsKeyDown = (
    event: KeyboardEvent<HTMLElement>,
  ): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    // A nested editor or dialog (portaled out of the
    // panel, but bubbling through React) handles its
    // own Escape; only Escape from the panel closes it.
    if (
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target)
    )
      return;
    event.preventDefault();
    // Blur first, so a field that commits on blur keeps
    // its edit before the panel unmounts.
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
    closeDesignerPanel();
  };
  const selectableSteps = designerStack
    ? designerSelectableSteps(designerStack, designerEditableKeys ?? undefined)
    : [];
  const selectedIndex =
    editor.selection.type === 'step'
      ? selectableSteps.findIndex((step) => step.key === selectionKey)
      : -1;
  const previousStep = selectableSteps[selectedIndex - 1];
  const nextStep =
    selectedIndex >= 0 ? selectableSteps[selectedIndex + 1] : undefined;
  const designerRail = designerProps ? (
    <WorkflowDesignerOutline
      {...designerProps}
      columns="minimal"
      dataTestId="workflow-designer-rail"
      focusRequest={focusRequest}
      collapsed={outlineCollapsed}
      onCollapsedChange={setOutlineCollapsed}
      onClearSelection={clearDesignerSelection}
      {...(designerEditableKeys ? { editableKeys: designerEditableKeys } : {})}
      {...(designerEdits.notice ? { notice: designerEdits.notice } : {})}
    />
  ) : null;

  return (
    // Main content area
    <div ref={attachContainer} className="flex-1 flex overflow-hidden">
      {/* Primary editor column (jobs/flow/raw + detail panel). Always
          rendered so settings can open as a right-side drawer without
          unmounting the main content. */}
      <div
        ref={attachPrimaryColumn}
        className="flex-1 flex overflow-hidden min-w-0"
      >
        {session.readDefinition ? (
          session.readDetailView === 'designer' && designerStack ? (
            <div
              className="flex-1 overflow-auto min-w-0"
              data-testid="pipeline-read-designer"
            >
              {designerView}
            </div>
          ) : session.readDetailView === 'map' && flowSource ? (
            <div
              className="flex-1 overflow-hidden min-w-0"
              data-testid="pipeline-read-flow"
            >
              <PipelineFlowDiagram source={flowSource} />
            </div>
          ) : (
            <div className="flex-1 overflow-auto min-w-0">
              <PipelineReadDetail definition={session.readDefinition} />
            </div>
          )
        ) : editor.mainView === 'designer' &&
          !editor.readonly &&
          !session.readOnly ? (
          <WorkflowDesignerStepLayout
            placement={placement}
            view={designerView}
            details={showDetailPanel ? designerDetails : null}
            panelWidth={designerPanelWidth(
              paneWidth,
              session.designerView,
              detailPanelWidths.designer,
            )}
            panelMaxWidth={designerPanelMaxWidth(
              paneWidth,
              session.designerView,
            )}
            isResizing={isResizing}
            onResizeStart={handleResizeMouseDown}
            onDetailsKeyDown={handleDesignerDetailsKeyDown}
            {...(placement === 'drill-in' && designerProps
              ? {
                  drillIn: {
                    workflowName: editor.pipeline.name,
                    onBack: closeDesignerPanel,
                    position:
                      selectedIndex >= 0
                        ? {
                            index: selectedIndex,
                            count: selectableSteps.length,
                          }
                        : null,
                    ...(previousStep
                      ? {
                          onPrevious: (): void =>
                            selectInDesigner({
                              type: 'step',
                              jobId: previousStep.jobId,
                              stepIndex: previousStep.stepIndex,
                            }),
                        }
                      : {}),
                    ...(nextStep
                      ? {
                          onNext: (): void =>
                            selectInDesigner({
                              type: 'step',
                              jobId: nextStep.jobId,
                              stepIndex: nextStep.stepIndex,
                            }),
                        }
                      : {}),
                    trail: designerOutlineTrail(
                      designerOutlineRows(designerProps.stack, designerProps),
                      selectionKey ?? '',
                    ),
                    rail: designerRail,
                  },
                }
              : {})}
          />
        ) : editor.mainView === 'raw' ? (
          <RawYamlView
            scrollKey={session.targetKey}
            value={session.rawYamlText}
            onChange={session.setRawYamlText}
            error={session.rawYamlError}
            readonly={editor.readonly || editor.reloading}
          />
        ) : (
          <>
            <div className="flex-1 overflow-auto min-w-0">
              {editor.mainView === 'designer' && designerStack ? (
                designerView
              ) : editor.mainView === 'list' ? (
                <JobList
                  pipeline={editor.pipeline}
                  jobOrder={editor.jobOrder}
                  selection={editor.selection}
                  onSelectJob={(jobId) =>
                    editor.setSelection({ type: 'job', jobId })
                  }
                  onSelectStep={(jobId, stepIndex) =>
                    editor.setSelection({ type: 'step', jobId, stepIndex })
                  }
                  onAddJob={editor.addJob}
                  onAddStep={editor.addStep}
                  onDeleteStep={editor.removeStep}
                  onReorderSteps={editor.reorderSteps}
                  onMoveStep={editor.moveStepBetweenJobs}
                  readonly={editor.readonly}
                />
              ) : flowSource ? (
                <PipelineFlowDiagram
                  source={flowSource}
                  selection={
                    editor.selection.type === 'none'
                      ? undefined
                      : editor.selection
                  }
                  onSelectJob={handleSelectFlowJob}
                  onSelectStep={handleSelectFlowStep}
                  {...(editor.readonly
                    ? {}
                    : {
                        onAddStep: handleAddFlowStep,
                        onAddFirstJob: handleAddFirstFlowJob,
                        onAskAssistant: focusPipelineAssistantComposer,
                      })}
                />
              ) : null}
            </div>

            {showDetailPanel && (
              <>
                <div
                  className="group flex w-2 shrink-0 cursor-col-resize items-stretch justify-center"
                  onMouseDown={handleResizeMouseDown}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Resize detail panel"
                  aria-valuemin={MIN_DETAIL_WIDTH}
                  aria-valuemax={MAX_DETAIL_WIDTH}
                  aria-valuenow={Math.round(detailPanelWidth)}
                >
                  <ResizeRailIndicator active={isResizing} />
                </div>

                <Surface
                  variant="section"
                  boundary="left"
                  className="overflow-auto shrink-0"
                  paneWidth={detailPanelWidth}
                  // In the Designer, Escape closes the panel and the stack
                  // returns focus to the card (CAN-4224).
                  onKeyDown={
                    editor.mainView === 'designer'
                      ? handleDesignerDetailsKeyDown
                      : undefined
                  }
                >
                  {inDesigner ? (
                    designerDetails
                  ) : (
                    <>
                      {stepPanel()}
                      {jobPanel()}
                    </>
                  )}
                </Surface>
              </>
            )}
          </>
        )}
      </div>

      {!session.readDefinition && showSettingsDrawer && (
        <>
          <div
            className="group flex w-2 shrink-0 cursor-col-resize items-stretch justify-center"
            onMouseDown={handleSettingsResizeMouseDown}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize settings panel"
            aria-valuemin={MIN_SETTINGS_WIDTH}
            aria-valuemax={MAX_SETTINGS_WIDTH}
            aria-valuenow={Math.round(settingsPanelWidth)}
          >
            <ResizeRailIndicator active={isResizingSettings} />
          </div>

          <Surface
            variant="section"
            boundary="left"
            className="shrink-0"
            paneWidth={settingsPanelWidth}
          >
            <PipelineSettingsPanel
              pipeline={editor.pipeline}
              onUpdateField={editor.updatePipelineField}
              onUpdateDefaults={editor.updateDefaults}
              onUpdateEnv={editor.updateEnv}
              onClose={() => editor.setActivePanel('steps')}
              readonly={editor.readonly}
              pipelineInfo={editor.pipelineInfo}
              cwd={session.cwd}
              relatedDataRevision={session.relatedDataRevision}
              returnToEntryId={returnToEntryId}
              returnToEntryContext={returnToEntryContext}
              returnToPipeline={returnToPipeline}
              returnToMarketplace={returnToMarketplace}
              onRelatedNavigate={session.relatedNavigate}
              {...(triggerFacts ? { triggerFacts } : {})}
            />
          </Surface>
        </>
      )}
    </div>
  );
}
