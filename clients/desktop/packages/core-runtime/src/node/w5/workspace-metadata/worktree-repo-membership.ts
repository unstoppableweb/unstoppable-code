import { lstat, mkdir, readdir, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  CoreWorktreeRepoAddParams,
  CoreWorktreeRepoAddResult,
  CoreWorktreeRepoRemoveParams,
  CoreWorktreeRepoRemoveResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { IdentifierValidationError, validateId } from '../../identifiers';
import { isErrnoException } from '../../type-guards';
import {
  memberCheckoutFolder,
  readRecordedCheckouts,
  type MemberCheckoutRepo,
  type RecordedCheckout,
} from '../../workspace/member-checkouts';
import type { WorkspaceConfigFile } from '../../workspace/workspace-config-types';
import type { W5WorktreeLifecycleRow } from './worktree-row-update';

export type WorktreeRepoMembershipErrorCode =
  | 'core.worktree.repo.callerRefused'
  | 'core.worktree.repo.notFound'
  | 'core.worktree.repo.alreadyExists'
  | 'core.worktree.repo.inUse'
  | 'core.worktree.repo.invalidState';

export class WorktreeRepoMembershipError extends Error {
  constructor(
    readonly kind: 'not_found' | 'failed_precondition' | 'invalid_argument',
    readonly code: WorktreeRepoMembershipErrorCode,
    message: string,
    readonly underlyingCause?: unknown,
  ) {
    super(message);
    this.name = 'WorktreeRepoMembershipError';
  }
}

export function toWorktreeRepoMembershipOperationError(
  error: unknown,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof IdentifierValidationError)
    return new CanopyOperationError(
      {
        kind: 'invalid_argument',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  if (error instanceof WorktreeRepoMembershipError)
    return new CanopyOperationError(
      {
        kind: error.kind,
        code: error.code,
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  return new CanopyOperationError(
    {
      kind: 'internal',
      message:
        error instanceof Error && error.message.length > 0
          ? error.message
          : 'Worktree repository membership operation failed.',
      retry: { kind: 'never' },
    },
    error,
  );
}

export type WorktreeRepoManifestRead =
  | { readonly authority: 'ok'; readonly config: WorkspaceConfigFile }
  | { readonly authority: 'absent' }
  | { readonly authority: 'unreadable'; readonly message: string };

export type WorktreeRepoListRead =
  | {
      readonly authority: 'ok';
      readonly complete: boolean;
      readonly rows: readonly W5WorktreeLifecycleRow[];
    }
  | { readonly authority: 'absent' }
  | { readonly authority: 'unreadable'; readonly message: string };

export interface WorktreeRepoMembershipHost {
  readEffectiveConfig(
    workspaceId: string,
    context: CanopyHandlerContext,
  ): Promise<WorktreeRepoManifestRead>;
  readLocalManifest(workspaceId: string): Promise<WorktreeRepoManifestRead>;
  readWorktreeList(workspaceId: string): Promise<WorktreeRepoListRead>;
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
  recordCheckoutRepository(request: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly checkoutPath: string;
    readonly repositoryPath: string;
  }): Promise<void>;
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

async function resolveWorktreeBranchName(
  host: WorktreeRepoMembershipHost,
  config: WorkspaceConfigFile,
  worktreeRoot: string,
  worktreeId: string,
  repoIdToSkip: string,
  context: CanopyHandlerContext,
): Promise<string> {
  let branchName = worktreeId;
  if (config.sourceRepoPath) {
    try {
      const rootBranch = await host.readCurrentBranch(worktreeRoot, context);
      if (rootBranch && rootBranch !== 'HEAD') branchName = rootBranch;
    } catch {
      // Fall back to child repo inspection below.
    }
  }
  try {
    const configuredRepoIds = new Set(
      config.repos
        .map((repo) => repo.id)
        .filter((repoId) => repoId !== repoIdToSkip),
    );
    const reposDir = join(worktreeRoot, 'repos');
    const entries = await readdir(reposDir, { withFileTypes: true });
    const otherBranches: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !configuredRepoIds.has(entry.name)) continue;
      try {
        const branch = await host.readCurrentBranch(
          join(reposDir, entry.name),
          context,
        );
        if (branch && branch !== 'HEAD') otherBranches.push(branch);
      } catch {
        // Ignore unreachable repo directories.
      }
    }
    const uniqueBranches = new Set(otherBranches);
    if (uniqueBranches.size === 1 && otherBranches.length > 0)
      return otherBranches[0];
  } catch {
    // repos/ dir may not exist yet.
  }
  return branchName;
}

export async function addWorktreeRepo(
  host: WorktreeRepoMembershipHost,
  params: CoreWorktreeRepoAddParams,
  context: CanopyHandlerContext,
): Promise<CoreWorktreeRepoAddResult> {
  validateId(params.workspaceId, 'workspaceId');
  validateId(params.worktreeId, 'worktreeId');
  validateId(params.repoId, 'repoId');

  const manifest = await host.readEffectiveConfig(params.workspaceId, context);
  if (manifest.authority === 'absent')
    throw new WorktreeRepoMembershipError(
      'not_found',
      'core.worktree.repo.notFound',
      `Project ${params.workspaceId} not found`,
    );
  if (manifest.authority === 'unreadable')
    throw new WorktreeRepoMembershipError(
      'failed_precondition',
      'core.worktree.repo.invalidState',
      manifest.message,
    );

  const repo = manifest.config.repos.find(
    (entry) => entry.id === params.repoId,
  );
  if (!repo)
    throw new WorktreeRepoMembershipError(
      'not_found',
      'core.worktree.repo.notFound',
      `Repo ${params.repoId} not found in project config`,
    );

  const worktreeRoot = await host.locateWorktreeRoot(
    params.workspaceId,
    params.worktreeId,
  );
  if (worktreeRoot === undefined)
    throw new WorktreeRepoMembershipError(
      'not_found',
      'core.worktree.repo.notFound',
      `Worktree ${params.worktreeId} not found in project ${params.workspaceId}`,
    );

  const repoWorktreePath = join(worktreeRoot, 'repos', repo.id);
  // Only an existing worktree can gain a member. Do not recreate a removed
  // worktree or traverse a redirected repos directory before worker admission.
  const repos = dirname(repoWorktreePath);
  const root = await lstat(worktreeRoot);
  if (!root.isDirectory())
    throw new WorktreeRepoMembershipError(
      'failed_precondition',
      'core.worktree.repo.invalidState',
      'Invalid worktree directory.',
    );
  await mkdir(repos).catch((error: unknown) => {
    if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
  });
  if (!(await lstat(repos)).isDirectory())
    throw new WorktreeRepoMembershipError(
      'failed_precondition',
      'core.worktree.repo.invalidState',
      'Invalid repository directory.',
    );
  const branchName =
    params.branchNameOverride ??
    (await resolveWorktreeBranchName(
      host,
      manifest.config,
      worktreeRoot,
      params.worktreeId,
      repo.id,
      context,
    ));

  if (await host.folderExists(repoWorktreePath)) {
    const entries: string[] | null = await readdir(repoWorktreePath).catch(
      () => null,
    );
    if (!entries || entries.includes('.git') || entries.length > 0)
      throw new WorktreeRepoMembershipError(
        'failed_precondition',
        'core.worktree.repo.alreadyExists',
        `Cannot add repo: checkout folder for "${repo.id}" already exists and is not empty. Remove it manually if this is unexpected.`,
      );
    // A concurrent writer may populate the placeholder after readdir.
    // rmdir only removes an empty directory.
    await rmdir(repoWorktreePath);
    await host.pruneWorktrees(repo.repoPath, context).catch(() => undefined);
  }

  const avoidCheckedOut = await host.isLocalBranchCheckedOutElsewhere(
    repo.repoPath,
    branchName,
    context,
  );
  const createdBranch = await host.addWorktreeCheckout(
    {
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
      repoId: repo.id,
      repoPath: repo.repoPath,
      checkoutPath: repoWorktreePath,
      branchName,
      avoidCheckedOut,
    },
    context,
  );

  try {
    await host.recordCheckoutRepository({
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
      checkoutPath: repoWorktreePath,
      repositoryPath: repo.repoPath,
    });
  } catch (error) {
    await host
      .rollbackCreatedCheckout(repo.repoPath, repoWorktreePath, context)
      .catch(() => undefined);
    throw error;
  }

  return { branchName: createdBranch };
}

type StaleCheckoutUse =
  | { readonly kind: 'unused' }
  | { readonly kind: 'used'; readonly memberName: string }
  | { readonly kind: 'unknown'; readonly reason: string };

class UnreadForCheckoutUse extends Error {
  constructor(message: string) {
    super(message);
  }
}

async function evaluateStaleCheckoutUse(
  host: WorktreeRepoMembershipHost,
  workspaceId: string,
  worktreeId: string,
  repoId: string,
  worktreeRoot: string | undefined,
): Promise<StaleCheckoutUse> {
  try {
    const manifest = await host.readLocalManifest(workspaceId);
    if (manifest.authority === 'unreadable')
      throw new UnreadForCheckoutUse('project settings are unreadable');
    const configured: readonly (MemberCheckoutRepo & {
      readonly name: string;
    })[] = manifest.authority === 'ok' ? manifest.config.repos : [];
    if (worktreeRoot === undefined) return { kind: 'unused' };

    let recordedPromise: Promise<RecordedCheckout[] | undefined> | undefined;
    const readRecorded = (): Promise<RecordedCheckout[] | undefined> =>
      (recordedPromise ??= (async () => {
        const list = await host.readWorktreeList(workspaceId);
        if (list.authority === 'unreadable')
          throw new UnreadForCheckoutUse('the worktree list is unreadable');
        if (list.authority === 'absent') return undefined;
        const row = list.rows.find(({ uuid }) => uuid === worktreeId);
        if (row === undefined && !list.complete)
          throw new UnreadForCheckoutUse("the worktree's row is unreadable");
        const recorded = readRecordedCheckouts(row?.creation);
        if (recorded === undefined && row?.creation !== undefined)
          throw new UnreadForCheckoutUse(
            "the worktree's creation record is unreadable",
          );
        return recorded;
      })());

    const reposDir = join(worktreeRoot, 'repos');
    const exists = (name: string): Promise<boolean> =>
      lstat(join(reposDir, name)).then(
        () => true,
        (error: unknown) => {
          if (isErrnoException(error) && error.code === 'ENOENT') return false;
          throw error;
        },
      );

    for (const member of configured) {
      if (member.id === repoId) continue;
      const memberDirName = await memberCheckoutFolder(
        configured,
        member.id,
        readRecorded,
        exists,
      );
      if (memberDirName === repoId)
        return { kind: 'used', memberName: member.name };
    }
    return { kind: 'unused' };
  } catch (error) {
    return {
      kind: 'unknown',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function removeWorktreeRepo(
  host: WorktreeRepoMembershipHost,
  params: CoreWorktreeRepoRemoveParams,
  context: CanopyHandlerContext,
): Promise<CoreWorktreeRepoRemoveResult> {
  validateId(params.workspaceId, 'workspaceId');
  validateId(params.worktreeId, 'worktreeId');
  validateId(params.repoId, 'repoId');

  const worktreeRoot = await host.locateWorktreeRoot(
    params.workspaceId,
    params.worktreeId,
  );
  // Removal is recursive. Never follow a redirected worktree, repos parent
  // or member into another checkout, even when Git cannot read its metadata.
  if (worktreeRoot !== undefined) {
    const parent = join(worktreeRoot, 'repos');
    for (const dir of [worktreeRoot, parent, join(parent, params.repoId)]) {
      const entry = await lstat(dir).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return null;
        throw error;
      });
      if (!entry) break;
      if (!entry.isDirectory())
        throw new WorktreeRepoMembershipError(
          'failed_precondition',
          'core.worktree.repo.invalidState',
          'Invalid worktree checkout directory.',
        );
    }
  }
  const use = await evaluateStaleCheckoutUse(
    host,
    params.workspaceId,
    params.worktreeId,
    params.repoId,
    worktreeRoot,
  );
  if (use.kind === 'used')
    throw new WorktreeRepoMembershipError(
      'failed_precondition',
      'core.worktree.repo.inUse',
      `"${params.repoId}" is still the checkout for ${use.memberName}, so it was not removed.`,
    );

  await host
    .stopRepoHooks(
      {
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
        repoId: params.repoId,
      },
      context,
    )
    .catch(() => undefined);

  if (use.kind === 'unknown')
    return {
      folderRemoved: false,
      keptReason: use.reason,
    };

  if (worktreeRoot === undefined) return { folderRemoved: true };

  const repoWorktreePath = join(worktreeRoot, 'repos', params.repoId);
  if (!(await host.folderExists(repoWorktreePath)))
    return { folderRemoved: true };

  let branchToDelete: string | null = null;
  try {
    const branch = await host.readCurrentBranch(repoWorktreePath, context);
    if (branch && branch !== 'HEAD') branchToDelete = branch;
  } catch {
    // Worktree may already be gone or unreadable.
  }

  const repoPath = await host
    .resolveRepoRootFromWorktree(repoWorktreePath, context)
    .catch(() => null);

  let branchDeleted: string | undefined;
  if (repoPath) {
    await host.removeWorktreeCheckout(repoPath, repoWorktreePath, context);
    if (branchToDelete && (await host.shouldDeleteBranchOnArchive(context))) {
      const deleted = await host
        .deleteMergedBranch(repoPath, branchToDelete, context)
        .catch(() => false);
      if (deleted) branchDeleted = branchToDelete;
    }
  } else {
    await rm(repoWorktreePath, { recursive: true, force: true });
  }

  return {
    folderRemoved: true,
    ...(branchDeleted !== undefined ? { branchDeleted } : {}),
  };
}
