import type {
  W5CaptureFile,
  W5CaptureRequest,
  W5CaptureResult,
} from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import { recordW5Work } from '@canopy/desktop-shared/node/work-counters';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { runW5ReadView } from '../lib/w5-commit-log-file-store';
import {
  isInsideW5ReadView,
  runInW5CapturedView,
  type W5ReadViewOutcome,
} from '../lib/w5-read-view';
import { setW5ReadOnlyLockContext } from '../lib/w5-repository-locks';
import { W5_AGGREGATE_KEYS } from '../lib/w5-work-counters';

export interface W5ReadCacheServe {
  readonly capture: W5CaptureResult;
  readonly root: string;
}

interface W5ReadCacheServer {
  serve(request: W5CaptureRequest): Promise<W5ReadCacheServe | undefined>;
  markDirty(files: readonly W5CaptureFile[]): void;
}

export const W5_DISCOVER_REQUEST: W5CaptureRequest = Object.freeze({
  files: Object.freeze([]),
  discoverWorkspaces: true,
});

export const W5_INDEX_REQUEST: W5CaptureRequest = Object.freeze({
  files: Object.freeze([Object.freeze({ kind: 'index' as const })]),
  discoverWorkspaces: false,
});

export function w5WorkspaceFileRequest(
  kind: 'manifest' | 'worktrees',
  workspaceId: string,
): W5CaptureRequest {
  return { files: [{ kind, workspaceId }], discoverWorkspaces: false };
}

let server: W5ReadCacheServer | undefined;
let loggedServeFailure = false;
let loggedUncapturedRead = false;

export function markDesktopW5ReadCacheDirty(
  files: readonly W5CaptureFile[],
): void {
  server?.markDirty(files);
}

export function registerDesktopW5ReadCacheServer(
  next: W5ReadCacheServer | undefined,
): void {
  server = next;
  setW5ReadOnlyLockContext(next ? isInsideW5ReadView : (): boolean => false);
}

async function serveFromCache(
  request: W5CaptureRequest,
): Promise<W5ReadCacheServe | undefined> {
  try {
    return await server?.serve(request);
  } catch (error) {
    if (!loggedServeFailure) {
      loggedServeFailure = true;
      logMainProcessWarn('[w5-read-cache] serve failed; reads capture', {
        error,
      });
    }
    return undefined;
  }
}

export async function runDesktopW5CachedReadView<T>(
  request: W5CaptureRequest,
  work: (view: W5ReadViewOutcome) => Promise<T>,
): Promise<T> {
  const served = await serveFromCache(request);
  if (!served) return runW5ReadView(request, work);
  recordW5Work(W5_AGGREGATE_KEYS.queryReadView);
  recordW5Work('readView.cached');
  return runInW5CapturedView(served.capture, served.root, work, {
    cacheParsedReads: true,
  });
}

export async function readThroughDesktopW5Cache<T>(
  request: W5CaptureRequest,
  read: () => Promise<T>,
  options: { readonly acceptServed?: (value: T) => boolean } = {},
): Promise<T> {
  const served = await serveFromCache(request);
  if (!served) return read();
  recordW5Work('readView.cachedDirect');
  const seen: { uncapturedReads?: readonly W5CaptureFile[] } = {};
  const run = runInW5CapturedView(
    served.capture,
    served.root,
    (view) => {
      if (view.status === 'captured')
        seen.uncapturedReads = view.uncapturedReads;
      return read();
    },
    { cacheParsedReads: true },
  );
  await run.catch(() => undefined);
  const uncaptured = seen.uncapturedReads ?? [];
  if (uncaptured.length > 0) {
    recordW5Work('readView.cacheMiss.uncaptured');
    if (!loggedUncapturedRead) {
      loggedUncapturedRead = true;
      logMainProcessWarn(
        '[w5-read-cache] a served read named a file outside its request; it reads again',
        { files: uncaptured },
      );
    }
    return read();
  }
  const { acceptServed } = options;
  if (!acceptServed) return run;
  const value = await run;
  if (acceptServed(value)) return value;
  recordW5Work('readView.cacheMiss.unaccepted');
  return read();
}
