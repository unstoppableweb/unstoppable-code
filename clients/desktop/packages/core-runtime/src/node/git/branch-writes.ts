import type { WorkerGitBranchCreateResult } from '@canopy/protocol/canopy-core';
import { worktreeSourceFailure } from './head-state';
import {
  occupiedGitWorktreeBranches,
  parseGitWorktreeListPorcelain,
} from './branch-list';

export interface GitBranchWritePort {
  readonly signal?: AbortSignal;
  readTrackingConfig(this: void): Promise<string>;
  hasUncommittedChanges(this: void): Promise<boolean>;
  readWorktreeList(
    this: void,
  ): Promise<{ output: string; checkoutPath: string }>;
  localBranchExists(this: void, branch: string): Promise<boolean>;
  remoteBranchExists(this: void, branch: string): Promise<boolean>;
  fetchRemoteBranch(this: void, branch: string): Promise<void>;
  isValidBranchName(this: void, name: string): Promise<boolean>;
  listLocalBranchesUnder(this: void, name: string): Promise<string>;
  currentBranch(this: void): Promise<string>;
  readHeadRef(this: void): Promise<string | null>;
  checkout(
    this: void,
    branch: string,
    continuingCreation?: true,
  ): Promise<void>;
  resolveCatalogBranch(
    this: void,
    branch: string,
    remote: boolean,
  ): Promise<string | undefined>;
  checkoutNewBranch(
    this: void,
    name: string,
    startPoint: string,
  ): Promise<void>;
  createBranch(this: void, name: string, startPoint: string): Promise<void>;
  renameCurrentBranch(this: void, name: string): Promise<void>;
}

function trackingValues(config: readonly string[], key: string): string[] {
  const prefix = `${key}\n`;
  return config
    .filter((entry) => entry === key || entry.startsWith(prefix))
    .map((entry) => (entry === key ? 'true' : entry.slice(prefix.length)));
}

export class GitCheckoutCreationError extends Error {
  constructor(
    readonly branch: string,
    readonly branchExists: boolean | undefined,
    message: string,
    cause: unknown,
  ) {
    super(message);
    Object.assign(this, { cause });
  }
}

interface GitCreationReads {
  readHeadRef(): Promise<string | null>;
  branchExists(): Promise<boolean>;
  readBranchTip?(): Promise<string | undefined>;
  readSourceTip?(): Promise<string | undefined>;
  readTrackingConfig(): Promise<string>;
  worktreeExists?: () => Promise<boolean>;
}

