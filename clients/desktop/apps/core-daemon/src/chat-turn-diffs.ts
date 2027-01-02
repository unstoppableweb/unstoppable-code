import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type {
  ChatResetCheckout,
  ChatResetCheckouts,
} from '@canopy/core-runtime/node/chat/reset-to-point';
import type { TurnDiffData } from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import { mapWithConcurrency } from '@canopy/core-runtime/node/concurrency';
import {
  WORKER_GIT_GRANTS,
  WorkerGitCheckoutTurnRefPersistParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { WorktreeRewrites } from './git-repository-chain';

const CHECKOUT_CONCURRENCY = 4;
const KEPT_PROMPTS = 4_096;
export const DAEMON_CHAT_TURN_DIFF_TIMEOUT_MS = 25_000;
export const DAEMON_CHAT_STOPPED_TURN_DIFF_TIMEOUT_MS = 10_000;
export const DAEMON_CHAT_TURN_DIFF_BACKOFF_MS = 10 * 60_000;
const STORE_TIMEOUT_MS = 180_000;
const TURN_DIFF_SAVER = {
  principalId: 'core',
  clientInstanceId: 'core-daemon:chat-turn-diffs',
  interfaceKind: 'daemon',
} as const;

export function isDaemonTurnDiffSave(
  operation: string,
  caller: Pick<
    CanopyCallerDescriptor,
    'principalId' | 'clientInstanceId' | 'interfaceKind'
  >,
): boolean {
  return (
    operation === 'worker.git.checkout.turnRef.persist' &&
    caller.principalId === TURN_DIFF_SAVER.principalId &&
    caller.clientInstanceId === TURN_DIFF_SAVER.clientInstanceId &&
    caller.interfaceKind === TURN_DIFF_SAVER.interfaceKind
  );
}

export interface DaemonChatTurnDiffCheckouts extends ChatResetCheckouts {
  headCommit(checkout: ChatResetCheckout): Promise<string | undefined>;
  identity(checkout: ChatResetCheckout): Promise<string>;
}

export interface DaemonChatTurnDiffsOptions {
  readonly checkouts: (
    context: CanopyHandlerContext,
  ) => DaemonChatTurnDiffCheckouts;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'instruction'> | undefined;
  readonly rewrites: Pick<WorktreeRewrites, 'outside'>;
  readonly authorityId: string;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly timeoutMs?: number;
  readonly stoppedTimeoutMs?: number;
}

export interface DaemonChatTurnChanges {
  store(write: (diff: TurnDiffData) => Promise<void>): Promise<void>;
}

export interface DaemonChatTurnDiff {
  readonly started: Promise<void>;
  begin(live?: () => boolean): Promise<boolean>;
  cancel(): void;
  forget(): void;
  accept(): void;
  end(stoppedForMs?: number): Promise<DaemonChatTurnChanges | undefined>;
}

export interface DaemonChatTurnDiffs {
  open(turn: {
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
    readonly chatId: string;
    readonly messageId: string;
    readonly ranBefore: boolean;
    readonly startOnWord?: true;
  }): DaemonChatTurnDiff;
}

type ChangedFileInfo = TurnDiffData['files'][number];
type TurnDiffTreeRef = NonNullable<TurnDiffData['treeRefs']>[number];
type Scope = Parameters<DaemonChatTurnDiffs['open']>[0]['scope'];

interface StartTree {
  readonly checkout: ChatResetCheckout;
  readonly identity: string;
  readonly tree: string;
  readonly headCommit?: string;
}

interface TurnTrees {
  readonly start: StartTree;
  readonly endTree: string;
}

const byRepositoryAndPath = (
  left: ChangedFileInfo,
  right: ChangedFileInfo,
): number =>
  (left.repoName ?? '').localeCompare(right.repoName ?? '') ||
  left.path.localeCompare(right.path);

export function createAppTurnStartCheck(options: {
  readonly checkouts: DaemonChatTurnDiffsOptions['checkouts'];
  readonly rewrites: Pick<WorktreeRewrites, 'recent'>;
}): (
  operation: string,
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<void> {
  return async (operation, params, context) => {
    if (
      operation !== 'worker.git.checkout.turnRef.persist' ||
      context.caller.interfaceKind === 'daemon'
    )
      return;
    const parsed =
      WorkerGitCheckoutTurnRefPersistParamsSchema.safeParse(params);
    if (!parsed.success || parsed.data.pairStartTrees) return;
    const { scope, treeSha } = parsed.data;
    const checkouts = options.checkouts(context);
    const listed = await checkouts.list({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    });
    const checkout = listed.checkouts.find(
      ({ repoId }) => repoId === scope.repoId,
    );
    if (!checkout) return;
    await checkouts.headCommit(checkout);
    if (
      options.rewrites.recent(scope) &&
      (await checkouts.captureTree(checkout)) !== treeSha
    )
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'The worktree was being rewritten when this turn started.',
        retry: { kind: 'never' },
      });
  };
}

