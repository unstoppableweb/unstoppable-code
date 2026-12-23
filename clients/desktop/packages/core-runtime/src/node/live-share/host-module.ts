import {
  CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_STREAM_DEFINITIONS,
  LIVE_SHARE_HOST_ERROR_CODES,
  LIVE_SHARE_HOST_MISSING_CONFIRM_MS,
  type LiveShareHostScope,
  type LiveShareHostShare,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_SHARE_FILE_READS_PER_SECOND,
  LIVE_SHARE_RANGE_READ_BURST_BYTES,
  LIVE_SHARE_RANGE_READ_BYTES_PER_SECOND,
  LIVE_SHARE_RANGE_READS_PER_SECOND,
} from '@canopy/protocol/live-share';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { LiveShareFileScope } from './file-scope';
import { createLiveShareLayoutHub, type LiveShareLayoutHub } from './layout';
import {
  liveShareNotAdmitted,
  type LiveShareHostGrantStore,
} from './host-grant-store';

/**
 * `core.liveShareHost.*` (CAN-10120): the host's grant list, viewer
 * admission and a viewer's scoped file reads. Every viewer operation admits
 * the relay attestation again against the list and checks that the shared
 * entry still exists, so a removed grant, a removed share or a deleted or
 * archived entry ends access on the next call (D3, P7). A file watch is
 * admitted again every 15 seconds and ends when that fails, so it doesn't
 * outlive the grant even when nothing tells the transport.
 */

export interface LiveShareHostModuleOptions {
  readonly store: LiveShareHostGrantStore;
  readonly files: LiveShareFileScope;
  /** Shared with the comment module; built from `store` and `files` if absent. */
  readonly admit?: LiveShareAdmit;
  readonly now?: () => number;
  /** How often an open stream is admitted again; 15 seconds by default. */
  readonly readmitIntervalMs?: number;
  /** The shares' followed layouts (CAN-10565); built from `files` if absent. */
  readonly layouts?: LiveShareLayoutHub;
  /**
   * How long an entry must stay gone, across two sweeps, before
   * `shares.endMissing` ends its share; a minute by default.
   */
  readonly missingConfirmMs?: number;
}

export const LIVE_SHARE_READMIT_INTERVAL_MS = 15_000;

/**
 * Admits a viewer's open stream again on a timer, one admission at a time,
 * and ends it the first time admission fails. Returns the stop function to
 * run when the stream closes.
 */
export function readmitWhileOpen(params: {
  readonly admit: () => Promise<unknown>;
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  readonly end: (error: unknown) => void;
}): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = (): void => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const next = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      params.admit().then(next, (error: unknown) => {
        if (stopped || params.signal.aborted) return;
        stop();
        params.end(error);
      });
    }, params.intervalMs);
    timer.unref?.();
  };
  params.signal.addEventListener('abort', stop, { once: true });
  next();
  return stop;
}

/** An error's `code`, wherever the error type keeps it. */
function errorCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  const payload: unknown =
    'payload' in error && typeof error.payload === 'object'
      ? error.payload
      : error;
  return typeof payload === 'object' && payload !== null && 'code' in payload
    ? payload.code
    : undefined;
}

/**
 * The payload a stream ends with when admission fails. Only a refusal says
 * the viewer isn't admitted; anything else (core-daemon unreachable, a
 * store or disk failure) ends it as unavailable, so the viewer reconnects.
 */
export function liveShareStreamEndError(
  error: unknown,
): CanopyOperationError['payload'] {
  if (errorCode(error) === LIVE_SHARE_HOST_ERROR_CODES.notAdmitted)
    return liveShareNotAdmitted().payload;
  return {
    kind: 'unavailable',
    message: 'Live share is unavailable right now.',
    retry: { kind: 'same_request', delayMs: 5_000 },
  };
}

