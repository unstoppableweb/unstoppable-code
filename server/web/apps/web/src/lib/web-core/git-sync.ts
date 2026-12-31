import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS,
  WorkerGitCheckoutScopeSchema,
  WorkerGitCommitResultSchema,
  WorkerGitObjectIdSchema,
  type CanopyErrorPayload,
  type OperationStatus,
  type WorkerGitCheckoutScope,
  type WorkerGitCommitParams,
  type WorkerGitCommitResult,
  type WorkerGitFetchParams,
  type WorkerGitFetchResult,
  type WorkerGitOperationHandle,
  type WorkerGitPullParams,
  type WorkerGitPullResult,
  type WorkerGitPushParams,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_PULL_REQUEST_DEADLINE_PASSED,
  CloudPullRequestError,
} from '@/lib/cloud/cloud-pull-request-errors';
import type { CloudPullRequestTarget } from '@/lib/cloud/cloud-pull-request-target';
import { CLOUD_GIT_MESSAGE_MAX_CHARS } from '@/lib/cloud/cloud-pull-request-schemas';
import type {
  CloudGitActionInput,
  CloudGitActionResult,
  CloudGitFetchInput,
  CloudGitOperationResult,
  CloudGitOperationState,
} from '@/lib/cloud/cloud-worktree-git-actions';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import type { withIdempotency } from '@/lib/web-core/idempotency';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  WEB_CORE_KEYED_META,
  WebCoreError,
  type WebCoreKeyed,
} from '@/lib/web-core/operations';

export const WEB_CORE_GIT_OPERATION_KINDS = [
  'worker.git.pull',
  'worker.git.fetch',
  'worker.git.commit',
  'worker.git.push',
] as const;

export type WebCoreGitOperationKind =
  (typeof WEB_CORE_GIT_OPERATION_KINDS)[number];

type Namespace = WebCoreGitOperationKind;

export interface WebCoreGitSyncDeps {
  readonly resolveTarget: (
    userId: number,
    scope: WorkerGitCheckoutScope,
  ) => Promise<CloudPullRequestTarget>;
  readonly sample: (target: CloudPullRequestTarget) => Promise<{
    readonly branch: string | null;
    readonly headSha: string | null;
  } | null>;
  readonly headBranch: (target: CloudPullRequestTarget) => Promise<string>;
  readonly remoteHead: (
    target: CloudPullRequestTarget,
    branch: string,
  ) => Promise<string | null>;
  readonly pull: (
    target: CloudPullRequestTarget,
    input: CloudGitActionInput,
  ) => Promise<CloudGitActionResult>;
  readonly fetch: (
    target: CloudPullRequestTarget,
    input: CloudGitFetchInput,
  ) => Promise<CloudGitActionResult>;
  readonly commit: (
    target: CloudPullRequestTarget,
    input: CloudGitActionInput,
  ) => Promise<CloudGitOperationResult>;
  readonly commitMessage: (target: CloudPullRequestTarget) => Promise<string>;
  readonly push: (
    target: CloudPullRequestTarget,
    input: CloudGitActionInput,
  ) => Promise<CloudGitOperationResult>;
  readonly withIdempotency: typeof withIdempotency;
}

export interface WebCoreGitOperationDeps {
  readonly resolveTarget: WebCoreGitSyncDeps['resolveTarget'];
  readonly read: (
    target: CloudPullRequestTarget,
    operationId: string,
  ) => Promise<CloudGitOperationState>;
  readonly cancel: (
    target: CloudPullRequestTarget,
    operationId: string,
  ) => Promise<void>;
}

const actions = () => import('@/lib/cloud/cloud-worktree-git-actions');

const resolveTarget: WebCoreGitSyncDeps['resolveTarget'] = async (
  userId,
  scope,
) =>
  (
    await import('@/lib/cloud/cloud-pull-request-target')
  ).resolveCloudPullRequestWorktreeTarget(userId, scope.worktreeId, {
    workspaceId: scope.workspaceId,
    ...(scope.repoId === undefined ? {} : { repoId: scope.repoId }),
  });

