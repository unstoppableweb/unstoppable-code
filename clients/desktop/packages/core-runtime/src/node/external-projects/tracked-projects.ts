import { isAbsolute, join, resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { canopyUnavailableError } from '../../runtime/errors';
import { mapWithConcurrency } from '../concurrency';
import {
  GitRepositoryReadError,
  type GitRepositoryReader,
} from '../git/repository-reads';
import { isQualifiedHostPath } from '../org-projects/folder-inspection-policy';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import {
  assertCheckoutResolves,
  readOverlaidRepos,
  type CheckoutWorkspaceConfig,
  type WorkspaceCheckoutReads,
} from '../workspace/workspace-checkout-reads';
import type { WorkspaceConfigFile } from '../workspace/workspace-config-types';
import type { WorkspaceConfigNormalizer } from '../workspace/workspace-config-normalizer';
import { safeRealpath } from './excluded-roots';
import type { ExistingWorkspaceIdentity } from './normalize';

const PROJECT_READ_CONCURRENCY = 8;
const GIT_READ_CONCURRENCY = 4;

export interface DiscoveryGitReads {
  topLevel(directory: string, signal: AbortSignal): Promise<string | null>;
  commonDir(topLevel: string, signal: AbortSignal): Promise<string>;
}

export function createDiscoveryGitReads(options: {
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly dataRoot: string;
  readonly timeoutMs: number;
}): DiscoveryGitReads {
  const bounded = (signal: AbortSignal): AbortSignal =>
    AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]);
  return {
    async topLevel(directory, signal) {
      try {
        const found = await options.git.read(
          { kind: 'toplevel', directory },
          options.dataRoot,
          { signal: bounded(signal), environment: undefined },
        );
        return found.trim();
      } catch (error) {
        if (error instanceof GitRepositoryReadError && error.notGitRepository)
          return null;
        throw error;
      }
    },
    async commonDir(topLevel, signal) {
      const found = await options.git.read({ kind: 'common-dir' }, topLevel, {
        signal: bounded(signal),
        environment: undefined,
      });
      return realpath(resolve(topLevel, found.trim()));
    },
  };
}

function checkoutConfig(config: WorkspaceConfigFile): CheckoutWorkspaceConfig {
  return {
    type: config.type,
    ...(config.repoPath !== undefined && { repoPath: config.repoPath }),
    ...(config.sourceRepoPath !== undefined && {
      sourceRepoPath: config.sourceRepoPath,
    }),
    repos: config.repos.map(({ id, name, repoPath, scripts }) => ({
      id,
      name,
      repoPath,
      ...(scripts !== undefined && { scripts }),
    })),
    ...(config.scripts !== undefined && { scripts: config.scripts }),
    ...(config.suppressedRepoIds !== undefined && {
      suppressedRepoIds: config.suppressedRepoIds,
    }),
  };
}

interface TrackedProject {
  readonly id: string;
  readonly name: string;
  readonly type: ExistingWorkspaceIdentity['type'];
  readonly rootPaths: readonly string[];
  readonly gitRoots: readonly string[];
  readonly attachedRoots?: readonly string[];
  readonly attached?: boolean;
}

export function createTrackedProjectReader(options: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly checkout: WorkspaceCheckoutReads;
  readonly git: Pick<DiscoveryGitReads, 'commonDir'>;
}): (signal: AbortSignal) => Promise<ExistingWorkspaceIdentity[]> {
  const readers = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const manifests = readers.manifest();
  const index = readers.index(() => undefined);

  const readProject = async (entry: {
    readonly id: string;
    readonly name: string;
    readonly type: ExistingWorkspaceIdentity['type'];
  }): Promise<TrackedProject | null> => {
    const read = await manifests.read(entry.id);
    if (read.authority === 'unreadable') return null;
    const detail = options.normalizer.normalizeWorkspaceConfig(read);
    if (detail.authority === 'unreadable') return null;
    const { config } = detail;
    const base = { id: entry.id, name: entry.name, type: entry.type };
    if (entry.type === 'cowork')
      return {
        ...base,
        rootPaths: config.externalPath ? [config.externalPath] : [],
        gitRoots: [],
        attachedRoots: config.repos
          .map((repo) => repo.repoPath)
          .filter((repoPath) =>
            isQualifiedHostPath(repoPath, options.platform === 'win32'),
          ),
      };
    const checked = checkoutConfig(config);
    if (entry.type === 'single-repo') {
      if (!config.repoPath || !isAbsolute(config.repoPath)) return null;
      await assertCheckoutResolves(entry.type, checked, [], options.checkout);
      return {
        ...base,
        rootPaths: [config.repoPath],
        gitRoots: [config.repoPath],
      };
    }
    const repos = await readOverlaidRepos(checked, options.checkout);
    await assertCheckoutResolves(entry.type, checked, repos, options.checkout);
    const roots = [
      ...(config.sourceRepoPath ? [config.sourceRepoPath] : []),
      ...repos.map((repo) => repo.repoPath),
    ];
    return { ...base, rootPaths: roots, gitRoots: roots };
  };

  return async (signal) => {
    const snapshot = await index.readStored();
    if (snapshot.authority === 'unreadable') throw canopyUnavailableError();
    const entries = [...snapshot.entries].sort(
      (left, right) => left.order - right.order,
    );
    const projects = await mapWithConcurrency(
      entries,
      PROJECT_READ_CONCURRENCY,
      (entry) => readProject(entry).catch(() => null),
    );
    const known = projects.filter((project) => project !== null);
    const attached = known.flatMap(({ attachedRoots = [], ...project }) =>
      attachedRoots.length === 0
        ? []
        : [
            {
              ...project,
              rootPaths: attachedRoots,
              gitRoots: attachedRoots,
              attached: true,
            },
          ],
    );
    const identities: ExistingWorkspaceIdentity[] = [];
    for (const project of [...known, ...attached]) {
      signal.throwIfAborted();
      const commonDirs = await mapWithConcurrency(
        project.gitRoots,
        GIT_READ_CONCURRENCY,
        (root) => options.git.commonDir(root, signal).catch(() => null),
      );
      identities.push({
        id: project.id,
        name: project.name,
        type: project.type,
        rootPaths: await Promise.all(project.rootPaths.map(safeRealpath)),
        gitCommonDirs: commonDirs.filter(
          (directory): directory is string => directory !== null,
        ),
        attached: project.attached === true,
      });
    }
    return identities;
  };
}
