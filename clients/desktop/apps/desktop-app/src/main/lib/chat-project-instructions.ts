import { isAbsolute, relative, resolve, sep } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type {
  ChatProjectClaudeMdResponse,
  SaveChatProjectClaudeMdResult,
} from '@canopy/desktop-shared/types';
import {
  loadCoworkInstructionsInDaemon,
  saveCoworkInstructionsInDaemon,
} from './daemon-cowork-chat-project-route';
import {
  getCoworkWorkspaceRootDir,
  getWorkspaceHomeDir,
  getWorkspacesRootDir,
} from './paths';
import { validateId } from './validation';
import {
  getWorkspaceType,
  listRegisteredWorkspaceIds,
  useWorkspaceRegistryRoot,
} from './workspace-registry';

export class InstructionsChangedError extends Error {}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return hostOperatingSystem() === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/**
 * Resolves the Cowork workspace id that owns `rootDir`, either from the
 * registered external/managed Cowork root or from `<workspacesRoot>/<id>/home`.
 */
function resolveCoworkWorkspaceIdForRoot(rootDir: string): string | null {
  const workspacesRoot = getWorkspacesRootDir();
  useWorkspaceRegistryRoot(workspacesRoot);
  const target = resolve(rootDir);
  for (const workspaceId of listRegisteredWorkspaceIds()) {
    if (getWorkspaceType(workspaceId) !== 'cowork') continue;
    if (samePath(getCoworkWorkspaceRootDir(workspaceId), target)) {
      return workspaceId;
    }
  }
  const rel = relative(resolve(workspacesRoot), target);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
    const parts = rel.split(sep).filter(Boolean);
    const candidate = parts[0];
    if (parts.length === 2 && parts[1] === 'home' && candidate) {
      const normalizedId =
        hostOperatingSystem() === 'win32' ? candidate.toLowerCase() : candidate;
      try {
        validateId(normalizedId, 'projectId');
      } catch {
        return null;
      }
      const type = getWorkspaceType(normalizedId);
      if (
        (type === 'cowork' || type === null) &&
        samePath(getWorkspaceHomeDir(normalizedId), target)
      ) {
        return normalizedId;
      }
    }
  }
  return null;
}

/** Read-only, served by core-daemon (`core.workspace.cowork.instructions.load`). */
export async function loadChatProjectInstructions(
  rootDir: string,
): Promise<ChatProjectClaudeMdResponse> {
  const workspaceId = resolveCoworkWorkspaceIdForRoot(rootDir);
  if (!workspaceId) {
    throw new Error('Chat project not found');
  }
  return loadCoworkInstructionsInDaemon(
    workspaceId,
    (message) => new InstructionsChangedError(message),
  );
}

/** Revision-checked write, served by core-daemon (`core.workspace.cowork.instructions.save`). */
export async function saveChatProjectInstructions(
  rootDir: string,
  request: { content: string; revision: string },
): Promise<SaveChatProjectClaudeMdResult> {
  if (
    typeof request.content !== 'string' ||
    typeof request.revision !== 'string' ||
    !request.revision
  ) {
    throw new Error('Instructions and a loaded revision are required.');
  }
  const workspaceId = resolveCoworkWorkspaceIdForRoot(rootDir);
  if (!workspaceId) {
    throw new Error('Chat project not found');
  }
  return saveCoworkInstructionsInDaemon(
    workspaceId,
    request,
    (message) => new InstructionsChangedError(message),
  );
}