/** A sliding one-second window per viewer device (D13: 20 reads a second). */
function createReadLimiter(now: () => number): (key: string) => boolean {
  const windows = new Map<string, number[]>();
  return (key) => {
    const at = now();
    const recent = (windows.get(key) ?? []).filter((t) => at - t < 1_000);
    if (recent.length >= LIVE_SHARE_FILE_READS_PER_SECOND) {
      windows.set(key, recent);
      return false;
    }
    recent.push(at);
    windows.set(key, recent);
    if (windows.size > 4_096) {
      for (const [entry, times] of windows)
        if (times.every((t) => at - t >= 1_000)) windows.delete(entry);
    }
    return true;
  };
}

/**
 * Range reads per viewer device (CAN-10565), apart from the 20 whole-file
 * reads: at most 32 a second, and a byte bucket of 16 MiB that refills at
 * 8 MiB a second, charged the asked length before the read. A video then
 * streams at up to 8 MiB a second and never takes the reads chat and file
 * views need.
 */
function createRangeLimiter(
  now: () => number,
): (key: string, bytes: number) => boolean {
  const devices = new Map<
    string,
    { times: number[]; tokens: number; at: number }
  >();
  return (key, bytes) => {
    const at = now();
    const device = devices.get(key) ?? {
      times: [],
      tokens: LIVE_SHARE_RANGE_READ_BURST_BYTES,
      at,
    };
    device.times = device.times.filter((t) => at - t < 1_000);
    device.tokens = Math.min(
      LIVE_SHARE_RANGE_READ_BURST_BYTES,
      device.tokens +
        ((at - device.at) / 1_000) * LIVE_SHARE_RANGE_READ_BYTES_PER_SECOND,
    );
    device.at = at;
    devices.set(key, device);
    if (
      device.times.length >= LIVE_SHARE_RANGE_READS_PER_SECOND ||
      device.tokens < bytes
    )
      return false;
    device.times.push(at);
    device.tokens -= bytes;
    if (devices.size > 4_096) {
      for (const [entry, state] of devices)
        if (
          state.times.every((t) => at - t >= 1_000) &&
          state.tokens >= LIVE_SHARE_RANGE_READ_BURST_BYTES
        )
          devices.delete(entry);
    }
    return true;
  };
}

/** Admits a viewer by the relay's attestation; refuses with `notAdmitted`. */
export type LiveShareAdmit = (
  viewer: LiveShareViewerIdentity,
) => Promise<LiveShareHostScope>;

/**
 * Admission against the host's grant list, refused too once the shared
 * entry is gone (existence rechecked at most once a second). Every
 * `core.liveShareHost.*` and `core.liveShareComment.*` viewer call runs it.
 */
export function createLiveShareAdmission(options: {
  readonly store: LiveShareHostGrantStore;
  readonly files: Pick<LiveShareFileScope, 'exists'>;
  readonly now?: () => number;
}): LiveShareAdmit {
  const { store, files } = options;
  const existence = new Map<string, { at: number; exists: boolean }>();
  const clock = options.now ?? Date.now;
  const entryExists = async (scope: LiveShareHostScope): Promise<boolean> => {
    const key = `${scope.projectId}\0${scope.entryId}`;
    const at = clock();
    const cached = existence.get(key);
    if (cached && at - cached.at < 1_000) return cached.exists;
    const exists = await files.exists(scope);
    existence.set(key, { at, exists });
    if (existence.size > 256) existence.clear();
    return exists;
  };
  return async (viewer) => {
    const scope = await store.admit(viewer);
    if (!(await entryExists(scope))) throw liveShareNotAdmitted();
    return scope;
  };
}

