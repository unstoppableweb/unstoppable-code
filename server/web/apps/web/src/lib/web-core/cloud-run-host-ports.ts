// ---------------------------------------------------------------------------
// What a cloud run's host steps act on in production (CAN-6780): the web
// core's idempotency store, the run person's cloud projects and worktrees,
// `core.worktree.create`, and the projects' sidebar item groups. The steps
// themselves are `cloud-run-host-actions.ts`.
// ---------------------------------------------------------------------------

import 'server-only';
import { WorkerPipelineHostResultSchema } from '@canopy/protocol/canopy-core';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { getDefaultBrand } from '@/lib/brand';
import { prisma } from '@/lib/prisma';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import {
  CloudHostRefusal,
  type CloudHostGrouping,
  type CloudHostNotGroupedReason,
  type CloudHostPerson,
  type CloudHostSetup,
  type CloudHostWorktree,
  type CloudHostWorktreeCreate,
  type CloudRunHostPorts,
} from './cloud-run-host-actions';
import { WebCoreError } from './operations';

/** The person a run's host steps act as: its initiator, `user:<uuid>`. */
const PERSON = /^user:([0-9a-f-]{36})$/i;

/** The operation a host request's recorded result is kept under. */
const HOST_REQUEST_OPERATION = {
  name: 'worker.pipeline.hostRequest.respond',
  result: WorkerPipelineHostResultSchema,
} as const;

/** The account each person was loaded from, for the creates made as them. */
const accounts = new WeakMap<CloudHostPerson, CurrentAccountUser>();

/** The account a run's person was loaded from, for calls made as them. */
export function cloudHostAccount(person: CloudHostPerson): CurrentAccountUser {
  const account = accounts.get(person);
  if (account === undefined) throw new Error('Unknown run person.');
  return account;
}

function sameId(left: string, right: string): boolean {
  return isUuid(left) && isUuid(right)
    ? canonicalizeUuid(left) === canonicalizeUuid(right)
    : left === right;
}

async function isMissing(error: unknown): Promise<boolean> {
  const { CloudNotFoundError } = await import('@/lib/cloud/cloud-errors');
  return error instanceof CloudNotFoundError;
}

/** A cloud setup status as the steps read it; null for a manual, idle one. */
function hostSetup(script: {
  readonly scriptKey: string;
  readonly repository?: { readonly externalId: string };
  readonly setup: {
    readonly manual?: boolean;
    readonly status: CloudHostSetup['status'];
    readonly exitCode: number | null;
    readonly output: string | null;
    readonly timedOut?: boolean;
    readonly runKey?: string;
  };
}): CloudHostSetup | null {
  // A command added after creation waits for the person to run it.
  if (script.setup.manual === true) return null;
  return {
    scriptKey: script.scriptKey,
    repositoryId: script.repository?.externalId ?? null,
    status: script.setup.status,
    exitCode: script.setup.exitCode,
    timedOut: script.setup.timedOut === true,
    output: script.setup.output,
    runKey: script.setup.runKey ?? null,
  };
}

async function readWorktree(
  person: CloudHostPerson,
  projectId: string,
  worktreeId: string,
): Promise<CloudHostWorktree | null> {
  if (!isUuid(worktreeId)) return null;
  const [{ getCloudWorktree }, { cloudWorktreeSetupScripts }] =
    await Promise.all([
      import('@/lib/cloud/cloud-worktrees'),
      import('@/lib/cloud/cloud-worktree-setup-scripts'),
    ]);
  // The read that settles each setup's run from Core first, so a wait sees
  // a setup end as soon as Core does.
  let summary: Awaited<ReturnType<typeof getCloudWorktree>>;
  try {
    summary = await getCloudWorktree(person.userId, worktreeId);
  } catch (error) {
    if (await isMissing(error)) return null;
    throw error;
  }
  if (!sameId(summary.workspaceId, projectId)) return null;
  return {
    worktreeId: summary.externalId,
    projectId: summary.workspaceId,
    branchName: summary.repositories[0]?.branchName ?? '',
    createdAt: new Date(summary.createdAtMs).toISOString(),
    state:
      summary.state === 'CREATING'
        ? 'pending'
        : summary.state === 'READY'
          ? 'ready'
          : 'failed',
    setups: cloudWorktreeSetupScripts(summary).flatMap((script) => {
      const setup = hostSetup(script);
      return setup === null ? [] : [setup];
    }),
  };
}

