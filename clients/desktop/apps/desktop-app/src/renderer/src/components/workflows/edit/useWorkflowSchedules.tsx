import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import { DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS } from '@canopy/ui-shared/components';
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
import { scheduleWaitLabel } from '@canopy/desktop-shared/lib/automation-memory-hold';
import { creditsHoldLabel } from '@canopy/desktop-shared/lib/automation-credits-hold';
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
  useBotsOn,
} from '@canopy/ui-app/workflows';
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
import { useScheduleBotModePreflight } from './useScheduleBotModePreflight';
import {
  ScheduleInputFields,
  type ScheduleBotInput,
  type SchedulePickerInput,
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

function scheduleDeclaredDefaults(
  pipeline: Pipeline | null,
): Record<string, string> {
  const { inputDefs } = resolvePipelineTriggerInputs(
    pipeline,
    scheduleInputTrigger(pipeline),
  );
  const values = initializeInputValues(inputDefs);
  return Object.fromEntries(
    Object.entries(values).filter(
      ([name]) => inputDefs[name]?.default !== undefined,
    ),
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

function runPreferences(
  ...layers: ReadonlyArray<Readonly<Record<string, unknown>> | undefined>
): Record<string, unknown> {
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

function runAliases(
  ran: Pipeline | null | undefined,
): NonNullable<Pipeline['model_aliases']> {
  return (ran?.model_aliases ?? []).flatMap((alias) => {
    const id = alias.id.trim();
    return id === '' ? [] : [{ ...alias, id }];
  });
}

function runCollectionIds(ran: Pipeline | null | undefined): Set<string> {
  return new Set(
    (ran?.plugin_collections ?? []).map((collection) => collection.id.trim()),
  );
}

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
const RUN_ON_SAVE_FIRST = 'Save this schedule before choosing where it runs.';
const RUNS_IN_CLOUD = 'Cloud';

interface ScheduleMove {
  readonly busy: boolean;
  readonly error: string | null;
  readonly place?: {
    readonly message: string;
    readonly candidates: readonly AutomationCloudDestinationCandidate[];
    readonly value: string | null;
  };
  readonly models?: CloudModelPreflightResult;
}

function isOrchestratorSchedule(activity: ScheduledActivity): boolean {
  const { action } = storedAutomationActivity(activity);
  return (
    action.type === 'worktree_pipeline' &&
    action.inputs?.bot_id !== undefined &&
    action.inputs.chat_id === undefined &&
    activity.ownedPipeline !== undefined
  );
}
const SAVING_SCHEDULE = 'Saving this schedule…';
const NEW_SCHEDULE_CRON = '0 9 * * 1-5';

function newScheduleState(
  info: PipelineInfo,
  from: ScheduledActivity | undefined,
  workflowPage: PipelineWorkflowPageInfo | undefined,
  name: string,
  defaults: Readonly<Record<string, string>>,
): FormState {
  const scheduleName = name.trim() || info.name;
  if (from !== undefined) {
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
  const inputs =
    values?.inputs ??
    (Object.keys(defaults).length > 0 ? { ...defaults } : undefined);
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
  readonly savedName?: string;
  readonly savedPipeline?: Pipeline;
  readonly check?: () => UnsavedChangesSaveResult | null;
}

export type WorkflowSchedulesSaveResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message?: string;
      readonly onSchedule?: true;
    };

export interface WorkflowSchedulesApi {
  readonly schedulable: boolean;
  readonly records: readonly ScheduledActivity[];
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly agentGranted: boolean;
  readonly saveAll: (
    options?: WorkflowSchedulesSaveOptions,
  ) => Promise<WorkflowSchedulesSaveResult>;
  readonly pendingScheduleInputs: (
    candidate?: Pipeline | null,
  ) => Promise<Record<string, Record<string, string>>>;
  readonly botGroupRefusal: (
    candidate: Pipeline | null | undefined,
  ) => string | undefined;
  readonly discard: () => void;
  readonly captureDiscardCheck: () => () => boolean;
  readonly triggers: PipelineTriggerSchedules | undefined;
  readonly addSchedule: (kind: 'schedule' | 'once') => void;
  readonly scheduleForm: (key: string) =>
    | {
        readonly state: FormState;
        readonly saving: boolean;
        readonly change: (next: FormState) => void;
        readonly runsIn: ScheduleRunsIn;
      }
    | undefined;
  readonly firstScheduleInputs: Readonly<Record<string, string>> | undefined;
  readonly readSavedSchedule: () => {
    snapshots: ReturnType<typeof workflowScheduleDiscardSnapshot>[];
    inputs: Readonly<Record<string, string>> | undefined;
  };
  readonly editedSendAsInputs: Readonly<Record<string, string>> | undefined;
  readonly hasSendAsSchedule: boolean;
  readonly sendAsOverriddenCollections: ReadonlySet<string>;
  readonly editedCollectionOverrides: ReadonlyMap<string, readonly string[]>;
}

export interface UseWorkflowSchedulesOptions {
  readonly info: PipelineInfo | null;
  readonly workflowPage: PipelineWorkflowPageInfo | undefined;
  readonly name: string;
  readonly pipeline: Pipeline | null;
  readonly sendAsPipeline: Pipeline | null;
  readonly automations: AutomationsPageBodyApi;
  readonly pipelines: PipelinesPageListApi;
  readonly onDuplicateWorkflow?: () => void;
  readonly onDeleteWorkflow?: () => void;
  readonly pipelineDirty: boolean;
  readonly focusScheduleId?: string;
  readonly sendAsActivityId?: string;
  readonly createError?: {
    readonly activityId: string;
    readonly message: string;
  };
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
  sendAsActivityId,
  createError,
  triggerShown = true,
}: UseWorkflowSchedulesOptions): WorkflowSchedulesApi {
  const botsOn = useBotsOn();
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
  const schedulable = pipelineId !== undefined;
  const pageOffersTakeover = workflowPage?.agentTakeover !== undefined;
  const agentGranted =
    workflowPage?.agentGranted === true ||
    records.some((record) => record.ownedPipeline?.agentGranted === true);

  const [newRows, setNewRows] = useState<readonly ScheduleDraftSource[]>([]);
  const nextKey = useRef(0);
  const rowEditRevisionRef = useRef(0);
  const carriedRef = useRef(
    new Map<
      string,
      {
        pending: FormState | undefined;
        refusal: ScheduleDraftError | undefined;
      }
    >(),
  );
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
    [awaitingKeys, newRows, records, createError],
  );
  const drafts = useScheduleDrafts({
    sources,
    reviewedWorkflowText: info?.textChecksum,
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
      awaitingRef.current.set(key, {
        id: activity.id,
        pending: pending !== undefined,
      });
      setAwaitingKeys((keys) => new Set(keys).add(key));
    },
  });
  const awaitingRef = useRef(
    new Map<string, { id: string; pending: boolean }>(),
  );
  const isAwaiting = useCallback(
    (key: string): boolean =>
      awaitingRef.current.has(key) || createdReceiptsRef.current.has(key),
    [],
  );
  const { current: currentDrafts } = drafts;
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
  const [focusedId, setFocusedId] = useState(focusScheduleId);
  if (focusScheduleId !== focusedId) {
    setFocusedId(focusScheduleId);
    if (focusScheduleId !== undefined) setExpandedKey(focusScheduleId);
  }
  const [rowError, setRowError] = useState<{
    key: string;
    message: string;
    resetAliasId?: string;
  } | null>(null);

  const required = useMemo(() => scheduleRequiredInputs(pipeline), [pipeline]);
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
  const pickerInputs = useMemo(() => {
    const { inputDefs } = resolvePipelineTriggerInputs(
      pipeline,
      scheduleInputTrigger(pipeline),
    );
    const inferred = inferPipelineInputPickers(pipeline);
    const saving = sendAsPipeline ?? pipeline;
    const savingPlaces = inferPipelineInputPickers(saving);
    const savingDefs = resolvePipelineTriggerInputs(
      saving,
      scheduleInputTrigger(saving),
    ).inputDefs;
    const inputs = new Map<string, SchedulePickerInput>();
    for (const [name, definition] of Object.entries(inputDefs)) {
      const picker = renderedInputPicker(definition);
      if (picker === 'project') {
        inputs.set(name, {
          picker,
          projectKind: inferred[name]?.projectKind,
        });
      }
      const place = savingPlaces[name]?.taskPlace;
      const saved = Object.prototype.hasOwnProperty.call(savingDefs, name)
        ? savingDefs[name]
        : undefined;
      if (
        picker === 'task' &&
        place !== undefined &&
        saved !== undefined &&
        renderedInputPicker(saved) === 'task'
      ) {
        inputs.set(name, {
          picker,
          place,
          placeDefault:
            'input' in place
              ? (inputDefaultText(
                  Object.prototype.hasOwnProperty.call(savingDefs, place.input)
                    ? savingDefs[place.input]?.default
                    : undefined,
                ) ?? '')
              : '',
        });
      }
    }
    return inputs;
  }, [pipeline, sendAsPipeline]);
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

  const saveGenerationRef = useRef(0);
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
      const ran = savedPipeline ?? pipeline;
      let stored: Readonly<Record<string, unknown>> | undefined;
      const storedPreferences = async (): Promise<
        Readonly<Record<string, unknown>>
      > => {
        stored ??= await loadMachinePreferences();
        return stored;
      };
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
      for (let pass = 0; pass < 3; pass += 1) {
        const pending = drafts
          .current()
          .filter(
            (draft) =>
              (draft.dirty || draft.activity === null) &&
              !createdReceiptsRef.current.has(draft.key) &&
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
          if (scheduleName.trim() !== '')
            drafts.setName(draft.key, scheduleName);
          const machine =
            runAliases(ran).length > 0 ? await storedPreferences() : {};
          const state = drafts.latest(draft.key);
          if (state === undefined) continue;
          const now = drafts.current().find((entry) => entry.key === draft.key);
          if (now?.activity && !now.dirty) continue;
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

  const createActivity = useAutomationsStore((s) => s.createActivity);
  const duplicateSchedule = useCallback(
    async (activity: ScheduledActivity): Promise<void> => {
      const stored = storedAutomationActivity(activity);
      const response = await createActivity({
        name: activity.name,
        schedule: stored.schedule,
        action: stored.action,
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
        await drafts.remove(draft.key, { keepPipeline: true });
        await pipelines.refresh();
      } catch (error: unknown) {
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
                error: request.models === undefined ? null : response.error,
                models: response.preflight,
              },
        );
        return;
      }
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
              ? {
                  cloudUnavailableReason: `${botsOn ? 'Bot' : ORCHESTRATOR_LABEL} workflows stay on this computer.`,
                }
              : {})}
            {...(activity === null || draft.dirty
              ? { blockedReason: RUN_ON_SAVE_FIRST }
              : {})}
            onChange={(next): void => {
              if (activity !== null && !draft.dirty)
                void move(activity.id, { to: next });
            }}
            {...(activity !== null &&
            activity.executionLocation === 'cloud' &&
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
          pickerInputs={runOnValue === 'cloud' ? undefined : pickerInputs}
          error={
            rowError?.key === draft.key
              ? rowError.message
              : (draft.error?.message ?? null)
          }
          {...(resetAliasId !== undefined
            ? {
                onUseWorkflowDefault: (): void => {
                  const latest = drafts.latest(draft.key) ?? draft.state;
                  drafts.change(
                    draft.key,
                    {
                      ...latest,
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
      automations,
      botInputs,
      botsOn,
      cloudRuns,
      declared,
      drafts,
      duplicateSchedule,
      info?.scopes,
      isAwaiting,
      move,
      moves,
      onDeleteWorkflow,
      pickerInputs,
      projects,
      records.length,
      removeSchedule,
      required,
      rowError,
      setMove,
      triggerShown,
    ],
  );

  const unsaved = pipelineDirty || drafts.dirty || newRows.length > 0;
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
  const visibleActivities = useMemo(
    () => visibleDrafts.map((draft) => draft.activity),
    [visibleDrafts],
  );
  const botModePreflight = useScheduleBotModePreflight(
    visibleActivities,
    drafts.toggle,
  );
  const workflowName = name.trim() || (info?.name ?? '');
  const rows = useMemo(
    (): PipelineTriggerScheduleRow[] =>
      visibleDrafts.map((draft) => {
        const { activity } = draft;
        const installed =
          activity?.installedFrom?.capabilityPackage !== undefined;
        const botModeNotice = botModePreflight.notice({
          key: draft.key,
          activity,
          enabled: draft.state.enabled,
          workflowName,
          ...(!installed && onDuplicateWorkflow && !unsaved
            ? { onDuplicate: onDuplicateWorkflow }
            : {}),
        });
        const agentOrigin =
          botModePreflight.readinessOf(activity).kind === 'needs-mode'
            ? undefined
            : workflowScheduleAgentNotice(activity?.workflowSchedule);
        const stop =
          activity === null ? undefined : workflowScheduleStop(activity);
        const agentNotice =
          agentOrigin !== undefined ? (
            <Notice
              intent="neutral"
              data-testid="workflow-schedule-agent-origin"
              {...(!installed &&
              !pageOffersTakeover &&
              onDuplicateWorkflow &&
              !unsaved
                ? {
                    actions: (
                      <NoticeButton onClick={onDuplicateWorkflow}>
                        Duplicate
                      </NoticeButton>
                    ),
                  }
                : {})}
            >
              {installed || pageOffersTakeover
                ? AGENT_ORIGIN_NOTICE[agentOrigin]
                : unsaved
                  ? `${AGENT_ORIGIN_NOTICE[agentOrigin]} ${AGENT_ORIGIN_SAVE_FIRST}`
                  : `${AGENT_ORIGIN_NOTICE[agentOrigin]} ${DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS}`}
            </Notice>
          ) : null;
        const creditsLabel =
          activity === null ? undefined : creditsHoldLabel(activity);
        const waitLabel =
          activity === null ? undefined : scheduleWaitLabel(activity);
        const waitNotice =
          creditsLabel !== undefined ? (
            <Notice
              intent="attention"
              data-testid="workflow-schedule-waiting-for-credits"
            >
              {`${creditsLabel}. Scheduled runs start again at their next time once there are credits.`}
            </Notice>
          ) : waitLabel !== undefined ? (
            <Notice intent="neutral" data-testid="workflow-schedule-waiting">
              {waitLabel}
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
          ...(stopNotice !== null ||
          waitNotice !== null ||
          agentNotice !== null ||
          botModeNotice !== null
            ? {
                notice: (
                  <>
                    {stopNotice}
                    {waitNotice}
                    {botModeNotice}
                    {agentNotice}
                  </>
                ),
              }
            : {}),
        };
      }),
    [
      botModePreflight,
      isAwaiting,
      visibleDrafts,
      moves,
      onDuplicateWorkflow,
      pageOffersTakeover,
      rowError,
      unsaved,
      workflowName,
    ],
  );

  const { toggle } = drafts;
  const triggers: PipelineTriggerSchedules | undefined = schedulable
    ? {
        rows,
        expandedKey,
        onExpand: setExpandedKey,
        onToggle: (row, next): void => {
          if (isAwaiting(row.key)) return;
          const activity =
            visibleDrafts.find((draft) => draft.key === row.key)?.activity ??
            null;
          if (next && botModePreflight.holdsTurnOn(row.key, activity)) return;
          botModePreflight.release(row.key);
          toggle(row.key, next);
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

  const draftStates = drafts.drafts
    .filter(
      (draft) =>
        !awaitingKeys.has(draft.key) &&
        !draft.key.startsWith(MOVED_SCHEDULE_KEY_PREFIX),
    )
    .map((draft) => draft.state);
  const sendAsDraft =
    (sendAsActivityId === undefined
      ? undefined
      : drafts.drafts.find((draft) => draft.key === sendAsActivityId)?.state) ??
    draftStates[0];
  const sendAsActivity = automations.activities.find((activity) => {
    if (activity.id !== sendAsActivityId) return false;
    const { action } = storedAutomationActivity(activity);
    return (
      action.type === 'worktree_pipeline' && action.pipelineId === info?.id
    );
  });
  const sendAsAction = sendAsActivity
    ? storedAutomationActivity(sendAsActivity).action
    : undefined;
  const sendAsInputs =
    sendAsAction?.type === 'worktree_pipeline'
      ? sendAsAction.inputs
      : firstScheduleInputs;
  const focusedCollectionIds =
    sendAsActivityId === undefined
      ? []
      : Object.keys(
          sendAsDraft !== undefined
            ? (sendAsDraft.pluginCollectionPreferences ?? {})
            : sendAsAction?.type === 'worktree_pipeline'
              ? (sendAsAction.pluginCollectionPreferences ?? {})
              : {},
        );
  const editedKey = JSON.stringify([
    sendAsDraft?.pipelineInputs ?? null,
    focusedCollectionIds,
    draftStates.map((state) => [
      state.name,
      Object.keys(state.pluginCollectionPreferences ?? {}),
    ]),
  ]);
  const [edited, setEdited] = useState({
    key: editedKey,
    states: draftStates,
    sendAsDraft,
    focusedCollectionIds,
  });
  if (edited.key !== editedKey)
    setEdited({
      key: editedKey,
      states: draftStates,
      sendAsDraft,
      focusedCollectionIds,
    });
  const declaredDefaults = useMemo(
    () => scheduleDeclaredDefaults(sendAsPipeline),
    [sendAsPipeline],
  );
  const editedSendAsInputs = useMemo(() => {
    const draft = edited.sendAsDraft;
    return {
      ...declaredDefaults,
      ...(draft === undefined ? sendAsInputs : scheduleFormInputs(draft)),
    };
  }, [edited.sendAsDraft, sendAsInputs, declaredDefaults]);
  const sendAsOverriddenCollections = useMemo(
    () => new Set(edited.focusedCollectionIds),
    [edited],
  );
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
    editedSendAsInputs,
    hasSendAsSchedule:
      (sendAsActivityId !== undefined &&
        (sendAsActivity !== undefined || automations.loading)) ||
      sendAsDraft !== undefined ||
      records.length > 0,
    editedCollectionOverrides,
    sendAsOverriddenCollections,
  };
}

interface ScheduleBodyProps {
  readonly draft: ScheduleDraft;
  readonly active: boolean;
  readonly runOn: ReactNode;
  readonly moving: boolean;
  readonly inCloud: boolean;
  readonly projects: ReturnType<typeof useProjectsStore.getState>['projects'];
  readonly scopes: readonly PipelineExecutionScope[];
  readonly scope: AutomationsPageBodyApi['scope'];
  readonly declaredInputs: readonly string[];
  readonly requiredInputs: ReadonlySet<string>;
  readonly botInputs: ReadonlyMap<string, ScheduleBotInput>;
  readonly pickerInputs: ReadonlyMap<string, SchedulePickerInput> | undefined;
  readonly error: string | null;
  readonly onUseWorkflowDefault?: () => void;
  readonly running: boolean;
  readonly onChange: (next: FormState) => void;
  readonly onMount: (next: FormState) => void;
  readonly onRunNow: () => void;
  readonly onDuplicate: () => void;
  readonly onRemove: () => void;
}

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
  pickerInputs,
  error,
  onUseWorkflowDefault,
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
  const keys = [
    ...declaredInputs,
    ...state.pipelineInputs
      .map((entry) => entry.key)
      .filter((key) => !declaredInputs.includes(key)),
  ];
  const setInput = (key: string, value: string): void => {
    const others = state.pipelineInputs.filter((entry) => entry.key !== key);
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
        error={onUseWorkflowDefault ? null : error}
        fieldGroup="trigger"
        active={active}
        showEnabledField={false}
        hideNextRun={
          activity !== null && workflowScheduleStop(activity) !== undefined
        }
        runsIn={scheduleRunsIn(activity, moving)}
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
        pickerInputs={pickerInputs}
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
