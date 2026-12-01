// ---------------------------------------------------------------------------
// Web core Git reads (CAN-4158): `worker.git.status.get` and `.diff.get`.
//
// A read names its worktree by `scope.worktreeId` and goes through that
// worktree's recorded Git control session (`gitCoreSessionId`), the way the
// pull request sweep does (REG-3026), never through a chat: closing a chat
// cannot change which worktree or repository a read reaches. Every read is
// non-waking, so a sleeping sandbox is a typed refusal, never a wake or spend.
//
// Ref vocabulary for `diff.get` (the catalog names none for the working
// tree): `head` is `HEAD` (the last commit) or `WORKTREE` (the checkout with
// its index); `base` is `HEAD` (only against `WORKTREE`) or a branch. These
// are the three ranges Cloud Git serves: uncommitted, committed and combined.
//
// Sleeping sandbox, shared by every worker read the web core serves:
// `failed_precondition` with the namespace's `invalidState` code,
// `details: { reason: 'sandbox_sleeping', wakeAllowed }`, retry after refresh.
// ---------------------------------------------------------------------------

import 'server-only';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  WORKER_GIT_CHANGE_QUERY_DEFINITIONS,
  WORKER_GIT_DIFF_READS_REVISION,
  type CanopyErrorPayload,
  type WorkerGitDiffGetParams,
  type WorkerGitDiffGetResult,
  type WorkerGitStatusGetParams,
  type WorkerGitStatusGetResult,
} from '@canopy/protocol/canopy-core';
import { CoreApiError, type CoreFacade } from '@/lib/agentic-core/core-facade';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  sandboxSleeping,
  unservedScope,
  type WebCoreError,
} from '@/lib/web-core/operations';

/** shortcut: patches for at most 20 named paths per call; page if callers need more. */
const MAX_PATCHES = 20;

type Namespace = 'worker.git.status' | 'worker.git.diff';

export type WebCoreGitCore = Pick<
  CoreFacade,
  'getSessionGitStatus' | 'getSessionGitChangeSet' | 'getSessionGitDiff'
>;

/** What a read needs of the caller's worktree. */
export interface WebCoreGitWorktree {
  readonly workspaceId: string;
  /** Ready, not archived and not awaiting recovery. */
  readonly readable: boolean;
  readonly coreAccountId: string;
  readonly gitCoreSessionId: string | null;
  /** The root first. */
  readonly repositories: readonly {
    readonly externalId: string;
    /** Its id in a multi-repository worktree; null in a single one. */
    readonly manifestId: string | null;
    /** Core's mount id; null until checked out on the current sandbox. */
    readonly coreRepoId: string | null;
    readonly checkedOut: boolean;
    /** The editable comparison base an omitted `base` reads against. */
    readonly baseBranch: string;
  }[];
}

export interface WebCoreGitDeps {
  /** The caller's worktree, or null when it is not theirs to read. */
  readonly readWorktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<WebCoreGitWorktree | null>;
  readonly core: () => Promise<WebCoreGitCore>;
}

const DEFAULT_DEPS: WebCoreGitDeps = {
  readWorktree: readWorktreeFromDatabase,
  core: async () =>
    (await import('@/lib/agentic-core/core-facade')).getCoreFacade(),
};

async function readWorktreeFromDatabase(
  userId: number,
  worktreeId: string,
): Promise<WebCoreGitWorktree | null> {
  // Loaded lazily: the worktree store brings the persistence layer.
  const [{ readOwnedWorktreeRow }, { assertCloudWorkOwner }, verified] =
    await Promise.all([
      import('@/lib/cloud/cloud-worktree-store'),
      import('@/lib/cloud/cloud-work-owner'),
      import('@/lib/work-owner/verified-work-owner'),
    ]);
  const { cloudRepositoryManifestId } =
    await import('@/lib/cloud/cloud-repository-contracts');
  const row = await readOwnedWorktreeRow(userId, worktreeId);
  if (row === null) return null;
  try {
    // An owner who left the project's organization reads nothing (REG-3091).
    await assertCloudWorkOwner(userId, row.cloudWorkspace.ownerOrganization);
  } catch (error) {
    if (error instanceof verified.WorkOwnerRefusedError) return null;
    throw error;
  }
  return {
    workspaceId: row.cloudWorkspace.externalId,
    readable:
      row.state === 'READY' &&
      row.archivedAt === null &&
      row.cloudWorkspace.archivedAt === null &&
      row.sandboxRecoveryNeededAt === null,
    coreAccountId: row.cloudWorkspace.account.coreContextAccountId,
    gitCoreSessionId: row.gitCoreSessionId,
    repositories: row.repositories.map((repository) => ({
      externalId: repository.externalId,
      manifestId: cloudRepositoryManifestId(
        // The worktree's own (retained) layout, as its file roots read it.
        repository.mountPath ??
          repository.cloudWorkspaceRepository.subdirectoryName,
        row.repositories.length,
      ),
      coreRepoId: repository.coreRepoId,
      checkedOut: repository.checkoutState === 'READY',
      baseBranch: repository.baseBranch,
    })),
  };
}

