import { realpath } from 'node:fs/promises';
import { isErrnoException } from '../type-guards';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import {
  CORE_WORKSPACE_ADHOC_JOIN_OPTIONS_QUERY_DEFINITIONS,
  type CoreWorkspaceAdhocJoinOption,
} from '@canopy/protocol/canopy-core';
import { remoteUrlsMatch } from '@canopy/protocol/repository-remote-url';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { isValidId } from '../identifiers';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type {
  W5WorktreeListReadRow,
  W5WorktreeListRow,
} from '../w5/worktree-list-repository';
import { normalizeCoreWorkspaceActivitySectionOrder } from './core-workspace-projection';
import {
  assertCheckoutResolves,
  readOverlaidRepos,
  type CheckoutRepo,
  type CheckoutWorkspaceConfig,
  type WorkspaceCheckoutReads,
} from './workspace-checkout-reads';
import type { WorkspaceConfigNormalizer } from './workspace-config-normalizer';

export const CORE_WORKSPACE_ADHOC_JOIN_OPTIONS_OPERATIONS: readonly string[] = [
  'core.workspace.adhocMultiRepoJoinOptions.list',
];

export interface CoreWorkspaceAdhocJoinOptionsModuleOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** The manifest normalizer Electron main reads with. */
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  /** Source checkout canopy.json reader for applying the source overlay. */
  readonly canopyJson: CanopyJsonSourcePort;
  /** Resolves a configured sourceRepoPath to its reference checkout root. */
  readonly repoRoot?: (
    sourceRepoPath: string,
    signal?: AbortSignal,
  ) => Promise<string>;
  /** Path flavor of the serving host (`win32` folds path comparisons). */
  readonly pathFlavor?: 'posix' | 'win32';
  /** Counts committed archived containers for a workspace; never throws. */
  readonly countArchivedContainers: (workspaceId: string) => Promise<number>;
  /**
   * Reads `remote.origin.url` through the daemon's trusted Git read host.
   * Returns `null` when unavailable or when the repo has no origin remote.
   */
  readonly readOriginUrl: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
}

export type RepoIdentity =
  | {
      readonly kind: 'remote';
      readonly remoteUrl: string;
      readonly repoPath: string;
    }
  | { readonly kind: 'path'; readonly repoPath: string };

interface LoadedWorkspace {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly temporary: boolean;
  readonly temporaryRepoIdentityKeys?: readonly string[] | undefined;
  readonly repoPath?: string;
  readonly repos: readonly {
    readonly id: string;
    readonly name: string;
    readonly repoPath: string;
    readonly manifestUrl?: string;
  }[];
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new CanopyOperationError({
    kind: 'cancelled',
    message: 'Ad-hoc join options listing was cancelled.',
    retry: { kind: 'never' },
  });
}

function isHostAbsolute(value: string, pathFlavor: 'posix' | 'win32'): boolean {
  return pathFlavor === 'win32' ? win32.isAbsolute(value) : isAbsolute(value);
}

function normalizePathIdentity(
  repoPath: string,
  pathFlavor: 'posix' | 'win32',
): string {
  if (pathFlavor === 'win32') {
    return win32.resolve(repoPath).toLowerCase();
  }
  return resolve(repoPath);
}

export function identitiesMatch(
  left: RepoIdentity,
  right: RepoIdentity,
): boolean {
  if (left.kind === 'remote' && right.kind === 'remote') {
    return remoteUrlsMatch(left.remoteUrl, right.remoteUrl);
  }
  return left.repoPath === right.repoPath;
}

function workspaceAddsNewRepo(
  sourceIdentities: readonly RepoIdentity[],
  joinIdentities: readonly RepoIdentity[],
): boolean {
  return joinIdentities.some(
    (joinIdentity) =>
      !sourceIdentities.some((sourceIdentity) =>
        identitiesMatch(sourceIdentity, joinIdentity),
      ),
  );
}

function minimalWorktreeRow(row: W5WorktreeListReadRow): W5WorktreeListRow {
  return row;
}

function toWireOption(
  workspace: LoadedWorkspace,
): CoreWorkspaceAdhocJoinOption {
  return {
    id: workspace.id,
    name: workspace.name,
    ...(workspace.color !== undefined ? { color: workspace.color } : {}),
    isMultiRepo: workspace.type === 'multi-repo',
    repoCount: workspace.type === 'multi-repo' ? workspace.repos.length : 1,
    temporary: workspace.type === 'multi-repo' && workspace.temporary,
  };
}

