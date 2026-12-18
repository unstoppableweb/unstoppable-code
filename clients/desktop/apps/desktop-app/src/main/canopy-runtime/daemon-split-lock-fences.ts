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

/**
 * How long a Split PR start waits for the daemon to confirm its fence. The
 * measured publish round trip is a few milliseconds (p95 7.5 ms under load),
 * so this bound only trips when the daemon is stuck or gone.
 */
export const MUTATION_FENCE_ACK_TIMEOUT_MS = 2_000;

/**
 * How long a fence confirm waits to establish or recover the owner session
 * when it is not yet open (process inspection, descriptor probe, handshake,
 * lease acquisition). A warm session resolves immediately.
 */
export const MUTATION_FENCE_SESSION_TIMEOUT_MS = 10_000;

/**
 * How many times a worktree hold confirm is sent before it fails (CAN-10392).
 * Only a timeout is sent again: a loaded daemon answers late, and a later
 * attempt queues behind the late answer.
 */
export const MUTATION_FENCE_HOLD_CONFIRM_ATTEMPTS = 3;

const PUBLISH = 'core.mutationFence.publish';
const ACTIVITY = 'core.mutationFence.activity';
const REGISTRATION = 'split-lock-fences';

/** The open activity stream, as the publisher holds it. */
type FenceActivityHandle = Pick<
  CanopyClientStreamHandle<CoreMutationFenceActivityItem, unknown>,
  'close'
>;

/** A frame of the daemon's write activity stream, as the publisher reads it. */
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

