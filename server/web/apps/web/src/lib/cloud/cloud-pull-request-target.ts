// ---------------------------------------------------------------------------
// The repository a cloud pull request or git action targets (REG-3025).
// Server-only.
//
// Every route under `/api/cloud/chats/[chatId]/{pr,git}/*` resolves its
// target here, after the Cloud Git gate. Only the chat's OWNER passes: a guest,
// a shared-chat viewer or prompter, and an unknown chat all answer
// `not-found` before any repository, Core or GitHub read, so a share never
// reveals more and never spends the owner's GitHub credentials. An owner who
// left the project's owning organization (REG-3091) answers the same.
//
// The chat must run in a repository worktree with an executable sandbox
// binding (`sandboxBinding.key === 'cloud'`). A chat still bound to a sandbox
// a rebuild retired is first rehomed through the worktree chat continuation
// (REG-3022 C3) with a read intent, which never wakes the sandbox: an asleep
// or non-executable worktree stays `repository-not-ready`. Every repository
// of the worktree needs a READY checkout and a recorded Core `repoId`.
//
// A multi-repository worktree (REG-3023) acts on exactly one repository, named
// by the request's `repoId` (its manifest id, or its own external id); without
// one the request is `repository-required`. Refresh reads every repository.
//
// The usage-sync sweep (REG-3026) refreshes with no chat: its target is the
// worktree's recorded git session, for the project owner while they are still
// its work owner, and only read (never waking). The web core's
// `core.pullRequest.*` (CAN-5707) has no chat either: its target is the
// caller's own worktree and one of its repositories, through the same session.
// ---------------------------------------------------------------------------

import {
  resolveCloudChatAccess,
  type CloudChatAccess,
} from './cloud-chat-access';
import { CloudPullRequestError } from './cloud-pull-request-errors';
import {
  cloudRepositoryDisplayName,
  cloudRepositoryManifestId,
  readCloudChildRepositoryId,
} from './cloud-repository-contracts';
import { readCloudWorktreeChildNames } from './cloud-repository-projection';
import type { OwnedChat } from './cloud-service';
import { assertCloudWorkOwner } from './cloud-work-owner';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';

export interface CloudPullRequestRepository {
  /** `CloudWorktreeRepository.externalId`. */
  readonly externalId: string;
  /** Core's git `repoId` (the sandbox's own mount id). */
  readonly coreRepoId: string;
  readonly owner: string;
  readonly name: string;
  /** GitHub's numeric repository id, as recorded on the project. */
  readonly githubRepositoryId: string;
  readonly branchName: string;
  /** The worktree's tracked base branch. */
  readonly baseBranch: string;
  /**
   * The repository's id in a multi-repository worktree (REG-3023):
   * `WORKSPACE_ROOT_REPO_ID` or its canopy.json id. Absent for a
   * single-repository worktree.
   */
  readonly manifestId?: string;
  /**
   * What a multi-repository worktree shows for it, as desktop does: the
   * project root's name or its canopy.json `name`. Absent for a single
   * repository, which shows `name`.
   */
  readonly displayName?: string;
}

export interface CloudPullRequestTarget {
  readonly userId: number;
  /** The chat the request came through; absent for the sweep's refresh. */
  readonly chatId?: string;
  readonly coreAccountId: string;
  /** The chat's Core session; attached to the worktree's sandbox. */
  readonly coreSessionId: string;
  readonly worktreeExternalId: string;
  readonly repository: CloudPullRequestRepository;
  /**
   * Every repository of a multi-repository worktree in project order, the
   * root first (REG-3023); `repository` is one of them. Absent for a
   * single-repository worktree.
   */
  readonly repositories?: readonly CloudPullRequestRepository[];
}

/** One `CloudWorktreeRepository` with its workspace repository's identity. */
export interface CloudPullRequestRepositoryRow {
  readonly externalId: string;
  readonly coreRepoId: string | null;
  readonly checkoutState: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly providerRepoId: string;
  /** Its mount directory: `workspace` or `workspace/repos/<id>` in a multi-repo project. */
  readonly subdirectoryName: string;
  /** A multi-repo child's canopy.json `name`, when the stored manifest names it. */
  readonly childName?: string;
}

