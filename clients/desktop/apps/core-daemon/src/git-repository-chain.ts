import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gitCommonDirKey } from '@canopy/core-runtime/node/git/git-common-dir-key';
import type { WorkerGitRecordFiles } from '@canopy/core-runtime/node/git/recorded-worker-git-hosts';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyDeadlineExceededError,
  type CanopyHandlerContext,
  type RuntimeInstructionGuard,
} from '@canopy/core-runtime';
import {
  allGitReadsSettled,
  parseGitActionOperationId,
  recordGitDefaultBranchAt,
  type DaemonGitActionCancellationRegistry,
  type GitRepositoryReader,
  type GitRepositoryWritePort,
  type WorkerGitBranchListHost,
} from '@canopy/core-runtime/node/git';
import {
  CanopyWorkspaceScopeSchema,
  WorkerGitActionCancelParamsSchema,
  type CanopyWorkspaceScope,
  type WorkerGitActionCancelResult,
  type WorkerGitRecordedRepositoryScope,
} from '@canopy/protocol/canopy-core';

export const GIT_WRITE_WAIT_CEILING_MS = 120_000;

export function isSerializedGitWrite(operation: string): boolean {
  return (
    operation.startsWith('worker.git.') &&
    operation !== 'worker.git.action.cancel'
  );
}

export interface GitRepositoryChain {
  acquire(keys: readonly string[], signal: AbortSignal): Promise<() => void>;
  within<T>(keys: readonly string[], run: () => T): T;
}

export async function admitRepositoryPathChain(
  chain: GitRepositoryChain,
  files: Pick<WorkerGitRecordFiles, 'stat' | 'readText' | 'realpath'>,
  repositoryPath: string,
  signal: AbortSignal,
): Promise<() => void> {
  return chain.acquire([await gitCommonDirKey(repositoryPath, files)], signal);
}

export class GitRepositoryWaitEnded extends Error {
  override readonly name = 'GitRepositoryWaitEnded';

  constructor(readonly reason: unknown) {
    super('The wait for the repository ended.');
  }
}

function reentrant(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This Git change is already running on this repository, so it cannot wait for itself.',
    details: { fence: 'reentrant' },
    retry: { kind: 'never' },
  });
}

export function createGitRepositoryChain(): GitRepositoryChain {
  const queues = new Map<string, (() => void)[]>();
  const held = new AsyncLocalStorage<ReadonlySet<string>>();

  const releaseKey = (key: string): void => {
    const queue = queues.get(key);
    if (!queue) return;
    queue.shift();
    const next = queue[0];
    if (next) next();
    else queues.delete(key);
  };

  const waitFor = (key: string, signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new GitRepositoryWaitEnded(signal.reason));
        return;
      }
      const queue = queues.get(key) ?? [];
      queues.set(key, queue);
      const onAbort = (): void => {
        const index = queue.indexOf(grant);
        if (index <= 0) return;
        queue.splice(index, 1);
        reject(new GitRepositoryWaitEnded(signal.reason));
      };
      const grant = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      queue.push(grant);
      if (queue.length === 1) {
        grant();
        return;
      }
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });

  return {
    async acquire(keys, signal) {
      const sorted = [...new Set(keys)].sort();
      const inside = held.getStore();
      if (inside && sorted.some((key) => inside.has(key))) throw reentrant();
      const taken: string[] = [];
      const releaseAll = (): void => {
        for (const key of taken.splice(0).reverse()) releaseKey(key);
      };
      try {
        for (const key of sorted) {
          await waitFor(key, signal);
          taken.push(key);
        }
      } catch (error) {
        releaseAll();
        throw error;
      }
      return releaseAll;
    },
    within(keys, run) {
      return held.run(new Set([...(held.getStore() ?? []), ...keys]), run);
    },
  };
}

const EDITS_OFF_DISK: ReadonlySet<string> = new Set([
  'worker.git.checkout.snapshot.restore',
  'worker.git.pull',
]);

const RECENT_REWRITE_MS = 60_000;

export interface WorktreeRewrites {
  begin(scope: CanopyWorkspaceScope): () => void;
  outside<T>(scope: CanopyWorkspaceScope, read: () => Promise<T>): Promise<T>;
  recent(scope: CanopyWorkspaceScope): boolean;
}

