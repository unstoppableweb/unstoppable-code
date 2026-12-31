import type {
  CloudSessionGitChangedFile,
  CloudSessionGitChanges,
  CloudSessionGitChangesEntry,
  CloudSessionGitDiff,
  CloudSessionGitScope,
} from '@canopy/protocol/cloud-session';
import { CoreApiError, type CoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreGitChangeSet } from '@/lib/agentic-core/types';
import {
  codedCoreFailure,
  currentSessionChat,
  failure,
  ownedFileSession,
  type CloudSessionFailure,
  type CloudSessionResult,
  type OwnedFileSession,
} from './cloud-session-sandbox-access';
import {
  cloudRepositoryDisplayName,
  cloudRepositoryManifestId,
  readCloudChildRepositoryId,
} from './cloud-repository-contracts';
import { readCloudWorktreeChildNames } from './cloud-repository-projection';

export {
  parseCloudSessionGitQuery,
  type CloudSessionGitQuery,
} from './cloud-session-git-query';

export type CloudSessionGitCore = Pick<
  CoreFacade,
  'getSessionGitChangeSet' | 'getSessionGitDiff'
>;

export interface CloudSessionGitRepositoryTarget {
  readonly externalId: string;
  readonly manifestId?: string;
  readonly repoId: string | null;
  readonly repository: string;
  readonly displayName?: string;
  readonly baseBranch: string;
}

export type CloudSessionGitRepositoryReader = (
  userId: number,
  worktreeExternalId: string,
) => Promise<readonly CloudSessionGitRepositoryTarget[] | null>;

interface ReadArgs {
  readonly userId: number;
  readonly chatId: string;
  readonly scope: CloudSessionGitScope;
  readonly repoId?: string;
  readonly core?: CloudSessionGitCore;
  readonly readRepositories?: CloudSessionGitRepositoryReader;
}

function codedFailure(
  status: number,
  code: string,
  message: string,
): CloudSessionFailure {
  return { ok: false, status, body: { error: { code, message } } };
}

const NOT_A_WORKTREE = (): CloudSessionFailure =>
  codedFailure(
    409,
    'GIT_SANDBOX_UNSUPPORTED',
    'This chat has no repository worktree.',
  );

const NOT_CHECKED_OUT = {
  code: 'GIT_REPOSITORY_NOT_READY',
  message: 'This repository is not checked out yet.',
} as const;

async function defaultReadRepositories(
  userId: number,
  worktreeExternalId: string,
): Promise<readonly CloudSessionGitRepositoryTarget[] | null> {
  const { readOwnedWorktreeRow } = await import('./cloud-worktree-store');
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) return null;
  const names =
    row.repositories.length > 1
      ? await readCloudWorktreeChildNames(worktreeExternalId)
      : new Map<string, string>();
  return row.repositories.map((repository) => {
    const { ownerLogin, repoName } = repository.cloudWorkspaceRepository;
    const subdirectoryName =
      repository.mountPath ??
      repository.cloudWorkspaceRepository.subdirectoryName;
    const manifestId = cloudRepositoryManifestId(
      subdirectoryName,
      row.repositories.length,
    );
    const displayName = cloudRepositoryDisplayName(
      manifestId,
      names.get(readCloudChildRepositoryId(subdirectoryName) ?? '') ?? repoName,
    );
    return {
      externalId: repository.externalId,
      ...(manifestId === null ? {} : { manifestId }),
      repoId: repository.coreRepoId,
      repository: `${ownerLogin}/${repoName}`,
      ...(displayName === null ? {} : { displayName }),
      baseBranch: repository.baseBranch,
    };
  });
}

function shownId(repository: CloudSessionGitRepositoryTarget): string {
  return repository.manifestId ?? repository.repoId ?? '';
}

function shownName(repository: CloudSessionGitRepositoryTarget): {
  readonly repoName?: string;
} {
  return repository.displayName === undefined
    ? {}
    : { repoName: repository.displayName };
}

function isNamed(
  repository: CloudSessionGitRepositoryTarget,
  repoId: string,
): boolean {
  return (
    repository.manifestId === repoId ||
    repository.repoId === repoId ||
    repository.externalId === repoId
  );
}

interface ResolvedTarget {
  readonly session: OwnedFileSession;
  readonly repositories: readonly CloudSessionGitRepositoryTarget[];
}

async function resolveTarget(
  args: Pick<ReadArgs, 'userId' | 'chatId' | 'readRepositories'>,
): Promise<CloudSessionResult<ResolvedTarget>> {
  const chat = await currentSessionChat(args.userId, args.chatId, 'read');
  if (!chat.ok) return chat;
  if ((chat.value.worktree ?? null) === null) return NOT_A_WORKTREE();
  const session = ownedFileSession(chat.value, 'read');
  if (session.sandboxKey !== 'cloud' || session.worktreeExternalId === null) {
    return NOT_A_WORKTREE();
  }
  const repositories = await (args.readRepositories ?? defaultReadRepositories)(
    args.userId,
    session.worktreeExternalId,
  );
  if (repositories === null) return failure(404, 'worktree not found');
  return { ok: true, value: { session, repositories } };
}

function baseFor(
  scope: CloudSessionGitScope,
  repository: CloudSessionGitRepositoryTarget,
): { readonly base?: string } {
  return scope === 'uncommitted' ? {} : { base: repository.baseBranch };
}