export async function createAndVerifyGitCheckout(
  reads: GitCreationReads,
  input: {
    branch: string;
    expectedTip?: string;
    signal?: AbortSignal;
    create: () => Promise<void>;
    checkout?: () => Promise<void>;
  },
): Promise<WorkerGitBranchCreateResult> {
  const { branch, expectedTip, signal, create, checkout } = input;
  let checkoutStarted = expectedTip === undefined;
  let failure: { error: unknown } | undefined;
  if (signal?.aborted)
    throw new GitBranchWriteInterrupted(
      'cancelled',
      'The operation was cancelled.',
      signal.reason,
    );
  try {
    await create();
    if (checkout) {
      if ((await reads.readBranchTip?.()) !== expectedTip)
        throw new Error('Branch tip changed during setup.');
      if (!(await reads.readSourceTip?.()))
        throw new Error('The selected base ref disappeared during setup.');
      checkoutStarted = true;
      await checkout();
    }
  } catch (error) {
    failure = { error };
  }

  const checkPinnedTip = expectedTip !== undefined && !checkoutStarted;
  const [head, tip, config, worktree, source] = await Promise.allSettled([
    reads.readHeadRef(),
    checkPinnedTip ? reads.readBranchTip?.() : undefined,
    reads.readTrackingConfig(),
    reads.worktreeExists?.(),
    checkPinnedTip ? reads.readSourceTip?.() : undefined,
  ]);
  const fields =
    config.status === 'fulfilled' ? config.value.split('\0') : null;
  const remote = fields
    ? trackingValues(fields, `branch.${branch}.remote`)
    : [];
  const merge = fields ? trackingValues(fields, `branch.${branch}.merge`) : [];
  const upstream =
    remote.length && merge.length
      ? 'configured'
      : remote.length || merge.length
        ? 'partial'
        : 'unset';
  const complete =
    head.status === 'fulfilled' &&
    head.value === `refs/heads/${branch}` &&
    (!checkPinnedTip ||
      (tip.status === 'fulfilled' &&
        tip.value === expectedTip &&
        source.status === 'fulfilled' &&
        source.value !== undefined &&
        fields !== null)) &&
    worktree.status === 'fulfilled' &&
    (!reads.worktreeExists || worktree.value === true);
  if (complete && !failure) return { branch };
  if (complete && checkoutStarted && fields !== null) {
    return { branch, warning: { code: 'checkout-command-failed', upstream } };
  }

  const branchExists = await reads.branchExists().catch(() => undefined);
  if (
    failure &&
    (worktreeSourceFailure(failure.error) ||
      (expectedTip === undefined && branchExists === false))
  )
    throw failure.error;
  const headStatus =
    worktree.status === 'fulfilled' && worktree.value === false
      ? 'HEAD is unavailable.'
      : head.status === 'rejected'
        ? 'HEAD could not be checked.'
        : head.value === null
          ? 'HEAD is detached.'
          : `HEAD is on "${head.value.replace(/^refs\/heads\//, '')}".`;
  const branchStatus =
    branchExists === undefined
      ? 'Branch could not be checked.'
      : branchExists
        ? 'Branch exists.'
        : 'Branch does not exist.';
  const upstreamStatus =
    fields === null
      ? 'Upstream could not be checked.'
      : `Upstream is ${upstream}.`;
  const worktreeStatus =
    worktree.status === 'rejected'
      ? 'Worktree could not be checked.'
      : worktree.value === true
        ? 'Worktree exists.'
        : worktree.value === false
          ? 'Worktree does not exist.'
          : '';
  const message = [
    `Could not finish creating "${branch}".`,
    branchStatus,
    headStatus,
    upstreamStatus,
    worktreeStatus,
    checkPinnedTip && source.status === 'rejected'
      ? 'The selected base ref could not be checked.'
      : checkPinnedTip &&
          source.status === 'fulfilled' &&
          source.value === undefined
        ? 'The selected base ref disappeared during setup.'
        : '',
    checkPinnedTip &&
    tip.status === 'fulfilled' &&
    tip.value &&
    tip.value !== expectedTip
      ? 'Branch tip changed during setup.'
      : '',
  ]
    .filter(Boolean)
    .join(' ');
  throw new GitCheckoutCreationError(
    branch,
    branchExists,
    message,
    failure?.error,
  );
}

export const GIT_BRANCH_TRACKING_CONFIG_PATTERN =
  '^branch\\..*\\.(remote|merge)$';

export const GIT_EXACT_CATALOGUE_REF_ARGS = [
  '-c',
  'core.warnAmbiguousRefs=false',
] as const;

export interface GitBranchDeletePort {
  listCheckedOutBranches(this: void): Promise<ReadonlyMap<string, string>>;
  deleteBranch(this: void, branch: string, force: boolean): Promise<void>;
  deleteBranchRef(this: void, branch: string, tip: string): Promise<void>;
  branchTip?(this: void, branch: string): Promise<string | undefined>;
  forceDeleteBranchReporting?(
    this: void,
    branch: string,
    hashLength: number,
  ): Promise<string>;
  createBranchAt?(this: void, branch: string, commit: string): Promise<void>;
  protectedBranches?(this: void): Promise<ReadonlySet<string>>;
}

export type GitBranchWriteRefusalReason =
  | 'uncommitted-changes'
  | 'branch-occupied'
  | 'branch-not-found'
  | 'invalid-name'
  | 'invalid-start-point'
  | 'name-unavailable'
  | 'checked-out'
  | 'protected'
  | 'head-changed';

export class GitBranchWriteRefusal extends Error {
  public readonly reason: GitBranchWriteRefusalReason;
  public readonly publicMessage: string;

