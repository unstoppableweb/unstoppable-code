import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import * as yaml from 'js-yaml';
import type {
  Pipeline,
  PipelineData,
  PipelineDefaults,
  PipelineInfo,
  PipelinePromotedReconciliation,
  PipelineDraftReconciliation,
  PipelineScalar,
  Step,
  Job,
} from '@canopy/execution-engine/types/pipeline';
import {
  createDefaultPipeline,
  createDefaultStep,
} from '@canopy/execution-engine/types/pipeline';
import {
  createJobId,
  createStepId,
  getDraftValidation,
  getSafeJobOrder,
  renameJobId as renameJobIdHelper,
  type ValidationIssue,
  type SafeJobOrderResult,
  type PipelineEditorSelection,
} from '../lib/pipelineEditor';
import {
  loadPipelineDocument,
  sharedDetailToPipelineData,
  type PipelineDocumentLocator,
} from '../lib/pipelineDocument';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  captureWorkflowOwnerSelection,
  selectedOwnerKey,
  usePipelineAssistantScopeStore,
} from '../components/pipeline/pipelineAssistantScope';
import {
  acknowledgeRememberedWorkflowDraftReconciliation,
  findWorkflowDraftReconciliation,
  recordPromotedWorkflowDraft,
  rememberWorkflowDraftReconciliation,
  resolvePromotedWorkflowDraftTarget,
  subscribeWorkflowDraftReconciliation,
} from '../lib/workflows/edit-target';
import { retitleChatAutomationEntry } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { useWorkspaceContextStore } from '../stores/workspaceContextStore';

export type ActivePanel = 'steps' | 'settings';
export type MainView = 'designer' | 'map' | 'list' | 'raw';

/** A read-only pipeline's views: the stack, its map, or its details. */
export type ReadView = 'designer' | 'map' | 'details';

export type Selection = PipelineEditorSelection;

const MAX_HISTORY = 50;
// A draft reopened during a save has a new controller but the same draft key.
const heldWorkflowDrafts = new Set<string>();
export const WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE =
  'This workflow was already saved on disk. Reload the saved workflow before saving more changes.';
export const WORKFLOW_DRAFT_ALREADY_SAVED_MESSAGE =
  'This draft was already saved. Reopen the workflow before saving changes.';

interface PipelineSaveOptions {
  readonly agentPipelineId?: string;
  readonly confirmAgentSchedulesStop?: readonly string[];
}

export interface UsePipelineEditorReturn {
  pipeline: Pipeline | null;
  pipelineInfo: PipelineInfo | null;
  loading: boolean;
  error: string | null;
  readonly: boolean;

  jobOrder: string[];
  validation: ValidationIssue[];
  canSave: boolean;

  selection: Selection;
  setSelection: (sel: Selection) => void;

  activePanel: ActivePanel;
  setActivePanel: (p: ActivePanel) => void;
  mainView: MainView;
  setMainView: (v: MainView) => void;

  updatePipelineField: (field: keyof Pipeline, value: unknown) => void;
  updateDefaults: (defaults: PipelineDefaults) => void;
  updateEnv: (env: Record<string, PipelineScalar>) => void;

  addJob: () => void;
  removeJob: (jobId: string) => void;
  updateJob: (jobId: string, patch: Partial<Job>) => void;
  renameJob: (oldJobId: string, newJobId: string) => void;

  addStep: (jobId: string) => void;
  removeStep: (jobId: string, stepIndex: number) => void;
  updateStep: (jobId: string, stepIndex: number, step: Step) => void;
  reorderSteps: (jobId: string, fromIndex: number, toIndex: number) => void;
  moveStepBetweenJobs: (
    fromJobId: string,
    fromIndex: number,
    toJobId: string,
    toIndex: number,
  ) => void;

  replaceEntirePipeline: (newPipeline: Pipeline) => void;
  /** Changes synchronously when a draft mutation is queued. */
  getDraftRevision: () => number;
  discardChanges: (baseline: Pipeline, info?: PipelineInfo) => Pipeline;

  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
  /**
   * Bumped by each undo and redo. Either can put a different step at the
   * selected position, so views keyed by the selection add it to their key.
   */
  historyRevision: number;

