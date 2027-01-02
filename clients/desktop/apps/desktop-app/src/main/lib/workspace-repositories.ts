import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createWorkspaceRepositoryCommands,
  type WorkspaceRepositoryAddRequest,
  type WorkspaceRepositoryCommandHost,
  type WorkspaceRepositoryCommands,
  type WorkspaceRepositoryCommandSource,
  type WorkspaceRepositoryRemoveRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/repositories';
import type { W5WorkspaceCommandHost } from '@canopy/core-runtime/node/w5/workspace-metadata/ports';
import type { WorkspaceRepoData } from '@canopy/desktop-shared/types';
import { notifyScriptActionsRepositoryAdd } from '@canopy/core-runtime/node/workspace/script-actions-lifecycle';
import { isGitRepo } from './git';
import { getWorkspaceWorktreesRootDir } from './paths';
import { afterW5Commit, type W5CommitOptions } from './w5-commit-scope';
import {
  DESKTOP_W5_WORKSPACE_COMMAND_STORAGE,
  desktopW5WorkspaceCommandHost,
  desktopW5WorkspaceManifestEditor,
} from './w5-workspace-command-host';

export {
  WorkspaceRepositoryRefusedError,
  type WorkspaceRepositoryAddRequest,
  type WorkspaceRepositoryCandidate,
  type WorkspaceRepositoryRefusal,
  type WorkspaceRepositoryRemoveRequest,
  type WorkspaceRepositorySource,
} from '@canopy/core-runtime/node/w5/workspace-metadata/repositories';

export interface WorkspaceRepositoryRemoveOutcome {
  removed: WorkspaceRepoData | null;
}

const repositoryOutcomeSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    repoPath: z.string(),
    source: z.enum(['local', 'manifest']).optional(),
    manifestUrl: z.string().optional(),
    scriptActionsOperationId: z.string().optional(),
  })
  .passthrough();
const removeOutcomeSchema = z.object({
  removed: repositoryOutcomeSchema.nullable(),
});

async function checkoutRepoIds(workspaceId: string): Promise<string[]> {
  const taken: string[] = [];
  const worktreesRoot = getWorkspaceWorktreesRootDir(workspaceId);
  try {
    const worktreeDirs = await readdir(worktreesRoot, { withFileTypes: true });
    for (const worktree of worktreeDirs.filter((entry) =>
      entry.isDirectory(),
    )) {
      const repoDirs = await readdir(
        join(worktreesRoot, worktree.name, 'repos'),
        {
          withFileTypes: true,
        },
      ).catch(() => []);
      for (const entry of repoDirs) {
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          taken.push(entry.name);
        }
      }
    }
  } catch {}
  return taken;
}

export function createDesktopWorkspaceRepositoryCommands(
  host: W5WorkspaceCommandHost<WorkspaceRepositoryCommandSource>,
  admitManifestRead?: WorkspaceRepositoryCommandHost['admitManifestRead'],
): WorkspaceRepositoryCommands {
  return createWorkspaceRepositoryCommands({
    ...host,
    ...(admitManifestRead && { admitManifestRead }),
    manifest: desktopW5WorkspaceManifestEditor,
    storage: DESKTOP_W5_WORKSPACE_COMMAND_STORAGE,
    isRepository: (repoPath) => isGitRepo(repoPath),
    checkoutRepoIds,
    afterAdd: async (workspaceId, repository) => {
      const scriptActionsOperationId = randomUUID();
      await afterW5Commit(() => {
        notifyScriptActionsRepositoryAdd(
          workspaceId,
          [repository.id],
          scriptActionsOperationId,
        );
      });
      return { ...repository, scriptActionsOperationId };
    },
    addOutcome: repositoryOutcomeSchema,
    removeOutcome: removeOutcomeSchema,
  });
}

let commands: WorkspaceRepositoryCommands | undefined;

function workspaceRepositoryCommands(): WorkspaceRepositoryCommands {
  commands ??= createDesktopWorkspaceRepositoryCommands(
    desktopW5WorkspaceCommandHost<WorkspaceRepositoryCommandSource>(),
  );
  return commands;
}

export async function addWorkspaceRepository(
  request: WorkspaceRepositoryAddRequest,
  commit?: W5CommitOptions,
): Promise<WorkspaceRepoData & { scriptActionsOperationId?: string }> {
  return workspaceRepositoryCommands().add(request, commit);
}

export async function removeWorkspaceRepository(
  request: WorkspaceRepositoryRemoveRequest,
  assertCanRemove?: () => void,
): Promise<WorkspaceRepositoryRemoveOutcome> {
  const removal = assertCanRemove
    ? createDesktopWorkspaceRepositoryCommands(
        desktopW5WorkspaceCommandHost<WorkspaceRepositoryCommandSource>(),
        assertCanRemove,
      )
    : workspaceRepositoryCommands();
  return removal.remove(request);
}