/** The slice of the owner client the publisher uses. */
export interface FenceOwnerClient {
  /** The connection's advertised revisions, fixed for its life. */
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

/** The slice of an owner session the publisher uses. */
export interface FenceOwnerSession {
  /** Aborts once the session ends, as when its daemon stops or restarts. */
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
  /** Whether this app spawned the running daemon, so it may be its owner. */
  ownerPossible(): boolean;
  /** Opens or reuses the owner session. */
  ownerSession(options?: {
    readonly reprobe?: boolean;
  }): Promise<FenceOwnerSession>;
  /** The refusal that means this app is not the daemon's owner after all. */
  isOwnerUnavailable(error: unknown): boolean;
  /** The split locks held now. */
  locks(): HeldSplitLock[];
  ackTimeoutMs?: number;
  /**
   * How long a fence confirm waits to establish a cold owner session before
   * publishing. Defaults to `MUTATION_FENCE_SESSION_TIMEOUT_MS` (or
   * `ackTimeoutMs` when `ackTimeoutMs` is explicitly configured).
   */
  sessionTimeoutMs?: number;
  /**
   * Notifies when the app reaches or leases a live daemon, so `keepObserved`
   * wakes immediately instead of sleeping through startup backoff.
   */
  onDaemonReady?(listener: () => void): () => void;
  /** A hold confirm that failed; logged without altering the rejection. */
  onHoldFailed?(error: unknown): void;
  /** A release that could not be delivered; the daemon keeps that fence. */
  onReleaseFailed?(error: unknown): void;
  /** Backoff while no owner session can be had: first and longest wait. */
  retryInitialMs?: number;
  retryMaxMs?: number;
  /** How often a live owner session is looked at again. */
  recheckMs?: number;
  /**
   * A daemon write counts as activity on its worktree, at a time no later
   * than this app's own clock. Called synchronously, so the touch is queued
   * before anything that drains touches can start; it settles once the
   * activity is recorded, and a write counts only after that.
   */
  onActivity?(write: CoreMutationFenceWrite): Promise<void>;
  /**
   * Runs after each new owner lease's snapshot is acknowledged, once the
   * lease has settled: it can neither delay nor fail the lease, and a throw
   * is logged.
   */
  afterSnapshot?(this: void): void;
  /**
   * Runs asynchronously once the same owner client has BOTH an acknowledged
   * fence snapshot and an open activity stream, so callers waiting on
   * `awaitingOwner` readiness can retry immediately.
   */
  onFenceReady?(this: void): void;
  now?: () => number;
}

export interface SplitLockFencePublisher {
  /** Resolves once the daemon fences `held`, or at once with no owner. */
  confirmLocked(held: HeldSplitLock): Promise<void>;
  /** Publishes a release; never throws. */
  released(held: HeldSplitLock): void;
  /**
   * Resolves once the daemon fences `held` with an archive or Auto Delete
   * hold, or at once with no owner. Each confirm needs a matching release.
   */
  confirmHold(held: HeldSplitLock, hold: WorkspaceTargetHold): Promise<void>;
  /** Releases one confirm; the last one publishes the release. Never throws. */
  releaseHold(held: HeldSplitLock, hold: WorkspaceTargetHold): void;
  /** Publishes a snapshot on every new lease of `session`. */
  observe(session: FenceOwnerSession): void;
  /**
   * Observes the owner session from now on, and each one that replaces it
   * after a daemon restart, with no lock activity or user action, so the
   * daemon never waits for a snapshot it could have. Resolves once `stop`
   * aborts.
   */
  keepObserved(stop: AbortSignal): Promise<void>;
}

/** Resolves after `ms`, or sooner once `signal` aborts; at once if it has. */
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

/** The daemon refused a new Auto Delete hold over a write still running. */
function isBusyRefusal(error: unknown): boolean {
  return (
    isRecord(error) &&
    isRecord(error.payload) &&
    error.payload.code === 'core.mutationFence.busy'
  );
}

type PublishRevision = NonNullable<CoreMutationFencePublishParams['revision']>;

/**
 * The publish revision to send the client's daemon (protocol rule 5): the
 * highest both serve. A daemon that advertises neither revision 2 nor 3 gets
 * revision 1 publishes, whose acks never name writes.
 */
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

/** The holds a daemon below revision 3 serves; it is sent no other. */
const HOLDS_BEFORE_DATA_CLEANUP: ReadonlySet<MutationFenceHold> = new Set([
  'splitLock',
  'archive',
  'autoDelete',
]);

/**
 * A publish for a daemon below revision 3: only the holds it serves are kept,
 * so dataCleanup, and any hold added later, never reach it.
 */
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

/** An owner ack, and whether it was a revision 2 one that names writes. */
interface FenceAck {
  readonly result: CoreMutationFencePublishResult;
  readonly checksWrites: boolean;
}

/**
 * The daemon did not confirm a fence in time. Transient: the daemon is busy
 * or still starting, so it asks the person to try again (CAN-10392).
 */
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

/**
 * Electron main's split-lock fences on the daemon it owns (CAN-4730 E2-G):
 * a snapshot of every held lock on each new owner lease, then each lock and
 * release as it happens, in order and with rising epochs. Only an app that
 * spawned the daemon publishes; otherwise nothing is sent and the split lock
 * behaves as before.
 */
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
  // Archive and Auto Delete holds, counted: archives of one worktree nest.
  const holds = new Map<
    string,
    { target: CoreMutationFenceTarget; count: number }
  >();
  const fencedNow = (): CoreMutationFenceTarget[] => [
    ...options.locks().map((held) => target(held)),
    ...Array.from(holds.values(), (entry) => entry.target),
  ];
  const now = options.now ?? Date.now;
  /**
   * The daemon's time on the last write recorded as activity for each
   * worktree, as the daemon sent it. Matched exactly, so a skewed or bad time
   * can never make a later report look new forever. A write counts only once
   * its activity is recorded: one whose recording failed or is still running
   * holds Auto Delete back until it is.
   */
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
  /**
   * The open activity stream and the client it is open on. While none is
   * open (or while `openStream` is still pending), the daemon admits no write.
   */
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
        } catch {
          // Readiness listeners must not interfere with fence maintenance.
        }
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
    // Transport replacement on a same-lease resume (or recovery after a failed
    // recovery snapshot): republish the snapshot on the live client so both
    // `onFenceReady` and `afterSnapshot` fire once acknowledged.
    void publishTrackedSnapshot(client, session).catch(() => undefined);
  };
  /**
   * Opens the stream on the session's own client, the same object for as
   * long as one connection lasts, so a lease issue or a later look keeps a
   * live stream instead of replacing it.
   */
  const followActivity = async (session: FenceOwnerSession): Promise<void> => {
    let client: FenceOwnerClient;
    try {
      client = session.client;
    } catch {
      // The session's client is gone, as after a daemon restart; the next
      // lease or look at the session opens the stream.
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
      // Writes stay refused; the next look at the session opens it again.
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
      // A revision only when advertised (protocol rule 5). Unadvertised, a
      // daemon that predates it fences as it did before revision 2, and one
      // that serves it unadvertised admits no write for a revision 1 set.
      const revision = publishRevision(client);
      // Below revision 3 the daemon has no dataCleanup hold: it is left out,
      // and a change that named nothing else is not sent at all.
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
    // A refused change leaves the daemon waiting for a whole set: send one
    // snapshot of the locks held. A refused snapshot is not resent, and a
    // busy refusal leaves the daemon's set as it was.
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
        // Quit while the request was out: start no wait at all.
        if (stop.aborted) break;
        if (session && !session.signal.aborted) {
          delayMs = initialMs;
          // An activity stream that ended opens again; writes wait meanwhile.
          void followActivity(session);
          // A session whose lease gave up stays open until the next request
          // replaces it, so look again now and then as well as when it ends.
          // A live session is reused, so its next look sends nothing.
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

  /** The daemon's ack, or undefined when this app is not its owner. */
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
      await fence(target(held));
    },
    released: (held): void => release(target(held)),
    confirmHold: async (held, hold) => {
      const fenced = target(held, hold);
      const entry = holds.get(holdKey(fenced));
      if (entry) entry.count += 1;
      else holds.set(holdKey(fenced), { target: fenced, count: 1 });
      let acked: FenceAck | undefined;
      // A timed-out attempt is sent again on the same counted hold, so no
      // release goes out between attempts: the daemon's set is not counted,
      // and a release published after a re-fence would drop the hold.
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
      // A revision 1 ack can't name a write this app hasn't counted, so
      // Auto Delete waits for a daemon that advertises revision 2.
      if (!acked.checksWrites)
        throw new Error(
          "The daemon can't report writes to this worktree, so it was not deleted.",
        );
      // A write the daemon admitted whose report has not arrived yet: count
      // it now and skip this Auto Delete, so nothing is deleted past it.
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

/**
 * Once the owner is disposed for good, no new lock can be fenced: every
 * acquire is refused, and the refusal is never replaced in this process.
 */
function refuseLocksAfterOwner(): void {
  setSplitLockFenceConfirmer(() =>
    Promise.reject(new Error('The daemon owner has been disposed.')),
  );
  setWorkspaceTargetHoldConfirmer(() =>
    Promise.reject(new Error('The daemon owner has been disposed.')),
  );
}

/** Confirms each new split lock through `publisher` and publishes each release. */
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
        // A late fence still lands; its release is queued behind it.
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

/** The owner session as the publisher sees it. */
export function ownerFenceSession(
  session: ElectronDaemonSession<ElectronDaemonOwnerClient>,
): FenceOwnerSession {
  return {
    signal: session.signal,
    // The live client: lease recovery replaces it within one session.
    get client(): FenceOwnerClient {
      return session.client;
    },
    lease: {
      register: (key, issue) =>
        session.lease.register(key, (lease, rawClient) => {
          // ElectronDaemonSession.client returns a guarded Proxy around the
          // underlying lease client; unify on the guarded client when it wraps
          // this same connection so snapshot ack and activity stream identity
          // agree in production.
          let client: FenceOwnerClient = rawClient;
          try {
            const live = session.client;
            if (live.manifest === rawClient.manifest) {
              client = live;
            }
          } catch {
            // Session closed or reconnecting; keep rawClient for this callback.
          }
          return issue(lease, client);
        }),
    },
  };
}

/**
 * A daemon write that could not be recorded as activity. It stays
 * uncounted, so Auto Delete skips its worktree until a later touch records
 * it.
 */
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

/**
 * Monotonic generation incremented each time the daemon mutation fence reaches
 * readiness (same owner client has both an acknowledged snapshot and an open
 * activity stream). Callers can compare generations across an in-flight RPC so
 * a readiness signal delivered before an earlier `awaitingOwner` refusal is
 * never missed.
 */
export function getDaemonMutationFenceReadyGeneration(): number {
  return mutationFenceReadyGeneration;
}

/**
 * Subscribe to daemon mutation-fence readiness notifications emitted once the
 * same owner client has both an acknowledged snapshot and an open activity
 * stream.
 */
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
    } catch {
      // Readiness listeners must not interfere with fence maintenance.
    }
  }
}

/**
 * Main startup: fence the daemon this app owns for every split lock. The
 * watch and its listeners stop when the owner is disposed at quit, alongside
 * the owner session itself, and a lock taken after that is refused.
 */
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
    // Worktrees whose data was deleted while no hold could be published are
    // held, removed and released again on each new owner lease.
    // Loaded on use, so the fence starts without the cleanup modules.
    afterSnapshot: () => {
      import('../lib/worktree-data-purge-queue')
        .then(
          ({ listWorktreePageThroughCore, sweepPendingWorktreeDataPurges }) =>
            sweepPendingWorktreeDataPurges(listWorktreePageThroughCore),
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
      // Stopped first: a later owner disposal still refuses new locks.
      else
        ownerLifetime.addEventListener('abort', refuseLocksAfterOwner, {
          once: true,
        });
    },
    { once: true },
  );
  return (): void => stop.abort();
}