const DEFAULT_DEPS: WebCoreGitSyncDeps = {
  resolveTarget,
  sample: async (target) => {
    const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
    try {
      const status = await getCoreFacade().getSessionGitStatus(
        target.coreAccountId,
        target.coreSessionId,
        { key: 'cloud', wake: true, repoId: target.repository.coreRepoId },
      );
      const entry = status.repositories.find(
        (row) => row.repoId === target.repository.coreRepoId,
      );
      return entry?.state === 'OK'
        ? { branch: entry.branch, headSha: entry.headSha }
        : null;
    } catch {
      return null;
    }
  },
  headBranch: async (target) =>
    (
      await import('@/lib/cloud/cloud-pull-requests')
    ).readCloudPullRequestBranch(target),
  remoteHead: async (target, branch) => {
    const [{ openGitHubUserClient }, { getBranchHead }, cloud] =
      await Promise.all([
        import('@/lib/github/user-client'),
        import('@/lib/github/user-pull-requests'),
        import('@/lib/cloud/cloud-pull-requests'),
      ]);
    try {
      const { client } = await openGitHubUserClient(target.userId);
      return await getBranchHead(client, {
        owner: target.repository.owner,
        repo: target.repository.name,
        branch,
      });
    } catch (error) {
      throw cloud.toCloudPullRequestGitHubError(error);
    }
  },
  pull: async (target, input) =>
    (await actions()).runCloudGitAction('pull', target, input),
  fetch: async (target, input) =>
    (await actions()).runCloudGitFetch(target, input),
  commit: async (target, input) =>
    (await actions()).runCloudGitAction('commit', target, input),
  commitMessage: async (target) => (await actions()).commitMessage(target, {}),
  push: async (target, input) =>
    (await actions()).runCloudGitAction('push', target, input),
  withIdempotency: async (session, operation, key, params, run) =>
    (await import('@/lib/web-core/idempotency')).withIdempotency(
      session,
      operation,
      key,
      params,
      run,
    ),
};

export const DEFAULT_GIT_OPERATION_DEPS: WebCoreGitOperationDeps = {
  resolveTarget,
  read: async (target, operationId) =>
    (await actions()).readCloudGitOperation(target, operationId),
  cancel: async (target, operationId) =>
    (await actions()).cancelCloudGitOperation(target, operationId),
};

export const WEB_CORE_GIT_RECORD_SCHEMA = WorkerGitCommitResultSchema.extend({
  scope: WorkerGitCheckoutScopeSchema,
  binding: z.strictObject({
    coreSessionId: z.string().min(1),
    coreRepoId: z.string().min(1),
  }),
});

const WRITTEN_MESSAGE_SCHEMA = z.strictObject({ message: z.string() });

export function webCoreGitFailure(
  namespace: Namespace,
  error: CloudPullRequestError,
): CanopyErrorPayload {
  const payload = webCoreGitFailureKind(namespace, error);
  return {
    ...payload,
    details: {
      ...(payload.details === undefined ? {} : { reason: error.code }),
      cloudCode: error.code,
      ...(error.retryAt === null
        ? {}
        : { retryAt: error.retryAt.toISOString() }),
    },
  };
}

function webCoreGitFailureKind(
  namespace: Namespace,
  error: CloudPullRequestError,
): CanopyErrorPayload {
  const refresh = {
    kind: 'after_refresh',
    resource: namespace,
    ...(error.retryAt === null
      ? {}
      : { delayMs: Math.max(0, error.retryAt.getTime() - Date.now()) }),
  } as const;
  switch (error.code) {
    case 'not-found':
    case 'repository-required':
      return {
        kind: 'invalid_argument',
        code: `${namespace}.invalidScope`,
        message: 'The scope names no repository of your worktrees.',
        retry: { kind: 'never' },
      };
    case 'stale-state':
      return {
        kind: 'conflict',
        ...(namespace === 'worker.git.fetch'
          ? {}
          : { code: `${namespace}.headChanged` }),
        message: 'The checkout or its repository changed.',
        retry: refresh,
      };
    case 'nothing-to-commit':
      if (namespace !== 'worker.git.commit') break;
      return {
        kind: 'failed_precondition',
        code: 'worker.git.commit.nothingToCommit',
        message: 'There are no changes to commit.',
        retry: refresh,
      };
    case 'push-rejected':
    case 'push-rejected-workflow':
    case 'push-rejected-protected-branch':
      if (namespace !== 'worker.git.push') break;
      return {
        kind: 'failed_precondition',
        code: 'worker.git.push.rejected',
        message: 'The remote rejected the push; the commits are kept.',
        details: { reason: error.code },
        retry: refresh,
      };
    case 'cancelled':
      if (error.cause === CLOUD_PULL_REQUEST_DEADLINE_PASSED)
        return {
          kind: 'deadline_exceeded',
          message: 'The request deadline passed before the Git action started.',
          retry: { kind: 'same_idempotency_key' },
        };
      return {
        kind: 'cancelled',
        message: 'The Git action was cancelled.',
        retry: { kind: 'never' },
      };
    case 'invalid-request':
      return {
        kind: 'invalid_argument',
        message: 'The Git action was refused.',
        retry: { kind: 'never' },
      };
    case 'github-rate-limited':
      return {
        kind: 'resource_exhausted',
        message: 'GitHub rate limited the request.',
        retry: refresh,
      };
    case 'git-failed':
    case 'git-network-unavailable':
    case 'github-unavailable':
      return {
        kind: 'unavailable',
        message: 'The Git action could not finish.',
        details: { reason: error.code },
        retry: refresh,
      };
    default:
      break;
  }
  return {
    kind: 'failed_precondition',
    message: 'The worktree cannot run this Git action now.',
    details: { reason: error.code },
    retry: refresh,
  };
}

