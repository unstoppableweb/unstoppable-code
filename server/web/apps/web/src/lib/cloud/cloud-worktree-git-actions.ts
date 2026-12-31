import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreGitOperation } from '@/lib/agentic-core/types';
import {
  openGitHubUserClient,
  type GitHubUserClient,
} from '@/lib/github/user-client';
import {
  getUserCommitIdentity,
  getUserRepositoryAccess,
} from '@/lib/github/user-repositories';
import {
  fallbackCommitMessage,
  generateCommitMessage,
  type CommitMessageFile,
} from './cloud-commit-message';
import {
  CloudPullRequestError,
  refuseCloudPastDeadline,
  type CloudPullRequestErrorCode,
} from './cloud-pull-request-errors';
import { toCloudPullRequestGitHubError } from './cloud-pull-requests';
import { CLOUD_GIT_MESSAGE_MAX_CHARS } from './cloud-pull-request-schemas';
import type { CloudPullRequestTarget } from './cloud-pull-request-target';
import type { CoreGitPushRejectionReason } from './core-wire';

export type CloudGitActionKind = 'commit' | 'push' | 'pull';

export interface CloudGitActionInput {
  readonly idempotencyKey: string;
  readonly expectedBranch: string;
  readonly expectedHeadSha: string;
  readonly message?: string;
  readonly operationId?: string;
  readonly allowActiveTurn?: true;
  readonly skipSample?: true;
  readonly deadlineAt?: number;
}

export type CloudGitActionResult =
  | { readonly status: 'succeeded'; readonly headSha: string | null }
  | { readonly status: 'pending'; readonly operationId: string };

export type CloudGitOperationResult = CloudGitActionResult & {
  readonly operationId: string;
};

export type CloudGitOperationReceipt = Pick<
  CoreGitOperation,
  'id' | 'type' | 'status' | 'result' | 'error'
>;

interface MutationQuery {
  readonly wake: boolean;
  readonly waitMs: number;
}

export interface CloudGitActionCore extends Pick<
  CoreFacade,
  'getSessionGitStatus' | 'getSessionGitChanges'
> {
  postSessionGitFetch(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: { readonly repoId: string },
    query: MutationQuery,
  ): Promise<CloudGitOperationReceipt>;
  postSessionGitCommit(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: {
      readonly repoId: string;
      readonly expectedHeadSha: string;
      readonly expectedBranch: string;
      readonly message: string;
      readonly all: true;
      readonly author: { readonly name: string; readonly email: string };
      readonly allowActiveTurn?: true;
    },
    query: MutationQuery,
  ): Promise<CloudGitOperationReceipt>;
  postSessionGitPush(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: {
      readonly repoId: string;
      readonly expectedHeadSha: string;
      readonly expectedBranch: string;
      readonly allowActiveTurn?: true;
    },
    query: MutationQuery,
  ): Promise<CloudGitOperationReceipt>;
  postSessionGitPull(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: {
      readonly repoId: string;
      readonly expectedHeadSha: string;
      readonly expectedBranch: string;
      readonly allowActiveTurn?: true;
    },
    query: MutationQuery,
  ): Promise<CloudGitOperationReceipt>;
  getSessionGitOperation(
    accountId: string,
    sessionId: string,
    operationId: string,
    query: { key: 'cloud'; repoId?: string },
  ): Promise<CloudGitOperationReceipt>;
}