  public constructor(
    reason: GitBranchWriteRefusalReason,
    message: string,
    publicMessage: string = message,
  ) {
    super(message);
    this.reason = reason;
    this.publicMessage = publicMessage;
  }
}

export class GitBranchWriteInterrupted extends Error {
  public readonly reason: 'cancelled' | 'unavailable';
  public readonly hostCause: unknown;

  public constructor(
    reason: 'cancelled' | 'unavailable',
    message: string,
    hostCause?: unknown,
  ) {
    super(message);
    this.name = 'GitBranchWriteInterrupted';
    this.reason = reason;
    this.hostCause = hostCause;
  }
}

function rethrowInterrupted(error: unknown): void {
  if (error instanceof GitBranchWriteInterrupted) throw error;
}

export const GIT_BRANCH_HEAD_CHANGED_MESSAGE =
  'The branch changed since this was shown. Check the latest status and try again.';

export interface GitBranchWriteOptions {
  readonly expectedBranch?: string;
}

export function appendBranchSuffix(
  branchName: string,
  suffixNumber: number,
): string {
  const suffix = `-${suffixNumber}`;
  const maxBaseLength = Math.max(1, 100 - suffix.length);
  return `${branchName.slice(0, maxBaseLength)}${suffix}`;
}

export function parentBranchNames(branchName: string): string[] {
  const branchSegments = branchName.split('/').filter(Boolean);
  const names: string[] = [];
  let prefix = '';
  for (const segment of branchSegments.slice(0, -1)) {
    prefix = prefix.length > 0 ? `${prefix}/${segment}` : segment;
    names.push(prefix);
  }
  return names;
}

export interface GitBranchNameReads {
  localBranchExists(this: void, branch: string): Promise<boolean>;
  listLocalBranchesUnder(this: void, name: string): Promise<string>;
}

export async function hasGitBranchRefConflict(
  reads: GitBranchNameReads,
  branchName: string,
): Promise<boolean> {
  try {
    if ((await reads.listLocalBranchesUnder(branchName)).length > 0)
      return true;
  } catch (error) {
    rethrowInterrupted(error);
  }
  for (const parent of parentBranchNames(branchName))
    if (await reads.localBranchExists(parent)) return true;
  return false;
}

export async function isGitBranchNameFree(
  reads: GitBranchNameReads,
  branchName: string,
): Promise<boolean> {
  return (
    !(await reads.localBranchExists(branchName)) &&
    !(await hasGitBranchRefConflict(reads, branchName))
  );
}

export async function selectAvailableGitBranchName(
  reads: GitBranchNameReads,
  branchName: string,
): Promise<string> {
  if (await isGitBranchNameFree(reads, branchName)) return branchName;
  for (let index = 2; index <= 100; index++) {
    const candidate = appendBranchSuffix(branchName, index);
    if (await reads.localBranchExists(candidate)) continue;
    if (await hasGitBranchRefConflict(reads, candidate)) continue;
    return candidate;
  }
  return branchName;
}

async function occupiedBranches(
  port: GitBranchWritePort,
): Promise<ReadonlySet<string>> {
  try {
    const { output, checkoutPath } = await port.readWorktreeList();
    return occupiedGitWorktreeBranches(
      parseGitWorktreeListPorcelain(output),
      checkoutPath,
    );
  } catch (error) {
    rethrowInterrupted(error);
    return new Set<string>();
  }
}

async function assertExpectedHead(
  port: GitBranchWritePort,
  options: GitBranchWriteOptions,
): Promise<void> {
  if (
    options.expectedBranch !== undefined &&
    (await port.currentBranch()) !== options.expectedBranch
  )
    throw new GitBranchWriteRefusal(
      'head-changed',
      GIT_BRANCH_HEAD_CHANGED_MESSAGE,
    );
}