  isDirty: boolean;
  saving: boolean;
  save: (
    pipelineOverride?: Pipeline,
    options?: PipelineSaveOptions,
  ) => Promise<PipelineInfo | null>;
  /**
   * CAN-5782: why the last save was refused because of the workflow's
   * schedules, if it was: `needs_confirmation` when it would stop schedules
   * an agent created, which the next save may confirm.
   */
  scheduleRefusal: () =>
    | {
        kind: 'blocked' | 'needs_confirmation';
        message: string;
        scheduleIds?: readonly string[];
      }
    | undefined;
  /** Forgets the last save's schedule refusal (CAN-5782). */
  clearScheduleRefusal: () => void;
  /**
   * CAN-8148: why the last save that started was not stored, as the editor
   * shows it, or null when it stored or has not ended.
   */
  lastSaveError: () => string | null;
  /**
   * The page's unsaved schedule inputs its saves send for the schedule
   * check until cleared with `null` (CAN-5782).
   */
  setPendingScheduleInputs: (
    inputs: Record<string, Record<string, string>> | null,
  ) => void;
  /**
   * Shows a pipeline core saved for this editor elsewhere (an agent's save,
   * CAN-5822) as its saved state. The current draft is kept, so edits made
   * since `savedPipeline` stay unsaved, unless `shown` replaces it; either
   * way the Undo history starts again from what is shown.
   */
  adoptSaved: (
    savedPipeline: Pipeline,
    info: PipelineInfo,
    shown?: Pipeline,
  ) => void;
  /**
   * The pipeline the editor last loaded or saved, as stored: a save may
   * store more than it was handed (an Orchestrator entry's new title,
   * CAN-5782), and a Raw YAML save's draft hasn't rendered yet.
   */
  getSavedPipeline: () => Pipeline | null;
  /**
   * Raw text that a rename save couldn't retitle (CAN-5782): the next save
   * also moves an entry title generated from any of `previousNames`.
   */
  deferRetitleFrom: (previousNames: readonly string[]) => void;
  /** The names a save's Orchestrator entry title follows the rename from. */
  retitleFromNames: () => readonly string[];
  /**
   * Holds the save guard while core saves this editor's draft for an agent
   * (CAN-5822), so no other save overlaps it. Returns its release, or null
   * when a save is already running.
   */
  holdSave: (operation?: 'save' | 'discard') => (() => void) | null;
  /**
   * CAN-8244 phase 02b: latched when a draft save hits a promoted-workflow
   * reconciliation barrier (from person Save or agent adopt_saved). Blocks all
   * saves and agent YAML mutations until reloaded and acknowledged.
   */
  reconciliationRequired: PipelineDraftReconciliation | null;
  /** Synchronous read of the reconciliation latch for bridge/command guards. */
  hasReconciliationRequired: () => boolean;
  /** Whether an in-flight reload is going to replace editor buffers. */
  isReloading: () => boolean;
  reconciling: boolean;
  reloading: boolean;
  reconciliationError: string | null;
  latchReconciliation: (reconciliation: PipelinePromotedReconciliation) => void;
  reloadReconciled: () => Promise<PipelineInfo | null>;
}

export interface PipelineEditorRequest {
  pipelineId: string | null;
  draftKey?: string;
  cwd?: string;
  pipelineFilePath?: string;
  /**
   * Stored-catalog namespace of the pipeline. Bundled and user pipelines can
   * share an id, and the bare-id lookup resolves user-before-bundled; callers
   * that know the source (related-item navigation, CAN-2382) pass it so the
   * exact pipeline loads.
   */
  pipelineSource?: 'bundled' | 'user' | 'curated';
  /**
   * Set when opening a shared pipeline. The editor uses this remote id to
   * fetch via `getShared` / save via `updateShared` instead of the local
   * `pipelines.get` / `pipelines.save` round-trip.
   */
  sharedRemoteId?: string;
}

