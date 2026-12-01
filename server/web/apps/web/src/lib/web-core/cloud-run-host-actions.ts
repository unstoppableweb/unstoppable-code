// ---------------------------------------------------------------------------
// The host steps a cloud run's web core runs (CAN-6780, plan CP-31).
//
// A cloud run's host steps (`runs.using: host`) reach the web core as
// `worker.pipeline.hostRequests` items (CP-20). These are the cloud's own
// answers for `create-worktree` and `move-to-group`, with the inputs the
// executor's shared parsers produced, desktop's outputs and its
// `failure_reason` codes:
//
// - `create-worktree` creates through `core.worktree.create` as the run's
//   person, on a new, existing or based branch (`branch`, `existing_branch`,
//   `base_branch`, `base_task_id`), then joins `group` (D12). Core runs a
//   cloud worktree's project setup commands when it makes its sandbox, so
//   `worktree_setup` can't keep them from running: `skip` and `run` answer
//   once the create is accepted, with the setup state seen then, and
//   `run_and_wait` waits for every repository's setup, failing the step
//   `setup_failed` or `setup_timed_out` as desktop does (D18). The
//   worktree is kept either way.
// - `move-to-group` moves the task's sidebar item, the root chat of a
//   worktree or a Cowork task, into a named group (made when missing), a
//   group by id, or out of its group. A group problem never fails the step
//   (D12).
//
// Paths never cross: `path` is `''`, and the setup's output and results go
// back as files the runner writes into the step's own folder, which it
// names in `setup_log_file` and `setup_results_file`.
//
// Each request runs once under its request id in the web core's idempotency
// store, which takes the place of desktop's `attempt.json`: the same id
// again, from a runner that resubscribed or a host that retried, gets the
// recorded result. Targets are checked against the run's recorded owner,
// never the runner's word: another owner's project reads as missing (D10).
// ---------------------------------------------------------------------------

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

/**
 * A typed refusal a port throws; the action answers it as a failure.
 * `retryable` marks one the target asked to be retried with the same key
 * (a capacity limit, a create still in progress): a step still fails on it,
 * but a caller that retries on its own, as a schedule's firing does, may.
 */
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

/** Why a task was not grouped (desktop's `not_grouped_reason`). */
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

/** The person a run acts as, and the facts its owner check reads. */
export interface CloudHostPerson {
  readonly userId: number;
  readonly principalId: string;
  readonly personalOrganizationExternalId: string | null;
}

/** A cloud project as the steps see it. */
export interface CloudHostProject {
  readonly kind: 'REPOSITORY' | 'COWORK';
  /** The organization that owns it, or null for a Personal project. */
  readonly ownerOrganizationExternalId: string | null;
}

/** One repository's setup, or a single-repository worktree's own. */
export interface CloudHostSetup {
  /** The setup's script key: `project:setup` or `workspace-repo:<id>:setup`. */
  readonly scriptKey: string;
  /** Null for the worktree's own setup. */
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
  /** Core's key for the run. */
  readonly runKey: string | null;
}

/** A cloud worktree as the steps see it. */
export interface CloudHostWorktree {
  readonly worktreeId: string;
  readonly projectId: string;
  readonly branchName: string;
  readonly createdAt: string;
  readonly state: 'pending' | 'ready' | 'failed';
  /** Its setups, each repository's in a multi-repository worktree. */
  readonly setups: readonly CloudHostSetup[];
}

export interface CloudHostWorktreeCreate {
  readonly projectId: string;
  /** The create's idempotency key, derived from the request id. */
  readonly key: string;
  readonly branch?: string;
  readonly existingBranch?: string;
  readonly baseBranch?: string;
  readonly baseWorktreeId?: string;
}

