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
  useBotsOn,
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
  StepSendAsControl,
  type StepDetailSection,
  type StepSendAsField,
} from './steps/StepDetailPanel';
import { routerModelProblem } from '@/lib/designerAgentHarness';
import { DesignerModelChoice } from './DesignerModelChoice';
import { DesignerStepSettings } from './DesignerStepSettings';
import { DesignerStepSetup } from './DesignerStepSetup';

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
  readonly children: ReactNode;
  readonly showDuplicateAction?: boolean;
  readonly sharedUserCount?: number;
  readonly offerSharedDuplicate?: boolean;
  readonly pageDirty?: boolean;
}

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
  readonly inputValues?: Readonly<Record<string, string>>;
  readonly designerTrigger?: DesignerTriggerHost;
  readonly stepSendAs?: (
    jobId: string,
    stepIndex: number,
  ) => StepSendAsField | undefined;
  readonly triggerFacts?: PipelineSettingsTriggerFacts;
}

export interface DesignerTriggerHost {
  readonly schedules: readonly WorkflowTriggerSchedule[];
  readonly addsInPlace: boolean;
  readonly onEditSchedule: (key: string) => void;
  readonly onAddSchedule?: (kind: 'schedule' | 'once') => void;
  readonly onQueueScheduleAfterSave?: (
    kind: 'schedule' | 'once' | null,
  ) => void;
  readonly isQueuedScheduleAwaitingNavigation?: () => boolean;
  readonly addBlockedReason?: string;
  readonly startedByHooks: boolean;
  readonly startersKnown: boolean;
  readonly editingSchedule?: {
    readonly key: string;
    readonly setup: ReactNode;
    readonly onDone: () => void;
    readonly onMore?: () => void;
  };
}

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
  const botsOn = useBotsOn();
  const openTrigger = useCallback((): void => {
    editor.setSelection({ type: 'none' });
    editor.setActivePanel('steps');
  }, [editor]);
  const trigger = useDesignerTrigger(editor, designerTrigger, openTrigger);
  const [detailPanelWidths, setDetailPanelWidths] = useState<{
    readonly designer: number | null;
    readonly other: number | null;
  }>({ designer: null, other: null });
  const widthView = editor.mainView === 'designer' ? 'designer' : 'other';
  const [isResizing, setIsResizing] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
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
  useEffect((): void => {
    if (focusRequest !== null) setFocusRequest(null);
  }, [focusRequest]);
  const jobReturnFocus = useRef<DesignerFocusRequest | null>(null);
  const [outlineCollapsed, setOutlineCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const latestWidthRef = useRef(DEFAULT_DETAIL_WIDTH);
  const [designerTab, setDesignerTab] = useState<WorkflowDetailsTab>('setup');
  const parkedEditorRef = useRef(editor);
  parkedEditorRef.current = editor;
  const [triggerDraftKey] = useState(() => ({}));
  const openTriggerRef = useRef(trigger.card?.onSelect);
  openTriggerRef.current = trigger.card?.onSelect;
  const asksForModel: TriggerAsksForModel = trigger.asksFor?.model ?? {
    kind: 'held',
    reason: '',
  };
  const asksForModelRef = useRef(asksForModel);
  asksForModelRef.current = asksForModel;
  useEffect(() => {
    const pipeline = editor.pipeline;
    for (const key of parkedPendingWorkflowFieldKeys())
      if (
        key !== triggerDraftKey &&
        (pipeline === null || findStepByObject(pipeline, key) === null)
      )
        discardSetupDrafts(key);
    dropStaleTriggerAsksForDrafts(triggerDraftKey, asksForModelRef.current);
  }, [editor.pipeline, triggerDraftKey]);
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
          window.setTimeout(() => {
            current.setMainView('designer');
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

  const updateWidthFromPointer = useCallback(
    (clientX: number): void => {
      const container =
        widthView === 'designer' ? primaryColumn : containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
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
  const runsWorkflows = useMemo(
    () => editor.pipeline !== null && pipelineRunsWorkflow(editor.pipeline),
    [editor.pipeline],
  );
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
  const readDesignerLines = useMemo(
    () =>
      editor.pipeline && session.readDetailView === 'designer'
        ? designerCardLines(editor.pipeline, [], workflowLabel)
        : undefined,
    [editor.pipeline, session.readDetailView, workflowLabel],
  );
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
  const selectedStep =
    editor.selection.type === 'step'
      ? editor.pipeline?.jobs[editor.selection.jobId]?.steps[
          editor.selection.stepIndex
        ]
      : undefined;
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

  const inDesigner = editor.mainView === 'designer';
  const selectedStepSendAs =
    editor.selection.type === 'step'
      ? stepSendAs?.(editor.selection.jobId, editor.selection.stepIndex)
      : undefined;
  const stepPanel = (section?: StepDetailSection): JSX.Element | null =>
    editor.selection.type === 'step' && !splitInPanel && editor.pipeline ? (
      <StepDetailPanel
        framed={!inDesigner}
        {...(section ? { section } : {})}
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
        sendAs={inDesigner ? undefined : selectedStepSendAs}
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
      const header = designerStack
        ? workflowDesignerStepHeader(
            designerStack,
            editor.selection.jobId,
            editor.selection.stepIndex,
            {
              botsOn,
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
      if (splitInPanel)
        return <WorkflowDetailsPanel {...frame} setup={splitPanel()} />;
      return (
        <WorkflowDetailsPanel
          {...frame}
          setup={
            <>
              <StepSendAsControl
                field={selectedStepSendAs}
                readonly={editor.readonly || selectedRouterInDesigner}
              />
              <DesignerStepSetup
                key={`${editor.selection.jobId}:${String(editor.selection.stepIndex)}:${editRevision}`}
                editor={editor}
                jobId={editor.selection.jobId}
                stepIndex={editor.selection.stepIndex}
                readonly={editor.readonly || selectedRouterInDesigner}
                fallback={stepPanel('setup')}
                action={stepPanel('action')}
                packaged={
                  triggerFacts?.packageInstalled === true ||
                  editor.pipelineInfo?.distributionMode === 'package'
                }
              />
            </>
          }
          settings={
            <>
              {selectedRouterInDesigner ? (
                <Notice intent="attention" role="none">
                  {ROUTER_LOCK}
                </Notice>
              ) : null}
              <DesignerStepSettings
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
    if (
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target)
    )
      return;
    event.preventDefault();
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
    <div ref={attachContainer} className="flex-1 flex overflow-hidden">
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
                      designerOutlineRows(designerProps.stack, {
                        ...designerProps,
                        botsOn,
                      }),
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
