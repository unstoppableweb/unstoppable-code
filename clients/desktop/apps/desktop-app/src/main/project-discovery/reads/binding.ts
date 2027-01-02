import type { ProjectReadAction } from '@canopy/desktop-shared/lib/project-reads';
import { findProjectTask } from '@canopy/desktop-shared/lib/project-tasks';
import { getWorkspaceContextService } from '../../lib/workspace-context-service';
import {
  resolveAuthorizedChatRead,
  type AuthorizedChatRead,
} from '../chat-target';
import { DiscoveryError } from '../errors';
import type { ProjectDiscoveryCaller } from '../index';
import { getCallerOwner, requireAuthorizedProject } from '../owner-policy';
import { withProjectWorktreeReadMemo } from '../sources';
import { discoveryTaskReader } from '../task-reader';

async function taskIdentity(context: AuthorizedChatRead): Promise<string> {
  const { projectId, taskId } = context.address;
  const task = await findProjectTask(
    { projectId, type: context.projectType },
    taskId,
    discoveryTaskReader,
  );
  if (!task) throw new DiscoveryError('not_found', 'Task was not found.');
  if (task.runsIn === 'shared_folder')
    return JSON.stringify({
      id: task.id,
      createdAt: task.createdAt,
      title: task.record.title,
      status: task.record.status,
      pinned: task.record.pinned,
    });
  return JSON.stringify({
    id: task.id,
    createdAt: task.createdAt,
    branchName: task.record.branchName,
    label: task.record.label,
    status: task.record.status,
    hidden: task.record.hidden,
    trackedBaseBranch: task.record.trackedBaseBranch,
    trackedRepoBaseBranches: task.record.trackedRepoBaseBranches,
  });
}

export function resolveReadBinding(
  action: ProjectReadAction,
  caller: ProjectDiscoveryCaller,
): Promise<{ binding: string; context: AuthorizedChatRead }> {
  return withProjectWorktreeReadMemo(() => readBinding(action, caller));
}

async function readBinding(
  action: ProjectReadAction,
  caller: ProjectDiscoveryCaller,
): Promise<{ binding: string; context: AuthorizedChatRead }> {
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  const accountEpoch = service.accountEpoch();
  const owner = await getCallerOwner(caller);
  const project = await requireAuthorizedProject(action.projectId, caller);
  const context = await resolveAuthorizedChatRead(action, caller);
  const task = await taskIdentity(context);
  await service.whenIdle();
  if (accountEpoch !== service.accountEpoch())
    throw new DiscoveryError(
      'cursor_context_changed',
      'This history context changed. Restart the read.',
    );
  const filters =
    action.type === 'projects.read_history'
      ? {
          query: action.query?.toLowerCase(),
          roles: action.roles ? [...action.roles].sort() : undefined,
          order: action.order,
        }
      : undefined;
  return {
    context,
    binding: JSON.stringify({
      accountEpoch,
      caller,
      owner,
      project: {
        owner: project.owner,
        readiness: project.readiness,
        incarnation: project.incarnation,
      },
      address: context.address,
      scope: context.scope,
      task,
      chat: {
        createdAt: context.row.createdAt,
        title: context.row.title,
        retentionState: context.row.retentionState,
        providerType: context.row.providerType,
        executionHarness: context.row.executionHarness,
      },
      type: action.type,
      filters,
    }),
  };
}
