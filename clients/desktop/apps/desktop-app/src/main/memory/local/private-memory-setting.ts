import type { SidebarItem } from '@canopy/desktop-shared/types';
import { readSidebarItemsForIpc } from '../../ipc/workspace-reads';
import type { updateWorkspacePrivateMemory } from '../../lib/workspace-private-memory';
import { resolveMemoryWorkspaceId } from './workspace-scope';
import { validateId } from '../../lib/validation';

export async function setWorkspacePrivateMemory(
  input: {
    projectId: string;
    worktreeId: string;
    privateMemory: boolean;
  },
  update: typeof updateWorkspacePrivateMemory,
): Promise<SidebarItem> {
  const workspaceId = await resolveMemoryWorkspaceId(input);
  if (workspaceId) validateId(workspaceId, 'workspaceId');
  if (!workspaceId) throw new Error('Project was not found');
  const item = (
    await readSidebarItemsForIpc('local-memory-private-setting')
  ).find((row) => row.id === workspaceId);
  if (!item) throw new Error('Project was not found');
  const outcome = await update({
    workspaceId,
    privateMemory: input.privateMemory,
    source: 'workspace_settings',
  });
  return { ...item, privateMemory: outcome.privateMemory };
}