export interface CloudPullRequestTargetDeps {
  readonly resolveAccess: (
    user: { readonly id: number; readonly isAnonymous: boolean },
    chatExternalId: string,
  ) => Promise<CloudChatAccess | null>;
  readonly readRepositories: (
    worktreeExternalId: string,
  ) => Promise<readonly CloudPullRequestRepositoryRow[]>;
  /**
   * The chat rehomed onto its worktree's current sandbox for a read, or null
   * when no session can address it without waking the sandbox.
   */
  readonly continueChat: (
    userId: number,
    chatExternalId: string,
  ) => Promise<OwnedChat | null>;
  /** The user is still a member of the project's owning organization. */
  readonly isWorkOwner: (
    userId: number,
    ownerOrganization: OwnedChat['workspaceOwnerOrganization'],
  ) => Promise<boolean>;
}

async function readRepositoriesFromDatabase(
  worktreeExternalId: string,
): Promise<readonly CloudPullRequestRepositoryRow[]> {
  const { prisma } = await import('@/lib/prisma');
  const { WORKTREE_REPOSITORY_ORDER } = await import('./cloud-worktree-store');
  const rows = await prisma.cloudWorktreeRepository.findMany({
    where: { cloudWorktree: { externalId: worktreeExternalId } },
    orderBy: WORKTREE_REPOSITORY_ORDER,
    select: {
      externalId: true,
      mountPath: true,
      coreRepoId: true,
      checkoutState: true,
      branchName: true,
      baseBranch: true,
      cloudWorkspaceRepository: {
        select: {
          ownerLogin: true,
          repoName: true,
          providerRepoId: true,
          subdirectoryName: true,
        },
      },
    },
  });
  // Only a multi-repo worktree reads its manifest's child names (REG-3023).
  const names =
    rows.length > 1
      ? await readCloudWorktreeChildNames(worktreeExternalId)
      : new Map<string, string>();
  return rows.map((row) => {
    // The worktree's own (retained) layout; a legacy row reads its project's.
    const subdirectoryName =
      row.mountPath ?? row.cloudWorkspaceRepository.subdirectoryName;
    const childName = names.get(
      readCloudChildRepositoryId(subdirectoryName) ?? '',
    );
    return {
      externalId: row.externalId,
      coreRepoId: row.coreRepoId,
      checkoutState: row.checkoutState,
      branchName: row.branchName,
      baseBranch: row.baseBranch,
      ownerLogin: row.cloudWorkspaceRepository.ownerLogin,
      repoName: row.cloudWorkspaceRepository.repoName,
      providerRepoId: row.cloudWorkspaceRepository.providerRepoId,
      subdirectoryName,
      ...(childName === undefined ? {} : { childName }),
    };
  });
}

async function continueChatForRead(
  userId: number,
  chatExternalId: string,
): Promise<OwnedChat | null> {
  // Loaded lazily: the continuation pulls in Core session start and billing.
  const { ensureCurrentWorktreeChatSession } =
    await import('./cloud-worktree-chat-continuation');
  const session = await ensureCurrentWorktreeChatSession(
    chatExternalId,
    'read',
    { userId },
  );
  return session?.kind === 'current' ? session.chat : null;
}

async function isCurrentWorkOwner(
  userId: number,
  ownerOrganization: OwnedChat['workspaceOwnerOrganization'],
): Promise<boolean> {
  try {
    await assertCloudWorkOwner(userId, ownerOrganization ?? null);
    return true;
  } catch (error) {
    if (error instanceof WorkOwnerRefusedError) return false;
    throw error;
  }
}

/** What the sweep's target reads of a worktree (REG-3026). */
export interface CloudPullRequestSweepWorktree {
  readonly externalId: string;
  readonly userId: number;
  readonly coreAccountId: string;
  /** The worktree's recorded git control session on its current sandbox. */
  readonly gitCoreSessionId: string | null;
  readonly ownerOrganization: OwnedChat['workspaceOwnerOrganization'];
}

export interface CloudPullRequestSweepTargetDeps extends Pick<
  CloudPullRequestTargetDeps,
  'readRepositories' | 'isWorkOwner'
> {
  readonly readWorktree: (
    worktreeId: number,
  ) => Promise<CloudPullRequestSweepWorktree | null>;
}

