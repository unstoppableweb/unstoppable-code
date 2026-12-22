import {
  CORE_WORKTREE_REPO_MEMBERSHIP_INSTRUCTIONS,
  CoreWorktreeRepoAddResultSchema,
  CoreWorktreeRepoRemoveResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { overlaySourceRepos } from '../../workspace/source-overlay';
import type { WorkspaceConfigNormalizer } from '../../workspace/workspace-config-normalizer';
import { recordCheckoutRepository } from '../../worktree/repair-decisions';
import {
  createW5DaemonMetadataBinding,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';
import {
  addWorktreeRepo,
  removeWorktreeRepo,
  toWorktreeRepoMembershipOperationError,
  WorktreeRepoMembershipError,
  type WorktreeRepoListRead,
  type WorktreeRepoManifestRead,
  type WorktreeRepoMembershipHost,
} from './worktree-repo-membership';
import type { W5WorktreeLifecycleRow } from './worktree-row-update';

export const W5_HOSTED_WORKTREE_REPO_MEMBERSHIP_OPERATIONS: readonly string[] =
  ['core.worktree.repo.add', 'core.worktree.repo.remove'];

const ADD_OP = 'core.worktree.repo.add';
const REMOVE_OP = 'core.worktree.repo.remove';
const WORKTREE_WRITE_GRANT = 'core.worktree.write';

export interface W5HostedWorktreeRepoMembershipReach {
  readonly normalizeWorkspaceConfig: WorkspaceConfigNormalizer['normalizeWorkspaceConfig'];
  resolveReferenceRepoPath(
    sourceRepoPath: string,
    context: CanopyHandlerContext,
  ): Promise<string>;
  readProjectConfig(dir: string): Promise<Record<string, unknown> | null>;
  locateWorktreeRoot(
    workspaceId: string,
    worktreeId: string,
  ): Promise<string | undefined>;
  folderExists(path: string): Promise<boolean>;
  readCurrentBranch(
    directory: string,
    context: CanopyHandlerContext,
  ): Promise<string | null>;
  isLocalBranchCheckedOutElsewhere(
    repoPath: string,
    branchName: string,
    context: CanopyHandlerContext,
  ): Promise<boolean>;
  pruneWorktrees(
    repoPath: string,
    context: CanopyHandlerContext,
  ): Promise<void>;
  addWorktreeCheckout(
    request: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly repoId: string;
      readonly repoPath: string;
      readonly checkoutPath: string;
      readonly branchName: string;
      readonly avoidCheckedOut: boolean;
    },
    context: CanopyHandlerContext,
  ): Promise<string>;
  rollbackCreatedCheckout(
    repoPath: string,
    checkoutPath: string,
    context: CanopyHandlerContext,
  ): Promise<void>;
  stopRepoHooks(
    request: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly repoId: string;
    },
    context: CanopyHandlerContext,
  ): Promise<void>;
  resolveRepoRootFromWorktree(
    checkoutPath: string,
    context: CanopyHandlerContext,
  ): Promise<string | null>;
  removeWorktreeCheckout(
    repoPath: string,
    checkoutPath: string,
    context: CanopyHandlerContext,
  ): Promise<void>;
  shouldDeleteBranchOnArchive(context: CanopyHandlerContext): Promise<boolean>;
  deleteMergedBranch(
    repoPath: string,
    branchName: string,
    context: CanopyHandlerContext,
  ): Promise<boolean>;
}

export interface W5HostedWorktreeRepoMembershipModuleOptions extends W5DaemonMetadataBindingOptions {
  readonly guard?: RuntimeInstructionGuard;
  readonly reach: W5HostedWorktreeRepoMembershipReach;
}

function asLifecycleRows(
  rows: readonly unknown[],
): readonly W5WorktreeLifecycleRow[] {
  return rows.filter(
    (row): row is W5WorktreeLifecycleRow =>
      typeof row === 'object' &&
      row !== null &&
      typeof Reflect.get(row, 'uuid') === 'string' &&
      typeof Reflect.get(row, 'createdAt') === 'string' &&
      typeof Reflect.get(row, 'branchName') === 'string',
  );
}

/**
 * `core.worktree.repo.{add,remove}` on the daemon's W5 host for the
 * launching desktop's proven peer (CAN-9912).
 */
