import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
  type GitExecutableStatus,
  type WorktreeHealthIssue,
} from '@canopy/desktop-shared/types';
import type {
  WorkerGitBranchCreateParams,
  WorkerGitBranchCreateResult,
  WorkerGitBranchRenameParams,
  WorkerGitBranchRenameResult,
  WorkerGitBranchListParams,
  WorkerGitBranchListResult,
  WorkerGitCheckoutParams,
  WorkerGitCheckoutResult,
  WorkerGitCheckoutScope,
  WorkerGitDiffGetParams,
  WorkerGitDiffGetResult,
  WorkerGitExecutableGetParams,
  WorkerGitExecutableGetResult,
  WorkerGitRemoteGetParams,
  WorkerGitRemoteGetResult,
  WorkerGitWorktreeHealthGetParams,
  WorkerGitWorktreeHealthGetResult,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyInstructionOptions,
  CanopyQueryOptions,
} from '@canopy/core-runtime';
import {
  inspectWorktreeHealth,
  createWorkerGitBranchListHandlers,
  createWorkerGitCheckoutBranchHandlers,
  createWorkerGitDiffHandlers,
  createWorkerGitExecutableHandlers,
  createWorkerGitRemoteHandlers,
  createWorkerGitWorktreeHealthHandlers,
  WorkerGitScopeError,
  type WorkerGitBranchListHandlers,
  type WorkerGitBranchListHost,
  type WorkerGitCheckoutBranchHandlers,
  type WorkerGitCheckoutBranchHost,
  type GitChangeSetReader,
  type GitChangeSetSample,
  type GitReadOutcome,
  type WorkerGitDiffHandlers,
  type WorkerGitDiffHost,
  type WorkerGitExecutableHandlers,
  type WorkerGitExecutableHost,
  type WorkerGitRemoteHandlers,
  type WorkerGitRemoteHost,
  type WorkerGitWorktreeHealthHandlers,
  type WorkerGitWorktreeHealthHost,
} from '@canopy/core-runtime/node/git';
import {
  getRemoteUrlStrict,
  gitBranchListReads,
  gitBranchWritePort,
  gitChangeSetReads,
  isGitRepo,
  readDiffShortstat,
  readGitQuotePath,
} from '../lib/git';
import {
  nameStatusNeedsShortstat,
  untrackedListingNeedsQuotePath,
  type LegacyDiffStatsReads,
} from '../lib/legacy-diff-stats';
import {
  detectGitExecutableShared,
  previewGitExecutable,
  type GitExecutableDetection,
} from '../lib/git-executable';
import {
  applyDefaultBranchEffects,
  createDesktopDefaultBranchFacts,
  readDefaultBranchHint,
  type DefaultBranchObservation,
} from '../lib/git-default-branch';
import { resolveHomeBranchRepoPath } from '../lib/home-branch-repo';
import { IdentifierValidationError } from '../lib/identifier-validation-error';
import { assertMemberCheckoutIdentity } from '../lib/member-checkout-identity';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { readWorkspaceConfig } from '../lib/workspace-persistence';
import { isMultiRepoWorkspace } from '../lib/workspace-registry';
import { recordedRepositoryPath } from '../lib/workspace-recorded-repo';
import { resolveWorkspaceReferenceRepoPath } from '../lib/workspace-reference-repo';
import { desktopWorktreeHealthSources } from '../lib/worktree-health';
import {
  resolveWorktreeOwnRepoPath,
  resolveWorktreeRepoPath,
} from '../lib/worktree-repo-path';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { guardBotEntry } from '../bots/bot-entry-guard';