/** What the steps do in the cloud; Prisma and the web core in production. */
export interface CloudRunHostPorts {
  /**
   * Runs `run` once for `key` within the run, or answers the result it
   * recorded; the same key with other params is refused.
   */
  once(
    executionId: string,
    key: string,
    params: WorkerPipelineHostActionRequest,
    run: () => Promise<WorkerPipelineHostResult>,
  ): Promise<WorkerPipelineHostResult>;
  /** The run's person from its recorded initiator; null when it has none. */
  person(initiatorId: string | null): Promise<CloudHostPerson | null>;
  /** The person's project, or null when they have none by that id. */
  project(
    person: CloudHostPerson,
    projectId: string,
  ): Promise<CloudHostProject | null>;
  /** The project's worktree, or null when it has none by that id. */
  worktree(
    person: CloudHostPerson,
    projectId: string,
    worktreeId: string,
  ): Promise<CloudHostWorktree | null>;
  /** Creates through `core.worktree.create`; throws CloudHostRefusal. */
  createWorktree(
    person: CloudHostPerson,
    create: CloudHostWorktreeCreate,
  ): Promise<{ readonly worktreeId: string }>;
  /** The sidebar item a task is, or null when the project has no such task. */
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
  /** Null once the item is out of every group; why not, when it isn't. */
  leaveGroup(
    person: CloudHostPerson,
    projectId: string,
    itemId: string,
  ): Promise<CloudHostNotGroupedReason | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** The run a request belongs to, as the web core recorded it. */
export interface CloudRunHostRun {
  readonly executionId: string;
  /** The run's recorded owner (`personal`, `org:<id>`), or null. */
  readonly owner: string | null;
  /** The run's person, or null when it has none. */
  readonly person: CloudHostPerson | null;
}

/** How often `run_and_wait` reads the worktree again. */
export const CLOUD_HOST_SETUP_POLL_MS = 3_000;
/**
 * How long past a new worktree's readiness its step waits for the worktree's
 * root chat to join the sidebar, so it can be grouped.
 */
export const CLOUD_HOST_GROUP_READY_GRACE_MS = 120_000;
/**
 * How long before the step's deadline `run_and_wait` stops waiting, so the
 * runner has its answer while it still waits for one.
 */
export const CLOUD_HOST_DEADLINE_MARGIN_MS = 10_000;

const SETUP_RESULTS_FILE = 'setup-results.json';
const SINGLE_REPO_LOG_FILE = 'setup.log';

function projectUnavailable(projectId: string): string {
  return `Project \`${projectId}\` isn't available to this pipeline`;
}

function taskNotInProject(taskId: string, projectId: string): string {
  return `Task \`${taskId}\` isn't in project \`${projectId}\``;
}

/** The key a request runs under: its request id, bounded for the store. */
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

// The executor's empty outputs, less the host-path ones the runner sets.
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

/**
 * The project, checked against the run's owner: another owner's reads as
 * missing, and a run whose owner or person can't be read can't reach one.
 */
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
  // The project's owner must be the run's owner itself (D10): a Personal
  // project is not the organization's, though an organization's members
  // see it. The person's Personal organization is their Personal owner.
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

// ---------------------------------------------------------------------------
// move-to-group
// ---------------------------------------------------------------------------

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
      'The Orchestrator only runs in the desktop app.',
    );
  const { person } = await ownedCloudHostProject(ports, run, task.projectId);
  const itemId = await ports.taskItem(person, task.projectId, task.taskId);
  if (itemId === null)
    throw new CloudHostRefusal(
      'not_found',
      taskNotInProject(task.taskId, task.projectId),
    );
  // A withdrawn step changes nothing.
  signal?.throwIfAborted();
  switch (target.kind) {
    case 'remove': {
      // A removal the groups refuse is reported, as desktop reports it
      // (D12); the step still succeeds.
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

// ---------------------------------------------------------------------------
// create-worktree
// ---------------------------------------------------------------------------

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

/** A setup's log file name: one segment, unique within the step. */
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

/** The longest part of a setup's output kept in its log file. */
const LOG_TEXT_MAX = 200 * 1024;

function tail(text: string): string {
  return text.length <= LOG_TEXT_MAX ? text : text.slice(-LOG_TEXT_MAX);
}

/**
 * The setup's files: each setup's output as its log, and the per-repository
 * results (desktop's `setup-results.json` layout) once any setup started.
 * At most WORKER_PIPELINE_HOST_FILES_MAX: the results and the log the step
 * names come first, and a log past the limit is left out (its `log_file`
 * is `''`), so the runner always takes the answer.
 */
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
  // The named log first, then the others in order, while there is room
  // beside the results file.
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
    // create-worktree reports its group as desktop's does: no group_name.
    ...(grouping === null
      ? {}
      : Object.fromEntries(
          Object.entries(groupOutputs(grouping)).filter(
            ([key]) => key !== 'group_name',
          ),
        )),
  };
}

