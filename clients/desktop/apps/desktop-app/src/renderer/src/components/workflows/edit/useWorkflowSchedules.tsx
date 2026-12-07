import { DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS } from '@canopy/ui-shared/components';
/**
 * A workflow page's schedules (CAN-5782): the automation records that run its
 * pipeline on a time, edited on its Trigger tab. Each is a draft of its
 * stored `worktree_pipeline` action (phase 03's drafts), so a save never
 * regenerates the steps; main enforces who may add, remove or edit one
 * (phase 04).
 */
import {
  initializeInputValues,
  resolvePipelineTriggerInputs,
} from '@/lib/pipelineTriggerInputs';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  Pipeline,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import { getTriggerInputDefs } from '@canopy/execution-engine/types/pipeline';
import {
  inferPipelineInputPickers,
  renderedInputPicker,
} from '@canopy/execution-engine/pipelines/input-pickers';
import {
  SCHEDULE_BOT_GROUP_MESSAGE,
  scheduleBotGroupConflict,
} from '@canopy/desktop-shared/lib/schedule-bot-group';
import { workflowBotInputs } from '@canopy/desktop-shared/lib/shared-workflow-inputs';
import {
  WORKFLOW_SCHEDULE_STOP_TEXT,
  workflowScheduleAgentNotice,
  workflowScheduleStop,
} from '@canopy/desktop-shared/lib/workflow-schedule-destination';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  AutomationCloudDestinationCandidate,
  AutomationScheduleMoveRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { CloudModelPreflightResult } from '@canopy/protocol/canopy-core';
import { CloudModelReplacementDialog } from '@canopy/ui-app';
import type {
  PipelineExecutionScope,
  PipelineWorkflowPageInfo,
} from '@canopy/protocol/pipelines';
import {
  ScheduleRunOnField,
  type PipelineTriggerScheduleRow,
  type PipelineTriggerSchedules,
  type UnsavedChangesSaveResult,
} from '@canopy/ui-app/workflows';
import { SHARED_ARTIFACT_COPY } from '@canopy/ui-app/shared-artifacts';
import { Button, Notice, NoticeButton } from '@canopy/ui-shared/components';
import { automationTrigger } from '@/lib/workflows/library-projection';
import { workflowScheduleDiscardSnapshot } from '@canopy/desktop-shared/lib/stored-automation-activity';
import { storedAutomationActivity } from '@/lib/workflows/stored-automation-activity';
import {
  automationSnapshotRequestRevision,
  useAutomationsStore,
} from '@/stores/automationsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { ActivityFormBody } from '../../automations/form/ActivityFormBody';
import { ScheduleDestinationFields } from './ScheduleDestinationFields';
import {
  ScheduleInputFields,
  type ScheduleBotInput,
  type ScheduleProjectInput,
} from './ScheduleInputFields';
import {
  inputDefaultText,
  scheduleInputTrigger,
  scheduleRequiredInputs,
} from './scheduleInputs';
import { usePipelineCloudRuns } from '../../activity/pipelineRunOn';
import {
  activityToFormState,
  buildAutomationMutationRequest,
  findModelAliasBlock,
  type FormState,
  type ModelAliasBlock,
} from '../../automations/form/automationFormState';
import { derivePipelinePreferenceLocator } from '@/lib/pipelinePluginCollections';
import type { AutomationsPageBodyApi } from '../../pages/AutomationsPage';
import type { PipelinesPageListApi } from '../../pages/PipelinesPage';
import {
  savedScheduleOrder,
  useScheduleDrafts,
  type ScheduleDraft,
  type ScheduleDraftError,
  type ScheduleDraftSource,
} from './useScheduleDrafts';
import { scheduleRunsIn, type ScheduleRunsIn } from '@/lib/scheduleRunsIn';

// A schedule's model alias that can't run (CAN-5782 follow-up). The row has
// no model picker, so the fix is the workflow's default, or setting one in
// its settings when it has none.

export function scheduleInputDefaults(
  pipeline: Pipeline | null,
): Record<string, string> {
  return initializeInputValues(
    resolvePipelineTriggerInputs(pipeline, scheduleInputTrigger(pipeline))
      .inputDefs,
  );
}

function scheduleFormInputs(state: FormState): Record<string, string> {
  return Object.fromEntries(
    state.pipelineInputs
      .filter((row) => row.key.trim().length > 0)
      .map((row) => [row.key.trim(), row.value]),
  );
}

const USE_WORKFLOW_DEFAULT = "Use the workflow's default";

/**
 * The preferences a run uses: this computer's, then the schedule's own, keyed
 * by trimmed alias id as the executor reads them.
 */
function runPreferences(
  ...layers: ReadonlyArray<Readonly<Record<string, unknown>> | undefined>
): Record<string, unknown> {
  // Entries, so every alias id is an own key, `__proto__` included.
  const entries: Array<[string, unknown]> = layers.flatMap((layer) =>
    Object.entries(layer ?? {}).flatMap(
      ([aliasId, preference]): Array<[string, unknown]> => {
        const id = aliasId.trim();
        return id === '' ? [] : [[id, preference]];
      },
    ),
  );
  return Object.fromEntries(entries);
}

/** What a schedule row says about a blocked model alias, and its fix. */
function scheduleModelAliasError(block: ModelAliasBlock): {
  message: string;
  resetAliasId?: string;
} {
  const label = block.alias.name || block.alias.id;
  const setDefault = `Set a default for the ${label} model alias in this workflow's settings.`;
  if (block.kind === 'unconfigured') return { message: setDefault };
  const unusable = `This schedule's ${label} model choice can't be used.`;
  return block.alias.defaults
    ? { message: unusable, resetAliasId: block.alias.id }
    : { message: `${unusable} ${setDefault}` };
}

/** The model aliases a schedule of `ran` resolves, by trimmed ID. */
function runAliases(
  ran: Pipeline | null | undefined,
): NonNullable<Pipeline['model_aliases']> {
  return (ran?.model_aliases ?? []).flatMap((alias) => {
    const id = alias.id.trim();
    return id === '' ? [] : [{ ...alias, id }];
  });
}

/** The plugin collections `ran` declares, by trimmed ID. */
function runCollectionIds(ran: Pipeline | null | undefined): Set<string> {
  return new Set(
    (ran?.plugin_collections ?? []).map((collection) => collection.id.trim()),
  );
}

// CAN-8149: which one the agent wrote, from what a run of it keeps now.
const AGENT_ORIGIN_NOTICE = {
  workflow:
    "An agent created this workflow. Its runs keep the agent's restrictions.",
  schedule:
    "An agent created this schedule. Its runs keep the agent's restrictions.",
} as const;

const AGENT_ORIGIN_SAVE_FIRST =
  'Save your changes, then duplicate the workflow to run it as yours.';
const NEW_SCHEDULE = 'New schedule';
const MOVED_SCHEDULE = 'Moved schedule';
const MOVED_SCHEDULE_KEY_PREFIX = 'moved-schedule-';
const MOVED_SCHEDULE_DRAFT_NOTICE =
  'This schedule moved out of this workflow. Copy any edits you want to keep, then remove this draft.';
const RECOVERED_SCHEDULE_KEY_PREFIX = 'recovered-schedule-';
const DELETED_SCHEDULE_DRAFT_NOTICE =
  'This schedule was deleted while it was being saved. Save your edits to create a new schedule.';
// The Run on field (CAN-6917). Copy beside the strings: these are this
// surface's reasons, not a UX writing rule.
const RUN_ON_SAVE_FIRST = 'Save this schedule before choosing where it runs.';
const RUN_ON_ORCHESTRATOR = 'Orchestrator workflows stay on this computer.';
/** Shown in a cloud schedule's row, beside when it runs. */
const RUNS_IN_CLOUD = 'Cloud';

/** A move of one schedule, as the Run on field shows it. */
interface ScheduleMove {
  readonly busy: boolean;
  readonly error: string | null;
  /** The move asked where in the cloud it runs. */
  readonly place?: {
    readonly message: string;
    readonly candidates: readonly AutomationCloudDestinationCandidate[];
    readonly value: string | null;
  };
  /** The move asked for cloud models for steps the cloud can't run. */
  readonly models?: CloudModelPreflightResult;
}

/**
 * A converted Orchestrator workflow stays on this computer (CAN-6917), as
 * main's ownsOrchestratorPromptPipeline decides; main refuses it either way.
 */