export function createW5HostedWorktreeRepoMembershipModule(
  options: W5HostedWorktreeRepoMembershipModuleOptions,
): RuntimeModule {
  const binding = createW5DaemonMetadataBinding(options);
  const { reach } = options;

  async function readLocalManifest(
    workspaceId: string,
  ): Promise<WorktreeRepoManifestRead> {
    const read = await binding.readManifest(workspaceId);
    if (read.authority === 'absent') return { authority: 'absent' };
    if (read.authority === 'unreadable')
      return {
        authority: 'unreadable',
        message: read.error?.message ?? 'Workspace settings are unreadable.',
      };
    const { config } = reach.normalizeWorkspaceConfig(read);
    return { authority: 'ok', config };
  }

  async function readEffectiveConfig(
    workspaceId: string,
    context: CanopyHandlerContext,
  ): Promise<WorktreeRepoManifestRead> {
    const local = await readLocalManifest(workspaceId);
    if (local.authority !== 'ok') return local;
    const { sourceRepoPath } = local.config;
    if (!sourceRepoPath) return local;
    try {
      const referenceRepo = await reach.resolveReferenceRepoPath(
        sourceRepoPath,
        context,
      );
      const sourceManifest = await reach.readProjectConfig(referenceRepo);
      if (!sourceManifest) return local;
      const rawRepos = Array.isArray(sourceManifest.repos)
        ? sourceManifest.repos.filter(
            (entry): entry is { readonly id: string; readonly url?: string } =>
              typeof entry === 'object' &&
              entry !== null &&
              typeof Reflect.get(entry, 'id') === 'string',
          )
        : [];
      const overlaid = overlaySourceRepos(local.config, { repos: rawRepos });
      return {
        authority: 'ok',
        config: {
          ...local.config,
          repos: overlaid.repos.map((repo) => ({
            id: repo.id,
            name: repo.name,
            repoPath: repo.repoPath,
            source: repo.source,
            ...(repo.source === 'manifest' && repo.manifestUrl !== undefined
              ? { manifestUrl: repo.manifestUrl }
              : {}),
          })),
        },
      };
    } catch {
      return local;
    }
  }

  async function readWorktreeList(
    workspaceId: string,
  ): Promise<WorktreeRepoListRead> {
    const read = await binding.worktreeList.read(workspaceId);
    if (read.authority === 'absent') return { authority: 'absent' };
    if (read.authority === 'unreadable')
      return {
        authority: 'unreadable',
        message: read.error?.message ?? 'Worktree list is unreadable.',
      };
    return {
      authority: 'ok',
      complete: read.complete,
      rows: asLifecycleRows(read.worktrees),
    };
  }

  const host: WorktreeRepoMembershipHost = {
    readEffectiveConfig,
    readLocalManifest,
    readWorktreeList,
    locateWorktreeRoot: (workspaceId, worktreeId) =>
      reach.locateWorktreeRoot(workspaceId, worktreeId),
    folderExists: (path) => reach.folderExists(path),
    readCurrentBranch: (directory, context) =>
      reach.readCurrentBranch(directory, context),
    isLocalBranchCheckedOutElsewhere: (repoPath, branchName, context) =>
      reach.isLocalBranchCheckedOutElsewhere(repoPath, branchName, context),
    pruneWorktrees: (repoPath, context) =>
      reach.pruneWorktrees(repoPath, context),
    addWorktreeCheckout: (request, context) =>
      reach.addWorktreeCheckout(request, context),
    recordCheckoutRepository: async ({
      workspaceId,
      worktreeId,
      checkoutPath,
      repositoryPath,
    }) => {
      const outcome = await binding.worktreeRows.update(
        workspaceId,
        worktreeId,
        'internal.worktree.recovery.reconcile',
        (row) => {
          const creation =
            typeof row.creation === 'object' && row.creation !== null
              ? (row.creation as Record<string, unknown>)
              : undefined;
          const repairable = {
            ...(typeof row.setupPhase === 'string'
              ? { setupPhase: row.setupPhase }
              : {}),
            ...(creation !== undefined ? { creation } : {}),
          };
          const updated = recordCheckoutRepository(
            repairable,
            checkoutPath,
            repositoryPath,
          );
          if (updated === repairable) return row;
          return { ...row, creation: updated.creation };
        },
      );
      if (!outcome.found)
        throw new WorktreeRepoMembershipError(
          'not_found',
          'core.worktree.repo.notFound',
          `Worktree ${worktreeId} was not found when recording checkout repository.`,
        );
    },
    rollbackCreatedCheckout: (repoPath, checkoutPath, context) =>
      reach.rollbackCreatedCheckout(repoPath, checkoutPath, context),
    stopRepoHooks: (request, context) => reach.stopRepoHooks(request, context),
    resolveRepoRootFromWorktree: (checkoutPath, context) =>
      reach.resolveRepoRootFromWorktree(checkoutPath, context),
    removeWorktreeCheckout: (repoPath, checkoutPath, context) =>
      reach.removeWorktreeCheckout(repoPath, checkoutPath, context),
    shouldDeleteBranchOnArchive: (context) =>
      reach.shouldDeleteBranchOnArchive(context),
    deleteMergedBranch: (repoPath, branchName, context) =>
      reach.deleteMergedBranch(repoPath, branchName, context),
  };

  function assertPeerCaller(context: CanopyHandlerContext): void {
    if (!context.caller.grants.includes(WORKTREE_WRITE_GRANT))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: 'core.worktree.repo.callerRefused',
        message: 'Worktree repository membership requires a desktop peer.',
        retry: { kind: 'never' },
      });
  }

  return defineRuntimeModule({
    name: 'core.worktree.repoMembership',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_WORKTREE_REPO_MEMBERSHIP_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [ADD_OP]: async (params, context) => {
          assertPeerCaller(context);
          const release = await options.guard?.(ADD_OP, params, context);
          try {
            return CoreWorktreeRepoAddResultSchema.parse(
              await addWorktreeRepo(host, params, context),
            );
          } catch (error) {
            throw toWorktreeRepoMembershipOperationError(error);
          } finally {
            release?.();
          }
        },
        [REMOVE_OP]: async (params, context) => {
          assertPeerCaller(context);
          const release = await options.guard?.(REMOVE_OP, params, context);
          try {
            return CoreWorktreeRepoRemoveResultSchema.parse(
              await removeWorktreeRepo(host, params, context),
            );
          } catch (error) {
            throw toWorktreeRepoMembershipOperationError(error);
          } finally {
            release?.();
          }
        },
      },
      streams: {},
    },
  });
}