export async function checkoutGitBranch(
  port: GitBranchWritePort,
  branch: string,
  options: GitBranchWriteOptions & { readonly remote?: boolean } = {},
): Promise<void> {
  if (await port.hasUncommittedChanges())
    throw new GitBranchWriteRefusal(
      'uncommitted-changes',
      'Cannot switch branches with uncommitted changes',
    );
  if ((await occupiedBranches(port)).has(branch))
    throw new GitBranchWriteRefusal(
      'branch-occupied',
      `Branch "${branch}" is already checked out in another worktree`,
    );
  if (options.remote !== true && (await port.localBranchExists(branch))) {
    await port.checkout(branch);
    return;
  }
  const remote =
    options.remote !== false &&
    ((await port.remoteBranchExists(branch)) ||
      (await port.fetchRemoteBranch(branch).then(
        () => port.remoteBranchExists(branch),
        (error: unknown) => {
          rethrowInterrupted(error);
          return false;
        },
      )));
  if (remote) {
    await port.checkoutNewBranch(branch, `refs/remotes/origin/${branch}`);
    return;
  }
  throw new GitBranchWriteRefusal(
    'branch-not-found',
    `Branch "${branch}" was not found`,
  );
}

export async function createGitBranch(
  port: GitBranchWritePort,
  name: string,
  startPoint: string,
  options: GitBranchWriteOptions & {
    readonly baseBranch?: { readonly branch: string; readonly remote: boolean };
  } = {},
): Promise<WorkerGitBranchCreateResult> {
  if (await port.hasUncommittedChanges())
    throw new GitBranchWriteRefusal(
      'uncommitted-changes',
      'Cannot create a branch with uncommitted changes',
    );
  if (!(await port.isValidBranchName(name)))
    throw new GitBranchWriteRefusal(
      'invalid-name',
      `Invalid branch name: "${name}"`,
    );
  const resolved = await selectAvailableGitBranchName(port, name);
  const reads = {
    readHeadRef: port.readHeadRef,
    branchExists: (): Promise<boolean> => port.localBranchExists(resolved),
    readTrackingConfig: port.readTrackingConfig,
  };
  const base = options.baseBranch;
  if (!base) {
    let ref = startPoint;
    if (!ref.startsWith('refs/')) {
      if (await port.localBranchExists(ref)) {
        ref = `refs/heads/${ref}`;
      } else if (ref.startsWith('origin/')) {
        const remoteName = ref.slice('origin/'.length);
        if (await port.remoteBranchExists(remoteName))
          ref = `refs/remotes/origin/${remoteName}`;
      }
    }
    return createAndVerifyGitCheckout(reads, {
      branch: resolved,
      signal: port.signal,
      create: () => port.checkoutNewBranch(resolved, ref),
    });
  }
  const ref = base.remote
    ? `refs/remotes/origin/${base.branch}`
    : `refs/heads/${base.branch}`;
  const tip = await port.resolveCatalogBranch(base.branch, base.remote);
  if (!tip || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip))
    throw new GitBranchWriteRefusal(
      'invalid-start-point',
      'Invalid base branch',
    );
  return createAndVerifyGitCheckout(
    {
      ...reads,
      readBranchTip: () => port.resolveCatalogBranch(resolved, false),
      readSourceTip: () => port.resolveCatalogBranch(base.branch, base.remote),
    },
    {
      branch: resolved,
      expectedTip: tip,
      signal: port.signal,
      create: () => port.createBranch(resolved, ref),
      checkout: () => port.checkout(resolved, true),
    },
  );
}

export function gitBranchCreateRequest(
  name: string,
  startPoint: {
    readonly branch: string;
    readonly remote: boolean;
    readonly source?: 'catalog';
  },
): { name: string; startPoint: string } {
  if (!name || name.startsWith('-'))
    throw new GitBranchWriteRefusal('invalid-name', 'Invalid new branch name');
  const base = startPoint.branch;
  if (!base || base.startsWith('-'))
    throw new GitBranchWriteRefusal(
      'invalid-start-point',
      'Invalid base branch',
    );
  return {
    name,
    startPoint: startPoint.remote ? `refs/remotes/origin/${base}` : base,
  };
}

export async function renameGitBranch(
  port: GitBranchWritePort,
  name: string,
  options: GitBranchWriteOptions = {},
): Promise<void> {
  if (!(await port.isValidBranchName(name)))
    throw new GitBranchWriteRefusal(
      'invalid-name',
      `Invalid branch name: "${name}"`,
    );
  if (!(await isGitBranchNameFree(port, name)))
    throw new GitBranchWriteRefusal(
      'name-unavailable',
      `Branch name "${name}" is already in use`,
    );
  await assertExpectedHead(port, options);
  await port.renameCurrentBranch(name);
}