async function guarded<T>(
  namespace: Namespace,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CloudPullRequestError)
      throw new WebCoreError(webCoreGitFailure(namespace, error));
    throw error;
  }
}

function unserved(
  session: WebCoreSession,
  scope: WorkerGitCheckoutScope,
): WebCoreError | null {
  return unservedScope(
    session,
    scope,
    ['workspaceId', 'worktreeId', 'repoId'],
    ['workspaceId', 'worktreeId'],
  );
}

const FULL_SHA = /^[0-9a-f]{40}$/;

function deadline(params: WebCoreKeyed<object>): { deadlineAt?: number } {
  const { deadlineAt } = params._meta;
  return deadlineAt === undefined ? {} : { deadlineAt: Date.parse(deadlineAt) };
}

function fullSha(sha: string): string {
  const lower = sha.toLowerCase();
  if (!FULL_SHA.test(lower))
    throw refuse('capability_unavailable', 'Name the full commit.');
  return lower;
}

async function recorded(
  session: WebCoreSession,
  namespace: WebCoreGitOperationKind,
  key: string,
  digested: unknown,
  scope: WorkerGitCheckoutScope,
  target: CloudPullRequestTarget,
  deps: WebCoreGitSyncDeps,
  run: () => Promise<{
    operationId: string;
    status: OperationStatus;
    headSha?: string;
  }>,
): Promise<WorkerGitCommitResult> {
  const stored = await deps.withIdempotency(
    session,
    { name: namespace, result: WEB_CORE_GIT_RECORD_SCHEMA },
    key,
    digested,
    async () => ({
      ...(await run()),
      kind: namespace,
      scope: { ...scope, repoId: target.repository.externalId },
      binding: {
        coreSessionId: target.coreSessionId,
        coreRepoId: target.repository.coreRepoId,
      },
    }),
  );
  return {
    operationId: stored.operationId,
    kind: stored.kind,
    status: stored.status,
    ...(stored.headSha === undefined ? {} : { headSha: stored.headSha }),
  };
}

async function keyed(
  session: WebCoreSession,
  namespace: WebCoreGitOperationKind,
  params: WebCoreKeyed<{ readonly scope: WorkerGitCheckoutScope }>,
  target: CloudPullRequestTarget,
  digested: unknown,
  deps: WebCoreGitSyncDeps,
  run: (coreKey: string) => Promise<CloudGitOperationResult>,
): Promise<WorkerGitCommitResult> {
  const key = params._meta.idempotencyKey;
  return recorded(
    session,
    namespace,
    key,
    digested,
    params.scope,
    target,
    deps,
    async () => {
      const coreKey = `webcore-${createHash('sha256')
        .update(JSON.stringify([session.principalId, namespace, key]))
        .digest('base64url')}`;
      const result = await guarded(namespace, () => run(coreKey));
      if (result.status === 'pending')
        return { operationId: result.operationId, status: 'running' };
      const head = WorkerGitObjectIdSchema.safeParse(result.headSha);
      return {
        operationId: result.operationId,
        status: 'completed',
        ...(namespace === 'worker.git.commit' && head.success
          ? { headSha: head.data }
          : {}),
      };
    },
  );
}