export function createDaemonChatTurnDiffs(
  options: DaemonChatTurnDiffsOptions,
): DaemonChatTurnDiffs {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DAEMON_CHAT_TURN_DIFF_TIMEOUT_MS;
  const stoppedTimeoutMs =
    options.stoppedTimeoutMs ?? DAEMON_CHAT_STOPPED_TURN_DIFF_TIMEOUT_MS;
  const caller: CanopyCallerDescriptor = {
    ...TURN_DIFF_SAVER,
    authorityId: options.authorityId,
    grants: [WORKER_GIT_GRANTS.write],
  };
  const kept = new Map<
    string,
    { readonly messageId: string; readonly trees?: readonly StartTree[] }
  >();
  const resting = new Map<string, number>();
  const slow = new Map<string, number>();
  let reads = 0;
  const storing = new Map<string, Promise<void>>();

  const bounded = async <T>(
    context: string,
    stop: AbortController,
    limitMs: number,
    work: (signal: AbortSignal) => Promise<T>,
    onTimeout?: () => void,
  ): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      stop.signal.throwIfAborted();
      return await Promise.race([
        work(stop.signal),
        new Promise<never>((_resolve, reject) => {
          stop.signal.addEventListener(
            'abort',
            () => reject(new Error('The turn diff capture was stopped.')),
            { once: true },
          );
          timer = setTimeout(() => {
            timedOut = true;
            stop.abort();
          }, limitMs);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if (timedOut) onTimeout?.();
      if (timedOut || !stop.signal.aborted)
        try {
          options.onError?.(error, `chat-turn-diffs:${context}`);
        } catch {}
      return undefined;
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  };

  const checkoutsFor = (signal: AbortSignal): DaemonChatTurnDiffCheckouts =>
    options.checkouts({
      requestId: `chat-turn-diff:${randomUUID()}`,
      caller,
      metadata: {},
      signal,
    });

  const persist = async (
    { projectId, worktreeId }: Scope,
    { repoId }: ChatResetCheckout,
    treeSha: string,
    signal: AbortSignal,
    startTree?: string,
  ): Promise<void> => {
    const dispatcher = options.dispatcher();
    if (!dispatcher) throw new Error('The daemon runtime is not initialized.');
    await dispatcher.instruction(
      'worker.git.checkout.turnRef.persist',
      {
        scope: {
          workspaceId: projectId,
          worktreeId,
          ...(repoId !== undefined && { repoId }),
        },
        treeSha,
        ...(startTree !== undefined && { pairStartTrees: [startTree] }),
      },
      { caller, signal },
    );
  };

  const readStart = async (
    scope: Scope,
    signal: AbortSignal,
  ): Promise<readonly StartTree[]> => {
    const checkouts = checkoutsFor(signal);
    const listed = await checkouts.list(scope);
    return mapWithConcurrency(
      listed.checkouts,
      CHECKOUT_CONCURRENCY,
      async (checkout): Promise<StartTree> => {
        signal.throwIfAborted();
        const [identity, tree, headCommit] = await Promise.all([
          checkouts.identity(checkout),
          checkouts.captureTree(checkout),
          checkouts.headCommit(checkout),
        ]);
        return { checkout, identity, tree, ...(headCommit && { headCommit }) };
      },
    );
  };

  const readEnd = async (
    starts: readonly StartTree[],
    signal: AbortSignal,
  ): Promise<readonly TurnTrees[]> => {
    const checkouts = checkoutsFor(signal);
    return mapWithConcurrency(starts, CHECKOUT_CONCURRENCY, async (start) => {
      signal.throwIfAborted();
      if ((await checkouts.identity(start.checkout)) !== start.identity)
        throw new Error('The checkout was replaced during the turn.');
      return { start, endTree: await checkouts.captureTree(start.checkout) };
    });
  };

  const compare = async (
    scope: Scope,
    turn: readonly TurnTrees[],
    signal: AbortSignal,
  ): Promise<TurnDiffData> => {
    const checkouts = checkoutsFor(signal);
    const read = await mapWithConcurrency(
      turn,
      CHECKOUT_CONCURRENCY,
      async ({ start: { checkout, tree, headCommit }, endTree }) => {
        signal.throwIfAborted();
        const { repoId, repoName } = checkout;
        await persist(scope, checkout, tree, signal);
        await persist(scope, checkout, endTree, signal, tree);
        const files = await checkouts.diff(checkout, tree, endTree);
        const treeRef: TurnDiffTreeRef = {
          startTree: tree,
          endTree,
          ...(repoId && { repoId }),
          ...(headCommit && { startHeadCommitSha: headCommit }),
        };
        return {
          treeRef,
          files: files.map((file) => ({
            ...file,
            ...(repoId && { repoId }),
            ...(repoName && { repoName }),
          })),
        };
      },
    );
    const files = read.flatMap((each) => each.files).sort(byRepositoryAndPath);
    return {
      files,
      totalInsertions: files.reduce((sum, file) => sum + file.insertions, 0),
      totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
      capturedAt: now(),
      treeRefs: read.map((each) => each.treeRef),
    };
  };

  return {
    open: ({ scope, chatId, messageId, ranBefore, startOnWord }) => {
      const worktree = JSON.stringify([scope.projectId, scope.worktreeId]);
      const key = JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
      const starting = new AbortController();
      const ending = new AbortController();
      const rests = (): boolean => {
        const until = resting.get(worktree);
        if (until === undefined) return false;
        if (now() < until) return true;
        resting.delete(worktree);
        return false;
      };
      const reading = (): (() => void) => {
        const began = ++reads;
        return () => {
          const counted = slow.get(worktree);
          if (counted !== undefined && began < counted) return;
          slow.set(worktree, ++reads);
          if (counted !== undefined)
            resting.set(worktree, now() + DAEMON_CHAT_TURN_DIFF_BACKOFF_MS);
        };
      };
      const held = kept.get(key);
      const earlier = held?.messageId === messageId ? held : undefined;
      let trees = earlier?.trees;
      let usable = !startOnWord;
      let overtaken = false;
      const readTrees = (): Promise<void> =>
        earlier || ranBefore || rests()
          ? Promise.resolve()
          : bounded(
              'start',
              starting,
              timeoutMs,
              (signal) =>
                options.rewrites.outside(
                  {
                    workspaceId: scope.projectId,
                    worktreeId: scope.worktreeId,
                  },
                  () => readStart(scope, signal),
                ),
              reading(),
            ).then((read) => {
              if (read) slow.delete(worktree);
              if (read && read.length > 0 && !overtaken) trees = read;
            });
      let begun: Promise<boolean> | undefined;
      const keep = (read: readonly StartTree[]): void => {
        const signal = AbortSignal.timeout(STORE_TIMEOUT_MS);
        const keepOne = async (start: StartTree): Promise<void> => {
          const { checkout, identity, tree } = start;
          if ((await checkoutsFor(signal).identity(checkout)) === identity)
            await persist(scope, checkout, tree, signal);
        };
        for (const start of read) keepOne(start).catch(() => undefined);
      };
      const cancel = (): void => {
        overtaken = true;
        starting.abort();
        ending.abort();
      };
      let mine: { readonly messageId: string } | undefined;
      const started = startOnWord ? Promise.resolve() : readTrees();
      return {
        started,
        begin: (live) => {
          if (!startOnWord) return Promise.resolve(trees !== undefined);
          begun ??=
            overtaken || (live && !live())
              ? Promise.resolve(false)
              : readTrees().then(() => {
                  if (overtaken || (live && !live())) {
                    overtaken = true;
                    return false;
                  }
                  usable = true;
                  if (trees && !earlier) keep(trees);
                  return trees !== undefined;
                });
          return begun;
        },
        cancel,
        forget: () => {
          cancel();
          if (!earlier && mine && kept.get(key) === mine) kept.delete(key);
        },
        accept: () => {
          kept.delete(key);
          const prompt = { messageId, ...(trees && { trees }) };
          mine = prompt;
          kept.set(key, prompt);
          for (const oldest of kept.keys()) {
            if (kept.size <= KEPT_PROMPTS) break;
            kept.delete(oldest);
          }
          if (trees && !earlier) keep(trees);
        },
        end: async (stoppedForMs) => {
          if (startOnWord && !usable) {
            overtaken = true;
            starting.abort();
          }
          const starts = usable ? trees : undefined;
          if (!starts || rests()) return undefined;
          const stopped = stoppedForMs !== undefined;
          const limitMs = stopped
            ? Math.min(timeoutMs, stoppedTimeoutMs - stoppedForMs)
            : timeoutMs;
          if (limitMs <= 0) return undefined;
          const turn = await bounded(
            'end',
            ending,
            limitMs,
            (signal) => readEnd(starts, signal),
            stopped ? undefined : reading(),
          );
          if (!turn) return undefined;
          slow.delete(worktree);
          return {
            store: (write) => {
              const previous = storing.get(key) ?? Promise.resolve();
              const stored = previous.then(async () => {
                await bounded(
                  'store',
                  new AbortController(),
                  STORE_TIMEOUT_MS,
                  async (signal) => write(await compare(scope, turn, signal)),
                );
              });
              storing.set(key, stored);
              void stored.then(() => {
                if (storing.get(key) === stored) storing.delete(key);
              });
              return stored;
            },
          };
        },
      };
    },
  };
}