/** The result once the create was accepted, by `worktree_setup`. */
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
  // `''`: the worktree failed before any setup was seen.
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
  /**
   * The verdict once every setup settled or the worktree failed: a setup
   * that failed or timed out fails the step (D18), a worktree that failed
   * without one can't be used, and otherwise setup is done.
   */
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
  // A worktree that already failed can't be used, whatever the mode.
  if (worktree.state === 'failed') return verdict();
  if (request.setup !== 'run_and_wait') {
    // Core runs the project's setup when it makes the sandbox; the step
    // answers with what it sees now (D9 in the cloud).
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
  // run_and_wait: every setup settles, the worktree fails, or the deadline.
  const waitUntil = deadlineAt - CLOUD_HOST_DEADLINE_MARGIN_MS;
  while (worktree.state === 'pending' || !worktree.setups.every(settled)) {
    if (worktree.state === 'failed') break;
    if (ports.now() + CLOUD_HOST_SETUP_POLL_MS > waitUntil) {
      // The running setup's output so far, as desktop copies a partial log.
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
    // A withdrawn step stops waiting.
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
  // Desktop-only inputs: a cloud project has no workspace root to repair
  // and no CLAUDE.md to restore.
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
  // The base task is resolved by the keyed create itself, once its key had
  // its chance to replay, so a retry of a create that succeeded replays
  // even after the base is gone.
  const { branch } = request;
  // A withdrawn step creates nothing.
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
  // Creating never removes a group, and a group problem never fails the
  // step (D12).
  const deadlineAt = Date.parse(hostRequest.deadlineAt);
  let grouping: CloudHostGrouping | null = null;
  const { group } = request;
  if (group !== undefined) {
    const join = async (): Promise<CloudHostGrouping> => {
      signal?.throwIfAborted();
      const itemId = await ports
        .taskItem(person, projectId, created.worktreeId)
        .catch(() => null);
      // Withdrawn while the task was looked up: no group change.
      signal?.throwIfAborted();
      return itemId === null
        ? { grouped: false, reason: 'item_not_groupable' }
        : ports.joinNamedGroup(person, projectId, itemId, group).catch(
            (): CloudHostGrouping => ({
              grouped: false,
              reason: 'group_assignment_failed',
            }),
          );
    };
    grouping = await join();
    // A create still provisioning has no groupable task yet: its root chat
    // joins the sidebar once it is ready, which can be a little after the
    // worktree is. Wait for that within the step's deadline, and for at
    // most CLOUD_HOST_GROUP_READY_GRACE_MS past the worktree's readiness,
    // trying again on each read.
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

// ---------------------------------------------------------------------------
// The actions
// ---------------------------------------------------------------------------

function emptyOutputsFor(
  action: WorkerPipelineHostActionRequest['action'],
): Record<string, string> {
  return action === 'create-worktree'
    ? emptyCreateWorktreeOutputs()
    : emptyMoveToGroupOutputs();
}

/** One action, run once under its request id; a refusal is a typed failure. */
function keyedAction(
  ports: CloudRunHostPorts,
  run: CloudRunHostRun,
  answer: (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal | undefined,
  ) => Promise<WorkerPipelineHostResult>,
): CloudHostAction {
  // A withdrawn request's abort is thrown, so nothing is recorded for it.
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
        // Never record an answer the runner would refuse: it would be
        // replayed to every retry.
        if (!WorkerPipelineHostResultSchema.safeParse(result).success)
          throw new Error('The cloud host step answered an invalid result.');
        return result;
      },
    );
}

/**
 * The host actions the web core runs for one cloud run. An action without
 * one here is refused `unsupported_action` (`settleCloudHostRequest`).
 */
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
