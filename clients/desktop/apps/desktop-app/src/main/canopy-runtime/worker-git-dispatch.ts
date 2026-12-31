import {
  assertWorkingDirectoryAvailable,
  withWorkingDirectoryReadCheck,
} from '@canopy/desktop-shared/node/lib/working-directory';
import { isWorktreeReadAvailable } from '../lib/worktree-read-availability';
import { rethrowGitReadOutage } from '../lib/git-error-classification';
import { isWorkspaceTargetRemovalPending } from '../lib/workspace-target-exclusion';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type ChangedFileInfo,
  type CreateBranchRequest,
  type CreateBranchResponse,
  type GetRemoteUrlResponse,
  type GitExecutableStatus,
  type HomeBranchTargetsRequest,
  type HomeBranchTargetsResponse,
  type ListBranchesRequest,
  type ListBranchesResponse,
  type SwitchBranchRequest,
  type SwitchBranchResponse,
  type WorktreeHealthCheckRequest,
  type WorktreeHealthCheckResponse,
  type WorktreeHealthIssue,
} from '@canopy/desktop-shared/types';
import {
  CanopyWorkspaceScopeSchema,
  WORKER_GIT_GRANTS,
  WorkerGitCheckoutScopeSchema,
  WorkerGitWorktreeHealthScopeSchema,
  isWorkerGitFactRef,
  type CanopyCallerDescriptor,
  type WorkerGitBranchListParams,
  type WorkerGitBranchListResult,
  type WorkerGitCheckoutScope,
  type WorkerGitExecutableGetResult,
  type WorkerGitRemoteGetResult,
  type WorkerGitWorktreeHealthGetResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  ensureGitExecutablePublished,
  isGitExecutablePlatformNative,
} from '../lib/git-executable';
import {
  GitCheckoutCreationError,
  type GitChangeSetSample,
} from '@canopy/core-runtime/node/git';
import {
  checkoutBranch,
  createBranchAndCheckout,
  getChangedFilesList,
  getCommittedFilesBetween,
  getCommittedFilesList,
  getDiffStats,
  getDiffStatsAgainst,
  getMergeBaseForBranch,
  getRemoteDefaultBranch,
  getRemoteUrl,
  readBranchPublication,
  renameBranch,
  resolveDiffStatsBase,
} from '../lib/git';
import {
  legacyCommittedFiles,
  legacyUncommittedFiles,
} from '../lib/legacy-changed-files';
import { legacyDiffStats } from '../lib/legacy-diff-stats';
import type { WorktreeRepoDiffStatsReader } from '../lib/worktree-service';
import { assertWritableScope } from '../lib/read-only-scope';
import {
  resolveRegisteredChatWorktree,
  type WorktreeTargetIds,
} from '../lib/resolve-worktree';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { assertMemberCheckoutIdentity } from '../lib/member-checkout-identity';
import { findRecordedRepository } from '../lib/workspace-recorded-repo';
import { remoteUrlOfRemoteOrigin } from '../lib/github-remote-origin';
import {
  completeWorktreeHealthCheck,
  retryWorktreeHealthCheck,
} from '../lib/worktree-health';
import type { WorktreeBranchRenameGit } from '../lib/worktree-branch-rename';
import { resolveWorktreeRepoPath } from '../lib/worktree-repo-path';
import {
  legacyOriginUrl,
  queryGitBranchListWithEffects,
  queryGitExecutableForLegacyIpc,
  queryChangeSetForLegacyIpc,
  queryDiffStatsForLegacyIpc,
  queryGitRemoteAtLocation,
  queryWorktreeHealthForLegacyIpc,
  type GitRemoteLocation,
  type WorkerGitDispatcher,
  type WorkerGitWriteDispatcher,
} from './worker-git-adapter';
import type { DaemonGitRoute, DaemonGitRouteRequest } from './daemon-git-route';
import { guardBotEntry } from '../bots/bot-entry-guard';

export interface GitReadRouteRequest extends DaemonGitRouteRequest {
  readonly route: DaemonGitRoute;
}