export interface WorkerGitDispatcher {
  query(
    name: 'worker.git.branch.list',
    params: WorkerGitBranchListParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerGitBranchListResult>;
  query(
    name: 'worker.git.executable.get',
    params: WorkerGitExecutableGetParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerGitExecutableGetResult>;
  query(
    name: 'worker.git.remote.get',
    params: WorkerGitRemoteGetParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerGitRemoteGetResult>;
  query(
    name: 'worker.git.worktree.health.get',
    params: WorkerGitWorktreeHealthGetParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerGitWorktreeHealthGetResult>;
  query(
    name: 'worker.git.diff.get',
    params: WorkerGitDiffGetParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerGitDiffGetResult>;
}

export interface WorkerGitWriteDispatcher {
  instruction(
    name: 'worker.git.checkout',
    params: WorkerGitCheckoutParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitCheckoutResult>;
  instruction(
    name: 'worker.git.branch.create',
    params: WorkerGitBranchCreateParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitBranchCreateResult>;
  instruction(
    name: 'worker.git.branch.rename',
    params: WorkerGitBranchRenameParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitBranchRenameResult>;
}

interface BranchListCapture {
  repoPath?: string;
  now?: number;
  observation: DefaultBranchObservation;
}

const branchListCapture = new AsyncLocalStorage<BranchListCapture>();

const APP_MANAGED_CHAT_PROJECT_IDS = new Set([
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);

function checkedId(validate: () => void): void {
  try {
    validate();
  } catch (error) {
    if (error instanceof IdentifierValidationError)
      throw new WorkerGitScopeError('invalid', error.message, error);
    throw error;
  }
}

export async function resolveRepository(
  { scope, repository }: WorkerGitBranchListParams,
  signal?: AbortSignal,
): Promise<string | null> {
  const workspaceId = scope.workspaceId ?? '';
  checkedId(() => validateId(workspaceId, 'workspaceId'));
  if (repository.kind === 'reference') {
    await guardBotEntry(workspaceId);
    return resolveHomeBranchRepoPath(workspaceId, signal);
  }
  if (APP_MANAGED_CHAT_PROJECT_IDS.has(workspaceId))
    throw new WorkerGitScopeError(
      'unsupported',
      'App-managed chat scopes are resolved before listing branches.',
    );
  const worktreeId = scope.worktreeId ?? '';
  checkedId(() => validateId(worktreeId, 'worktreeId'));
  checkedId(() => validateOptionalRepoId(scope.repoId, 'repoId'));
  return resolveGuardedCheckout({
    projectId: workspaceId,
    worktreeId,
    ...(scope.repoId === undefined ? {} : { repoId: scope.repoId }),
  });
}

async function resolveGuardedCheckout(
  request: Parameters<typeof resolveWorktreeRepoPath>[0],
): Promise<string> {
  await guardBotEntry(request.projectId);
  return resolveWorktreeRepoPath(request);
}

async function assertListedCheckoutIdentity(
  { scope, repository }: WorkerGitBranchListParams,
  checkout: string,
  signal: AbortSignal,
): Promise<void> {
  const { workspaceId, worktreeId, repoId } = scope;
  if (
    repository.kind === 'reference' ||
    workspaceId === undefined ||
    worktreeId === undefined
  )
    return;
  const request = {
    projectId: workspaceId,
    worktreeId,
    ...(repoId === undefined ? {} : { repoId }),
  };
  if (checkout !== resolveWorktreeOwnRepoPath(request))
    await assertMemberCheckoutIdentity(checkout, repoId, signal);
}

export const desktopWorkerGitBranchListHost: WorkerGitBranchListHost<string> = {
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  resolveRepository: async (params, { signal }) => {
    const repoPath = await resolveRepository(params, signal);
    if (repoPath !== null)
      await assertListedCheckoutIdentity(params, repoPath, signal);
    const capture = branchListCapture.getStore();
    if (capture && repoPath !== null) capture.repoPath = repoPath;
    return repoPath;
  },
  reads: (repoPath, { signal }) => {
    const capture = branchListCapture.getStore();
    return {
      ...gitBranchListReads(repoPath, signal),
      defaultBranchFacts: createDesktopDefaultBranchFacts(
        repoPath,
        () =>
          capture
            ? readDefaultBranchHint(repoPath, capture.observation, signal)
            : Promise.resolve(null),
        signal,
      ),
    };
  },
  now: () => {
    const now = Date.now();
    const capture = branchListCapture.getStore();
    if (capture) capture.now = now;
    return now;
  },
};

interface ExecutableCapture {
  readonly detection: Promise<GitExecutableDetection>;
  legacy?: GitExecutableStatus;
}

const executableCapture = new AsyncLocalStorage<ExecutableCapture>();

export const desktopWorkerGitExecutableHost: WorkerGitExecutableHost = {
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  detect: async ({ recheck }) => {
    const capture = executableCapture.getStore();
    if (!capture) return previewGitExecutable({ force: recheck });
    const detection = await capture.detection;
    capture.legacy = detection.status;
    return detection;
  },
};

export interface GitRemoteLocation {
  repoPath?: string;
  originUrl?: string;
}

const remoteLocation = new AsyncLocalStorage<GitRemoteLocation>();

async function resolveRemoteRepository({
  scope,
  repository,
}: WorkerGitRemoteGetParams): Promise<string | null> {
  const workspaceId = scope.workspaceId ?? '';
  checkedId(() => validateId(workspaceId, 'workspaceId'));
  if (repository.kind === 'source') {
    const { sourceRepoPath } = await readWorkspaceConfig(workspaceId);
    return sourceRepoPath
      ? resolveWorkspaceReferenceRepoPath(sourceRepoPath)
      : null;
  }
  checkedId(() => validateOptionalRepoId(scope.repoId, 'repoId'));
  return recordedRepositoryPath(
    await readWorkspaceConfig(workspaceId),
    scope.repoId,
  );
}

export const desktopWorkerGitRemoteHost: WorkerGitRemoteHost<string> = {
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  resolveRepository: async (params) => {
    const repoPath = await resolveRemoteRepository(params);
    const location = remoteLocation.getStore();
    if (location && repoPath !== null) location.repoPath = repoPath;
    return repoPath;
  },
  reads: (repoPath) => {
    const location = remoteLocation.getStore();
    return {
      readOriginUrl: async (): Promise<string | null> => {
        const url = await getRemoteUrlStrict(repoPath);
        if (location && url !== null) location.originUrl = url;
        return url;
      },
      isRepository: () => isGitRepo(repoPath),
    };
  },
};

export interface DesktopHealthWorktree {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly worktreePath: string;
}

interface HealthCapture {
  observed: boolean;
  issue: WorktreeHealthIssue | null;
}

const healthCapture = new AsyncLocalStorage<HealthCapture>();

export const desktopWorkerGitWorktreeHealthHost: WorkerGitWorktreeHealthHost<DesktopHealthWorktree> =
  {
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    resolveWorktree: async ({ scope }) => {
      const { workspaceId, worktreeId } = scope;
      checkedId(() => validateId(workspaceId, 'workspaceId'));
      if (APP_MANAGED_CHAT_PROJECT_IDS.has(workspaceId))
        throw new WorkerGitScopeError(
          'unsupported',
          'App-managed chat scopes are checked before worktree health.',
        );
      checkedId(() => validateId(worktreeId, 'worktreeId'));
      await guardBotEntry(workspaceId);
      return {
        workspaceId,
        worktreeId,
        worktreePath: resolveWorktreeCwd(workspaceId, worktreeId),
      };
    },
    sources: ({ workspaceId, worktreeId, worktreePath }, { signal }) =>
      desktopWorktreeHealthSources(
        workspaceId,
        worktreeId,
        worktreePath,
        signal,
      ),
    observe: (_worktree, issue) => {
      const capture = healthCapture.getStore();
      if (!capture) return;
      capture.observed = true;
      capture.issue = issue;
    },
  };

interface ChangeSetCapture {
  repoPath?: string;
  sample?: GitChangeSetSample;
  diffStats?: DiffStatsCapture;
}

interface DiffStatsCapture {
  readonly base: string;
  shortstat?: Promise<GitReadOutcome>;
  quotePath?: Promise<boolean | null>;
}

function settled(read: Promise<string>): Promise<GitReadOutcome> {
  return read.then(
    (stdout): GitReadOutcome => ({ ok: true, stdout }),
    (error: unknown): GitReadOutcome => ({ ok: false, error }),
  );
}

function readShortstatOnce(
  repoPath: string,
  diffStats: DiffStatsCapture,
): Promise<GitReadOutcome> {
  diffStats.shortstat ??= settled(readDiffShortstat(repoPath, diffStats.base));
  return diffStats.shortstat;
}

function desktopChangeSetReads(
  repoPath: string,
  signal?: AbortSignal,
): GitChangeSetReader {
  const reads = gitChangeSetReads(repoPath, signal);
  const diffStats = changeSetCapture.getStore()?.diffStats;
  if (!diffStats) return reads;
  return {
    ...reads,
    read: async (read) => {
      const stdout = await reads.read(read).catch((error: unknown) => {
        if (read.kind === 'diff-name-status')
          void readShortstatOnce(repoPath, diffStats);
        throw error;
      });
      if (read.kind === 'diff-name-status' && nameStatusNeedsShortstat(stdout))
        void readShortstatOnce(repoPath, diffStats);
      if (
        read.kind === 'untracked-files' &&
        untrackedListingNeedsQuotePath(stdout)
      )
        diffStats.quotePath = readGitQuotePath(repoPath);
      return stdout;
    },
  };
}

const changeSetCapture = new AsyncLocalStorage<ChangeSetCapture>();

export async function resolveDiffRepository({
  scope,
  repoId,
}: WorkerGitDiffGetParams): Promise<string | null> {
  const workspaceId = scope.workspaceId ?? '';
  checkedId(() => validateId(workspaceId, 'workspaceId'));
  if (APP_MANAGED_CHAT_PROJECT_IDS.has(workspaceId))
    throw new WorkerGitScopeError(
      'unsupported',
      'App-managed chat scopes are resolved before reading changes.',
    );
  const worktreeId = scope.worktreeId ?? '';
  checkedId(() => validateId(worktreeId, 'worktreeId'));
  await guardBotEntry(workspaceId);
  const worktreePath = resolveWorktreeCwd(workspaceId, worktreeId);
  if (repoId === WORKSPACE_ROOT_REPO_ID) return worktreePath;
  if (
    !isMultiRepoWorkspace(workspaceId) ||
    repoId === '.' ||
    repoId === '..' ||
    /[\\/]/.test(repoId)
  )
    return null;
  const repoPath = join(worktreePath, 'repos', repoId);
  const entry = await lstat(repoPath).catch(() => null);
  return entry?.isDirectory() === true ? repoPath : null;
}

export const desktopWorkerGitDiffHost: WorkerGitDiffHost<string> = {
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  resolveRepository: async (params) => {
    const repoPath = await resolveDiffRepository(params);
    const capture = changeSetCapture.getStore();
    if (capture && repoPath !== null) capture.repoPath = repoPath;
    return repoPath;
  },
  reads: (repoPath, { signal }) => desktopChangeSetReads(repoPath, signal),
  observe: (_repoPath, sample) => {
    const capture = changeSetCapture.getStore();
    if (capture) capture.sample = sample;
  },
};
async function resolveWriteCheckout(
  scope: WorkerGitCheckoutScope,
  checkoutOf: (
    request: Parameters<typeof resolveWorktreeRepoPath>[0],
  ) => string,
): Promise<string> {
  const { workspaceId, worktreeId, repoId } = scope;
  checkedId(() => validateId(workspaceId, 'workspaceId'));
  if (APP_MANAGED_CHAT_PROJECT_IDS.has(workspaceId))
    throw new WorkerGitScopeError(
      'unsupported',
      'App-managed chat scopes are resolved before changing branches.',
    );
  checkedId(() => validateId(worktreeId, 'worktreeId'));
  checkedId(() => validateOptionalRepoId(repoId, 'repoId'));
  await guardBotEntry(workspaceId);
  const checkout = checkoutOf({
    projectId: workspaceId,
    worktreeId,
    ...(repoId === undefined ? {} : { repoId }),
  });
  await assertMemberCheckoutIdentity(checkout, repoId);
  return checkout;
}

export function resolveSyncWriteCheckout(
  scope: WorkerGitCheckoutScope,
): Promise<string> {
  return resolveWriteCheckout(scope, resolveWorktreeOwnRepoPath);
}

const desktopWorkerGitCheckoutBranchHost: WorkerGitCheckoutBranchHost<string> =
  {
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    resolveCheckout: (scope) =>
      resolveWriteCheckout(scope, resolveWorktreeRepoPath),
    port: (checkoutPath, context) =>
      gitBranchWritePort(checkoutPath, context.signal),
  };

export function createWorkerGitAdapter(): {
  queries: WorkerGitBranchListHandlers &
    WorkerGitExecutableHandlers &
    WorkerGitRemoteHandlers &
    WorkerGitWorktreeHealthHandlers &
    WorkerGitDiffHandlers;
  instructions: WorkerGitCheckoutBranchHandlers;
} {
  return {
    queries: {
      ...createWorkerGitBranchListHandlers(desktopWorkerGitBranchListHost),
      ...createWorkerGitExecutableHandlers(desktopWorkerGitExecutableHost),
      ...createWorkerGitRemoteHandlers(desktopWorkerGitRemoteHost),
      ...createWorkerGitWorktreeHealthHandlers(
        desktopWorkerGitWorktreeHealthHost,
      ),
      ...createWorkerGitDiffHandlers(desktopWorkerGitDiffHost),
    },
    instructions: createWorkerGitCheckoutBranchHandlers(
      desktopWorkerGitCheckoutBranchHost,
    ),
  };
}

export async function queryChangeSetForLegacyIpc(
  dispatcher: WorkerGitDispatcher,
  params: WorkerGitDiffGetParams,
  options: CanopyQueryOptions,
): Promise<{
  readonly repoPath: string;
  readonly sample: GitChangeSetSample;
} | null> {
  const capture: ChangeSetCapture = {};
  await changeSetCapture
    .run(capture, () =>
      dispatcher.query('worker.git.diff.get', params, options),
    )
    .catch(() => undefined);
  const { repoPath, sample } = capture;
  return repoPath === undefined || sample === undefined
    ? null
    : { repoPath, sample };
}

export async function queryDiffStatsForLegacyIpc(
  dispatcher: WorkerGitDispatcher,
  params: WorkerGitDiffGetParams & {
    readonly base: string;
    readonly head: 'WORKTREE';
  },
  options: CanopyQueryOptions,
): Promise<{
  readonly repoPath: string;
  readonly sample: GitChangeSetSample;
  readonly legacy: LegacyDiffStatsReads;
} | null> {
  const diffStats: DiffStatsCapture = { base: params.base };
  const capture: ChangeSetCapture = { diffStats };
  await changeSetCapture
    .run(capture, () =>
      dispatcher.query('worker.git.diff.get', params, options),
    )
    .catch(() => undefined);
  const { repoPath, sample } = capture;
  if (repoPath === undefined || sample === undefined) return null;
  return {
    repoPath,
    sample,
    legacy: {
      shortstat: () => readShortstatOnce(repoPath, diffStats),
      quotePath:
        diffStats.quotePath === undefined ? true : await diffStats.quotePath,
    },
  };
}

export async function queryWorktreeHealthForLegacyIpc(
  dispatcher: WorkerGitDispatcher,
  params: WorkerGitWorktreeHealthGetParams,
  options: CanopyQueryOptions,
  route?: (
    direct: () => Promise<WorkerGitWorktreeHealthGetResult>,
    settle: (result: WorkerGitWorktreeHealthGetResult) => Promise<void>,
  ) => Promise<WorkerGitWorktreeHealthGetResult>,
): Promise<{
  canonicalResult: WorkerGitWorktreeHealthGetResult;
  legacyResult: WorktreeHealthIssue | null;
}> {
  const capture: HealthCapture = { observed: false, issue: null };
  const direct = (): Promise<WorkerGitWorktreeHealthGetResult> =>
    dispatcher.query('worker.git.worktree.health.get', params, options);
  const settled: { done: boolean; issue: WorktreeHealthIssue | null } = {
    done: false,
    issue: null,
  };
  const stopped = new AbortController();
  const live = <T>(read: () => Promise<T>): Promise<T> => {
    stopped.signal.throwIfAborted();
    return read();
  };
  const settle = async (
    result: WorkerGitWorktreeHealthGetResult,
  ): Promise<void> => {
    if (!result.healthy) {
      const { workspaceId, worktreeId } = params.scope;
      const sources = desktopWorktreeHealthSources(
        workspaceId,
        worktreeId,
        resolveWorktreeCwd(workspaceId, worktreeId),
        stopped.signal,
      );
      settled.issue = await inspectWorktreeHealth({
        ...sources,
        readWorkspace: () => live(() => sources.readWorkspace()),
        listRepositoryEntries: () =>
          live(() => sources.listRepositoryEntries()),
        readWorktreeRow: () => live(() => sources.readWorktreeRow()),
        stat: (path) => live(() => sources.stat(path)),
        lstat: (path) => live(() => sources.lstat(path)),
        readText: (path) => live(() => sources.readText(path)),
        confirmWorkTree: (path) => live(() => sources.confirmWorkTree(path)),
      });
    }
    settled.done = true;
  };
  const canonicalResult = await healthCapture
    .run(capture, () => (route ? route(direct, settle) : direct()))
    .catch((error: unknown) => {
      stopped.abort();
      throw error;
    });
  if (capture.observed) return { canonicalResult, legacyResult: capture.issue };
  if (!settled.done)
    throw new Error('Worktree health projection was not captured.');
  return { canonicalResult, legacyResult: settled.issue };
}

export async function queryGitExecutableForLegacyIpc(
  dispatcher: WorkerGitDispatcher,
  request: { recheck: boolean },
  options: CanopyQueryOptions,
): Promise<{
  canonicalResult: WorkerGitExecutableGetResult;
  legacyResult: GitExecutableStatus;
}> {
  const params: WorkerGitExecutableGetParams = {
    scope: {},
    recheck: request.recheck,
  };
  const detection = detectGitExecutableShared({ force: params.recheck });
  void detection.catch(() => undefined);
  const capture: ExecutableCapture = { detection };
  let canonicalResult: WorkerGitExecutableGetResult;
  try {
    canonicalResult = await executableCapture.run(capture, () =>
      dispatcher.query('worker.git.executable.get', params, options),
    );
  } catch (error) {
    await detection.catch(() => undefined);
    throw error;
  }
  if (!capture.legacy)
    throw new Error('Git executable projection was not captured.');
  return { canonicalResult, legacyResult: capture.legacy };
}

export async function queryGitBranchListWithEffects(
  dispatcher: WorkerGitDispatcher,
  params: WorkerGitBranchListParams,
  options: CanopyQueryOptions,
): Promise<WorkerGitBranchListResult> {
  const capture: BranchListCapture = { observation: {} };
  const result = await branchListCapture.run(capture, () =>
    dispatcher.query('worker.git.branch.list', params, options),
  );
  if (capture.repoPath !== undefined && capture.now !== undefined)
    await applyDefaultBranchEffects(
      capture.repoPath,
      {
        defaultBranch: result.defaultBranch,
        source: result.defaultBranchSource,
      },
      capture.observation,
      capture.now,
    );
  return result;
}

export function queryGitRemoteAtLocation(
  dispatcher: WorkerGitDispatcher,
  params: WorkerGitRemoteGetParams,
  options: CanopyQueryOptions,
  location: GitRemoteLocation,
): Promise<WorkerGitRemoteGetResult> {
  return remoteLocation.run(location, () =>
    dispatcher.query('worker.git.remote.get', params, options),
  );
}

export function legacyOriginUrl(
  { origin }: WorkerGitRemoteGetResult,
  location: GitRemoteLocation,
): string | null {
  if (origin.state === 'absent') return null;
  if (location.originUrl === undefined)
    throw new Error('The origin URL was not read in this context.');
  return location.originUrl;
}
