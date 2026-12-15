import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ConfirmDialog } from '@canopy/ui-shared/components';
import type { TreeListView } from '@canopy/ui-shared/primitives';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  chooseDesignerView,
  copyDesignerViewChoice,
  hydrateDesignerView,
  useDesignerShownView,
} from '@canopy/ui-app/workflows/designer';
import {
  isWorkflowEditDraft,
  workflowEditKey,
  workflowViewPreferenceKey,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import { desktopDesignerViewPersistence } from './designer-view-persistence';
import {
  commitFocusedWorkflowField,
  hasPendingWorkflowFieldEdits,
  revealPendingWorkflowFields,
  useHasPendingWorkflowFieldEdits,
  workflowCommitOnBlurFieldFocused,
} from '@canopy/ui-app/workflows';
import type { RemoteControlPipelineDefinitionViewModel } from '@canopy/protocol/remote-control/shell';
import type {
  Pipeline,
  PipelineInfo,
  PipelineDraftReconciliation,
} from '@canopy/execution-engine/types/pipeline';
import {
  EMPTY_SCRIPT_MESSAGE,
  firstEmptyScriptStep,
} from '@/lib/pipelineEmptyScript';
import {
  firstRunWorkflowProblem,
  readListedChild,
} from '@/lib/runWorkflowStepProblems';
import {
  fetchPipelineDocument,
  serializePipelineDocument,
} from '@/lib/pipelineDocument';
import {
  usePipelineEditor,
  WORKFLOW_DRAFT_ALREADY_SAVED_MESSAGE,
  WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE,
  type MainView,
  type ReadView,
  type UsePipelineEditorReturn,
} from '../../hooks/usePipelineEditor';
import { useCurrentUiStateReporter } from '../../hooks/useCurrentUiStateReporter';
import {
  usePipelineEditorBridgeStore,
  type PipelineEditorControllerAdapter,
} from '../../stores/pipelineEditorBridgeStore';
import {
  retitleRawYaml,
  serializePipelineToYaml,
  tryParseAndValidateYaml,
} from '../../lib/pipeline-yaml';
import {
  isPipelineSelectionValid,
  type ValidationIssue,
} from '../../lib/pipelineEditor';
import { SharePipelineModal } from './SharePipelineModal';
import { useShareAccess } from '@/hooks/useShareAccess';
import { SHARE_PIPELINE_GATE_CONTEXT } from '@/lib/share-gate-context';
import type { PipelineFlowSource } from '@/components/pipeline/flow/PipelineFlowDiagram';
import { toPipelineDefinitionViewModel } from './pipeline-read-detail-adapter';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';
import { pipelineInfoToDocumentLocator } from '@/lib/pipelineDocument';
import {
  pipelineEditLinkFromLocator,
  recordPromotedWorkflowDraft,
} from '@/lib/workflows/edit-target';
import {
  captureWorkflowOwnerSelection,
  selectedOwnerKey,
} from './pipelineAssistantScope';
import {
  PIPELINE_SAVE_COMMAND_EVENT,
  PipelineSaveCommandEvent,
  type PipelineHostSaveResult,
} from './pipeline-save-command';

export const SHARED_PIPELINE_SAVE_IMPACT_MESSAGE =
  'People using this workflow in their automations will need to approve your changes before they run again.';

const SAVE_FAILED_MESSAGE = 'The workflow could not be saved.';
const DISCARD_FAILED_MESSAGE = "Couldn't reload the saved workflow. Try again.";
const SHARE_READ_FAILED = "Couldn't check this workflow's sharing. Try again.";
const DISCARD_DRAFT_CHANGED_MESSAGE =
  'The workflow changed while it was reloading. Review your edits before discarding.';
// CAN-8148: what an agent's save command is told when the editor can't
// start a save at all. The person sees no message for these.
const COMMAND_READ_ONLY_REASON =
  "This workflow is read-only, so the editor can't save it. Duplicate it to change it.";
const COMMAND_LOADING_REASON =
  'The workflow is still loading in the editor, so nothing was saved. Try again in a moment.';
const COMMAND_NOT_LOADED_REASON =
  "The workflow didn't load in the editor, so nothing was saved.";

/** What the editor is pointed at. A share that moves the pipeline swaps it. */
export interface PipelineEditorTarget {
  pipelineId: string | null;
  draftKey?: string;
  cwd?: string;
  pipelineFilePath?: string;
  pipelineSource?: 'bundled' | 'user' | 'curated';
  sharedRemoteId?: string;
}

export interface PipelineEditorSessionProps {
  pipelineId: string | null;
  draftKey?: string;
  cwd?: string;
  /**
   * Worktree identity behind `cwd`, forwarded to the share dialog so main can
   * resolve that checkout and package repo-local `.claude` commands/skills.
   * Ids only — the renderer never sends a path.
   */
  worktree?: { projectId: string; worktreeId: string; repoId?: string };
  pipelineFilePath?: string;
  /** Stored-catalog namespace, when known, so bundled/user id collisions resolve exactly. */
  pipelineSource?: 'bundled' | 'user' | 'curated';
  /** When set, opens a shared pipeline from the configured Canopy Cloud account. */
  sharedRemoteId?: string;
  onSharedPipelineCreated?: () => void;
  /**
   * Copies the pipeline and opens the copy for editing. Rejects when no copy
   * was made. Omitted when the host cannot duplicate.
   */
  onDuplicate?: (pipeline: PipelineInfo) => Promise<void>;
}

export interface PipelineEditorSessionOptions {
  /**
   * Binds ⌘S, ⌘Z and ⇧⌘Z on the window. A host that owns the save shortcut
   * itself turns this off and calls `save`. Defaults to `true`.
   */
  bindShortcuts?: boolean;
  /**
   * Binds ⌘S with the other shortcuts. Defaults to `bindShortcuts`; the
   * Workflows edit shell owns ⌘S and turns only this off, keeping undo.
   */
  bindSaveShortcut?: boolean;
  /**
   * Runs a navigation the editor performs itself after saving (a related
   * pipeline link), so the host's unsaved-changes guard lets it through. The
   * draft may still read dirty until it renders. Defaults to calling it.
   */
  runWithoutGuard?: (navigate: () => void) => void;
  /** Called after every successful save, with the stored pipeline. */
  onSaved?: (saved: PipelineInfo, context: { wasDraft: boolean }) => void;
  /**
   * Handles the `pipeline.save` command (an agent's or App Advisor's save of
   * the open pipeline) instead of the editor's own definition save, so a host
   * whose Save does more (the Workflow page's "Send as", CAN-7186) runs the
   * same checks and writes for it. Settles when the save it started ends,
   * whether or not that save reached main.
   */
  saveCommand?: (agentPipelineId?: string) => Promise<PipelineHostSaveResult>;
  /**
   * The workflow assistant scope the editor is bound to (phase 01g2): the
   * one its own assistant shows, read when a workflow turn's tool acts.
   */
  getWorkflowScopeId?: () => string | undefined;
}

export interface PreparedPipelineDiscard {
  readonly apply: () => void;
  readonly verifiedDefinition?: true;
}

export interface PipelineEditorSession {
  /** The underlying editor state and mutators, for the body. */
  editor: UsePipelineEditorReturn;
  target: PipelineEditorTarget;
  /** Identifies what is being edited, for an unsaved-changes guard. */
  targetKey: string;
  /** The host's `cwd`, which the settings panel resolves related items in. */
  cwd?: string;

  loading: boolean;
  /** Set when loading finished without a pipeline. */
  notFound: boolean;
  /** Why loading failed, when it did. */
  loadError: string | null;
  /** The last load or save error, shown above the editor. */
  error: string | null;
  pipeline: Pipeline | null;
  pipelineInfo: PipelineInfo | null;
  /** The pipeline's display name; empty while loading or unnamed. */
  name: string;
  rename: (name: string) => void;
  readOnly: boolean;
  /** Stored as the user's own pipeline. A draft is not, until it is saved. */
  isUserOwned: boolean;
  /** A new pipeline that has never been saved. */
  isDraft: boolean;

  /** Unsaved edits on an editable pipeline, including Raw text. */
  isDirty: boolean;
  saving: boolean;
  /** Save would do something now. */
  canSave: boolean;
  /**
   * Saves, asking first when a shared pipeline's automations would need to
   * approve the change. Resolves `{ ok: false }` when the user declines, and
   * `{ ok: false, message }` when validation or the save fails; the editor
   * stays dirty either way. Success includes the committed definition, even
   * if newer edits kept the draft open.
   */
  save: (options?: SaveOptions) => Promise<SaveOutcome>;
  /** `save` without waiting, for a button. */
  requestSave: () => void;
  /** Drops unsaved edits back to the last saved definition. */
  discard: () => void;
  /**
   * Latched when a draft save hits a promoted-workflow conflict or mismatch
   * (CAN-8244 phase 02b); blocks saves until reloaded and acknowledged.
   */
  reconciliationRequired: PipelineDraftReconciliation | null;
  reconciling: boolean;
  reconciliationError: string | null;
  reloadReconciled: () => Promise<PipelineInfo | null>;
  /**
   * Reloads the saved workflow. Prepare related reads first, then apply their
   * results only if the draft is still unchanged and restoration is allowed.
   */
  discardLatest: (
    beforeRestore?: () => boolean,
    prepare?: (
      saved: Pipeline,
      info: PipelineInfo,
    ) => Promise<PreparedPipelineDiscard>,
  ) => Promise<boolean>;

  designerView: TreeListView;
  /**
   * False until the view is known (a choice made this visit, or the saved
   * choice once loaded): the body then draws neither view, so a workflow
   * whose saved view is List never builds the whole Tree first.
   */
  designerViewSettled: boolean;
  setDesignerView: (view: TreeListView) => void;
  mainView: MainView;
  /** Switches Designer, Map, Jobs and YAML; leaving Raw applies valid text first. */
  setMainView: (view: MainView) => void;
  isRawMode: boolean;
  isRawYamlDirty: boolean;
  rawYamlText: string;
  setRawYamlText: (text: string) => void;
  rawYamlError: string | null;
  /** Read-only pipelines show the Designer, the Map or Details. */
  readDetailView: ReadView;
  setReadDetailView: (view: ReadView) => void;
  /** Set for a read-only pipeline: what the read detail renders. */
  readDefinition: RemoteControlPipelineDefinitionViewModel | null;
  flowSource: PipelineFlowSource | null;
  selectionIsValid: boolean;
  validationErrors: ValidationIssue[];
  validationWarnings: ValidationIssue[];

  /**
   * Add Job is offered: editable, and not in Raw or the Designer, whose own
   * insertion arrives in CAN-4224 phase 02 (a new root job would split it).
   */
  canAddJob: boolean;
  addJob: () => void;
  settingsOpen: boolean;
  toggleSettings: () => void;
  /** Opens steps or settings; opening settings from Raw applies valid text first. */
  setActivePanel: (panel: 'steps' | 'settings') => void;
  /** Undo and Redo are offered: editable and not in Raw. */
  showHistoryControls: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;

  /** Bumped after each save so related sections reload. */
  relatedDataRevision: number;
  /** Follows a related-item link, saving unsaved edits first. */
  relatedNavigate: (
    navigate: (savedPipelineInfo?: PipelineInfo) => void,
  ) => void;

  canShare: boolean;
  /** Checks share access, then opens the share dialog. */
  requestShare: () => void;
  /** The share dialog, while open. */
  shareModal: ReactNode;
  /** The share access prompt, while open. */
  shareGateModal: ReactNode;

  canDuplicate: boolean;
  /** Copies the pipeline through the host; a failure lands in `duplicateError`. */
  duplicate: () => void;
  duplicating: boolean;
  duplicateError: string | null;
  /** Share could not read the workflow's current link from main. */
  shareError: string | null;

  /** The shared-pipeline save-impact confirmation, while open. */
  saveImpactDialog: ReactNode;
  /**
   * CAN-8148: a host's save opened a dialog that waits for the person (the
   * Workflow page's agent-grant choice). A waiting agent save command is
   * told so at once. Call the returned function when the dialog closes.
   */
  noteConfirmationOpen: () => () => void;
}

interface SaveOptions {
  /** The persisted workflow targeted by an agent's save command. */
  readonly agentPipelineId?: string;
  /**
   * The workflow the host's own checks passed (Send as, schedules). The
   * Designer save stores this workflow or none: one changed since is left
   * unsaved, with a reason, so the next save checks it.
   */
  readonly checked?: Pipeline | null;
}

const CHANGED_WHILE_SAVING =
  'The workflow changed while it was being checked. Save again to check the changes.';

type SaveOutcome =
  | { readonly ok: true; readonly saved: PipelineInfo }
  | { readonly ok: false; readonly message?: string };

/**
 * Everything the pipeline editor does apart from its chrome: loading the
 * target, Raw YAML, save with the shared-pipeline impact check, dirty state,
 * the live-edit bridge registration, Share, Duplicate and shortcuts. A host
 * renders its own header from this and `PipelineEditorBody` below it, and
 * builds its own unsaved-changes guard from `isDirty`, `save` and `targetKey`.
 */
export function usePipelineEditorSession(
  {
    pipelineId,
    draftKey,
    cwd,
    worktree,
    pipelineFilePath,
    pipelineSource,
    sharedRemoteId,
    onSharedPipelineCreated,
    onDuplicate,
  }: PipelineEditorSessionProps,
  {
    bindShortcuts = true,
    bindSaveShortcut = bindShortcuts,
    runWithoutGuard,
    onSaved,
    saveCommand,
    getWorkflowScopeId,
  }: PipelineEditorSessionOptions = {},
): PipelineEditorSession {
  const [editorTarget, setEditorTarget] = useState<PipelineEditorTarget>({
    pipelineId,
    draftKey,
    cwd,
    pipelineFilePath,
    pipelineSource,
    sharedRemoteId,
  });
  const editor = usePipelineEditor(editorTarget);
  const hasPendingFieldEdits = useHasPendingWorkflowFieldEdits();
  const setEditorMainView = editor.setMainView;
  const [shareOpen, setShareOpen] = useState(false);
  const { requestShare, shareGateModal } = useShareAccess();
  const [duplicating, setDuplicating] = useState(false);
  const [duplicateError, setDuplicateError] = useState<string | null>(null);
  // The workflow's share link as main recorded it when Share opened
  // (CAN-10123); `undefined` inside means main has none.
  const [shareRemote, setShareRemote] = useState<{
    readonly pipelineId: string;
    readonly remote: PipelineInfo['remote'];
  } | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const shareReadRef = useRef(0);
  // A read-only workflow opens in the Designer, like an editable one
  // (CAN-4224 phase 05).
  const [readDetailView, setReadDetailView] = useState<ReadView>('designer');
  const [visitDesignerView, setVisitDesignerView] =
    useState<TreeListView | null>(null);
  const viewTarget: WorkflowEditTarget = {
    kind: 'pipeline',
    pipelineId: editorTarget.pipelineId,
    draftKey: editorTarget.draftKey,
    sharedRemoteId: editorTarget.sharedRemoteId,
  };
  const draftView = isWorkflowEditDraft(viewTarget);
  // A loaded workflow's identity first: a draft the assistant saved keeps its
  // draft target but adopts the saved workflow's info, and its pick must then
  // persist under that workflow.
  const viewKeyIsDraft = draftView && !editor.pipelineInfo;
  const viewPreferenceKey = editor.pipelineInfo
    ? workflowViewPreferenceKey(editor.pipelineInfo)
    : draftView
      ? workflowEditKey(viewTarget)
      : null;
  // Tree unless the person picked List. Until a saved workflow's identity
  // loads it has no key yet but may have a saved List: stay unsettled rather
  // than draw Tree first.
  const viewIdentityPending = !draftView && !editor.pipelineInfo;
  const shownDesignerView = useDesignerShownView(
    viewPreferenceKey,
    viewIdentityPending ? null : 'tree',
  );
  const previousViewKey = useRef<{
    readonly key: string | null;
    readonly draft: boolean;
  }>({ key: viewPreferenceKey, draft: viewKeyIsDraft });
  useEffect((): void => {
    const previous = previousViewKey.current;
    previousViewKey.current = { key: viewPreferenceKey, draft: viewKeyIsDraft };
    if (viewPreferenceKey === null) return;
    // A draft saved in place (the assistant's save) carries its explicit
    // pick to the saved workflow, as the editor's own first save does.
    if (
      previous.draft &&
      previous.key !== null &&
      !viewKeyIsDraft &&
      previous.key !== viewPreferenceKey
    )
      copyDesignerViewChoice(
        previous.key,
        viewPreferenceKey,
        desktopDesignerViewPersistence,
      );
    void hydrateDesignerView(
      viewPreferenceKey,
      viewKeyIsDraft ? undefined : desktopDesignerViewPersistence,
    );
  }, [viewPreferenceKey, viewKeyIsDraft]);
  const settledDesignerView = visitDesignerView ?? shownDesignerView;
  // Tree only labels the toggle while unsettled; no view is drawn then.
  const designerView = settledDesignerView ?? 'tree';
  const designerViewSettled = settledDesignerView !== null;
  const setDesignerView = useCallback(
    (view: TreeListView): void => {
      setVisitDesignerView(view);
      if (viewPreferenceKey !== null)
        chooseDesignerView(viewPreferenceKey, view);
    },
    [viewPreferenceKey],
  );
  const [relatedDataRevision, setRelatedDataRevision] = useState(0);

  // Raw YAML view state
  const [rawYamlText, setRawYamlText] = useState<string>('');
  const rawYamlEditRevisionRef = useRef(0);
  const editRawYamlText = useCallback((text: string): void => {
    if (editorRef.current.isReloading()) return;
    rawYamlEditRevisionRef.current += 1;
    setRawYamlText(text);
  }, []);
  const [rawYamlError, setRawYamlError] = useState<string | null>(null);
  const rawYamlBaselineRef = useRef<string>('');

  const isRawMode: boolean = editor.mainView === 'raw';
  const isRawYamlDirty: boolean =
    isRawMode && rawYamlText !== rawYamlBaselineRef.current;
  useCurrentUiStateReporter('pipelines.activeEditor', {
    pipelineId: editor.pipelineInfo?.id ?? pipelineId ?? '',
    name: editor.pipeline?.name ?? '',
    editorOpen: true,
    dirty: isRawMode ? isRawYamlDirty || editor.isDirty : editor.isDirty,
    readonly: editor.readonly,
    ...(editor.readonly
      ? {
          activeView:
            readDetailView === 'map'
              ? 'flow'
              : readDetailView === 'details'
                ? 'details'
                : 'designer',
        }
      : {}),
  });

  useEffect((): void => {
    // A saved-to-saved recommendation swaps targets without unmounting this
    // component. Reset Raw mode before the new definition loads so the old
    // textarea can never be saved over the new target.
    setRawYamlText('');
    rawYamlBaselineRef.current = '';
    setRawYamlError(null);
    setReadDetailView('designer');
    setVisitDesignerView(null);
    setEditorMainView('designer');
    setEditorTarget({
      pipelineId,
      draftKey,
      cwd,
      pipelineFilePath,
      pipelineSource,
      sharedRemoteId,
    });
  }, [
    cwd,
    draftKey,
    pipelineFilePath,
    pipelineId,
    pipelineSource,
    setEditorMainView,
    sharedRemoteId,
  ]);

  // The definition as last loaded or saved, so Discard can restore it. The
  // editor reads clean exactly when its pipeline matches that baseline.
  const savedPipelineRef = useRef<Pipeline | null>(null);
  useEffect((): void => {
    if (editor.pipeline && !editor.isDirty) {
      savedPipelineRef.current = editor.pipeline;
    }
  }, [editor.pipeline, editor.isDirty]);

  /**
   * Try to apply the current raw YAML text back to the pipeline state.
   * Returns true on success, false on validation failure (sets rawYamlError).
   */
  const applyRawYaml = useCallback((): boolean => {
    if (editor.isReloading()) return false;
    const result = tryParseAndValidateYaml(rawYamlText);
    if (!result.success) {
      setRawYamlError(result.error);
      return false;
    }
    setRawYamlError(null);
    editor.replaceEntirePipeline(result.pipeline);
    // Update the baseline so dirty tracking resets after apply
    rawYamlBaselineRef.current = rawYamlText;
    return true;
  }, [rawYamlText, editor]);

  // ---------------------------------------------------------------------------
  // Renderer live-edit bridge registration
  //
  // Expose a controller adapter (the `usePipelineEditor` return PLUS the
  // raw-mode accessors/mutators that live here) so the
  // `PipelineEditorRuntimeBridge` can apply main-process tool requests to the
  // editor the user is currently looking at. The adapter object is registered
  // once and reads the latest values through refs, so the bridge always sees
  // current state without re-subscribing on every render.
  // ---------------------------------------------------------------------------
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const editorTargetRef = useRef(editorTarget);
  editorTargetRef.current = editorTarget;
  const isRawModeRef = useRef(isRawMode);
  isRawModeRef.current = isRawMode;
  const rawYamlTextRef = useRef(rawYamlText);
  rawYamlTextRef.current = rawYamlText;
  const rawYamlErrorRef = useRef(rawYamlError);
  rawYamlErrorRef.current = rawYamlError;
  const isRawYamlDirtyRef = useRef(isRawYamlDirty);
  isRawYamlDirtyRef.current = isRawYamlDirty;
  const applyRawYamlRef = useRef(applyRawYaml);
  applyRawYamlRef.current = applyRawYaml;

  const registerEditorController = usePipelineEditorBridgeStore(
    (s) => s.registerEditorController,
  );
  const unregisterEditorController = usePipelineEditorBridgeStore(
    (s) => s.unregisterEditorController,
  );

  const getWorkflowScopeIdRef = useRef(getWorkflowScopeId);
  getWorkflowScopeIdRef.current = getWorkflowScopeId;

  useEffect(() => {
    const adapter: PipelineEditorControllerAdapter = {
      getTarget: () => editorTargetRef.current,
      getWorkflowScopeId: () => getWorkflowScopeIdRef.current?.(),
      getEditor: () => editorRef.current,
      isRawMode: () => isRawModeRef.current,
      getRawYamlText: () => rawYamlTextRef.current,
      getRawYamlEditRevision: () => rawYamlEditRevisionRef.current,
      getRawYamlError: () => rawYamlErrorRef.current,
      isRawYamlDirty: () => isRawYamlDirtyRef.current,
      setRawYamlText: editRawYamlText,
      clearRawYamlError: (): void => {
        setRawYamlError(null);
      },
      resetRawYamlBaseline: (text: string): void => {
        rawYamlBaselineRef.current = text;
      },
      applyRawYaml: () => applyRawYamlRef.current(),
      adoptSaved: (savedPipeline, info, shown, rawAdopted): void => {
        const currentTarget = editorTargetRef.current;
        const wasDraftTarget =
          currentTarget.pipelineId === null && !currentTarget.sharedRemoteId;
        const priorPipeline = editorRef.current.pipeline;
        const effectiveShown = shown ?? priorPipeline;
        const cleanAfterAdopt =
          effectiveShown !== null &&
          JSON.stringify(effectiveShown) === JSON.stringify(savedPipeline) &&
          !hasPendingWorkflowFieldEdits() &&
          (rawAdopted === true ||
            !(isRawModeRef.current && isRawYamlDirtyRef.current));
        editorRef.current.adoptSaved(savedPipeline, info, shown);
        savedPipelineRef.current = savedPipeline;
        if (
          wasDraftTarget &&
          currentTarget.draftKey !== undefined &&
          info.source === 'user'
        ) {
          recordPromotedWorkflowDraft(
            currentTarget.draftKey,
            {
              kind: 'pipeline',
              ...pipelineEditLinkFromLocator(
                pipelineInfoToDocumentLocator(info, currentTarget.cwd),
              ),
            },
            selectedOwnerKey(),
          );
          if (cleanAfterAdopt) {
            setRelatedDataRevision((revision) => revision + 1);
            onSavedRef.current?.(info, { wasDraft: true });
          }
        }
      },
    };
    registerEditorController(adapter);
    return (): void => {
      unregisterEditorController(adapter);
    };
  }, [editRawYamlText, registerEditorController, unregisterEditorController]);

  /**
   * Handle switching the main view, with validation gating when leaving raw mode.
   */
  const handleMainViewChange = useCallback(
    (view: MainView): void => {
      // Switching away from raw mode: validate and apply YAML first
      if (isRawMode && view !== 'raw') {
        // If there are unsaved YAML edits, validate and apply them
        if (rawYamlText !== rawYamlBaselineRef.current) {
          if (!applyRawYaml()) {
            return; // Block the switch — validation failed
          }
        }
        setRawYamlError(null);
      }

      // A Setup draft lives in the Designer: YAML doesn't hold it, and an
      // edit in List or Map replaces the step it's kept for. Another view
      // opens once it's applied or discarded, and the draft shows meanwhile.
      if (
        editor.mainView === 'designer' &&
        view !== 'designer' &&
        hasPendingWorkflowFieldEdits()
      ) {
        revealPendingWorkflowFields();
        return;
      }

      // Switching into raw mode: serialize current pipeline
      if (!isRawMode && view === 'raw') {
        if (editor.pipeline) {
          const text = serializePipelineToYaml(editor.pipeline);
          setRawYamlText(text);
          rawYamlBaselineRef.current = text;
          setRawYamlError(null);
        }
      }

      editor.setMainView(view);
    },
    [isRawMode, rawYamlText, applyRawYaml, editor],
  );

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  /**
   * Handle save, with raw YAML apply-first logic.
   */
  // Raw text typed while a save renamed an Orchestrator workflow takes the
  // entry title the save stored, so its next save can't write the old one
  // back (CAN-5782). It stays unsaved.
  const retitleTypedRawYaml = useCallback(
    (previousNames: readonly string[], savedName: string): void => {
      if (previousNames.length === 0) return;
      const typed = retitleRawYaml(
        rawYamlTextRef.current,
        previousNames,
        savedName,
      );
      // Text that can't be retitled now (invalid for the moment) is
      // retitled by its next save.
      if (typed === null) editorRef.current.deferRetitleFrom(previousNames);
      else setRawYamlText(typed);
    },
    [],
  );

  const reloadReconciled =
    useCallback(async (): Promise<PipelineInfo | null> => {
      const target = editorTargetRef.current;
      const wasDraft =
        target.pipelineId === null &&
        !target.sharedRemoteId &&
        editorRef.current.pipelineInfo === null;
      const startRawYamlEditRevision = rawYamlEditRevisionRef.current;
      const reloaded = await editorRef.current.reloadReconciled();
      if (!reloaded) return null;
      const stored = editorRef.current.getSavedPipeline();
      savedPipelineRef.current = stored;
      let rawEditedDuringReload = false;
      if (isRawModeRef.current && stored !== null) {
        const text = serializePipelineToYaml(stored);
        rawYamlBaselineRef.current = text;
        if (rawYamlEditRevisionRef.current === startRawYamlEditRevision) {
          setRawYamlText(text);
          setRawYamlError(null);
        } else {
          rawEditedDuringReload = true;
        }
      }
      setRelatedDataRevision((revision) => revision + 1);
      if (!rawEditedDuringReload) {
        onSavedRef.current?.(reloaded, { wasDraft });
      }
      return reloaded;
    }, []);

  const saveCurrentPipeline = useCallback(
    async (
      start: {
        rawRevision: number;
        ownerSelection: ReturnType<typeof captureWorkflowOwnerSelection>;
      },
      options?: SaveOptions,
      confirmAgentSchedulesStop?: readonly string[],
    ): Promise<SaveOutcome> => {
      const { ownerSelection, rawRevision } = start;
      if (!ownerSelection.isCurrent()) {
        return { ok: false, message: CHANGED_WHILE_SAVING };
      }
      if (editorRef.current.hasReconciliationRequired()) {
        return { ok: false, message: WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE };
      }
      const saveOptions = {
        agentPipelineId: options?.agentPipelineId,
        confirmAgentSchedulesStop,
      };
      const wasDraft =
        editorTarget.pipelineId === null && !editorTarget.sharedRemoteId;
      let draftRevision = editorRef.current.getDraftRevision();
      const finish = (saved: PipelineInfo | null): SaveOutcome => {
        if (!ownerSelection.isCurrent()) {
          return { ok: false, message: CHANGED_WHILE_SAVING };
        }
        if (!saved) {
          const failure = editorRef.current.lastSaveError();
          const showFailure =
            editorRef.current.hasReconciliationRequired() ||
            failure === WORKFLOW_DRAFT_ALREADY_SAVED_MESSAGE;
          return {
            ok: false,
            message: (showFailure ? failure : undefined) ?? SAVE_FAILED_MESSAGE,
          };
        }
        setRelatedDataRevision((revision) => revision + 1);
        if (
          !wasDraft ||
          (rawYamlEditRevisionRef.current === rawRevision &&
            editorRef.current.getDraftRevision() === draftRevision &&
            !hasPendingWorkflowFieldEdits())
        ) {
          onSavedRef.current?.(saved, { wasDraft });
        }
        return { ok: true, saved };
      };

      if (isRawMode) {
        // A Setup draft left in the Designer isn't in the YAML: a save waits
        // until it's applied or discarded there.
        if (hasPendingWorkflowFieldEdits())
          return {
            ok: false,
            message:
              'A step has a Setup edit that isn’t applied. Apply or discard it in the Designer before saving.',
          };
        const result = tryParseAndValidateYaml(rawYamlText);
        if (!result.success) {
          setRawYamlError(result.error);
          return { ok: false, message: result.error };
        }

        setRawYamlError(null);
        const rawYamlDirty = rawYamlText !== rawYamlBaselineRef.current;
        const sent = rawYamlDirty ? result.pipeline : editor.pipeline;
        const previousNames = editor.retitleFromNames();
        const saved = await editor.save(
          rawYamlDirty ? result.pipeline : undefined,
          saveOptions,
        );
        if (saved) {
          // A save that stored more than the text said (an Orchestrator
          // entry's new title) shows what it stored, so a later raw edit
          // can't write the old text back. Text typed while it saved stays,
          // unsaved.
          const stored = editor.getSavedPipeline();
          const text =
            stored && stored !== sent
              ? serializePipelineToYaml(stored)
              : rawYamlText;
          if (text !== rawYamlText) {
            if (rawYamlTextRef.current === rawYamlText) setRawYamlText(text);
            else retitleTypedRawYaml(previousNames, saved.name);
          }
          rawYamlBaselineRef.current = text;
          setRawYamlError(null);
        }
        return finish(saved);
      }

      // Child workflow reads can finish after another edit. Only save the
      // definition that passed both the host and the Designer checks.
      const designerSaveGate = async (): Promise<
        | { readonly ok: false; readonly message: string }
        | { readonly ok: true; readonly editor: typeof editor }
      > => {
        const pendingRefusal = (): {
          readonly ok: false;
          readonly message: string;
        } => {
          revealPendingWorkflowFields();
          return {
            ok: false,
            message: 'Apply or fix the highlighted field before saving.',
          };
        };
        if (hasPendingWorkflowFieldEdits()) {
          await commitFocusedWorkflowField();
          if (hasPendingWorkflowFieldEdits()) return pendingRefusal();
        }
        const checkedEditor = editorRef.current;
        const checked = checkedEditor.pipeline;
        const hostChecked = options?.checked;
        if (hostChecked !== undefined && hostChecked !== checked)
          return { ok: false, message: CHANGED_WHILE_SAVING };
        // A cleared script is in the workflow already, so it's held here, at
        // save, not as a field: other views stay open to fix it.
        const emptyScript = firstEmptyScriptStep(checked);
        if (emptyScript !== null) {
          checkedEditor.setSelection({ type: 'step', ...emptyScript });
          return { ok: false, message: EMPTY_SCRIPT_MESSAGE };
        }
        // A Run another workflow step whose settings the executor refuses
        // together is written as typed, and held here with the reason.
        const runWorkflowProblem = await firstRunWorkflowProblem(
          checked,
          readListedChild,
        );
        if (hasPendingWorkflowFieldEdits()) return pendingRefusal();
        const current = editorRef.current;
        if (current.pipeline !== checked)
          return { ok: false, message: CHANGED_WHILE_SAVING };
        if (runWorkflowProblem !== null) {
          current.setSelection({
            type: 'step',
            jobId: runWorkflowProblem.jobId,
            stepIndex: runWorkflowProblem.stepIndex,
          });
          return { ok: false, message: runWorkflowProblem.message };
        }
        return { ok: true, editor: current };
      };
      const gate = await designerSaveGate();
      if (!gate.ok) return gate;
      if (!ownerSelection.isCurrent()) {
        return { ok: false, message: CHANGED_WHILE_SAVING };
      }
      const latestEditor = gate.editor;
      draftRevision = latestEditor.getDraftRevision();
      const shown = latestEditor.pipeline;
      const previousNames = latestEditor.retitleFromNames();
      const saved = await latestEditor.save(undefined, saveOptions);
      // Raw view opened during the save shows what it stored; text typed
      // there since keeps every edit, with only the entry title moved.
      const stored = latestEditor.getSavedPipeline();
      if (
        saved &&
        shown !== null &&
        stored !== null &&
        stored !== shown &&
        isRawModeRef.current
      ) {
        if (rawYamlTextRef.current === serializePipelineToYaml(shown)) {
          const text = serializePipelineToYaml(stored);
          setRawYamlText(text);
          rawYamlBaselineRef.current = text;
        } else retitleTypedRawYaml(previousNames, saved.name);
      }
      return finish(saved);
    },
    [
      editorTarget.pipelineId,
      editorTarget.sharedRemoteId,
      isRawMode,
      rawYamlText,
      editor,
      retitleTypedRawYaml,
    ],
  );

  // CAN-8148: dialogs open now that wait for the person to confirm a save,
  // and the agent save commands waiting on a save, told when one opens.
  const openConfirmationsRef = useRef(0);
  const commandWaitersRef = useRef(new Set<() => void>());
  const noteConfirmationOpen = useCallback((): (() => void) => {
    openConfirmationsRef.current += 1;
    for (const waiter of [...commandWaitersRef.current]) waiter();
    let open = true;
    return (): void => {
      if (!open) return;
      open = false;
      openConfirmationsRef.current -= 1;
    };
  }, []);

  // Publisher warning (CAN-3354): saving a shared pipeline that pinned
  // automations use sends them back for review. Ask once before saving when
  // this desktop knows of affected automations; the dialog resolves the
  // pending promise with the user's choice.
  const [saveImpactConfirmOpen, setSaveImpactConfirmOpen] = useState(false);
  const saveImpactResolverRef = useRef<((confirmed: boolean) => void) | null>(
    null,
  );
  const saveImpactCheckPendingRef = useRef(false);
  const saveWithImpactPromiseRef = useRef<Promise<SaveOutcome> | null>(null);
  const editorSharedRemoteId = editorTarget.sharedRemoteId;
  const confirmSharedSaveImpact = useCallback(async (): Promise<boolean> => {
    if (!editorSharedRemoteId) return true;
    // A second save must not start another query or stack a confirmation.
    if (saveImpactCheckPendingRef.current) return false;
    saveImpactCheckPendingRef.current = true;
    try {
      let affected: boolean;
      try {
        const result =
          await window.pipelines.getSharedUpdateImpact(editorSharedRemoteId);
        // Fail toward warning: an unknown impact still asks before saving.
        affected =
          !result.success || !result.data || result.data.automations.length > 0;
      } catch {
        affected = true;
      }
      if (!affected) return true;
      return await new Promise<boolean>((resolve) => {
        const closeConfirmation = noteConfirmationOpen();
        saveImpactResolverRef.current = (confirmed): void => {
          closeConfirmation();
          resolve(confirmed);
        };
        setSaveImpactConfirmOpen(true);
      });
    } finally {
      saveImpactCheckPendingRef.current = false;
    }
  }, [editorSharedRemoteId, noteConfirmationOpen]);
  const resolveSaveImpactConfirm = useCallback((confirmed: boolean): void => {
    const resolve = saveImpactResolverRef.current;
    saveImpactResolverRef.current = null;
    setSaveImpactConfirmOpen(false);
    resolve?.(confirmed);
  }, []);
  useEffect(
    (): (() => void) => (): void => {
      saveImpactResolverRef.current?.(false);
      saveImpactResolverRef.current = null;
      saveImpactCheckPendingRef.current = false;
    },
    [],
  );

  // CAN-5782: a save that would stop schedules an agent created asks the
  // person, and saves again with their confirmation.
  const [scheduleStopMessage, setScheduleStopMessage] = useState<string | null>(
    null,
  );
  const scheduleStopResolverRef = useRef<((confirmed: boolean) => void) | null>(
    null,
  );
  const resolveScheduleStop = useCallback((confirmed: boolean): void => {
    const resolve = scheduleStopResolverRef.current;
    scheduleStopResolverRef.current = null;
    setScheduleStopMessage(null);
    resolve?.(confirmed);
  }, []);
  useEffect(
    (): (() => void) => (): void => {
      scheduleStopResolverRef.current?.(false);
      scheduleStopResolverRef.current = null;
    },
    [],
  );

  const saveWithImpactConfirm = useCallback(
    (options?: SaveOptions): Promise<SaveOutcome> => {
      const pending = saveWithImpactPromiseRef.current;
      if (pending) return pending;
      const start = {
        rawRevision: rawYamlEditRevisionRef.current,
        ownerSelection: captureWorkflowOwnerSelection(),
      };
      const next = (async (): Promise<SaveOutcome> => {
        if (!(await confirmSharedSaveImpact())) return { ok: false };
        // A save that never reaches main (a Raw YAML parse failure) must not
        // read an earlier save's refusal.
        editor.clearScheduleRefusal();
        let outcome = await saveCurrentPipeline(start, options);
        // The confirmation names the schedules shown. When the set changed
        // while the dialog was open, main asks again with the new list, and
        // the dialog shows it in the same save (a few times at most).
        for (let asked = 0; asked < 3; asked += 1) {
          const refusal = editor.scheduleRefusal();
          if (outcome.ok || refusal?.kind !== 'needs_confirmation')
            return outcome;
          const confirmed = await new Promise<boolean>((resolve) => {
            const closeConfirmation = noteConfirmationOpen();
            scheduleStopResolverRef.current = (answer): void => {
              closeConfirmation();
              resolve(answer);
            };
            // Main's own message: which schedules stop, and why.
            setScheduleStopMessage(refusal.message);
          });
          if (!confirmed) return { ok: false };
          outcome = await saveCurrentPipeline(
            start,
            options,
            refusal.scheduleIds ?? [],
          );
        }
        return outcome;
      })();
      saveWithImpactPromiseRef.current = next;
      const clearPending = (): void => {
        if (saveWithImpactPromiseRef.current === next) {
          saveWithImpactPromiseRef.current = null;
        }
      };
      void next.then(clearPending, clearPending);
      return next;
    },
    [
      confirmSharedSaveImpact,
      editor,
      noteConfirmationOpen,
      saveCurrentPipeline,
    ],
  );

  const handleSave = useCallback((): void => {
    void saveWithImpactConfirm();
  }, [saveWithImpactConfirm]);

  const runWithoutGuardRef = useRef(runWithoutGuard);
  runWithoutGuardRef.current = runWithoutGuard;

  const handleRelatedNavigate = useCallback(
    (navigate: (savedPipelineInfo?: PipelineInfo) => void): void => {
      const dirty =
        (isRawMode ? isRawYamlDirty || editor.isDirty : editor.isDirty) ||
        hasPendingWorkflowFieldEdits();
      if (!dirty) {
        navigate(editor.pipelineInfo ?? undefined);
        return;
      }
      void (async (): Promise<void> => {
        const outcome = await saveWithImpactConfirm();
        if (outcome.ok) {
          // Saved just now; the draft may still read dirty until it renders.
          const leave = (): void => navigate(outcome.saved);
          const bypass = runWithoutGuardRef.current;
          if (bypass) bypass(leave);
          else leave();
        }
      })();
    },
    [
      editor.isDirty,
      editor.pipelineInfo,
      isRawMode,
      isRawYamlDirty,
      saveWithImpactConfirm,
    ],
  );

  const saveCommandRef = useRef(saveCommand);
  saveCommandRef.current = saveCommand;
  // Whether the editor holds edits not saved yet, as of the latest render.
  const hasUnsavedEditsRef = useRef(false);
  // The save paths as of the latest render: a save from a shortcut runs
  // them after a focused field's edit has rendered.
  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;
  const saveWithImpactConfirmRef = useRef(saveWithImpactConfirm);
  saveWithImpactConfirmRef.current = saveWithImpactConfirm;
  useEffect(() => {
    const onSaveCommand = (event: Event): void => {
      if (!(event instanceof PipelineSaveCommandEvent)) return;
      // Claimed now, so the command knows an editor took it.
      event.preventDefault();
      // A confirmation already open belongs to an earlier save: this
      // command waits on it too, and never starts a second save.
      if (openConfirmationsRef.current > 0) {
        event.report({ status: 'awaiting_confirmation' });
        return;
      }
      const opened = editorRef.current;
      if (opened.readonly) {
        event.report({ status: 'refused', reason: COMMAND_READ_ONLY_REASON });
        return;
      }
      if (opened.hasReconciliationRequired()) {
        event.report({
          status: 'refused',
          reason: WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE,
        });
        return;
      }
      if (opened.loading || opened.pipeline === null) {
        event.report({
          status: 'refused',
          reason: opened.loading
            ? COMMAND_LOADING_REASON
            : COMMAND_NOT_LOADED_REASON,
        });
        return;
      }
      const waiter = (): void => {
        event.report({ status: 'awaiting_confirmation' });
      };
      commandWaitersRef.current.add(waiter);
      void (async (): Promise<void> => {
        await commitFocusedWorkflowField();
        // As of the render after a focused field's edit applied.
        const changes = hasUnsavedEditsRef.current;
        const editorForCommand = editorRef.current;
        const agentPipelineId = opened.pipelineInfo?.id;
        try {
          const host = saveCommandRef.current;
          const result: PipelineHostSaveResult = await (host
            ? host(agentPipelineId)
            : saveWithImpactConfirmRef.current({ agentPipelineId }));
          if (result.ok) {
            // CAN-8148: the host knows what it wrote, such as "Send as"
            // choices the editor does not count as its own changes.
            event.report({
              status: 'saved',
              changes: result.changes ?? changes,
            });
            return;
          }
          // CAN-8148: the host stored the definition, then a later write
          // failed: the agent is told both, never that nothing saved.
          if (result.definitionSaved && result.message !== undefined) {
            event.report({
              status: 'partially_saved',
              changes,
              reason: result.message,
            });
            return;
          }
          // A save that main refused shows main's reason in the editor.
          const stored = editorForCommand.lastSaveError();
          const shown = result.message ?? stored ?? SAVE_FAILED_MESSAGE;
          event.report({
            status: 'refused',
            reason:
              shown === SAVE_FAILED_MESSAGE && stored !== null
                ? `${shown} ${stored}`
                : shown,
          });
        } finally {
          // A save that throws reports nothing: the command answers that
          // its outcome is not known once its bound passes.
          commandWaitersRef.current.delete(waiter);
        }
      })();
    };
    window.addEventListener(PIPELINE_SAVE_COMMAND_EVENT, onSaveCommand);
    return (): void => {
      window.removeEventListener(PIPELINE_SAVE_COMMAND_EVENT, onSaveCommand);
    };
  }, [handleSave]);

  const hasUnsavedEdits: boolean =
    !editor.readonly &&
    ((isRawMode ? isRawYamlDirty || editor.isDirty : editor.isDirty) ||
      hasPendingFieldEdits);
  hasUnsavedEditsRef.current = hasUnsavedEdits;
  const targetKey = [
    editorTarget.pipelineSource ?? '',
    editorTarget.sharedRemoteId ?? '',
    editorTarget.cwd ?? '',
    editorTarget.pipelineId ?? `draft-${editorTarget.draftKey ?? 0}`,
  ].join('\0');

  const restoreDefinition = useCallback(
    (saved: Pipeline, info?: PipelineInfo): void => {
      const restored = editor.discardChanges(saved, info);
      if (isRawMode) {
        const text = serializePipelineToYaml(restored);
        setRawYamlText(text);
        rawYamlBaselineRef.current = text;
      }
      setRawYamlError(null);
    },
    [editor, isRawMode],
  );
  const discard = useCallback((): void => {
    if (editor.readonly) return;
    const saved = editor.getSavedPipeline() ?? savedPipelineRef.current;
    if (saved) restoreDefinition(saved);
  }, [editor, restoreDefinition]);

  const discardLatest = useCallback<PipelineEditorSession['discardLatest']>(
    async (beforeRestore, prepare): Promise<boolean> => {
      const info = editor.pipelineInfo;
      if (
        !info ||
        editor.readonly ||
        (info.source !== 'user' && info.source !== 'shared')
      ) {
        if (beforeRestore?.() === false)
          throw new Error(DISCARD_DRAFT_CHANGED_MESSAGE);
        discard();
        return true;
      }
      const release = editor.holdSave('discard');
      if (release === null) throw new Error(DISCARD_FAILED_MESSAGE);
      const draftRevision = editor.getDraftRevision();
      const rawRevision = rawYamlEditRevisionRef.current;
      const yaml = rawYamlTextRef.current;
      const rawMode = isRawModeRef.current;
      try {
        const loaded = await fetchPipelineDocument(info, editorTarget.cwd);
        if (editorTargetRef.current !== editorTarget) return false;
        if (!loaded.data)
          throw new Error(loaded.error ?? DISCARD_FAILED_MESSAGE);
        const initial = loaded.data;
        if (initial.info.readonly || initial.info.canUpdate === false)
          throw new Error(DISCARD_DRAFT_CHANGED_MESSAGE);
        const prepared = prepare
          ? await prepare(initial.content, initial.info)
          : undefined;
        if (editorTargetRef.current !== editorTarget) return false;
        let saved = initial;
        if (prepare && !prepared?.verifiedDefinition) {
          const latest = await fetchPipelineDocument(info, editorTarget.cwd);
          if (editorTargetRef.current !== editorTarget) return false;
          if (!latest.data)
            throw new Error(latest.error ?? DISCARD_FAILED_MESSAGE);
          if (
            latest.data.info.revision !== initial.info.revision ||
            latest.data.info.readonly !== initial.info.readonly ||
            latest.data.info.canUpdate !== initial.info.canUpdate ||
            serializePipelineDocument(latest.data.content) !==
              serializePipelineDocument(initial.content)
          )
            throw new Error(DISCARD_DRAFT_CHANGED_MESSAGE);
          saved = latest.data;
        }
        if (
          editor.getDraftRevision() !== draftRevision ||
          editorRef.current.pipeline !== editor.pipeline ||
          rawYamlEditRevisionRef.current !== rawRevision ||
          rawYamlTextRef.current !== yaml ||
          isRawModeRef.current !== rawMode ||
          beforeRestore?.() === false
        )
          throw new Error(DISCARD_DRAFT_CHANGED_MESSAGE);
        restoreDefinition(saved.content, saved.info);
        prepared?.apply();
        return true;
      } finally {
        release();
      }
    },
    [discard, editor, editorTarget, restoreDefinition],
  );

  // Effective canSave: in raw mode, the textarea is validated at save time.
  const effectiveCanSave: boolean =
    editor.reconciliationRequired === null &&
    !editor.reconciling &&
    (isRawMode
      ? !editor.readonly &&
        !editor.saving &&
        (isRawYamlDirty || editor.isDirty || hasPendingFieldEdits)
      : editor.canSave ||
        (!editor.readonly && !editor.saving && hasPendingFieldEdits));

  /**
   * Handle active panel change, with validation gating when leaving raw mode.
   */
  const handleActivePanelChange = useCallback(
    (panel: 'steps' | 'settings'): void => {
      // If switching to settings while in raw mode with unsaved edits, validate first
      if (isRawMode && panel === 'settings') {
        if (rawYamlText !== rawYamlBaselineRef.current) {
          if (!applyRawYaml()) {
            return; // Block — validation failed
          }
        }
        setRawYamlError(null);
      }
      editor.setActivePanel(panel);
    },
    [isRawMode, rawYamlText, applyRawYaml, editor],
  );

  const canSaveRef = useRef(effectiveCanSave);
  canSaveRef.current = effectiveCanSave;

  const handleKeyDown = useCallback(
    (e: KeyboardEvent): void => {
      const mod = e.metaKey || e.ctrlKey;
      // In raw mode, let the textarea handle its own undo/redo
      if (isRawMode && mod && e.key === 'z') {
        return;
      }
      // A Settings field still holding typed text undoes within itself.
      if (mod && e.key === 'z' && workflowCommitOnBlurFieldFocused()) return;
      if (mod && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        editor.undo();
      } else if (mod && e.key === 'z' && e.shiftKey) {
        e.preventDefault();
        editor.redo();
      } else if (mod && e.key === 's' && bindSaveShortcut) {
        e.preventDefault();
        void (async (): Promise<void> => {
          const field = await commitFocusedWorkflowField();
          if (canSaveRef.current) handleSaveRef.current();
          if (field?.isConnected) field.focus();
        })();
      }
    },
    [editor, isRawMode, bindSaveShortcut],
  );

  useEffect((): (() => void) | undefined => {
    if (!bindShortcuts) return undefined;
    window.addEventListener('keydown', handleKeyDown);
    return (): void => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [bindShortcuts, handleKeyDown]);

  const flowSource = useMemo<PipelineFlowSource | null>(
    () =>
      editor.pipeline
        ? {
            kind: 'definition',
            pipeline: editor.pipeline,
            jobOrder: editor.jobOrder,
          }
        : null,
    [editor.pipeline, editor.jobOrder],
  );

  const currentPipeline = editor.pipeline;
  const currentSelection = editor.selection;
  const setEditorSelection = editor.setSelection;

  const selectionIsValid = useMemo(
    (): boolean =>
      currentPipeline
        ? isPipelineSelectionValid(currentPipeline, currentSelection)
        : true,
    [currentPipeline, currentSelection],
  );

  useEffect(() => {
    if (!currentPipeline || selectionIsValid) {
      return;
    }

    setEditorSelection({ type: 'none' });
  }, [currentPipeline, selectionIsValid, setEditorSelection]);

  const readDefinition = useMemo(
    () =>
      editor.readonly && editor.pipeline
        ? toPipelineDefinitionViewModel(editor.pipeline)
        : null,
    [editor.pipeline, editor.readonly],
  );

  const pipelineInfo = editor.pipelineInfo;
  // Share decides create or update from main's current link, never from
  // the link the editor loaded with: a share made since (here or in the
  // Library) would otherwise be shared again (CAN-10123). Main links only
  // stored and project workflows, and its document read carries that link
  // for both (CAN-10127); other sources have no link to read.
  const openShareDialog = useCallback(async (): Promise<void> => {
    const read = ++shareReadRef.current;
    const info = pipelineInfo;
    const target = editorTarget;
    setShareError(null);
    setShareRemote(null);
    if (!info) return;
    if (info.source !== 'user' && info.source !== 'project') {
      setShareRemote({ pipelineId: info.id, remote: info.remote });
      setShareOpen(true);
      return;
    }
    let remote: PipelineInfo['remote'];
    try {
      const loaded = await fetchPipelineDocument(info, target.cwd);
      if (!loaded.data) throw new Error(loaded.error ?? SHARE_READ_FAILED);
      remote = loaded.data.info.remote;
    } catch (error: unknown) {
      reportClientAppError(error);
      if (read === shareReadRef.current && editorTargetRef.current === target)
        setShareError(SHARE_READ_FAILED);
      return;
    }
    if (read !== shareReadRef.current || editorTargetRef.current !== target)
      return;
    setShareRemote({ pipelineId: info.id, remote });
    setShareOpen(true);
  }, [editorTarget, pipelineInfo]);
  // Another workflow or editor target: an earlier read and its notice
  // belong to the one before.
  const sharePipelineId = pipelineInfo?.id;
  useEffect(() => {
    shareReadRef.current += 1;
    setShareError(null);
  }, [editorTarget, sharePipelineId]);
  const requestShareDialog = useCallback((): void => {
    requestShare(SHARE_PIPELINE_GATE_CONTEXT, () => {
      void openShareDialog();
    });
  }, [openShareDialog, requestShare]);
  const sharePipelineInfo = useMemo((): PipelineInfo | null => {
    if (!pipelineInfo || shareRemote?.pipelineId !== pipelineInfo.id)
      return null;
    if (shareRemote.remote)
      return { ...pipelineInfo, remote: shareRemote.remote };
    const withoutLink: PipelineInfo = { ...pipelineInfo };
    delete withoutLink.remote;
    return withoutLink;
  }, [pipelineInfo, shareRemote]);

  const duplicate = useCallback((): void => {
    if (!onDuplicate || !pipelineInfo) return;
    setDuplicateError(null);
    setDuplicating(true);
    void onDuplicate(pipelineInfo)
      .catch((error: unknown) => {
        setDuplicateError(
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => setDuplicating(false));
  }, [onDuplicate, pipelineInfo]);

  const toggleSettings = useCallback((): void => {
    handleActivePanelChange(
      editor.activePanel === 'settings' ? 'steps' : 'settings',
    );
  }, [editor.activePanel, handleActivePanelChange]);

  const rename = useCallback(
    (name: string): void => editor.updatePipelineField('name', name),
    [editor],
  );

  const openAccountSettings = (): void => {
    setShareOpen(false);
    openCloudAccountSettings();
  };
  const shareModal: ReactNode =
    shareOpen && editor.pipeline && sharePipelineInfo ? (
      editor.readonly ? (
        <SharePipelineModal
          pipeline={editor.pipeline}
          localPipelineInfo={sharePipelineInfo}
          {...(editorTarget.cwd && worktree ? { worktree } : {})}
          onClose={(): void => setShareOpen(false)}
          onOpenAccountSettings={openAccountSettings}
          // The dialog stays open on its success notice until Done.
          onShared={(): void => onSharedPipelineCreated?.()}
          onPublicLinkRemoved={(): void => onSharedPipelineCreated?.()}
        />
      ) : (
        <SharePipelineModal
          pipeline={editor.pipeline}
          localPipelineInfo={sharePipelineInfo}
          {...(editorTarget.cwd && worktree ? { worktree } : {})}
          onClose={() => setShareOpen(false)}
          onOpenAccountSettings={openAccountSettings}
          onPublicLinkRemoved={(): void => onSharedPipelineCreated?.()}
          // Sharing keeps the local pipeline, so the editor stays on it, and
          // the dialog stays open on its success notice until Done.
          onShared={(): void => onSharedPipelineCreated?.()}
        />
      )
    ) : null;

  const scheduleStopDialog: ReactNode =
    scheduleStopMessage !== null ? (
      <ConfirmDialog
        title="Stop these schedules?"
        message={scheduleStopMessage}
        confirmLabel="Save anyway"
        onConfirm={(): void => resolveScheduleStop(true)}
        onCancel={(): void => resolveScheduleStop(false)}
        dataTestId="workflow-schedule-stop-dialog"
        confirmTestId="workflow-schedule-stop-confirm"
      />
    ) : null;

  const saveImpactDialog: ReactNode = saveImpactConfirmOpen ? (
    <ConfirmDialog
      title="Save changes?"
      message={SHARED_PIPELINE_SAVE_IMPACT_MESSAGE}
      confirmLabel="Save"
      onConfirm={(): void => resolveSaveImpactConfirm(true)}
      onCancel={(): void => resolveSaveImpactConfirm(false)}
      dataTestId="shared-pipeline-save-impact-dialog"
      confirmTestId="shared-pipeline-save-impact-confirm"
    />
  ) : null;

  const editable = !editor.readonly && editor.mainView !== 'raw';

  return {
    editor,
    target: editorTarget,
    targetKey,
    cwd,

    loading: editor.loading,
    notFound: !editor.loading && !editor.pipeline,
    loadError: !editor.loading && !editor.pipeline ? editor.error : null,
    error: editor.error,
    pipeline: editor.pipeline,
    pipelineInfo,
    name: editor.pipeline?.name ?? '',
    rename,
    readOnly: editor.readonly,
    isUserOwned: pipelineInfo?.source === 'user',
    isDraft:
      editorTarget.pipelineId === null &&
      !editorTarget.sharedRemoteId &&
      pipelineInfo === null,

    isDirty: hasUnsavedEdits,
    saving: editor.saving,
    canSave: effectiveCanSave,
    save: saveWithImpactConfirm,
    requestSave: handleSave,
    discard,
    reconciliationRequired: editor.reconciliationRequired,
    reconciling: editor.reconciling,
    reconciliationError: editor.reconciliationError,
    reloadReconciled,
    discardLatest,

    designerView,
    designerViewSettled,
    setDesignerView,
    mainView: editor.mainView,
    setMainView: handleMainViewChange,
    isRawMode,
    isRawYamlDirty,
    rawYamlText,
    setRawYamlText: editRawYamlText,
    rawYamlError,
    readDetailView,
    setReadDetailView,
    readDefinition,
    flowSource,
    selectionIsValid,
    validationErrors: editor.validation.filter((v) => v.type === 'error'),
    validationWarnings: editor.validation.filter((v) => v.type === 'warning'),

    canAddJob: editable && editor.mainView !== 'designer',
    addJob: editor.addJob,
    settingsOpen: editor.activePanel === 'settings',
    toggleSettings,
    setActivePanel: handleActivePanelChange,
    showHistoryControls: editable,
    canUndo: editor.canUndo,
    canRedo: editor.canRedo,
    undo: editor.undo,
    redo: editor.redo,

    relatedDataRevision,
    relatedNavigate: handleRelatedNavigate,

    canShare: pipelineInfo !== null,
    requestShare: requestShareDialog,
    shareModal,
    shareGateModal,

    canDuplicate: Boolean(onDuplicate) && pipelineInfo !== null,
    duplicate,
    duplicating,
    duplicateError,
    shareError,

    // The schedule-stop confirmation (CAN-5782) shows where the shared
    // save's does.
    noteConfirmationOpen,
    saveImpactDialog: (
      <>
        {saveImpactDialog}
        {scheduleStopDialog}
      </>
    ),
  };
}
