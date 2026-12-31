import { createClaudeCodeGraphOrientation } from '@canopy/execution-engine/node/claude/code-graph-orientation';
import { getWorktreeCodeGraphDbPath } from '@canopy/desktop-shared/node/code-graph/worktree-paths';
import {
  readAgentWorktreeCodeGraph,
  validateWorktreeCodeGraphLanguages,
} from '../code-graph/graph-reads';
import { resolveWorktreeCwd } from './resolve-worktree';
import { resolveWorktreeCodeGraphRepositories } from './worktree-repo-entries';

function worktreeRoot(
  projectId: string,
  worktreeId: string,
  cwd: string,
): string {
  try {
    return resolveWorktreeCwd(projectId, worktreeId);
  } catch {
    return cwd;
  }
}

export const claudeCodeGraphOrientation = createClaudeCodeGraphOrientation({
  databasePath: getWorktreeCodeGraphDbPath,
  repositoryRoots: async ({ projectId, worktreeId, cwd }) => {
    const repositories = await resolveWorktreeCodeGraphRepositories(
      projectId,
      worktreeRoot(projectId, worktreeId, cwd),
    );
    return repositories.map(({ rootPath }) => rootPath);
  },
  buildStamp: async ({ projectId, worktreeId }) => {
    const { result } = await readAgentWorktreeCodeGraph(
      { projectId, worktreeId },
      'fingerprint-metadata',
      { kind: 'build-stamp' },
    );
    return result.kind === 'fingerprint-metadata'
      ? (result.value.lastBuildAt ?? null)
      : null;
  },
});

export async function loadConfiguredClaudeCodeGraphSourceExtensions(scope: {
  projectId: string;
  worktreeId: string;
}): Promise<readonly string[]> {
  try {
    const validation = await validateWorktreeCodeGraphLanguages(scope);
    return validation.languages.flatMap((language) => language.extensions);
  } catch {
    return [];
  }
}