function isOrchestratorSchedule(activity: ScheduledActivity): boolean {
  // The stored action: a chat-editable owner shows its chat action instead.
  const { action } = storedAutomationActivity(activity);
  return (
    action.type === 'worktree_pipeline' &&
    action.inputs?.bot_id !== undefined &&
    action.inputs.chat_id === undefined &&
    activity.ownedPipeline !== undefined
  );
}
const SAVING_SCHEDULE = 'Saving this schedule…';
/** Weekdays at 9:00 AM, the schedule a new one starts with. */
const NEW_SCHEDULE_CRON = '0 9 * * 1-5';

/** The form a new schedule starts with, from another one's values. */
function newScheduleState(
  info: PipelineInfo,
  from: ScheduledActivity | undefined,
  workflowPage: PipelineWorkflowPageInfo | undefined,
  name: string,
  defaults: Readonly<Record<string, string>>,
): FormState {
  const scheduleName = name.trim() || info.name;
  if (from !== undefined) {
    // A copy of the first schedule, as the person's own new record.
    return {
      ...activityToFormState(storedAutomationActivity(from)),
      name: scheduleName,
      mode: 'create',
      id: undefined,
      installed: false,
      enabled: true,
      pipelineDependencies: undefined,
    };
  }
  const values = workflowPage?.lastScheduleValues;
  // Without kept values, the declared input defaults.
  const inputs =
    values?.inputs ??
    (Object.keys(defaults).length > 0 ? { ...defaults } : undefined);
  // A project-bound schedule keeps its project. Otherwise it runs with no
  // project when the workflow can; one that can't waits for its project.
  const runsWithoutProject = (info.scopes ?? ['global']).includes('global');
  const target =
    values?.target ??
    (values?.workspaceId !== undefined || !runsWithoutProject
      ? undefined
      : { kind: 'global' as const });
  const activity: ScheduledActivity = {
    version: 1,
    id: 'new-schedule',
    name: scheduleName,
    enabled: true,
    schedule: {
      kind: 'cron',
      expression: NEW_SCHEDULE_CRON,
      timezone: 'local',
    },
    action: {
      type: 'worktree_pipeline',
      ...(target !== undefined ? { target } : {}),
      ...(values?.workspaceId !== undefined
        ? { workspaceId: values.workspaceId }
        : {}),
      ...(values?.repoId !== undefined ? { repoId: values.repoId } : {}),
      pipelineId: info.id,
      pipelineSource: 'user',
      pipelineName: scheduleName,
      ...(inputs ? { inputs } : {}),
      ...(values?.modelAliasPreferences
        ? { modelAliasPreferences: values.modelAliasPreferences }
        : {}),
      ...(values?.pluginCollectionPreferences
        ? { pluginCollectionPreferences: values.pluginCollectionPreferences }
        : {}),
    },
    createdAt: '',
    updatedAt: '',
    failureCount: 0,
  };
  return { ...activityToFormState(activity), mode: 'create', id: undefined };
}

export interface WorkflowSchedulesSaveOptions {
  /**
   * The name and pipeline the pipeline save just stored, which a Raw YAML
   * edit sets without the editor having rendered them yet.
   */
  readonly savedName?: string;
  readonly savedPipeline?: Pipeline;
  /**
   * The page's own check, run right before each schedule is written, on the
   * drafts as they are then: a refusal stops the save with it.
   */
  readonly check?: () => UnsavedChangesSaveResult | null;
}

/**
 * What a schedules Save came to. `onSchedule` marks a failure whose message
 * the refused schedule shows itself (CAN-8559), so the page doesn't repeat it.
 */
export type WorkflowSchedulesSaveResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message?: string;
      readonly onSchedule?: true;
    };

export interface WorkflowSchedulesApi {
  /**
   * The pipeline is a user workflow, so it takes schedules: they replace the
   * Automations section. Read-only workflows keep that list.
   */
  readonly schedulable: boolean;
  readonly records: readonly ScheduledActivity[];
  readonly dirty: boolean;
  readonly saving: boolean;
  /** An agent wrote the pipeline and main granted its runs (phase 04). */
  readonly agentGranted: boolean;
  /**
   * Saves each changed schedule; one that fails doesn't stop the others,
   * and the first failure says why, on that schedule.
   */
  readonly saveAll: (
    options?: WorkflowSchedulesSaveOptions,
  ) => Promise<WorkflowSchedulesSaveResult>;
  /**
   * CAN-5782: the inputs, by schedule ID, of each saved schedule Save would
   * write right after the pipeline, which the pipeline save's schedule check
   * reads in place of the stored ones.
   */
  readonly pendingScheduleInputs: (
    /** The definition the save sends, such as a Raw YAML candidate. */
    candidate?: Pipeline | null,
  ) => Promise<Record<string, Record<string, string>>>;
  /**
   * CAN-7401: why Save refuses `candidate` with this workflow's schedules,
   * edited or not: one would run a grouped Bot entry step in a custom Bot.
   * It shows the error on that schedule.
   */
  readonly botGroupRefusal: (
    candidate: Pipeline | null | undefined,
  ) => string | undefined;
  readonly discard: () => void;
  readonly captureDiscardCheck: () => () => boolean;
  readonly triggers: PipelineTriggerSchedules | undefined;
  /**
   * Adds a new schedule row on a workflow page, recurring or once (the
   * Designer's trigger card, CAN-4224); the Trigger tab adds recurring ones.
   */
  readonly addSchedule: (kind: 'schedule' | 'once') => void;
  /**
   * One schedule's form, as the Trigger tab edits it, for the Designer's
   * trigger Setup (CAN-7836 phase 07): its edits go to the same draft and
   * save with the page.
   */
  readonly scheduleForm: (key: string) =>
    | {
        readonly state: FormState;
        readonly saving: boolean;
        readonly change: (next: FormState) => void;
        /** Where it runs, and a cloud schedule's zone once its record loads. */
        readonly runsIn: ScheduleRunsIn;
      }
    | undefined;
  /**
   * The run values of the first schedule, else the ones the workflow kept
   * from its last (phase 08): what the steps' `inputs.*` stand for.
   */
  readonly firstScheduleInputs: Readonly<Record<string, string>> | undefined;
  readonly readSavedSchedule: () => {
    snapshots: ReturnType<typeof workflowScheduleDiscardSnapshot>[];
    inputs: Readonly<Record<string, string>> | undefined;
  };
  /**
   * CAN-7186: the run values of the first schedule as edited, which Save
   * stores, else `firstScheduleInputs`.
   */
  readonly editedFirstScheduleInputs:
    | Readonly<Record<string, string>>
    | undefined;
  /**
   * CAN-7186: the plugin collections each schedule keeps its own
   * preferences for, as edited, by collection id: their runs use those.
   */
  readonly editedCollectionOverrides: ReadonlyMap<string, readonly string[]>;
}

export interface UseWorkflowSchedulesOptions {
  readonly info: PipelineInfo | null;
  /**
   * The workflow-page facts the pipeline list carries (phase 04): the
   * editor's own pipeline info is read from `pipelines:get`, which has none.
   */
  readonly workflowPage: PipelineWorkflowPageInfo | undefined;
  /** The workflow's name as saved, which its schedules take (Decision 6). */
  readonly name: string;
  /** The pipeline as edited, for its inputs and the ones its steps read. */
  readonly pipeline: Pipeline | null;
  /** The Save candidate's input defaults, used only to check Send as. */
  readonly sendAsPipeline: Pipeline | null;
  readonly automations: AutomationsPageBodyApi;
  readonly pipelines: PipelinesPageListApi;
  /** The page's Duplicate (phase 04), which opens the copy. */
  readonly onDuplicateWorkflow?: () => void;
  /**
   * Opens the page's Delete confirmation (CAN-6065): Remove on the last
   * schedule of an installed workflow, which can't stay without it.
   */
  readonly onDeleteWorkflow?: () => void;
  /** The pipeline has unsaved edits, which a Duplicate wouldn't carry. */
  readonly pipelineDirty: boolean;
  /** The schedule an opener asked for, shown expanded (phase 07). */
  readonly focusScheduleId?: string;
  readonly createError?: {
    readonly activityId: string;
    readonly message: string;
  };
  /**
   * Whether the Trigger section, where the schedule rows' forms are, is on
   * screen. The shell keeps a visited section mounted, hidden: a hidden
   * form doesn't scan its cron. Defaults to true.
   */
  readonly triggerShown?: boolean;
}