export interface CloudGitActionDeps {
  readonly core: CloudGitActionCore;
  readonly openGitHub: (userId: number) => Promise<GitHubUserClient>;
  readonly generateCommitMessage: (
    files: readonly CommitMessageFile[],
  ) => Promise<string>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

const CORE_WAIT_MS = 20_000;
const POLL_BUDGET_MS = 15_000;
const POLL_INTERVAL_MS = 1_000;
const READ_LEASE_RETRY_MAX_MS = 2_000;

const SETTLED = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT']);

const BUSY_CODES = new Set([
  'SANDBOX_LEASE_CONFLICT',
  'WORKSPACE_VM_BUSY',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
]);
const NOT_READY_CODES = new Set([
  'SANDBOX_NOT_READY',
  'SANDBOX_NOT_READY_FOR_GIT_OPERATION',
  'SANDBOX_RECOVERY_NEEDED',
  'SANDBOX_STOPPING',
  'SANDBOX_MATERIALIZATION_FAILED',
  'GIT_REPOSITORY_NOT_READY',
  'GIT_CHECKOUT_MISSING',
]);
const STALE_OPERATION_CODES = new Set([
  'GIT_HEAD_MISMATCH',
  'GIT_BRANCH_MISMATCH',
  'GIT_HEAD_DETACHED',
  'GIT_PULL_NOT_FAST_FORWARD',
  'GIT_UPSTREAM_GONE',
  'GIT_NO_UPSTREAM',
]);

function leaseConflictHint(
  error: CoreApiError,
  key: 'blockingLeaseMode' | 'retryAfterMs',
): unknown {
  const { metadata } = error;
  return error.code === 'SANDBOX_LEASE_CONFLICT' &&
    typeof metadata === 'object' &&
    metadata !== null
    ? Reflect.get(metadata, key)
    : undefined;
}

function coreRefusal(error: CoreApiError): CloudPullRequestError {
  const code = error.code ?? '';
  const blocker = leaseConflictHint(error, 'blockingLeaseMode');
  let mapped: CloudPullRequestErrorCode = 'git-failed';
  if (error.status === 503) mapped = 'git-network-unavailable';
  else if (blocker === 'HARNESS_TURN' || blocker === 'SHARED')
    mapped = 'git-busy';
  else if (code === 'SANDBOX_GITHUB_AUTH_CONFLICT')
    mapped = 'github-auth-pending';
  else if (BUSY_CODES.has(code)) mapped = 'worktree-busy';
  else if (NOT_READY_CODES.has(code)) mapped = 'repository-not-ready';
  else if (code === 'IDEMPOTENCY_KEY_REUSED' || error.status === 400)
    mapped = 'invalid-request';
  return new CloudPullRequestError(mapped, { cause: error });
}

const PUSH_REJECTIONS: Readonly<
  Record<CoreGitPushRejectionReason, CloudPullRequestErrorCode>
> = {
  non_fast_forward: 'stale-state',
  workflow_permission: 'push-rejected-workflow',
  protected_branch: 'push-rejected-protected-branch',
  hook_declined: 'push-rejected',
  auth: 'github-forbidden',
  unknown: 'push-rejected',
};

function failedOperation(
  error: CloudGitOperationReceipt['error'],
): CloudPullRequestError {
  const code = error?.code ?? '';
  if (code === 'GIT_PUSH_REJECTED') {
    const reason = error?.details.reason;
    return new CloudPullRequestError(
      reason === undefined ? 'push-rejected' : PUSH_REJECTIONS[reason],
    );
  }
  if (code === 'GIT_OPERATION_CANCELLED')
    return new CloudPullRequestError('cancelled');
  if (code === 'GIT_NOTHING_TO_COMMIT')
    return new CloudPullRequestError('nothing-to-commit');
  if (STALE_OPERATION_CODES.has(code))
    return new CloudPullRequestError('stale-state');
  if (code === 'SANDBOX_GITHUB_AUTH_CONFLICT')
    return new CloudPullRequestError('github-auth-pending');
  if (BUSY_CODES.has(code)) return new CloudPullRequestError('worktree-busy');
  if (NOT_READY_CODES.has(code))
    return new CloudPullRequestError('repository-not-ready');
  if (code === 'GIT_CREDENTIALS_UNAVAILABLE')
    return new CloudPullRequestError('github-forbidden');
  return new CloudPullRequestError('git-failed');
}

async function postGitMutation(
  key: string,
  postOnce: (key: string) => Promise<CloudGitOperationReceipt>,
  deps: CloudGitActionDeps,
  deadlineAt?: number,
): Promise<CloudGitOperationReceipt> {
  const post = (attempt: string): Promise<CloudGitOperationReceipt> => {
    refuseCloudPastDeadline(deadlineAt, deps.now());
    return postOnce(attempt);
  };
  const retryKey = `${key}:retry`;
  let receipt: CloudGitOperationReceipt;
  try {
    receipt = await post(key);
  } catch (error) {
    if (
      !(error instanceof CoreApiError) ||
      leaseConflictHint(error, 'blockingLeaseMode') !== 'READONLY'
    ) {
      throw error;
    }
    const hint = leaseConflictHint(error, 'retryAfterMs');
    await deps.sleep(
      typeof hint === 'number' && Number.isFinite(hint) && hint >= 0
        ? Math.min(hint, READ_LEASE_RETRY_MAX_MS)
        : READ_LEASE_RETRY_MAX_MS,
    );
    return post(retryKey);
  }
  return receipt.status === 'FAILED' &&
    receipt.error?.code === 'SANDBOX_LEASE_CONFLICT'
    ? post(retryKey)
    : receipt;
}

async function sample(
  target: CloudPullRequestTarget,
  deps: CloudGitActionDeps,
): Promise<{ branch: string | null; headSha: string | null } | null> {
  try {
    const status = await deps.core.getSessionGitStatus(
      target.coreAccountId,
      target.coreSessionId,
      { key: 'cloud', wake: false, repoId: target.repository.coreRepoId },
    );
    const entry = status.repositories.find(
      (repository) => repository.repoId === target.repository.coreRepoId,
    );
    return entry?.state === 'OK'
      ? { branch: entry.branch, headSha: entry.headSha }
      : null;
  } catch {
    return null;
  }
}

async function uncommittedFiles(
  target: CloudPullRequestTarget,
  deps: CloudGitActionDeps,
): Promise<CommitMessageFile[]> {
  try {
    const changes = await deps.core.getSessionGitChanges(
      target.coreAccountId,
      target.coreSessionId,
      {
        key: 'cloud',
        wake: false,
        repoId: target.repository.coreRepoId,
        scope: 'uncommitted',
      },
    );
    return changes.files.map((file) => ({
      path: file.filePath,
      status: file.status,
    }));
  } catch {
    return [];
  }
}

export async function commitMessage(
  target: CloudPullRequestTarget,
  input: Pick<CloudGitActionInput, 'message'>,
  deps: CloudGitActionDeps = defaultCloudGitActionDeps(),
): Promise<string> {
  const typed = input.message?.trim() ?? '';
  if (typed !== '') return typed.slice(0, CLOUD_GIT_MESSAGE_MAX_CHARS);
  const files = await uncommittedFiles(target, deps);
  return files.length === 0
    ? fallbackCommitMessage(files)
    : deps.generateCommitMessage(files);
}

async function readOperation(
  target: CloudPullRequestTarget,
  operationId: string,
  deps: CloudGitActionDeps,
): Promise<CloudGitOperationReceipt> {
  try {
    return await deps.core.getSessionGitOperation(
      target.coreAccountId,
      target.coreSessionId,
      operationId,
      { key: 'cloud', repoId: target.repository.coreRepoId },
    );
  } catch (error) {
    if (error instanceof CoreApiError) throw coreRefusal(error);
    throw error;
  }
}

async function settle(
  target: CloudPullRequestTarget,
  receipt: CloudGitOperationReceipt,
  deps: CloudGitActionDeps,
  expectedType?: 'FETCH',
): Promise<CloudGitOperationResult> {
  let current = receipt;
  const verifyType = (): void => {
    if (expectedType !== undefined && current.type !== expectedType) {
      throw new CloudPullRequestError('invalid-request');
    }
  };
  verifyType();
  const deadline = deps.now() + POLL_BUDGET_MS;
  while (!SETTLED.has(current.status)) {
    if (deps.now() >= deadline) {
      return { status: 'pending', operationId: current.id };
    }
    await deps.sleep(POLL_INTERVAL_MS);
    current = await readOperation(target, current.id, deps);
    verifyType();
  }
  if (current.status === 'SUCCEEDED') {
    const result = current.result;
    return {
      status: 'succeeded',
      headSha: result !== null && 'headSha' in result ? result.headSha : null,
      operationId: current.id,
    };
  }
  if (current.status === 'CANCELLED') {
    throw new CloudPullRequestError('cancelled');
  }
  throw failedOperation(current.error);
}

async function requireAccess(
  kind: 'push' | 'pull',
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
): Promise<void> {
  const grant = await getUserRepositoryAccess(client, {
    owner: target.repository.owner,
    repo: target.repository.name,
  });
  if (grant.id !== null && grant.id !== target.repository.githubRepositoryId) {
    throw new CloudPullRequestError('stale-state');
  }
  const allowed =
    kind === 'push' ? grant.access === 'write' : grant.access !== 'none';
  if (!allowed) throw new CloudPullRequestError('github-forbidden');
}

export interface CloudGitFetchInput {
  readonly idempotencyKey: string;
  readonly operationId?: string;
}

export type CloudGitFetchResult = CloudGitActionResult & {
  readonly operationId: string;
};

export async function runCloudGitFetch(
  target: CloudPullRequestTarget,
  input: CloudGitFetchInput,
  deps: CloudGitActionDeps = defaultCloudGitActionDeps(),
): Promise<CloudGitFetchResult> {
  if (input.operationId !== undefined) {
    const receipt = await readOperation(target, input.operationId, deps);
    return {
      ...(await settle(target, receipt, deps, 'FETCH')),
      operationId: receipt.id,
    };
  }
  let receipt: CloudGitOperationReceipt;
  try {
    try {
      await requireAccess('pull', target, await deps.openGitHub(target.userId));
    } catch (error) {
      throw toCloudPullRequestGitHubError(error);
    }
    receipt = await postGitMutation(
      `pr-fetch:${input.idempotencyKey}`,
      (key) =>
        deps.core.postSessionGitFetch(
          target.coreAccountId,
          target.coreSessionId,
          key,
          { repoId: target.repository.coreRepoId },
          { wake: false, waitMs: CORE_WAIT_MS },
        ),
      deps,
    );
  } catch (error) {
    if (error instanceof CoreApiError) throw coreRefusal(error);
    throw error;
  }
  return {
    ...(await settle(target, receipt, deps, 'FETCH')),
    operationId: receipt.id,
  };
}

export async function runCloudGitAction(
  kind: CloudGitActionKind,
  target: CloudPullRequestTarget,
  input: CloudGitActionInput,
  deps: CloudGitActionDeps = defaultCloudGitActionDeps(),
): Promise<CloudGitOperationResult> {
  if (input.operationId !== undefined) {
    return settle(
      target,
      await readOperation(target, input.operationId, deps),
      deps,
    );
  }
  const sampled = input.skipSample ? null : await sample(target, deps);
  if (
    sampled !== null &&
    (sampled.branch !== input.expectedBranch ||
      sampled.headSha !== input.expectedHeadSha)
  ) {
    throw new CloudPullRequestError('stale-state');
  }

  const key = `pr-${kind}:${input.idempotencyKey}`;
  const query = { wake: true, waitMs: CORE_WAIT_MS };
  const { coreAccountId: account, coreSessionId: session } = target;
  const repoId = target.repository.coreRepoId;

  let receipt: CloudGitOperationReceipt;
  try {
    let author: { name: string; email: string } | null = null;
    try {
      const client = await deps.openGitHub(target.userId);
      if (kind === 'commit') author = await getUserCommitIdentity(client);
      else await requireAccess(kind, target, client);
    } catch (error) {
      throw toCloudPullRequestGitHubError(error);
    }
    if (kind === 'commit' && author !== null) {
      const message = await commitMessage(target, input, deps);
      const commitAuthor = author;
      receipt = await postGitMutation(
        key,
        (attempt) =>
          deps.core.postSessionGitCommit(
            account,
            session,
            attempt,
            {
              repoId,
              expectedHeadSha: input.expectedHeadSha,
              expectedBranch: input.expectedBranch,
              message,
              all: true,
              author: commitAuthor,
              allowActiveTurn: input.allowActiveTurn,
            },
            query,
          ),
        deps,
        input.deadlineAt,
      );
    } else {
      const body = {
        repoId,
        expectedHeadSha: input.expectedHeadSha,
        expectedBranch: input.expectedBranch,
        allowActiveTurn: input.allowActiveTurn,
      };
      receipt = await postGitMutation(
        key,
        (attempt) =>
          kind === 'push'
            ? deps.core.postSessionGitPush(
                account,
                session,
                attempt,
                body,
                query,
              )
            : deps.core.postSessionGitPull(
                account,
                session,
                attempt,
                body,
                query,
              ),
        deps,
        input.deadlineAt,
      );
    }
  } catch (error) {
    if (error instanceof CoreApiError) throw coreRefusal(error);
    throw error;
  }
  return settle(target, receipt, deps);
}

export type CloudGitOperationState =
  | { readonly status: 'running' | 'cancelled' }
  | { readonly status: 'succeeded'; readonly headSha?: string }
  | { readonly status: 'failed'; readonly error: CloudPullRequestError };

export async function readCloudGitOperation(
  target: CloudPullRequestTarget,
  operationId: string,
  deps: CloudGitActionDeps = defaultCloudGitActionDeps(),
): Promise<CloudGitOperationState> {
  const receipt = await readOperation(target, operationId, deps);
  if (!SETTLED.has(receipt.status)) return { status: 'running' };
  if (receipt.status === 'SUCCEEDED') {
    const headSha =
      receipt.result !== null && 'headSha' in receipt.result
        ? receipt.result.headSha
        : null;
    return headSha === null
      ? { status: 'succeeded' }
      : { status: 'succeeded', headSha };
  }
  const error =
    receipt.status === 'CANCELLED'
      ? new CloudPullRequestError('cancelled')
      : failedOperation(receipt.error);
  return error.code === 'cancelled'
    ? { status: 'cancelled' }
    : { status: 'failed', error };
}

export function defaultCloudGitActionDeps(): CloudGitActionDeps {
  return {
    get core(): CloudGitActionCore {
      return getCoreFacade();
    },
    openGitHub: async (userId) => (await openGitHubUserClient(userId)).client,
    generateCommitMessage: (files) => generateCommitMessage(files),
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }),
    now: Date.now,
  };
}

export interface CloudGitCancelDeps {
  readonly core: {
    getSessionGitOperation(
      accountId: string,
      sessionId: string,
      operationId: string,
      query: { key: 'cloud'; repoId?: string },
    ): Promise<Pick<CoreGitOperation, 'id' | 'sandboxId' | 'status'>>;
    cancelSandboxCommand(
      accountId: string,
      sandboxId: string,
      commandId: string,
    ): Promise<void>;
  };
}

export async function cancelCloudGitOperation(
  target: CloudPullRequestTarget,
  operationId: string,
  deps: CloudGitCancelDeps = { core: getCoreFacade() },
): Promise<void> {
  try {
    const operation = await deps.core.getSessionGitOperation(
      target.coreAccountId,
      target.coreSessionId,
      operationId,
      { key: 'cloud', repoId: target.repository.coreRepoId },
    );
    if (SETTLED.has(operation.status)) return;
    await deps.core.cancelSandboxCommand(
      target.coreAccountId,
      operation.sandboxId,
      operation.id,
    );
  } catch (error) {
    if (error instanceof CoreApiError) throw coreRefusal(error);
    throw error;
  }
}