/**
 * The routing request a window IPC read passes on (CAN-6803): the sender's
 * document owner is taken now, so work done first can't pass to a
 * replacement document. `undefined` without a daemon route.
 */
export function windowGitReadRouting(
  route: DaemonGitRoute | undefined,
  sender: GitReadRouteRequest['sender'],
): GitReadRouteRequest | undefined {
  return route && { route, sender, owner: route.ownerFor(sender) };
}

/** A fact read the route kept in process: the caller answers with today's direct read, whole. */
class NotRoutedGitRead extends Error {}

/** A daemon fact read whose Git failed; cancellation, deadlines and lost connections stay typed. */
function isGitFactFailure(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'internal'
  );
}

function queryBranchList(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  params: WorkerGitBranchListParams,
  routing: GitReadRouteRequest | undefined,
  requestedParams: WorkerGitBranchListParams = params,
): Promise<WorkerGitBranchListResult> {
  const options = { caller: gitReadCaller(caller) };
  const direct = (): Promise<WorkerGitBranchListResult> =>
    queryGitBranchListWithEffects(dispatcher, params, options);
  return routing
    ? routing.route.branchList(requestedParams, options, routing, direct)
    : direct();
}

/*
 * The `worker.git.*` projections behind `worktree:list-branches`,
 * `home:list-branch-targets`, `git-executable:status`,
 * `git-executable:redetect`, `repo:get-remote-url`, `worktree:health-check`
 * and `activity:changed-files`, each adding only `worker.git.read`, and
 * behind `worktree:switch-branch`, `worktree:create-branch` and the Git
 * effect of `worktree:rename-branch`, each adding only `worker.git.write`.
 */

function gitReadCaller(caller: CanopyCallerDescriptor): CanopyCallerDescriptor {
  return { ...caller, grants: [WORKER_GIT_GRANTS.read] };
}

function gitWriteCaller(
  caller: CanopyCallerDescriptor,
): CanopyCallerDescriptor {
  return { ...caller, grants: [WORKER_GIT_GRANTS.write] };
}

// Legacy channels surfaced the host error itself; the in-process binding
// keeps it as the runtime cause. Git errors need not be same-realm `Error`s.
function hostError(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.runtimeCause !== undefined
    ? error.runtimeCause
    : error;
}

// Validate before dispatch so rejected identifiers keep the legacy messages.
export async function listWorktreeBranches(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  request: ListBranchesRequest,
  routing?: GitReadRouteRequest,
  exactWorktreeBaseBranch = true,
): Promise<ListBranchesResponse> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateOptionalRepoId(request.repoId, 'repoId');
  const target = resolveRegisteredChatWorktree(
    request.projectId,
    request.worktreeId,
  );
  const repoId = request.repoId;
  const cwd = resolveWorktreeRepoPath({ ...target, repoId });
  if (
    !(await isWorktreeReadAvailable(target.projectId, target.worktreeId, cwd))
  ) {
    await assertWorkingDirectoryAvailable(cwd);
    throw new Error(`Worktree ${target.worktreeId} is no longer available`);
  }
  return withWorkingDirectoryReadCheck(
    () => !isWorkspaceTargetRemovalPending(target.projectId, target.worktreeId),
    async () => {
      try {
        const result = await queryBranchList(
          dispatcher,
          caller,
          {
            scope: {
              workspaceId: target.projectId,
              worktreeId: target.worktreeId,
              ...(repoId === undefined ? {} : { repoId }),
            },
            repository: { kind: 'checkout' },
            ...(exactWorktreeBaseBranch
              ? { exactWorktreeBaseBranch: true }
              : {}),
          },
          routing,
          {
            scope: {
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
              ...(repoId === undefined ? {} : { repoId }),
            },
            repository: { kind: 'checkout' },
            ...(exactWorktreeBaseBranch
              ? { exactWorktreeBaseBranch: true }
              : {}),
          },
        );
        return {
          branches: result.branches,
          defaultBranch: result.defaultBranch,
        };
      } catch (error) {
        throw hostError(error);
      }
    },
  );
}