async function readSweepWorktreeFromDatabase(
  worktreeId: number,
): Promise<CloudPullRequestSweepWorktree | null> {
  const { prisma } = await import('@/lib/prisma');
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: {
      externalId: true,
      gitCoreSessionId: true,
      cloudWorkspace: {
        select: {
          ownerOrganization: { select: { id: true, externalId: true } },
          account: { select: { userId: true, coreContextAccountId: true } },
        },
      },
    },
  });
  if (row === null) return null;
  const { account, ownerOrganization } = row.cloudWorkspace;
  return {
    externalId: row.externalId,
    userId: account.userId,
    coreAccountId: account.coreContextAccountId,
    gitCoreSessionId: row.gitCoreSessionId,
    ownerOrganization,
  };
}

const DEFAULT_DEPS: CloudPullRequestTargetDeps = {
  resolveAccess: resolveCloudChatAccess,
  readRepositories: readRepositoriesFromDatabase,
  continueChat: continueChatForRead,
  isWorkOwner: isCurrentWorkOwner,
};

/**
 * One checked-out repository of a worktree whose repositories are `rows`.
 * Throws `repository-not-ready` for one that is not checked out.
 */
function pullRequestRepository(
  row: CloudPullRequestRepositoryRow,
  rows: readonly CloudPullRequestRepositoryRow[],
): CloudPullRequestRepository {
  if (row.checkoutState !== 'READY' || row.coreRepoId === null) {
    throw new CloudPullRequestError('repository-not-ready');
  }
  const manifestId = cloudRepositoryManifestId(
    row.subdirectoryName,
    rows.length,
  );
  const displayName = cloudRepositoryDisplayName(
    manifestId,
    row.childName ?? row.repoName,
  );
  return {
    externalId: row.externalId,
    coreRepoId: row.coreRepoId,
    owner: row.ownerLogin,
    name: row.repoName,
    githubRepositoryId: row.providerRepoId,
    branchName: row.branchName,
    baseBranch: row.baseBranch,
    ...(manifestId === null ? {} : { manifestId }),
    ...(displayName === null ? {} : { displayName }),
  };
}

/**
 * The owner's target for every repository of `chatExternalId`'s worktree, in
 * project order (the root first). Throws `CloudPullRequestError`
 * `not-found` (guest, non-owner, unknown, Cowork) or `repository-not-ready`.
 */
export async function resolveCloudPullRequestTargets(
  user: { readonly id: number; readonly isAnonymous: boolean },
  chatExternalId: string,
  deps: CloudPullRequestTargetDeps = DEFAULT_DEPS,
): Promise<readonly CloudPullRequestTarget[]> {
  if (user.isAnonymous) throw new CloudPullRequestError('not-found');
  const access = await deps.resolveAccess(user, chatExternalId);
  if (
    access === null ||
    !access.actor.isOwner ||
    !(await deps.isWorkOwner(
      user.id,
      access.chat.workspaceOwnerOrganization ?? null,
    ))
  ) {
    throw new CloudPullRequestError('not-found');
  }
  let { chat } = access;
  let binding = chat.sandboxBinding ?? null;
  if (binding?.key === 'harness') throw new CloudPullRequestError('not-found');
  // Add repository: no git or pull request action while a combine owns it.
  if (chat.worktree?.combining === true) {
    throw new CloudPullRequestError('worktree-busy');
  }
  if (binding === null && (chat.worktree ?? null) !== null) {
    // Bound to a retired sandbox, or the worktree cannot execute now: the
    // continuation rehomes the former and refuses the latter.
    const continued = await deps.continueChat(user.id, chatExternalId);
    if (continued !== null) {
      chat = continued;
      binding = continued.sandboxBinding ?? null;
    }
  }
  if (binding === null || binding.key !== 'cloud') {
    throw new CloudPullRequestError('repository-not-ready');
  }

  const { worktreeExternalId } = binding;
  const rows = await deps.readRepositories(worktreeExternalId);
  const repositories = rows.map((row) => pullRequestRepository(row, rows));
  if (repositories.length === 0) {
    throw new CloudPullRequestError('repository-not-ready');
  }
  return repositories.map((repository) => ({
    userId: user.id,
    chatId: chat.chatId,
    coreAccountId: chat.accountId,
    coreSessionId: chat.coreAgentSessionId,
    worktreeExternalId,
    repository,
    ...(repositories.length > 1 ? { repositories } : {}),
  }));
}

