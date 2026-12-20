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
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type {
  W5WorktreeListReadRow,
  W5WorktreeListRow,
} from '../w5/worktree-list-repository';
import { normalizeCoreWorkspaceActivitySectionOrder } from './core-workspace-projection';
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

type RepoIdentity =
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
  readonly repoPath?: string;
  readonly repos: readonly {
    readonly id: string;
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

function identitiesMatch(left: RepoIdentity, right: RepoIdentity): boolean {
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

/**
 * The daemon's `core.workspace.adhocMultiRepoJoinOptions.list` (CAN-9912):
 * lists saved workspaces that add at least one repository not already present
 * in `sourceWorkspaceId`. Uses the daemon's W5 workspace index/manifests and
 * trusted `GitRepositoryReader` (`origin-url`) with zero host paths on the wire.
 */
export function createCoreWorkspaceAdhocJoinOptionsModule(
  options: CoreWorkspaceAdhocJoinOptionsModuleOptions,
): RuntimeModule {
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
    const normalizedPath = normalizePathIdentity(repoPath, pathFlavor);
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
          throwIfAborted(context.signal);
          const index = await indexReader.readStored();
          if (index.authority !== 'ok' && index.authority !== 'absent') {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.workspace.invalidState',
              message: 'Workspace index unavailable',
              retry: { kind: 'never' },
            });
          }
          throwIfAborted(context.signal);

          const sorted = [...index.entries].sort(
            (left, right) => left.order - right.order,
          );
          const loaded = await Promise.all(
            sorted.map(async (entry): Promise<LoadedWorkspace | null> => {
              if (!isValidId(entry.id)) return null;
              const manifest = await manifestReader.read(entry.id);
              throwIfAborted(context.signal);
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
              if (isTemporary && !alwaysShow) {
                const list = await worktreeReader.read(entry.id);
                throwIfAborted(context.signal);
                const hasWorktrees =
                  list.authority === 'ok' && list.worktrees.length > 0;
                if (!hasWorktrees) {
                  const archived = await options
                    .countArchivedContainers(entry.id)
                    .catch(() => 0);
                  throwIfAborted(context.signal);
                  if (archived === 0) return null;
                }
              }
              const repos =
                entry.type === 'multi-repo'
                  ? config.repos
                      .filter((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID)
                      .map((repo) => ({
                        id: repo.id,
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

          const sourceIdentities = await resolveWorkspaceIdentities(
            sourceWorkspace,
            context.signal,
          );
          const joinOptions: CoreWorkspaceAdhocJoinOption[] = [];
          for (const item of items) {
            if (item.id === sourceWorkspaceId || item.type === 'cowork') {
              continue;
            }
            const joinIdentities = await resolveWorkspaceIdentities(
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
