// ---------------------------------------------------------------------------
// Cloud worktree git reads for the browser (REG-3024). Server-only.
//
// `GET /api/cloud/chats/:chatId/git/changes` and `.../git/diff` read Core's
// typed git API through the chat's session, for the chat's repository
// worktree. Every read is non-waking (`wake=false`): opening the Changed files
// section must never start a sandbox or reach a spend gate, so these reads
// take no execution claim and have no wake parameter at all.
//
// Repositories and bases come from the worktree row, never the browser: the
// row records Core's `repoId` (`coreRepoId`) for the current sandbox and the
// user's editable comparison base (`baseBranch`), so a base the user changed
// is honored the way desktop honors it.
//
// Repository ids: a single-repository worktree names its repository by Core's
// `repoId`. A multi-repository one (REG-3023) names each by its manifest id
// (`WORKSPACE_ROOT_REPO_ID` for the root, the canopy.json id for a child).
// A request's `repoId` may also be the repository's Core `repoId` or its own
// external id.
// ---------------------------------------------------------------------------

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

/** The Core reads this module issues. */
export type CloudSessionGitCore = Pick<
  CoreFacade,
  'getSessionGitChangeSet' | 'getSessionGitDiff'
>;

/** One repository of the chat's worktree, as the worktree row records it. */
export interface CloudSessionGitRepositoryTarget {
  /** `CloudWorktreeRepository.externalId`. */
  readonly externalId: string;
  /** Its id in a multi-repository worktree; absent for a single one. */
  readonly manifestId?: string;
  /** Core's git `repoId`; `null` until provisioning recorded the mount. */
  readonly repoId: string | null;
  /** `owner/name`. */
  readonly repository: string;
  /**
   * What a multi-repository worktree shows for it: the project root's name
   * or its canopy.json `name`. Absent for a single one.
   */
  readonly displayName?: string;
  /** The editable comparison base for `committed` and `combined`. */
  readonly baseBranch: string;
}

/** The worktree's repositories for its owner, or null when not theirs. */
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
  // Loaded lazily: the worktree store brings the persistence layer.
  const { readOwnedWorktreeRow } = await import('./cloud-worktree-store');
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) return null;
  // Only a multi-repo worktree reads its manifest's child names (REG-3023).
  const names =
    row.repositories.length > 1
      ? await readCloudWorktreeChildNames(worktreeExternalId)
      : new Map<string, string>();
  return row.repositories.map((repository) => {
    const { ownerLogin, repoName } = repository.cloudWorkspaceRepository;
    // The worktree's own (retained) layout; a legacy row reads its project's.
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

/** The id the routes answer with for `repository`. */
function shownId(repository: CloudSessionGitRepositoryTarget): string {
  return repository.manifestId ?? repository.repoId ?? '';
}

/** The name the routes show for `repository`; none for a single one. */
function shownName(repository: CloudSessionGitRepositoryTarget): {
  readonly repoName?: string;
} {
  return repository.displayName === undefined
    ? {}
    : { repoName: repository.displayName };
}

/** Whether a request's `repoId` names `repository`. */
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

/**
 * The chat's session and its worktree's repositories, for a non-waking read.
 * A Cowork chat has no checkout to read; a chat or worktree that is not the
 * caller's is 404.
 */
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

/** The base Core resolves committed and combined ranges against. */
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

/**
 * Whether a Core refusal belongs to one repository rather than the sandbox.
 * Git refusals (`GIT_*`: no base, no merge base, unborn HEAD, not ready) are
 * reported on that repository's entry; anything about the sandbox itself
 * (asleep, stopping, a generation change) fails the whole read.
 */
function isRepositoryRefusal(error: unknown): error is CoreApiError & {
  readonly code: string;
} {
  return (
    error instanceof CoreApiError &&
    error.code !== undefined &&
    error.code.startsWith('GIT_')
  );
}

/** One repository's entry (with its sample generation when read), or a refusal for the whole read. */
type RepositoryRead =
  | {
      readonly kind: 'entry';
      readonly entry: CloudSessionGitChangesEntry;
      /** Absent for an entry that was not sampled. */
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

/** The one generation every OK entry agreed on, else null. */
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

/**
 * The changes of the chat's worktree for one scope: every recorded
 * repository, or the one named by `repoId` (404 when the worktree has no
 * such repository). A repository-level git refusal is that repository's
 * entry; a sandbox-level one fails the read.
 */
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

/**
 * One path's patch in one repository of the chat's worktree. `repoId` may be
 * omitted only when the worktree has exactly one repository.
 */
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
