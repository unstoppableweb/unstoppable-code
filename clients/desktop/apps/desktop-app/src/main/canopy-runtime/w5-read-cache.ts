import { AsyncResource } from 'node:async_hooks';
import { realpath, stat } from 'node:fs/promises';
import {
  isW5CaptureWorkspaceId,
  type W5CaptureFile,
  type W5CaptureRequest,
} from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import type {
  W5CommitLogFileStore,
  W5StoreDecision,
} from '@canopy/core-runtime/node/w5/commit-log-file-store';
import {
  createW5CommittedReadCache,
  type W5CommittedReadCache,
  type W5ReadCacheInvalidation,
} from '@canopy/core-runtime/node/w5/committed-read-cache';
import { w5ProjectionFileKey } from '@canopy/core-runtime/node/w5/committed-projection';
import { recordW5Work } from '@canopy/desktop-shared/node/work-counters';
import { detachedWorkCallback } from '@canopy/desktop-shared/node/lib/detached-work';
import type { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkspacesRootDir } from '../lib/paths';
import { isDesktopW5TestStoreInstalled } from '../lib/w5-commit-log-file-store';
import { currentW5CommitScope } from '../lib/w5-commit-scope';
import { isInsideW5ReadView } from '../lib/w5-read-view';
import { hasW5WritableLocksInFlight } from '../lib/w5-repository-locks';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { createW5ReadCacheCoverage } from './w5-read-cache-coverage';
import {
  registerDesktopW5ReadCacheServer,
  type W5ReadCacheServe,
} from './w5-read-cache-server';

export { isDesktopW5ReadCacheSelected } from './w5-cached-workspace-services';

export const W5_READ_CACHE_RETRY_FIRST_MS = 1_000;
export const W5_READ_CACHE_REFRESH_MS = 250;
const RETRY_CEILING_MS = 60_000;
export const W5_READ_CACHE_OWN_REFILL_MS = 250;
const OWN_REFILL_MAX_DELAYS = 8;

export type W5ReadCacheSchedule = (
  run: () => Promise<void>,
  ms: number,
) => () => void;

function unrefTimer(run: () => Promise<void>, ms: number): () => void {
  const timer = setTimeout(() => {
    void run();
  }, ms);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
  };
}

export interface DesktopW5ReadCache {
  readonly cache: W5CommittedReadCache;
  setStreamReady(ready: boolean): void;
  revoke(): void;
  noteCaptureRefused(error: W5CommitRefusedError): void;
  noteOwnDecision(root: string, decision: W5StoreDecision): void;
  markDirty(files: readonly W5CaptureFile[]): void;
  activate(store: W5CommitLogFileStore): Promise<void>;
  apply(plan: W5ReadCacheInvalidation): Promise<void>;
  ready(): boolean;
  serve(request: W5CaptureRequest): Promise<W5ReadCacheServe | undefined>;
  dispose(): void;
}

export interface DesktopW5ReadCacheOptions {
  readonly usable: () => boolean;
  readonly onUnavailable?: (
    revoke: () => void,
    recover: () => void,
  ) => () => void;
  readonly schedule?: W5ReadCacheSchedule;
  readonly now?: () => number;
}

