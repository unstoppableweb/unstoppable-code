import { historyMayHoldSharedRun } from '../canopy-runtime/daemon-chat-history-reads';
import { getWorkspaceDir } from '../lib/paths';
import { rootMayHoldSharedRun } from '../lib/shared-run-chats';

export async function projectMayHoldSharedRun(
  projectId: string,
): Promise<boolean> {
  try {
    if (await rootMayHoldSharedRun(getWorkspaceDir(projectId))) return true;
    return await historyMayHoldSharedRun(projectId);
  } catch {
    return true;
  }
}
