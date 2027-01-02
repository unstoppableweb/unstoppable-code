import { isAbsolute, join } from 'node:path';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type { WorkspaceConfigFile } from './workspace-config-types';
import type { WorkspaceConfigNormalizer } from './workspace-config-normalizer';
import {
  readOverlaidRepos,
  type CheckoutWorkspaceConfig,
  type WorkspaceCheckoutReads,
} from './workspace-checkout-reads';

export interface MemoryImportFolderTarget {
  readonly tool: 'claude-code';
  readonly repoPath: string;
}

export type MemoryImportTargetsUnavailableReason =
  | 'index'
  | 'settings'
  | 'listing'
  | 'source_root'
  | 'source_config'
  | 'relative_path';

export class MemoryImportTargetsUnavailableError extends Error {
  constructor(readonly reason: MemoryImportTargetsUnavailableReason) {
    super(`The memory import folders could not be resolved here (${reason}).`);
    this.name = 'MemoryImportTargetsUnavailableError';
  }
}

export interface DaemonMemoryImportTargetOptions {
  readonly dataRoot: string;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly checkout?: WorkspaceCheckoutReads;
  readonly workspaceIds: () => Promise<readonly string[]>;
  readonly repoRootTimeoutMs?: number;
}

export interface DaemonMemoryImportTargets {
  project(workspaceId: string): Promise<MemoryImportFolderTarget[]>;
  all(): Promise<MemoryImportFolderTarget[]>;
  projectRepos(workspaceId: string): Promise<MemoryImportProjectRepo[]>;
  allProjects(options?: {
    readonly skip?: (workspaceId: string) => void;
  }): Promise<MemoryImportProjectFolders[]>;
}

export interface MemoryImportProjectRepo {
  readonly repoPath: string;
  readonly repoId?: string;
}

export interface MemoryImportProjectFolders {
  readonly workspaceId: string;
  readonly repos: readonly MemoryImportProjectRepo[];
}

const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';

const DEFAULT_REPO_ROOT_TIMEOUT_MS = 10_000;

function unavailable(
  reason: MemoryImportTargetsUnavailableReason,
): MemoryImportTargetsUnavailableError {
  return new MemoryImportTargetsUnavailableError(reason);
}

function checkedRepos(
  repos: readonly MemoryImportProjectRepo[],
): MemoryImportProjectRepo[] {
  if (repos.some((repo) => !isAbsolute(repo.repoPath)))
    throw unavailable('relative_path');
  return [...repos];
}

function folders(
  repos: readonly MemoryImportProjectRepo[],
): MemoryImportFolderTarget[] {
  return checkedRepos(repos).map(({ repoPath }) => ({
    tool: 'claude-code',
    repoPath,
  }));
}

function checkoutConfig(config: WorkspaceConfigFile): CheckoutWorkspaceConfig {
  return {
    type: config.type,
    ...(config.repoPath !== undefined && { repoPath: config.repoPath }),
    ...(config.sourceRepoPath !== undefined && {
      sourceRepoPath: config.sourceRepoPath,
    }),
    repos: config.repos.map(({ id, name, repoPath }) => ({
      id,
      name,
      repoPath,
    })),
    ...(config.suppressedRepoIds !== undefined && {
      suppressedRepoIds: config.suppressedRepoIds,
    }),
  };
}