/**
 * A web core refusal of the create, as the step's typed failure. The
 * project was found before the create, so a missing worktree is the base
 * task, named as desktop names it.
 */
function createRefusal(
  error: WebCoreError,
  create: CloudHostWorktreeCreate,
): CloudHostRefusal | null {
  const { kind, message } = error.payload;
  switch (kind) {
    case 'not_found':
      return new CloudHostRefusal(
        'not_found',
        create.baseWorktreeId === undefined
          ? message
          : `Task \`${create.baseWorktreeId}\` isn't in project \`${create.projectId}\``,
      );
    case 'invalid_argument':
      return new CloudHostRefusal('validation_failed', message);
    // Capacity, provisioning and state refusals: the target can't take
    // the create now.
    case 'failed_precondition':
    case 'conflict':
    case 'already_exists':
    case 'resource_exhausted':
    case 'unavailable':
      return new CloudHostRefusal(
        'target_not_ready',
        message,
        error.payload.retry.kind === 'same_idempotency_key',
      );
    case 'capability_unavailable':
      return new CloudHostRefusal('unsupported_action', message);
    default:
      return null;
  }
}

async function notGroupedReason(
  error: unknown,
): Promise<CloudHostNotGroupedReason | null> {
  const [{ CloudItemGroupConflictError }, { CloudItemGroupRevisionError }] =
    await Promise.all([
      import('@/lib/cloud/cloud-item-group-model'),
      import('@/lib/cloud/cloud-item-group-service'),
    ]);
  if (await isMissing(error)) return 'item_not_groupable';
  if (error instanceof CloudItemGroupRevisionError)
    return 'group_assignment_failed';
  if (!(error instanceof CloudItemGroupConflictError)) return null;
  switch (error.code) {
    case 'group_limit':
      return 'group_limit_reached';
    case 'group_missing':
      return 'group_not_found';
    case 'item_unavailable':
    case 'item_groups_unavailable':
      return 'item_not_groupable';
    case 'name_required':
      return 'group_assignment_failed';
  }
}

/** A group change that never fails the step (D12). */
async function grouping(
  change: () => Promise<CloudHostGrouping>,
): Promise<CloudHostGrouping> {
  try {
    return await change();
  } catch (error) {
    const reason = await notGroupedReason(error);
    if (reason === null) throw error;
    return { grouped: false, reason };
  }
}

/** Moves one item, retrying once when the groups changed meanwhile. */
async function moveItem(
  person: CloudHostPerson,
  projectId: string,
  itemId: string,
  groupId: string | null,
): Promise<string> {
  const { cloudItemGroups, CloudItemGroupRevisionError } =
    await import('@/lib/cloud/cloud-item-group-service');
  for (let attempt = 0; ; attempt += 1) {
    const state = await cloudItemGroups(person.userId, projectId);
    try {
      const after = await cloudItemGroups(person.userId, projectId, {
        expectedRevision: state.revision,
        operation: { type: 'moveItem', itemId, groupId },
      });
      return after.groups.find((group) => group.id === groupId)?.name ?? '';
    } catch (error) {
      if (attempt > 0 || !(error instanceof CloudItemGroupRevisionError))
        throw error;
    }
  }
}

