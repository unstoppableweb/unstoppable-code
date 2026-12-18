import {
  CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_STREAM_DEFINITIONS,
  LIVE_SHARE_HOST_ERROR_CODES,
  type LiveShareHostScope,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { LIVE_SHARE_FILE_READS_PER_SECOND } from '@canopy/protocol/live-share';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { LiveShareFileScope } from './file-scope';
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
  const admit =
    options.admit ??
    createLiveShareAdmission({ store, files, now: options.now });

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
      },
      instructions: {
        'core.liveShareHost.share.put': (params) => store.putShare(params),
        'core.liveShareHost.share.remove': async ({ shareId }) => ({
          removed: await store.removeShare(shareId),
        }),
        'core.liveShareHost.share.end': async (params) => ({
          ended: [...(await store.endShare(params))],
        }),
        'core.liveShareHost.endedShares.settle': async ({ shareId }) => ({
          settled: await store.settleEndedShare(shareId),
        }),
        'core.liveShareHost.viewer.put': ({ shareId, viewerId, label }) =>
          store.putViewer(shareId, viewerId, label),
        'core.liveShareHost.viewer.remove': async ({ shareId, viewerId }) => ({
          removed: await store.removeViewer(shareId, viewerId),
        }),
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
            intervalMs:
              options.readmitIntervalMs ?? LIVE_SHARE_READMIT_INTERVAL_MS,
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
      },
    },
  });
}
