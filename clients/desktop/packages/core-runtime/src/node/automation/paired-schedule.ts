import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PAIRED_RUN_STOPPED_DEVICE_MESSAGE,
  PAIRED_RUN_STOPPED_PROJECT_MESSAGE,
  PAIRED_SCHEDULE_PROJECT_MESSAGE,
  PAIRED_SCHEDULE_UNPAIRED_MESSAGE,
  PAIRED_SCHEDULE_UNREADABLE_MESSAGE,
  type ServedSchedulableWorkflowInput,
} from '@canopy/protocol/automations/schedule-manage';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  createdFromPairedDevice,
  normalizeWorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { CanopyOperationError } from '../../runtime/errors';
import { isRecord } from '../type-guards';
import {
  worktreeIdOfRow,
  worktreeStorageKeyOfRow,
} from '../w5/worktree-storage-keys';
import {
  readWorkspaceIndex,
  readWorktreeList,
  type WorkspaceFileRead,
  type WorktreeListRead,
} from '../workspace/read-formats';

export { pickedInputs } from '../pipeline/store/schedule-inputs';

export interface PairingInputs {
  readonly taskId?: string;
  readonly chatId?: string;
}

export interface PickedInput {
  readonly picker:
    | NonNullable<ServedSchedulableWorkflowInput['hint-picker']>
    | 'unknown';
  readonly input?: string;
  readonly value?: string;
}