export interface RepositorySelectionReader {
  list(
    signal: AbortSignal,
    includeEmptyTemporary: boolean,
  ): Promise<LoadedWorkspace[]>;
  resolveRepoIdentity(
    repoPath: string,
    manifestUrl: string | undefined,
    signal: AbortSignal,
  ): Promise<RepoIdentity>;
  resolveWorkspaceIdentities(
    workspace: LoadedWorkspace,
    signal: AbortSignal,
  ): Promise<RepoIdentity[]>;
}

/** Join and temporary-create must see the same source overlays and exclusions. */
export function createRepositorySelectionReader(
  options: CoreWorkspaceAdhocJoinOptionsModuleOptions,
  canonicalize = false,
): RepositorySelectionReader {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const pathFlavor = options.pathFlavor ?? 'posix';
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const indexReader = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifestReader = readers.manifest();
  const worktreeReader = readers.worktrees(minimalWorktreeRow);

  async function resolveRepoIdentity(
    repoPath: string,
    manifestUrl: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<RepoIdentity> {
    throwIfAborted(signal);
    const canonical = canonicalize
      ? await realpath(repoPath).catch((error: unknown) => {
          if (isErrnoException(error) && error.code === 'ENOENT')
            return repoPath;
          throw error;
        })
      : repoPath;
    const normalizedPath = normalizePathIdentity(canonical, pathFlavor);
    const hint = manifestUrl?.trim();
    if (hint) {
      return { kind: 'remote', remoteUrl: hint, repoPath: normalizedPath };
    }
    const remoteUrl = (
      await options.readOriginUrl(repoPath, signal).catch(() => null)
    )?.trim();
    throwIfAborted(signal);
    if (remoteUrl) {
      return { kind: 'remote', remoteUrl, repoPath: normalizedPath };
    }
    return { kind: 'path', repoPath: normalizedPath };
  }

  async function resolveWorkspaceIdentities(
    workspace: LoadedWorkspace,
    signal: AbortSignal | undefined,
  ): Promise<RepoIdentity[]> {
    if (workspace.type === 'single-repo') {
      if (!workspace.repoPath) return [];
      return [await resolveRepoIdentity(workspace.repoPath, undefined, signal)];
    }
    if (workspace.type === 'multi-repo') {
      return Promise.all(
        workspace.repos.map((repo) =>
          resolveRepoIdentity(repo.repoPath, repo.manifestUrl, signal),
        ),
      );
    }
    return [];
  }

  async function list(
    signal: AbortSignal,
    includeEmptyTemporary: boolean,
  ): Promise<LoadedWorkspace[]> {
    throwIfAborted(signal);
    const index = await indexReader.readStored();
    if (index.authority !== 'ok' && index.authority !== 'absent') {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: 'Workspace index unavailable',
        retry: { kind: 'never' },
      });
    }
    throwIfAborted(signal);

    const sorted = [...index.entries].sort(
      (left, right) => left.order - right.order,
    );
    const resolveRepoRoot = options.repoRoot;
    const repoRootCache = new Map<string, Promise<string>>();
    const checkout: WorkspaceCheckoutReads = {
      dataRoot: options.dataRoot,
      canopyJson: options.canopyJson,
      ...(resolveRepoRoot
        ? {
            repoRoot: (sourceRepoPath: string): Promise<string> => {
              throwIfAborted(signal);
              const cached = repoRootCache.get(sourceRepoPath);
              if (cached) return cached;
              const pending = resolveRepoRoot(sourceRepoPath, signal);
              repoRootCache.set(sourceRepoPath, pending);
              return pending;
            },
          }
        : {}),
    };
    const loaded = await Promise.all(
      sorted.map(async (entry): Promise<LoadedWorkspace | null> => {
        if (!isValidId(entry.id)) return null;
        const manifest = await manifestReader.read(entry.id);
        throwIfAborted(signal);
        if (manifest.authority === 'unreadable') return null;
        if (entry.type === 'cowork') {
          return {
            id: entry.id,
            name: entry.name,
            ...(entry.color !== undefined ? { color: entry.color } : {}),
            type: 'cowork',
            temporary: false,
            repos: [],
          };
        }
        if (manifest.authority !== 'ok') return null;
        const normalized =
          options.normalizer.normalizeWorkspaceConfig(manifest);
        if (normalized.authority !== 'ok') return null;
        const { config } = normalized;
        if (
          entry.type === 'single-repo' &&
          (typeof config.repoPath !== 'string' ||
            !isHostAbsolute(config.repoPath, pathFlavor))
        ) {
          return null;
        }
        const isTemporary =
          entry.type === 'multi-repo' && config.temporary === true;
        const alwaysShow = manifest.document.alwaysShow === true;
        if (isTemporary && !alwaysShow && !includeEmptyTemporary) {
          const list = await worktreeReader.read(entry.id);
          throwIfAborted(signal);
          const hasWorktrees =
            list.authority === 'ok' && list.worktrees.length > 0;
          if (!hasWorktrees) {
            const archived = await options
              .countArchivedContainers(entry.id)
              .catch(() => 0);
            throwIfAborted(signal);
            if (archived === 0) return null;
          }
        }
        const checkoutConfig: CheckoutWorkspaceConfig = {
          type: config.type,
          ...(config.repoPath !== undefined
            ? { repoPath: config.repoPath }
            : {}),
          ...(config.sourceRepoPath !== undefined
            ? { sourceRepoPath: config.sourceRepoPath }
            : {}),
          repos: config.repos,
          ...(config.scripts !== undefined ? { scripts: config.scripts } : {}),
          ...(config.suppressedRepoIds !== undefined
            ? { suppressedRepoIds: config.suppressedRepoIds }
            : {}),
        };
        let overlaid: readonly CheckoutRepo[] = config.repos;
        try {
          if (entry.type === 'multi-repo') {
            overlaid = await readOverlaidRepos(checkoutConfig, checkout);
            throwIfAborted(signal);
          }
          await assertCheckoutResolves(
            entry.type,
            checkoutConfig,
            overlaid,
            checkout,
          );
        } catch {
          throwIfAborted(signal);
          // A workspace whose checkout config cannot be read is left out,
          // matching Electron main's sidebar read.
          return null;
        }
        throwIfAborted(signal);
        const repos: readonly {
          readonly id: string;
          readonly name: string;
          readonly repoPath: string;
          readonly manifestUrl?: string;
        }[] =
          entry.type === 'multi-repo'
            ? overlaid
                .filter((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID)
                .map((repo) => ({
                  id: repo.id,
                  name: repo.name,
                  repoPath: repo.repoPath,
                  ...(repo.manifestUrl !== undefined
                    ? { manifestUrl: repo.manifestUrl }
                    : {}),
                }))
            : [];
        return {
          id: entry.id,
          name: entry.name,
          ...(entry.color !== undefined ? { color: entry.color } : {}),
          type: entry.type,
          temporary: isTemporary,
          temporaryRepoIdentityKeys: config.temporaryRepoIdentityKeys,
          ...(entry.type === 'single-repo' && config.repoPath
            ? { repoPath: config.repoPath }
            : {}),
          repos,
        };
      }),
    );

    const items = loaded.filter(
      (item): item is LoadedWorkspace => item !== null,
    );
    return items;
  }
  return { list, resolveRepoIdentity, resolveWorkspaceIdentities };
}
/**
 * The daemon's `core.workspace.adhocMultiRepoJoinOptions.list` (CAN-9912):
 * lists saved workspaces that add at least one repository not already present
 * in `sourceWorkspaceId`. Uses the daemon's W5 workspace index/manifests and
 * trusted `GitRepositoryReader` (`origin-url`) with zero host paths on the wire.
 */
