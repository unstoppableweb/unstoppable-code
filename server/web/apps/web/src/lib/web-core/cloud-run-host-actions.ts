import 'server-only';
import { createHash } from 'node:crypto';
import {
  WORKER_PIPELINE_HOST_FILES_MAX,
  WORKER_PIPELINE_HOST_FILE_NAME_PATTERN,
  WorkerPipelineHostResultSchema,
  type WorkerPipelineHostActionRequest,
  type WorkerPipelineHostFile,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import type { SidebarItemGroupColor } from '@canopy/protocol/sidebar';
import {
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type { CloudHostAction } from './cloud-runner-host-requests';

type FailureReason = Extract<
  WorkerPipelineHostResult,
  { status: 'failure' }
>['failureReason'];

export class CloudHostRefusal extends Error {
  constructor(
    readonly failureReason: Exclude<FailureReason, null>,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'CloudHostRefusal';
  }
}

export type CloudHostNotGroupedReason =
  | 'group_limit_reached'
  | 'item_not_groupable'
  | 'group_not_found'
  | 'group_assignment_failed';

export type CloudHostGrouping =
  | {
      readonly grouped: true;
      readonly groupId: string;
      readonly groupName: string;
      readonly created: boolean;
    }
  | { readonly grouped: false; readonly reason: CloudHostNotGroupedReason };

export interface CloudHostPerson {
  readonly userId: number;
  readonly principalId: string;
  readonly personalOrganizationExternalId: string | null;
}

export interface CloudHostProject {
  readonly kind: 'REPOSITORY' | 'COWORK';
  readonly ownerOrganizationExternalId: string | null;
}

export interface CloudHostSetup {
  readonly scriptKey: string;
  readonly repositoryId: string | null;
  readonly status:
    | 'pending'
    | 'running'
    | 'stopping'
    | 'succeeded'
    | 'failed'
    | 'blocked';
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string | null;
  readonly runKey: string | null;
}

export interface CloudHostWorktree {
  readonly worktreeId: string;
  readonly projectId: string;
  readonly branchName: string;
  readonly createdAt: string;
  readonly state: 'pending' | 'ready' | 'failed';
  readonly setups: readonly CloudHostSetup[];
}

export interface CloudHostWorktreeCreate {
  readonly projectId: string;
  readonly key: string;
  readonly branch?: string;
  readonly existingBranch?: string;
  readonly baseBranch?: string;
  readonly baseWorktreeId?: string;
}

export interface CloudRunHostPorts {
  once(
    executionId: string,
    key: string,
    params: WorkerPipelineHostActionRequest,
    run: () => Promise<WorkerPipelineHostResult>,
  ): Promise<WorkerPipelineHostResult>;
  person(initiatorId: string | null): Promise<CloudHostPerson | null>;
  project(
    person: CloudHostPerson,
    projectId: string,
  ): Promise<CloudHostProject | null>;
  worktree(
    person: CloudHostPerson,
    projectId: string,
    worktreeId: string,
  ): Promise<CloudHostWorktree | null>;
  createWorktree(
    person: CloudHostPerson,
    create: CloudHostWorktreeCreate,
  ): Promise<{ readonly worktreeId: string }>;
  taskItem(
    person: CloudHostPerson,
    projectId: string,
    taskId: string,
  ): Promise<string | null>;
  joinNamedGroup(
    person: CloudHostPerson,
    projectId: string,
    itemId: string,
    name: string,
    color?: SidebarItemGroupColor,
  ): Promise<CloudHostGrouping>;
  joinGroup(
    person: CloudHostPerson,
    projectId: string,
    itemId: string,
    groupId: string,
  ): Promise<CloudHostGrouping>;
  leaveGroup(
    person: CloudHostPerson,
    projectId: string,
    itemId: string,
  ): Promise<CloudHostNotGroupedReason | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface CloudRunHostRun {
  readonly executionId: string;
  readonly owner: string | null;
  readonly person: CloudHostPerson | null;
}

export const CLOUD_HOST_SETUP_POLL_MS = 3_000;
export const CLOUD_HOST_GROUP_READY_GRACE_MS = 120_000;
export const CLOUD_HOST_DEADLINE_MARGIN_MS = 10_000;

const SETUP_RESULTS_FILE = 'setup-results.json';
const SINGLE_REPO_LOG_FILE = 'setup.log';

function projectUnavailable(projectId: string): string {
  return `Project \`${projectId}\` isn't available to this pipeline`;
}

function taskNotInProject(taskId: string, projectId: string): string {
  return `Task \`${taskId}\` isn't in project \`${projectId}\``;
}

export function cloudHostRequestKey(requestId: string): string {
  return `host-${createHash('sha256').update(requestId).digest('hex')}`;
}

function failure(
  failureReason: Exclude<FailureReason, null>,
  message: string,
  outputs: Record<string, string>,
  files?: readonly WorkerPipelineHostFile[],
): WorkerPipelineHostResult {
  return {
    status: 'failure',
    failureReason,
    message,
    outputs,
    ...(files !== undefined && files.length > 0 ? { files: [...files] } : {}),
  };
}

function emptyCreateWorktreeOutputs(): Record<string, string> {
  return {
    project_id: '',
    task_id: '',
    workspace_id: '',
    worktree_id: '',
    branch_name: '',
    created_at: '',
    setup_state: '',
    setup_exit_code: '',
    group_id: '',
    group_created: 'false',
    grouped: 'false',
    not_grouped_reason: '',
  };
}

function emptyMoveToGroupOutputs(): Record<string, string> {
  return {
    group_id: '',
    group_name: '',
    group_created: 'false',
    grouped: 'false',
    not_grouped_reason: '',
  };
}

function groupOutputs(grouping: CloudHostGrouping): Record<string, string> {
  return grouping.grouped
    ? {
        group_id: grouping.groupId,
        group_name: grouping.groupName,
        group_created: String(grouping.created),
        grouped: 'true',
        not_grouped_reason: '',
      }
    : {
        group_id: '',
        group_name: '',
        group_created: 'false',
        grouped: 'false',
        not_grouped_reason: grouping.reason,
      };
}

export async function ownedCloudHostProject(
  ports: Pick<CloudRunHostPorts, 'project'>,
  run: CloudRunHostRun,
  projectId: string,
): Promise<{ person: CloudHostPerson; project: CloudHostProject }> {
  const owner: WorkspaceContext | null =
    run.owner === null ? null : parseWorkspaceContext(run.owner);
  if (owner === null || run.person === null)
    throw new CloudHostRefusal(
      'owner_context_unavailable',
      `Project \`${projectId}\` can't be checked right now. Try again.`,
    );
  const { person } = run;
  const project = await ports.project(person, projectId);
  if (project === null)
    throw new CloudHostRefusal('not_found', projectUnavailable(projectId));
  const personal = person.personalOrganizationExternalId?.toLowerCase() ?? null;
  const ownerKey = (organizationId: string | null): string =>
    organizationId === null || organizationId.toLowerCase() === personal
      ? 'personal'
      : `org:${organizationId.toLowerCase()}`;
  if (
    ownerKey(project.ownerOrganizationExternalId) !==
    ownerKey(owner.kind === 'personal' ? null : owner.organizationId)
  )
    throw new CloudHostRefusal('not_found', projectUnavailable(projectId));
  return { person, project };
}

async function moveToGroup(
  ports: CloudRunHostPorts,
  run: CloudRunHostRun,
  request: Extract<
    WorkerPipelineHostActionRequest,
    { action: 'move-to-group' }
  >,
  signal: AbortSignal | undefined,
): Promise<WorkerPipelineHostResult> {
  const { task, target } = request;
  if (task.kind === 'bot')
    throw new CloudHostRefusal(
      'unsupported_action',
      'Bots only run in the desktop app.',
    );
  const { person } = await ownedCloudHostProject(ports, run, task.projectId);
  const itemId = await ports.taskItem(person, task.projectId, task.taskId);
  if (itemId === null)
    throw new CloudHostRefusal(
      'not_found',
      taskNotInProject(task.taskId, task.projectId),
    );
  signal?.throwIfAborted();
  switch (target.kind) {
    case 'remove': {
      const refused = await ports.leaveGroup(person, task.projectId, itemId);
      return {
        status: 'success',
        outputs: {
          ...emptyMoveToGroupOutputs(),
          not_grouped_reason: refused ?? 'removed',
        },
      };
    }
    case 'id':
      return {
        status: 'success',
        outputs: groupOutputs(
          await ports.joinGroup(person, task.projectId, itemId, target.groupId),
        ),
      };
    case 'name':
      return {
        status: 'success',
        outputs: groupOutputs(
          await ports.joinNamedGroup(
            person,
            task.projectId,
            itemId,
            target.name,
            target.color,
          ),
        ),
      };
  }
}

type SetupState =
  | 'started'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'none_configured';

function settled(setup: CloudHostSetup): boolean {
  return (
    setup.status === 'succeeded' ||
    setup.status === 'failed' ||
    setup.status === 'blocked'
  );
}

function setupBad(setup: CloudHostSetup): boolean {
  return setup.status === 'failed' || setup.status === 'blocked';
}

function logFileName(setup: CloudHostSetup, index: number, single: boolean) {
  if (single) return SINGLE_REPO_LOG_FILE;
  const repository = (setup.repositoryId ?? 'project')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .slice(0, 80);
  const name = `setup-${index + 1}-${repository}.log`;
  return WORKER_PIPELINE_HOST_FILE_NAME_PATTERN.test(name)
    ? name
    : `setup-${index + 1}.log`;
}

const LOG_TEXT_MAX = 200 * 1024;

function tail(text: string): string {
  return text.length <= LOG_TEXT_MAX ? text : text.slice(-LOG_TEXT_MAX);
}

function setupFiles(
  projectId: string,
  worktree: CloudHostWorktree,
  state: SetupState,
  logFor: CloudHostSetup | undefined,
): WorkerPipelineHostFile[] {
  const single = worktree.setups.length === 1;
  const named = worktree.setups.map((setup, index) => ({
    setup,
    name: setup.output === null ? '' : logFileName(setup, index, single),
  }));
  const kept = new Set(
    [
      ...named.filter(({ setup }) => setup === logFor),
      ...named.filter(({ setup }) => setup !== logFor),
    ]
      .filter(({ name }) => name !== '')
      .slice(0, WORKER_PIPELINE_HOST_FILES_MAX - 1)
      .map(({ setup }) => setup),
  );
  const logs = named.map(({ setup, name }) => ({
    setup,
    name: kept.has(setup) ? name : '',
  }));
  const files: WorkerPipelineHostFile[] = logs.flatMap(({ setup, name }) =>
    name === ''
      ? []
      : [
          {
            ...(setup === logFor ? { output: 'setup_log_file' as const } : {}),
            name,
            text: tail(setup.output ?? ''),
          },
        ],
  );
  if (worktree.setups.length === 0) return files;
  const body = {
    version: 1,
    project_id: projectId,
    task_id: worktree.worktreeId,
    setup_state: state,
    scripts: logs.map(({ setup, name }) => ({
      script_key: setup.scriptKey,
      run_id: setup.runKey ?? '',
      target: setup.repositoryId === null ? 'project' : 'workspace-repo',
      lifecycle: 'setup',
      repo_id: setup.repositoryId,
      state: settled(setup)
        ? setup.status === 'succeeded'
          ? 'succeeded'
          : setup.timedOut
            ? 'timed_out'
            : 'failed'
        : 'running',
      exit_code: setup.exitCode,
      timed_out: setup.timedOut,
      log_file: name,
    })),
  };
  return [
    ...files,
    {
      output: 'setup_results_file',
      name: SETUP_RESULTS_FILE,
      text: `${JSON.stringify(body, null, 2)}\n`,
    },
  ];
}

function identityOutputs(
  projectId: string,
  worktree: CloudHostWorktree,
  grouping: CloudHostGrouping | null,
): Record<string, string> {
  return {
    ...emptyCreateWorktreeOutputs(),
    project_id: projectId,
    workspace_id: projectId,
    task_id: worktree.worktreeId,
    worktree_id: worktree.worktreeId,
    branch_name: worktree.branchName,
    created_at: worktree.createdAt,
    ...(grouping === null
      ? {}
      : Object.fromEntries(
          Object.entries(groupOutputs(grouping)).filter(
            ([key]) => key !== 'group_name',
          ),
        )),
  };
}

async function afterCreate(
  ports: CloudRunHostPorts,
  person: CloudHostPerson,
  request: Extract<
    WorkerPipelineHostActionRequest,
    { action: 'create-worktree' }
  >,
  worktreeId: string,
  grouping: CloudHostGrouping | null,
  deadlineAt: number,
  signal: AbortSignal | undefined,
): Promise<WorkerPipelineHostResult> {
  const { projectId } = request;
  const read = async (): Promise<CloudHostWorktree> => {
    const worktree = await ports.worktree(person, projectId, worktreeId);
    if (worktree === null)
      throw new CloudHostRefusal(
        'target_not_ready',
        `Task \`${worktreeId}\` in project \`${projectId}\` was removed after this step created it; check the project`,
      );
    return worktree;
  };
  let worktree = await read();
  const result = (
    state: SetupState | '',
    extra: {
      readonly exitCode?: number | null;
      readonly logFor?: CloudHostSetup;
    } = {},
  ) => {
    const files =
      state === '' ? [] : setupFiles(projectId, worktree, state, extra.logFor);
    return {
      outputs: {
        ...identityOutputs(projectId, worktree, grouping),
        setup_state: state,
        setup_exit_code:
          extra.exitCode === undefined || extra.exitCode === null
            ? ''
            : String(extra.exitCode),
      },
      files,
    };
  };
  const verdict = (): WorkerPipelineHostResult => {
    const bad = worktree.setups.find(
      (setup) => setupBad(setup) || !settled(setup),
    );
    if (bad !== undefined) {
      const timedOut = bad.timedOut;
      const { outputs, files } = result(timedOut ? 'timed_out' : 'failed', {
        exitCode: bad.exitCode,
        logFor: bad,
      });
      return failure(
        timedOut ? 'setup_timed_out' : 'setup_failed',
        timedOut
          ? `Setup for task \`${worktreeId}\` timed out; check its setup log`
          : `Setup for task \`${worktreeId}\` failed; check its setup log`,
        outputs,
        files,
      );
    }
    if (worktree.state === 'failed') {
      const { outputs } = result('');
      return failure(
        'target_not_ready',
        `Task \`${worktreeId}\` in project \`${projectId}\` couldn't be set up; check the project`,
        outputs,
      );
    }
    if (worktree.setups.length === 0) {
      const { outputs } = result('none_configured');
      return { status: 'success', outputs };
    }
    const single = worktree.setups.length === 1;
    const { outputs, files } = result('succeeded', {
      exitCode: 0,
      ...(single && { logFor: worktree.setups[0] }),
    });
    return {
      status: 'success',
      outputs,
      ...(files.length > 0 ? { files } : {}),
    };
  };
  if (worktree.state === 'failed') return verdict();
  if (request.setup !== 'run_and_wait') {
    const bad = worktree.setups.find(setupBad);
    const state: SetupState =
      worktree.state === 'ready' && worktree.setups.length === 0
        ? 'none_configured'
        : bad !== undefined
          ? 'failed'
          : worktree.setups.length > 0 && worktree.setups.every(settled)
            ? 'succeeded'
            : 'started';
    const { outputs, files } = result(state, {
      ...(bad !== undefined && { exitCode: bad.exitCode, logFor: bad }),
    });
    return {
      status: 'success',
      outputs,
      ...(files.length > 0 ? { files } : {}),
    };
  }
  const waitUntil = deadlineAt - CLOUD_HOST_DEADLINE_MARGIN_MS;
  while (worktree.state === 'pending' || !worktree.setups.every(settled)) {
    if (worktree.state === 'failed') break;
    if (ports.now() + CLOUD_HOST_SETUP_POLL_MS > waitUntil) {
      const running = worktree.setups.find((setup) => !settled(setup));
      const { outputs, files } = result(
        'timed_out',
        running === undefined ? {} : { logFor: running },
      );
      return failure(
        'setup_timed_out',
        `Setup for task \`${worktreeId}\` didn't finish before the step timed out; it keeps running in the cloud`,
        outputs,
        files,
      );
    }
    signal?.throwIfAborted();
    await ports.sleep(CLOUD_HOST_SETUP_POLL_MS);
    worktree = await read();
  }
  return verdict();
}

async function createWorktree(
  ports: CloudRunHostPorts,
  run: CloudRunHostRun,
  hostRequest: WorkerPipelineHostRequest,
  request: Extract<
    WorkerPipelineHostActionRequest,
    { action: 'create-worktree' }
  >,
  signal: AbortSignal | undefined,
): Promise<WorkerPipelineHostResult> {
  const { projectId } = request;
  const { person, project } = await ownedCloudHostProject(
    ports,
    run,
    projectId,
  );
  if (project.kind === 'COWORK')
    throw new CloudHostRefusal(
      'unsupported_action',
      `Project \`${projectId}\` doesn't support worktrees. Use create-project-entry.`,
    );
  if (request.repair)
    throw new CloudHostRefusal(
      'validation_failed',
      'create-worktree "repair" only runs in the desktop app',
    );
  if (request.restoreClaudeMd === true)
    throw new CloudHostRefusal(
      'validation_failed',
      'create-worktree "restore_claude_md" only runs in the desktop app',
    );
  const { branch } = request;
  signal?.throwIfAborted();
  const created = await ports.createWorktree(person, {
    projectId,
    key: `${cloudHostRequestKey(hostRequest.requestId)}-worktree`,
    ...(branch.kind === 'new' ? { branch: branch.name } : {}),
    ...(branch.kind === 'existing' ? { existingBranch: branch.name } : {}),
    ...(request.baseBranch !== undefined
      ? { baseBranch: request.baseBranch }
      : {}),
    ...(request.baseTaskId !== undefined
      ? { baseWorktreeId: request.baseTaskId }
      : {}),
  });
  const deadlineAt = Date.parse(hostRequest.deadlineAt);
  let grouping: CloudHostGrouping | null = null;
  const { group } = request;
  if (group !== undefined) {
    const join = async (): Promise<CloudHostGrouping> => {
      signal?.throwIfAborted();
      const itemId = await ports
        .taskItem(person, projectId, created.worktreeId)
        .catch(() => null);
      signal?.throwIfAborted();
      return itemId === null
        ? { grouped: false, reason: 'item_not_groupable' }
        : ports
            .joinNamedGroup(person, projectId, itemId, group)
            .catch((): CloudHostGrouping => ({
              grouped: false,
              reason: 'group_assignment_failed',
            }));
    };
    grouping = await join();
    let readySince: number | null = null;
    while (
      !grouping.grouped &&
      grouping.reason === 'item_not_groupable' &&
      ports.now() + CLOUD_HOST_SETUP_POLL_MS <=
        deadlineAt - CLOUD_HOST_DEADLINE_MARGIN_MS &&
      (readySince === null ||
        ports.now() - readySince < CLOUD_HOST_GROUP_READY_GRACE_MS)
    ) {
      signal?.throwIfAborted();
      await ports.sleep(CLOUD_HOST_SETUP_POLL_MS);
      const worktree = await ports.worktree(
        person,
        projectId,
        created.worktreeId,
      );
      if (worktree === null || worktree.state === 'failed') break;
      if (worktree.state === 'pending') continue;
      readySince ??= ports.now();
      grouping = await join();
    }
  }
  return afterCreate(
    ports,
    person,
    request,
    created.worktreeId,
    grouping,
    deadlineAt,
    signal,
  );
}

function emptyOutputsFor(
  action: WorkerPipelineHostActionRequest['action'],
): Record<string, string> {
  return action === 'create-worktree'
    ? emptyCreateWorktreeOutputs()
    : emptyMoveToGroupOutputs();
}

function keyedAction(
  ports: CloudRunHostPorts,
  run: CloudRunHostRun,
  answer: (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal | undefined,
  ) => Promise<WorkerPipelineHostResult>,
): CloudHostAction {
  return (request, signal) =>
    ports.once(
      run.executionId,
      cloudHostRequestKey(request.requestId),
      request.request,
      async () => {
        let result: WorkerPipelineHostResult;
        try {
          result = await answer(request, signal);
        } catch (error) {
          if (!(error instanceof CloudHostRefusal)) throw error;
          result = failure(
            error.failureReason,
            error.message,
            emptyOutputsFor(request.request.action),
          );
        }
        if (!WorkerPipelineHostResultSchema.safeParse(result).success)
          throw new Error('The cloud host step answered an invalid result.');
        return result;
      },
    );
}

export function cloudRunHostActions(
  run: CloudRunHostRun,
  ports: CloudRunHostPorts,
): {
  readonly 'create-worktree': CloudHostAction;
  readonly 'move-to-group': CloudHostAction;
} {
  return {
    'create-worktree': keyedAction(ports, run, async (request, signal) => {
      const action = request.request;
      if (action.action !== 'create-worktree')
        throw new Error('Not a create-worktree request.');
      return createWorktree(ports, run, request, action, signal);
    }),
    'move-to-group': keyedAction(ports, run, async (request, signal) => {
      const action = request.request;
      if (action.action !== 'move-to-group')
        throw new Error('Not a move-to-group request.');
      return moveToGroup(ports, run, action, signal);
    }),
  };
}