export async function listHomeBranchTargets(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  request: HomeBranchTargetsRequest,
  routing?: GitReadRouteRequest,
  exactWorktreeBaseBranch = true,
): Promise<HomeBranchTargetsResponse> {
  validateId(request.workspaceId, 'workspaceId');
  try {
    const result = await queryBranchList(
      dispatcher,
      caller,
      {
        scope: { workspaceId: request.workspaceId },
        repository: { kind: 'reference' },
        includeHeadState: true,
        ...(exactWorktreeBaseBranch ? { exactWorktreeBaseBranch: true } : {}),
      },
      routing,
    );
    return {
      supported: true,
      branches: result.branches,
      defaultBranch: result.defaultBranch,
      ...(result.headUnborn === undefined
        ? {}
        : { headUnborn: result.headUnborn }),
    };
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'worker.git.branch.repositoryUnavailable'
    )
      return { supported: false, branches: [], defaultBranch: null };
    throw hostError(error);
  }
}

/** The in-process projection's status, told apart from a daemon answer. */
interface InProcessGitExecutableStatus {
  readonly inProcess: GitExecutableStatus;
}

/**
 * A revision 2 daemon answer in the legacy status shape. The daemon runs on
 * this host, and only a native platform is routed, so the platform is main's.
 */
export function legacyGitExecutableStatus(
  result: WorkerGitExecutableGetResult,
): GitExecutableStatus {
  return {
    platform: hostPlatformOperatingSystem(),
    required: result.required,
    ready: result.ready,
    path: result.path ?? null,
    version: result.version,
    source: result.source,
    wingetAvailable: result.wingetAvailable,
    checkedAt: result.checkedAt,
    ...(!result.ready && result.message ? { error: result.message } : {}),
  };
}

/**
 * `git-executable:status` (`recheck` false) and `git-executable:redetect`
 * (`recheck` true). With a daemon route, a local window's call reports the
 * daemon's selection with its path and message (CAN-9905), and main's own
 * detection runs in the background only if main has published no Git yet.
 * Unselected reads use shared detection. A selected outage stays typed.
 */
export async function getGitExecutableStatus(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  request: { recheck: boolean },
  routing?: GitReadRouteRequest,
): Promise<GitExecutableStatus> {
  const options = { caller: gitReadCaller(caller) };
  const direct = async (): Promise<InProcessGitExecutableStatus> => ({
    inProcess: (
      await queryGitExecutableForLegacyIpc(
        dispatcher,
        { recheck: request.recheck },
        options,
      )
    ).legacyResult,
  });
  try {
    if (!routing || !isGitExecutablePlatformNative())
      return (await direct()).inProcess;
    const result = await routing.route.executable(
      { recheck: request.recheck },
      options,
      routing,
      direct,
    );
    if ('inProcess' in result) return result.inProcess;
    void ensureGitExecutablePublished({ force: request.recheck });
    return legacyGitExecutableStatus(result);
  } catch (error) {
    throw hostError(error);
  }
}

/**
 * `repo:get-remote-url` for a validated absolute path. A path a workspace
 * records is read through `worker.git.remote.get`; an absent origin and every
 * failure at that path answer `null`, as the direct read did.
 * A caller that needs only the endpoint (`github:resolve-pull-request`,
 * CAN-4729) passes the daemon Git route: a recorded path the route selects
 * answers the daemon's network endpoint. An outage rejects before the caller
 * binds the PR to an origin. Local remote URLs stay with main.
 */
