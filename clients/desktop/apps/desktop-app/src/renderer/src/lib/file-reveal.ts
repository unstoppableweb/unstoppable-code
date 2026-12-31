import type {
  ShowFilesWorkspaceTarget,
  ShowInFinderRequest,
} from '@canopy/desktop-shared/types';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

export function isLocalFileActionAvailable(
  action: 'showInFinder' | 'openExternalFile' | 'openChatLinkInDefaultApp',
): boolean {
  return (
    typeof window !== 'undefined' &&
    readRemoteControlContext().mode !== 'remote' &&
    typeof window.api?.[action] === 'function'
  );
}

export interface LocalFileActionInput {
  absolutePath: string | undefined;
  target?: ShowFilesWorkspaceTarget;
  surfaceScope: ShowFilesWorkspaceTarget;
  surfaceReadOnly: boolean;
}

function isAbsoluteLocalPath(path: string): boolean {
  return /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path);
}

function sameScope(
  left: ShowFilesWorkspaceTarget,
  right: ShowFilesWorkspaceTarget,
): boolean {
  return (
    left.projectId === right.projectId && left.worktreeId === right.worktreeId
  );
}

export function resolveLocalFileActionRequest({
  absolutePath,
  target,
  surfaceScope,
  surfaceReadOnly,
}: LocalFileActionInput): ShowInFinderRequest | undefined {
  if (!absolutePath || !isAbsoluteLocalPath(absolutePath)) return undefined;
  const scope = target ?? surfaceScope;
  if (!scope.projectId || !scope.worktreeId) return undefined;
  if (surfaceReadOnly && sameScope(scope, surfaceScope)) return undefined;
  return {
    absolutePath,
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
  };
}

export const REVEAL_FILE_FAILED =
  "Couldn't show this file. It may have been moved or deleted.";
export const OPEN_EXTERNAL_FILE_FAILED =
  "Couldn't open this file in its default app. It may have been moved or deleted.";
