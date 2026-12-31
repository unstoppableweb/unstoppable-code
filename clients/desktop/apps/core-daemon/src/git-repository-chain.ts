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

/**
 * How long a Git write with no deadline of its own may wait for its
 * repository. It bounds the wait only: a write that acquires in time runs to
 * its end.
 */
export const GIT_WRITE_WAIT_CEILING_MS = 120_000;

/**
 * Every forwarded `worker.git.*` instruction is a write (the reads are
 * queries), so every one is serialized per repository and a future one is
 * serialized by default.
 */
export function isSerializedGitWrite(operation: string): boolean {
  return (
    operation.startsWith('worker.git.') &&
    operation !== 'worker.git.action.cancel'
  );
}

export interface GitRepositoryChain {
  /**
   * Waits for each key in sorted order and resolves with their release, which
   * frees them in reverse order. A waiter that `signal` aborts leaves without
   * blocking the waiters behind it and rejects with {@link GitRepositoryWaitEnded}. A
   * key this async context already holds is refused at once.
   */
  acquire(keys: readonly string[], signal: AbortSignal): Promise<() => void>;
  /** Runs `run` with `keys` held in its async context. */
  within<T>(keys: readonly string[], run: () => T): T;
}

/**
 * Holds one repository on `chain` by its path alone: the same key
 * (`gitCommonDirKey`) every recorded write of that repository takes, so
 * writes there still serialize, but no worktree row or fence is read.
 * Only a worktree create's own cancel cleanup uses it (CAN-10304, eagle's
 * ruling (a)): by then the row may be gone, and the checkout it removes is
 * one this create made. Never reachable from the dispatch guard.
 */
export async function admitRepositoryPathChain(
  chain: GitRepositoryChain,
  files: Pick<WorkerGitRecordFiles, 'stat' | 'readText' | 'realpath'>,
  repositoryPath: string,
  signal: AbortSignal,
): Promise<() => void> {
  return chain.acquire([await gitCommonDirKey(repositoryPath, files)], signal);
}

/** A waiter's signal aborted before its repository was free; `reason` is the signal's. */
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

/** A Git write that still holds its repository when the wait ceiling passes. */
export interface GitWriteHeldPastCeiling {
  readonly operation: string;
  /** A digest of the repository key: the log carries no path. */
  readonly repository: string;
  /** The ceiling the hold passed, not its full length: the hold goes on. */
  readonly heldMs: number;
}

/** The daemon's one stderr line for {@link GitWriteHeldPastCeiling}. */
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

/**
 * The daemon's guard on every forwarded `worker.git.*` write (E1 B2): the
 * fence admits it, it waits for its repository, the fence admits it again (a
 * hold can land while it waits), and both are released in reverse order once
 * the worker has settled it. The wait ends at the request's deadline, or at
 * {@link GIT_WRITE_WAIT_CEILING_MS} when it has none. A write still holding
 * its repository once the ceiling passes is reported once, by digest, through
 * `onHeldPastCeiling`; it is not stopped. Every other operation goes to the
 * fence alone.
 */
export function createSerializedGitWriteGuard(options: {
  readonly chain: GitRepositoryChain;
  readonly fence: RuntimeInstructionGuard;
  /** The realpath of the Git common directory the scope's records name. */
  readonly repositoryKey: (
    scope: WorkerGitRecordedRepositoryScope,
  ) => Promise<string>;
  /** A source change may already have unpublished the member. */
  readonly cleanupKey?: (repository: string) => Promise<string>;
  readonly ceilingMs?: number;
  readonly onHeldPastCeiling?: (held: GitWriteHeldPastCeiling) => void;
  /** Optional Git action cancellation registry wired to `worker.git.action.cancel` (CAN-9912). */
  readonly actionCancellation?: DaemonGitActionCancellationRegistry;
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
      // Resolve cancellation on the core using the real interface caller's
      // principal after the worker validates caller and scope selection
      // (worker handlers only see the forwarded core workerCaller).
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
    // Track before fence probe and repositoryKey so a cancel that arrives
    // during either async phase is accepted and honoured after they resolve.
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
    const release = (): void => {
      clearTimeout(overdue);
      if (releaseFence) releaseFence();
      releaseChain();
      trackedAction?.release();
    };
    return Object.assign(release, {
      within: <T>(run: () => T): T => options.chain.within([key], run),
      // Held until Git itself stops, not until a caller deadline ends the call.
      awaitHandler: true,
    });
  };
}

/**
 * CAN-9912 (Ruling 18:45): the daemon's single writer of what a
 * remote-verified default earns. The repository identity (its real common
 * Git directory and `origin` URL) is read before the lookup; afterwards the
 * value is recorded in the data root's freshness store and, best effort,
 * local origin/HEAD is repaired with `remote set-head`, one repository at a
 * time. Each started write drains, but cancellation prevents the next one.
 * Only the daemon's own hosts are given one; Electron main writes nothing for
 * a routed list. It lives on the daemon side, beside the repository chain,
 * so it is not in the Electron main bundle (Ruling 02:25).
 */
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
    // Both probes settle before either failure is reported (CAN-9912).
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
          // A previous repair may have held this request in the queue.
          if (signal.aborted) return;
          // The same repository chain and all-worktree fence as the other
          // shared ref writes. A hold skips the advisory effects, not the read.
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
              // A cancellation at file admission skips the repair too. An
              // ordinary persistence failure still permits best-effort repair.
              if (signal.aborted && error === signal.reason) return;
            }
            if (signal.aborted) return;
            const head = await git
              .read({ kind: 'origin-head' }, path, settled)
              .catch(() => '');
            // Exact: strip only Git's line terminator. A branch name may end
            // in other whitespace (`main` + NBSP is a distinct branch).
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
                  // Checked again right before Git is launched.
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
