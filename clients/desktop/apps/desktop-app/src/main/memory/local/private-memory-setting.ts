import type { SidebarItem } from '@canopy/desktop-shared/types';
import {
  readSidebarItemsForIpc,
  type WorkspaceReadIpcOptions,
} from '../../ipc/workspace-reads';
import type { updateWorkspacePrivateMemory } from '../../lib/workspace-private-memory';
import { resolveMemoryWorkspaceId } from './workspace-scope';
import { validateId } from '../../lib/validation';

/**
 * `workspace:set-private-memory`: resolves the memory workspace (a legacy
 * caller may name the standalone chat sentinel) and changes its local choice
 * through the registered `core.workspace.privateMemory.update`.
 *
 * The sidebar row is read through `core.workspace.list` before the write and
 * returned with the committed value afterwards, so a write that saved is
 * never reported as failed: a runtime that stops accepting (shutdown) after
 * the commit cannot turn the result into an error. A read refused before the
 * write fails the request with nothing written, with the same error mapping
 * as every other IPC workspace-list read. The legacy sidebar projection is
 * answered in process on every host, even where W5 hands the canonical list
 * to core-daemon (`readWorkspaceListInDaemon` reads in process inside a
 * legacy projection).
 */
export async function setWorkspacePrivateMemory(
  input: {
    projectId: string;
    worktreeId: string;
    privateMemory: boolean;
  },
  /** The IPC projection of the registered operation (W7a). */
  update: typeof updateWorkspacePrivateMemory,
  /** The runtime dispatcher for the workspace read; defaults to the active one. */
  readOptions?: WorkspaceReadIpcOptions,
): Promise<SidebarItem> {
  const workspaceId = await resolveMemoryWorkspaceId(input);
  if (workspaceId) validateId(workspaceId, 'workspaceId');
  if (!workspaceId) throw new Error('Project was not found');
  const item = (
    await readSidebarItemsForIpc('local-memory-private-setting', readOptions)
  ).find((row) => row.id === workspaceId);
  if (!item) throw new Error('Project was not found');
  const outcome = await update({
    workspaceId,
    privateMemory: input.privateMemory,
    source: 'workspace_settings',
  });
  // The command changes only `privateMemory`; an organization-managed
  // workspace is refused by `update` and never reaches this line.
  return { ...item, privateMemory: outcome.privateMemory };
}
