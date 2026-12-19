import type {
  ProjectRow,
  ProjectsListAction,
} from '@canopy/desktop-shared/lib/project-discovery';
import { hasHostAbsolutePath } from '@canopy/protocol/canopy-core';
import {
  COWORK_HOME_WORKTREE_ID,
  SINGLE_REPO_USAGE_REPO_ID,
  WORKSPACE_ROOT_REPO_ID,
  type CoworkWorkEntriesFile,
  type ProjectOwnerContext,
  type SidebarItem,
  type WorkspaceConfigFile,
  type WorkspaceRepoData,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { listAuthorizedProjects, type AuthorizedProject } from './owner-policy';
import {
  readProjectConfigSnapshot,
  readProjectEntries,
  readProjectWorktrees,
} from './sources';
import type { ProjectDiscoveryCaller } from './index';
import { sanitizeRemoteUrl } from '../lib/plan-share-repos';
import { repositoryForPath } from '../lib/github-repository-context';
import { mapWithConcurrency } from '../lib/concurrency';

export type { ProjectsListAction } from '@canopy/desktop-shared/lib/project-discovery';

interface SafeRepoDetails {
  repoId: string;
  name: string;
  source: string;
  manifestUrl?: string;
  githubRepository?: string;
}

function sameOwner(
  left: ProjectOwnerContext,
  right: ProjectOwnerContext,
): boolean {
  if (left.kind !== right.kind) return false;
  return (
    left.kind === 'personal' ||
    (right.kind === 'organization' &&
      left.organizationId.trim().toLowerCase() ===
        right.organizationId.trim().toLowerCase())
  );
}

function matchesQuery(candidate: AuthorizedProject, text: string): boolean {
  const query = text.trim().toLocaleLowerCase();
  if (!query) return true;
  return [
    candidate.projectId,
    candidate.name,
    candidate.displayName,
    candidate.description ?? '',
  ].some((value) => value.toLocaleLowerCase().includes(query));
}

function matchesExactName(candidate: AuthorizedProject, text: string): boolean {
  const name = text.trim().toLocaleLowerCase();
  return (
    candidate.name.toLocaleLowerCase() === name ||
    candidate.displayName.toLocaleLowerCase() === name
  );
}

/** Metadata filters are applied before the parent pages and hydrates rows. */
export function filterProjectCandidates(
  candidates: AuthorizedProject[],
  action: ProjectsListAction,
): AuthorizedProject[] {
  return candidates.filter((candidate) => {
    if (action.types && !action.types.includes(candidate.type)) return false;
    if (action.purposes && !action.purposes.includes(candidate.purpose))
      return false;
    if (action.readiness && !action.readiness.includes(candidate.readiness)) {
      return false;
    }
    if (action.owner && !sameOwner(action.owner, candidate.owner)) return false;
    if (!action.includeDefault && candidate.isDefault) return false;
    if (action.name && !matchesExactName(candidate, action.name)) return false;
    if (action.query && !matchesQuery(candidate, action.query)) return false;
    return true;
  });
}

export async function listProjectCandidates(
  action: ProjectsListAction,
  caller: ProjectDiscoveryCaller,
): Promise<AuthorizedProject[]> {
  const authorized = await listAuthorizedProjects(caller);
  return filterProjectCandidates(authorized, action);
}

interface ProjectCounts {
  countsAvailable: boolean;
  taskCount: number | null;
  activeTaskCount: number | null;
  doneTaskCount: number | null;
}

const unavailableCounts: ProjectCounts = {
  countsAvailable: false,
  taskCount: null,
  activeTaskCount: null,
  doneTaskCount: null,
};

function countWorktrees(worktrees: WorktreeData[]): ProjectCounts {
  const discoverable = worktrees.filter(
    (worktree) =>
      worktree.hidden !== true && worktree.uuid !== COWORK_HOME_WORKTREE_ID,
  );
  const doneTaskCount = discoverable.filter(
    (worktree) => worktree.status === 'done',
  ).length;
  const taskCount = discoverable.length;
  return {
    countsAvailable: true,
    taskCount,
    doneTaskCount,
    activeTaskCount: taskCount - doneTaskCount,
  };
}

function countEntries(file: CoworkWorkEntriesFile): ProjectCounts {
  const discoverable = file.entries.filter(
    (entry) => entry.id !== COWORK_HOME_WORKTREE_ID,
  );
  const doneTaskCount = discoverable.filter(
    (entry) => entry.status === 'done',
  ).length;
  const taskCount = discoverable.length;
  return {
    countsAvailable: true,
    taskCount,
    doneTaskCount,
    activeTaskCount: taskCount - doneTaskCount,
  };
}

async function readCounts(
  candidate: AuthorizedProject,
): Promise<ProjectCounts> {
  if (candidate.readiness !== 'ready') return unavailableCounts;
  try {
    return candidate.type === 'code'
      ? countWorktrees(await readProjectWorktrees(candidate.projectId))
      : countEntries(await readProjectEntries(candidate.projectId));
  } catch {
    return unavailableCounts;
  }
}

async function readReliableConfig(
  candidate: AuthorizedProject,
): Promise<WorkspaceConfigFile | undefined> {
  if (
    candidate.config &&
    (candidate.configAuthority === 'ok' ||
      candidate.configAuthority === 'absent')
  ) {
    return candidate.config;
  }
  try {
    return (await readProjectConfigSnapshot(candidate.projectId)).config;
  } catch {
    return undefined;
  }
}

function hasSelections(config: WorkspaceConfigFile | undefined): boolean {
  return Object.keys(config?.defaultPluginSelections ?? {}).length > 0;
}

function toSafeRepo(repo: WorkspaceRepoData): SafeRepoDetails {
  const manifestUrl = sanitizeRemoteUrl(repo.manifestUrl ?? null);
  return {
    repoId: repo.id,
    name: repo.name,
    source: repo.source ?? 'local',
    ...(manifestUrl && !hasHostAbsolutePath(manifestUrl)
      ? { manifestUrl }
      : {}),
  };
}

/**
 * How long a checkout's resolved GitHub origin answers later listings. A
 * changed origin shows within this long; an agent paging or retrying a
 * listing doesn't respawn git for every checkout. The map holds one entry per
 * checkout listed, and expired entries go on the next lookup.
 */
const GITHUB_REPOSITORY_TTL_MS = 60_000;
/** Origin reads one multi-repo row runs at once (rows run a few at a time). */
const REPO_READ_CONCURRENCY = 4;
const githubRepositories = new Map<
  string,
  { readonly at: number; readonly value: Promise<string | null> }
>();

/**
 * A checkout's GitHub.com `owner/name`, so an agent outside any checkout (the
 * Orchestrator's home, a Cowork folder) can name the repository a project
 * means to `gh -R` and the GitHub tools. Best effort: none when unreadable.
 */
function githubRepositoryOf(repoPath: string): Promise<string | null> {
  const now = Date.now();
  const cached = githubRepositories.get(repoPath);
  if (cached && now - cached.at < GITHUB_REPOSITORY_TTL_MS) return cached.value;
  for (const [path, entry] of githubRepositories)
    if (now - entry.at >= GITHUB_REPOSITORY_TTL_MS)
      githubRepositories.delete(path);
  const value = repositoryForPath(repoPath).catch(() => null);
  githubRepositories.set(repoPath, { at: now, value });
  return value;
}

async function withGitHubRepository(
  repo: SafeRepoDetails,
  repoPath: string | undefined,
): Promise<SafeRepoDetails> {
  if (!repoPath) return repo;
  const githubRepository = await githubRepositoryOf(repoPath);
  return githubRepository ? { ...repo, githubRepository } : repo;
}

/** The effective repositories, as the sidebar projects them (never raw config). */
async function codeRepos(item: SidebarItem): Promise<SafeRepoDetails[]> {
  if (item.type === 'single-repo') {
    return [
      await withGitHubRepository(
        {
          repoId: SINGLE_REPO_USAGE_REPO_ID,
          name: item.name,
          source: 'local',
        },
        item.repoPath,
      ),
    ];
  }
  if (item.type === 'multi-repo') {
    return mapWithConcurrency(item.repos, REPO_READ_CONCURRENCY, (repo) =>
      withGitHubRepository(toSafeRepo(repo), repo.repoPath),
    );
  }
  return [];
}

function sharedMetadata(
  candidate: AuthorizedProject,
  item: SidebarItem,
  counts: ProjectCounts,
): Omit<ProjectRow, 'type' | 'details'> {
  return {
    projectId: candidate.projectId,
    purpose: candidate.purpose,
    name: candidate.name,
    displayName: candidate.displayName,
    ...(candidate.description ? { description: candidate.description } : {}),
    ...(candidate.createdAt ? { createdAt: candidate.createdAt } : {}),
    ...(candidate.lastActivityAt
      ? { lastActivityAt: candidate.lastActivityAt }
      : {}),
    color: item.color,
    isDefault: candidate.isDefault,
    readiness: candidate.readiness,
    owner: candidate.owner,
    ...counts,
  };
}

export async function hydrateProjectRow(
  candidate: AuthorizedProject,
): Promise<ProjectRow> {
  const item = candidate.item;
  const [counts, config, repos] = await Promise.all([
    readCounts(candidate),
    readReliableConfig(candidate),
    candidate.type === 'code' ? codeRepos(item) : [],
  ]);
  const metadata = sharedMetadata(candidate, item, counts);

  if (candidate.type === 'code') {
    const temporary = item.type === 'multi-repo' && item.temporary === true;
    return {
      ...metadata,
      type: 'code',
      details: {
        kind: 'code',
        codeKind: item.type === 'single-repo' ? 'single-repo' : 'multi-repo',
        temporary,
        // Mirrors apps/desktop-app/src/renderer/src/lib/app-actions/dispatcher.ts:1409; paths stay private.
        sourceControlledConfigAvailable:
          item.type !== 'multi-repo' ||
          (!temporary && Boolean(item.sourceRepoPath)),
        // Like the sidebar summary, the workspace-root repository is not counted.
        repoCount: repos.filter(
          (repo) => repo.repoId !== WORKSPACE_ROOT_REPO_ID,
        ).length,
        repos,
        alwaysShow: item.alwaysShow === true,
        hasDefaultPluginSelections: hasSelections(config),
      },
    };
  }

  return {
    ...metadata,
    type: 'cowork',
    details: {
      kind: 'cowork',
      ...(config?.cowork?.defaultModel
        ? { defaultModel: config.cowork.defaultModel }
        : {}),
      ...(config?.cowork?.defaultPresetId
        ? { defaultPresetId: config.cowork.defaultPresetId }
        : {}),
      presetCount: config?.cowork?.presets?.length ?? 0,
      hasDefaultPluginSelections: hasSelections(config),
      ...(config?.cowork?.archiveRetentionDays != null
        ? { archiveRetentionDays: config.cowork.archiveRetentionDays }
        : {}),
    },
  };
}