export const PRISMA_CLOUD_RUN_HOST_PORTS: CloudRunHostPorts = {
  async once(executionId, key, params, run) {
    const { withIdempotency } = await import('./idempotency');
    return withIdempotency(
      // Scoped to the run: its request ids never repeat in another one.
      { principalId: `cloud-run:${executionId}` },
      HOST_REQUEST_OPERATION,
      key,
      params,
      run,
    );
  },

  async person(initiatorId) {
    const externalId = PERSON.exec(initiatorId ?? '')?.[1]?.toLowerCase();
    if (externalId === undefined) return null;
    const row = await prisma.user.findUnique({
      where: { externalId },
      select: { id: true },
    });
    if (row === null) return null;
    const { loadCurrentAccountUser } =
      await import('@/lib/account/auth-gate-service');
    const account = await loadCurrentAccountUser(row.id);
    if (account === null) return null;
    const person: CloudHostPerson = {
      userId: account.id,
      principalId: `user:${account.externalId}`,
      personalOrganizationExternalId: account.personalOrganizationExternalId,
    };
    accounts.set(person, account);
    return person;
  },

  async project(person, projectId) {
    if (!isUuid(projectId)) return null;
    const { getOwnedWorkspace } = await import('@/lib/cloud/cloud-service');
    try {
      const project = await getOwnedWorkspace(person.userId, projectId);
      return {
        kind: project.executionKind,
        ownerOrganizationExternalId:
          project.ownerOrganization?.externalId ?? null,
      };
    } catch (error) {
      if (await isMissing(error)) return null;
      throw error;
    }
  },

  worktree: readWorktree,

  async createWorktree(person, create) {
    const { createWebCoreWorktree } = await import('./workspace-lifecycle');
    try {
      const created = await createWebCoreWorktree(
        {
          principalId: person.principalId,
          brandId: getDefaultBrand().id,
          user: cloudHostAccount(person),
        },
        {
          workspaceId: create.projectId,
          ...(create.branch === undefined ? {} : { branch: create.branch }),
          ...(create.existingBranch === undefined
            ? {}
            : { existingBranch: create.existingBranch }),
          ...(create.baseBranch === undefined
            ? {}
            : { baseBranch: create.baseBranch }),
          ...(create.baseWorktreeId === undefined
            ? {}
            : { baseWorktreeId: create.baseWorktreeId }),
          _meta: { idempotencyKey: create.key },
        },
      );
      if (created.worktreeId === undefined)
        throw new Error('The create answered no worktree.');
      return { worktreeId: created.worktreeId };
    } catch (error) {
      const refusal =
        error instanceof WebCoreError ? createRefusal(error, create) : null;
      throw refusal ?? error;
    }
  },

  async taskItem(person, projectId, taskId) {
    if (!isUuid(projectId) || !isUuid(taskId)) return null;
    const project = canonicalizeUuid(projectId);
    const task = canonicalizeUuid(taskId);
    const worktree = await prisma.cloudWorktree.findFirst({
      where: {
        externalId: task,
        cloudWorkspace: {
          externalId: project,
          account: { userId: person.userId },
        },
      },
      select: { rootChatExternalId: true },
    });
    if (worktree !== null) return worktree.rootChatExternalId;
    // A Cowork task is its own root chat.
    const chat = await prisma.cloudChat.findFirst({
      where: {
        externalId: task,
        taskChatExternalId: null,
        workspace: {
          externalId: project,
          account: { userId: person.userId },
        },
      },
      select: { externalId: true },
    });
    return chat?.externalId ?? null;
  },

  joinNamedGroup(person, projectId, itemId, name, color) {
    return grouping(async () => {
      const { assignCloudItemToNamedGroup } =
        await import('@/lib/cloud/cloud-item-group-service');
      const { group, created } = await assignCloudItemToNamedGroup(
        person.userId,
        projectId,
        { itemId, name, ...(color === undefined ? {} : { color }) },
      );
      return {
        grouped: true,
        groupId: group.id,
        groupName: group.name,
        created,
      };
    });
  },

  joinGroup(person, projectId, itemId, groupId) {
    return grouping(async () => ({
      grouped: true,
      groupId,
      groupName: await moveItem(person, projectId, itemId, groupId),
      created: false,
    }));
  },

  async leaveGroup(person, projectId, itemId) {
    // Leaving never fails the step (D12): a refusal is reported instead.
    try {
      await moveItem(person, projectId, itemId, null);
      return null;
    } catch (error) {
      const reason = await notGroupedReason(error);
      if (reason === null) throw error;
      return reason;
    }
  },

  now: () => Date.now(),
  sleep: (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
};