export async function readRepositoryRemoteUrl(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  repoPath: string,
  endpointRoute?: GitReadRouteRequest,
): Promise<GetRemoteUrlResponse> {
  if (endpointRoute) {
    const routed = await readRoutedRepositoryRemote(
      caller,
      repoPath,
      endpointRoute,
    ).catch(rethrowGitReadOutage);
    if (routed === undefined) return { remoteUrl: null };
    if (
      routed !== null &&
      !(
        routed.origin.state === 'configured' &&
        routed.origin.endpoint.kind === 'local'
      )
    )
      return { remoteUrl: remoteUrlOfRemoteOrigin(routed.origin) };
  }
  const recorded = await findRecordedRepository(repoPath).catch(() => null);
  if (recorded) {
    const location: GitRemoteLocation = {};
    // Failures become `null` below, as the direct read answered them.
    const result: WorkerGitRemoteGetResult | undefined =
      await queryGitRemoteAtLocation(
        dispatcher,
        {
          scope: {
            workspaceId: recorded.workspaceId,
            ...(recorded.repoId === undefined
              ? {}
              : { repoId: recorded.repoId }),
          },
          repository: { kind: 'recorded' },
        },
        { caller: gitReadCaller(caller) },
        location,
      ).catch(() => undefined);
    // Only an answer read at the requested path stands in for the direct
    // read; a record that changed or was refused falls through to it.
    if (location.repoPath === repoPath)
      return {
        remoteUrl:
          result === undefined ? null : legacyOriginUrl(result, location),
      };
  }
  // Capability-exception debt (CAN-5135 D3): a path no workspace records has
  // no scope to name, so it keeps the direct read.
  return { remoteUrl: await getRemoteUrl(repoPath) };
}

/**
 * The daemon's `origin` for a recorded path, for the GitHub slug (CAN-4729):
 * `null` for a path no workspace records or a request the route keeps in
 * process. The slug needs only the endpoint, so the canonical answer serves
 * it where `repo:get-remote-url` needs the URL as Git printed it.
 */
export async function readRoutedRepositoryRemote(
  caller: CanopyCallerDescriptor,
  repoPath: string,
  routing: GitReadRouteRequest,
): Promise<WorkerGitRemoteGetResult | null> {
  const recorded = await findRecordedRepository(repoPath).catch(() => null);
  if (!recorded) return null;
  return routing.route.remoteGet(
    {
      scope: {
        workspaceId: recorded.workspaceId,
        ...(recorded.repoId === undefined ? {} : { repoId: recorded.repoId }),
      },
      repository: { kind: 'recorded' },
    },
    { caller: gitReadCaller(caller) },
    routing,
    () => Promise.resolve(null),
  );
}

/**
 * Which path a `worktree:health-check` scope takes. A code-review or
 * plan-explore scope is checked as the real worktree it borrows (CAN-5460).
 * Compatibility debt: validated ids may be longer than a canonical scope
 * carries (CAN-5136), so these keep the direct check.
 */
function worktreeHealthRoute(
  projectId: string,
  worktreeId: string,
):
  | { kind: 'direct'; target: WorktreeTargetIds }
  | { kind: 'dispatch'; scope: { workspaceId: string; worktreeId: string } } {
  const target = resolveRegisteredChatWorktree(projectId, worktreeId);
  const scope = {
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
  };
  if (!WorkerGitWorktreeHealthScopeSchema.safeParse(scope).success)
    return { kind: 'direct', target };
  return { kind: 'dispatch', scope };
}

/**
 * `worktree:health-check`: refuses the read-only viewer before the worktree
 * is validated, as the legacy handler did, then records the captured legacy
 * issue on the checked worktree's row and returns the legacy response. The
 * caller is resolved only after those checks, and only to dispatch.
 */
export async function checkWorktreeHealth(
  dispatcher: WorkerGitDispatcher,
  resolveCaller: () => CanopyCallerDescriptor,
  request: WorktreeHealthCheckRequest,
  routing?: GitReadRouteRequest,
): Promise<WorktreeHealthCheckResponse> {
  validateId(request.projectId, 'projectId');
  assertWritableScope(request.projectId);
  validateId(request.worktreeId, 'worktreeId');
  const route = worktreeHealthRoute(request.projectId, request.worktreeId);
  if (route.kind === 'direct')
    return retryWorktreeHealthCheck(
      route.target.projectId,
      route.target.worktreeId,
    );
  let issue: WorktreeHealthIssue | null;
  const params = { scope: route.scope };
  const options = { caller: gitReadCaller(resolveCaller()) };
  try {
    ({ legacyResult: issue } = await queryWorktreeHealthForLegacyIpc(
      dispatcher,
      params,
      options,
      routing &&
        ((direct, settle): Promise<WorkerGitWorktreeHealthGetResult> =>
          routing.route.worktreeHealth(
            params,
            options,
            routing,
            direct,
            settle,
          )),
    ));
  } catch (error) {
    throw hostError(error);
  }
  return completeWorktreeHealthCheck(
    route.scope.workspaceId,
    route.scope.worktreeId,
    issue,
  );
}

