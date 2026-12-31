import { mintRemoteEntityIds } from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import { connectedOrganizationError } from './connected-organization';
import { readConnectedProject } from './create-support';
import {
  PROJECT_NAMESPACE,
  remoteNotFound,
  resolveConnectedChatIdentity,
  resolveConnectedTaskIdentity,
} from './projection';
import {
  authorizeRemoteProjectWrite,
  resolveActiveRemoteForWrite,
  type RemoteProjectWriteAuthorization,
} from './remote-write';

export async function authorizeConnectedProjectCollection(
  input: { projectId: string },
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<RemoteProjectWriteAuthorization> {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return { ok: false, error: organization };
  const active = resolveActiveRemoteForWrite(remote);
  if (!active.ok) return active;
  const project = await readConnectedProject(
    context,
    active.remote,
    input.projectId,
  );
  if (!project.ok) return project;
  return authorizeRemoteProjectWrite(context, project.value.project);
}

export async function authorizeConnectedTaskCollection(
  input: { taskId: string },
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<RemoteProjectWriteAuthorization> {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return { ok: false, error: organization };
  const identity = await resolveConnectedTaskIdentity(
    context,
    remote,
    input.taskId,
  );
  if (identity === null) return remoteNotFound();
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PROJECT',
    parentNamespace: PROJECT_NAMESPACE,
    localIds: [identity.localWorkspaceId],
  });
  const projectId = ids.get(identity.localWorkspaceId);
  if (projectId === undefined) return remoteNotFound();
  return authorizeConnectedProjectCollection({ projectId }, context, remote);
}

export async function authorizeConnectedChatCollection(
  input: { taskId: string; chatId: string },
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<RemoteProjectWriteAuthorization> {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return { ok: false, error: organization };
  const [task, chat] = await Promise.all([
    resolveConnectedTaskIdentity(context, remote, input.taskId),
    resolveConnectedChatIdentity(context, remote, input.chatId),
  ]);
  if (
    task === null ||
    chat === null ||
    task.localWorkspaceId !== chat.localWorkspaceId ||
    (task.kind === 'worktree'
      ? chat.kind !== 'worktree' || chat.localWorktreeId !== task.localTaskId
      : chat.kind !== 'standalone')
  ) {
    return remoteNotFound();
  }
  return authorizeConnectedTaskCollection(input, context, remote);
}
