import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  applyCreate,
  applyDelete,
  applySetEnabled,
  createRefusal,
  RETAINED_REMOVED_SCHEDULES,
  deleteRefusal,
  PIPELINE_TARGET_TASK_MISSING_ERROR,
  runNowRefusal,
  scheduleAddedBy,
  scheduleDeletesOver,
  scheduleProvenanceRecords,
  setEnabledRefusal,
  WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE,
  type ScheduleManageRefusal,
  type ScheduleProvenanceActivity,
  type ScheduleTargetPorts,
} from '@canopy/core-runtime/node/automation/manage-policy';
import {
  createRefusedByOwnership,
  listSchedulableWorkflows,
  noSchedulableWorkflows,
  scheduleInputs,
  storedWorkflowLibrary,
  type AdmittedCreate,
  type AutomationManageApproval,
  type CreateRefusedFor,
  type NoOwnerManage,
  type NoOwnerManageCall,
  type NoOwnerWorkflowListCall,
  type SchedulableProjects,
} from '@canopy/core-runtime/node/automation/module';
import { manualRunId } from '@canopy/core-runtime/node/automation/occurrences';
import {
  pairedScheduleRefusal,
  pairingInputs,
  pairingResolver,
  pickedInputs,
  readText,
  savedProject,
  savedTasks,
  savesTask,
  type PairedDeviceProjects,
  type PairingReachPorts,
} from '@canopy/core-runtime/node/automation/paired-schedule';
import {
  keptRecentRuns,
  storedActivities,
  type StoredActivity,
} from '@canopy/core-runtime/node/automation/scheduler';
import {
  C0_SCHEDULE_CAPABILITIES,
  isPersonalContext,
  isSafeSegment,
  scheduleFactsRefuse,
  scheduleRecordKind,
  withDueTimeUsed,
  type ScheduleKindAnswer,
} from '@canopy/core-runtime/node/automation/supported-kind';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  createPipelineLocalMetadataFence,
  createPipelineLocalMetadataService,
} from '@canopy/core-runtime/node/pipeline/daemon';
import type { PipelineDefinitionStore } from '@canopy/core-runtime/node/pipeline/store';
import { DAEMON_PIPELINE_LOCAL_METADATA_CODEC } from '@canopy/core-runtime/node/pipeline/store/daemon';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  findLocalInstallReceipt,
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { worktreeIdOfRow } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorkspaceIndex } from '@canopy/core-runtime/node/workspace/read-formats';
import { automationRunHoldsActivity } from '@canopy/protocol/automations';
import {
  automationManageNeedsDesktop,
  remoteScheduleRow,
  SupportedScheduleCreateSchema,
  type AutomationManageNeedsDesktopReason,
  type RemoteScheduleAddedBy,
  type RemoteScheduleDeletes,
  type RemoteScheduleList,
  type RemoteScheduleRow,
  type RemoteScheduleTarget,
  type SupportedScheduleCreate,
} from '@canopy/protocol/automations/schedule-manage';
import {
  AUTOMATION_MANAGE_NOT_FOUND_MESSAGE,
  AutomationStateCommitSchema,
  StoredAutomationRunSchema,
  type AutomationEdit,
  type AutomationManageResult,
  type AutomationStateResult,
  type CoreAutomationRunRecord,
} from '@canopy/protocol/canopy-core';
import { normalizeWorkflowProvenanceLog } from '@canopy/protocol/pipelines';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { timingOf } from './automation-schedules';
import {
  buildUnattendedLaunch,
  installOpen,
  manualStartAdmitted,
  metadataReadOnce,
  onceEach,
  readRollbackEntries,
  readScheduleRecordFacts,
  readScheduleTaskFact,
  rollbackRule,
  scheduleFactsOver,
  stepsFacts,
  suppliedInputsReachScripts,
  storedScheduleDocumentKind,
  type UnattendedLaunchPorts,
} from './automation-unattended-launch';
import {
  endedRun,
  startError,
  type UnattendedLaunch,
} from './automation-unattended';
import { createDaemonPipelineLocalMetadataStore } from './pipeline-local-metadata';
import type { DaemonManualStartPort } from './pipelines';

const NO_PLACE =
  'The maximum number of active workflows is already running. Wait for one to finish before starting another workflow.';

export interface NoOwnerManagePorts {
  readonly launch: UnattendedLaunchPorts;
  readonly definitions: () => Pick<
    PipelineDefinitionStore,
    | 'inspectStoredPipelineDocument'
    | 'listStoredPipelines'
    | 'readStoredPipelineIndexStatus'
    | 'withStoredPipelineIndexSnapshot'
  >;
  readonly markWorkflowPage: (pipelineId: string) => Promise<void>;
  readonly manualStart: DaemonManualStartPort;
  readonly chats?: () => ChatStateV2Repository | undefined;
  readonly warn?: (message: string) => void;
}

type StoredState = NonNullable<AutomationStateResult['state']>;
type PipelineContent = NonNullable<
  ReturnType<UnattendedLaunchPorts['userPipeline']>
>['content'];

interface CallRead {
  readonly revision: string | null;
  readonly state: StoredState | null;
  readonly activities: StoredActivity[];
  readonly runs: CoreAutomationRunRecord[];
  readonly read: UnattendedLaunchPorts;
  readonly facts: ReturnType<typeof scheduleFactsOver>;
  readonly provenance: ReturnType<
    typeof scheduleProvenanceRecords<ScheduleProvenanceActivity>
  >;
  readonly metadataUnreadable: () => boolean;
  readonly recordKind: (
    activity: StoredActivity,
  ) => Promise<ScheduleKindAnswer>;
  readonly isRunning: (activityId: string) => boolean;
  readonly inContext: (activity: StoredActivity) => StoredActivity;
}

