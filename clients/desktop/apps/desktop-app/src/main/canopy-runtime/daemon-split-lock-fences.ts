import type {
  CanopyClientStreamHandle,
  CanopyEffectiveManifest,
} from '@canopy/core-client';
import {
  CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION,
  CORE_MUTATION_FENCE_WRITES_SCHEMA_REVISION,
  type CoreMutationFenceActivityItem,
  type CoreMutationFencePublishParams,
  type CoreMutationFencePublishResult,
  type CoreMutationFenceTarget,
  type CoreMutationFenceWrite,
  type MutationFenceHold,
} from '@canopy/protocol/canopy-core';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isRecord } from '../lib/type-guards';
import { touchWorkspaceTarget } from '../lib/workspace-activity';
import {
  getSplitLockedWorktrees,
  onSplitLockChange,
  setSplitLockFenceConfirmer,
  type HeldSplitLock,
} from '../services/split-lock-service';
import { onElectronDaemonLeaseActive } from './electron-daemon-access';
import {
  daemonOwnerLifetime,
  getDaemonOwnerSession,
  isDaemonOwnerUnavailable,
  isDaemonPipelineOwnerPossible,
  type ElectronDaemonOwnerClient,
} from './electron-daemon-owner';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import {
  setWorkspaceTargetHoldConfirmer,
  type WorkspaceTargetHold,
} from '../lib/workspace-target-exclusion';

export const MUTATION_FENCE_ACK_TIMEOUT_MS = 2_000;

export const MUTATION_FENCE_SESSION_TIMEOUT_MS = 10_000;

export const MUTATION_FENCE_HOLD_CONFIRM_ATTEMPTS = 3;

const PUBLISH = 'core.mutationFence.publish';
const ACTIVITY = 'core.mutationFence.activity';
const REGISTRATION = 'split-lock-fences';

type FenceActivityHandle = Pick<
  CanopyClientStreamHandle<CoreMutationFenceActivityItem, unknown>,
  'close'
>;

export type FenceActivityFrame =
  | { kind: 'item'; item: CoreMutationFenceActivityItem }
  | { kind: 'end' };

type PublishBody =
  | { kind: 'snapshot'; fenced: CoreMutationFenceTarget[] }
  | {
      kind: 'change';
      fenced: CoreMutationFenceTarget[];
      released: CoreMutationFenceTarget[];
    };

export interface FenceOwnerClient {
  readonly manifest: Pick<CanopyEffectiveManifest, 'schemaRevisions'>;
  instruction(
    name: typeof PUBLISH,
    params: CoreMutationFencePublishParams,
  ): Promise<CoreMutationFencePublishResult>;
  openStream(
    name: typeof ACTIVITY,
    params: Record<string, never>,
    options: { onFrame: (frame: FenceActivityFrame) => void },
  ): Promise<FenceActivityHandle>;
}

export interface FenceOwnerSession {
  readonly signal: AbortSignal;
  readonly client: FenceOwnerClient;
  readonly lease: {
    register(
      key: string,
      issue: (lease: unknown, client: FenceOwnerClient) => void | Promise<void>,
    ): () => void;
  };
}

export interface SplitLockFencePublisherOptions {
  ownerPossible(): boolean;
  ownerSession(options?: {
    readonly reprobe?: boolean;
  }): Promise<FenceOwnerSession>;
  isOwnerUnavailable(error: unknown): boolean;
  locks(): HeldSplitLock[];
  ackTimeoutMs?: number;
  sessionTimeoutMs?: number;
  onDaemonReady?(listener: () => void): () => void;
  onHoldFailed?(error: unknown): void;
  onReleaseFailed?(error: unknown): void;
  retryInitialMs?: number;
  retryMaxMs?: number;
  recheckMs?: number;
  onActivity?(write: CoreMutationFenceWrite): Promise<void>;
  afterSnapshot?(this: void): void;
  onFenceReady?(this: void): void;
  now?: () => number;
}