export function createDesktopW5ReadCache(
  options: DesktopW5ReadCacheOptions,
): DesktopW5ReadCache {
  const schedule = options.schedule ?? unrefTimer;
  const clock = options.now ?? ((): number => performance.now());
  let store: W5CommitLogFileStore | undefined;
  let unsubscribe: (() => void) | undefined;
  let streamLive = false;
  let cancelRetry: (() => void) | undefined;
  let delay = W5_READ_CACHE_RETRY_FIRST_MS;
  let cancelOwn: (() => void) | undefined;
  let coverageRefill: Promise<void> | undefined;
  let ownSince = 0;
  const detached = new AsyncResource('W5ReadCacheRefill');
  let root: string | undefined;
  let rootIdentity:
    | { readonly realpath: string; readonly dev: bigint; readonly ino: bigint }
    | undefined;
  const coverage = createW5ReadCacheCoverage(
    (files) => {
      if (cache.signal.aborted) return;
      cache.markDirty(files);
      if (store && cache.warmed()) scheduleOwnRefill();
    },
    (reason) => {
      if (reason === 'loss' || cache.serving()) cache.revoke();
    },
    () => {
      if (
        streamLive &&
        store &&
        !cache.signal.aborted &&
        !cache.serving() &&
        !cache.rebuilding()
      )
        requestCoverageRefill();
    },
  );
  const reconcileCoverage = (prune = false): void => {
    if (!cache.signal.aborted && root !== undefined)
      coverage.reconcile(
        root,
        cache.projection().image({ kind: 'index' }),
        prune,
      );
  };
  const cache = createW5CommittedReadCache({
    capture: async (request, signal) => {
      signal.throwIfAborted();
      if (!store?.capture) throw new Error('The W5 read cache is not active.');
      const captureRoot = root ?? getWorkspacesRootDir();
      try {
        const resolved = await realpath(captureRoot);
        signal.throwIfAborted();
        const { dev, ino } = await stat(captureRoot, { bigint: true });
        signal.throwIfAborted();
        if (
          rootIdentity &&
          (rootIdentity.realpath !== resolved ||
            rootIdentity.dev !== dev ||
            rootIdentity.ino !== ino)
        )
          revokeTerminal();
        else rootIdentity ??= { realpath: resolved, dev, ino };
      } catch {
        revokeTerminal();
      }
      signal.throwIfAborted();
      reconcileCoverage();
      const captured = await store.capture(request, signal);
      signal.throwIfAborted();
      if (root === undefined) root = captured.root;
      if (captureRoot !== captured.root) {
        revokeTerminal();
        logMainProcessWarn('[w5-read-cache] data root changed; serving stops');
      }
      if (!cache.signal.aborted && root === captured.root)
        coverage.reconcile(
          captured.root,
          captured.capture.files.find((file) => file.kind === 'index'),
          false,
        );
      return captured.capture;
    },
    servingCoverage: async (projection) => {
      reconcileCoverage(true);
      if (cache.signal.aborted || !options.usable() || root === undefined)
        return undefined;
      const files = coverage.certify(projection.files());
      if (files === undefined) return undefined;
      try {
        const resolved = await realpath(root);
        if (cache.signal.aborted) return undefined;
        const { dev, ino } = await stat(root, { bigint: true });
        if (
          !rootIdentity ||
          rootIdentity.realpath !== resolved ||
          rootIdentity.dev !== dev ||
          rootIdentity.ino !== ino
        ) {
          revokeTerminal();
          return undefined;
        }
        return cache.signal.aborted || !options.usable()
          ? undefined
          : coverage.certify(projection.files());
      } catch {
        revokeTerminal();
        return undefined;
      }
    },
  });
  const active = (): boolean =>
    store !== undefined && !cache.signal.aborted && options.usable();

  const settle = (): void => {
    if (!active()) return;
    reconcileCoverage(true);
    if (!cache.owed()) {
      delay = W5_READ_CACHE_RETRY_FIRST_MS;
      return;
    }
    if (cancelRetry !== undefined) return;
    cancelRetry = schedule(() => {
      cancelRetry = undefined;
      return refill();
    }, delay);
    delay = Math.min(delay * 2, RETRY_CEILING_MS);
  };
  const refill = (): Promise<void> => {
    if (!active()) return Promise.resolve();
    const run =
      !cache.serving() && !cache.rebuilding()
        ? cache.refillBroad()
        : cache.refillMarked();
    return run
      .catch((error: unknown) => {
        logMainProcessWarn('[w5-read-cache] refill failed', { error });
      })
      .finally(settle);
  };
  const requestCoverageRefill = detachedWorkCallback(() => {
    const pending = detached.runInAsyncScope(refill).finally(() => {
      if (coverageRefill === pending) coverageRefill = undefined;
    });
    coverageRefill = pending;
    return pending;
  });
  const ownRefill = detached.bind((): Promise<void> => {
    cancelOwn = undefined;
    return coverageRefill ?? refill();
  });
  const scheduleOwnRefill = (): void => {
    if (!active()) return;
    const now = clock();
    if (cancelOwn === undefined) ownSince = now;
    else if (
      now - ownSince >=
      W5_READ_CACHE_OWN_REFILL_MS * OWN_REFILL_MAX_DELAYS
    )
      return;
    else cancelOwn();
    cancelOwn = detached.runInAsyncScope(() =>
      schedule(ownRefill, W5_READ_CACHE_OWN_REFILL_MS),
    );
  };

  const isReady = (): boolean =>
    cache.serving() && !isDesktopW5TestStoreInstalled();

  const refreshing = new Map<string, W5CaptureFile>();
  const refreshInFlight = new Set<string>();
  let cancelRefresh: (() => void) | undefined;
  const runRefresh = detached.bind((): Promise<void> => {
    cancelRefresh = undefined;
    const files = Array.from(refreshing.values());
    refreshing.clear();
    if (!active() || !files.length) return Promise.resolve();
    for (const file of files) refreshInFlight.add(w5ProjectionFileKey(file));
    const workspaceIds = (kind: 'manifest' | 'worktrees'): string[] =>
      files.flatMap((file) =>
        file.kind === kind && 'workspaceId' in file ? [file.workspaceId] : [],
      );
    return cache
      .apply({
        broad: false,
        index: files.some((file) => file.kind === 'index'),
        workspaces: [],
        manifests: workspaceIds('manifest'),
        worktreeLists: workspaceIds('worktrees'),
      })
      .catch((error: unknown) => {
        logMainProcessWarn('[w5-read-cache] refresh failed', { error });
      })
      .finally(() => {
        for (const file of files)
          refreshInFlight.delete(w5ProjectionFileKey(file));
        settle();
      });
  });
  const scheduleRefresh = (files: readonly W5CaptureFile[]): void => {
    if (!active()) return;
    for (const file of files) {
      const key = w5ProjectionFileKey(file);
      if (!refreshInFlight.has(key)) refreshing.set(key, file);
    }
    if (cancelRefresh !== undefined || !refreshing.size) return;
    cancelRefresh = detached.runInAsyncScope(() =>
      schedule(runRefresh, W5_READ_CACHE_REFRESH_MS),
    );
  };

  const retire = (): void => {
    cancelRetry?.();
    cancelRetry = undefined;
    cancelOwn?.();
    cancelOwn = undefined;
    cancelRefresh?.();
    cancelRefresh = undefined;
    refreshing.clear();
    unsubscribe?.();
    unsubscribe = undefined;
    coverage.dispose();
  };
  cache.signal.addEventListener('abort', retire, { once: true });
  const revokeTerminal = (): void => cache.revoke(true);

  unsubscribe = options.onUnavailable?.(
    () => cache.revoke(),
    () => {
      if (active() && streamLive && !cache.serving()) scheduleOwnRefill();
    },
  );

  return {
    cache,
    setStreamReady(ready): void {
      if (cache.signal.aborted) return;
      streamLive = ready;
      cache.setStreamReady(ready);
    },
    revoke: () => cache.revoke(),
    noteCaptureRefused(error): void {
      if (
        error.reason === 'invalid-state' &&
        (error.details.capture === 'root-unavailable' ||
          error.details.capture === 'root-changed')
      )
        revokeTerminal();
    },
    markDirty(files): void {
      if (cache.signal.aborted || !files.length) return;
      cache.markDirty(files);
      if (store) scheduleOwnRefill();
    },
    noteOwnDecision(root, decision): void {
      if (cache.signal.aborted) return;
      cache.noteOwnDecision(root, decision);
      reconcileCoverage(true);
      if (store && !cache.signal.aborted && cache.warmed()) scheduleOwnRefill();
    },
    activate(next): Promise<void> {
      if (cache.signal.aborted || store) return Promise.resolve();
      store = next;
      return refill();
    },
    async apply(plan): Promise<void> {
      if (!store || cache.signal.aborted) return;
      if (!options.usable()) {
        cache.revoke();
        return;
      }
      try {
        await cache.apply(plan);
      } finally {
        settle();
      }
    },
    ready: isReady,
    async serve(request): Promise<W5ReadCacheServe | undefined> {
      if (currentW5CommitScope() || isInsideW5ReadView()) return undefined;
      if (isDesktopW5TestStoreInstalled()) return undefined;
      if (cache.serving()) {
        try {
          const identity =
            root === undefined ? undefined : await stat(root, { bigint: true });
          if (
            !identity ||
            !rootIdentity ||
            identity.dev !== rootIdentity.dev ||
            identity.ino !== rootIdentity.ino
          )
            revokeTerminal();
        } catch {
          revokeTerminal();
        }
      }
      reconcileCoverage();
      if (hasW5WritableLocksInFlight()) {
        recordW5Work('readView.cacheMiss.writing');
        return undefined;
      }
      if (
        !request.files.every(
          (file) =>
            file.kind !== 'index-backup' &&
            (!('workspaceId' in file) ||
              isW5CaptureWorkspaceId(file.workspaceId)),
        )
      )
        return undefined;
      const result = cache.serve(request);
      if (!result) return undefined;
      if (result.status === 'served') {
        if (root === undefined)
          throw new Error('An armed W5 cache has no root.');
        return { capture: result.capture, root };
      }
      recordW5Work(`readView.cacheMiss.${result.reason}`);
      if (result.refresh.length) scheduleRefresh(result.refresh);
      return undefined;
    },
    dispose(): void {
      revokeTerminal();
    },
  };
}