export function usePipelineEditor({
  pipelineId,
  draftKey,
  cwd,
  pipelineFilePath,
  pipelineSource,
  sharedRemoteId,
}: PipelineEditorRequest): UsePipelineEditorReturn {
  const [pipeline, setPipeline] = useState<Pipeline | null>(null);
  const [pipelineInfo, setPipelineInfo] = useState<PipelineInfo | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  // Set synchronously so a save started before the next render is refused.
  const savingRef = useRef(false);
  const [localReconciliation, setReconciliationRequired] =
    useState<PipelineDraftReconciliation | null>(null);
  const reconciliationRequiredRef = useRef<PipelineDraftReconciliation | null>(
    null,
  );
  const [reconciliationMode, setReconciliationMode] = useState<
    'check' | 'reload' | null
  >(null);
  const reconciliationModeRef = useRef<typeof reconciliationMode>(null);
  const reconciling = reconciliationMode !== null;
  const [reconciliationError, setReconciliationError] = useState<string | null>(
    null,
  );
  const targetEpochRef = useRef(0);
  const lastSaveErrorRef = useRef<string | null>(null);
  const lastSaveError = useCallback(
    (): string | null => lastSaveErrorRef.current,
    [],
  );
  const failSave = useCallback((message: string): void => {
    lastSaveErrorRef.current = message;
    setError(message);
  }, []);
  const [selection, setSelection] = useState<Selection>({ type: 'none' });
  const [activePanel, setActivePanel] = useState<ActivePanel>('steps');
  // Every pipeline opens in the Designer (CAN-4224 phase 05).
  const [mainView, setMainView] = useState<MainView>('designer');

  // History for undo/redo
  const pastRef = useRef<Pipeline[]>([]);
  const futureRef = useRef<Pipeline[]>([]);
  const [historyRevision, setHistoryRevision] = useState(0);
  const draftRevisionRef = useRef(0);
  const getDraftRevision = useCallback(
    (): number => draftRevisionRef.current,
    [],
  );

  // Baseline for dirty tracking (last saved state)
  const baselineRef = useRef<string>('');
  const savedPipelineRef = useRef<Pipeline | null>(null);
  const deferredRetitleRef = useRef<readonly string[]>([]);
  // Bumped when a save moves the baseline. A save keeps the same pipeline
  // object, so without it `isDirty` would not recompute.
  const [baselineRevision, setBaselineRevision] = useState(0);

  // Track the persisted ID for newly created pipelines
  const persistedIdRef = useRef<string | undefined>(pipelineId ?? undefined);

  const isReadonly: boolean = pipelineInfo?.readonly ?? false;
  const ownerKey = useWorkspaceContextStore((store) =>
    serializeWorkspaceContext(store.state.context),
  );
  const definitionId = pipelineInfo
    ? pipelineInfo.source === 'user'
      ? pipelineInfo.id
      : undefined
    : !sharedRemoteId && !(cwd && pipelineFilePath) && pipelineSource === 'user'
      ? (pipelineId ?? undefined)
      : undefined;
  const rememberedReconciliation = useSyncExternalStore(
    subscribeWorkflowDraftReconciliation,
    () => findWorkflowDraftReconciliation(ownerKey, draftKey, definitionId),
  );
  const reconciliationRequired =
    rememberedReconciliation?.reconciliation ?? localReconciliation;
  const readRememberedReconciliation = useCallback(
    () =>
      findWorkflowDraftReconciliation(
        selectedOwnerKey(),
        draftKey,
        definitionId,
      ),
    [draftKey, definitionId],
  );

  // Load pipeline on mount
  useEffect(() => {
    let cancelled = false;
    targetEpochRef.current += 1;
    reconciliationRequiredRef.current = null;
    setReconciliationRequired(null);
    setReconciliationError(null);
    reconciliationModeRef.current = null;
    setReconciliationMode(null);

    async function load(): Promise<void> {
      setLoading(true);
      setError(null);

      if (!sharedRemoteId && pipelineId === null) {
        const defaultPipeline: Pipeline = createDefaultPipeline();
        if (!cancelled) {
          setPipeline(defaultPipeline);
          setPipelineInfo(null);
          baselineRef.current = JSON.stringify(defaultPipeline);
          savedPipelineRef.current = null;
          persistedIdRef.current = undefined;
          pastRef.current = [];
          futureRef.current = [];
          setLoading(false);
        }
        return;
      }

      try {
        const startingOwner = selectedOwnerKey();
        const { accountEpoch } = useWorkspaceContextStore.getState();
        // Source dispatch lives in `lib/pipelineDocument` so the editor and the
        // Pipelines-page row Share flow load definitions identically.
        const locator: PipelineDocumentLocator = {
          pipelineId,
          cwd,
          pipelineFilePath,
          pipelineSource,
          sharedRemoteId,
          includeDraftReconciliation: true,
        };
        let ownerSelection = captureWorkflowOwnerSelection();
        let loaded = await loadPipelineDocument(locator);
        while (
          !cancelled &&
          !ownerSelection.isCurrent() &&
          selectedOwnerKey() === startingOwner &&
          useWorkspaceContextStore.getState().accountEpoch === accountEpoch
        ) {
          ownerSelection = captureWorkflowOwnerSelection();
          loaded = await loadPipelineDocument(locator);
        }
        if (cancelled) return;
        if (!ownerSelection.isCurrent()) {
          setPipeline(null);
          setPipelineInfo(null);
          setError('Workspace changed while loading the workflow.');
          setLoading(false);
          return;
        }

        if (loaded.error !== undefined || !loaded.data) {
          setError(loaded.error ?? 'Failed to load workflow');
          setLoading(false);
          return;
        }
        const pipelineData: PipelineData = loaded.data;
        const pending = pipelineData.draftReconciliation;
        if (pending?.reason === 'registry_unavailable') {
          reconciliationRequiredRef.current = pending;
          setReconciliationRequired(pending);
        } else if (pending?.draftKey !== undefined) {
          rememberWorkflowDraftReconciliation(
            pending.draftKey,
            ownerSelection.ownerKey,
            pending,
          );
        }

        const content: Pipeline = { ...pipelineData.content };
        // Normalize: editable pipelines should not carry readonly in their content
        if (!pipelineData.info.readonly) {
          delete content.readonly;
        }

        setPipeline(content);
        setPipelineInfo(pipelineData.info);
        baselineRef.current = JSON.stringify(content);
        savedPipelineRef.current = content;
        persistedIdRef.current = pipelineData.info.id;
        pastRef.current = [];
        futureRef.current = [];
        setLoading(false);
      } catch (err: unknown) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    }

    void load();
    return (): void => {
      cancelled = true;
      targetEpochRef.current += 1;
    };
  }, [
    cwd,
    draftKey,
    pipelineFilePath,
    pipelineId,
    pipelineSource,
    sharedRemoteId,
  ]);

  // Derived: validation
  const validation: ValidationIssue[] = useMemo(
    (): ValidationIssue[] => (pipeline ? getDraftValidation(pipeline) : []),
    [pipeline],
  );

  // Derived: job order
  const safeOrder: SafeJobOrderResult = useMemo(
    (): SafeJobOrderResult =>
      pipeline ? getSafeJobOrder(pipeline) : { order: [] },
    [pipeline],
  );
  const jobOrder: string[] = safeOrder.order;

  // Derived: dirty state
  const isDirty: boolean = useMemo((): boolean => {
    if (!pipeline) return false;
    return JSON.stringify(pipeline) !== baselineRef.current;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- baselineRevision re-reads the ref
  }, [pipeline, baselineRevision]);

  // Derived: can save
  const hasErrors: boolean = validation.some(
    (v: ValidationIssue): boolean => v.type === 'error',
  );
  const canSave: boolean =
    !isReadonly &&
    !hasErrors &&
    isDirty &&
    !saving &&
    !reconciling &&
    reconciliationRequired === null;

  // Push to history before making a change
  const pushHistory = useCallback((current: Pipeline): void => {
    pastRef.current = [...pastRef.current.slice(-(MAX_HISTORY - 1)), current];
    futureRef.current = [];
  }, []);

  // Apply a mutation to the pipeline
  const applyMutation = useCallback(
    (mutator: (p: Pipeline) => Pipeline): void => {
      if (reconciliationModeRef.current === 'reload') return;
      draftRevisionRef.current += 1;
      setPipeline((prev: Pipeline | null): Pipeline | null => {
        if (!prev) return prev;
        pushHistory(prev);
        return mutator(prev);
      });
    },
    [pushHistory],
  );

  // Pipeline field updates
  const updatePipelineField = useCallback(
    (field: keyof Pipeline, value: unknown): void => {
      applyMutation(
        (p: Pipeline): Pipeline => ({
          ...p,
          [field]: value,
        }),
      );
    },
    [applyMutation],
  );

  const updateDefaults = useCallback(
    (defaults: PipelineDefaults): void => {
      applyMutation((p: Pipeline): Pipeline => {
        // Collapse empty run defaults
        const run = defaults.run;
        const hasRun: boolean = Boolean(run?.shell ?? run?.working_directory);
        const cleanDefaults: PipelineDefaults | undefined = hasRun
          ? { run }
          : undefined;
        return { ...p, defaults: cleanDefaults };
      });
    },
    [applyMutation],
  );

  const updateEnv = useCallback(
    (env: Record<string, PipelineScalar>): void => {
      applyMutation(
        (p: Pipeline): Pipeline => ({
          ...p,
          env: Object.keys(env).length > 0 ? env : undefined,
        }),
      );
    },
    [applyMutation],
  );

  // Job CRUD
  const addJob = useCallback((): void => {
    applyMutation((p: Pipeline): Pipeline => {
      const newId: string = createJobId(Object.keys(p.jobs));
      const newJob: Job = { name: newId, steps: [] };
      return { ...p, jobs: { ...p.jobs, [newId]: newJob } };
    });
  }, [applyMutation]);

  const removeJob = useCallback(
    (jobId: string): void => {
      applyMutation((p: Pipeline): Pipeline => {
        const jobs: Record<string, Job> = { ...p.jobs };
        delete jobs[jobId];
        // Clean up needs references to the removed job
        for (const key of Object.keys(jobs)) {
          const job = jobs[key];
          if (typeof job.needs === 'string' && job.needs === jobId) {
            jobs[key] = { ...job, needs: undefined };
          } else if (Array.isArray(job.needs)) {
            const filtered: string[] = job.needs.filter(
              (d: string): boolean => d !== jobId,
            );
            jobs[key] = {
              ...job,
              needs: filtered.length > 0 ? filtered : undefined,
            };
          }
        }
        return { ...p, jobs };
      });
      // Clear selection if we removed the selected job
      setSelection((prev: Selection): Selection => {
        if (prev.type === 'none') return prev;
        if (prev.jobId === jobId) return { type: 'none' };
        return prev;
      });
    },
    [applyMutation],
  );

  const updateJob = useCallback(
    (jobId: string, patch: Partial<Job>): void => {
      applyMutation((p: Pipeline): Pipeline => {
        const job = p.jobs[jobId];
        if (!job) return p;
        return {
          ...p,
          jobs: { ...p.jobs, [jobId]: { ...job, ...patch } },
        };
      });
    },
    [applyMutation],
  );

  const renameJob = useCallback(
    (oldJobId: string, newJobId: string): void => {
      if (oldJobId === newJobId) return;
      applyMutation(
        (p: Pipeline): Pipeline => renameJobIdHelper(p, oldJobId, newJobId),
      );
      // Update selection to follow the renamed job
      setSelection((prev: Selection): Selection => {
        if (prev.type === 'none') return prev;
        if (prev.jobId === oldJobId) {
          return { ...prev, jobId: newJobId };
        }
        return prev;
      });
    },
    [applyMutation],
  );

  // Step CRUD
  const addStep = useCallback(
    (jobId: string): void => {
      applyMutation((p: Pipeline): Pipeline => {
        const job = p.jobs[jobId];
        if (!job) return p;
        const existingIds: string[] = job.steps
          .map((s: Step): string | undefined => s.id)
          .filter((id): id is string => id !== undefined);
        const newId: string = createStepId(existingIds);
        const newStep: Step = { ...createDefaultStep(), id: newId };
        return {
          ...p,
          jobs: {
            ...p.jobs,
            [jobId]: { ...job, steps: [...job.steps, newStep] },
          },
        };
      });
    },
    [applyMutation],
  );

  const removeStep = useCallback(
    (jobId: string, stepIndex: number): void => {
      applyMutation((p: Pipeline): Pipeline => {
        const job = p.jobs[jobId];
        if (!job) return p;
        const steps: Step[] = job.steps.filter(
          (_: Step, i: number): boolean => i !== stepIndex,
        );
        return {
          ...p,
          jobs: { ...p.jobs, [jobId]: { ...job, steps } },
        };
      });
      // Adjust selection
      setSelection((prev: Selection): Selection => {
        if (prev.type !== 'step') return prev;
        if (prev.jobId !== jobId) return prev;
        if (prev.stepIndex === stepIndex) return { type: 'job', jobId };
        if (prev.stepIndex > stepIndex) {
          return { ...prev, stepIndex: prev.stepIndex - 1 };
        }
        return prev;
      });
    },
    [applyMutation],
  );

  const updateStep = useCallback(
    (jobId: string, stepIndex: number, step: Step): void => {
      applyMutation((p: Pipeline): Pipeline => {
        const job = p.jobs[jobId];
        if (!job) return p;
        const steps: Step[] = [...job.steps];
        steps[stepIndex] = step;
        return {
          ...p,
          jobs: { ...p.jobs, [jobId]: { ...job, steps } },
        };
      });
    },
    [applyMutation],
  );

  const reorderSteps = useCallback(
    (jobId: string, fromIndex: number, toIndex: number): void => {
      if (fromIndex === toIndex) return;
      applyMutation((p: Pipeline): Pipeline => {
        const job = p.jobs[jobId];
        if (!job) return p;
        const steps: Step[] = [...job.steps];
        const [moved] = steps.splice(fromIndex, 1);
        steps.splice(toIndex, 0, moved);
        return {
          ...p,
          jobs: { ...p.jobs, [jobId]: { ...job, steps } },
        };
      });
      // Update selection to follow the moved step
      setSelection((prev: Selection): Selection => {
        if (prev.type !== 'step' || prev.jobId !== jobId) return prev;
        if (prev.stepIndex === fromIndex) {
          return { ...prev, stepIndex: toIndex };
        }
        return prev;
      });
    },
    [applyMutation],
  );

  const moveStepBetweenJobs = useCallback(
    (
      fromJobId: string,
      fromIndex: number,
      toJobId: string,
      toIndex: number,
    ): void => {
      applyMutation((p: Pipeline): Pipeline => {
        const fromJob = p.jobs[fromJobId];
        const toJob = p.jobs[toJobId];
        if (!fromJob || !toJob) return p;

        const fromSteps: Step[] = [...fromJob.steps];
        const [moved] = fromSteps.splice(fromIndex, 1);
        const toSteps: Step[] = [...toJob.steps];
        toSteps.splice(toIndex, 0, moved);

        return {
          ...p,
          jobs: {
            ...p.jobs,
            [fromJobId]: { ...fromJob, steps: fromSteps },
            [toJobId]: { ...toJob, steps: toSteps },
          },
        };
      });
      // Update selection to the new location
      setSelection({
        type: 'step',
        jobId: toJobId,
        stepIndex: toIndex,
      });
    },
    [applyMutation],
  );

  // Replace entire pipeline (used by raw YAML view)
  const replaceEntirePipeline = useCallback(
    (newPipeline: Pipeline): void => {
      if (reconciliationModeRef.current === 'reload') return;
      applyMutation((): Pipeline => newPipeline);
    },
    [applyMutation],
  );

  // Undo/Redo
  const canUndo: boolean = pastRef.current.length > 0;
  const canRedo: boolean = futureRef.current.length > 0;

  const undo = useCallback((): void => {
    if (reconciliationModeRef.current === 'reload') return;
    draftRevisionRef.current += 1;
    setPipeline((current: Pipeline | null): Pipeline | null => {
      if (!current || pastRef.current.length === 0) return current;
      const prev = pastRef.current[pastRef.current.length - 1];
      pastRef.current = pastRef.current.slice(0, -1);
      futureRef.current = [...futureRef.current, current];
      return prev;
    });
    setHistoryRevision((revision: number): number => revision + 1);
  }, []);

  const redo = useCallback((): void => {
    if (reconciliationModeRef.current === 'reload') return;
    draftRevisionRef.current += 1;
    setPipeline((current: Pipeline | null): Pipeline | null => {
      if (!current || futureRef.current.length === 0) return current;
      const next = futureRef.current[futureRef.current.length - 1];
      futureRef.current = futureRef.current.slice(0, -1);
      pastRef.current = [...pastRef.current, current];
      return next;
    });
    setHistoryRevision((revision: number): number => revision + 1);
  }, []);

  // CAN-5782: a save refused because of the workflow's schedules, and the
  // person's confirmation the next save carries.
  const scheduleRefusalRef = useRef<
    | {
        kind: 'blocked' | 'needs_confirmation';
        message: string;
        scheduleIds?: readonly string[];
      }
    | undefined
  >(undefined);
  const pendingScheduleInputsRef = useRef<Record<
    string,
    Record<string, string>
  > | null>(null);
  const setPendingScheduleInputs = useCallback(
    (inputs: Record<string, Record<string, string>> | null): void => {
      pendingScheduleInputsRef.current = inputs;
    },
    [],
  );
  const scheduleRefusal = useCallback(
    ():
      | {
          kind: 'blocked' | 'needs_confirmation';
          message: string;
          scheduleIds?: readonly string[];
        }
      | undefined => scheduleRefusalRef.current,
    [],
  );
  const clearScheduleRefusal = useCallback((): void => {
    scheduleRefusalRef.current = undefined;
  }, []);
  const discardChanges = useCallback(
    (baseline: Pipeline, info?: PipelineInfo): Pipeline => {
      draftRevisionRef.current += 1;
      // Step setup drafts are keyed by step object. Restoring fresh objects
      // keeps a parked draft from attaching to a restored step.
      const restored = {
        ...baseline,
        jobs: Object.fromEntries(
          Object.entries(baseline.jobs).map(([id, job]) => [
            id,
            { ...job, steps: job.steps.map((step) => ({ ...step })) },
          ]),
        ),
      };
      if (info !== undefined) {
        if (!info.readonly) delete restored.readonly;
        baselineRef.current = JSON.stringify(restored);
        savedPipelineRef.current = restored;
        persistedIdRef.current = info.id;
        setPipelineInfo(info);
        setSelection({ type: 'none' });
      }
      setPipeline(restored);
      pastRef.current = [];
      futureRef.current = [];
      deferredRetitleRef.current = [];
      lastSaveErrorRef.current = null;
      setError(null);
      clearScheduleRefusal();
      return restored;
    },
    [clearScheduleRefusal],
  );
  const hasReconciliationRequired = useCallback(
    (): boolean =>
      reconciliationRequiredRef.current !== null ||
      readRememberedReconciliation() !== null,
    [readRememberedReconciliation],
  );

  const isReloading = useCallback(
    (): boolean => reconciliationModeRef.current === 'reload',
    [],
  );

  const latchReconciliation = useCallback(
    (reconciliation: PipelinePromotedReconciliation): void => {
      const pendingDraftKey = reconciliation.draftKey ?? draftKey;
      if (pendingDraftKey !== undefined) {
        rememberWorkflowDraftReconciliation(
          pendingDraftKey,
          selectedOwnerKey(),
          reconciliation,
        );
      } else {
        reconciliationRequiredRef.current = reconciliation;
        setReconciliationRequired(reconciliation);
      }
      setReconciliationError(null);
      lastSaveErrorRef.current = WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE;
      setError(null);
    },
    [draftKey],
  );

  const reloadReconciled =
    useCallback(async (): Promise<PipelineInfo | null> => {
      const remembered = readRememberedReconciliation();
      const pending =
        remembered?.reconciliation ?? reconciliationRequiredRef.current;
      if (
        !pending ||
        reconciliationModeRef.current !== null ||
        savingRef.current
      )
        return null;
      const epoch = targetEpochRef.current;
      const ownerSelection = captureWorkflowOwnerSelection();
      reconciliationModeRef.current =
        pending.reason === 'registry_unavailable' ? 'check' : 'reload';
      setReconciliationMode(reconciliationModeRef.current);
      setReconciliationError(null);
      try {
        const loaded = await loadPipelineDocument({
          pipelineId: pending.id,
          pipelineSource: 'user',
          includeDraftReconciliation: true,
        });
        if (epoch !== targetEpochRef.current || !ownerSelection.isCurrent())
          return null;
        if (loaded.error !== undefined || !loaded.data) {
          setReconciliationError(
            loaded.error ?? 'Could not reload the saved workflow.',
          );
          return null;
        }
        const liveRevision = loaded.data.info.revision ?? 0;
        const checked = loaded.data.draftReconciliation;
        if (checked?.reason === 'registry_unavailable') {
          setReconciliationError(
            'Could not verify the saved workflow. Try again.',
          );
          return null;
        }
        if (pending.reason === 'registry_unavailable') {
          // Checking availability leaves the editor's buffers intact. An
          // actual conflict or newer revision still needs an explicit reload.
          const loadedRevision = pipelineInfo?.revision ?? 0;
          const next: PipelineDraftReconciliation | null =
            checked ??
            (liveRevision !== loadedRevision
              ? {
                  id: pending.id,
                  kind: 'upsert',
                  reason: 'revision_conflict',
                  baseRevision: loadedRevision,
                  latestRevision: liveRevision,
                  reconciliationRequired: true,
                }
              : null);
          reconciliationRequiredRef.current = next;
          setReconciliationRequired(next);
          lastSaveErrorRef.current = null;
          const assistant = usePipelineAssistantScopeStore.getState();
          if (assistant.scopeId === null) assistant.requestRetry();
          return null;
        }
        const pendingDraftKey =
          checked?.draftKey ??
          pending.draftKey ??
          remembered?.draftKey ??
          draftKey;
        if (checked !== undefined || pendingDraftKey !== undefined) {
          const pipelineEditorApi = window.api?.pipelineEditor;
          if (
            pendingDraftKey === undefined ||
            !pipelineEditorApi?.acknowledgeWorkflowDraftReconciliation
          ) {
            setReconciliationError(
              'Could not acknowledge workflow reconciliation.',
            );
            return null;
          }
          await pipelineEditorApi.acknowledgeWorkflowDraftReconciliation({
            draftKey: pendingDraftKey,
            definitionId: pending.id,
            reconciledRevision: liveRevision,
          });
          acknowledgeRememberedWorkflowDraftReconciliation(
            pendingDraftKey,
            ownerSelection.ownerKey,
            pending,
          );
          if (epoch !== targetEpochRef.current || !ownerSelection.isCurrent())
            return null;
        }
        const content: Pipeline = { ...loaded.data.content };
        if (!loaded.data.info.readonly) {
          delete content.readonly;
        }
        reconciliationRequiredRef.current = null;
        setReconciliationRequired(null);
        setReconciliationError(null);
        setError(null);
        lastSaveErrorRef.current = null;
        setPipeline(content);
        setPipelineInfo(loaded.data.info);
        persistedIdRef.current = loaded.data.info.id;
        baselineRef.current = JSON.stringify(content);
        savedPipelineRef.current = content;
        deferredRetitleRef.current = [];
        setBaselineRevision((revision) => revision + 1);
        pastRef.current = [];
        futureRef.current = [];
        return loaded.data.info;
      } catch (err: unknown) {
        const failure = toAppError(err);
        if (epoch === targetEpochRef.current) {
          setReconciliationError(
            failure?.detail.message.trim() ||
              (err instanceof Error ? err.message : String(err)),
          );
        }
        return null;
      } finally {
        if (epoch === targetEpochRef.current) {
          reconciliationModeRef.current = null;
          setReconciliationMode(null);
        }
      }
    }, [draftKey, pipelineInfo?.revision, readRememberedReconciliation]);

  const holdSave = useCallback(
    (operation: 'save' | 'discard' = 'save'): (() => void) | null => {
      const ownerKey = selectedOwnerKey();
      const lockKey =
        draftKey === undefined
          ? undefined
          : JSON.stringify([ownerKey, draftKey]);
      if (
        savingRef.current ||
        reconciliationModeRef.current !== null ||
        (lockKey !== undefined && heldWorkflowDrafts.has(lockKey)) ||
        (operation === 'save' && hasReconciliationRequired())
      )
        return null;

      if (
        operation === 'save' &&
        draftKey !== undefined &&
        persistedIdRef.current === undefined
      ) {
        const target = resolvePromotedWorkflowDraftTarget(
          { kind: 'pipeline', pipelineId: null, draftKey },
          ownerKey,
        );
        if (target.kind === 'pipeline' && target.pipelineId !== null) {
          lastSaveErrorRef.current = WORKFLOW_DRAFT_ALREADY_SAVED_MESSAGE;
          return null;
        }
      }

      if (lockKey !== undefined) heldWorkflowDrafts.add(lockKey);
      savingRef.current = true;
      lastSaveErrorRef.current = null;
      setSaving(true);
      let held = true;
      return (): void => {
        if (!held) return;
        held = false;
        if (lockKey !== undefined) heldWorkflowDrafts.delete(lockKey);
        savingRef.current = false;
        setSaving(false);
      };
    },
    [draftKey, hasReconciliationRequired],
  );

  const save = useCallback(
    async (
      pipelineOverride?: Pipeline,
      options?: PipelineSaveOptions,
    ): Promise<PipelineInfo | null> => {
      if (hasReconciliationRequired()) {
        lastSaveErrorRef.current = WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE;
        return null;
      }
      const pipelineToSave = pipelineOverride ?? pipeline;
      if (!pipelineToSave || isReadonly) return null;
      const release = holdSave();
      if (release === null) return null;
      const draftRevision = draftRevisionRef.current;
      try {
        // Shared pipeline path: serialize the in-memory pipeline back to YAML
        // (wrapped as `{ pipeline }` to mirror the canonical document shape)
        // and round-trip via `updateShared`. The handler is the source of
        // truth for the remote response — we apply it back into the editor
        // so the displayed metadata (`updatedAt`, `canUpdate`) stays in sync.
        if (sharedRemoteId) {
          const rawPipeline = yaml.dump(
            { pipeline: pipelineToSave },
            { lineWidth: 120, noRefs: true },
          );
          const result = await window.pipelines.updateShared({
            remoteId: sharedRemoteId,
            rawPipeline,
          });
          if (!result.success || !result.data) {
            failSave(result.error ?? 'Failed to save workflow');
            return null;
          }
          const updated = sharedDetailToPipelineData(result.data);
          setError(null);
          setPipeline(pipelineToSave);
          setPipelineInfo(updated.info);
          persistedIdRef.current = updated.info.id;
          baselineRef.current = JSON.stringify(pipelineToSave);
          savedPipelineRef.current = pipelineToSave;
          setBaselineRevision((revision) => revision + 1);
          pastRef.current = [];
          futureRef.current = [];
          return updated.info;
        }

        // The revision this editor loaded: a save after another writer's
        // edit is refused as a conflict instead of overwriting it.
        const stored =
          persistedIdRef.current && pipelineInfo?.source === 'user';
        const expectedRevision = stored
          ? (pipelineInfo.revision ?? 0)
          : undefined;
        // A renamed Orchestrator workflow's new entries take its new name.
        const toStore = stored
          ? retitleChatAutomationEntry(pipelineToSave, [
              pipelineInfo.name,
              ...deferredRetitleRef.current,
            ])
          : pipelineToSave;
        const confirmAgentSchedulesStop = options?.confirmAgentSchedulesStop;
        scheduleRefusalRef.current = undefined;
        const agentRequestedSave =
          options?.agentPipelineId !== undefined &&
          options.agentPipelineId === persistedIdRef.current;
        const ownerSelection = captureWorkflowOwnerSelection();
        const saveOwnerKey = ownerSelection.ownerKey;
        let selectionRevision = ownerSelection.revision;
        // CAN-8244 phase 02b: ensure the owner-matched draft scope is
        // registered before forwarding `draftKey`, so retries recover cleanly
        // after a transient initial scope registration failure while keeping
        // the same draft key and current edits.
        if (
          draftKey !== undefined &&
          window.api?.pipelineEditor?.resolveWorkflowChatScope !== undefined
        ) {
          const resolved =
            await window.api.pipelineEditor.resolveWorkflowChatScope({
              locator: { kind: 'draft', draftKey },
              expectedOwner: saveOwnerKey,
            });
          selectionRevision = resolved.selectionRevision ?? selectionRevision;
          if (!ownerSelection.isCurrent()) {
            failSave('Workspace changed while saving.');
            return null;
          }
          if (usePipelineAssistantScopeStore.getState().scopeId === null) {
            usePipelineAssistantScopeStore.getState().requestRetry();
          }
        }
        const result = await window.pipelines.save({
          id: persistedIdRef.current,
          ...(draftKey !== undefined
            ? {
                draftKey,
                expectedDraftSelection: {
                  owner: saveOwnerKey,
                  revision: selectionRevision,
                },
              }
            : {}),
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          name: toStore.name,
          description: toStore.description ?? '',
          icon: toStore.icon ?? '',
          content: toStore,
          ...(confirmAgentSchedulesStop
            ? { confirmAgentSchedulesStop: [...confirmAgentSchedulesStop] }
            : {}),
          ...(pendingScheduleInputsRef.current
            ? { pendingScheduleInputs: pendingScheduleInputsRef.current }
            : {}),
          ...(agentRequestedSave ? { agentRequestedSave: true } : {}),
        });

        if (!result.success) {
          if (result.promotedPipeline?.reconciliationRequired) {
            const pendingDraftKey =
              result.promotedPipeline.draftKey ?? draftKey;
            if (pendingDraftKey !== undefined) {
              rememberWorkflowDraftReconciliation(
                pendingDraftKey,
                saveOwnerKey,
                result.promotedPipeline,
              );
            }
            if (!ownerSelection.isCurrent()) return null;
            if (pendingDraftKey === undefined) {
              reconciliationRequiredRef.current = result.promotedPipeline;
              setReconciliationRequired(result.promotedPipeline);
            }
            setReconciliationError(null);
            lastSaveErrorRef.current =
              result.error ?? WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE;
            setError(null);
            return null;
          }
          if (!ownerSelection.isCurrent()) return null;
          scheduleRefusalRef.current = result.scheduleRefusal
            ? {
                kind: result.scheduleRefusal,
                message: result.error ?? 'Failed to save workflow',
                ...(result.stoppingScheduleIds
                  ? { scheduleIds: result.stoppingScheduleIds }
                  : {}),
              }
            : undefined;
          failSave(result.error ?? 'Failed to save workflow');
          return null;
        }

        if (draftKey !== undefined && result.data?.source === 'user') {
          recordPromotedWorkflowDraft(
            draftKey,
            { kind: 'pipeline', pipelineId: result.data.id, source: 'user' },
            saveOwnerKey,
          );
        }
        if (!ownerSelection.isCurrent()) return null;
        const editedWhileSaving = draftRevisionRef.current !== draftRevision;
        setError(null);
        if (!editedWhileSaving) setPipeline(toStore);
        if (result.data) {
          setPipelineInfo(result.data);
          persistedIdRef.current = result.data.id;
        }

        baselineRef.current = JSON.stringify(toStore);
        savedPipelineRef.current = toStore;
        deferredRetitleRef.current =
          editedWhileSaving && stored && pipelineInfo.name !== toStore.name
            ? [...deferredRetitleRef.current, pipelineInfo.name]
            : [];
        setBaselineRevision((revision) => revision + 1);
        pastRef.current = [];
        futureRef.current = [];
        return result.data ?? pipelineInfo;
      } catch (err: unknown) {
        failSave(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        release();
      }
    },
    [
      draftKey,
      failSave,
      hasReconciliationRequired,
      holdSave,
      isReadonly,
      pipeline,
      pipelineInfo,
      sharedRemoteId,
    ],
  );

  const adoptSaved = useCallback(
    (savedPipeline: Pipeline, info: PipelineInfo, shown?: Pipeline): void => {
      draftRevisionRef.current += 1;
      setError(null);
      // Set directly, never as an edit, so Undo can't bring back the draft
      // it replaces.
      if (shown !== undefined) setPipeline(shown);
      setPipelineInfo(info);
      persistedIdRef.current = info.id;
      baselineRef.current = JSON.stringify(savedPipeline);
      savedPipelineRef.current = savedPipeline;
      deferredRetitleRef.current = [];
      setBaselineRevision((revision) => revision + 1);
      pastRef.current = [];
      futureRef.current = [];
    },
    [],
  );

  const getSavedPipeline = useCallback(
    (): Pipeline | null => savedPipelineRef.current,
    [],
  );

  const deferRetitleFrom = useCallback(
    (previousNames: readonly string[]): void => {
      deferredRetitleRef.current = previousNames;
    },
    [],
  );
  const retitleFromNames = useCallback(
    (): readonly string[] => [
      ...(pipelineInfo ? [pipelineInfo.name] : []),
      ...deferredRetitleRef.current,
    ],
    [pipelineInfo],
  );

  return {
    pipeline,
    pipelineInfo,
    loading,
    error,
    readonly: isReadonly,

    jobOrder,
    validation,
    canSave,

    selection,
    setSelection,

    activePanel,
    setActivePanel,
    mainView,
    setMainView,

    updatePipelineField,
    updateDefaults,
    updateEnv,

    addJob,
    removeJob,
    updateJob,
    renameJob,

    addStep,
    removeStep,
    updateStep,
    reorderSteps,
    moveStepBetweenJobs,

    replaceEntirePipeline,
    getDraftRevision,
    discardChanges,

    canUndo,
    canRedo,
    undo,
    redo,
    historyRevision,

    isDirty,
    saving,
    save,
    scheduleRefusal,
    clearScheduleRefusal,
    lastSaveError,
    setPendingScheduleInputs,
    adoptSaved,
    getSavedPipeline,
    deferRetitleFrom,
    retitleFromNames,
    holdSave,
    reconciliationRequired,
    hasReconciliationRequired,
    isReloading,
    reconciling,
    reloading: reconciliationMode === 'reload',
    reconciliationError,
    latchReconciliation,
    reloadReconciled,
  };
}
