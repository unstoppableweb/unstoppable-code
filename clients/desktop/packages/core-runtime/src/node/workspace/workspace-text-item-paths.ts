import { isAbsolute, join, relative, resolve } from 'node:path';

/*
 * CAN-9912: where a code workspace keeps its notes and prompts:
 * `<dataRoot>/workspaces/<workspaceId>/notes|prompts`. The daemon's store
 * (daemon-workspace-text-items.ts) is their only writer. A desktop host
 * uses this projection read-only, to report an item's local path to its own
 * windows and to confine a prompt read by path; it never writes there.
 */

export type WorkspaceTextItemFolderKind = 'note' | 'prompt';

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * The folder a code workspace keeps its notes or prompts in, or null when
 * the workspace ID would leave `<dataRoot>/workspaces`.
 */
export function workspaceTextItemsFolder(
  dataRoot: string,
  workspaceId: string,
  kind: WorkspaceTextItemFolderKind,
): string | null {
  const workspacesRoot = join(dataRoot, 'workspaces');
  const workspaceDir = join(workspacesRoot, workspaceId);
  if (!isInside(workspacesRoot, workspaceDir)) return null;
  const folder = join(workspaceDir, kind === 'note' ? 'notes' : 'prompts');
  return isInside(workspaceDir, folder) ? folder : null;
}
