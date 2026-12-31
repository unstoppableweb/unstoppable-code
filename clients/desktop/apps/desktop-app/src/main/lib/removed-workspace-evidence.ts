import { getWorkspaceDir } from './paths';
import { readWorkspaceIndexStoredDetailed } from './sidebar-items';
import {
  readDestructiveRecovery,
  readDirectoryStatIdentity,
} from './w5-destructive-recovery';

export async function isWorkspaceRemovalRecorded(
  workspaceId: string,
): Promise<boolean> {
  const record = await readDestructiveRecovery(workspaceId);
  if (
    record?.operation !== 'workspace-delete' ||
    !record.steps.some(
      (step) =>
        step.phase === 'canonical-index-removal' && step.state === 'done',
    )
  )
    return false;
  const index = await readWorkspaceIndexStoredDetailed();
  if (
    index.authority !== 'ok' ||
    index.entries.some((entry) => entry.id === workspaceId)
  )
    return false;
  return (
    (await readDirectoryStatIdentity(getWorkspaceDir(workspaceId))) === null
  );
}