export function parseGitCheckedOutBranches(
  output: string,
): Map<string, string> {
  const result = new Map<string, string>();
  let currentPath: string | null = null;
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length).trim();
      continue;
    }
    if (line.startsWith('branch refs/heads/') && currentPath)
      result.set(
        line.slice('branch refs/heads/'.length).replace(/\r$/, ''),
        currentPath,
      );
  }
  return result;
}

export type GitBranchDeletion =
  | { readonly kind: 'merged' }
  | { readonly kind: 'force' }
  | { readonly kind: 'tip'; readonly tip: string }
  | { readonly kind: 'forceAtTip'; readonly tip: string };

export async function deleteGitBranch(
  port: GitBranchDeletePort,
  branch: string,
  deletion: GitBranchDeletion,
): Promise<void> {
  gitBranchDeleteName(branch);
  const checkedOutPath = (await port.listCheckedOutBranches()).get(branch);
  if (checkedOutPath)
    throw new GitBranchWriteRefusal(
      'checked-out',
      `Cannot delete branch "${branch}" because it is checked out at ${checkedOutPath}`,
      `Branch "${branch}" is checked out in a worktree.`,
    );
  if ((await port.protectedBranches?.())?.has(branch))
    throw new GitBranchWriteRefusal(
      'protected',
      `Branch "${branch}" is the default branch or a worktree's base branch.`,
    );
  if (deletion.kind === 'tip') {
    await port.deleteBranchRef(branch, deletion.tip);
    return;
  }
  if (deletion.kind === 'forceAtTip') {
    await deleteGitBranchAtTip(port, branch, deletion.tip);
    return;
  }
  await port.deleteBranch(branch, deletion.kind === 'force');
}

export function parseGitDeletedBranch(
  output: string,
  branch: string,
  hashLength: number,
): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const prefix = `Deleted branch ${branch} (was `;
    if (!line.startsWith(prefix) || !line.endsWith(').')) continue;
    const id = line.slice(prefix.length, -').'.length);
    if (id.length === hashLength && /^[0-9a-f]+$/.test(id)) return id;
  }
  return undefined;
}

async function deleteGitBranchAtTip(
  port: GitBranchDeletePort,
  branch: string,
  tip: string,
): Promise<void> {
  const { branchTip, forceDeleteBranchReporting, createBranchAt } = port;
  if (
    branchTip === undefined ||
    forceDeleteBranchReporting === undefined ||
    createBranchAt === undefined ||
    (await branchTip(branch)) !== tip
  )
    throw new GitBranchWriteRefusal(
      'head-changed',
      `Branch "${branch}" no longer points at ${tip}.`,
      GIT_BRANCH_HEAD_CHANGED_MESSAGE,
    );
  const deleted = parseGitDeletedBranch(
    await forceDeleteBranchReporting(branch, tip.length),
    branch,
    tip.length,
  );
  if (deleted === tip) return;
  const restoreAt = deleted ?? tip;
  try {
    await createBranchAt(branch, restoreAt);
  } catch {
    const message = `Branch "${branch}" was deleted at ${restoreAt} and could not be recreated; its commit is ${restoreAt}.`;
    throw new GitBranchWriteRefusal('head-changed', message, message);
  }
  const message =
    deleted === undefined
      ? `Branch "${branch}" was deleted, but Git didn't name the commit it deleted, so it was recreated at ${tip}.`
      : `Branch "${branch}" moved to ${deleted} before it was deleted, so it was recreated there.`;
  throw new GitBranchWriteRefusal('head-changed', message, message);
}

export function gitBranchDeleteName(branch: string): string {
  if (
    !branch ||
    branch.startsWith('-') ||
    branch.includes('\0') ||
    branch.includes('@{')
  )
    throw new GitBranchWriteRefusal('invalid-name', 'Invalid branch name');
  return branch;
}