export function createCoreWorkspaceAdhocJoinOptionsModule(
  options: CoreWorkspaceAdhocJoinOptionsModuleOptions,
): RuntimeModule {
  const reader = createRepositorySelectionReader(options);
  return defineRuntimeModule({
    name: 'core.workspace.adhocJoinOptions',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_WORKSPACE_ADHOC_JOIN_OPTIONS_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.adhocMultiRepoJoinOptions.list': async (
          { sourceWorkspaceId },
          context,
        ) => {
          if (!isValidId(sourceWorkspaceId)) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message:
                'Invalid sourceWorkspaceId: must be lowercase alphanumeric with hyphens',
              retry: { kind: 'never' },
            });
          }
          const items = await reader.list(context.signal, false);
          const sourceWorkspace = items.find(
            (item) => item.id === sourceWorkspaceId,
          );
          if (!sourceWorkspace) {
            throw new CanopyOperationError({
              kind: 'not_found',
              code: 'core.workspace.notFound',
              message: `Project ${sourceWorkspaceId} not found`,
              retry: { kind: 'never' },
            });
          }
          if (sourceWorkspace.type === 'cowork') {
            return { options: [] };
          }

          const sourceIdentities = await reader.resolveWorkspaceIdentities(
            sourceWorkspace,
            context.signal,
          );
          const joinOptions: CoreWorkspaceAdhocJoinOption[] = [];
          for (const item of items) {
            if (item.id === sourceWorkspaceId || item.type === 'cowork') {
              continue;
            }
            const joinIdentities = await reader.resolveWorkspaceIdentities(
              item,
              context.signal,
            );
            if (workspaceAddsNewRepo(sourceIdentities, joinIdentities)) {
              joinOptions.push(toWireOption(item));
            }
          }
          return { options: joinOptions };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