function invalidState(
  namespace: Namespace,
  message: string,
  details: CanopyErrorPayload['details'],
): WebCoreError {
  return refuse('failed_precondition', message, {
    code: `${namespace}.invalidState`,
    details,
    retry: { kind: 'after_refresh', resource: namespace },
  });
}

function notFound(namespace: Namespace, message: string): WebCoreError {
  return refuse('not_found', message, { code: `${namespace}.notFound` });
}

/** A Core refusal as the catalog's typed error; anything else propagates. */
function coreRefusal(namespace: Namespace, error: unknown): WebCoreError {
  if (!(error instanceof CoreApiError)) throw error;
  const code = error.code ?? '';
  // A session with no sandbox yet is Core's generic 404, as the REST reads map it.
  if (
    code === 'SANDBOX_NOT_READY' ||
    (error.status === 404 && code === 'NOT_FOUND')
  )
    // A sleeping sandbox can be woken unless Core says otherwise, as the
    // Files tab reads it; a session with no sandbox cannot.
    return sandboxSleeping(
      namespace,
      code === 'SANDBOX_NOT_READY' &&
        !(
          typeof error.metadata === 'object' &&
          error.metadata !== null &&
          Reflect.get(error.metadata, 'wakeAllowed') === false
        ),
    );
  if (code === 'GIT_HEAD_MISMATCH')
    return refuse('conflict', 'The repository head moved.', {
      code: `${namespace}.revisionConflict`,
      retry: { kind: 'after_refresh', resource: namespace },
    });
  if (code.startsWith('GIT_'))
    return invalidState(namespace, 'The repository refused this read.', {
      reason: 'repository_refused',
      gitCode: code,
    });
  if (error.status === 400)
    return refuse('invalid_argument', 'The repository refused this request.');
  if (error.status === 404) return notFound(namespace, 'Repository not found.');
  if (error.status === 409)
    return invalidState(namespace, 'The sandbox cannot serve this read now.', {
      reason: 'sandbox_busy',
      coreCode: code,
    });
  return refuse('unavailable', 'The repository could not be read.', {
    retry: { kind: 'same_request' },
  });
}

/** The session and Core mount a read goes through; throws its refusal. */
async function target(
  namespace: Namespace,
  session: WebCoreSession,
  params: WorkerGitStatusGetParams,
  deps: WebCoreGitDeps,
): Promise<{
  readonly accountId: string;
  readonly sessionId: string;
  readonly repoId: string;
  /** The id Cloud Git's reads answer with: the manifest id, else Core's. */
  readonly shownRepoId: string;
  readonly baseBranch: string;
}> {
  const unserved = unservedScope(
    session,
    params.scope,
    ['workspaceId', 'worktreeId', 'repoId'],
    ['worktreeId'],
  );
  if (unserved) throw unserved;
  const { worktreeId, workspaceId, repoId } = params.scope;
  if (worktreeId === undefined)
    throw refuse('invalid_argument', 'Name the worktree to read.');
  if (repoId !== undefined && repoId !== params.repoId)
    throw refuse('invalid_argument', 'The scope names another repository.');
  const worktree = await deps.readWorktree(session.user.id, worktreeId);
  if (
    worktree === null ||
    (workspaceId !== undefined && workspaceId !== worktree.workspaceId)
  )
    throw notFound(namespace, 'Worktree not found.');
  const repository = worktree.repositories.find(
    (row, index) =>
      row.manifestId === params.repoId ||
      row.coreRepoId === params.repoId ||
      row.externalId === params.repoId ||
      (index === 0 && params.repoId === WORKSPACE_ROOT_REPO_ID),
  );
  if (repository === undefined)
    throw notFound(namespace, 'Repository not found.');
  if (!worktree.readable)
    throw invalidState(namespace, 'The worktree is not ready.', {
      reason: 'worktree_unavailable',
    });
  // No control session yet: nothing has started a sandbox to read.
  if (worktree.gitCoreSessionId === null)
    throw sandboxSleeping(namespace, false);
  if (!repository.checkedOut || repository.coreRepoId === null)
    throw invalidState(namespace, 'This repository is not checked out yet.', {
      reason: 'repository_not_ready',
    });
  return {
    accountId: worktree.coreAccountId,
    sessionId: worktree.gitCoreSessionId,
    repoId: repository.coreRepoId,
    shownRepoId: repository.manifestId ?? repository.coreRepoId,
    baseBranch: repository.baseBranch,
  };
}