function fileOf(
  file: CoreGitChangeSet['files'][number],
): CloudSessionGitChangedFile {
  return {
    filePath: file.filePath,
    status: file.status,
    ...(file.previousPath === null ? {} : { previousPath: file.previousPath }),
    ...(file.staged === null ? {} : { staged: file.staged }),
    ...(file.insertions === null ? {} : { insertions: file.insertions }),
    ...(file.deletions === null ? {} : { deletions: file.deletions }),
    ...(file.binary ? { binary: true } : {}),
  };
}

function isRepositoryRefusal(error: unknown): error is CoreApiError & {
  readonly code: string;
} {
  return (
    error instanceof CoreApiError &&
    error.code !== undefined &&
    error.code.startsWith('GIT_')
  );
}

type RepositoryRead =
  | {
      readonly kind: 'entry';
      readonly entry: CloudSessionGitChangesEntry;
      readonly generation?: string | null;
    }
  | { readonly kind: 'failure'; readonly failure: CloudSessionFailure };

async function readRepository(
  core: CloudSessionGitCore,
  session: OwnedFileSession,
  scope: CloudSessionGitScope,
  repository: CloudSessionGitRepositoryTarget,
): Promise<RepositoryRead> {
  const { repoId } = repository;
  if (repoId === null) {
    return {
      kind: 'entry',
      entry: {
        state: 'ERROR',
        repoId: shownId(repository),
        repository: repository.repository,
        ...shownName(repository),
        error: NOT_CHECKED_OUT,
      },
    };
  }
  try {
    const changes = await core.getSessionGitChangeSet(
      session.accountId,
      session.coreAgentSessionId,
      {
        key: 'cloud',
        wake: false,
        repoId,
        scope,
        ...baseFor(scope, repository),
      },
    );
    return {
      kind: 'entry',
      generation: changes.generation,
      entry: {
        state: 'OK',
        changes: {
          repoId: shownId(repository),
          repository: repository.repository,
          ...shownName(repository),
          scope,
          base: changes.base,
          headSha: changes.headSha,
          mergeBaseSha: changes.mergeBaseSha,
          truncated: changes.truncated,
          files: changes.files.map(fileOf),
        },
      },
    };
  } catch (error) {
    if (isRepositoryRefusal(error)) {
      return {
        kind: 'entry',
        entry: {
          state: 'ERROR',
          repoId: shownId(repository),
          repository: repository.repository,
          ...shownName(repository),
          error: { code: error.code, message: error.message },
        },
      };
    }
    return { kind: 'failure', failure: codedCoreFailure(error) };
  }
}

function agreedGeneration(reads: readonly RepositoryRead[]): string | null {
  const generations = new Set<string | null>();
  for (const read of reads) {
    if (read.kind === 'entry' && read.generation !== undefined) {
      generations.add(read.generation);
    }
  }
  if (generations.size !== 1) return null;
  const [generation] = generations;
  return generation ?? null;
}

export async function readCloudSessionGitChanges(
  args: ReadArgs,
): Promise<CloudSessionResult<CloudSessionGitChanges>> {
  const target = await resolveTarget(args);
  if (!target.ok) return target;
  const { session, repositories } = target.value;
  const { repoId } = args;
  const selected =
    repoId === undefined
      ? repositories
      : repositories.filter((repository) => isNamed(repository, repoId));
  if (selected.length === 0 && repoId !== undefined) {
    return failure(404, 'repository not found');
  }
  const core = args.core ?? (await defaultCore());
  const reads = await Promise.all(
    selected.map((repository) =>
      readRepository(core, session, args.scope, repository),
    ),
  );
  const refused = reads.find((read) => read.kind === 'failure');
  if (refused?.kind === 'failure') return refused.failure;
  return {
    ok: true,
    value: {
      generation: agreedGeneration(reads),
      repositories: reads.flatMap((read) =>
        read.kind === 'failure' ? [] : [read.entry],
      ),
    },
  };
}

export async function readCloudSessionGitDiff(
  args: ReadArgs & { readonly path: string },
): Promise<CloudSessionResult<CloudSessionGitDiff>> {
  const target = await resolveTarget(args);
  if (!target.ok) return target;
  const { session, repositories } = target.value;
  let repository: CloudSessionGitRepositoryTarget | undefined;
  if (args.repoId === undefined) {
    if (repositories.length !== 1) {
      return codedFailure(
        400,
        'GIT_REPOSITORY_REQUIRED',
        'Name the repository to read.',
      );
    }
    repository = repositories[0];
  } else {
    const named = args.repoId;
    repository = repositories.find((row) => isNamed(row, named));
  }
  if (repository === undefined) return failure(404, 'repository not found');
  const { repoId } = repository;
  if (repoId === null) {
    return codedFailure(409, NOT_CHECKED_OUT.code, NOT_CHECKED_OUT.message);
  }
  const core = args.core ?? (await defaultCore());
  try {
    const diff = await core.getSessionGitDiff(
      session.accountId,
      session.coreAgentSessionId,
      {
        key: 'cloud',
        wake: false,
        repoId,
        scope: args.scope,
        ...baseFor(args.scope, repository),
        path: args.path,
      },
    );
    return {
      ok: true,
      value: {
        repoId: shownId(repository),
        scope: args.scope,
        base: diff.base,
        headSha: diff.headSha,
        mergeBaseSha: diff.mergeBaseSha,
        generation: diff.generation,
        path: diff.path,
        patch: diff.patch,
        binary: diff.binary,
        truncated: diff.truncated,
      },
    };
  } catch (error) {
    return codedCoreFailure(error);
  }
}

async function defaultCore(): Promise<CloudSessionGitCore> {
  const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
  return getCoreFacade();
}