export function createWorktreeRewrites(): WorktreeRewrites {
  const running = new Set<{ readonly key: string }>();
  const reads = new Set<{ readonly key: string; overlapped: boolean }>();
  const ended = new Map<string, number>();
  const keyOf = ({ workspaceId, worktreeId }: CanopyWorkspaceScope): string =>
    JSON.stringify([workspaceId, worktreeId]);
  const runs = (key: string): boolean =>
    [...running].some((rewrite) => rewrite.key === key);
  const isRecent = (at: number | undefined): boolean =>
    at !== undefined && performance.now() - at < RECENT_REWRITE_MS;
  return {
    begin: (scope) => {
      const rewrite = { key: keyOf(scope) };
      running.add(rewrite);
      for (const read of reads)
        if (read.key === rewrite.key) read.overlapped = true;
      return () => {
        if (!running.delete(rewrite)) return;
        for (const [key, at] of ended) if (!isRecent(at)) ended.delete(key);
        ended.set(rewrite.key, performance.now());
      };
    },
    outside: async (scope, read) => {
      const key = keyOf(scope);
      const current = { key, overlapped: runs(key) };
      const refuse = (): void => {
        if (current.overlapped)
          throw new Error('The worktree was being rewritten during the read.');
      };
      refuse();
      reads.add(current);
      try {
        const answer = await read();
        refuse();
        return answer;
      } finally {
        reads.delete(current);
      }
    },
    recent: (scope) => {
      const key = keyOf(scope);
      return runs(key) || isRecent(ended.get(key));
    },
  };
}

