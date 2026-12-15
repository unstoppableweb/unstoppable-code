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

/*
 * CAN-9123: the folders a manual memory import reads Claude Code memory
 * from, resolved on the daemon as Electron main resolves them, so the daemon
 * lists the same files with the same digest main's import checks.
 *
 * - One project: its settings as stored, without the source overlay, as main
 *   reads them for that project. Settings that can't be read, or are
 *   missing, refuse the list.
 * - Every project: the sidebar's projection, each index entry by its type,
 *   with the source overlay, and a single-repo project without an absolute
 *   path left out as the sidebar leaves it out. Anything the daemon can't
 *   prove main reads the same way (an index or settings without authority,
 *   a project the daemon's workspace list leaves out, a source checkout whose
 *   repository root or config can't be read) refuses the whole list, and
 *   main answers in process.
 *
 * Errors never carry a path.
 */

/** A folder whose Claude Code memory a manual import reads. */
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

/** The daemon can't prove it resolves the folders main resolves. */
export class MemoryImportTargetsUnavailableError extends Error {
  constructor(readonly reason: MemoryImportTargetsUnavailableReason) {
    super(`The memory import folders could not be resolved here (${reason}).`);
    this.name = 'MemoryImportTargetsUnavailableError';
  }
}

export interface DaemonMemoryImportTargetOptions {
  /** The data root Electron main keeps its projects under. */
  readonly dataRoot: string;
  /** The manifest normalizer Electron main reads with. */
  readonly normalizer: WorkspaceConfigNormalizer;
  /**
   * The checkout reads the source overlay needs. Its `repoRoot` is called
   * directly: a throw, a timeout or an empty answer refuses the list.
   */
  readonly checkout?: WorkspaceCheckoutReads;
  /** Every project the daemon's own workspace list names. */
  readonly workspaceIds: () => Promise<readonly string[]>;
  /** How long a source checkout's repository root read may take. */
  readonly repoRootTimeoutMs?: number;
}

export interface DaemonMemoryImportTargets {
  /** One listed project's folders, from its stored settings. */
  project(workspaceId: string): Promise<MemoryImportFolderTarget[]>;
  /** Every project's folders, as the sidebar projects them. */
  all(): Promise<MemoryImportFolderTarget[]>;
  /** {@link project}'s folders with their repository IDs (CAN-9905). */
  projectRepos(workspaceId: string): Promise<MemoryImportProjectRepo[]>;
  /**
   * {@link all}'s folders, by project, with their repository IDs (CAN-9905).
   * With `skip`, a project whose folders can't be resolved is left out and
   * named to it instead of refusing every project; a damaged index still
   * refuses.
   */
  allProjects(options?: {
    readonly skip?: (workspaceId: string) => void;
  }): Promise<MemoryImportProjectFolders[]>;
}

/** One repository folder a project imports from (CAN-9905). */
export interface MemoryImportProjectRepo {
  readonly repoPath: string;
  /** The project's own root (`__workspace_root__`) or the repository's ID. */
  readonly repoId?: string;
}

/** A project's folders, in sidebar order (CAN-9905). */
export interface MemoryImportProjectFolders {
  readonly workspaceId: string;
  readonly repos: readonly MemoryImportProjectRepo[];
}

/** The project's own root, as Electron main tags its imports. */
const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';

const DEFAULT_REPO_ROOT_TIMEOUT_MS = 10_000;

function unavailable(
  reason: MemoryImportTargetsUnavailableReason,
): MemoryImportTargetsUnavailableError {
  return new MemoryImportTargetsUnavailableError(reason);
}

/** Every folder must be absolute: a relative one resolves per process. */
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

  /** The reference checkout, read directly; anything but a path refuses. */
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

  /** The repositories after the source overlay, as the sidebar reads them. */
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

  /** Main's import targets for a project of `type`, before the overlay. */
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
    // Settings that can't be read, or are missing, are refused: main then
    // answers from its own read of them.
    const read = await manifests.read(workspaceId);
    if (read.authority !== 'ok') throw unavailable('settings');
    const detail = normalizer.normalizeWorkspaceConfig(read);
    if (detail.authority !== 'ok') throw unavailable('settings');
    const config = detail.config;
    return checkedRepos(storedRepos(workspaceId, config.type, config));
  }

  /** One index entry's folders; null for an entry the sidebar leaves out. */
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
    // Every path is checked, as the flat list always was.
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