export function createLiveShareHostModule(
  options: LiveShareHostModuleOptions,
): RuntimeModule {
  const { store, files } = options;
  const allowRead = createReadLimiter(options.now ?? Date.now);
  const allowRange = createRangeLimiter(options.now ?? Date.now);
  const admit =
    options.admit ??
    createLiveShareAdmission({ store, files, now: options.now });
  const layouts =
    options.layouts ?? createLiveShareLayoutHub({ files, now: options.now });
  const readmitIntervalMs =
    options.readmitIntervalMs ?? LIVE_SHARE_READMIT_INTERVAL_MS;
  const clock = options.now ?? Date.now;
  const missingConfirmMs =
    options.missingConfirmMs ?? LIVE_SHARE_HOST_MISSING_CONFIRM_MS;
  /**
   * When each share's entry first read as gone, and last did, until it
   * reads present. In memory only: a daemon restart starts every wait over,
   * which can only delay an end, never cause one.
   */
  const missing = new Map<string, { since: number; last: number }>();
  /**
   * A sighting this long after the last starts the wait over. The owner's
   * confirming sweep lands a second after the interval, well inside it.
   */
  const missingStaleAfterMs = 2 * missingConfirmMs + 5_000;

  const limited = (viewer: LiveShareViewerIdentity): void => {
    if (!allowRead(`${viewer.grantId}\0${viewer.deviceId}`))
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        code: LIVE_SHARE_HOST_ERROR_CODES.rateLimited,
        message: 'Too many file reads. Try again in a moment.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
  };

  return defineRuntimeModule({
    name: 'core.liveShareHost',
    plane: 'core',
    definitions: {
      queries: CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS,
      instructions: CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS,
      streams: CORE_LIVE_SHARE_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.liveShareHost.share.get': ({ projectId, entryId }) =>
          store.get(projectId, entryId),
        'core.liveShareHost.shares.list': async () => ({
          shares: [...(await store.list())],
        }),
        'core.liveShareHost.endedShares.list': async () => ({
          endedShares: [...(await store.endedShares())],
        }),
        'core.liveShareHost.viewer.admit': ({ viewer }) => admit(viewer),
        'core.liveShareHost.files.roots': async ({ viewer }) => {
          const scope = await admit(viewer);
          limited(viewer);
          return files.roots(scope);
        },
        'core.liveShareHost.files.directory': async (
          { viewer, fileRootId, relativePath },
          { signal },
        ) => {
          const scope = await admit(viewer);
          limited(viewer);
          return files.directory(scope, fileRootId, relativePath, signal);
        },
        'core.liveShareHost.files.read': async ({
          viewer,
          fileRootId,
          relativePath,
        }) => {
          const scope = await admit(viewer);
          limited(viewer);
          return files.read(scope, fileRootId, relativePath);
        },
        // Admitted on every chunk, so a removed viewer's next chunk fails.
        'core.liveShareHost.files.readRange': async ({
          viewer,
          ...request
        }) => {
          const scope = await admit(viewer);
          if (
            !allowRange(`${viewer.grantId}\0${viewer.deviceId}`, request.length)
          )
            throw new CanopyOperationError({
              kind: 'resource_exhausted',
              code: LIVE_SHARE_HOST_ERROR_CODES.rateLimited,
              message: 'Too many file reads. Try again in a moment.',
              retry: { kind: 'same_request', delayMs: 250 },
            });
          return files.readRange(scope, request);
        },
      },
      instructions: {
        'core.liveShareHost.share.put': async (params) => {
          const share = await store.putShare(params);
          // A share back under an id that ended follows again (CAN-10565).
          layouts.reviveShare(share.shareId);
          return share;
        },
        'core.liveShareHost.share.remove': async ({ shareId }) => {
          const removed = await store.removeShare(shareId);
          // Its followed layout goes with it (CAN-10565).
          layouts.forgetShare(shareId);
          return { removed };
        },
        'core.liveShareHost.share.end': async (params) => {
          const ended = [...(await store.endShare(params))];
          for (const share of ended) layouts.forgetShare(share.shareId);
          return { ended };
        },
        // A share whose entry is gone, left behind when the entry went
        // without ending it (CAN-10738). It kept this computer advertising
        // live share and its viewers' rows listed, while admission refused
        // them. Only a definite absence counts: the entry missing from
        // records that read in full (an absent workspace index, manifest or
        // list reads as unknown). It must hold on two sweeps at least
        // missingConfirmMs apart, and close together: a sighting long after
        // the last starts the wait over.
        'core.liveShareHost.shares.endMissing': async () => {
          const at = clock();
          const ended: LiveShareHostShare[] = [];
          let recheckAfterMs: number | undefined;
          const listed = await store.list();
          for (const shareId of missing.keys())
            if (!listed.some((share) => share.shareId === shareId))
              missing.delete(shareId);
          for (const share of listed) {
            if (ended.some((done) => done.shareId === share.shareId)) continue;
            const gone = await files
              .entryGone({
                shareId: share.shareId,
                kind: share.kind,
                projectId: share.projectId,
                entryId: share.entryId,
                title: share.title,
              })
              .catch(() => false);
            if (!gone) {
              missing.delete(share.shareId);
              continue;
            }
            const seen = missing.get(share.shareId);
            const since =
              seen === undefined || at - seen.last > missingStaleAfterMs
                ? at
                : seen.since;
            missing.set(share.shareId, { since, last: at });
            if (at - since < missingConfirmMs || since === at) {
              const wait = Math.max(0, missingConfirmMs - (at - since));
              recheckAfterMs = Math.min(recheckAfterMs ?? wait, wait);
              continue;
            }
            for (const done of await store.endShare({
              projectId: share.projectId,
              entryId: share.entryId,
            })) {
              missing.delete(done.shareId);
              layouts.forgetShare(done.shareId);
              ended.push(done);
            }
          }
          return {
            ended,
            ...(recheckAfterMs !== undefined && { recheckAfterMs }),
          };
        },
        'core.liveShareHost.endedShares.settle': async ({ shareId }) => ({
          settled: await store.settleEndedShare(shareId),
        }),
        'core.liveShareHost.viewer.put': ({ shareId, viewerId, label }) =>
          store.putViewer(shareId, viewerId, label),
        'core.liveShareHost.viewer.remove': async ({ shareId, viewerId }) => ({
          removed: await store.removeViewer(shareId, viewerId),
        }),
        'core.liveShareHost.layout.publish': async ({
          projectId,
          entryId,
          layout,
        }) => {
          const published = await layouts.publish(async () => {
            const { share } = await store.get(projectId, entryId);
            if (!share) {
              layouts.forget(projectId, entryId);
              return null;
            }
            return {
              shareId: share.shareId,
              kind: share.kind,
              projectId: share.projectId,
              entryId: share.entryId,
              title: share.title,
            };
          }, layout);
          return { published };
        },
      },
      streams: {
        'core.liveShareHost.files.watch': async (
          { viewer, fileRootId, cursor },
          context,
          sink,
        ) => {
          const scope = await admit(viewer);
          limited(viewer);
          const close = await files.watch(
            scope,
            fileRootId,
            cursor,
            context,
            sink,
          );
          let closed = false;
          const closeOnce = (): void => {
            if (closed) return;
            closed = true;
            close?.();
          };
          const stop = readmitWhileOpen({
            admit: () => admit(viewer),
            intervalMs: readmitIntervalMs,
            signal: context.signal,
            end: (error) => {
              closeOnce();
              sink.end('error', liveShareStreamEndError(error));
            },
          });
          return (): void => {
            stop();
            closeOnce();
          };
        },
        'core.liveShareHost.layout.watch': async (
          { viewer },
          context,
          sink,
        ) => {
          // Not a file read: the session's 16 streams bound it, and a
          // refused open would leave the viewer not following.
          const scope = await admit(viewer);
          let ended = false;
          const unwatch = layouts.watch(scope.shareId, (layout) => {
            if (!ended) sink.emit({ layout });
          });
          const stop = readmitWhileOpen({
            admit: () => admit(viewer),
            intervalMs: readmitIntervalMs,
            signal: context.signal,
            end: (error) => {
              ended = true;
              unwatch();
              sink.end('error', liveShareStreamEndError(error));
            },
          });
          return (): void => {
            ended = true;
            stop();
            unwatch();
          };
        },
      },
    },
  });
}