export interface PairingReachPorts {
  readonly resolve: (
    inputs: PairingInputs,
    workspaceIds: readonly string[],
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  readonly picked: (pipelineId: string) => readonly PickedInput[] | null;
}

export type PairingReach = 'approved' | 'refused' | 'unreadable' | 'unscoped';

export type PairedDeviceProjects = (
  deviceId: string,
) => Promise<readonly string[] | undefined>;

type PairingScope =
  | { readonly kind: 'unreadable' | 'unscoped' | 'refused' }
  | {
      readonly kind: 'scoped';
      readonly projects: readonly string[];
      readonly holds: readonly PairingInputs[];
    };

const SHAPE_REFUSED_CREATE_RUNS_NOTHING: PairingScope = {
  kind: 'scoped',
  projects: [],
  holds: [],
};

export function named(value: unknown): string | undefined | null {
  if (value === undefined || value === '') return undefined;
  return typeof value === 'string' ? value : null;
}

export function pairingInputs(
  value: unknown,
): (PairingInputs & { readonly projectId?: string }) | null {
  const inputs = value ?? {};
  if (!isRecord(inputs)) return null;
  const projectId = named(inputs.project_id);
  const taskId = named(inputs.task_id);
  const chatId = named(inputs.chat_id);
  if (projectId === null || taskId === null || chatId === null) return null;
  return {
    ...(projectId !== undefined && { projectId }),
    ...(taskId !== undefined && { taskId }),
    ...(chatId !== undefined && { chatId }),
  };
}

function pairingScope(
  action: unknown,
  picked: PairingReachPorts['picked'],
): PairingScope {
  if (action === undefined) return SHAPE_REFUSED_CREATE_RUNS_NOTHING;
  if (!isRecord(action) || action.type !== 'worktree_pipeline')
    return { kind: 'unscoped' };
  const projects: string[] = [];
  const { target } = action;
  const runsInItsWorkspace = !isRecord(target) || target.kind !== 'global';
  if (runsInItsWorkspace) {
    const workspaceId = named(action.workspaceId);
    if (typeof workspaceId !== 'string') return { kind: 'refused' };
    projects.push(workspaceId);
  }
  const scoped = pairingInputs(action.inputs);
  if (scoped === null) return { kind: 'refused' };
  const { projectId, ...inputs } = scoped;
  if (projectId !== undefined) projects.push(projectId);
  const holds: PairingInputs[] =
    inputs.taskId === undefined && inputs.chatId === undefined ? [] : [inputs];
  if ((action.pipelineSource ?? 'user') === 'user') {
    const pipelineId = named(action.pipelineId);
    const pickers =
      typeof pipelineId === 'string' ? picked(pipelineId) : undefined;
    if (!pickers) return { kind: 'unreadable' };
    const supplied = isRecord(action.inputs) ? action.inputs : {};
    for (const { picker, input, value: unsupplied } of pickers) {
      const given = input === undefined ? undefined : named(supplied[input]);
      const value = given === undefined ? unsupplied : given;
      if (value === undefined) continue;
      if (value === null || picker === 'bot' || picker === 'unknown')
        return { kind: 'refused' };
      if (picker === 'project') projects.push(value);
      else
        holds.push(picker === 'task' ? { taskId: value } : { chatId: value });
    }
  }
  return { kind: 'scoped', projects, holds };
}

export async function pairingReach(
  action: unknown,
  { picked, resolve }: PairingReachPorts,
  workspaceIds: readonly string[],
  signal: AbortSignal,
): Promise<PairingReach> {
  const scope = pairingScope(action, picked);
  if (scope.kind !== 'scoped') return scope.kind;
  if (!scope.projects.every((id) => workspaceIds.includes(id)))
    return 'refused';
  for (const inputs of scope.holds) {
    let project: string | undefined;
    try {
      project = await resolve(inputs, workspaceIds, signal);
    } catch (error) {
      if (error instanceof CanopyOperationError || signal.aborted) throw error;
      return 'unreadable';
    }
    if (project === undefined || !workspaceIds.includes(project))
      return 'refused';
  }
  return 'approved';
}

export function madeFromPairedDevice(schedule: {
  readonly createdByDeviceId?: unknown;
  readonly workflowProvenance?: unknown;
}): boolean {
  return (
    schedule.createdByDeviceId !== undefined ||
    createdFromPairedDevice(
      normalizeWorkflowProvenanceLog(schedule.workflowProvenance),
    )
  );
}

export async function pairedScheduleRefusal(
  schedule: {
    readonly createdByDeviceId?: unknown;
    readonly workflowProvenance?: unknown;
    readonly action?: unknown;
  },
  ports: PairingReachPorts & { readonly projects: PairedDeviceProjects },
  signal: AbortSignal,
): Promise<string | null> {
  if (!madeFromPairedDevice(schedule)) return null;
  const deviceId = named(schedule.createdByDeviceId);
  if (typeof deviceId !== 'string') return PAIRED_SCHEDULE_UNPAIRED_MESSAGE;
  try {
    const projects = await ports.projects(deviceId);
    if (projects === undefined) return PAIRED_SCHEDULE_UNPAIRED_MESSAGE;
    if (projects.length === 0) return PAIRED_SCHEDULE_PROJECT_MESSAGE;
    const reach = await pairingReach(schedule.action, ports, projects, signal);
    switch (reach) {
      case 'approved':
        return null;
      case 'refused':
        return PAIRED_SCHEDULE_PROJECT_MESSAGE;
      default:
        return PAIRED_SCHEDULE_UNREADABLE_MESSAGE;
    }
  } catch {
    signal.throwIfAborted();
    return PAIRED_SCHEDULE_UNREADABLE_MESSAGE;
  }
}

export interface PairedRunRefusal {
  readonly reason: 'not_found' | 'owner_context_unavailable';
  readonly message: string;
}

export const PAIRED_RUN_UNREADABLE: PairedRunRefusal = {
  reason: 'owner_context_unavailable',
  message: PAIRED_SCHEDULE_UNREADABLE_MESSAGE,
};

async function approvedNow(
  deviceId: string,
  projects: PairedDeviceProjects,
): Promise<
  | { readonly approved: readonly string[] }
  | { readonly refused: PairedRunRefusal }
> {
  let approved: readonly string[] | undefined;
  try {
    approved = await projects(deviceId);
  } catch {
    return { refused: PAIRED_RUN_UNREADABLE };
  }
  return approved === undefined
    ? {
        refused: {
          reason: 'not_found',
          message: PAIRED_SCHEDULE_UNPAIRED_MESSAGE,
        },
      }
    : { approved };
}

export async function pairedRunRefusal(
  deviceId: string,
  projectId: string | undefined,
  projects: PairedDeviceProjects,
): Promise<PairedRunRefusal | null> {
  const now = await approvedNow(deviceId, projects);
  if ('refused' in now) return now.refused;
  return projectId !== undefined && now.approved.includes(projectId)
    ? null
    : { reason: 'not_found', message: PAIRED_SCHEDULE_PROJECT_MESSAGE };
}

export async function pairedContinueRefusal(
  deviceId: string,
  projectIds: readonly string[],
  projects: PairedDeviceProjects,
): Promise<PairedRunRefusal | null> {
  if (projectIds.length === 0) {
    const now = await approvedNow(deviceId, projects);
    return 'refused' in now ? now.refused : null;
  }
  for (const projectId of projectIds) {
    const refused = await pairedRunRefusal(deviceId, projectId, projects);
    if (refused !== null) return refused;
  }
  return null;
}

export interface PairedRun {
  readonly id: string;
  readonly project_id?: string | undefined;
  readonly target?:
    | { readonly scope: string; readonly workspace_id?: string }
    | undefined;
  readonly parent_execution_id?: string | undefined;
  readonly initiator?:
    | { readonly kind: string; readonly pairedDeviceId?: string }
    | undefined;
  readonly paired_device_id?: string | undefined;
}

export type LoadPairedRun = (executionId: string) => Promise<PairedRun | null>;

function ownProjects({ project_id, target }: PairedRun): string[] {
  const named = [
    project_id,
    target?.scope === 'worktree' ? target.workspace_id : undefined,
  ].filter((id) => id !== undefined);
  return [...new Set(named)];
}

export async function pairedRunProjects(
  started: PairedRun,
  loadRun: LoadPairedRun,
): Promise<string[]> {
  const seen = new Set([started.id]);
  let run = started;
  for (;;) {
    const projects = ownProjects(run);
    const parentId = run.parent_execution_id;
    if (projects.length > 0 || parentId === undefined) return projects;
    const parent = seen.has(parentId) ? null : await loadRun(parentId);
    if (parent === null) throw new Error('The parent run is missing.');
    seen.add(parentId);
    run = parent;
  }
}

export function pairedRunDevices({
  initiator,
  paired_device_id,
}: PairedRun): ReadonlySet<string> {
  return new Set(
    [initiator?.pairedDeviceId, paired_device_id].filter(
      (id) => id !== undefined,
    ),
  );
}

export async function pairedAccessLost(
  run: PairedRun,
  ports: {
    readonly projects: PairedDeviceProjects;
    readonly loadRun: LoadPairedRun;
  },
): Promise<string | null> {
  for (const deviceId of pairedRunDevices(run)) {
    const approved = await ports.projects(deviceId);
    if (approved === undefined) return PAIRED_RUN_STOPPED_DEVICE_MESSAGE;
    const projects = await pairedRunProjects(run, ports.loadRun);
    if (!projects.every((id) => approved.includes(id)))
      return PAIRED_RUN_STOPPED_PROJECT_MESSAGE;
  }
  return null;
}

export async function readText(path: string): Promise<WorkspaceFileRead> {
  try {
    return { state: 'present', raw: await readFile(path, 'utf8') };
  } catch (error) {
    return Reflect.get(Object(error), 'code') === 'ENOENT'
      ? { state: 'absent' }
      : { state: 'unreadable' };
  }
}

export async function savedProject(
  dataRoot: string,
  projectId: string,
): Promise<
  { readonly type: 'single-repo' | 'multi-repo' | 'cowork' } | undefined
> {
  if (isBotProjectId(projectId))
    throw new Error('A Bot project is resolved by the desktop app.');
  const index = readWorkspaceIndex(
    await readText(join(dataRoot, 'workspaces', 'index.json')),
    () => undefined,
  );
  if (index.authority === 'unreadable')
    throw new Error('The project list is unreadable.');
  const entry = index.entries.find(({ id }) => id === projectId);
  if (entry === undefined && index.authority === 'partial')
    throw new Error('The project list is partly unreadable.');
  return entry;
}

type SavedTask = Extract<
  WorktreeListRead,
  { authority: 'ok' }
>['worktrees'][number];

export async function savedTasks(
  dataRoot: string,
  projectId: string,
): Promise<
  | { readonly kind: 'project_missing' }
  | { readonly kind: 'list_missing' }
  | {
      readonly kind: 'listed';
      readonly worktrees: readonly SavedTask[];
      readonly complete: boolean;
    }
> {
  const project = await savedProject(dataRoot, projectId);
  if (project === undefined) return { kind: 'project_missing' };
  if (project.type === 'cowork')
    throw new Error("A Chat project's tasks are read by the desktop app.");
  const list = readWorktreeList(
    await readText(join(dataRoot, 'workspaces', projectId, 'worktrees.json')),
    projectId,
  );
  if (list.authority === 'absent') return { kind: 'list_missing' };
  if (list.authority === 'unreadable')
    throw new Error("The project's tasks are unreadable.");
  return { kind: 'listed', worktrees: list.worktrees, complete: list.complete };
}

export const savesTask = (row: SavedTask, taskId: string): boolean =>
  worktreeIdOfRow(row) === taskId || worktreeStorageKeyOfRow(row) === taskId;

export function pairingResolver(
  dataRoot: string,
  taskChatIds: (
    projectId: string,
    taskId: string,
  ) => Promise<readonly string[]>,
): PairingReachPorts['resolve'] {
  const holds = async (
    projectId: string,
    { taskId, chatId }: PairingInputs,
  ): Promise<boolean> => {
    const tasks = await savedTasks(dataRoot, projectId);
    if (tasks.kind !== 'listed') return false;
    const matching =
      taskId === undefined
        ? tasks.worktrees
        : tasks.worktrees.filter((row) => savesTask(row, taskId));
    if (taskId !== undefined && matching.length > 0)
      return (
        chatId === undefined ||
        (await taskChatIds(projectId, taskId)).includes(chatId)
      );
    if (taskId === undefined && chatId !== undefined)
      for (const row of matching)
        if (
          (await taskChatIds(projectId, worktreeIdOfRow(row))).includes(chatId)
        )
          return true;
    if (!tasks.complete)
      throw new Error("The project's tasks are partly unreadable.");
    return false;
  };
  return async (inputs, workspaceIds, signal) => {
    let unreadable = false;
    for (const projectId of new Set(workspaceIds)) {
      signal.throwIfAborted();
      try {
        if (await holds(projectId, inputs)) return projectId;
      } catch {
        signal.throwIfAborted();
        unreadable = true;
      }
    }
    if (unreadable) throw new Error('An approved project is unreadable.');
    return undefined;
  };
}