async function stillRunning(
  session: WebCoreSession,
  namespace: 'worker.git.pull' | 'worker.git.fetch',
  params: { readonly scope: WorkerGitCheckoutScope },
  target: CloudPullRequestTarget,
  operationId: string,
  deps: WebCoreGitSyncDeps,
): Promise<never> {
  const followable = await recorded(
    session,
    namespace,
    operationId,
    params,
    params.scope,
    target,
    deps,
    async () => ({ operationId, status: 'running' }),
  ).then(
    () => true,
    () => false,
  );
  throw refuse('unavailable', 'The Git action is still running.', {
    details: followable
      ? { reason: 'still_running', operationId }
      : { reason: 'still_running' },
    retry: { kind: 'after_refresh', resource: namespace },
  });
}

export async function pullWebCoreGit(
  session: WebCoreSession,
  params: WorkerGitPullParams,
  deps: WebCoreGitSyncDeps = DEFAULT_DEPS,
): Promise<WorkerGitPullResult> {
  const namespace = 'worker.git.pull';
  const refused = unserved(session, params.scope);
  if (refused) throw refused;
  if (params.strategy !== 'fast-forward')
    throw refuse(
      'capability_unavailable',
      'This core pulls fast-forward only.',
    );
  const expectedHeadSha =
    params.expectedHeadSha === undefined
      ? undefined
      : fullSha(params.expectedHeadSha);
  return guarded(namespace, async () => {
    const target = await deps.resolveTarget(session.user.id, params.scope);
    const sampled = await deps.sample(target);
    if (sampled === null || sampled.branch === null || sampled.headSha === null)
      throw refuse(
        'failed_precondition',
        'The checkout has no branch to pull right now.',
        {
          details: { reason: 'checkout_unreadable' },
          retry: { kind: 'after_refresh', resource: namespace },
        },
      );
    if (
      params.expected !== undefined &&
      params.expected.branch !== sampled.branch
    )
      throw refuse('conflict', 'The checkout is on another branch.', {
        code: 'worker.git.pull.headChanged',
        retry: { kind: 'after_refresh', resource: namespace },
      });
    if (params.branch !== sampled.branch)
      throw refuse(
        'capability_unavailable',
        'This core pulls the checked-out branch from its upstream.',
      );
    const result = await deps.pull(target, {
      idempotencyKey: randomUUID(),
      expectedBranch: sampled.branch,
      expectedHeadSha: expectedHeadSha ?? sampled.headSha,
    });
    if (result.status === 'pending')
      return stillRunning(
        session,
        namespace,
        params,
        target,
        result.operationId,
        deps,
      );
    return { outcome: 'pulled' };
  });
}

export async function fetchWebCoreGit(
  session: WebCoreSession,
  params: WorkerGitFetchParams,
  deps: WebCoreGitSyncDeps = DEFAULT_DEPS,
): Promise<WorkerGitFetchResult> {
  const namespace = 'worker.git.fetch';
  const refused = unserved(session, params.scope);
  if (refused) throw refused;
  if (params.prune)
    throw refuse('capability_unavailable', 'This core does not prune.');
  return guarded(namespace, async () => {
    const target = await deps.resolveTarget(session.user.id, params.scope);
    const result = await deps.fetch(target, { idempotencyKey: randomUUID() });
    if (result.status === 'pending')
      return stillRunning(
        session,
        namespace,
        params,
        target,
        result.operationId,
        deps,
      );
    return { remote: 'origin', pruned: false };
  });
}

