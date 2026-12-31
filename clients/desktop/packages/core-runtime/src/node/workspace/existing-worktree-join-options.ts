import { isAbsolute, join, resolve, win32 } from 'node:path';
import {
  CORE_WORKSPACE_EXISTING_WORKTREE_JOIN_OPTIONS_QUERY_DEFINITIONS,
  type CoreWorkspaceExistingWorktreeJoinBusyReason,
  type CoreWorkspaceExistingWorktreeJoinCandidate,
  type CoreWorkspaceExistingWorktreeJoinGroup,
  type CoreWorkspaceExistingWorktreeJoinOptionsListResult,
  type CoreWorkspaceExistingWorktreeJoinRepoOverlap,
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
import { worktreeCheckoutNameOfRow } from '../w5/worktree-storage-keys';
import { normalizeCoreWorkspaceActivitySectionOrder } from './core-workspace-projection';
import type { WorkspaceConfigNormalizer } from './workspace-config-normalizer';

export const CORE_WORKSPACE_EXISTING_WORKTREE_JOIN_OPTIONS_OPERATIONS: readonly string[] =
  ['core.workspace.existingWorktreeJoinOptions.list'];

export interface ExistingWorktreeCheckoutChangeStatus {
  readonly branch: string;
  readonly hasChanges: boolean;
}

export interface CoreWorkspaceExistingWorktreeJoinOptionsModuleOptions {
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
  /**
   * Reads branch name and dirty/ahead change status for a worktree checkout
   * through the daemon's trusted Git read host.
   */
  readonly readCheckoutChangeStatus: (
    checkoutPath: string,
    baseBranch: string | undefined,
    signal?: AbortSignal,
  ) => Promise<ExistingWorktreeCheckoutChangeStatus>;
  /** Lists `${workspaceId}/${worktreeId}` keys with a running pipeline execution. */
  readonly listRunningPipelineWorktreeKeys: (
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<string>>;
  /**
   * Lists `${workspaceId}/${worktreeId}` keys with an active chat turn on the
   * daemon. Returns an empty set when the daemon chat/agent host is uncomposed.
   */
  readonly listActiveChatWorktreeKeys?: (
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<string>>;
}

type RepoIdentity =
  | {
      readonly kind: 'remote';
      readonly remoteUrl: string;
      readonly repoPath: string;
    }
  | { readonly kind: 'path'; readonly repoPath: string };

interface LoadedWorkspaceRepo {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string;
  readonly manifestUrl?: string;
}

interface JoinWorktreeRow extends W5WorktreeListRow {
  readonly setupPhase?: string;
  readonly healthIssue?: unknown;
  readonly trackedBaseBranch?: string;
  readonly trackedRepoBaseBranches?: Readonly<Record<string, string>>;
  readonly checkoutName: string;
}

interface LoadedWorkspace {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly order: number;
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly temporary: boolean;
  readonly repoPath?: string;
  readonly repos: readonly LoadedWorkspaceRepo[];
  readonly worktrees: readonly JoinWorktreeRow[];
}

interface ResolvedRepoEntry {
  readonly name: string;
  readonly sourceRepoId?: string;
  readonly identity: RepoIdentity;
}

interface SourceRepoStatus {
  readonly entry: ResolvedRepoEntry;
  readonly status: ExistingWorktreeCheckoutChangeStatus;
}

function readStringRecord(
  value: unknown,
): Readonly<Record<string, string>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
      count += 1;
    }
  }
  return count > 0 ? result : undefined;
}