/** The worktree a changed-files read names, and how the scope reaches it. */
export interface ChangedFilesTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  /** `__workspace_root__`, or a multi-repository member directory name. */
  readonly repoId: string;
  /** The checkout the legacy handler resolved, for the direct route. */
  readonly repoPath: string;
}

/**
 * The scope a changed-files read dispatches with: a code-review or
 * plan-explore scope as the real worktree it borrows. Compatibility debt
 * (CAN-4103): an unregistered app-managed scope, and validated ids longer
 * than a canonical scope carries, keep the direct read; so does a call that
 * reads another checkout or fails before reading.
 */
function changedFilesScope({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): { workspaceId: string; worktreeId: string } | null {
  let target: { projectId: string; worktreeId: string };
  try {
    target = resolveRegisteredChatWorktree(projectId, worktreeId);
  } catch {
    return null;
  }
  if (
    target.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    target.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID
  )
    return null;
  const scope = {
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
  };
  return CanopyWorkspaceScopeSchema.safeParse(scope).success ? scope : null;
}

/**
 * The reads of `target`'s checkout through `worker.git.diff.get`, or `null`
 * when the call did not read that checkout: the scope resolved elsewhere, or
 * the call failed before reading. The legacy lists never failed (defect 3,
 * kept), so `null` keeps the direct listing, recorded as debt (CAN-4103).
 */
async function changeSetOf(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  target: ChangedFilesTarget,
  scope: { workspaceId: string; worktreeId: string },
  base: string,
  head: string,
  routing: GitReadRouteRequest | undefined,
): Promise<GitChangeSetSample | null> {
  const params = { scope, repoId: target.repoId, base, head };
  const options = { caller: gitReadCaller(caller) };
  const direct = async (
    signal?: AbortSignal,
  ): Promise<GitChangeSetSample | null> => {
    const read = await queryChangeSetForLegacyIpc(dispatcher, params, {
      ...options,
      ...(signal && { signal }),
    });
    return read?.repoPath === target.repoPath ? read.sample : null;
  };
  // A routed read keeps the daemon's typed failure (CAN-4729). A borrowed
  // scope (code review, plan explore) stays in process, as the guard excludes it.
  const borrowed =
    scope.workspaceId !== target.projectId ||
    scope.worktreeId !== target.worktreeId;
  return routing && !borrowed
    ? routing.route.changeSet(params, target.repoPath, options, routing, direct)
    : direct();
}

/**
 * `getChangedFilesList` for `activity:changed-files`: `HEAD..WORKTREE`
 * through `worker.git.diff.get`, returned as the legacy list rebuilt from the
 * same Git reads, byte for byte.
 */
export async function listUncommittedChangedFiles(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  target: ChangedFilesTarget,
  routing?: GitReadRouteRequest,
): Promise<ChangedFileInfo[]> {
  const scope = changedFilesScope(target);
  const sample =
    scope === null
      ? null
      : await changeSetOf(
          dispatcher,
          caller,
          target,
          scope,
          'HEAD',
          'WORKTREE',
          routing,
        );
  return sample === null
    ? getChangedFilesList(target.repoPath)
    : legacyUncommittedFiles(target.repoPath, sample);
}

/**
 * The scope a CAN-6803 fact read may route with: the window's own worktree
 * (not a borrowed code-review or plan-explore scope) whose recorded checkout
 * is the one the caller resolved. `null` keeps the direct read.
 */
function routableScope(
  target: ChangedFilesTarget,
  routing: GitReadRouteRequest | undefined,
): { workspaceId: string; worktreeId: string } | null {
  if (routing === undefined) return null;
  const scope = changedFilesScope(target);
  if (
    scope === null ||
    scope.workspaceId !== target.projectId ||
    scope.worktreeId !== target.worktreeId
  )
    return null;
  return resolveWorktreeRepoPath({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    repoId: target.repoId,
  }) === target.repoPath
    ? scope
    : null;
}

/**
 * Branch publication for pull request creation, through
 * `worker.git.branch.publication.get` when the route selects it (CAN-6803).
 * Ahead and behind stay on the direct reads. A read the route keeps in
 * process, a borrowed scope and another checkout keep the direct helper.
 */
export async function readWorktreeBranchPublication(
  caller: CanopyCallerDescriptor,
  target: ChangedFilesTarget,
  routing: GitReadRouteRequest | undefined,
): Promise<boolean | null> {
  const scope = routableScope(target, routing);
  if (scope === null || routing === undefined)
    return readBranchPublication(target.repoPath);
  try {
    const { published } = await routing.route.branchPublication(
      { scope: { ...scope, repoId: target.repoId } },
      target.repoPath,
      { caller: gitReadCaller(caller) },
      routing,
      () => Promise.reject(new NotRoutedGitRead()),
    );
    return published;
  } catch (error) {
    if (error instanceof NotRoutedGitRead)
      return readBranchPublication(target.repoPath);
    // The direct helper answers an unverified publication when Git fails.
    if (isGitFactFailure(error)) return null;
    throw error;
  }
}

/**
 * `getMergeBaseForBranch` for a recorded checkout, reading the merge base
 * through `worker.git.mergeBase.get` when the route selects it (CAN-6803):
 * `origin/<base>` first, then the local branch, as the legacy lookup orders
 * them. Compatibility debt: a base with neither ref still resolves the
 * remote default branch in main (`getRemoteDefaultBranch`) before asking
 * again. A read the route keeps in process, a borrowed scope, another
 * checkout and a branch name outside the fact ref vocabulary keep the
 * legacy read whole.
 */
async function mergeBaseForBranch(
  caller: CanopyCallerDescriptor,
  target: ChangedFilesTarget,
  baseBranch: string | undefined,
  routing: GitReadRouteRequest | undefined,
): Promise<string | null> {
  const legacy = (): Promise<string | null> =>
    getMergeBaseForBranch(target.repoPath, baseBranch);
  const scope = routableScope(target, routing);
  if (scope === null || routing === undefined) return legacy();
  const options = { caller: gitReadCaller(caller) };
  const read = async (branch: string): Promise<string | null | undefined> => {
    const candidates = [
      `refs/remotes/origin/${branch}`,
      `refs/heads/${branch}`,
    ];
    if (!candidates.every((ref) => isWorkerGitFactRef(ref)))
      throw new NotRoutedGitRead();
    const result = await routing.route.mergeBase(
      { scope: { ...scope, repoId: target.repoId }, candidates },
      target.repoPath,
      options,
      routing,
      () => Promise.reject(new NotRoutedGitRead()),
    );
    return result.selectedRef === null ? undefined : result.mergeBaseSha;
  };
  try {
    if (baseBranch) {
      const found = await read(baseBranch);
      if (found !== undefined) return found;
    }
    const defaultBranch = await getRemoteDefaultBranch(target.repoPath).catch(
      () => null,
    );
    if (!defaultBranch) return null;
    return (await read(defaultBranch)) ?? null;
  } catch (error) {
    if (error instanceof NotRoutedGitRead) return legacy();
    // The direct read answers no merge base when Git fails; so does a routed one.
    if (isGitFactFailure(error)) return null;
    throw error;
  }
}

/**
 * `getCommittedFilesList` for `activity:changed-files`. The merge base is
 * selected on the host as before, remote-default lookup included; the query
 * gets the resolved object id.
 */
export async function listCommittedChangedFiles(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  target: ChangedFilesTarget,
  baseBranch: string | undefined,
  routing?: GitReadRouteRequest,
): Promise<ChangedFileInfo[]> {
  const scope = changedFilesScope(target);
  if (scope === null) return getCommittedFilesList(target.repoPath, baseBranch);
  const mergeBase = await mergeBaseForBranch(
    caller,
    target,
    baseBranch,
    routing,
  );
  if (!mergeBase) return [];
  const sample = await changeSetOf(
    dispatcher,
    caller,
    target,
    scope,
    mergeBase,
    'HEAD',
    routing,
  );
  return sample === null
    ? getCommittedFilesBetween(target.repoPath, mergeBase, 'HEAD')
    : legacyCommittedFiles(sample);
}

/**
 * The diff-stats reader of `worktree:diff-stats` and
 * `worktree:diff-stats-batch` for one worktree and an IPC caller: the base is
 * selected on the host as before, remote-default lookup included, and
 * `<merge base or HEAD>..WORKTREE` read through `worker.git.diff.get`; the
 * legacy totals are rebuilt from that call's reads, Git failures included.
 * Compatibility debt (CAN-4103): unresolved app-managed scopes, over-long ids,
 * another checkout and a call that fails before reading keep the direct read.
 * The caller is resolved once, when a read first dispatches. With `routing`,
 * a window read takes its base's merge base from the daemon when the route
 * selects it (CAN-6803).
 */
export function createLegacyDiffStatsReader(
  dispatcher: WorkerGitDispatcher,
  resolveCaller: () => CanopyCallerDescriptor,
  worktree: { readonly projectId: string; readonly worktreeId: string },
  routing?: GitReadRouteRequest,
): WorktreeRepoDiffStatsReader {
  let caller: CanopyCallerDescriptor | undefined;
  return async ({ repoId, repoPath }, baseBranch) => {
    const scope = changedFilesScope(worktree);
    if (scope === null) return getDiffStats(repoPath, baseBranch);
    caller ??= gitReadCaller(resolveCaller());
    const base =
      routing && baseBranch
        ? ((await mergeBaseForBranch(
            caller,
            { ...worktree, repoId, repoPath },
            baseBranch,
            routing,
          )) ?? 'HEAD')
        : await resolveDiffStatsBase(repoPath, baseBranch);
    const read = await queryDiffStatsForLegacyIpc(
      dispatcher,
      { scope, repoId, base, head: 'WORKTREE' },
      { caller },
    );
    return read?.repoPath === repoPath
      ? legacyDiffStats(repoPath, read.sample, read.legacy)
      : getDiffStatsAgainst(repoPath, base);
  };
}

/**
 * The checkout scope a branch-change request names, after a code-review or
 * plan-explore scope resolves to the real worktree it borrows. `null` keeps
 * the direct call as compatibility debt (CAN-4108): validated identifiers
 * longer than the scope carries (as CAN-5136), and a branch name that is not
 * a string, which no renderer sends.
 */
function branchChangeScope(
  request: { projectId: string; worktreeId: string; repoId?: string },
  names: readonly unknown[],
): WorkerGitCheckoutScope | null {
  if (names.some((name) => typeof name !== 'string')) return null;
  const target = resolveRegisteredChatWorktree(
    request.projectId,
    request.worktreeId,
  );
  const parsed = WorkerGitCheckoutScopeSchema.safeParse({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
    ...(request.repoId === undefined ? {} : { repoId: request.repoId }),
  });
  return parsed.success ? parsed.data : null;
}

async function resolveDirectBranchCheckout(
  request: Parameters<typeof resolveWorktreeRepoPath>[0],
): Promise<string> {
  const { projectId } = resolveRegisteredChatWorktree(
    request.projectId,
    request.worktreeId,
  );
  await guardBotEntry(projectId);
  const checkout = resolveWorktreeRepoPath(request);
  await assertMemberCheckoutIdentity(checkout, request.repoId);
  return checkout;
}

/**
 * `worktree:switch-branch` over `worker.git.checkout`. The read-only and
 * identifier checks run first, with the desktop messages; the caller is
 * resolved only to dispatch. Refusals and Git failures rethrow the host error,
 * so messages are unchanged.
 */
export async function switchWorktreeBranch(
  dispatcher: WorkerGitWriteDispatcher,
  resolveCaller: () => CanopyCallerDescriptor,
  request: SwitchBranchRequest,
  exactCatalogue = false,
): Promise<SwitchBranchResponse> {
  validateId(request.projectId, 'projectId');
  assertWritableScope(request.projectId);
  validateId(request.worktreeId, 'worktreeId');
  validateOptionalRepoId(request.repoId, 'repoId');
  const scope = branchChangeScope(request, [request.branchName]);
  const remote = exactCatalogue ? request.isRemote : undefined;
  if (scope === null) {
    await checkoutBranch(
      await resolveDirectBranchCheckout(request),
      request.branchName,
      remote,
    );
  } else {
    try {
      await dispatcher.instruction(
        'worker.git.checkout',
        {
          scope,
          branch: request.branchName,
          ...(remote !== undefined && { remote }),
        },
        { caller: gitWriteCaller(resolveCaller()) },
      );
    } catch (error) {
      throw hostError(error);
    }
  }
  return { success: true, branchName: request.branchName };
}

/**
 * `worktree:create-branch` over `worker.git.branch.create`, refusing empty or
 * option-like names with the desktop messages before dispatch. Answers the
 * branch created, after any suffix.
 */
export async function createWorktreeBranch(
  dispatcher: WorkerGitWriteDispatcher,
  resolveCaller: () => CanopyCallerDescriptor,
  request: CreateBranchRequest,
): Promise<CreateBranchResponse> {
  validateId(request.projectId, 'projectId');
  assertWritableScope(request.projectId);
  validateId(request.worktreeId, 'worktreeId');
  validateOptionalRepoId(request.repoId, 'repoId');

  const newBranchName = request.newBranchName;
  if (!newBranchName || newBranchName.startsWith('-')) {
    throw new Error('Invalid new branch name');
  }

  const baseBranch = request.baseBranch ?? '';
  if (!baseBranch || baseBranch.startsWith('-')) {
    throw new Error('Invalid base branch');
  }

  const remote = Boolean(request.baseBranchIsRemote);
  const scope = branchChangeScope(request, []);
  try {
    const { branch, warning } =
      scope === null
        ? await createBranchAndCheckout(
            await resolveDirectBranchCheckout(request),
            newBranchName,
            remote ? `refs/remotes/origin/${baseBranch}` : baseBranch,
          )
        : await dispatcher.instruction(
            'worker.git.branch.create',
            {
              scope,
              name: newBranchName,
              startPoint: {
                branch: baseBranch,
                remote,
                ...(request.baseBranchSource === 'catalog' && {
                  source: 'catalog',
                }),
              },
            },
            { caller: gitWriteCaller(resolveCaller()) },
          );
    return { success: true, branchName: branch, ...(warning && { warning }) };
  } catch (error) {
    const failure = hostError(error);
    // Only our state summary crosses this boundary, never Git's raw output.
    if (failure instanceof GitCheckoutCreationError)
      return {
        success: false,
        branchName: failure.branch,
        ...(failure.branchExists !== undefined && {
          branchExists: failure.branchExists,
        }),
        failureMessage: failure.message,
      };
    throw failure;
  }
}

/**
 * The Git effect of `worktree:rename-branch`'s W5 command over
 * `worker.git.branch.rename`. The command has already admitted the rename and
 * checked the name; the worker checks it again right before `branch -m`. The
 * caller is resolved only to dispatch, and a failure rethrows the host error,
 * so messages are unchanged.
 */
export function worktreeBranchRenameGit(
  dispatcher: WorkerGitWriteDispatcher,
  resolveCaller: () => CanopyCallerDescriptor,
): WorktreeBranchRenameGit {
  return {
    renameCheckoutBranch: async ({ workspaceId, worktreeId, repoId }, name) => {
      const request = {
        projectId: workspaceId,
        worktreeId,
        ...(repoId === undefined ? {} : { repoId }),
      };
      const scope = branchChangeScope(request, [name]);
      if (scope === null) {
        await renameBranch(await resolveDirectBranchCheckout(request), name);
        return;
      }
      try {
        await dispatcher.instruction(
          'worker.git.branch.rename',
          { scope, name },
          { caller: gitWriteCaller(resolveCaller()) },
        );
      } catch (error) {
        throw hostError(error);
      }
    },
  };
}