export interface SplitLockFencePublisher {
  confirmLocked(held: HeldSplitLock): Promise<void>;
  released(held: HeldSplitLock): void;
  confirmHold(held: HeldSplitLock, hold: WorkspaceTargetHold): Promise<void>;
  releaseHold(held: HeldSplitLock, hold: WorkspaceTargetHold): void;
  observe(session: FenceOwnerSession): void;
  keepObserved(stop: AbortSignal): Promise<void>;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function target(
  held: HeldSplitLock,
  hold: CoreMutationFenceTarget['hold'] = 'splitLock',
): CoreMutationFenceTarget {
  return {
    workspaceId: held.workspaceId,
    worktreeId: held.worktreeId,
    hold,
  };
}

const holdKey = (fenced: CoreMutationFenceTarget): string =>
  `${fenced.workspaceId}\0${fenced.worktreeId}\0${fenced.hold}`;

function isBusyRefusal(error: unknown): boolean {
  return (
    isRecord(error) &&
    isRecord(error.payload) &&
    error.payload.code === 'core.mutationFence.busy'
  );
}

type PublishRevision = NonNullable<CoreMutationFencePublishParams['revision']>;

function publishRevision(
  client: FenceOwnerClient,
): PublishRevision | undefined {
  const advertised = client.manifest.schemaRevisions?.get(PUBLISH) ?? 1;
  if (advertised >= CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION)
    return CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION;
  if (advertised >= CORE_MUTATION_FENCE_WRITES_SCHEMA_REVISION)
    return CORE_MUTATION_FENCE_WRITES_SCHEMA_REVISION;
  return undefined;
}

const HOLDS_BEFORE_DATA_CLEANUP: ReadonlySet<MutationFenceHold> = new Set([
  'splitLock',
  'archive',
  'autoDelete',
]);

function withoutDataCleanup(body: PublishBody): PublishBody {
  const kept = (
    targets: CoreMutationFenceTarget[],
  ): CoreMutationFenceTarget[] =>
    targets.filter(({ hold }) => HOLDS_BEFORE_DATA_CLEANUP.has(hold));
  return body.kind === 'snapshot'
    ? { kind: 'snapshot', fenced: kept(body.fenced) }
    : {
        kind: 'change',
        fenced: kept(body.fenced),
        released: kept(body.released),
      };
}

interface FenceAck {
  readonly result: CoreMutationFencePublishResult;
  readonly checksWrites: boolean;
}

class FenceConfirmTimeoutError extends Error {
  constructor() {
    super('The fence was not confirmed in time.');
    this.name = 'FenceConfirmTimeoutError';
    classifyError(this, 'external.service_unavailable');
  }
}

function withTimeout<T>(run: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    run,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new FenceConfirmTimeoutError()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createSplitLockFencePublisher(
  options: SplitLockFencePublisherOptions,
): SplitLockFencePublisher {
  const ackTimeoutMs = options.ackTimeoutMs ?? MUTATION_FENCE_ACK_TIMEOUT_MS;
  const sessionTimeoutMs =
    options.sessionTimeoutMs ??
    (options.ackTimeoutMs !== undefined
      ? options.ackTimeoutMs
      : MUTATION_FENCE_SESSION_TIMEOUT_MS);
  let epoch = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const observed = new WeakSet<object>();
  const holds = new Map<
    string,
    { target: CoreMutationFenceTarget; count: number }
  >();
  const fencedNow = (): CoreMutationFenceTarget[] => [
    ...options.locks().map((held) => target(held)),
    ...Array.from(holds.values(), (entry) => entry.target),
  ];
  const now = options.now ?? Date.now;
  const reported = new Map<string, number>();
  const latest = new Map<string, number>();
  const report = (write: CoreMutationFenceWrite): void => {
    const key = `${write.workspaceId}\0${write.worktreeId}`;
    latest.set(key, write.at);
    const recorded = options.onActivity?.({
      workspaceId: write.workspaceId,
      worktreeId: write.worktreeId,
      at: Math.min(write.at, now()),
    });
    void Promise.resolve(recorded).then(
      () => {
        if (latest.get(key) === write.at) reported.set(key, write.at);
      },
      () => undefined,
    );
  };
  let activity:
    | { client: FenceOwnerClient; close: () => void; streamReady: boolean }
    | undefined;
  let snapshotAcked:
    | { session: FenceOwnerSession; client: FenceOwnerClient; seq: number }
    | undefined;
  let leasedSession: FenceOwnerSession | undefined;
  let snapshotInFlight:
    | {
        readonly session?: FenceOwnerSession;
        readonly client: FenceOwnerClient;
        readonly token: symbol;
      }
    | undefined;
  let snapshotSeq = 0;
  let readyNotifiedSeq = 0;
  let quit: AbortSignal | undefined;
  const maybeNotifyFenceReady = (
    session: FenceOwnerSession,
    client: FenceOwnerClient,
  ): void => {
    const currentSnapshot = snapshotAcked;
    const currentActivity = activity;
    if (
      session.signal.aborted ||
      quit?.aborted ||
      !currentSnapshot ||
      currentSnapshot.session !== session ||
      currentSnapshot.client !== client ||
      !currentActivity ||
      currentActivity.client !== client ||
      !currentActivity.streamReady ||
      readyNotifiedSeq === currentSnapshot.seq
    ) {
      return;
    }
    readyNotifiedSeq = currentSnapshot.seq;
    const onFenceReady = options.onFenceReady;
    if (onFenceReady)
      setImmediate(() => {
        if (
          session.signal.aborted ||
          quit?.aborted ||
          snapshotAcked !== currentSnapshot ||
          activity !== currentActivity ||
          !currentActivity.streamReady
        ) {
          return;
        }
        try {
          onFenceReady();
        } catch {}
      });
  };
  const noteSnapshotAcked = (
    session: FenceOwnerSession,
    client: FenceOwnerClient,
  ): void => {
    if (session.signal.aborted || quit?.aborted) return;
    snapshotSeq += 1;
    snapshotAcked = { session, client, seq: snapshotSeq };
    maybeNotifyFenceReady(session, client);
  };
  const scheduleAfterSnapshot = (session: FenceOwnerSession): void => {
    const afterSnapshot = options.afterSnapshot;
    if (!afterSnapshot || quit?.aborted || session.signal.aborted) return;
    setImmediate(() => {
      if (quit?.aborted || session.signal.aborted) return;
      try {
        afterSnapshot();
      } catch (error) {
        warnDataPurgeNotSwept(error);
      }
    });
  };
  const publishTrackedSnapshot = async (
    client: FenceOwnerClient,
    session?: FenceOwnerSession,
  ): Promise<void> => {
    const token = Symbol('fence-snapshot');
    snapshotInFlight = { session, client, token };
    try {
      await send(
        client,
        {
          kind: 'snapshot',
          fenced: fencedNow(),
        },
        session,
      );
      if (session) {
        scheduleAfterSnapshot(session);
      }
    } finally {
      if (snapshotInFlight?.token === token) {
        snapshotInFlight = undefined;
      }
    }
  };
  const ensureReplacementSnapshot = (
    session: FenceOwnerSession,
    client: FenceOwnerClient,
  ): void => {
    if (
      leasedSession !== session ||
      snapshotAcked?.client === client ||
      snapshotInFlight?.client === client
    ) {
      return;
    }
    void publishTrackedSnapshot(client, session).catch(() => undefined);
  };
  const followActivity = async (session: FenceOwnerSession): Promise<void> => {
    let client: FenceOwnerClient;
    try {
      client = session.client;
    } catch {
      return;
    }
    if (session.signal.aborted || quit?.aborted) return;
    if (activity?.client === client) {
      if (activity.streamReady) {
        ensureReplacementSnapshot(session, client);
      }
      return;
    }
    activity?.close();
    let handle: FenceActivityHandle | undefined;
    const opened = {
      client,
      close: (): void => handle?.close(),
      streamReady: false,
    };
    activity = opened;
    const ended = (): void => {
      if (activity !== opened) return;
      activity = undefined;
      readyNotifiedSeq = 0;
      opened.close();
    };
    try {
      handle = await client.openStream(
        ACTIVITY,
        {},
        {
          onFrame: (frame) => {
            if (activity !== opened) return;
            if (frame.kind === 'item') report(frame.item);
            else ended();
          },
        },
      );
    } catch {
      if (activity === opened) activity = undefined;
      return;
    }
    if (activity !== opened || session.signal.aborted || quit?.aborted) {
      handle.close();
      if (activity === opened) activity = undefined;
    } else {
      opened.streamReady = true;
      session.signal.addEventListener('abort', ended, { once: true });
      if (leasedSession === session && snapshotAcked?.client !== client) {
        ensureReplacementSnapshot(session, client);
      } else {
        maybeNotifyFenceReady(session, client);
      }
    }
  };

  const send = (
    client: FenceOwnerClient,
    body: PublishBody,
    session?: FenceOwnerSession,
  ): Promise<FenceAck> => {
    const run = queue.then(async (): Promise<FenceAck> => {
      const revision = publishRevision(client);
      const shaped =
        (revision ?? 1) >= CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION
          ? body
          : withoutDataCleanup(body);
      if (
        shaped.kind === 'change' &&
        shaped.fenced.length + shaped.released.length === 0 &&
        body.kind === 'change' &&
        body.fenced.length + body.released.length > 0
      )
        return {
          result: { acknowledged: true, epoch },
          checksWrites: revision !== undefined,
        };
      epoch += 1;
      const result = await client.instruction(
        PUBLISH,
        revision === undefined
          ? { ...shaped, epoch }
          : { ...shaped, epoch, revision },
      );
      if (body.kind === 'snapshot' && session) {
        noteSnapshotAcked(session, client);
      }
      return { result, checksWrites: revision !== undefined };
    });
    queue = run.catch(() => undefined);
    if (body.kind === 'change')
      run.catch((error: unknown) => {
        if (isBusyRefusal(error)) return;
        if (snapshotAcked?.client === client) snapshotAcked = undefined;
        void publishTrackedSnapshot(client, session).catch(() => undefined);
      });
    return run;
  };

  const observe = (session: FenceOwnerSession): void => {
    if (observed.has(session)) return;
    observed.add(session);
    session.signal.addEventListener(
      'abort',
      () => {
        if (snapshotAcked?.session === session) snapshotAcked = undefined;
        if (snapshotInFlight?.session === session) snapshotInFlight = undefined;
        if (leasedSession === session) leasedSession = undefined;
      },
      { once: true },
    );
    session.lease.register(REGISTRATION, async (_lease, client) => {
      leasedSession = session;
      if (snapshotAcked?.client === client) snapshotAcked = undefined;
      const snapshotRun = publishTrackedSnapshot(client, session);
      void followActivity(session);
      await snapshotRun;
    });
  };

  const ownerSession = async (sessionOptions?: {
    readonly reprobe?: boolean;
  }): Promise<FenceOwnerSession | undefined> => {
    if (!options.ownerPossible()) return undefined;
    try {
      const session = await options.ownerSession(sessionOptions);
      observe(session);
      return session;
    } catch (error) {
      if (options.isOwnerUnavailable(error)) return undefined;
      throw error;
    }
  };

  const keepObserved = async (stop: AbortSignal): Promise<void> => {
    const initialMs = options.retryInitialMs ?? 1_000;
    const maxMs = options.retryMaxMs ?? 30_000;
    const recheckMs = options.recheckMs ?? 5_000;
    quit = stop;
    let wake = new AbortController();
    let woken = false;
    const unsubscribeReady = options.onDaemonReady?.(() => {
      woken = true;
      wake.abort();
    });
    stop.addEventListener(
      'abort',
      () => {
        activity?.close();
        activity = undefined;
      },
      { once: true },
    );
    let delayMs = initialMs;
    let reprobe = false;
    try {
      while (!stop.aborted) {
        if (wake.signal.aborted) wake = new AbortController();
        woken = false;
        const session = await ownerSession(
          reprobe ? { reprobe: true } : undefined,
        ).catch(() => undefined);
        reprobe = false;
        if (stop.aborted) break;
        if (session && !session.signal.aborted) {
          delayMs = initialMs;
          void followActivity(session);
          await pause(recheckMs, AbortSignal.any([session.signal, stop]));
          continue;
        }
        if (woken) {
          delayMs = initialMs;
          reprobe = true;
          continue;
        }
        await pause(delayMs, AbortSignal.any([stop, wake.signal]));
        if (wake.signal.aborted && !stop.aborted) {
          delayMs = initialMs;
          reprobe = true;
          continue;
        }
        delayMs = Math.min(delayMs * 2, maxMs);
      }
    } finally {
      unsubscribeReady?.();
    }
  };

  const fence = async (
    fenced: CoreMutationFenceTarget,
  ): Promise<FenceAck | undefined> => {
    const session = await withTimeout(
      ownerSession({ reprobe: true }),
      sessionTimeoutMs,
    );
    if (!session) return undefined;
    return await withTimeout(
      send(
        session.client,
        {
          kind: 'change',
          fenced: [fenced],
          released: [],
        },
        session,
      ),
      ackTimeoutMs,
    );
  };
  const release = (released: CoreMutationFenceTarget): void => {
    void (async (): Promise<void> => {
      const session = await ownerSession();
      if (!session) return;
      await send(
        session.client,
        {
          kind: 'change',
          fenced: [],
          released: [released],
        },
        session,
      );
    })().catch((error: unknown) => options.onReleaseFailed?.(error));
  };

  return {
    confirmLocked: async (held) => {
      const ack = await fence(target(held));
      if (!ack?.result.acknowledged)
        throw new Error('The daemon did not confirm the split lock.');
    },
    released: (held): void => release(target(held)),
    confirmHold: async (held, hold) => {
      const fenced = target(held, hold);
      const entry = holds.get(holdKey(fenced));
      if (entry) entry.count += 1;
      else holds.set(holdKey(fenced), { target: fenced, count: 1 });
      let acked: FenceAck | undefined;
      for (let attempt = 1; ; attempt += 1) {
        try {
          acked = await fence(fenced);
          break;
        } catch (error) {
          if (
            error instanceof FenceConfirmTimeoutError &&
            attempt < MUTATION_FENCE_HOLD_CONFIRM_ATTEMPTS
          )
            continue;
          options.onHoldFailed?.(error);
          throw error;
        }
      }
      if (hold !== 'autoDelete' || !acked) return;
      if (!acked.checksWrites)
        throw new Error(
          "The daemon can't report writes to this worktree, so it was not deleted.",
        );
      for (const write of acked.result.writes ?? []) {
        if (
          write.workspaceId !== held.workspaceId ||
          write.worktreeId !== held.worktreeId ||
          reported.get(`${write.workspaceId}\0${write.worktreeId}`) === write.at
        )
          continue;
        report(write);
        throw new Error(
          'The daemon admitted a write to this worktree that was not counted yet.',
        );
      }
    },
    releaseHold: (held, hold): void => {
      const fenced = target(held, hold);
      const entry = holds.get(holdKey(fenced));
      if (!entry) return;
      entry.count -= 1;
      if (entry.count > 0) return;
      holds.delete(holdKey(fenced));
      release(fenced);
    },
    observe,
    keepObserved,
  };
}

function refuseLocksAfterOwner(): void {
  setSplitLockFenceConfirmer(() =>
    Promise.reject(new Error('The daemon owner has been disposed.')),
  );
  setWorkspaceTargetHoldConfirmer(() =>
    Promise.reject(new Error('The daemon owner has been disposed.')),
  );
}

export function connectSplitLockFences(
  publisher: SplitLockFencePublisher,
): () => void {
  if (daemonOwnerLifetime().aborted) {
    refuseLocksAfterOwner();
    return (): void => undefined;
  }
  const stopConfirming = setSplitLockFenceConfirmer((held) =>
    publisher.confirmLocked(held),
  );
  const stopReleasing = onSplitLockChange((event) => {
    if (!event.locked) publisher.released(event);
  });
  const stopHolding = setWorkspaceTargetHoldConfirmer(
    async (projectId, worktreeId, hold) => {
      const held = { workspaceId: projectId, worktreeId };
      try {
        await publisher.confirmHold(held, hold);
      } catch (error) {
        publisher.releaseHold(held, hold);
        throw error;
      }
      return (): void => publisher.releaseHold(held, hold);
    },
  );
  return (): void => {
    stopHolding();
    stopReleasing();
    stopConfirming();
  };
}

export function ownerFenceSession(
  session: ElectronDaemonSession<ElectronDaemonOwnerClient>,
): FenceOwnerSession {
  return {
    signal: session.signal,
    get client(): FenceOwnerClient {
      return session.client;
    },
    lease: {
      register: (key, issue) =>
        session.lease.register(key, (lease, rawClient) => {
          let client: FenceOwnerClient = rawClient;
          try {
            const live = session.client;
            if (live.manifest === rawClient.manifest) {
              client = live;
            }
          } catch {}
          return issue(lease, client);
        }),
    },
  };
}

function warnDataPurgeNotSwept(error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn('Failed to remove data deleted while the daemon was away.', {
    error: error instanceof Error ? error.message : String(error),
  });
}

function warnActivityNotCounted(error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn('Failed to record a daemon write as worktree activity.', {
    error: error instanceof Error ? error.message : String(error),
  });
}

function warnHoldNotConfirmed(error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(
    'Failed to confirm a worktree mutation fence hold on the daemon.',
    {
      error: error instanceof Error ? error.message : String(error),
    },
  );
}

let mutationFenceReadyGeneration = 0;
const mutationFenceReadyListeners = new Set<() => void>();

export function getDaemonMutationFenceReadyGeneration(): number {
  return mutationFenceReadyGeneration;
}

export function onDaemonMutationFenceReady(listener: () => void): () => void {
  mutationFenceReadyListeners.add(listener);
  return (): void => {
    mutationFenceReadyListeners.delete(listener);
  };
}

function notifyDaemonMutationFenceReady(): void {
  mutationFenceReadyGeneration += 1;
  for (const listener of Array.from(mutationFenceReadyListeners)) {
    try {
      listener();
    } catch {}
  }
}

export function installSplitLockFencePublisher(): () => void {
  if (daemonOwnerLifetime().aborted) {
    refuseLocksAfterOwner();
    return (): void => undefined;
  }
  const sessions = new WeakMap<object, FenceOwnerSession>();
  const adapt = (
    session: ElectronDaemonSession<ElectronDaemonOwnerClient>,
  ): FenceOwnerSession => {
    let adapted = sessions.get(session);
    if (!adapted) {
      adapted = ownerFenceSession(session);
      sessions.set(session, adapted);
    }
    return adapted;
  };
  const publisher = createSplitLockFencePublisher({
    ownerPossible: isDaemonPipelineOwnerPossible,
    ownerSession: async (sessionOptions) =>
      adapt(await getDaemonOwnerSession(sessionOptions)),
    isOwnerUnavailable: isDaemonOwnerUnavailable,
    locks: getSplitLockedWorktrees,
    onDaemonReady: onElectronDaemonLeaseActive,
    onHoldFailed: warnHoldNotConfirmed,
    onActivity: async ({ workspaceId, worktreeId, at }) => {
      try {
        await touchWorkspaceTarget(workspaceId, worktreeId, at);
      } catch (error) {
        warnActivityNotCounted(error);
        throw error;
      }
    },
    afterSnapshot: () => {
      import('../lib/worktree-data-purge-queue')
        .then(({ requestWorktreeDataPurgeSweep }) =>
          requestWorktreeDataPurgeSweep(),
        )
        .catch(warnDataPurgeNotSwept);
    },
    onFenceReady: notifyDaemonMutationFenceReady,
  });
  const stop = new AbortController();
  const ownerLifetime = daemonOwnerLifetime();
  const lifetime = AbortSignal.any([stop.signal, ownerLifetime]);
  void publisher.keepObserved(lifetime);
  const disconnect = connectSplitLockFences(publisher);
  lifetime.addEventListener(
    'abort',
    () => {
      disconnect();
      if (ownerLifetime.aborted) refuseLocksAfterOwner();
      else
        ownerLifetime.addEventListener('abort', refuseLocksAfterOwner, {
          once: true,
        });
    },
    { once: true },
  );
  return (): void => stop.abort();
}