const FILE_STATUSES = {
  added: 'added',
  copied: 'added',
  modified: 'modified',
  type_changed: 'modified',
  deleted: 'deleted',
  renamed: 'renamed',
  untracked: 'untracked',
} as const;

function changed(): WebCoreError {
  return refuse('unavailable', 'The repository changed while it was read.', {
    retry: { kind: 'same_request' },
  });
}

export async function getWebCoreGitStatus(
  session: WebCoreSession,
  params: WorkerGitStatusGetParams,
  deps: WebCoreGitDeps = DEFAULT_DEPS,
): Promise<WorkerGitStatusGetResult> {
  const namespace = 'worker.git.status';
  const read = await target(namespace, session, params, deps);
  const core = await deps.core();
  try {
    const status = await core.getSessionGitStatus(
      read.accountId,
      read.sessionId,
      { key: 'cloud', wake: false, repoId: read.repoId },
    );
    const entry = status.repositories.find((row) => row.repoId === read.repoId);
    if (entry === undefined) throw notFound(namespace, 'Repository not found.');
    if (entry.state === 'ERROR')
      throw invalidState(namespace, 'The repository refused this read.', {
        reason: 'repository_refused',
        gitCode: entry.error.code,
      });
    if (entry.headSha === null)
      throw invalidState(namespace, 'The repository has no commit yet.', {
        reason: 'head_unborn',
      });
    const changes = await core.getSessionGitChangeSet(
      read.accountId,
      read.sessionId,
      { key: 'cloud', wake: false, repoId: read.repoId, scope: 'uncommitted' },
    );
    // Two samples: refuse a pair that straddles a commit.
    if (changes.headSha !== entry.headSha) throw changed();
    return {
      repoId: params.repoId,
      // A detached HEAD reads as Git names it.
      branch: entry.branch ?? 'HEAD',
      headSha: entry.headSha,
      upstream: entry.upstream,
      ahead: entry.ahead ?? 0,
      behind: entry.behind ?? 0,
      files: changes.files.map((file) => ({
        path: file.filePath,
        status: FILE_STATUSES[file.status],
        staged: file.staged === true,
      })),
      // Additive: Core's listing bound cut files off.
      truncated: changes.truncated,
    };
  } catch (error) {
    throw coreRefusal(namespace, error);
  }
}

/**
 * The Cloud Git range `base`..`head` names, or null when it names none. An
 * omitted base is the repository's recorded one, never the caller's.
 */
function rangeOf(
  base: string | undefined,
  head: string,
  recordedBase: string,
):
  | { scope: 'uncommitted' }
  | { scope: 'committed' | 'combined'; base: string }
  | null {
  if (head !== 'HEAD' && head !== 'WORKTREE') return null;
  if (base === undefined)
    return {
      scope: head === 'HEAD' ? 'committed' : 'combined',
      base: recordedBase,
    };
  if (base === 'HEAD')
    return head === 'WORKTREE' ? { scope: 'uncommitted' } : null;
  if (base === 'WORKTREE' || base.length === 0) return null;
  return { scope: head === 'HEAD' ? 'committed' : 'combined', base };
}

/** Repository-relative: not absolute (POSIX or a drive) and no `..` segment. */
function isRepositoryRelative(path: string): boolean {
  return (
    path !== '' &&
    !/^[\\/]/.test(path) &&
    !/^[A-Za-z]:[\\/]/.test(path) &&
    !path.split(/[\\/]/).includes('..')
  );
}

