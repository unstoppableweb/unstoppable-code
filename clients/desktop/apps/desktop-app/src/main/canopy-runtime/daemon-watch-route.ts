import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  type CanopyClientStreamOptions,
} from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyStreamFrame,
  type CanopyStreamHandle,
  type CanopyStreamOptions,
} from '@canopy/core-runtime';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  WorkerFilesystemWatchErrorSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyStreamEnd,
  type CanopyStreamItem,
  type WorkerFilesystemWatchParams,
} from '@canopy/protocol/canopy-core';
import { DAEMON_FILES_EXCLUDED_WORKSPACE_IDS } from './daemon-files-route';
import type {
  DaemonFilesRouteOptions,
  DaemonFilesRouteSender,
} from './daemon-files-route';
import {
  evaluateLocalRouteTarget,
  resolveReadRoutePlatform,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

type Item = CanopyStreamItem<'worker.filesystem.watch'>;
type End = CanopyStreamEnd<'worker.filesystem.watch'>;
type Frame = CanopyStreamFrame<Item, End>;
type WatchError = NonNullable<End['error']>;
type Handle = CanopyStreamHandle<Item, End>;

/**
 * Per-platform production selection for the daemon filesystem watch route
 * (CAN-3166). Windows (CAN-9905) runs the same watch registry in the daemon
 * as in process, qualified natively by CAN-5915, and closing a stream
 * unsubscribes on the daemon, which closes the directory handle so the
 * worktree can be removed. The packaged Windows smoke checks both.
 */
export const DAEMON_WATCH_PLATFORMS: Readonly<
  Record<ReadRoutePlatform, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Whether this host routes filesystem watches to the daemon. */
export function isDaemonWatchSelected(
  platform: ReadRoutePlatform | null = resolveReadRoutePlatform(),
): boolean {
  return platform !== null && DAEMON_WATCH_PLATFORMS[platform] === true;
}

export interface DaemonWatchRouteFallback {
  /**
   * Opens the in-process watch. At open time the route returns it as-is, so
   * it delivers to the caller's consumer. `relay`: a mid-stream hand-off; the
   * route consumes the handle's frames itself and re-emits them on the
   * handle the consumer already holds. Open the watch with `relay` as its
   * ONLY `onFrame` (never the consumer's, or every frame arrives twice), so
   * no frame, an early `end` included, is emitted before the route listens.
   */
  readonly direct: (mode?: {
    readonly relay: (frame: Frame) => void;
  }) => Promise<{ handle: Handle; attached: Promise<void> }>;
}

export interface DaemonWatchClient {
  readonly signal?: AbortSignal;
  readonly manifest?: Pick<ElectronDaemonClient['manifest'], 'has'>;
  openStream(
    name: 'worker.filesystem.watch',
    params: WorkerFilesystemWatchParams,
    options?: CanopyClientStreamOptions<Frame>,
  ): Promise<Handle>;
}

export interface DaemonWatchRouteOptions extends Pick<
  DaemonFilesRouteOptions,
  'lifetime' | 'workspaceType' | 'resolveWorktreeTargetIds'
> {
  readonly hostContext: () => Promise<{ readonly authorityId: string }>;
  readonly connections: () => {
    get(
      caller: CanopyCallerDescriptor,
      owner: AbortSignal,
    ): Promise<{
      readonly client: DaemonWatchClient;
    }>;
  };
  /** Host-owned, abortable backoff; must yield even on repeated immediate refusals. */
  readonly waitToReopen: (
    signal: AbortSignal,
    attempt?: number,
  ) => Promise<void>;
  /** Overrides host platform detection; defaults to the running platform. */
  readonly platform?: ReadRoutePlatform | null;
  /** Test seam: the clock for the churn window; `Date.now` by default. */
  readonly now?: () => number;
  /** Shared daemon reachability latch and fallback reporting. */
  readonly reachability?: {
    readonly isLatched: () => boolean;
    readonly noteFallback: (reason: BackgroundServiceUnreachableReason) => void;
  };
}

export interface DaemonWatchRoute {
  open(
    params: WorkerFilesystemWatchParams,
    options: CanopyStreamOptions<Frame>,
    request: { readonly sender: DaemonFilesRouteSender },
    fallback?: DaemonWatchRouteFallback,
  ): Promise<{ handle: Handle; attached: Promise<void> }>;
}

/**
 * Once a watch is open, consecutive unreachable reopens before it leaves the
 * daemon: to the in-process watch when the caller gave a fallback, else with
 * a retryable end so the consumer reopens (and the open-time fallback runs).
 */
export const MAX_UNREACHABLE_REOPENS = 5;
/** Latched reopen waits before a watch without a fallback ends retryably. */
export const MAX_LATCHED_REOPEN_WAITS = 30;
/**
 * Consecutive reopenable refusals (for example `resource_exhausted` while
 * other windows hold every stream slot) before the watch leaves the daemon,
 * as for MAX_UNREACHABLE_REOPENS.
 */
export const MAX_REFUSED_REOPENS = 5;
/**
 * A reattached stream that drops sooner than this counts as churn: the
 * recovery bounds and backoff carry over instead of starting fresh, so a
 * daemon that accepts and then promptly ends the stream cannot loop forever.
 */
export const STABLE_REATTACH_MS = 30_000;
/** Consecutive quick drops before the watch leaves the daemon. */
export const MAX_CHURN_REATTACHES = 5;

/** A reopened stream that ended before openStream resolved. */
class EndedBeforeOpen extends Error {
  constructor() {
    super('The filesystem watch ended before it opened.');
  }
}

const REOPEN_ELSEWHERE: WatchError = {
  kind: 'unavailable',
  message: 'The background service is unavailable; reopen the watch.',
  retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
};

function isWatchFallbackError(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (!payload) return false;
  if (payload.kind === 'capability_unavailable') return true;
  if (payload.kind === 'resource_exhausted') return true;
  return (
    payload.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

function payloadOf(error: unknown): WatchError {
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  ) {
    const parsed = WorkerFilesystemWatchErrorSchema.safeParse(error.payload);
    if (parsed.success) return parsed.data;
  }
  return {
    kind: 'internal',
    message: 'The daemon filesystem watch failed.',
    retry: { kind: 'never' },
  };
}

function canReopen(error: CanopyErrorPayload | null): boolean {
  return (
    error === null ||
    error.kind === 'unavailable' ||
    error.kind === 'resource_exhausted' ||
    error.kind === 'cancelled' ||
    error.code === 'worker.filesystem.watch.snapshotRequired'
  );
}

/**
 * Production route for `worker.filesystem.watch` (CAN-3166). Selected on macOS,
 * Linux and Windows for eligible local window file-tree watches, using CAN-5892's
 * APP_LEASE_STREAM_LIMIT and falling back to the direct in-process watch when
 * unselected, non-routable, latched, unreachable, or unadvertised.
 */
export function createDaemonWatchRoute(
  route: DaemonWatchRouteOptions,
): DaemonWatchRoute {
  return {
    async open(
      params,
      options,
      request,
      fallback,
    ): Promise<{ handle: Handle; attached: Promise<void> }> {
      const platform =
        route.platform === undefined
          ? resolveReadRoutePlatform()
          : route.platform;
      if (!isDaemonWatchSelected(platform)) {
        if (fallback) return fallback.direct();
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: 'This filesystem watch has no daemon route.',
          retry: { kind: 'never' },
        });
      }
      if (route.reachability?.isLatched()) {
        if (fallback) return fallback.direct();
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The background service is currently unavailable.',
          retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
        });
      }
      const target = evaluateLocalRouteTarget({
        shape: 'worktree',
        scope: params.scope,
        caller: options.caller,
        senderId: request.sender.id,
        lookups: {
          workspaceType: route.workspaceType,
          resolveWorktreeTargetIds: route.resolveWorktreeTargetIds,
          excludedWorkspaceIds: DAEMON_FILES_EXCLUDED_WORKSPACE_IDS,
          routedWorkspaceTypes: new Set([
            'single-repo',
            'multi-repo',
            'cowork',
          ]),
        },
      });
      if (!target || target.shape !== 'worktree') {
        if (fallback) return fallback.direct();
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: 'This filesystem watch has no daemon route.',
          retry: { kind: 'never' },
        });
      }
      const controller = new AbortController();
      const owner = route.lifetime.ownerFor(request.sender);
      const signal = AbortSignal.any([
        owner,
        controller.signal,
        ...(options.signal ? [options.signal] : []),
      ]);
      let current: Handle | undefined;
      // The in-process watch a recovering stream handed off to; then the
      // daemon is not contacted again for this watch.
      let delegate: Handle | undefined;
      let attempt = 0;
      const now = route.now ?? Date.now;
      // Watch-scoped, unlike the per-recovery counters: when the stream last
      // (re)attached, and how many drops in a row came too soon after one.
      let attachedAt: number | undefined;
      let churn = 0;
      // Each attach is one drop at most: recover() can be re-entered for the
      // same attach (the onFrame end and the recovery's own retrigger), and
      // only the first entry per attach may count it.
      let attachSeq = 0;
      let countedSeq = -1;
      let finishInitial: () => void = () => undefined;
      const initialFinished = new Promise<void>((resolve) => {
        finishInitial = resolve;
      });
      let stopped = false;
      let attachedSettled = false;
      let resolveAttached: () => void = () => undefined;
      let rejectAttached: (error: Error) => void = () => undefined;
      const attached = new Promise<void>((resolve, reject) => {
        resolveAttached = resolve;
        rejectAttached = reject;
      });
      void attached.catch(() => undefined);
      const listeners = new Set<(frame: Frame) => void>();
      if (options.onFrame) listeners.add(options.onFrame);
      let consumption: 'push' | 'pull' | undefined = options.onFrame
        ? 'push'
        : undefined;
      let draining = false;
      const pending: Frame[] = [];
      let wake: (() => void) | undefined;
      const localEpoch = `electron-watch-${randomUUID()}`;
      let sequence = 0;
      const localCursor = (): { daemonEpoch: string; sequence: number } => ({
        daemonEpoch: localEpoch,
        sequence: ++sequence,
      });
      const drain = (): void => {
        if (draining) return;
        draining = true;
        try {
          while (listeners.size && pending.length) {
            const frame = pending.shift();
            if (!frame) continue;
            for (const listener of Array.from(listeners)) {
              try {
                listener(frame);
              } catch {
                // Match dispatcher handles: one consumer cannot break its siblings.
              }
            }
          }
        } finally {
          draining = false;
        }
      };
      const emit = (frame: Frame): void => {
        if (pending.length >= 1024 && frame.kind === 'item') {
          finish({
            kind: 'resource_exhausted',
            message: 'The filesystem watch consumer fell behind.',
            retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
          });
          return;
        }
        pending.push(frame);
        wake?.();
        wake = undefined;
        drain();
      };
      const rejectBeforeAttach = (error: CanopyErrorPayload | null): void => {
        if (attachedSettled) return;
        attachedSettled = true;
        rejectAttached(
          new CanopyOperationError(
            error ?? {
              kind: 'cancelled',
              message: 'The filesystem watch ended before attaching.',
              retry: { kind: 'never' },
            },
          ),
        );
      };
      const finish = (error: WatchError): void => {
        if (stopped) return;
        stopped = true;
        ++attempt;
        rejectBeforeAttach(error);
        signal.removeEventListener('abort', onAbort);
        controller.abort();
        // The client's close sends `core.events.unsubscribe`, which frees the
        // daemon's stream and lease slot (CAN-8067); never close the shared
        // window session here, which would cancel sibling streams.
        current?.close();
        delegate?.close();
        delegate = undefined;
        pending.length = 0;
        emit({
          kind: 'end',
          cursor: localCursor(),
          outcome: error.kind === 'cancelled' ? 'cancelled' : 'error',
          error,
        });
      };
      const onAbort = (): void =>
        finish({
          kind: 'cancelled',
          message: 'The filesystem watch was closed.',
          retry: { kind: 'never' },
        });
      signal.addEventListener('abort', onAbort, { once: true });
      let recovering: Promise<void> | undefined;
      const rescan = (): void => {
        const cursor = localCursor();
        emit({
          kind: 'item',
          cursor,
          item: {
            changeId: `${cursor.daemonEpoch}:${cursor.sequence}`,
            kind: 'overflow',
            relativePath: '',
            previousRelativePath: null,
            version: null,
            occurredAt: new Date().toISOString(),
          },
        });
      };
      const stopSilently = (): void => {
        if (stopped) return;
        stopped = true;
        ++attempt;
        signal.removeEventListener('abort', onAbort);
        controller.abort();
        current?.close();
        current = undefined;
        delegate?.close();
        delegate = undefined;
        pending.length = 0;
        listeners.clear();
      };
      /**
       * Moves an open watch to the in-process watch when the daemon is gone
       * for it (latched, or unreachable past the bound). The consumer keeps
       * this handle: it gets an overflow for the gap, then the direct frames.
       */
      const handOff = async (): Promise<boolean> => {
        if (!fallback || stopped) return false;
        // The relay is the in-process watch's own onFrame from its first
        // frame on; frames that arrive before the hand-off is in place wait
        // here, so none is lost (an early `end` included).
        let target: Handle | undefined;
        const early: Frame[] = [];
        const deliver = (frame: Frame): void => {
          if (stopped || delegate !== target) return;
          if (frame.kind === 'item') emit(frame);
          else
            finish(
              frame.error ?? {
                kind: 'cancelled',
                message: 'The filesystem watch was closed.',
                retry: { kind: 'never' },
              },
            );
        };
        const relay = (frame: Frame): void => {
          if (target === undefined) early.push(frame);
          else deliver(frame);
        };
        let direct: { handle: Handle; attached: Promise<void> };
        try {
          direct = await fallback.direct({ relay });
        } catch {
          return false;
        }
        if (stopped) {
          direct.handle.close();
          return true;
        }
        current?.close();
        current = undefined;
        delegate = target = direct.handle;
        void direct.attached.catch((error: unknown) => {
          if (delegate === direct.handle) finish(payloadOf(error));
        });
        rescan();
        for (const frame of early.splice(0)) deliver(frame);
        return true;
      };
      const accept = async (reopening: boolean): Promise<Handle> => {
        signal.throwIfAborted();
        let host: { readonly authorityId: string };
        try {
          host = await route.hostContext();
        } catch (error) {
          throw signal.aborted
            ? error
            : markUnreachable(error, 'host_unavailable');
        }
        signal.throwIfAborted();
        const session = await route
          .connections()
          .get({ ...options.caller, authorityId: host.authorityId }, owner);
        signal.throwIfAborted();
        if (
          session.client.manifest &&
          !session.client.manifest.has('streams', 'worker.filesystem.watch')
        )
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'The daemon does not serve filesystem watches.',
            retry: { kind: 'never' },
          });
        const token = ++attempt;
        current = undefined;
        let ended = false;
        const mapped = {
          ...params,
          scope: {
            workspaceId: target.workspaceId,
            worktreeId: target.worktreeId,
            authorityId: host.authorityId,
          },
        };
        const withoutCursor = { ...mapped };
        delete withoutCursor.cursor;
        let handle: Handle;
        try {
          handle = await session.client.openStream(
            'worker.filesystem.watch',
            reopening ? withoutCursor : mapped,
            {
              signal,
              metadata: options.metadata,
              onFrame: (frame): void => {
                if (stopped || ended || token !== attempt) return;
                if (frame.kind === 'item') emit(frame);
                else {
                  ended = true;
                  current = undefined;
                  rejectBeforeAttach(frame.error);
                  if (!canReopen(frame.error))
                    finish(frame.error ?? payloadOf(null));
                  else recover();
                }
              },
            },
          );
        } catch (error) {
          throw !signal.aborted && session.client.signal?.aborted
            ? markUnreachable(error, 'connection_lost')
            : error;
        }
        if (stopped || ended || token !== attempt) {
          handle.close();
          // A reopen the daemon accepted and then ended before openStream
          // resolved: never a silent return, or recover() would wait again
          // without counting it. It counts as churn.
          if (reopening && ended && !stopped && token === attempt)
            throw new EndedBeforeOpen();
        } else {
          current = handle;
          attachedAt = now();
          attachSeq += 1;
          // The wire exposes open acceptance, NOT native attachment, so a
          // change between acceptance and native attach can be missed
          // (CAN-4730). Until the wire carries an attach marker, every
          // accept, the first one included, is followed by this rescan: the
          // consumer re-reads the tree once per (re)attach.
          // Cost: one tree re-read per root per (re)attach, until CAN-4730.
          if (!attachedSettled) {
            attachedSettled = true;
            resolveAttached();
          }
          rescan();
        }
        return handle;
      };
      // Leaves the daemon for good: in process when there is a fallback,
      // else a retryable end the consumer reopens from.
      const leave = async (): Promise<void> => {
        if (!(await handOff())) finish(REOPEN_ELSEWHERE);
      };
      const recover = (): void => {
        if (stopped || recovering || delegate) return;
        // A drop soon after the last attach is churn; only a stream that
        // stayed up for STABLE_REATTACH_MS resets it.
        if (countedSeq !== attachSeq) {
          countedSeq = attachSeq;
          const quick =
            attachedAt !== undefined && now() - attachedAt < STABLE_REATTACH_MS;
          churn = quick ? churn + 1 : 0;
        }
        // No rescan while detached: the reattach (accept) or the hand-off
        // emits the one rescan that covers the gap.
        recovering = (async (): Promise<void> => {
          await initialFinished;
          if (churn >= MAX_CHURN_REATTACHES) {
            await leave();
            return;
          }
          // Churn keeps the backoff growing across reattaches.
          let retryAttempt = churn;
          let latchedWaits = 0;
          let unreachable = 0;
          let refused = 0;
          while (!stopped) {
            try {
              await route.waitToReopen(signal, retryAttempt++);
              if (stopped) return;
              if (route.reachability?.isLatched()) {
                // The latch is one-way for this session (beginRecovery), so
                // an open watch must not wait on it forever.
                if (fallback)
                  route.reachability.noteFallback('host_unavailable');
                if (await handOff()) return;
                if (++latchedWaits >= MAX_LATCHED_REOPEN_WAITS) {
                  finish(REOPEN_ELSEWHERE);
                  return;
                }
                continue;
              }
              await accept(true);
              if (current && !stopped) {
                return;
              }
            } catch (error) {
              if (stopped) return;
              if (error instanceof EndedBeforeOpen) {
                if (++churn >= MAX_CHURN_REATTACHES) {
                  await leave();
                  return;
                }
                continue;
              }
              const payload = payloadOf(error);
              const reason = daemonUnreachableReason(error);
              // The refusals that fall back at open (capability_unavailable,
              // resource_exhausted, lease lapsed) fall back here as well.
              if (reason === null && isWatchFallbackError(error)) {
                if (
                  payload.kind !== 'resource_exhausted' ||
                  ++refused >= MAX_REFUSED_REOPENS
                ) {
                  await leave();
                  return;
                }
                continue;
              }
              if (reason === null && !canReopen(payload)) {
                finish(payload);
                return;
              }
              if (reason === null) {
                unreachable = 0;
                if (++refused >= MAX_REFUSED_REOPENS) {
                  await leave();
                  return;
                }
                continue;
              }
              if (++unreachable >= MAX_UNREACHABLE_REOPENS) {
                route.reachability?.noteFallback(reason);
                await leave();
                return;
              }
            }
          }
        })().finally(() => {
          recovering = undefined;
          if (!stopped && !current && !delegate) recover();
        });
        void recovering.catch((error: unknown) => finish(payloadOf(error)));
      };
      const handle: Handle = {
        requestId: randomUUID(),
        openResult: {
          subscriptionId: randomUUID(),
          acceptedCursor: params.cursor ?? null,
        },
        frames: {
          async *[Symbol.asyncIterator](): AsyncGenerator<Frame> {
            if (consumption === 'push')
              throw new Error('Stream frames are consumed by onFrame.');
            consumption = 'pull';
            while (true) {
              const frame = pending.shift();
              if (frame) {
                yield frame;
                if (frame.kind === 'end') return;
              } else if (stopped) return;
              else
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
            }
          },
        },
        onFrame(next): () => void {
          if (consumption === 'pull')
            throw new Error(
              'Stream frames are consumed by the frames iterator.',
            );
          consumption = 'push';
          listeners.add(next);
          drain();
          return (): void => {
            listeners.delete(next);
          };
        },
        close: onAbort,
      };
      try {
        if (signal.aborted) {
          onAbort();
          signal.throwIfAborted();
        }
        const first = await accept(false);
        finishInitial();
        handle.requestId = first.requestId;
        handle.openResult = first.openResult;
        return { handle, attached };
      } catch (error) {
        finishInitial();
        if (!signal.aborted && fallback) {
          const reason = daemonUnreachableReason(error);
          if (reason !== null) {
            route.reachability?.noteFallback(reason);
            stopSilently();
            return fallback.direct();
          }
          if (isWatchFallbackError(error)) {
            stopSilently();
            return fallback.direct();
          }
        }
        const payload: WatchError = signal.aborted
          ? {
              kind: 'cancelled',
              message: 'The filesystem watch was closed.',
              retry: { kind: 'never' },
            }
          : payloadOf(error);
        // One terminal signal for a failed open: the rejection. The caller
        // never received this handle, so no end frame goes out as well.
        stopSilently();
        throw new CanopyOperationError(payload);
      }
    },
  };
}