export async function commitWebCoreGit(
  session: WebCoreSession,
  params: WebCoreKeyed<WorkerGitCommitParams>,
  deps: WebCoreGitSyncDeps = DEFAULT_DEPS,
): Promise<WorkerGitCommitResult> {
  const namespace = 'worker.git.commit';
  const refused = unserved(session, params.scope);
  if (refused) throw refused;
  if (
    params.paths !== undefined ||
    params.amend === true ||
    params.sign === true
  )
    throw refuse(
      'capability_unavailable',
      'This core commits every change, unsigned, as a new commit.',
    );
  const message = params.message?.trim() ?? '';
  if (message.length > CLOUD_GIT_MESSAGE_MAX_CHARS)
    throw refuse(
      'capability_unavailable',
      'This core takes a commit message of at most 20,000 characters.',
    );
  const expectedHeadSha = fullSha(params.expectedHeadSha);
  const target = await guarded(namespace, () =>
    deps.resolveTarget(session.user.id, params.scope),
  );
  const digested = { ...params, expectedHeadSha };
  const written =
    message === ''
      ? (
          await deps.withIdempotency(
            session,
            { name: `${namespace}#message`, result: WRITTEN_MESSAGE_SCHEMA },
            params._meta.idempotencyKey,
            digested,
            async () => ({
              message: await guarded(namespace, () =>
                deps.commitMessage(target),
              ),
            }),
          )
        ).message
      : message;
  const handle = await keyed(
    session,
    namespace,
    params,
    target,
    digested,
    deps,
    async (coreKey) =>
      deps.commit(target, {
        idempotencyKey: coreKey,
        expectedBranch:
          params.expected?.branch ?? (await deps.headBranch(target)),
        expectedHeadSha,
        message: written,
        skipSample: true,
        ...deadline(params),
      }),
  );
  return params.revision === undefined
    ? {
        operationId: handle.operationId,
        kind: handle.kind,
        status: handle.status,
      }
    : handle;
}

export async function pushWebCoreGit(
  session: WebCoreSession,
  params: WebCoreKeyed<WorkerGitPushParams>,
  deps: WebCoreGitSyncDeps = DEFAULT_DEPS,
): Promise<WorkerGitOperationHandle> {
  const namespace = 'worker.git.push';
  const refused = unserved(session, params.scope);
  if (refused) throw refused;
  if (params.remote !== 'origin')
    throw refuse('capability_unavailable', 'This core pushes to origin only.');
  if (params.setUpstream !== true)
    throw refuse(
      'capability_unavailable',
      'This core pushes with setUpstream only: the push sets the upstream.',
    );
  const expectedLocalHeadSha = fullSha(params.expectedLocalHeadSha);
  const expectedRemoteHeadSha =
    params.expectedRemoteHeadSha == null
      ? params.expectedRemoteHeadSha
      : fullSha(params.expectedRemoteHeadSha);
  const target = await guarded(namespace, () =>
    deps.resolveTarget(session.user.id, params.scope),
  );
  return keyed(
    session,
    namespace,
    params,
    target,
    { ...params, expectedLocalHeadSha, expectedRemoteHeadSha },
    deps,
    async (coreKey) => {
      const branch = await deps.headBranch(target);
      if (params.branch !== branch)
        throw refuse(
          'capability_unavailable',
          'This core pushes the checked-out branch only.',
          { details: { reason: 'cloud_refused', cloudCode: 'stale-state' } },
        );
      if (expectedRemoteHeadSha !== undefined) {
        const remote = await deps.remoteHead(target, branch);
        if (remote !== expectedRemoteHeadSha && remote !== expectedLocalHeadSha)
          throw refuse('conflict', 'The remote branch moved.', {
            code: 'worker.git.push.remoteChanged',
            retry: { kind: 'after_refresh', resource: namespace },
          });
      }
      return deps.push(target, {
        idempotencyKey: coreKey,
        expectedBranch: branch,
        expectedHeadSha: expectedLocalHeadSha,
        skipSample: true,
        ...deadline(params),
      });
    },
  );
}

const SYNC = WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS;
const KEYED = WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS;

export const WEB_CORE_GIT_SYNC_OPERATIONS = {
  'worker.git.pull': defineWebCoreOperation(
    'worker.git.pull',
    SYNC['worker.git.pull'],
    ({ session, params }) => pullWebCoreGit(session, params),
    isCloudGitEnabled,
  ),
  'worker.git.fetch': defineWebCoreOperation(
    'worker.git.fetch',
    SYNC['worker.git.fetch'],
    ({ session, params }) => fetchWebCoreGit(session, params),
    isCloudGitEnabled,
  ),
  'worker.git.commit': defineWebCoreOperation(
    'worker.git.commit',
    {
      ...KEYED['worker.git.commit'],
      params: KEYED['worker.git.commit'].params.extend(WEB_CORE_KEYED_META),
    },
    ({ session, params }) => commitWebCoreGit(session, params),
    isCloudGitEnabled,
  ),
  'worker.git.push': defineWebCoreOperation(
    'worker.git.push',
    {
      ...KEYED['worker.git.push'],
      params: KEYED['worker.git.push'].params.extend(WEB_CORE_KEYED_META),
    },
    ({ session, params }) => pushWebCoreGit(session, params),
    isCloudGitEnabled,
  ),
};