export async function admitCreationDirectory(
  chain: GitRepositoryChain,
  directory: string,
  signal: AbortSignal,
  assertReady: () => void,
): Promise<() => void> {
  const release = await chain.acquire(
    [join(await realpath(directory), '.git')],
    signal,
  );
  try {
    signal.throwIfAborted();
    assertReady();
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function scopeOf(params: unknown): CanopyWorkspaceScope | undefined {
  if (typeof params !== 'object' || params === null || !('scope' in params))
    return undefined;
  const parsed = CanopyWorkspaceScopeSchema.safeParse(params.scope);
  return parsed.success ? parsed.data : undefined;
}

export interface GitWriteHeldPastCeiling {
  readonly operation: string;
  readonly repository: string;
  readonly heldMs: number;
}

export function gitWriteHeldLogLine(held: GitWriteHeldPastCeiling): string {
  return `${JSON.stringify({
    level: 'warn',
    message:
      'A Git write still holds its repository; writes waiting on it end deadline_exceeded',
    ...held,
  })}\n`;
}

function repositoryDigest(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function unresolvedRepository(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message:
        "This change's repository could not be resolved, so it is treated as fenced.",
      details: { fence: 'unresolved' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function createSerializedGitWriteGuard(options: {
  readonly chain: GitRepositoryChain;
  readonly fence: RuntimeInstructionGuard;
  readonly repositoryKey: (
    scope: WorkerGitRecordedRepositoryScope,
  ) => Promise<string>;
  readonly cleanupKey?: (repository: string) => Promise<string>;
  readonly ceilingMs?: number;
  readonly onHeldPastCeiling?: (held: GitWriteHeldPastCeiling) => void;
  readonly actionCancellation?: DaemonGitActionCancellationRegistry;
  readonly rewrites?: Pick<WorktreeRewrites, 'begin'>;
  readonly admitted?: (
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
  ) => Promise<void>;
}): RuntimeInstructionGuard {
  const ceilingMs = options.ceilingMs ?? GIT_WRITE_WAIT_CEILING_MS;
  return async (operation, params, context) => {
    if (operation === 'worker.git.action.cancel') {
      const releaseFence = await options.fence(operation, params, context);
      const { actionCancellation } = options;
      if (!actionCancellation) return releaseFence;
      const parsed = WorkerGitActionCancelParamsSchema.safeParse(params);
      if (!parsed.success) return releaseFence;
      const { workspaceId, worktreeId } = parsed.data.scope;
      const { operationId } = parsed.data;
      const principal =
        context.caller.dispatchTagPrincipal ?? context.caller.principalId;
      const release = (): void => {
        if (releaseFence) releaseFence();
      };
      return Object.assign(release, {
        resolveResult: (): WorkerGitActionCancelResult =>
          actionCancellation.cancel({
            workspaceId,
            worktreeId,
            operationId,
            principal,
          }),
      });
    }
    if (!isSerializedGitWrite(operation))
      return options.fence(operation, params, context);
    const scope = scopeOf(params);
    const workspaceId = scope?.workspaceId;
    if (!workspaceId) throw unresolvedRepository();
    const trackedAction =
      options.actionCancellation &&
      scope.worktreeId !== undefined &&
      context.metadata.dispatchId !== undefined
        ? options.actionCancellation.track({
            workspaceId,
            worktreeId: scope.worktreeId,
            operationId: parseGitActionOperationId(context.metadata.dispatchId),
            principal:
              context.caller.dispatchTagPrincipal ?? context.caller.principalId,
          })
        : undefined;
    try {
      const probe = await options.fence(operation, params, context);
      if (probe) probe();
    } catch (error) {
      trackedAction?.release();
      throw error;
    }
    if (trackedAction?.signal.aborted) {
      trackedAction.release();
      throw canopyCancelledError();
    }
    let key: string;
    try {
      const cleanup = context.execution?.gitCleanup;
      key =
        cleanup && options.cleanupKey
          ? await options.cleanupKey(cleanup.repository)
          : await options.repositoryKey({ ...scope, workspaceId });
    } catch (error) {
      trackedAction?.release();
      throw unresolvedRepository(error);
    }
    if (trackedAction?.signal.aborted) {
      trackedAction.release();
      throw canopyCancelledError();
    }
    const ceiling =
      context.metadata.deadlineAt === undefined
        ? AbortSignal.timeout(ceilingMs)
        : undefined;
    const signals: AbortSignal[] = [context.signal];
    if (trackedAction) signals.push(trackedAction.signal);
    if (ceiling) signals.push(ceiling);
    const signal =
      signals.length === 1 ? context.signal : AbortSignal.any(signals);
    const waitEndedError = (): CanopyOperationError =>
      context.signal.reason === 'caller' ||
      context.signal.reason === 'shutdown' ||
      trackedAction?.signal.aborted === true
        ? canopyCancelledError()
        : canopyDeadlineExceededError(
            'This Git change waited too long for its repository.',
            { kind: 'never' },
          );
    let releaseChain: () => void;
    try {
      releaseChain = await options.chain.acquire([key], signal);
    } catch (error) {
      trackedAction?.release();
      if (!(error instanceof GitRepositoryWaitEnded)) throw error;
      throw waitEndedError();
    }
    if (signal.aborted) {
      releaseChain();
      trackedAction?.release();
      throw waitEndedError();
    }
    let releaseFence: void | (() => void);
    try {
      releaseFence = await options.fence(operation, params, context);
      try {
        await options.admitted?.(operation, params, context);
      } catch (error) {
        if (releaseFence) releaseFence();
        throw error;
      }
    } catch (error) {
      releaseChain();
      trackedAction?.release();
      throw error;
    }
    if (signal.aborted) {
      if (releaseFence) releaseFence();
      releaseChain();
      trackedAction?.release();
      throw waitEndedError();
    }
    trackedAction?.markRunning();
    const { onHeldPastCeiling } = options;
    const overdue =
      onHeldPastCeiling &&
      setTimeout(
        () =>
          onHeldPastCeiling({
            operation,
            repository: repositoryDigest(key),
            heldMs: ceilingMs,
          }),
        ceilingMs,
      );
    overdue?.unref();
    const endRewrite = EDITS_OFF_DISK.has(operation)
      ? options.rewrites?.begin(scope)
      : undefined;
    const release = (): void => {
      clearTimeout(overdue);
      endRewrite?.();
      if (releaseFence) releaseFence();
      releaseChain();
      trackedAction?.release();
    };
    return Object.assign(release, {
      within: <T>(run: () => T): T => options.chain.within([key], run),
      awaitHandler: true,
    });
  };
}

export function createRecordedDefaultBranchEffect(options: {
  readonly dataRoot: string;
  readonly git: GitRepositoryReader;
  readonly writes: GitRepositoryWritePort;
  readonly admitRepair: (
    scope: CanopyWorkspaceScope,
    context: CanopyHandlerContext,
  ) => void | (() => void) | Promise<void | (() => void)>;
}): NonNullable<
  WorkerGitBranchListHost<{ readonly path: string }>['remoteDefaultEffect']
> {
  const { git, writes } = options;
  const freshnessPath = join(
    options.dataRoot,
    'git-default-branch-freshness.json',
  );
  const chains = new Map<string, Promise<void>>();
  return async ({ path }, context, scope) => {
    const { signal, execution } = context;
    const environment = execution?.childEnvironment;
    const [commonDir, originUrl] = await allGitReadsSettled([
      git
        .read({ kind: 'common-dir' }, path, { signal, environment })
        .then((out) => realpath(resolve(path, out.trim()))),
      git
        .read({ kind: 'origin-url' }, path, { signal, environment })
        .then((out) => out.trim()),
    ]);
    if (!commonDir || !originUrl) return null;
    const settled = { signal: new AbortController().signal, environment };
    return (defaultBranch, resolvedAt) => {
      const effect = (chains.get(commonDir) ?? Promise.resolve()).then(
        async () => {
          if (signal.aborted) return;
          const release = await Promise.resolve(
            options.admitRepair(scope, context),
          ).catch(() => undefined);
          if (!release) return;
          try {
            try {
              await recordGitDefaultBranchAt(freshnessPath, {
                identity: { commonDir, originUrl },
                defaultBranch,
                resolvedAt,
                signal,
              });
            } catch (error) {
              if (signal.aborted && error === signal.reason) return;
            }
            if (signal.aborted) return;
            const head = await git
              .read({ kind: 'origin-head' }, path, settled)
              .catch(() => '');
            if (
              !signal.aborted &&
              head.replace(/\r?\n$/, '') !==
                `refs/remotes/origin/${defaultBranch}`
            )
              await writes
                .run(
                  { kind: 'remote-set-head', branch: defaultBranch },
                  path,
                  environment,
                  signal,
                )
                .catch(() => undefined);
          } finally {
            release();
          }
        },
      );
      chains.set(commonDir, effect);
      return effect.finally(() => {
        if (chains.get(commonDir) === effect) chains.delete(commonDir);
      });
    };
  };
}