export function useWorkflowSchedules({
  info,
  workflowPage,
  name,
  pipeline,
  sendAsPipeline,
  automations,
  pipelines,
  onDuplicateWorkflow,
  onDeleteWorkflow,
  pipelineDirty,
  focusScheduleId,
  createError,
  triggerShown = true,
}: UseWorkflowSchedulesOptions): WorkflowSchedulesApi {
  const projects = useProjectsStore((s) => s.projects);
  const pipelineId = info?.source === 'user' ? info.id : undefined;
  const records = useMemo(
    () =>
      pipelineId === undefined
        ? []
        : automations.activities.filter(
            (activity) => activity.workflowSchedule?.pipelineId === pipelineId,
          ),
    [automations.activities, pipelineId],
  );
  // CAN-5782: every user workflow takes schedules, however it was made.
  const schedulable = pipelineId !== undefined;
  // The grant is the pipeline's (CAN-6065), so it holds after its first
  // schedule is removed.
  const agentGranted =
    workflowPage?.agentGranted === true ||
    records.some((record) => record.ownedPipeline?.agentGranted === true);

  // New rows not saved yet, keyed by their own key.
  const [newRows, setNewRows] = useState<readonly ScheduleDraftSource[]>([]);
  const nextKey = useRef(0);
  const rowEditRevisionRef = useRef(0);
  // Transfer edits made during create and any refusal when the saved row arrives.
  const carriedRef = useRef(
    new Map<
      string,
      {
        pending: FormState | undefined;
        refusal: ScheduleDraftError | undefined;
      }
    >(),
  );
  // Discard clears drafts, but a create receipt is saved until the list catches up.
  const createdReceiptsRef = useRef(
    new Map<
      string,
      { activity: ScheduledActivity; requestedThrough: number; key: string }
    >(),
  );
  const appliedSnapshotRevision = useAutomationsStore(
    (store) => store.appliedSnapshotRevision,
  );
  const hydrate = useAutomationsStore((store) => store.hydrate);
  const [awaitingKeys, setAwaitingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [expandedKey, setExpandedKey] = useState<string | null>(
    focusScheduleId ?? null,
  );
  const recoveredSchedule = useCallback(
    (pending: FormState, moved = false): ScheduleDraftSource => {
      nextKey.current += 1;
      const prefix = moved
        ? MOVED_SCHEDULE_KEY_PREFIX
        : RECOVERED_SCHEDULE_KEY_PREFIX;
      return {
        key: `${prefix}${String(nextKey.current)}`,
        activity: null,
        initial: { ...pending, artifactRepublishStored: undefined },
        initialError: {
          message: moved
            ? MOVED_SCHEDULE_DRAFT_NOTICE
            : DELETED_SCHEDULE_DRAFT_NOTICE,
          section: 'trigger',
        },
      };
    },
    [],
  );
  const sources = useMemo(
    (): ScheduleDraftSource[] => [
      ...[
        ...records,
        ...[...createdReceiptsRef.current.values()]
          .filter(({ key }) => awaitingKeys.has(key))
          .map(({ activity }) => activity)
          .filter(
            (activity) => !records.some((record) => record.id === activity.id),
          ),
      ].map((activity): ScheduleDraftSource => {
        const receipt = createdReceiptsRef.current.get(activity.id);
        const newerReceipt =
          receipt !== undefined &&
          savedScheduleOrder(activity, receipt.activity) < 0
            ? receipt
            : undefined;
        const carried = carriedRef.current.get(activity.id);
        const initialError: ScheduleDraftError | undefined =
          carried?.refusal ??
          (createError?.activityId === activity.id
            ? { message: createError.message, section: 'trigger' }
            : undefined);
        return {
          key: activity.id,
          activity: newerReceipt?.activity ?? activity,
          stored: true,
          ...(carried?.pending ? { pending: carried.pending } : {}),
          ...(initialError !== undefined ? { initialError } : {}),
        };
      }),
      ...newRows,
    ],
    // A receipt can arrive while the schedule list still has the same snapshot.
    [awaitingKeys, newRows, records, createError],
  );
  const drafts = useScheduleDrafts({
    sources,
    onCreateDeleted: (key, pending) => {
      const replacement = pending && recoveredSchedule(pending);
      setNewRows((rows) =>
        rows.flatMap((row) =>
          row.key !== key ? [row] : replacement ? [replacement] : [],
        ),
      );
      setExpandedKey((expanded) =>
        expanded === key ? (replacement?.key ?? null) : expanded,
      );
    },
    onCreated: (key, activity, pending, refusal) => {
      const listed = records.find((record) => record.id === activity.id);
      if (listed === undefined || savedScheduleOrder(listed, activity) < 0) {
        createdReceiptsRef.current.set(activity.id, {
          activity,
          requestedThrough: automationSnapshotRequestRevision(),
          key,
        });
        void hydrate();
      }
      if (pending !== undefined || refusal !== undefined)
        carriedRef.current.set(activity.id, { pending, refusal });
      // The row stays, read-only, until its record is listed: until then
      // the page still counts as unsaved and Save can't report its edits
      // as written.
      awaitingRef.current.set(key, {
        id: activity.id,
        pending: pending !== undefined,
      });
      setAwaitingKeys((keys) => new Set(keys).add(key));
    },
  });
  // New rows created whose records aren't listed yet.
  const awaitingRef = useRef(
    new Map<string, { id: string; pending: boolean }>(),
  );
  const isAwaiting = useCallback(
    (key: string): boolean =>
      awaitingRef.current.has(key) || createdReceiptsRef.current.has(key),
    [],
  );
  const { current: currentDrafts } = drafts;
  // Listed records take their carried edits. An authoritative omission
  // leaves those edits in a new draft.
  useEffect(() => {
    const listed = (id: string): boolean =>
      records.some((record) => record.id === id);
    const settled = new Set<string>();
    for (const [
      id,
      { activity, requestedThrough },
    ] of createdReceiptsRef.current) {
      const record = records.find((entry) => entry.id === id);
      if (
        record
          ? savedScheduleOrder(record, activity) >= 0
          : appliedSnapshotRevision > requestedThrough
      ) {
        createdReceiptsRef.current.delete(id);
        settled.add(id);
      }
    }
    const gone = [...awaitingRef.current].filter(
      ([, { id }]) =>
        settled.has(id) || (listed(id) && !createdReceiptsRef.current.has(id)),
    );
    const recovered = new Map<string, ScheduleDraftSource>();
    for (const [key, { id }] of gone) {
      awaitingRef.current.delete(key);
      const savedDraft = currentDrafts().find((draft) => draft.key === id);
      const pending = savedDraft?.dirty
        ? { ...savedDraft.state, mode: 'create' as const, id: undefined }
        : undefined;
      carriedRef.current.delete(id);
      if (!listed(id) && pending) {
        const moved = automations.activities.some(
          (activity) => activity.id === id,
        );
        recovered.set(key, recoveredSchedule(pending, moved));
      }
    }
    if (gone.length === 0) return;
    const goneKeys = new Set(gone.map(([key]) => key));
    setNewRows((rows) =>
      rows.flatMap((row) => {
        const replacement = recovered.get(row.key);
        return replacement ? [replacement] : goneKeys.has(row.key) ? [] : [row];
      }),
    );
    if (recovered.size > 0)
      setExpandedKey((key) => (key ? (recovered.get(key)?.key ?? key) : key));
    setAwaitingKeys((keys) => {
      const next = new Set(keys);
      for (const key of goneKeys) next.delete(key);
      return next;
    });
  }, [
    appliedSnapshotRevision,
    automations.activities,
    awaitingKeys,
    currentDrafts,
    records,
    recoveredSchedule,
  ]);
  // A later open of another schedule on this page expands that one.
  const [focusedId, setFocusedId] = useState(focusScheduleId);
  if (focusScheduleId !== focusedId) {
    setFocusedId(focusScheduleId);
    if (focusScheduleId !== undefined) setExpandedKey(focusScheduleId);
  }
  const [rowError, setRowError] = useState<{
    key: string;
    message: string;
    /** The model alias "Use the workflow's default" resets. */
    resetAliasId?: string;
  } | null>(null);

  const required = useMemo(() => scheduleRequiredInputs(pipeline), [pipeline]);
  // CAN-7401: a saved Bot schedule's owned workflow takes its Bot as an
  // input; its Trigger tab shows the Bot picker for it, never the raw id.
  const ownedChatWorkflow = records.some(
    (record) => record.ownedPipeline !== undefined,
  );
  const botInputs = useMemo(
    () =>
      ownedChatWorkflow
        ? workflowBotInputs(pipeline)
        : new Map<string, ScheduleBotInput>(),
    [ownedChatWorkflow, pipeline],
  );
  const definitions = useMemo(
    () =>
      getTriggerInputDefs(pipeline?.on, scheduleInputTrigger(pipeline)) ?? {},
    [pipeline],
  );
  const declared = useMemo(() => Object.keys(definitions), [definitions]);
  const projectInputs = useMemo(() => {
    const { inputDefs } = resolvePipelineTriggerInputs(
      pipeline,
      scheduleInputTrigger(pipeline),
    );
    const inferred = inferPipelineInputPickers(pipeline);
    const inputs = new Map<string, ScheduleProjectInput>();
    for (const [name, definition] of Object.entries(inputDefs)) {
      if (renderedInputPicker(definition) === 'project') {
        inputs.set(name, { projectKind: inferred[name]?.projectKind });
      }
    }
    return inputs;
  }, [pipeline]);
  // A run resolves a missing input to its declared default.
  const defaults = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(definitions).flatMap(([key, definition]) => {
          const value = inputDefaultText(definition.default);
          return value === undefined ? [] : [[key, value]];
        }),
      ),
    [definitions],
  );

  const missingInput = useCallback(
    (state: FormState): string | undefined => {
      const values = new Map(
        state.pipelineInputs.map((entry) => [entry.key, entry.value]),
      );
      return [...required].find((key) => !values.get(key)?.trim());
    },
    [required],
  );

  // Bumped by Discard, so a save waiting on preferences writes nothing the
  // person discarded.
  const saveGenerationRef = useRef(0);
  // A required input left empty under `candidate`, the definition the save
  // sends, which differs from the loaded one after a Raw YAML edit.
  const missingInputUnder = useCallback(
    (state: FormState, candidate: Pipeline | null | undefined) => {
      if (candidate === undefined || candidate === null)
        return missingInput(state);
      const values = new Map(
        state.pipelineInputs.map((entry) => [entry.key, entry.value]),
      );
      return [...scheduleRequiredInputs(candidate)].find(
        (key) => !values.get(key)?.trim(),
      );
    },
    [missingInput],
  );
  // The model preferences this computer stores for the pipeline, which a
  // run layers under a schedule's own. A failed read checks the schedule's
  // own choices alone.
  const loadMachinePreferences = useCallback(async (): Promise<
    Readonly<Record<string, unknown>>
  > => {
    if (!info) return {};
    try {
      const result = await window.pipelines.loadModelAliasPreferences({
        pipelinePreferenceLocator: derivePipelinePreferenceLocator(info),
      });
      if (result.success && result.data) return result.data.preferences;
      reportClientAppError(
        new Error(result.error ?? 'Model preferences failed to load'),
      );
    } catch (error: unknown) {
      reportClientAppError(error);
    }
    return {};
  }, [info]);
  // Why Save refuses to write this draft for `ran` before it reaches the
  // form's own checks: a required input left empty, or a model alias it
  // can't resolve. The pending inputs and the write loop both ask it, so the
  // check never reads inputs Save won't write (CAN-5782).
  const draftRefusal = useCallback(
    (
      state: FormState,
      ran: Pipeline | null | undefined,
      machine: Readonly<Record<string, unknown>>,
      runsInCloud: boolean,
    ): { message: string; resetAliasId?: string } | undefined => {
      const missing = missingInputUnder(state, ran);
      if (missing !== undefined)
        return { message: `Fill in ${missing} for this schedule.` };
      // A cloud run takes only the workflow's defaults, never these
      // preferences (CAN-6917): its models are checked when it moves.
      const aliases = runAliases(ran);
      if (aliases.length === 0 || runsInCloud) return undefined;
      const block = findModelAliasBlock(
        aliases,
        runPreferences(machine, state.modelAliasPreferences),
        runCollectionIds(ran),
      );
      return block === undefined ? undefined : scheduleModelAliasError(block);
    },
    [missingInputUnder],
  );
  // CAN-7401: Save's one check that no schedule of this workflow would run
  // a grouped Bot entry step in a custom Bot, against the definition it
  // saves. Every schedule counts, edited or not: a Raw YAML edit that adds a
  // group leaves the schedules' drafts clean. A clean draft's form is its
  // stored inputs. Main checks the same rule at the pipeline save and at
  // each schedule write.
  const botGroupRefusal = useCallback(
    (candidate: Pipeline | null | undefined): string | undefined => {
      const ran = candidate ?? pipeline;
      for (const draft of drafts.current()) {
        if (draft.key.startsWith(MOVED_SCHEDULE_KEY_PREFIX)) continue;
        const state = drafts.latest(draft.key);
        if (state === undefined) continue;
        const values = new Map(
          state.pipelineInputs.map((entry) => [entry.key.trim(), entry.value]),
        );
        if (scheduleBotGroupConflict(ran, values) === undefined) continue;
        setRowError({ key: draft.key, message: SCHEDULE_BOT_GROUP_MESSAGE });
        setExpandedKey(draft.key);
        return SCHEDULE_BOT_GROUP_MESSAGE;
      }
      return undefined;
    },
    [drafts, pipeline],
  );
  const pendingScheduleInputs = useCallback(
    async (
      candidate?: Pipeline | null,
    ): Promise<Record<string, Record<string, string>>> => {
      const ran = candidate ?? pipeline;
      const machine =
        runAliases(ran).length > 0 ? await loadMachinePreferences() : {};
      const pending: Record<string, Record<string, string>> = {};
      for (const draft of drafts.current()) {
        if (
          !draft.dirty ||
          draft.activity === null ||
          createdReceiptsRef.current.has(draft.key)
        )
          continue;
        const state = drafts.latest(draft.key);
        // A draft Save won't write (refused above, or a form its write
        // rejects, such as an invalid cron) keeps its stored inputs for the
        // check: they stay what the schedule runs with.
        if (
          state === undefined ||
          draftRefusal(
            state,
            ran,
            machine,
            draft.activity.executionLocation === 'cloud',
          ) !== undefined ||
          !buildAutomationMutationRequest(state).ok
        )
          continue;
        pending[draft.activity.id] = Object.fromEntries(
          state.pipelineInputs
            .filter((entry) => entry.key.trim() !== '')
            .map((entry) => [entry.key.trim(), entry.value]),
        );
      }
      return pending;
    },
    [draftRefusal, drafts, loadMachinePreferences, pipeline],
  );

  const saveAll = useCallback(
    async ({
      savedName,
      savedPipeline,
      check,
    }: WorkflowSchedulesSaveOptions = {}): Promise<WorkflowSchedulesSaveResult> => {
      const scheduleName = savedName ?? name;
      const generation = saveGenerationRef.current;
      const startingKeys = new Set(drafts.current().map((draft) => draft.key));
      setRowError(null);
      // The pipeline the schedules run.
      const ran = savedPipeline ?? pipeline;
      let stored: Readonly<Record<string, unknown>> | undefined;
      const storedPreferences = async (): Promise<
        Readonly<Record<string, unknown>>
      > => {
        stored ??= await loadMachinePreferences();
        return stored;
      };
      // A draft that fails doesn't stop the others: each one the pipeline
      // save's schedule check read is still written (CAN-5782). The first
      // failure is shown on its schedule and returned once the rest are
      // written.
      let firstFailure: WorkflowSchedulesSaveResult | undefined;
      const failed = new Set<string>();
      const fail = (
        key: string,
        result: Extract<UnsavedChangesSaveResult, { ok: false }>,
        rowError?: { message: string; resetAliasId?: string },
      ): void => {
        failed.add(key);
        if (firstFailure !== undefined) return;
        if (rowError) setRowError({ key, ...rowError });
        // The schedule shows `rowError`, or the error its own save left. A
        // schedule removed meanwhile shows nothing, so the page reports it.
        const draft = drafts.current().find((entry) => entry.key === key);
        if (draft === undefined) {
          firstFailure = result;
          return;
        }
        const shown = rowError?.message ?? draft.error?.message;
        firstFailure =
          shown !== undefined && shown === result.message
            ? { ok: false, message: shown, onSchedule: true }
            : result;
        setExpandedKey(key);
      };
      // Read the drafts as they are now, again after each pass: a schedule
      // edited while the pipeline saved is saved too, never skipped.
      for (let pass = 0; pass < 3; pass += 1) {
        const pending = drafts.current().filter(
          (draft) =>
            (draft.dirty || draft.activity === null) &&
            !createdReceiptsRef.current.has(draft.key) &&
            // Recreating a deleted schedule takes a separate Save.
            (!draft.key.startsWith(RECOVERED_SCHEDULE_KEY_PREFIX) ||
              startingKeys.has(draft.key)) &&
            !failed.has(draft.key),
        );
        if (pending.length === 0) break;
        for (const draft of pending) {
          if (draft.key.startsWith(MOVED_SCHEDULE_KEY_PREFIX)) {
            fail(draft.key, {
              ok: false,
              message: MOVED_SCHEDULE_DRAFT_NOTICE,
            });
            continue;
          }
          // A schedule takes the workflow's name; the Trigger tab never edits
          // it, so a draft's copy may predate a rename saved just before.
          // Only the name changes: edits made meanwhile stay.
          if (scheduleName.trim() !== '')
            drafts.setName(draft.key, scheduleName);
          // Loaded first, so the checks below see the draft that is saved.
          const machine =
            runAliases(ran).length > 0 ? await storedPreferences() : {};
          const state = drafts.latest(draft.key);
          if (state === undefined) continue;
          // Where it runs is read now, since another window may have moved it.
          const now = drafts.current().find((entry) => entry.key === draft.key);
          // A saved schedule put back as it was meanwhile has nothing to save.
          if (now?.activity && !now.dirty) continue;
          // Against the definition just saved, as the pipeline save's
          // schedule check judged this draft (CAN-5782).
          const refusal = draftRefusal(
            state,
            ran,
            machine,
            now?.activity?.executionLocation === 'cloud',
          );
          if (refusal !== undefined) {
            fail(draft.key, { ok: false, message: refusal.message }, refusal);
            continue;
          }
          if (saveGenerationRef.current !== generation) return { ok: false };
          const refused = check?.();
          if (refused) return refused;
          if (createdReceiptsRef.current.has(draft.key)) continue;
          const saved = await drafts.save(draft.key);
          if (!saved.ok) fail(draft.key, saved);
        }
      }
      if (firstFailure !== undefined) return firstFailure;
      // Edits made during a create live on as its record, which isn't
      // listed yet: they aren't written.
      const carriedUnlisted = [...awaitingRef.current.values()].some(
        (entry) => entry.pending,
      );
      return carriedUnlisted ||
        drafts.current().some((draft) => draft.dirty || draft.activity === null)
        ? {
            ok: false,
            message:
              "Your latest edits aren't saved yet. Save again to keep them.",
          }
        : { ok: true };
    },
    [draftRefusal, drafts, loadMachinePreferences, name, pipeline],
  );

  // CAN-8019: an agent's last change to the workflow refuses its schedules'
  // artifact grants. One click takes the saved content over, as Approve for
  // schedules does, then saves the schedules again so the grant is issued.
  // The takeover is the workflow's, but it starts from one schedule: that
  // row shows its progress and failure; the others wait while it runs.
  const [takeover, setTakeover] = useState<{
    readonly key: string;
    readonly busy: boolean;
    readonly error?: string;
  } | null>(null);
  const agentWrittenFacts = workflowPage?.agentWritten;
  const makeWorkflowMine = useCallback(
    async (key: string): Promise<void> => {
      if (pipelineId === undefined || agentWrittenFacts === undefined) return;
      setTakeover({ key, busy: true });
      // Once the approval lands the workflow is the person's, so a later
      // failure says so instead of that the takeover failed.
      let approved = false;
      const failed = (): string =>
        approved
          ? SHARED_ARTIFACT_COPY.autoUpdateWorkflowMineSaveAgain
          : SHARED_ARTIFACT_COPY.autoUpdateWorkflowMakeMineFailed;
      try {
        const result = await window.pipelines.approveForSchedules({
          pipelineId,
          revision: agentWrittenFacts.revision,
          contentDigest: agentWrittenFacts.contentDigest,
          packageDigest: agentWrittenFacts.packageDigest,
        });
        approved = result.success;
        // The page's facts and the schedules' agent notes reload either way.
        await Promise.all([pipelines.refresh(), automations.reload()]);
        if (!result.success) {
          setTakeover({ key, busy: false, error: result.error ?? failed() });
          return;
        }
        // `saveAll` reads the drafts live; the name and pipeline it holds
        // are unchanged, since the takeover rewrote no content.
        const saved = await saveAll();
        // A failure on a schedule shows there; any other shows here.
        setTakeover(
          saved.ok || saved.onSchedule === true
            ? null
            : { key, busy: false, error: saved.message ?? failed() },
        );
      } catch (error) {
        reportClientAppError(error);
        setTakeover({ key, busy: false, error: failed() });
      }
    },
    [agentWrittenFacts, automations, pipelineId, pipelines, saveAll],
  );
  const artifactTakeover = useCallback(
    (draft: ScheduleDraft): ScheduleArtifactTakeover | undefined => {
      if (draft.error?.artifactWorkflowAgentWritten !== true) return undefined;
      const own = takeover?.key === draft.key ? takeover : undefined;
      const onMakeMine = (): void => {
        void makeWorkflowMine(draft.key);
      };
      if (agentGranted)
        return { detail: SHARED_ARTIFACT_COPY.autoUpdateWorkflowAgentGranted };
      if (pipelineDirty)
        return {
          detail: SHARED_ARTIFACT_COPY.autoUpdateWorkflowSaveChangesFirst,
        };
      // No facts: the workflow is already the person's. This row's takeover
      // may still be saving, or have failed after its approval landed;
      // otherwise saving again issues the grant.
      if (agentWrittenFacts === undefined)
        return own?.busy === true
          ? {
              busy: true,
              detail: SHARED_ARTIFACT_COPY.autoUpdateWorkflowMakeMineApproves,
              onMakeMine,
            }
          : {
              detail:
                own?.error ?? SHARED_ARTIFACT_COPY.autoUpdateWorkflowSaveAgain,
            };
      // The page holds another revision than the list read, so what the
      // person sees isn't what a takeover would name. An entry with no
      // revision is at 0, as Approve for schedules reads it.
      if ((info?.revision ?? 0) !== agentWrittenFacts.revision)
        return { detail: SHARED_ARTIFACT_COPY.autoUpdateWorkflowReopen };
      return {
        busy: own?.busy === true,
        disabled: takeover?.busy === true && own === undefined,
        detail:
          own?.error ?? SHARED_ARTIFACT_COPY.autoUpdateWorkflowMakeMineApproves,
        onMakeMine,
      };
    },
    [
      agentGranted,
      agentWrittenFacts,
      info?.revision,
      makeWorkflowMine,
      pipelineDirty,
      takeover,
    ],
  );

  const { discard: discardDrafts, captureDiscardCheck: captureDraftCheck } =
    drafts;
  const captureDiscardCheck = useCallback((): (() => boolean) => {
    const rowsRevision = rowEditRevisionRef.current;
    const draftsUnchanged = captureDraftCheck();
    return (): boolean =>
      rowsRevision === rowEditRevisionRef.current && draftsUnchanged();
  }, [captureDraftCheck]);
  const discard = useCallback((): void => {
    saveGenerationRef.current += 1;
    carriedRef.current.clear();
    for (const [key, entry] of awaitingRef.current)
      awaitingRef.current.set(key, { ...entry, pending: false });
    discardDrafts();
    setNewRows([]);
    setExpandedKey((key) => {
      if (key === null) return null;
      const id = awaitingRef.current.get(key)?.id ?? key;
      return records.some((record) => record.id === id) ||
        createdReceiptsRef.current.has(id)
        ? id
        : null;
    });
    setRowError(null);
  }, [discardDrafts, records]);

  /**
   * Adds a schedule row. `copy` is the Trigger tab's Add: the first
   * schedule's values as they are. The Designer asks for a kind: a
   * recurring row always repeats, and a one-time row asks for its own date
   * and time; neither copies the other kind's timing.
   */
  const addRow = useCallback(
    (kind: 'copy' | 'schedule' | 'once'): void => {
      if (!info) return;
      rowEditRevisionRef.current += 1;
      nextKey.current += 1;
      const key = `new-schedule-${String(nextKey.current)}`;
      const copied = newScheduleState(
        info,
        records[0],
        workflowPage,
        name,
        defaults,
      );
      const initial: FormState =
        kind === 'once'
          ? {
              ...copied,
              triggerKind: 'one_time',
              oneTimeDate: '',
              oneTimeTime: '',
            }
          : kind === 'schedule' && copied.triggerKind !== 'cron'
            ? {
                ...copied,
                triggerKind: 'cron',
                cronExpression: NEW_SCHEDULE_CRON,
                oneTimeDate: '',
                oneTimeTime: '',
              }
            : copied;
      setNewRows((rows) => [...rows, { key, activity: null, initial }]);
      setExpandedKey(key);
    },
    [defaults, info, name, records, workflowPage],
  );
  const addSchedule = useCallback(
    (kind: 'schedule' | 'once'): void => addRow(kind),
    [addRow],
  );
  const addRecurring = useCallback((): void => addRow('copy'), [addRow]);

  // Another schedule of this workflow, from a row's stored action: never
  // the chat action it shows as, which would make a workflow of its own.
  const createActivity = useAutomationsStore((s) => s.createActivity);
  const duplicateSchedule = useCallback(
    async (activity: ScheduledActivity): Promise<void> => {
      const stored = storedAutomationActivity(activity);
      const response = await createActivity({
        // The saved record's name is the saved workflow's; an unsaved rename
        // that Discard could undo never reaches a record created now.
        name: activity.name,
        schedule: stored.schedule,
        action: stored.action,
        // Off, so it never fires on the original's time before it's reviewed.
        enabled: false,
        ...(stored.ifCommand !== undefined
          ? { ifCommand: stored.ifCommand }
          : {}),
        ...(stored.targetRequirement !== undefined &&
        stored.targetRequirementCleared !== true
          ? { targetRequirement: stored.targetRequirement }
          : {}),
      });
      if (!response.ok)
        setRowError({ key: activity.id, message: response.error });
    },
    [createActivity],
  );

  const removeSchedule = useCallback(
    async (draft: ScheduleDraft): Promise<void> => {
      if (draft.activity === null) {
        rowEditRevisionRef.current += 1;
        setNewRows((rows) => rows.filter((row) => row.key !== draft.key));
        return;
      }
      try {
        // Main decides whether this was the last schedule: two removals in
        // flight can't both think another one keeps the workflow.
        await drafts.remove(draft.key, { keepPipeline: true });
        // The kept values live on the pipeline, which the list re-reads.
        await pipelines.refresh();
      } catch (error: unknown) {
        // A refusal (`{ ok: false }`) is thrown with its message; anything
        // else is recorded.
        if (!(error instanceof Error)) reportClientAppError(error);
        setRowError({
          key: draft.key,
          message:
            error instanceof Error
              ? error.message
              : 'The schedule could not be removed.',
        });
      }
    },
    [drafts, pipelines],
  );

  // Where each schedule runs (CAN-6917): this computer or the cloud.
  const cloudRuns = usePipelineCloudRuns();
  const moveSchedule = useAutomationsStore((s) => s.moveSchedule);
  const [moves, setMoves] = useState<ReadonlyMap<string, ScheduleMove>>(
    () => new Map(),
  );
  const setMove = useCallback(
    (id: string, next: ScheduleMove | null): void =>
      setMoves((current) => {
        const updated = new Map(current);
        if (next === null) updated.delete(id);
        else updated.set(id, next);
        return updated;
      }),
    [],
  );
  /** Changes a move, keeping the place or models it asked about. */
  const updateMove = useCallback(
    (id: string, change: Pick<ScheduleMove, 'busy' | 'error'>): void =>
      setMoves((current) => {
        const updated = new Map(current);
        updated.set(id, { ...current.get(id), ...change });
        return updated;
      }),
    [],
  );
  const move = useCallback(
    async (
      id: string,
      request: Omit<AutomationScheduleMoveRequest, 'id'>,
    ): Promise<void> => {
      // The dialog or picker that asked stays open while it is answered.
      updateMove(id, { busy: true, error: null });
      const response = await moveSchedule({ id, ...request });
      if (response.ok) {
        setMove(id, null);
        return;
      }
      if ('needs' in response) {
        setMove(
          id,
          response.needs === 'destination'
            ? {
                busy: false,
                error: null,
                place: {
                  message: response.error,
                  candidates: response.candidates,
                  value: null,
                },
              }
            : {
                busy: false,
                // Asked again after choosing: main says why (the workflow
                // or its model rules changed).
                error: request.models === undefined ? null : response.error,
                models: response.preflight,
              },
        );
        return;
      }
      // Refused: the dialog or picker that asked shows why, choices kept.
      updateMove(id, { busy: false, error: response.error });
    },
    [moveSchedule, setMove, updateMove],
  );

  const renderBody = useCallback(
    (row: PipelineTriggerScheduleRow): ReactNode => {
      const draft = drafts.drafts.find((entry) => entry.key === row.key);
      if (!draft) return null;
      const { activity } = draft;
      const moving = activity === null ? undefined : moves.get(activity.id);
      const runOnValue =
        activity?.executionLocation === 'cloud' ? 'cloud' : 'local';
      const place = moving?.place;
      const models = moving?.models;
      const runOn = (
        <>
          <ScheduleRunOnField
            capabilities={cloudRuns}
            value={runOnValue}
            busy={moving?.busy === true}
            error={moving?.error ?? null}
            {...(activity !== null && isOrchestratorSchedule(activity)
              ? { cloudUnavailableReason: RUN_ON_ORCHESTRATOR }
              : {})}
            {...(activity === null || draft.dirty
              ? { blockedReason: RUN_ON_SAVE_FIRST }
              : {})}
            onChange={(next): void => {
              // A move would leave unsaved edits behind.
              if (activity !== null && !draft.dirty)
                void move(activity.id, { to: next });
            }}
            {...(activity !== null &&
            activity.executionLocation === 'cloud' &&
            // Held off for models, or never heard back about: moving again
            // finishes it.
            (activity.cloudSchedule?.enabling === true ||
              activity.cloudSchedule?.scheduleId === undefined) &&
            moving?.models === undefined
              ? {
                  onFinish: (): void => {
                    if (!draft.dirty) void move(activity.id, { to: 'cloud' });
                  },
                }
              : {})}
            {...(activity !== null && place !== undefined
              ? {
                  placePick: {
                    message: place.message,
                    options: place.candidates.map((candidate, index) => ({
                      value: String(index),
                      label: candidate.label,
                      // Cloud project and task names are user-authored.
                      maskInReplay: true,
                    })),
                    value: place.value,
                    onChange: (value: string): void =>
                      setMove(activity.id, {
                        ...moving,
                        busy: false,
                        error: null,
                        place: { ...place, value },
                      }),
                    onConfirm: (): void => {
                      const picked =
                        place.value === null
                          ? undefined
                          : place.candidates[Number(place.value)];
                      if (picked !== undefined && !draft.dirty)
                        void move(activity.id, {
                          to: 'cloud',
                          destination: picked.destination,
                        });
                    },
                    onCancel: (): void => setMove(activity.id, null),
                  },
                }
              : {})}
          />
          {activity !== null && models !== undefined ? (
            <CloudModelReplacementDialog
              key={models.definitionHash + models.policyFingerprint}
              preflight={models}
              busy={moving?.busy === true}
              error={moving?.error ?? null}
              onCancel={(): void => setMove(activity.id, null)}
              onConfirm={(choices): void => {
                // Bound to the preflight the person chose for: main asks
                // again if the workflow or model rules changed since.
                void move(activity.id, {
                  to: 'cloud',
                  models: {
                    definitionHash: models.definitionHash,
                    policyFingerprint: models.policyFingerprint,
                    choices,
                  },
                });
              }}
            />
          ) : null}
        </>
      );
      // Saved, and its record not listed yet: nothing to edit here.
      if (isAwaiting(draft.key))
        return <p className="text-xs fg-tertiary">{SAVING_SCHEDULE}</p>;
      const resetAliasId =
        rowError?.key === draft.key ? rowError.resetAliasId : undefined;
      return (
        <ScheduleBody
          draft={draft}
          active={triggerShown}
          runOn={runOn}
          inCloud={runOnValue === 'cloud'}
          moving={moving?.busy === true}
          projects={projects}
          scopes={info?.scopes ?? []}
          scope={automations.scope}
          declaredInputs={declared}
          requiredInputs={required}
          botInputs={botInputs}
          projectInputs={runOnValue === 'cloud' ? undefined : projectInputs}
          error={
            rowError?.key === draft.key
              ? rowError.message
              : (draft.error?.message ?? null)
          }
          {...(rowError?.key !== draft.key
            ? { artifactTakeover: artifactTakeover(draft) }
            : {})}
          {...(resetAliasId !== undefined
            ? {
                onUseWorkflowDefault: (): void => {
                  const latest = drafts.latest(draft.key) ?? draft.state;
                  drafts.change(
                    draft.key,
                    {
                      ...latest,
                      // `reset` overrides a preference this computer stores.
                      // Every key that reads as this alias goes, so none
                      // of them outranks the reset.
                      modelAliasPreferences: {
                        ...Object.fromEntries(
                          Object.entries(
                            latest.modelAliasPreferences ?? {},
                          ).filter(([key]) => key.trim() !== resetAliasId),
                        ),
                        [resetAliasId]: { mode: 'reset' },
                      },
                    },
                    { origin: 'user' },
                  );
                  setRowError(null);
                },
              }
            : {})}
          running={
            draft.activity !== null &&
            automations.runningActivityId === draft.activity.id
          }
          onChange={(next): void =>
            drafts.change(draft.key, next, { origin: 'user' })
          }
          onMount={(next): void =>
            drafts.change(draft.key, next, { origin: 'mount' })
          }
          onRunNow={(): void => {
            if (!draft.activity) return;
            void automations.runNow(draft.activity).then((response) => {
              if (!response.ok)
                setRowError({ key: draft.key, message: response.error });
            });
          }}
          onDuplicate={(): void => {
            if (draft.activity) void duplicateSchedule(draft.activity);
          }}
          onRemove={(): void => {
            // An installed workflow can't stay without its last schedule,
            // whose record holds the install: Remove deletes the workflow,
            // after the page's own confirmation.
            if (
              onDeleteWorkflow !== undefined &&
              draft.activity?.installedFrom?.capabilityPackage !== undefined &&
              records.length === 1
            ) {
              onDeleteWorkflow();
              return;
            }
            void removeSchedule(draft);
          }}
        />
      );
    },
    [
      artifactTakeover,
      automations,
      botInputs,
      cloudRuns,
      declared,
      drafts,
      duplicateSchedule,
      info?.scopes,
      isAwaiting,
      move,
      moves,
      onDeleteWorkflow,
      projectInputs,
      projects,
      records.length,
      removeSchedule,
      required,
      rowError,
      setMove,
      triggerShown,
    ],
  );

  // The page's Duplicate copies the saved workflow, never the draft.
  const unsaved = pipelineDirty || drafts.dirty || newRows.length > 0;
  // Keep the saved draft under its record ID while the temporary row is
  // visible. Discard drops the temporary row and reveals the saved record.
  const visibleDrafts = useMemo(
    () =>
      drafts.drafts.filter((draft) => {
        const receipt = createdReceiptsRef.current.get(draft.key);
        return (
          receipt === undefined ||
          !newRows.some((row) => row.key === receipt.key)
        );
      }),
    [drafts.drafts, newRows],
  );
  const rows = useMemo(
    (): PipelineTriggerScheduleRow[] =>
      visibleDrafts.map((draft) => {
        const { activity } = draft;
        const agentOrigin = workflowScheduleAgentNotice(
          activity?.workflowSchedule,
        );
        const installed =
          activity?.installedFrom?.capabilityPackage !== undefined;
        // CAN-8150: main projects why its fires are skipped; the stored
        // switch stays as the person set it.
        const stop =
          activity === null ? undefined : workflowScheduleStop(activity);
        const agentNotice =
          agentOrigin !== undefined ? (
            <Notice
              intent="neutral"
              data-testid="workflow-schedule-agent-origin"
              {...(!installed && onDuplicateWorkflow && !unsaved
                ? {
                    actions: (
                      <NoticeButton onClick={onDuplicateWorkflow}>
                        Duplicate
                      </NoticeButton>
                    ),
                  }
                : {})}
            >
              {installed
                ? AGENT_ORIGIN_NOTICE[agentOrigin]
                : unsaved
                  ? `${AGENT_ORIGIN_NOTICE[agentOrigin]} ${AGENT_ORIGIN_SAVE_FIRST}`
                  : `${AGENT_ORIGIN_NOTICE[agentOrigin]} ${DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS}`}
            </Notice>
          ) : null;
        const stopNotice =
          stop !== undefined ? (
            <Notice
              intent="attention"
              data-testid="workflow-schedule-stopped"
              data-stop={stop}
            >
              {WORKFLOW_SCHEDULE_STOP_TEXT[stop].notice}
            </Notice>
          ) : null;
        return {
          key: draft.key,
          summary:
            activity === null
              ? draft.key.startsWith(MOVED_SCHEDULE_KEY_PREFIX)
                ? MOVED_SCHEDULE
                : NEW_SCHEDULE
              : automationTrigger(activity, undefined).text,
          enabled: draft.state.enabled,
          ...(activity?.executionLocation === 'cloud'
            ? { location: RUNS_IN_CLOUD }
            : {}),
          busy:
            draft.saving ||
            draft.deleting ||
            isAwaiting(draft.key) ||
            (activity !== null && moves.get(activity.id)?.busy === true),
          dirty: draft.dirty || activity === null,
          ...(rowError?.key === draft.key
            ? { error: rowError.message }
            : draft.error
              ? { error: draft.error.message }
              : {}),
          ...(activity?.workflowSchedule?.triggerStop !== undefined
            ? { skipsTriggers: true }
            : {}),
          ...(stopNotice !== null || agentNotice !== null
            ? {
                notice: (
                  <>
                    {stopNotice}
                    {agentNotice}
                  </>
                ),
              }
            : {}),
        };
      }),
    [isAwaiting, visibleDrafts, moves, onDuplicateWorkflow, rowError, unsaved],
  );

  const { toggle } = drafts;
  const triggers: PipelineTriggerSchedules | undefined = schedulable
    ? {
        rows,
        expandedKey,
        onExpand: setExpandedKey,
        onToggle: (row, next): void => {
          if (!isAwaiting(row.key)) toggle(row.key, next);
        },
        renderBody,
        onAdd: addRecurring,
      }
    : undefined;

  const savedRecords = (): ScheduledActivity[] => {
    const listedIds = new Set(records.map(({ id }) => id));
    const unlisted = [...createdReceiptsRef.current.values()]
      .filter(({ activity, requestedThrough }) => {
        if (
          listedIds.has(activity.id) ||
          appliedSnapshotRevision > requestedThrough
        )
          return false;
        const { action } = storedAutomationActivity(activity);
        return (
          action.type === 'worktree_pipeline' &&
          action.pipelineSource === 'user' &&
          action.pipelineId === pipelineId
        );
      })
      .map(({ activity }) => activity);
    return [
      ...records.map((record) => {
        const receipt = createdReceiptsRef.current.get(record.id)?.activity;
        return receipt && savedScheduleOrder(record, receipt) < 0
          ? receipt
          : record;
      }),
      ...unlisted,
    ];
  };
  const inputsOf = (
    first: ScheduledActivity | undefined,
  ): Readonly<Record<string, string>> | undefined => {
    if (first === undefined) return workflowPage?.lastScheduleValues?.inputs;
    const { action } = storedAutomationActivity(first);
    return action.type === 'worktree_pipeline' ? action.inputs : undefined;
  };
  const firstScheduleInputs = inputsOf(savedRecords()[0]);
  const { readSaved } = drafts;
  const readSavedSchedule: WorkflowSchedulesApi['readSavedSchedule'] = () => {
    const draftsById = readSaved();
    const saved = savedRecords().map((record) => {
      const draft = draftsById.get(record.id);
      return draft && savedScheduleOrder(draft.activity, record) >= 0
        ? draft
        : { activity: record, form: undefined };
    });
    const [first] = saved;
    return {
      snapshots: saved.map(({ activity }) =>
        workflowScheduleDiscardSnapshot(activity),
      ),
      inputs:
        first?.form === undefined
          ? inputsOf(first?.activity)
          : scheduleFormInputs(first.form),
    };
  };

  // CAN-7186: what Save stores, kept by content so a re-render that copies
  // the drafts unchanged reads nothing again.
  const draftStates = drafts.drafts
    .filter(
      (draft) =>
        !awaitingKeys.has(draft.key) &&
        !draft.key.startsWith(MOVED_SCHEDULE_KEY_PREFIX),
    )
    .map((draft) => draft.state);
  const editedKey = JSON.stringify([
    draftStates[0]?.pipelineInputs ?? null,
    draftStates.map((state) => [
      state.name,
      Object.keys(state.pluginCollectionPreferences ?? {}),
    ]),
  ]);
  const [edited, setEdited] = useState({ key: editedKey, states: draftStates });
  if (edited.key !== editedKey)
    setEdited({ key: editedKey, states: draftStates });
  // A schedule's run takes the workflow's declared defaults under the
  // values it stores, so a draft that clears them reads the defaults.
  const declaredDefaults = useMemo(
    () => scheduleInputDefaults(sendAsPipeline),
    [sendAsPipeline],
  );
  const editedFirstScheduleInputs = useMemo(() => {
    const first = edited.states[0];
    return {
      ...declaredDefaults,
      ...(first === undefined
        ? firstScheduleInputs
        : scheduleFormInputs(first)),
    };
  }, [edited, firstScheduleInputs, declaredDefaults]);
  const editedCollectionOverrides = useMemo(() => {
    const byCollection = new Map<string, string[]>();
    for (const state of edited.states)
      for (const id of Object.keys(state.pluginCollectionPreferences ?? {}))
        byCollection.set(id, [...(byCollection.get(id) ?? []), state.name]);
    return byCollection;
  }, [edited]);

  const scheduleForm = useCallback(
    (key: string) => {
      const draft = visibleDrafts.find((candidate) => candidate.key === key);
      if (draft === undefined) return undefined;
      const activity = draft.activity;
      return {
        state: draft.state,
        saving: draft.saving || isAwaiting(key),
        // Where it runs, unknown while a move between them is in flight.
        runsIn: scheduleRunsIn(
          activity,
          activity !== null && moves.get(activity.id)?.busy === true,
        ),
        change: (next: FormState): void => {
          if (!isAwaiting(key)) drafts.change(key, next, { origin: 'user' });
        },
      };
    },
    [drafts, isAwaiting, moves, visibleDrafts],
  );

  return {
    schedulable,
    records,
    dirty: drafts.dirty || newRows.length > 0,
    saving: drafts.saving,
    agentGranted,
    saveAll,
    pendingScheduleInputs,
    botGroupRefusal,
    discard,
    captureDiscardCheck,
    triggers,
    addSchedule,
    scheduleForm,
    firstScheduleInputs,
    readSavedSchedule,
    editedFirstScheduleInputs,
    editedCollectionOverrides,
  };
}

