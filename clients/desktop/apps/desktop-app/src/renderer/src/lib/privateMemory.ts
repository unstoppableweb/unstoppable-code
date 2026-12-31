import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { extractIpcErrorMessage } from '@/lib/errors';

export async function refreshPrivateMemoryRows(): Promise<void> {
  await Promise.all([
    useProjectsStore.getState().loadProjects({ silent: true }),
    useStandaloneChatStore.getState().loadChatProjects(),
  ]);
}

export async function saveWorkspacePrivateMemory(
  workspaceId: string,
  privateMemory: boolean,
): Promise<void> {
  try {
    await window.api.setWorkspacePrivateMemory({ workspaceId, privateMemory });
  } catch (cause) {
    await refreshPrivateMemoryRows().catch((): undefined => undefined);
    throw new Error(extractIpcErrorMessage(cause));
  }
  await refreshPrivateMemoryRows().catch((): undefined => undefined);
}