const needsDesktopError = (
  reason: AutomationManageNeedsDesktopReason,
): CanopyOperationError =>
  new CanopyOperationError(automationManageNeedsDesktop(reason));

function answer(
  revision: string | null,
  refusal: ScheduleManageRefusal,
): AutomationManageResult {
  if (refusal.kind === 'needsDesktop') throw needsDesktopError(refusal.reason);
  return { revision, response: { ok: false, error: refusal.error } };
}

function storedRuns(state: StoredState | null): CoreAutomationRunRecord[] {
  return (state?.recentRuns ?? []).flatMap((row) => {
    const parsed = StoredAutomationRunSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

function rowActivityId(row: unknown): unknown {
  return typeof row === 'object' && row !== null
    ? Reflect.get(row, 'activityId')
    : undefined;
}

function rowId(row: unknown): unknown {
  return typeof row === 'object' && row !== null
    ? Reflect.get(row, 'id')
    : undefined;
}

function asSaved(value: unknown): unknown {
  const saved: unknown = JSON.parse(JSON.stringify(value));
  return saved;
}

type PairingResolverPorts = Pick<NoOwnerManagePorts, 'launch' | 'chats'>;

async function taskChatIds(
  ports: PairingResolverPorts,
  projectId: string,
  taskId: string,
): Promise<readonly string[]> {
  const repository = ports.chats?.();
  if (!repository) throw new Error('The chat store is unavailable.');
  const state = await repository.getState(
    { projectId, worktreeId: taskId },
    {},
    { initializeIfMissing: false },
  );
  return state.tabsFile.tabs.map(({ id }) => id);
}

function targetPorts(
  ports: NoOwnerManagePorts,
  read: UnattendedLaunchPorts,
  actionsDir: string,
): ScheduleTargetPorts {
  const { dataRoot } = ports.launch;
  const contents = new Map<unknown, PipelineContent>();
  return {
    pipelineContent: (pipelineId) => {
      let stored: ReturnType<UnattendedLaunchPorts['userPipeline']>;
      try {
        stored = read.userPipeline(pipelineId);
      } catch {
        return Promise.resolve(null);
      }
      if (!stored) return Promise.resolve(null);
      contents.set(stored.content, stored.content);
      return Promise.resolve(stored.content);
    },
    convertsToChatAction: (content) => {
      const pipeline = contents.get(content);
      return (
        pipeline === undefined || !stepsFacts(pipeline, actionsDir).eligible
      );
    },
    project: async (projectId) => {
      const project = await savedProject(dataRoot, projectId);
      return project && { cowork: project.type === 'cowork' };
    },
    taskRefusal: async (projectId, taskId) => {
      const tasks = await savedTasks(dataRoot, projectId);
      if (tasks.kind === 'project_missing')
        return WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE;
      if (tasks.kind === 'list_missing')
        return PIPELINE_TARGET_TASK_MISSING_ERROR;
      if (tasks.worktrees.some((row) => savesTask(row, taskId))) return null;
      if (!tasks.complete)
        throw new Error("The project's tasks are partly unreadable.");
      return PIPELINE_TARGET_TASK_MISSING_ERROR;
    },
    taskChatIds: (projectId, taskId) => taskChatIds(ports, projectId, taskId),
  };
}

export function noOwnerPairingResolver(
  ports: PairingResolverPorts,
): PairingReachPorts['resolve'] {
  return pairingResolver(ports.launch.dataRoot, (projectId, taskId) =>
    taskChatIds(ports, projectId, taskId),
  );
}

export function noOwnerPickedInputs(
  ports: Pick<NoOwnerManagePorts, 'launch' | 'definitions'>,
): PairingReachPorts['picked'] {
  return (pipelineId) => {
    try {
      const stored = ports.launch.userPipeline(pipelineId);
      if (stored) return pickedInputs(stored.content);
      return ports.definitions().inspectStoredPipelineDocument(pipelineId)
        .kind === 'absent'
        ? []
        : null;
    } catch {
      return null;
    }
  };
}

export function noOwnerPairedRefusal(
  ports: Pick<NoOwnerManagePorts, 'launch' | 'definitions' | 'chats'>,
  projects: PairedDeviceProjects,
): UnattendedLaunchPorts['pairedRefusal'] {
  const reach = {
    projects,
    resolve: noOwnerPairingResolver(ports),
    picked: noOwnerPickedInputs(ports),
  };
  return ({ createdByDeviceId, workflowProvenance, action }, signal) =>
    pairedScheduleRefusal(
      { createdByDeviceId, workflowProvenance, action },
      reach,
      signal,
    );
}

function selectsContext(selected: string): (owner: unknown) => boolean {
  return (owner) => {
    const context =
      typeof owner === 'string' ? parseWorkspaceContext(owner) : null;
    return context !== null && serializeWorkspaceContext(context) === selected;
  };
}

function onceById<T>(read: (id: string) => T): (id: string) => T {
  const known = new Map<string, { readonly value: T }>();
  return (id) => {
    const held = known.get(id) ?? { value: read(id) };
    known.set(id, held);
    return held.value;
  };
}

function oneReadPerWorkflow(
  launch: UnattendedLaunchPorts,
): UnattendedLaunchPorts {
  const { holds } = launch;
  return {
    ...launch,
    localMetadata: onceById((id) => launch.localMetadata(id)),
    holds: {
      ...holds,
      installReceipt: onceById((id) => holds.installReceipt(id)),
      packageInstalled: onceById((id) => holds.packageInstalled(id)),
    },
  };
}

function selectedOwnerAsPersonal(
  launch: UnattendedLaunchPorts,
  selects: (owner: unknown) => boolean,
): UnattendedLaunchPorts {
  return {
    ...launch,
    localMetadata: (pipelineId) => {
      const metadata = launch.localMetadata(pipelineId);
      return typeof metadata === 'object' && selects(metadata.owner)
        ? { ...metadata, owner: 'personal' }
        : metadata;
    },
    task: async (workspaceId, worktreeId) => {
      const task = await launch.task(workspaceId, worktreeId);
      return typeof task === 'object' && task !== null && selects(task.owner)
        ? { ...task, owner: 'personal' }
        : task;
    },
  };
}

async function recordKindOver(
  activity: StoredActivity,
  activities: readonly StoredActivity[],
  read: UnattendedLaunchPorts,
): Promise<{ kind: ScheduleKindAnswer; metadataUnreadable: boolean }> {
  const facts = await readScheduleRecordFacts(
    activity,
    activities,
    read,
    C0_SCHEDULE_CAPABILITIES,
  );
  return {
    kind: scheduleRecordKind(activity, facts, C0_SCHEDULE_CAPABILITIES),
    metadataUnreadable: facts.metadata === 'unreadable',
  };
}

type CreateTarget =
  | { readonly kind: 'global' }
  | {
      readonly kind: 'task';
      readonly workspaceId: string;
      readonly taskId: string;
    };

function sampleCreate(
  pipelineId: string,
  target: CreateTarget,
): SupportedScheduleCreate {
  const action = {
    type: 'worktree_pipeline',
    pipelineSource: 'user',
    pipelineId,
  } as const;
  return {
    name: 'Schedule',
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action:
      target.kind === 'global'
        ? { ...action, target: { kind: 'global' } }
        : {
            ...action,
            workspaceId: target.workspaceId,
            target: { kind: 'task', taskId: target.taskId },
          },
  };
}

function lastRunStatus(
  runs: readonly CoreAutomationRunRecord[],
  activityId: string,
): RemoteScheduleRow['lastRunStatus'] {
  const run = runs.find((entry) => entry.activityId === activityId);
  switch (run?.status) {
    case 'running':
    case 'success':
    case 'failure':
    case 'skipped':
    case 'canceled':
    case 'missed':
      return run.status;
    default:
      return undefined;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function computerTimeZone(): string | undefined {
  const zone = text(Intl.DateTimeFormat().resolvedOptions().timeZone);
  return zone === 'Etc/Unknown' ? undefined : zone;
}

function workflowNameOf(
  action: unknown,
  read: Pick<UnattendedLaunchPorts, 'userPipeline'>,
  unread: (error: unknown) => void,
): string | undefined {
  if (!isRecord(action)) return undefined;
  const saved = text(action.pipelineName);
  const { pipelineId } = action;
  if (
    action.type !== 'worktree_pipeline' ||
    (action.pipelineSource ?? 'user') !== 'user' ||
    typeof pipelineId !== 'string' ||
    !isSafeSegment(pipelineId)
  )
    return saved;
  try {
    return text(read.userPipeline(pipelineId)?.info.name) ?? saved;
  } catch (error) {
    unread(error);
    return saved;
  }
}

interface SchedulePlace {
  readonly projectId: unknown;
  readonly taskId?: unknown;
}

const OTHER_PROJECT = { kind: 'other_project' } as const;
const OTHER_PROJECT_SCHEDULE_NAME = 'Schedule in another project';

function placeOf(
  action: unknown,
): SchedulePlace | { readonly inputs: unknown } | undefined {
  if (!isRecord(action)) return undefined;
  switch (action.type) {
    case 'worktree_prompt':
      return {
        projectId: action.workspaceId,
        taskId: action.existingWorktreeId,
      };
    case 'worktree_session_prompt':
      return { projectId: action.workspaceId, taskId: action.worktreeId };
    case 'standalone_prompt':
      return { projectId: action.chatProjectId };
    case 'pipeline_execution_resume':
      return { projectId: action.projectId, taskId: action.worktreeId };
    case 'worktree_pipeline': {
      const { target } = action;
      if (!isRecord(target) || target.kind !== 'global')
        return {
          projectId: action.workspaceId,
          taskId: isRecord(target) ? target.taskId : undefined,
        };
      return { inputs: action.inputs };
    }
    default:
      return undefined;
  }
}

async function placeByInputs(
  value: unknown,
  { workspaceIds, resolve }: AutomationManageApproval,
  signal: AbortSignal,
  unread: (error: unknown) => void,
): Promise<SchedulePlace | RemoteScheduleTarget> {
  const inputs = pairingInputs(value);
  if (inputs === null) return OTHER_PROJECT;
  const { projectId, ...holds } = inputs;
  const { taskId, chatId } = holds;
  if (projectId === undefined && taskId === undefined && chatId === undefined)
    return { kind: 'global' };
  if (projectId !== undefined && !workspaceIds.includes(projectId))
    return OTHER_PROJECT;
  if (projectId !== undefined && taskId === undefined) return { projectId };
  let holder: string | undefined;
  try {
    holder = await resolve(
      taskId === undefined ? holds : { taskId },
      projectId === undefined ? workspaceIds : [projectId],
      signal,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    unread(error);
  }
  if (holder !== undefined) return { projectId: holder, taskId };
  return projectId === undefined ? OTHER_PROJECT : { projectId };
}

async function remoteTargetOf(
  action: unknown,
  approval: AutomationManageApproval,
  names: ReadonlyMap<string, string>,
  signal: AbortSignal,
  unread: (error: unknown) => void,
): Promise<RemoteScheduleTarget | undefined> {
  const saved = placeOf(action);
  if (saved === undefined) return undefined;
  const place =
    'inputs' in saved
      ? await placeByInputs(saved.inputs, approval, signal, unread)
      : saved;
  if ('kind' in place) return place;
  const projectId = text(place.projectId);
  if (projectId === undefined) return undefined;
  if (!approval.workspaceIds.includes(projectId)) return OTHER_PROJECT;
  const name = text(names.get(projectId));
  const taskId = text(place.taskId);
  return {
    kind: 'project',
    projectId,
    ...(name !== undefined && { name }),
    ...(taskId !== undefined && { taskId }),
  };
}

function addedByIn(
  workflowProvenance: unknown,
  { workspaceIds }: AutomationManageApproval,
): RemoteScheduleAddedBy | undefined {
  const addedBy = scheduleAddedBy(
    normalizeWorkflowProvenanceLog(workflowProvenance),
  );
  return addedBy?.kind === 'agent' &&
    addedBy.projectId !== undefined &&
    !workspaceIds.includes(addedBy.projectId)
    ? { kind: 'agent' }
    : addedBy;
}

async function hidesProject(
  action: unknown,
  target: RemoteScheduleTarget | undefined,
  { reaches }: AutomationManageApproval,
  signal: AbortSignal,
  unread: (error: unknown) => void,
): Promise<boolean> {
  if (target?.kind === 'other_project') return true;
  if (!isRecord(action) || action.type !== 'worktree_pipeline') return false;
  try {
    return (await reaches(action)) !== 'approved';
  } catch (error) {
    if (signal.aborted) throw error;
    unread(error);
    return true;
  }
}

async function projectNames(
  dataRoot: string,
): Promise<ReadonlyMap<string, string>> {
  const { entries } = readWorkspaceIndex(
    await readText(join(dataRoot, 'workspaces', 'index.json')),
    () => undefined,
  );
  return new Map(entries.map(({ id, name }) => [id, name]));
}

export function createNoOwnerManage(ports: NoOwnerManagePorts): NoOwnerManage {
  const warn = (what: string, error: unknown): void =>
    ports.warn?.(
      `${what}: ${error instanceof Error ? error.name : typeof error}`,
    );

  const holdsActivity = (
    runs: readonly CoreAutomationRunRecord[],
    activityId: string,
  ): boolean =>
    runs.some(
      (run) =>
        run.activityId === activityId &&
        (automationRunHoldsActivity(run) ||
          ports.manualStart.startReserved(run.id)),
    );

  const session = (
    call: Pick<NoOwnerManageCall, 'read'>,
    selected?: string,
    source: UnattendedLaunchPorts = ports.launch,
  ): CallRead => {
    const { revision, state } = call.read;
    const selects =
      selected === undefined ? undefined : selectsContext(selected);
    const launch = selects ? selectedOwnerAsPersonal(source, selects) : source;
    const activities = state ? storedActivities(state) : [];
    const runs = storedRuns(state);
    const read = onceEach(launch);
    let metadataUnreadable = false;
    const facts = scheduleFactsOver(launch, () => {
      metadataUnreadable = true;
    });
    const provenance = scheduleProvenanceRecords<ScheduleProvenanceActivity>({
      legacyAuthor: () => undefined,
      facts,
    });
    return {
      revision,
      state,
      activities,
      runs,
      read,
      facts,
      provenance,
      metadataUnreadable: () => metadataUnreadable,
      recordKind: async (activity) =>
        (await recordKindOver(activity, activities, read)).kind,
      isRunning: (activityId) => holdsActivity(runs, activityId),
      inContext: (activity) =>
        selects?.(activity.executionContext) === true
          ? { ...activity, executionContext: 'personal' }
          : activity,
    };
  };

  const commit = async (
    call: NoOwnerManageCall,
    revision: string | null,
    state: StoredState | null,
    change: {
      readonly activities: readonly unknown[];
      readonly recentRuns: readonly unknown[];
      readonly removedScheduleHistory?: readonly unknown[];
    },
    edit: AutomationEdit,
    keepRecent = false,
  ): Promise<string> => {
    const removedScheduleHistory =
      change.removedScheduleHistory ?? state?.removedScheduleHistory;
    const parsed = AutomationStateCommitSchema.safeParse({
      expectedRevision: revision,
      activities: asSaved(change.activities),
      recentRuns: change.recentRuns,
      ...(removedScheduleHistory !== undefined && {
        removedScheduleHistory: asSaved(removedScheduleHistory),
      }),
      ...(state?.pendingGrantRevocations !== undefined && {
        pendingGrantRevocations: state.pendingGrantRevocations,
      }),
    });
    if (!parsed.success) throw needsDesktopError('unreadable');
    if (keepRecent)
      parsed.data.recentRuns = keptRecentRuns(parsed.data.recentRuns);
    return (await call.store.commit(parsed.data, call.signal, edit, call.admit))
      .revision;
  };

  const deletesOver = (
    activities: readonly StoredActivity[],
    launch: UnattendedLaunchPorts,
    unread: (error: unknown) => void,
  ): ((activity: StoredActivity) => RemoteScheduleDeletes | undefined) => {
    let metadataUnreadable = false;
    const deletes = scheduleDeletesOver({
      activities,
      facts: scheduleFactsOver(launch, () => {
        metadataUnreadable = true;
      }),
      storedDocumentKind: (pipelineId) =>
        storedScheduleDocumentKind(ports.definitions(), pipelineId),
    });
    return (activity) => {
      metadataUnreadable = false;
      try {
        const answer = deletes(activity);
        return metadataUnreadable ? undefined : answer;
      } catch (error) {
        unread(error);
        return undefined;
      }
    };
  };

  const startReservedRun = async (
    call: NoOwnerManageCall,
    { revision, state }: AutomationStateResult,
    launch: UnattendedLaunch,
    activity: StoredActivity,
  ): Promise<AutomationManageResult> => {
    const { executionId } = launch.params;
    const { target } = launch;
    const startedAt = new Date().toISOString();
    const row = StoredAutomationRunSchema.safeParse({
      id: executionId,
      activityId: activity.id,
      activityName:
        typeof activity.name === 'string' ? activity.name : activity.id,
      scheduledFor: startedAt,
      manual: true,
      trigger: 'manual',
      executionLocation: 'local',
      status: 'running',
      startedAt,
      ...(target && { target: { ...target } }),
      result: {
        ...(target && {
          projectId: target.workspaceId,
          worktreeId: target.worktreeId,
        }),
        pipelineExecutionId: executionId,
      },
    });
    if (!row.success) throw needsDesktopError('unreadable');
    const run = row.data;
    const started = withDueTimeUsed(
      activity,
      storedRuns(state),
      new Date(startedAt),
    );
    const committed = await commit(
      call,
      revision,
      state,
      {
        activities: (state?.activities ?? []).map((entry) =>
          rowId(entry) === activity.id ? started : entry,
        ),
        recentRuns: [run, ...(state?.recentRuns ?? [])],
      },
      { kind: 'update', activityId: activity.id },
      true,
    );
    await call.store
      .append(run, call.signal)
      .catch((error: unknown) => warn('Run archive failed', error));
    const recheck = async (): Promise<boolean> => {
      try {
        if (!(await call.viewer.current())) return false;
        const { state: current } = await call.store.get(call.signal);
        if (!current) return false;
        const activities = storedActivities(current);
        return await manualStartAdmitted(ports.launch, {
          launch,
          activityId: activity.id,
          activities,
          complete: activities.length === current.activities.length,
          detached: call.detached,
          signal: call.signal,
        });
      } catch (error) {
        warn('Manual start admission failed', error);
        return false;
      }
    };
    try {
      await ports.manualStart.start(launch, call.signal, recheck);
      return { revision: committed, response: { ok: true, run } };
    } catch (error) {
      const refused = startError(error);
      let saved: Awaited<ReturnType<DaemonManualStartPort['state']>>;
      try {
        saved = await ports.manualStart.state(executionId);
      } catch (readError) {
        warn('Refused run state read failed', readError);
        return { revision: committed, response: { ok: false, error: refused } };
      }
      if (saved) return { revision: committed, response: { ok: true, run } };
      const settledAfterTheCallEnds = new AbortController().signal;
      const settled = await call.store
        .settle(
          { run: endedRun(run, 'failure', refused, Date.now()) },
          settledAfterTheCallEnds,
        )
        .catch((settleError: unknown) => {
          warn('Refused run settlement failed', settleError);
          return null;
        });
      return {
        revision: settled?.revision ?? committed,
        response: { ok: false, error: refused },
      };
    }
  };

  const startManual = async (
    call: NoOwnerManageCall,
    read: AutomationStateResult,
    launch: UnattendedLaunch,
    activity: StoredActivity,
  ): Promise<AutomationManageResult> => {
    const { executionId } = launch.params;
    const leavePlace = await ports.manualStart.reservePlace(executionId);
    if (!leavePlace)
      return {
        revision: read.revision,
        response: { ok: false, error: NO_PLACE },
      };
    const release = ports.manualStart.reserveStart(executionId);
    try {
      return await startReservedRun(call, read, launch, activity);
    } finally {
      release();
      leavePlace();
    }
  };

  const refusedRun = async (
    activity: StoredActivity,
    { store, signal }: Pick<NoOwnerManageCall, 'store' | 'signal'>,
  ): Promise<string | null> => {
    const refused = await ports.launch.pairedRefusal(activity, signal);
    if (refused === null) return null;
    const at = new Date().toISOString();
    const row = StoredAutomationRunSchema.safeParse({
      id: manualRunId(),
      activityId: activity.id,
      activityName:
        typeof activity.name === 'string' ? activity.name : activity.id,
      scheduledFor: at,
      manual: true,
      trigger: 'manual',
      executionLocation: 'local',
      status: 'running',
      startedAt: at,
    });
    if (!row.success) return refused;
    try {
      await store.append(row.data, signal);
      await store.settle(
        { run: endedRun(row.data, 'failure', refused, Date.now()) },
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      warn('Refused run record failed', error);
    }
    return refused;
  };

  const closed = async <T>(
    work: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof CanopyOperationError || signal.aborted) throw error;
      warn('Schedule manage read failed', error);
      throw needsDesktopError('unreadable');
    }
  };

  const createRefusedOver = async (
    request: unknown,
    read: CallRead,
    assumed?: Pick<ScheduleTargetPorts, 'taskRefusal'> &
      Pick<CallRead, 'recordKind'>,
  ): Promise<ScheduleManageRefusal | null> => {
    const actionsDir = await read.read.bundledActionsDir();
    const refusal = await createRefusal(request, {
      ...targetPorts(ports, read.read, actionsDir),
      activities: read.activities,
      facts: read.facts,
      recordKind: read.recordKind,
      ...assumed,
    });
    return refusal === null && read.metadataUnreadable()
      ? { kind: 'needsDesktop', reason: 'unreadable' }
      : refusal;
  };

  const newOwnedRecord = async (
    request: SupportedScheduleCreate,
    read: CallRead,
    viewer: NoOwnerManageCall['viewer'],
    deviceId: string,
  ): Promise<{
    readonly record: StoredActivity;
    readonly activities: readonly unknown[];
  } | null> => {
    const record = applyCreate(request, randomUUID(), {
      provenance: read.provenance,
      runs: read.runs,
      createdByAccountId: viewer.accountId,
      createdByDeviceId: deviceId,
    });
    const activities = [...(read.state?.activities ?? []), record];
    return (await viewer.owned(activities, record.id)).has(record.id)
      ? { record, activities }
      : null;
  };

  const targetRefusedByOwner = async (
    target: CreateTarget,
    read: CallRead,
    { viewer, appOpen }: NoOwnerWorkflowListCall,
  ): Promise<CreateRefusedFor | null> => {
    const request = sampleCreate(randomUUID(), target);
    const refused = await createRefusedByOwnership(viewer, request.action);
    if (refused !== null || appOpen) return refused;
    return (await newOwnedRecord(request, read, viewer, randomUUID())) === null
      ? 'organization'
      : null;
  };

  const projectRefusal = async (
    projectId: string,
    read: CallRead,
    call: NoOwnerWorkflowListCall,
  ): Promise<CreateRefusedFor | null> => {
    if (
      (await savedProject(ports.launch.dataRoot, projectId))?.type === 'cowork'
    )
      return 'refused';
    const tasks = await savedTasks(ports.launch.dataRoot, projectId);
    if (tasks.kind !== 'listed') return 'refused';
    for (const row of tasks.worktrees) {
      call.signal.throwIfAborted();
      const taskId = worktreeIdOfRow(row);
      const target = {
        kind: 'task',
        workspaceId: projectId,
        worktreeId: taskId,
        selectsCheckout: false,
      } as const;
      const task = await readScheduleTaskFact(target, read.read);
      if (
        !scheduleFactsRefuse(
          { name: projectId, pipelineId: projectId, target },
          { task },
          C0_SCHEDULE_CAPABILITIES,
        )
      )
        return targetRefusedByOwner(
          { kind: 'task', workspaceId: projectId, taskId },
          read,
          call,
        );
      if (typeof task === 'object' && !task.personalOwner)
        return 'organization';
    }
    return 'refused';
  };

  const schedulableProjects = async (
    read: CallRead,
    call: NoOwnerWorkflowListCall,
  ): Promise<SchedulableProjects> => {
    const verdicts = await Promise.all(
      [...new Set(call.projectIds)].map(async (id) => ({
        id,
        refusal: await projectRefusal(id, read, call).catch(
          (error: unknown): CreateRefusedFor => {
            call.signal.throwIfAborted();
            warn('Schedulable project read failed', error);
            return 'unreadable';
          },
        ),
      })),
    );
    return {
      ids: verdicts.flatMap(({ id, refusal }) =>
        refusal === null ? [id] : [],
      ),
      refusals: new Set(
        verdicts.flatMap(({ refusal }) => (refusal === null ? [] : [refusal])),
      ),
    };
  };

  const workflowRefusal = async (
    pipelineId: string,
    target: 'computer' | 'task',
    read: CallRead,
  ): Promise<CreateRefusedFor | null> => {
    const usableTask: UnattendedLaunchPorts = {
      ...read.read,
      task: (_workspaceId, worktreeId) =>
        Promise.resolve({ worktreeId, cwd: '', owner: 'personal' }),
    };
    const refusal = await createRefusedOver(
      sampleCreate(
        pipelineId,
        target === 'computer'
          ? { kind: 'global' }
          : { kind: 'task', workspaceId: randomUUID(), taskId: randomUUID() },
      ),
      read,
      {
        taskRefusal: () => Promise.resolve(null),
        recordKind: async (activity) =>
          (await recordKindOver(activity, read.activities, usableTask)).kind,
      },
    );
    if (refusal === null) return null;
    if (read.read.localMetadata(pipelineId) === 'unreadable')
      return 'unreadable';
    return refusal.kind === 'needsDesktop' ? refusal.reason : 'refused';
  };

  const admitted = async (
    request: unknown,
    read: CallRead,
  ): Promise<AdmittedCreate> => {
    const refusal = await createRefusedOver(request, read);
    if (refusal !== null)
      return { kind: 'refused', answer: answer(read.revision, refusal) };
    const parsed = SupportedScheduleCreateSchema.safeParse(request);
    if (!parsed.success) throw needsDesktopError('unsupported_request');
    const { pipelineId, inputs = {} } = parsed.data.action;
    const stored = read.read.userPipeline(pipelineId);
    if (
      !stored ||
      suppliedInputsReachScripts(
        stored.content,
        inputs,
        await read.read.bundledActionsDir(),
      )
    )
      throw needsDesktopError('unsupported_request');
    return { kind: 'admitted', request: parsed.data };
  };

  const setEnabledChecked = async (
    activity: StoredActivity,
    enabled: boolean,
    read: CallRead,
  ): Promise<ScheduleManageRefusal | null> => {
    const actionsDir = await read.read.bundledActionsDir();
    const refusal = await setEnabledRefusal(
      activity,
      enabled,
      await read.recordKind(activity),
      targetPorts(ports, read.read, actionsDir),
    );
    if (refusal === null && read.metadataUnreadable())
      throw needsDesktopError('unreadable');
    return refusal;
  };

  const runNowChecked = async (
    activity: StoredActivity,
    activities: readonly StoredActivity[],
    complete: boolean,
    kind: Awaited<ReturnType<typeof recordKindOver>>,
    running: (activityId: string) => boolean,
  ): Promise<ScheduleManageRefusal | null> => {
    const rollbackHeld = rollbackRule(
      ports.launch,
      await readRollbackEntries(ports.launch.dataRoot),
      activities,
      complete,
    )(activity);
    const refusal = runNowRefusal(activity, {
      ...kind,
      rollbackHeld,
      running: running(activity.id),
    });
    if (refusal !== null) return refusal;
    return installOpen(
      await ports.launch.holds.openInstalls().catch(() => null),
      activity,
    )
      ? { kind: 'needsDesktop', reason: 'install_holder' }
      : null;
  };

  return {
    admitCreate: (request, call) =>
      closed(
        () => admitted(request, session(call, call.viewer.executionContext)),
        call.signal,
      ),

    admitStart: (op, id, call) =>
      closed(async () => {
        const read = session(call, call.viewer.executionContext);
        for (const activity of read.activities) {
          if (activity.id !== id) continue;
          const refusal =
            op === 'runNow'
              ? await runNowChecked(
                  activity,
                  read.activities,
                  read.activities.length ===
                    (read.state?.activities.length ?? 0),
                  await recordKindOver(
                    read.inContext(activity),
                    read.activities,
                    read.read,
                  ),
                  read.isRunning,
                )
              : await setEnabledChecked(read.inContext(activity), true, read);
          if (refusal !== null) return answer(read.revision, refusal);
        }
        return null;
      }, call.signal),

    list: (_params, call) =>
      closed(async () => {
        const launch = metadataReadOnce(ports.launch);
        const read = session(
          call,
          call.detached() ? undefined : call.viewer.executionContext,
          launch,
        );
        const owned = await call.viewer.owned(read.state?.activities ?? []);
        const approval = await call.approval();
        const unread = (error: unknown): void =>
          warn('Schedule facts read failed', error);
        const deletesOf = deletesOver(read.activities, launch, unread);
        const timeZone = computerTimeZone();
        const names = await projectNames(ports.launch.dataRoot);
        const schedules: RemoteScheduleRow[] = [];
        for (const activity of read.activities) {
          if (!owned.has(activity.id)) continue;
          const { name, enabled, nextRunAt, workflowProvenance } = activity;
          if (typeof name !== 'string' || typeof enabled !== 'boolean')
            continue;
          const target = await remoteTargetOf(
            activity.action,
            approval,
            names,
            call.signal,
            unread,
          );
          if (
            await hidesProject(
              activity.action,
              target,
              approval,
              call.signal,
              unread,
            )
          ) {
            schedules.push(
              remoteScheduleRow(
                { id: activity.id, name: OTHER_PROJECT_SCHEDULE_NAME, enabled },
                {
                  kind: { supported: false, reason: 'project_target' },
                  target: OTHER_PROJECT,
                },
              ),
            );
            continue;
          }
          let kind: ScheduleKindAnswer;
          try {
            kind = await read.recordKind(read.inContext(activity));
          } catch {
            kind = { supported: false, reason: 'unreadable' };
          }
          schedules.push(
            remoteScheduleRow(
              {
                id: activity.id,
                name,
                enabled,
                ...(typeof nextRunAt === 'string' && { nextRunAt }),
              },
              {
                kind,
                addedBy: addedByIn(workflowProvenance, approval),
                timing: timingOf(activity.schedule),
                workflowName: workflowNameOf(
                  activity.action,
                  read.read,
                  unread,
                ),
                target,
                lastRunStatus: lastRunStatus(read.runs, activity.id),
                deletes: deletesOf(activity),
              },
            ),
          );
        }
        const response: RemoteScheduleList = {
          ok: true,
          ...(timeZone !== undefined && { timeZone }),
          schedules,
        };
        return { revision: read.revision, response: { ...response } };
      }, call.signal),

    listWorkflows: async (call) => {
      try {
        const read = session(
          call,
          call.appOpen ? call.viewer.executionContext : undefined,
          oneReadPerWorkflow(ports.launch),
        );
        return await listSchedulableWorkflows({
          library: () => storedWorkflowLibrary(ports.definitions()),
          own: call.viewer.workflows,
          installed: async (id) =>
            read.read.localMetadata(id) !== 'unreadable' &&
            (
              await findLocalInstallReceipt(
                join(
                  ports.launch.dataRoot,
                  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
                ),
                'pipelines',
                id,
              )
            )?.accountId === call.viewer.accountId,
          computerRefusal: () =>
            targetRefusedByOwner({ kind: 'global' }, read, call),
          projects: () => schedulableProjects(read, call),
          readAhead: (ids) =>
            ports.definitions().withStoredPipelineIndexSnapshot(() => {
              for (const id of ids) read.read.userPipeline(id);
            }),
          workflowRefusal: (id, target) => workflowRefusal(id, target, read),
          inputs: (id) => {
            const stored = read.read.userPipeline(id);
            return stored && scheduleInputs(stored.content);
          },
          organizationNeedsApp:
            !call.appOpen && !isPersonalContext(call.viewer.executionContext),
          signal: call.signal,
          warn,
        });
      } catch (error) {
        if (error instanceof CanopyOperationError || call.signal.aborted)
          throw error;
        warn('Schedulable workflow list failed', error);
        return noSchedulableWorkflows('unreadable');
      }
    },

    create: (params, call) =>
      closed(async () => {
        const read = session(call);
        const create = await admitted(params.request, read);
        if (create.kind === 'refused') return create.answer;
        const { request } = create;
        const { deviceId } = await call.approval();
        if (deviceId === undefined)
          throw needsDesktopError('unsupported_request');
        const created = await newOwnedRecord(
          request,
          read,
          call.viewer,
          deviceId,
        );
        if (created === null) throw needsDesktopError('organization');
        const { record, activities } = created;
        const { id } = record;
        const revision = await commit(
          call,
          read.revision,
          read.state,
          { activities, recentRuns: read.state?.recentRuns ?? [] },
          { kind: 'create', activityId: id },
        );
        const { pipelineId } = request.action;
        if (
          read.facts.pipelineSchedules([...read.activities, record], pipelineId)
            .length > 1
        )
          await ports
            .markWorkflowPage(pipelineId)
            .catch((error: unknown) =>
              warn('Workflow page mark failed', error),
            );
        return { revision, response: { ok: true, id } };
      }, call.signal),

    setEnabled: ({ id, enabled }, call) =>
      closed(async () => {
        const read = session(call);
        const stored = read.activities.find((activity) => activity.id === id);
        if (stored === undefined)
          return {
            revision: read.revision,
            response: { ok: false, error: AUTOMATION_MANAGE_NOT_FOUND_MESSAGE },
          };
        const refusal = await setEnabledChecked(stored, enabled, read);
        if (refusal !== null) return answer(read.revision, refusal);
        const record = applySetEnabled(stored, enabled, {
          provenance: read.provenance,
          runs: read.runs,
        });
        if (record === null) throw needsDesktopError('unreadable');
        const revision = await commit(
          call,
          read.revision,
          read.state,
          {
            activities: (read.state?.activities ?? []).map((row) =>
              rowId(row) === id ? record : row,
            ),
            recentRuns: read.state?.recentRuns ?? [],
          },
          { kind: 'update', activityId: id },
        );
        return { revision, response: { ok: true } };
      }, call.signal),

    delete: (params, call) =>
      closed(async () => {
        const read = session(call);
        const refusal = await deleteRefusal(params, {
          activities: read.activities,
          facts: read.facts,
          isRunning: read.isRunning,
          storedDocumentKind: (pipelineId) =>
            storedScheduleDocumentKind(ports.definitions(), pipelineId),
          recordKind: read.recordKind,
        });
        if (refusal !== null) return answer(read.revision, refusal);
        if (read.metadataUnreadable()) throw needsDesktopError('unreadable');
        const { id } = params;
        const removed = applyDelete(
          { activities: read.activities, recentRuns: [] },
          id,
          { provenance: read.provenance },
        );
        if (removed === null) throw needsDesktopError('unreadable');
        const history = read.state?.removedScheduleHistory;
        if (history !== undefined && !Array.isArray(history))
          throw needsDesktopError('unreadable');
        const revision = await commit(
          call,
          read.revision,
          read.state,
          {
            activities: (read.state?.activities ?? []).filter(
              (row) => rowId(row) !== id,
            ),
            recentRuns: (read.state?.recentRuns ?? []).filter(
              (row) => rowActivityId(row) !== id,
            ),
            removedScheduleHistory: [
              ...(history ?? []),
              ...removed.removedScheduleHistory,
            ].slice(-RETAINED_REMOVED_SCHEDULES),
          },
          { kind: 'delete', activityId: id },
        );
        await call.store
          .deleteRuns(id, call.signal)
          .catch((error: unknown) => warn('Run archive delete failed', error));
        return { revision, response: { ok: true } };
      }, call.signal),

    recordRefusedRun: async (id, call) => {
      const { state } = call.read;
      const activity =
        state && storedActivities(state).find((entry) => entry.id === id);
      return activity ? refusedRun(activity, call) : null;
    },

    runNow: ({ id }, call) =>
      closed(async () => {
        const read = session(call);
        const activity = read.activities.find((entry) => entry.id === id);
        if (activity === undefined)
          return {
            revision: read.revision,
            response: { ok: false, error: AUTOMATION_MANAGE_NOT_FOUND_MESSAGE },
          };
        const refused = await refusedRun(activity, call);
        if (refused !== null)
          return {
            revision: read.revision,
            response: { ok: false, error: refused },
          };
        const first = await runNowChecked(
          activity,
          read.activities,
          read.activities.length === (read.state?.activities.length ?? 0),
          await recordKindOver(activity, read.activities, read.read),
          read.isRunning,
        );
        if (first !== null) return answer(read.revision, first);
        const launch = await buildUnattendedLaunch(
          activity,
          manualRunId(),
          read.read,
          call.signal,
        );
        if (launch === null) throw needsDesktopError('unreadable');
        const again = await call.store.get(call.signal);
        const activities = again.state ? storedActivities(again.state) : [];
        const fresh = activities.find((entry) => entry.id === id);
        const owned = await call.viewer.owned(
          again.state?.activities ?? [],
          id,
        );
        if (fresh === undefined || !owned.has(id))
          return {
            revision: again.revision,
            response: { ok: false, error: AUTOMATION_MANAGE_NOT_FOUND_MESSAGE },
          };
        const runs = storedRuns(again.state);
        const complete =
          activities.length === (again.state?.activities.length ?? 0);
        const second = await runNowChecked(
          fresh,
          activities,
          complete,
          await recordKindOver(fresh, activities, onceEach(ports.launch)),
          (activityId) => holdsActivity(runs, activityId),
        );
        if (second !== null) return answer(again.revision, second);
        await call.pairedAction(fresh.action);
        const admitted = await manualStartAdmitted(ports.launch, {
          launch,
          activityId: id,
          activities,
          complete,
          detached: call.detached,
          signal: call.signal,
        });
        if (!call.detached()) return null;
        if (!admitted) throw needsDesktopError('unreadable');
        return startManual(call, again, launch, fresh);
      }, call.signal),
  };
}

export function daemonWorkflowPageMarker(options: {
  readonly dataRoot: string;
  readonly definitions: () => PipelineDefinitionStore;
}): NoOwnerManagePorts['markWorkflowPage'] {
  let service:
    | ReturnType<typeof createPipelineLocalMetadataService>
    | undefined;
  const keep = (pipelineId: string): void => {
    service ??= createPipelineLocalMetadataService({
      store: createDaemonPipelineLocalMetadataStore(options.dataRoot),
      codec: DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
      fence: createPipelineLocalMetadataFence(options.definitions()),
    });
    const { outcome } = service.update({
      definitionId: pipelineId,
      patches: [{ kind: 'workflowPage' }],
    });
    if (outcome !== 'written' && outcome !== 'unchanged')
      throw new Error(`The workflow page wasn't kept (${outcome}).`);
  };
  return (pipelineId) => Promise.resolve().then(() => keep(pipelineId));
}