/**
 * What a schedule shows beside an artifact grant an agent's change to the
 * workflow refused (CAN-8019): the one-step takeover when the person can
 * take it, else what they can do instead.
 */
interface ScheduleArtifactTakeover {
  readonly detail?: string;
  readonly busy?: boolean;
  /** Another schedule's takeover of the same workflow is running. */
  readonly disabled?: boolean;
  readonly onMakeMine?: () => void;
}

interface ScheduleBodyProps {
  readonly draft: ScheduleDraft;
  /** Whether its section is on screen: a hidden form doesn't scan. */
  readonly active: boolean;
  /** Where it runs: the Run on field (CAN-6917). */
  readonly runOn: ReactNode;
  /**
   * A move is in flight: the record shows off until it answers, so its
   * fields are held rather than edited from that passing state.
   */
  readonly moving: boolean;
  /** It runs in the cloud: Run now starts it here, so it isn't offered. */
  readonly inCloud: boolean;
  readonly projects: ReturnType<typeof useProjectsStore.getState>['projects'];
  /** Where the workflow declares it can run. */
  readonly scopes: readonly PipelineExecutionScope[];
  readonly scope: AutomationsPageBodyApi['scope'];
  readonly declaredInputs: readonly string[];
  readonly requiredInputs: ReadonlySet<string>;
  /** The inputs the workflow's steps take as their Bot (CAN-7401). */
  readonly botInputs: ReadonlyMap<string, ScheduleBotInput>;
  readonly projectInputs: ReadonlyMap<string, ScheduleProjectInput> | undefined;
  readonly error: string | null;
  /** Offered when a model alias choice blocks the save and has a default. */
  readonly onUseWorkflowDefault?: () => void;
  /** The error is an artifact grant an agent's change refused (CAN-8019). */
  readonly artifactTakeover?: ScheduleArtifactTakeover;
  readonly running: boolean;
  readonly onChange: (next: FormState) => void;
  readonly onMount: (next: FormState) => void;
  readonly onRunNow: () => void;
  /** Another schedule of this workflow, off until it's reviewed. */
  readonly onDuplicate: () => void;
  readonly onRemove: () => void;
}

