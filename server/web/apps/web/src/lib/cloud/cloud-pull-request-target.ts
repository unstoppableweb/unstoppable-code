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
  readonly externalId: string;
  readonly coreRepoId: string;
  readonly owner: string;
  readonly name: string;
  readonly githubRepositoryId: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly manifestId?: string;
  readonly displayName?: string;
}

export interface CloudPullRequestTarget {
  readonly userId: number;
  readonly chatId?: string;
  readonly coreAccountId: string;
  readonly coreSessionId: string;
  readonly worktreeExternalId: string;
  readonly repository: CloudPullRequestRepository;
  readonly repositories?: readonly CloudPullRequestRepository[];
}

export interface CloudPullRequestRepositoryRow {
  readonly externalId: string;
  readonly coreRepoId: string | null;
  readonly checkoutState: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly providerRepoId: string;
  readonly subdirectoryName: string;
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
  readonly continueChat: (
    userId: number,
    chatExternalId: string,
  ) => Promise<OwnedChat | null>;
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
  const names =
    rows.length > 1
      ? await readCloudWorktreeChildNames(worktreeExternalId)
      : new Map<string, string>();
  return rows.map((row) => {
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

export interface CloudPullRequestSweepWorktree {
  readonly externalId: string;
  readonly userId: number;
  readonly coreAccountId: string;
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
  if (chat.worktree?.combining === true) {
    throw new CloudPullRequestError('worktree-busy');
  }
  if (binding === null && (chat.worktree ?? null) !== null) {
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

export interface CloudPullRequestOwnedWorktree {
  readonly externalId: string;
  readonly workspaceExternalId: string;
  readonly coreAccountId: string;
  readonly gitCoreSessionId: string | null;
  readonly ownerOrganization: OwnedChat['workspaceOwnerOrganization'];
  readonly ready: boolean;
  readonly combining: boolean;
}

export interface CloudPullRequestWorktreeTargetDeps extends Pick<
  CloudPullRequestTargetDeps,
  'readRepositories' | 'isWorkOwner'
> {
  readonly readWorktree: (
    userId: number,
    worktreeExternalId: string,
  ) => Promise<CloudPullRequestOwnedWorktree | null>;
}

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

export interface CloudPullRequestCheckoutSelector {
  readonly workspaceId?: string;
  readonly repoId?: string;
  readonly everyRepository?: boolean;
}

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
