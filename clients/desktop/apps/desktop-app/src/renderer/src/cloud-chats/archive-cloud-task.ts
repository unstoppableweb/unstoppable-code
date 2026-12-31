import { CoreCoworkOutcomeUnknownError } from '@canopy/app-state/core-cowork';
import { webCoreLocalId } from '@/lib/chat-authority';
import { webCoreServesTaskDelete } from '@/lib/web-core-served-operations';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useCloudArchivedTasksStore } from './cloud-archived-tasks';
import { cloudCoworkStore } from './cloud-cowork-store';

export const CLOUD_TASK_ARCHIVE_FAILED =
  "Couldn't archive the task. Try again.";

export const CLOUD_TASK_DELETE_FAILED = "Couldn't delete the task. Try again.";

export function cloudTaskArchiveFailure(error: unknown): string {
  return error instanceof CoreCoworkOutcomeUnknownError
    ? error.message
    : CLOUD_TASK_ARCHIVE_FAILED;
}

export function archiveCloudTask(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  return retireCloudTask(projectId, worktreeId, 'archive');
}

export function deleteCloudTask(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  return retireCloudTask(projectId, worktreeId, 'delete');
}

export function cloudTaskDeletionRetentionDays(
  projectId: string,
): number | undefined {
  const workspaceId = webCoreLocalId(projectId);
  if (workspaceId === null) return undefined;
  return cloudCoworkStore
    .getState()
    .projects.find((project) => project.workspaceId === workspaceId)
    ?.deletionRetentionDays;
}

async function retireCloudTask(
  projectId: string,
  worktreeId: string,
  removal: 'archive' | 'delete',
): Promise<void> {
  const workspaceId = webCoreLocalId(projectId);
  const taskId = webCoreLocalId(worktreeId);
  if (workspaceId === null || taskId === null)
    throw new Error('Not a cloud task.');
  if (removal === 'delete' && !webCoreServesTaskDelete())
    throw new Error('Deleting a cloud task is not available.');
  const store = cloudCoworkStore.getState();
  await (removal === 'delete'
    ? store.deleteTask(workspaceId, taskId)
    : store.archiveTask(workspaceId, taskId));
  leaveCloudTask(projectId, worktreeId);
  void useCloudArchivedTasksStore.getState().load(projectId);
}

function leaveCloudTask(projectId: string, worktreeId: string): void {
  const standalone = useStandaloneChatStore.getState();
  const active =
    standalone.activeChatProjectId === projectId &&
    standalone.activeWorkEntryId === worktreeId;
  if (active) standalone.clearActiveWorkEntry();
  const chat = useChatStore.getState();
  const selected = chat.selectedWorktree;
  const open =
    selected?.projectId === projectId && selected.worktreeId === worktreeId;
  if (open) chat.deselectWorktree();
  chat.releaseChatScopeRevisioned(projectId, worktreeId);
  chat.cleanupWorktree(projectId, worktreeId);
  const navigation = useNavigationStore.getState();
  if ((active || open) && navigation.activePage === 'chat')
    navigation.navigate('home');
}