/** One schedule's editor: when it runs, then what it runs with. */
function ScheduleBody({
  draft,
  active,
  runOn,
  inCloud,
  moving,
  projects,
  scopes,
  scope,
  declaredInputs,
  requiredInputs,
  botInputs,
  projectInputs,
  error,
  onUseWorkflowDefault,
  artifactTakeover,
  running,
  onChange,
  onMount,
  onRunNow,
  onDuplicate,
  onRemove,
}: ScheduleBodyProps): JSX.Element {
  const { state, activity } = draft;
  const values = new Map(
    state.pipelineInputs.map((entry) => [entry.key, entry.value]),
  );
  // The declared inputs first, then any others this schedule already sets.
  const keys = [
    ...declaredInputs,
    ...state.pipelineInputs
      .map((entry) => entry.key)
      .filter((key) => !declaredInputs.includes(key)),
  ];
  const setInput = (key: string, value: string): void => {
    const others = state.pipelineInputs.filter((entry) => entry.key !== key);
    // A blank field is unset, so a run falls back to the declared default.
    onChange({
      ...state,
      pipelineInputs: value === '' ? others : [...others, { key, value }],
    });
  };
  return (
    <div className="flex flex-col gap-4" data-testid="workflow-schedule-body">
      <ActivityFormBody
        state={state}
        saving={draft.saving || moving}
        projects={projects}
        scope={scope}
        error={onUseWorkflowDefault || artifactTakeover ? null : error}
        fieldGroup="trigger"
        active={active}
        showEnabledField={false}
        // CAN-8150: its fires are skipped, so no next run time shows.
        hideNextRun={
          activity !== null && workflowScheduleStop(activity) !== undefined
        }
        onChange={(next, meta): void =>
          meta.origin === 'mount' ? onMount(next) : onChange(next)
        }
      />
      {onUseWorkflowDefault && error ? (
        <Notice
          intent="destructive"
          errorSource="workflow-schedule-model-alias"
          actions={
            <NoticeButton onClick={onUseWorkflowDefault}>
              {USE_WORKFLOW_DEFAULT}
            </NoticeButton>
          }
          data-testid="workflow-schedule-model-alias-error"
        >
          {error}
        </Notice>
      ) : null}
      {artifactTakeover && error ? (
        <Notice
          intent="destructive"
          errorSource="workflow-schedule-artifact-agent-written"
          {...(artifactTakeover.onMakeMine
            ? {
                actions: (
                  <NoticeButton
                    busy={artifactTakeover.busy === true}
                    disabled={artifactTakeover.disabled === true}
                    onClick={artifactTakeover.onMakeMine}
                    data-testid="workflow-schedule-artifact-make-mine"
                  >
                    {SHARED_ARTIFACT_COPY.autoUpdateWorkflowMakeMine}
                  </NoticeButton>
                ),
              }
            : {})}
          data-testid="workflow-schedule-artifact-agent-written"
        >
          <p>{error}</p>
          {artifactTakeover.detail ? (
            <p data-testid="workflow-schedule-artifact-agent-written-detail">
              {artifactTakeover.detail}
            </p>
          ) : null}
        </Notice>
      ) : null}
      {!inCloud && state.actionType === 'worktree_pipeline' ? (
        <ScheduleDestinationFields
          state={state}
          projects={projects}
          scopes={scopes}
          disabled={draft.saving || moving}
          onChange={onChange}
        />
      ) : null}
      {runOn}
      <ScheduleInputFields
        keys={keys}
        values={values}
        requiredInputs={requiredInputs}
        botInputs={botInputs}
        projectInputs={projectInputs}
        disabled={moving}
        onChange={setInput}
      />
      {activity?.executionContext ? (
        <p
          className="text-xs fg-tertiary"
          data-testid="workflow-schedule-owner"
        >
          Runs as{' '}
          {scope.ownerLabel
            ? scope.ownerLabel(activity.executionContext)
            : activity.executionContext}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {activity !== null ? (
          <>
            {inCloud ? null : (
              <Button
                variant="secondary"
                size="compact"
                disabled={running}
                onClick={onRunNow}
                data-testid="workflow-schedule-run-now"
              >
                Run now
              </Button>
            )}
            <Button
              variant="secondary"
              size="compact"
              onClick={onDuplicate}
              data-testid="workflow-schedule-duplicate"
            >
              Duplicate
            </Button>
          </>
        ) : null}
        <Button
          variant="ghost"
          size="compact"
          // A new row's create can't be called back once sent.
          disabled={draft.deleting || draft.saving}
          onClick={onRemove}
          data-testid="workflow-schedule-remove"
        >
          Remove
        </Button>
      </div>
    </div>
  );
}