export function createDaemonMemoryImportTargets(
  options: DaemonMemoryImportTargetOptions,
): DaemonMemoryImportTargets {
  const { dataRoot, normalizer } = options;
  const readers = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const manifests = readers.manifest();
  const index = readers.index(() => undefined);
  const timeoutMs = options.repoRootTimeoutMs ?? DEFAULT_REPO_ROOT_TIMEOUT_MS;

  async function repositoryRoot(sourceRepoPath: string): Promise<string> {
    const read = options.checkout?.repoRoot;
    if (!read) throw unavailable('source_root');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const root = await Promise.race([
        read(sourceRepoPath),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(unavailable('source_root')),
            timeoutMs,
          );
        }),
      ]);
      if (typeof root !== 'string' || root.length === 0)
        throw unavailable('source_root');
      return root;
    } catch {
      throw unavailable('source_root');
    } finally {
      clearTimeout(timer);
    }
  }

  async function overlaidRepos(
    config: WorkspaceConfigFile,
    sourceRepoPath: string,
  ): Promise<MemoryImportProjectRepo[]> {
    const checkout = options.checkout;
    if (!checkout) throw unavailable('source_root');
    const root = await repositoryRoot(sourceRepoPath);
    try {
      const repos = await readOverlaidRepos(checkoutConfig(config), {
        ...checkout,
        repoRoot: () => Promise.resolve(root),
      });
      return repos.map((repo) => ({
        repoPath: repo.repoPath,
        repoId: repo.id,
      }));
    } catch {
      throw unavailable('source_config');
    }
  }

  function storedRepos(
    workspaceId: string,
    type: WorkspaceConfigFile['type'],
    config: WorkspaceConfigFile,
  ): MemoryImportProjectRepo[] {
    if (type === 'cowork')
      return [
        {
          repoPath:
            config.externalPath ??
            join(dataRoot, 'workspaces', workspaceId, 'home'),
        },
      ];
    if (type === 'single-repo')
      return config.repoPath ? [{ repoPath: config.repoPath }] : [];
    return [
      ...(config.sourceRepoPath
        ? [{ repoPath: config.sourceRepoPath, repoId: WORKSPACE_ROOT_REPO_ID }]
        : []),
      ...config.repos.map((repo) => ({
        repoPath: repo.repoPath,
        repoId: repo.id,
      })),
    ];
  }

  async function projectRepos(
    workspaceId: string,
  ): Promise<MemoryImportProjectRepo[]> {
    const read = await manifests.read(workspaceId);
    if (read.authority !== 'ok') throw unavailable('settings');
    const detail = normalizer.normalizeWorkspaceConfig(read);
    if (detail.authority !== 'ok') throw unavailable('settings');
    const config = detail.config;
    return checkedRepos(storedRepos(workspaceId, config.type, config));
  }

  async function resolveEntry(
    entry: { id: string; type: WorkspaceConfigFile['type'] },
    listed: ReadonlySet<string>,
  ): Promise<MemoryImportProjectFolders | null> {
    const read = await manifests.read(entry.id);
    if (read.authority !== 'ok') throw unavailable('settings');
    const detail = normalizer.normalizeWorkspaceConfig(read);
    if (detail.authority !== 'ok') throw unavailable('settings');
    const config = detail.config;
    if (
      entry.type === 'single-repo' &&
      (!config.repoPath || !isAbsolute(config.repoPath))
    )
      return null;
    if (!listed.has(entry.id)) throw unavailable('listing');
    if (entry.type !== 'multi-repo') {
      return {
        workspaceId: entry.id,
        repos: storedRepos(entry.id, entry.type, config),
      };
    }
    const sourceRepoPath =
      config.type === 'single-repo' ? undefined : config.sourceRepoPath;
    if (!sourceRepoPath) {
      return {
        workspaceId: entry.id,
        repos: config.repos.map((repo) => ({
          repoPath: repo.repoPath,
          repoId: repo.id,
        })),
      };
    }
    return {
      workspaceId: entry.id,
      repos: [
        { repoPath: sourceRepoPath, repoId: WORKSPACE_ROOT_REPO_ID },
        ...(await overlaidRepos(config, sourceRepoPath)),
      ],
    };
  }

  function checkedProject(
    project: MemoryImportProjectFolders,
  ): MemoryImportProjectFolders {
    return { ...project, repos: checkedRepos(project.repos) };
  }

  async function allProjects(mode?: {
    readonly skip?: (workspaceId: string) => void;
  }): Promise<MemoryImportProjectFolders[]> {
    const snapshot = await index.readStored();
    if (snapshot.authority !== 'ok' && snapshot.authority !== 'absent')
      throw unavailable('index');
    const listed = new Set(await options.workspaceIds());
    const entries = snapshot.entries
      .map((entry, position) => ({ entry, position }))
      .sort(
        (left, right) =>
          left.entry.order - right.entry.order ||
          left.position - right.position,
      )
      .map(({ entry }) => entry);
    const seen = new Set<string>();
    const projects: MemoryImportProjectFolders[] = [];
    for (const entry of entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      if (!mode?.skip) {
        const project = await resolveEntry(entry, listed);
        if (project) projects.push(project);
        continue;
      }
      try {
        const project = await resolveEntry(entry, listed);
        if (project) projects.push(checkedProject(project));
      } catch (error) {
        if (!(error instanceof MemoryImportTargetsUnavailableError))
          throw error;
        mode.skip(entry.id);
      }
    }
    checkedRepos(projects.flatMap((project) => project.repos));
    return projects;
  }

  return {
    async project(workspaceId) {
      return folders(await projectRepos(workspaceId));
    },
    async all() {
      return folders((await allProjects()).flatMap((project) => project.repos));
    },
    projectRepos,
    allProjects,
  };
}
