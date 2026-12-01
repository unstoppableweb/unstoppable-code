import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import {
  CloudNotFoundError,
  getOwnedChat,
  getOwnedWorkspace,
  type OwnedChat,
  type OwnedWorkspace,
} from '@/lib/cloud/cloud-service';
import {
  resolveCloudChatAccess,
  type CloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../../../generated/client';
import { mintCloudEntityIds } from '../../cloud-entity-identities';
import {
  cloudProjectOrganizationId,
  projectNotSelected,
  resolveCloudOrganization,
  selectedCloudProjectIds,
} from './common';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import type { OrganizationTarget } from '../../organization-target';

export const CLOUD_WORK_ENTRY_TASK_IDENTITY_NAMESPACE = 'cloud-work-entry-task';

export type CloudTaskAccessMode = 'read' | 'write' | 'view';

export type CloudTaskResolveOptions = {
  readonly mode?: CloudTaskAccessMode;
  readonly includeArchived?: boolean;
};

const CLOUD_WORKTREE_TASK_SELECT = {
  id: true,
  externalId: true,
  cloudWorkspaceId: true,
  label: true,
  hidden: true,
  state: true,
  stateErrorCode: true,
  rootChatExternalId: true,
  gitCoreSessionId: true,
  coreSandboxId: true,
  archivedAt: true,
  expiresAt: true,
  purgedAt: true,
  corePurgedAt: true,
  lifecycleRevision: true,
  lastActivityAt: true,
  createdAt: true,
  updatedAt: true,
  cloudWorkspace: {
    select: {
      externalId: true,
      archivedAt: true,
      purgedAt: true,
      executionKind: true,
      account: { select: { userId: true } },
      ownerOrganization: { select: { id: true, externalId: true } },
    },
  },
} as const satisfies Prisma.CloudWorktreeSelect;

const CLOUD_WORK_ENTRY_IDENTITY_SELECT = {
  id: true,
  externalId: true,
  userId: true,
  entityKind: true,
  parentNamespace: true,
  localId: true,
  qualifiedLocalIdHash: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.AgentCloudEntityIdentitySelect;

const CLOUD_WORK_ENTRY_OWNER_CHAT_SELECT = {
  id: true,
  externalId: true,
  workspaceId: true,
  taskChatExternalId: true,
  title: true,
  archivedAt: true,
  expiresAt: true,
  purgedAt: true,
  provisioningState: true,
  createdAt: true,
  updatedAt: true,
  workspace: {
    select: {
      externalId: true,
      archivedAt: true,
      purgedAt: true,
      executionKind: true,
      account: { select: { userId: true } },
      ownerOrganization: { select: { id: true, externalId: true } },
    },
  },
} as const satisfies Prisma.CloudChatSelect;

const ARCHIVED_TASK_CHAT_SELECT = {
  externalId: true,
  title: true,
  coreAgentSessionId: true,
  boundCoreSandboxId: true,
  activeCapabilityBundleDigest: true,
  pendingCapabilityBundleDigest: true,
  capabilityBundleStateVersion: true,
  workspace: {
    select: {
      externalId: true,
      coreSandboxId: true,
      ownerOrganizationId: true,
      ownerOrganization: { select: { id: true, externalId: true } },
      executionKind: true,
      account: {
        select: {
          userId: true,
          coreContextAccountId: true,
          user: { select: { isAnonymous: true } },
        },
      },
    },
  },
} as const satisfies Prisma.CloudChatSelect;

export type CloudWorktreeTaskRow = Prisma.CloudWorktreeGetPayload<{
  select: typeof CLOUD_WORKTREE_TASK_SELECT;
}>;

export type CloudWorkEntryOwnerChatRow = Prisma.CloudChatGetPayload<{
  select: typeof CLOUD_WORK_ENTRY_OWNER_CHAT_SELECT;
}>;

export type CloudWorkEntryTaskRow = Prisma.AgentCloudEntityIdentityGetPayload<{
  select: typeof CLOUD_WORK_ENTRY_IDENTITY_SELECT;
}> & {
  readonly ownerChat: CloudWorkEntryOwnerChatRow;
};

export type CloudArchivedTaskChatRow = Prisma.CloudChatGetPayload<{
  select: typeof ARCHIVED_TASK_CHAT_SELECT;
}>;

export type CloudWorktreeTask = {
  readonly kind: 'worktree';
  readonly taskId: string;
  readonly row: CloudWorktreeTaskRow;
};

export type CloudWorkEntryTask = {
  readonly kind: 'work_entry';
  readonly taskId: string;
  readonly row: CloudWorkEntryTaskRow;
};

export type ResolvedCloudTask = CloudWorktreeTask | CloudWorkEntryTask;

export type CloudTaskAccess = 'owner' | 'shared';

export type ResolvedCloudTaskData = {
  readonly task: ResolvedCloudTask;
  readonly workspace: OwnedWorkspace;
  readonly organization: OrganizationTarget | null;
  readonly access: CloudTaskAccess;
};

export type CloudTaskResolution =
  | ({ readonly ok: true } & ResolvedCloudTaskData)
  | { readonly ok: false; readonly error: ToolError };

export type CloudTaskChatResolution =
  | ({ readonly ok: true } & ResolvedCloudTaskData & {
        readonly chat: OwnedChat;
      })
  | { readonly ok: false; readonly error: ToolError };

type TaskAccessResolution =
  | {
      readonly ok: true;
      readonly access: CloudTaskAccess;
      readonly sharedOrganizationId: string | null;
    }
  | { readonly ok: false; readonly error: ToolError };

type OrganizationResolution =
  | { readonly ok: true; readonly organization: OrganizationTarget | null }
  | { readonly ok: false; readonly error: ToolError };

function notFound(message: string): { ok: false; error: ToolError } {
  return { ok: false, error: toolError('not_found', message) };
}

function modeOf(
  options: CloudTaskResolveOptions | undefined,
): CloudTaskAccessMode {
  return options?.mode ?? 'read';
}

function orgAccessForMode(mode: CloudTaskAccessMode): 'read' | 'write' {
  return mode === 'write' ? 'write' : 'read';
}

async function sharedChatAccess(
  context: ServerAuthorizedToolContext,
  chatExternalId: string,
): Promise<CloudChatAccess | null> {
  const user = await (context.db ?? prisma).user.findUnique({
    where: { id: context.user.id },
    select: { externalId: true, isAnonymous: true },
  });
  if (user === null || user.externalId !== context.user.externalId) return null;
  return resolveCloudChatAccess(
    { id: context.user.id, isAnonymous: user.isAnonymous },
    chatExternalId,
  );
}

async function resolveTaskAccess(
  context: ServerAuthorizedToolContext,
  input: { readonly ownerUserId: number; readonly ownerChatId: string },
  mode: CloudTaskAccessMode,
): Promise<TaskAccessResolution> {
  if (input.ownerUserId === context.user.id) {
    return { ok: true, access: 'owner', sharedOrganizationId: null };
  }
  if (mode !== 'view') return notFound('This task was not found.');

  const shared = await sharedChatAccess(context, input.ownerChatId);
  if (
    shared === null ||
    shared.actor.isOwner ||
    !shared.actor.capabilities.includes('VIEW')
  ) {
    return notFound('This task was not found.');
  }
  return {
    ok: true,
    access: 'shared',
    sharedOrganizationId: shared.actor.organizationExternalId,
  };
}

async function resolveTaskOrganization(
  context: ServerAuthorizedToolContext,
  input: {
    readonly organizationId?: string;
    readonly workspaceOwnerOrganization: {
      readonly id: number;
      readonly externalId: string;
    } | null;
  },
  access: TaskAccessResolution & { readonly ok: true },
  mode: CloudTaskAccessMode,
  requestedOrganization: OrganizationTarget | null,
): Promise<OrganizationResolution> {
  const owningOrganizationId =
    access.access === 'shared'
      ? access.sharedOrganizationId
      : await cloudProjectOrganizationId(
          context,
          input.workspaceOwnerOrganization,
        );

  if (input.organizationId !== undefined) {
    if (
      requestedOrganization === null ||
      requestedOrganization.externalId !== owningOrganizationId
    ) {
      return notFound('This task was not found.');
    }
    return { ok: true, organization: requestedOrganization };
  }

  if (owningOrganizationId === null) {
    if (
      input.workspaceOwnerOrganization !== null ||
      context.policy.organizations.mode === 'selected'
    ) {
      return notFound('This task was not found.');
    }
    return { ok: true, organization: null };
  }

  const resolved = await resolveCloudOrganization(
    context,
    owningOrganizationId,
    orgAccessForMode(mode),
  );
  if (!resolved.ok) return notFound('This task was not found.');
  return { ok: true, organization: resolved.organization };
}

async function loadOwnedWorkspace(
  userId: number,
  workspaceExternalId: string,
): Promise<OwnedWorkspace | null> {
  try {
    return await getOwnedWorkspace(userId, workspaceExternalId);
  } catch (error) {
    if (error instanceof CloudNotFoundError) return null;
    throw error;
  }
}

async function loadArchivedOwnedChat(
  context: ServerAuthorizedToolContext,
  chatExternalId: string,
): Promise<OwnedChat | null> {
  const row = await (context.db ?? prisma).cloudChat.findFirst({
    where: {
      externalId: chatExternalId,
      archivedAt: { not: null },
      purgedAt: null,
      provisioningState: 'READY',
      delegationClaimedAt: null,
      workspace: {
        archivedAt: null,
        purgedAt: null,
        account: { userId: context.user.id },
      },
    },
    select: ARCHIVED_TASK_CHAT_SELECT,
  });
  if (row === null) return null;
  const archivedRow: CloudArchivedTaskChatRow = row;
  return {
    chatId: archivedRow.externalId,
    workspaceId: archivedRow.workspace.externalId,
    workspaceCoreSandboxId: archivedRow.workspace.coreSandboxId,
    workspaceExecutionKind: archivedRow.workspace.executionKind,
    boundCoreSandboxId: archivedRow.boundCoreSandboxId,
    title: archivedRow.title,
    coreAgentSessionId: archivedRow.coreAgentSessionId,
    accountId: archivedRow.workspace.account.coreContextAccountId,
    userId: archivedRow.workspace.account.userId,
    ownerIsGuest: archivedRow.workspace.account.user.isAnonymous,
    workspaceOwnerOrganizationId: archivedRow.workspace.ownerOrganizationId,
    workspaceOwnerOrganization: archivedRow.workspace.ownerOrganization,
    activeCapabilityBundleDigest: archivedRow.activeCapabilityBundleDigest,
    pendingCapabilityBundleDigest: archivedRow.pendingCapabilityBundleDigest,
    capabilityBundleStateVersion: archivedRow.capabilityBundleStateVersion,
  };
}

async function finishTaskResolution(
  context: ServerAuthorizedToolContext,
  input: {
    readonly organizationId?: string;
    readonly task: ResolvedCloudTask;
    readonly workspaceExternalId: string;
    readonly ownerUserId: number;
    readonly ownerChatId: string;
  },
  mode: CloudTaskAccessMode,
  includeArchived: boolean,
  requestedOrganization: OrganizationTarget | null,
): Promise<CloudTaskResolution> {
  const { task } = input;
  const isArchived =
    task.kind === 'worktree'
      ? task.row.archivedAt !== null
      : task.row.ownerChat.archivedAt !== null;
  if (isArchived && !includeArchived) {
    return notFound('This task was not found.');
  }

  const access = await resolveTaskAccess(
    context,
    { ownerUserId: input.ownerUserId, ownerChatId: input.ownerChatId },
    mode,
  );
  if (!access.ok) return access;

  const workspace = await loadOwnedWorkspace(
    input.ownerUserId,
    input.workspaceExternalId,
  );
  if (workspace === null) return notFound('This task was not found.');
  if (
    (task.kind === 'worktree' && workspace.executionKind !== 'REPOSITORY') ||
    (task.kind === 'work_entry' && workspace.executionKind !== 'COWORK')
  ) {
    return notFound('This task was not found.');
  }

  const organization = await resolveTaskOrganization(
    context,
    {
      organizationId: input.organizationId,
      workspaceOwnerOrganization: workspace.ownerOrganization,
    },
    access,
    mode,
    requestedOrganization,
  );
  if (!organization.ok) return organization;

  if (selectedCloudProjectIds(context)?.has(workspace.externalId) === false) {
    return projectNotSelected();
  }

  return {
    ok: true,
    task,
    workspace,
    organization: organization.organization,
    access: access.access,
  };
}

/**
 * Mints stable public task IDs for cowork owner chats. Task listings should
 * call this helper rather than creating identity rows directly.
 */
export async function mintCloudWorkEntryTaskIds(
  context: ServerAuthorizedToolContext,
  ownerChatIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  return mintCloudEntityIds(context, {
    entityKind: 'WORK_ENTRY',
    parentNamespace: CLOUD_WORK_ENTRY_TASK_IDENTITY_NAMESPACE,
    localIds: ownerChatIds,
  });
}

/** Resolves a task identity before any Core-facing service is called. */
export async function resolveCloudTask(
  context: ServerAuthorizedToolContext,
  input: { readonly taskId: string; readonly organizationId?: string },
  options?: CloudTaskResolveOptions,
): Promise<CloudTaskResolution> {
  const mode = modeOf(options);
  if (!isCanonicalUuid(input.taskId)) {
    return notFound('This task was not found.');
  }

  let requestedOrganization: OrganizationTarget | null = null;
  if (input.organizationId !== undefined) {
    const resolved = await resolveCloudOrganization(
      context,
      input.organizationId,
      orgAccessForMode(mode),
    );
    if (!resolved.ok) return resolved;
    requestedOrganization = resolved.organization;
  }

  const db = context.db ?? prisma;
  const worktreeRow = await db.cloudWorktree.findUnique({
    where: { externalId: input.taskId },
    select: CLOUD_WORKTREE_TASK_SELECT,
  });
  if (worktreeRow !== null) {
    if (
      worktreeRow.purgedAt !== null ||
      worktreeRow.cloudWorkspace.archivedAt !== null ||
      worktreeRow.cloudWorkspace.purgedAt !== null
    ) {
      return notFound('This task was not found.');
    }
    if (worktreeRow.cloudWorkspace.account.userId === context.user.id) {
      // Owner reads do not require an active share for the task's root chat.
    } else if (mode !== 'view') {
      return notFound('This task was not found.');
    }
    const task: CloudWorktreeTask = {
      kind: 'worktree',
      taskId: worktreeRow.externalId,
      row: worktreeRow,
    };
    return finishTaskResolution(
      context,
      {
        organizationId: input.organizationId,
        task,
        workspaceExternalId: worktreeRow.cloudWorkspace.externalId,
        ownerUserId: worktreeRow.cloudWorkspace.account.userId,
        ownerChatId: worktreeRow.rootChatExternalId,
      },
      mode,
      options?.includeArchived ?? false,
      requestedOrganization,
    );
  }

  const identityWhere: Prisma.AgentCloudEntityIdentityWhereInput = {
    externalId: input.taskId,
    entityKind: 'WORK_ENTRY',
    parentNamespace: CLOUD_WORK_ENTRY_TASK_IDENTITY_NAMESPACE,
    ...(mode === 'view' ? {} : { userId: context.user.id }),
  };
  const identity = await db.agentCloudEntityIdentity.findFirst({
    where: identityWhere,
    select: CLOUD_WORK_ENTRY_IDENTITY_SELECT,
  });
  if (identity === null) return notFound('This task was not found.');
  if (!isCanonicalUuid(identity.localId)) {
    return notFound('This task was not found.');
  }

  const ownerChat = await db.cloudChat.findFirst({
    where: {
      externalId: identity.localId,
      taskChatExternalId: null,
      workspace: {
        executionKind: 'COWORK',
        account: { userId: identity.userId },
      },
    },
    select: CLOUD_WORK_ENTRY_OWNER_CHAT_SELECT,
  });
  if (
    ownerChat === null ||
    ownerChat.purgedAt !== null ||
    ownerChat.workspace.archivedAt !== null ||
    ownerChat.workspace.purgedAt !== null ||
    ownerChat.provisioningState !== 'READY' ||
    ownerChat.workspace.account.userId !== identity.userId
  ) {
    return notFound('This task was not found.');
  }

  const task: CloudWorkEntryTask = {
    kind: 'work_entry',
    taskId: identity.externalId,
    row: { ...identity, ownerChat },
  };
  return finishTaskResolution(
    context,
    {
      organizationId: input.organizationId,
      task,
      workspaceExternalId: ownerChat.workspace.externalId,
      ownerUserId: identity.userId,
      ownerChatId: ownerChat.externalId,
    },
    mode,
    options?.includeArchived ?? false,
    requestedOrganization,
  );
}

function chatBelongsToTaskWhere(
  task: ResolvedCloudTask,
  workspaceId: number,
  chatId: string,
): Prisma.CloudChatWhereInput {
  if (task.kind === 'worktree') {
    return {
      externalId: chatId,
      workspaceId,
      cloudWorktreeId: task.row.id,
    };
  }
  const ownerChatId = task.row.ownerChat.externalId;
  return {
    externalId: chatId,
    workspaceId,
    OR: [
      { externalId: ownerChatId, taskChatExternalId: null },
      { taskChatExternalId: ownerChatId },
    ],
  };
}

/** Resolves a chat only after proving it belongs to the named task. */
export async function resolveCloudTaskChat(
  context: ServerAuthorizedToolContext,
  input: {
    readonly taskId: string;
    readonly chatId: string;
    readonly organizationId?: string;
  },
  options?: CloudTaskResolveOptions,
): Promise<CloudTaskChatResolution> {
  const taskResolution = await resolveCloudTask(
    context,
    { taskId: input.taskId, organizationId: input.organizationId },
    options,
  );
  if (!taskResolution.ok) return taskResolution;
  if (!isCanonicalUuid(input.chatId)) {
    return notFound('This chat was not found.');
  }

  const chatRow = await (context.db ?? prisma).cloudChat.findFirst({
    where: {
      ...chatBelongsToTaskWhere(
        taskResolution.task,
        taskResolution.workspace.id,
        input.chatId,
      ),
      ...(options?.includeArchived === true ? {} : { archivedAt: null }),
      purgedAt: null,
      provisioningState: 'READY',
      delegationClaimedAt: null,
    },
    select: { externalId: true },
  });
  if (chatRow === null) return notFound('This chat was not found.');

  let chat: OwnedChat | null = null;
  if (modeOf(options) === 'view' && taskResolution.access === 'shared') {
    const access = await sharedChatAccess(context, input.chatId);
    if (
      access === null ||
      !access.actor.capabilities.includes('VIEW') ||
      (taskResolution.access === 'shared' &&
        (!('organizationExternalId' in access.actor) ||
          access.actor.organizationExternalId !==
            taskResolution.organization?.externalId))
    ) {
      return notFound('This chat was not found.');
    }
    chat = access.chat;
  } else {
    chat = await getOwnedChat(context.user.id, input.chatId);
    if (chat === null && options?.includeArchived === true) {
      chat = await loadArchivedOwnedChat(context, input.chatId);
    }
  }
  if (chat === null) return notFound('This chat was not found.');

  return { ...taskResolution, chat };
}