export async function getWebCoreGitDiff(
  session: WebCoreSession,
  params: WorkerGitDiffGetParams,
  deps: WebCoreGitDeps = DEFAULT_DEPS,
): Promise<WorkerGitDiffGetResult> {
  const namespace = 'worker.git.diff';
  // Revision 3 is a desktop worker's (CAN-4729); this core advertises 2.
  if (params.revision === WORKER_GIT_DIFF_READS_REVISION)
    throw refuse(
      'capability_unavailable',
      'This core does not serve this revision.',
    );
  const invalidRange = (): WebCoreError =>
    refuse(
      'invalid_argument',
      'Compare HEAD..WORKTREE, <branch>..HEAD or <branch>..WORKTREE.',
    );
  // Checked before the worktree is read; the recorded base fills in below.
  if (rangeOf(params.base, params.head, 'base') === null) throw invalidRange();
  if (params.contextLines !== undefined)
    throw refuse('capability_unavailable', 'contextLines is not supported.');
  // Paths reach Core: repository-relative only (trust boundary).
  if (params.paths?.some((path) => !isRepositoryRelative(path)))
    throw refuse('invalid_argument', 'Name repository-relative paths.');
  const read = await target(namespace, session, params, deps);
  const range = rangeOf(params.base, params.head, read.baseBranch);
  if (range === null) throw invalidRange();
  const revised = params.revision !== undefined;
  const core = await deps.core();
  try {
    const changes = await core.getSessionGitChangeSet(
      read.accountId,
      read.sessionId,
      { key: 'cloud', wake: false, repoId: read.repoId, ...range },
    );
    const { paths } = params;
    const files =
      paths === undefined
        ? changes.files
        : changes.files.filter(
            (file) =>
              paths.includes(file.filePath) ||
              (file.previousPath !== null && paths.includes(file.previousPath)),
          );
    // Patches only for named paths: one Core read each.
    const patched = paths === undefined ? [] : files.slice(0, MAX_PATCHES);
    const diffs = await Promise.all(
      patched.map((file) =>
        core.getSessionGitDiff(read.accountId, read.sessionId, {
          key: 'cloud',
          wake: false,
          repoId: read.repoId,
          path: file.filePath,
          ...range,
        }),
      ),
    );
    if (diffs.some((diff) => diff.headSha !== changes.headSha)) throw changed();
    const patches = new Map(diffs.map((diff) => [diff.path, diff]));
    return {
      files: files.map((file) => {
        const diff = patches.get(file.filePath);
        return {
          path: file.filePath,
          previousPath: file.previousPath,
          status: file.status,
          additions: file.insertions ?? 0,
          deletions: file.deletions ?? 0,
          patch: diff === undefined || diff.binary ? null : diff.patch,
          ...(file.binary || (revised && diff?.binary === true)
            ? { binary: true }
            : {}),
          // Revision 2: what the Changed files panel shows beside each file.
          ...(revised && file.staged !== null ? { staged: file.staged } : {}),
          ...(revised && (file.insertions === null || file.deletions === null)
            ? { counted: false as const }
            : {}),
          ...(revised && diff?.truncated === true
            ? { patchTruncated: true as const }
            : {}),
        };
      }),
      truncated:
        changes.truncated ||
        patched.length < (paths === undefined ? 0 : files.length) ||
        diffs.some((diff) => diff.truncated),
      ...(revised
        ? {
            repoId: read.shownRepoId,
            headSha: changes.headSha,
            base: changes.base,
            mergeBaseSha: changes.mergeBaseSha,
            filesTruncated: changes.truncated,
          }
        : {}),
    };
  } catch (error) {
    throw coreRefusal(namespace, error);
  }
}

export const WEB_CORE_GIT_OPERATIONS = {
  'worker.git.status.get': defineWebCoreOperation(
    'worker.git.status.get',
    WORKER_GIT_CHANGE_QUERY_DEFINITIONS['worker.git.status.get'],
    ({ session, params }) => getWebCoreGitStatus(session, params),
    isCloudGitEnabled,
  ),
  'worker.git.diff.get': defineWebCoreOperation(
    'worker.git.diff.get',
    WORKER_GIT_CHANGE_QUERY_DEFINITIONS['worker.git.diff.get'],
    ({ session, params }) => getWebCoreGitDiff(session, params),
    isCloudGitEnabled,
  ),
};