/**
 * The owner's target for one repository of `chatExternalId`'s worktree: the
 * one it has, or the one `repoId` names (its manifest id, or its own external
 * id). Throws as `resolveCloudPullRequestTargets`, and `not-found` for an
 * unknown `repoId` or `repository-required` when a multi-repository worktree
 * names none.
 */
export async function resolveCloudPullRequestTarget(
  user: { readonly id: number; readonly isAnonymous: boolean },
  chatExternalId: string,
  selector: { readonly repoId?: string } = {},
  deps: CloudPullRequestTargetDeps = DEFAULT_DEPS,
): Promise<CloudPullRequestTarget> {
  const targets = await resolveCloudPullRequestTargets(
    user,
    chatExternalId,
    deps,
  );
  const { repoId } = selector;
  if (repoId === undefined) {
    const [only] = targets;
    if (targets.length === 1 && only !== undefined) return only;
    throw new CloudPullRequestError('repository-required', {
      repositoryNames: targets.map(
        ({ repository }) => repository.displayName ?? repository.name,
      ),
    });
  }
  const named = targets.find(
    ({ repository }) =>
      repository.externalId === repoId || repository.manifestId === repoId,
  );
  if (named === undefined) throw new CloudPullRequestError('not-found');
  return named;
}

const DEFAULT_SWEEP_DEPS: CloudPullRequestSweepTargetDeps = {
  readWorktree: readSweepWorktreeFromDatabase,
  readRepositories: readRepositoriesFromDatabase,
  isWorkOwner: isCurrentWorkOwner,
};

/**
 * The sweep's refresh target for worktree `worktreeId` (REG-3026): its
 * owner, its recorded git session and every repository, the root first.
 * Null when it has no session to read through, its owner left the project's
 * owning organization (REG-3091), or a repository is not checked out.
 */
export async function resolveCloudPullRequestSweepTarget(
  worktreeId: number,
  deps: CloudPullRequestSweepTargetDeps = DEFAULT_SWEEP_DEPS,
): Promise<CloudPullRequestTarget | null> {
  const worktree = await deps.readWorktree(worktreeId);
  if (
    worktree === null ||
    worktree.gitCoreSessionId === null ||
    worktree.coreAccountId === '' ||
    !(await deps.isWorkOwner(
      worktree.userId,
      worktree.ownerOrganization ?? null,
    ))
  ) {
    return null;
  }
  const rows = await deps.readRepositories(worktree.externalId);
  let repositories: CloudPullRequestRepository[];
  try {
    repositories = rows.map((row) => pullRequestRepository(row, rows));
  } catch (error) {
    if (
      error instanceof CloudPullRequestError &&
      error.code === 'repository-not-ready'
    ) {
      return null;
    }
    throw error;
  }
  const [root] = repositories;
  if (root === undefined) return null;
  return {
    userId: worktree.userId,
    coreAccountId: worktree.coreAccountId,
    coreSessionId: worktree.gitCoreSessionId,
    worktreeExternalId: worktree.externalId,
    repository: root,
    ...(repositories.length > 1 ? { repositories } : {}),
  };
}

/** What the web core's target reads of the caller's worktree (CAN-5707). */
export interface CloudPullRequestOwnedWorktree {
  readonly externalId: string;
  /** Its project's external id. */
  readonly workspaceExternalId: string;
  readonly coreAccountId: string;
  /** The worktree's recorded git control session on its current sandbox. */
  readonly gitCoreSessionId: string | null;
  readonly ownerOrganization: OwnedChat['workspaceOwnerOrganization'];
  /** Ready, not archived and not awaiting recovery. */
  readonly ready: boolean;
  /** A combine owns it (Add repository). */
  readonly combining: boolean;
}

export interface CloudPullRequestWorktreeTargetDeps extends Pick<
  CloudPullRequestTargetDeps,
  'readRepositories' | 'isWorkOwner'
> {
  /** The caller's worktree, or null when it is not theirs. */
  readonly readWorktree: (
    userId: number,
    worktreeExternalId: string,
  ) => Promise<CloudPullRequestOwnedWorktree | null>;
}