let instance: DesktopW5ReadCache | undefined;
let streamReady = false;

export function setDesktopW5ReadCacheStreamReady(ready: boolean): void {
  streamReady = ready;
  instance?.setStreamReady(ready);
}

export function revokeDesktopW5ReadCache(): void {
  instance?.revoke();
}

export function markDesktopW5ReadCacheDirty(
  files: readonly W5CaptureFile[],
): void {
  instance?.markDirty(files);
}

export function getDesktopW5ReadCache(): DesktopW5ReadCache {
  if (!instance) {
    instance = createDesktopW5ReadCache({
      usable: () =>
        !getElectronDaemonHealth().isLatched() &&
        getElectronDaemonHealth().getStatus().state === 'ok',
      onUnavailable: (revoke, recover) =>
        getElectronDaemonHealth().onStatusChanged((status) => {
          if (status.state !== 'ok' || getElectronDaemonHealth().isLatched())
            revoke();
          else recover();
        }),
    });
    instance.setStreamReady(streamReady);
    registerDesktopW5ReadCacheServer(instance);
  }
  return instance;
}

export function applyDesktopW5ReadCachePlan(
  plan: W5ReadCacheInvalidation,
): Promise<void> {
  return instance?.apply(plan) ?? Promise.resolve();
}

export function disposeDesktopW5ReadCache(): void {
  instance?.dispose();
}