function mapJoinWorktreeRow(row: W5WorktreeListReadRow): JoinWorktreeRow {
  const setupPhase =
    typeof row.setupPhase === 'string' ? row.setupPhase : undefined;
  const trackedBaseBranch =
    typeof row.trackedBaseBranch === 'string'
      ? row.trackedBaseBranch
      : undefined;
  const trackedRepoBaseBranches = readStringRecord(row.trackedRepoBaseBranches);
  return {
    ...row,
    ...(setupPhase !== undefined ? { setupPhase } : {}),
    ...(row.healthIssue !== undefined ? { healthIssue: row.healthIssue } : {}),
    ...(trackedBaseBranch !== undefined ? { trackedBaseBranch } : {}),
    ...(trackedRepoBaseBranches !== undefined
      ? { trackedRepoBaseBranches }
      : {}),
    checkoutName: worktreeCheckoutNameOfRow(row),
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new CanopyOperationError({
    kind: 'cancelled',
    message: 'Existing worktree join options listing was cancelled.',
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

function compareWorkspaces(
  left: LoadedWorkspace,
  right: LoadedWorkspace,
): number {
  if (left.order !== right.order) {
    return left.order - right.order;
  }
  return left.id.localeCompare(right.id);
}

function baseBranchFor(
  worktree: JoinWorktreeRow,
  repoId: string | undefined,
): string | undefined {
  const perRepo = repoId
    ? worktree.trackedRepoBaseBranches?.[repoId]?.trim()
    : undefined;
  if (perRepo) return perRepo;
  const fallback = worktree.trackedBaseBranch?.trim();
  return fallback || undefined;
}

function resolveBusyReason(
  workspaceId: string,
  worktree: JoinWorktreeRow,
  runningPipelineKeys: ReadonlySet<string>,
  activeChatKeys: ReadonlySet<string>,
): CoreWorkspaceExistingWorktreeJoinBusyReason | undefined {
  if (worktree.setupPhase === 'git-pending') {
    return 'setup-pending';
  }
  if (worktree.healthIssue) {
    return 'health-issue';
  }
  const key = `${workspaceId}/${worktree.uuid}`;
  if (activeChatKeys.has(key)) {
    return 'active-chat';
  }
  if (runningPipelineKeys.has(key)) {
    return 'running-pipeline';
  }
  return undefined;
}

/**
 * The daemon's `core.workspace.existingWorktreeJoinOptions.list` (CAN-9912):
 * lists eligible candidate worktrees in other workspaces with busy reasons and
 * overlapping-repo change status, omitting host filesystem paths from the wire.
 */
export function createCoreWorkspaceExistingWorktreeJoinOptionsModule(
  options: CoreWorkspaceExistingWorktreeJoinOptionsModuleOptions,
): RuntimeModule {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const pathFlavor = options.pathFlavor ?? 'posix';
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const indexReader = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifestReader = readers.manifest();
  const worktreeReader = readers.worktrees(mapJoinWorktreeRow);

  function checkoutPathFor(
    workspace: LoadedWorkspace,
    worktree: JoinWorktreeRow,
    entry: ResolvedRepoEntry,
  ): string | undefined {
    const worktreeDir = join(
      workspacesRoot,
      workspace.id,
      'worktrees',
      worktree.checkoutName,
    );
    if (workspace.type === 'single-repo') {
      return worktreeDir;
    }
    return entry.sourceRepoId
      ? join(worktreeDir, 'repos', entry.sourceRepoId)
      : undefined;
  }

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
    const originUrl = await options
      .readOriginUrl(repoPath, signal)
      .catch(() => null);
    throwIfAborted(signal);
    const remoteUrl = originUrl?.trim();
    if (remoteUrl) {
      return {
        kind: 'remote',
        remoteUrl,
        repoPath: normalizedPath,
      };
    }
    return {
      kind: 'path',
      repoPath: normalizedPath,
    };
  }

  async function resolveWorkspaceRepoEntries(
    workspace: LoadedWorkspace,
    signal: AbortSignal | undefined,
  ): Promise<ResolvedRepoEntry[]> {
    if (workspace.type === 'single-repo') {
      if (!workspace.repoPath) return [];
      const identity = await resolveRepoIdentity(
        workspace.repoPath,
        undefined,
        signal,
      );
      return [{ name: workspace.name, identity }];
    }
    if (workspace.type === 'multi-repo') {
      const entries: ResolvedRepoEntry[] = [];
      for (const repo of workspace.repos) {
        if (repo.id === WORKSPACE_ROOT_REPO_ID) continue;
        const identity = await resolveRepoIdentity(
          repo.repoPath,
          repo.manifestUrl,
          signal,
        );
        entries.push({
          name: repo.name,
          sourceRepoId: repo.id,
          identity,
        });
      }
      return entries;
    }
    return [];
  }

  return defineRuntimeModule({
    name: 'core.workspace.existingWorktreeJoinOptions.list',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_WORKSPACE_EXISTING_WORKTREE_JOIN_OPTIONS_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.existingWorktreeJoinOptions.list': async (
          params,
          context,
        ): Promise<CoreWorkspaceExistingWorktreeJoinOptionsListResult> => {
          throwIfAborted(context.signal);
          if (!isValidId(params.sourceWorkspaceId)) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid sourceWorkspaceId.',
              retry: { kind: 'never' },
            });
          }
          if (!isValidId(params.sourceWorktreeId)) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid sourceWorktreeId.',
              retry: { kind: 'never' },
            });
          }

          const indexRead = await indexReader.readStored();
          throwIfAborted(context.signal);
          if (
            indexRead.authority !== 'ok' &&
            indexRead.authority !== 'absent'
          ) {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.workspace.invalidState',
              message: 'Workspace index is unreadable.',
              retry: { kind: 'never' },
            });
          }

          const workspaces: LoadedWorkspace[] = [];
          for (const entry of indexRead.entries) {
            throwIfAborted(context.signal);
            if (!isValidId(entry.id)) continue;
            if (entry.type === 'cowork') {
              workspaces.push({
                id: entry.id,
                name: entry.name,
                color: entry.color ?? '',
                order: entry.order,
                type: 'cowork',
                temporary: false,
                repos: [],
                worktrees: [],
              });
              continue;
            }
            const manifestRead = await manifestReader.read(entry.id);
            if (manifestRead.authority !== 'ok') continue;
            const normalized =
              options.normalizer.normalizeWorkspaceConfig(manifestRead);
            if (normalized.authority !== 'ok') continue;
            const { config } = normalized;
            const worktreesRead = await worktreeReader.read(entry.id);
            const worktrees =
              worktreesRead.authority === 'ok' ? worktreesRead.worktrees : [];
            const isTemporary =
              entry.type === 'multi-repo' && config.temporary === true;
            const alwaysShow = manifestRead.document.alwaysShow === true;
            if (isTemporary && !alwaysShow && worktrees.length === 0) {
              const archivedCount = await options
                .countArchivedContainers(entry.id)
                .catch(() => 0);
              if (archivedCount === 0) continue;
            }
            if (
              entry.type === 'single-repo' &&
              (typeof config.repoPath !== 'string' ||
                !isHostAbsolute(config.repoPath, pathFlavor))
            ) {
              continue;
            }
            workspaces.push({
              id: entry.id,
              name: entry.name,
              color: entry.color ?? '',
              order: entry.order,
              type: entry.type,
              temporary: isTemporary,
              ...(entry.type === 'single-repo' && config.repoPath
                ? { repoPath: config.repoPath }
                : {}),
              repos:
                entry.type === 'multi-repo'
                  ? config.repos
                      .filter((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID)
                      .map((repo) => ({
                        id: repo.id,
                        name: repo.name,
                        repoPath: repo.repoPath,
                        ...(repo.manifestUrl !== undefined
                          ? { manifestUrl: repo.manifestUrl }
                          : {}),
                      }))
                  : [],
              worktrees,
            });
          }

          const sourceWorkspace = workspaces.find(
            (workspace) => workspace.id === params.sourceWorkspaceId,
          );
          if (!sourceWorkspace) {
            throw new CanopyOperationError({
              kind: 'not_found',
              code: 'core.workspace.notFound',
              message: `Project ${params.sourceWorkspaceId} not found`,
              retry: { kind: 'never' },
            });
          }
          if (sourceWorkspace.type === 'cowork') {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.workspace.invalidState',
              message: `Project ${params.sourceWorkspaceId} is a cowork project and has no worktrees to join`,
              retry: { kind: 'never' },
            });
          }
          const sourceWorktree = sourceWorkspace.worktrees.find(
            (worktree) => worktree.uuid === params.sourceWorktreeId,
          );
          if (!sourceWorktree) {
            throw new CanopyOperationError({
              kind: 'not_found',
              code: 'core.workspace.worktreeNotFound',
              message: `Worktree ${params.sourceWorktreeId} not found`,
              retry: { kind: 'never' },
            });
          }

          const [sourceEntries, runningPipelineKeys, activeChatKeys] =
            await Promise.all([
              resolveWorkspaceRepoEntries(sourceWorkspace, context.signal),
              options.listRunningPipelineWorktreeKeys(context.signal),
              options.listActiveChatWorktreeKeys
                ? options.listActiveChatWorktreeKeys(context.signal)
                : Promise.resolve<ReadonlySet<string>>(new Set()),
            ]);
          throwIfAborted(context.signal);

          const sourceRepoStatuses: SourceRepoStatus[] = [];
          for (const entry of sourceEntries) {
            const checkoutPath = checkoutPathFor(
              sourceWorkspace,
              sourceWorktree,
              entry,
            );
            if (!checkoutPath) continue;
            throwIfAborted(context.signal);
            const status = await options.readCheckoutChangeStatus(
              checkoutPath,
              baseBranchFor(sourceWorktree, entry.sourceRepoId),
              context.signal,
            );
            sourceRepoStatuses.push({ entry, status });
          }

          const eligibleWorkspaces = [...workspaces]
            .sort(compareWorkspaces)
            .filter(
              (workspace) =>
                workspace.type !== 'cowork' &&
                workspace.id !== params.sourceWorkspaceId &&
                workspace.worktrees.length > 0,
            );

          const groups: CoreWorkspaceExistingWorktreeJoinGroup[] = [];
          for (const workspace of eligibleWorkspaces) {
            throwIfAborted(context.signal);
            const workspaceRepoEntries = await resolveWorkspaceRepoEntries(
              workspace,
              context.signal,
            );
            const candidates: CoreWorkspaceExistingWorktreeJoinCandidate[] = [];
            for (const worktree of workspace.worktrees) {
              throwIfAborted(context.signal);
              const busyReason = resolveBusyReason(
                workspace.id,
                worktree,
                runningPipelineKeys,
                activeChatKeys,
              );
              const repoOverlaps: CoreWorkspaceExistingWorktreeJoinRepoOverlap[] =
                [];
              let addsNewRepo = false;
              if (!busyReason) {
                for (const target of workspaceRepoEntries) {
                  const checkoutPath = checkoutPathFor(
                    workspace,
                    worktree,
                    target,
                  );
                  if (!checkoutPath) continue;
                  const sourceMatch = sourceRepoStatuses.find((source) =>
                    identitiesMatch(source.entry.identity, target.identity),
                  );
                  if (!sourceMatch) {
                    addsNewRepo = true;
                    continue;
                  }
                  const targetStatus = await options.readCheckoutChangeStatus(
                    checkoutPath,
                    baseBranchFor(worktree, target.sourceRepoId),
                    context.signal,
                  );
                  repoOverlaps.push({
                    repoName: target.name,
                    sourceHasChanges: sourceMatch.status.hasChanges,
                    targetHasChanges: targetStatus.hasChanges,
                    sourceBranch: sourceMatch.status.branch,
                    targetBranch: targetStatus.branch,
                  });
                }
              }
              candidates.push({
                workspaceId: workspace.id,
                worktreeId: worktree.uuid,
                branchName: worktree.branchName,
                ...(busyReason ? { busyReason } : {}),
                repoOverlaps,
                addsNewRepo,
              });
            }
            groups.push({
              workspaceId: workspace.id,
              workspaceName: workspace.name,
              color: workspace.color,
              isMultiRepo: workspace.type === 'multi-repo',
              repoCount:
                workspace.type === 'multi-repo' ? workspace.repos.length : 1,
              temporary: workspace.type === 'multi-repo' && workspace.temporary,
              candidates,
            });
          }

          return { groups };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
