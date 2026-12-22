import { basename, resolve } from 'node:path';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  CreateTemporaryWorkspaceFromReposResponse,
  RepoSelection,
} from '@canopy/desktop-shared/types';
import { serializeWorkspaceMutation } from './chat-project-operation-queue';
import {
  isDaemonIpcSaveSender,
  refuseSender,
} from './daemon-workspace-metadata-route';
import { routeTemporaryRepositorySelection } from './daemon-worktree-settings-route';
import {
  deriveTemporaryWorkspaceName,
  getWorkspaceItem,
  holdAvailableWorkspaceId,
} from './workspace-service';

/**
 * Hold a candidate through the same admission queue as cloud setup. W5 claims
 * that exact ID before publication. A reuse can therefore never be confused
 * with a new project, even when both have the same display name.
 */
export function createTemporaryWorkspaceOnDaemon(
  repos: RepoSelection[],
  caller: CanopyCallerDescriptor,
): Promise<CreateTemporaryWorkspaceFromReposResponse> {
  if (!isDaemonIpcSaveSender(caller)) throw refuseSender();
  const selection = repos.map((repo) => {
    const path = resolve(repo.path);
    return {
      path,
      name:
        (typeof repo.name === 'string' && repo.name.trim()) || basename(path),
    };
  });
  const name = deriveTemporaryWorkspaceName(selection).slice(0, 512);
  return serializeWorkspaceMutation(async () => {
    const hold = await holdAvailableWorkspaceId(name);
    try {
      const result = await routeTemporaryRepositorySelection(
        name,
        hold.workspaceId,
        selection,
      );
      const workspace = await getWorkspaceItem(result.workspaceId);
      if (
        workspace.type === 'cowork' ||
        (workspace.type === 'single-repo') !==
          (result.kind === 'single_repo') ||
        (workspace.type === 'multi-repo' &&
          (workspace.temporary === true) !== result.temporary)
      )
        throw new Error(
          'The project changed. Refresh your projects and try again.',
        );
      const createdTemporaryWorkspace = result.workspaceId === hold.workspaceId;
      return {
        workspace,
        createdTemporaryWorkspace,
        reusedWorkspace: !createdTemporaryWorkspace,
      };
    } finally {
      hold.release();
    }
  });
}
