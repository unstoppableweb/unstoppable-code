import { basename, dirname, relative, resolve, sep } from 'node:path';
import type { RepoRulesScanRequest } from '@canopy/protocol/repo-rules';
import { RepoRulesCheckoutsUnreadableError } from '@canopy/core-runtime/node/workspace/repo-rules';
import {
  WORKSPACE_ROOT_REPO_ID,
  SINGLE_REPO_USAGE_REPO_ID,
} from '@canopy/desktop-shared/types';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import {
  getWorkspaceRepoRulesStatePath,
  getWorkspaceWorktreeReposDir,
} from '../lib/paths';
import { validateId } from '../lib/validation';
import type { RepoCheckout } from './discovery';
import { RepoRulesService } from './service';
import { RepoRulesStateStore } from './state';

/** Trusted local projection. Public callers authorize IDs before entering here. */
export async function resolveRepoRuleCheckouts(
  request: RepoRulesScanRequest,
): Promise<RepoCheckout[]> {
  validateId(request.workspaceId, 'workspaceId');
  if (request.worktreeId) validateId(request.worktreeId, 'worktreeId');
  const { config, authority } = await readWorkspaceConfigDetailed(
    request.workspaceId,
  );
  if (authority === 'unreadable') throw new RepoRulesCheckoutsUnreadableError();
  if (authority !== 'ok' || config.type === 'cowork')
    throw new Error('The code workspace is unavailable.');
  if (request.worktreeId) {
    const worktrees = await readWorkspaceWorktrees(request.workspaceId);
    if (!worktrees.some((w) => w.uuid === request.worktreeId))
      throw new Error(
        'The checkout is unavailable. Select another checkout and scan again.',
      );
  }
  if (config.repos.length > 31)
    throw new Error('This workspace exceeds the repository scan limit.');
  if (config.type === 'single-repo') {
    const root = request.worktreeId
      ? resolveWorktreeCwd(request.workspaceId, request.worktreeId)
      : config.repoPath;
    if (!root) throw new Error('The repository is unavailable.');
    return [{ repoId: SINGLE_REPO_USAGE_REPO_ID, root, prefix: '' }];
  }
  const repos: RepoCheckout[] = [];
  if (config.sourceRepoPath)
    repos.push({
      repoId: WORKSPACE_ROOT_REPO_ID,
      root: request.worktreeId
        ? resolveWorktreeCwd(request.workspaceId, request.worktreeId)
        : config.sourceRepoPath,
      prefix: '',
    });
  const { worktreeId } = request;
  if (!worktreeId) {
    for (const repo of config.repos) {
      validateId(repo.id, 'repoId');
      repos.push({ repoId: repo.id, root: repo.repoPath, prefix: repo.id });
    }
    return repos;
  }
  // Members sharing a repository share one checkout: scan each checkout once,
  // labelled by the configured member whose folder holds it, so its rule ids
  // survive a config reorder. Once that member is removed, the label is the
  // reading member's id, the one the review saves (script actions' rule).
  const reposDir = resolve(
    getWorkspaceWorktreeReposDir(request.workspaceId, worktreeId),
  );
  const configuredIds = new Set(config.repos.map(({ id }) => id));
  const folders = new Set<string>();
  for (const repo of config.repos) {
    validateId(repo.id, 'repoId');
    const root = resolveWorktreeCwd(request.workspaceId, worktreeId, repo.id);
    const folder =
      dirname(resolve(root)) === reposDir ? basename(root) : repo.id;
    if (folders.has(folder)) continue;
    folders.add(folder);
    repos.push({
      repoId: configuredIds.has(folder) ? folder : repo.id,
      root,
      prefix: `repos/${folder}`,
    });
  }
  return repos;
}
export const repoRulesService: RepoRulesService = new RepoRulesService(
  new RepoRulesStateStore(getWorkspaceRepoRulesStatePath),
  resolveRepoRuleCheckouts,
);

export async function composeWorktreeRepoRules(
  workspaceId: string,
  worktreeId: string,
  cwd: string,
): Promise<string> {
  // Policy is consulted before resolving or touching checkout directories.
  if (!(await repoRulesService.status(workspaceId)).enabled) return '';
  const repos = await resolveRepoRuleCheckouts({ workspaceId, worktreeId });
  return repoRulesService.compose(
    workspaceId,
    repos.map((repo) => ({
      ...repo,
      prefix: relative(cwd, repo.root).split(sep).join('/'),
    })),
  );
}