/** The caller's worktree row as the owner gate reads it (exported for its golden). */
export async function readOwnedWorktreeFromDatabase(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudPullRequestOwnedWorktree | null> {
  const { readOwnedWorktreeRow } = await import('./cloud-worktree-store');
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) return null;
  return {
    externalId: row.externalId,
    workspaceExternalId: row.cloudWorkspace.externalId,
    coreAccountId: row.cloudWorkspace.account.coreContextAccountId,
    gitCoreSessionId: row.gitCoreSessionId,
    ownerOrganization: row.cloudWorkspace.ownerOrganization,
    ready:
      row.state === 'READY' &&
      row.archivedAt === null &&
      row.cloudWorkspace.archivedAt === null &&
      row.sandboxRecoveryNeededAt === null,
    combining: row.activeCombineId !== null,
  };
}

const DEFAULT_WORKTREE_DEPS: CloudPullRequestWorktreeTargetDeps = {
  readWorktree: readOwnedWorktreeFromDatabase,
  readRepositories: readRepositoriesFromDatabase,
  isWorkOwner: isCurrentWorkOwner,
};

/**
 * A Git checkout scope (CAN-5714): the worktree's project, and `repoId` as
 * the catalog names a checkout (its manifest id, Core mount id or row id;
 * absent or `WORKSPACE_ROOT_REPO_ID` for the root).
 */
export interface CloudPullRequestCheckoutSelector {
  /**
   * Absent for a repository row id a refresh listed (`repoId`), which names
   * the worktree's own row already (`core.pullRequest.alignBase`).
   */
  readonly workspaceId?: string;
  readonly repoId?: string;
  /**
   * Also list every repository as `repositories`, as the route's whole
   * worktree refresh does (`core.pullRequest.refresh`, CAN-6115).
   */
  readonly everyRepository?: boolean;
}

/**
 * The caller's target for one repository of their own worktree
 * `worktreeExternalId`, through the worktree's recorded git session
 * (CAN-5707): `repository` is its row id (`externalId`), or a Git checkout
 * scope (CAN-5714). Throws `CloudPullRequestError` `not-found` (not theirs,
 * an owner who left the project's organization, another project, or no such
 * repository), `worktree-busy` while a combine owns it, or
 * `repository-not-ready`.
 */
export async function resolveCloudPullRequestWorktreeTarget(
  userId: number,
  worktreeExternalId: string,
  repository: string | CloudPullRequestCheckoutSelector,
  deps: CloudPullRequestWorktreeTargetDeps = DEFAULT_WORKTREE_DEPS,
): Promise<CloudPullRequestTarget> {
  const worktree = await deps.readWorktree(userId, worktreeExternalId);
  if (
    worktree === null ||
    (typeof repository !== 'string' &&
      repository.workspaceId !== undefined &&
      repository.workspaceId !== worktree.workspaceExternalId) ||
    !(await deps.isWorkOwner(userId, worktree.ownerOrganization ?? null))
  ) {
    throw new CloudPullRequestError('not-found');
  }
  if (worktree.combining) throw new CloudPullRequestError('worktree-busy');
  if (
    !worktree.ready ||
    worktree.gitCoreSessionId === null ||
    worktree.coreAccountId === ''
  ) {
    throw new CloudPullRequestError('repository-not-ready');
  }
  const rows = await deps.readRepositories(worktree.externalId);
  const row =
    typeof repository === 'string'
      ? rows.find((entry) => entry.externalId === repository)
      : rows.find((entry, index) =>
          repository.repoId === undefined ||
          repository.repoId === WORKSPACE_ROOT_REPO_ID
            ? index === 0
            : entry.externalId === repository.repoId ||
              entry.coreRepoId === repository.repoId ||
              cloudRepositoryManifestId(entry.subdirectoryName, rows.length) ===
                repository.repoId,
        );
  if (row === undefined) throw new CloudPullRequestError('not-found');
  return {
    userId,
    coreAccountId: worktree.coreAccountId,
    coreSessionId: worktree.gitCoreSessionId,
    worktreeExternalId: worktree.externalId,
    repository: pullRequestRepository(row, rows),
    ...(typeof repository !== 'string' &&
    repository.everyRepository === true &&
    rows.length > 1
      ? {
          repositories: rows.map((entry) => pullRequestRepository(entry, rows)),
        }
      : {}),
  };
}
