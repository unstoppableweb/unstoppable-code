import { isUtf8 } from 'node:buffer';
import { readdir, stat } from 'node:fs/promises';
// Explicit commit-log modules only: the commit-log index loads node:sqlite.
import {
  isW5CaptureWorkspaceId,
  type W5CaptureFile,
  type W5CaptureRequest,
  type W5CaptureResult,
  type W5FileImage,
} from './commit-log/capture-contract';
import { W5CommitRefusedError } from './commit-log/errors';
import type { W5CommitEventSource, W5CommitObservation } from './commit-events';
import { runInW5CommitQueue } from './commit-log-file-store';
import { w5ProjectionFileKey } from './committed-projection';
import { createW5CommittedReadCache } from './committed-read-cache';
import { readNodeW5File, type W5FileRead } from './file-store';
import {
  createW5RecordImageReaders,
  type W5RecordImageReaders,
} from './record-image-repositories';
import {
  isW5CaptureLimitRefusal,
  validateW5RecordCaptureResult,
} from './record-port/capture-result';
import {
  w5RecordPathFor,
  w5RecordTargetFor,
  w5UnnameableRecordFor,
} from './record-port/contract';

/*
 * The daemon's W5 read model (CAN-8350, CAN-7153 PR 2): one committed read
 * cache per W5 host and root, serving `core.workspace.*` / `core.worktree.*`
 * list and get. Inactive, with no capture and no idle work, until the first
 * query; that query takes the fresh capture while a broad refill warms the
 * cache. Own decisions reach it through the event source's observer before
 * their queue task releases; it refills after each, coalesced, with no timer.
 * A miss always takes today's fresh capture, so readiness never gates serving.
 *
 * Desktop's cache serves only under native-watch coverage. This one has no
 * watches: each captured file is stamped by a stat taken before and after its
 * capture, and a serve stats every file it serves. A changed or missing stamp
 * is a miss (an out-of-band edit), so an edit that keeps size, inode and
 * nanosecond times on a coarse-timestamp filesystem is the residual risk.
 */

/** Why one query read its W5 files live; each is temporary debt (CAN-8359). */
export type W5DaemonReadLiveReason =
  /** A host OS without handle-confined capture reads. */
  | 'unsupported-platform'
  /** Windows whose owned-child addon, which confines capture reads, did not load. */
  | 'confinement-unavailable'
  | 'capture-limit'
  /** A workspace id the capture cannot name. */
  | 'unsupported-id'
  /** Index bytes that are not UTF-8, which discovery refuses to follow. */
  | 'undecodable-index';

/** One query's W5 reads, as `projectReadProvenance` takes them. */
export type W5DaemonReadView = (
  | {
      readonly status: 'captured';
      readonly capture: W5CaptureResult;
      /** Reads of W5 files the capture lacked; each failed closed. */
      readonly uncapturedReads: readonly W5CaptureFile[];
    }
  | { readonly status: 'uncaptured'; readonly reason: W5DaemonReadLiveReason }
) & {
  /** Read-only record readers over this view's files. */
  readonly readers: W5RecordImageReaders;
  /** The frozen image a captured read returns, for parse memos. */
  image(file: W5CaptureFile): W5FileImage | undefined;
  /** A parse memo could not answer a read. */
  onParse(): void;
};

/** What one query or refill did, for goldens and measurements. */
export type W5DaemonReadWork =
  | 'served'
  | 'fresh-capture'
  | 'refill-capture'
  | 'stamp-miss'
  | 'parse'
  | 'live';

export interface W5DaemonReadModelOptions {
  readonly events: W5CommitEventSource;
  readonly onWork?: (work: W5DaemonReadWork) => void;
  /** One line per failed refill; `reason` is a code or error name, never a path. */
  readonly log?: (
    message: string,
    details: { readonly reason: string },
  ) => void;
}

export interface W5DaemonReadModel {
  /** Runs `work` over one consistent view of `request`'s files. */
  read<T>(
    request: W5CaptureRequest,
    signal: AbortSignal | undefined,
    work: (view: W5DaemonReadView) => Promise<T>,
  ): Promise<T>;
  /** Ends serving and aborts the cache's captures; queries then read fresh. */
  stop(): void;
}

const RETRY_FIRST_MS = 1_000;
const RETRY_CEILING_MS = 60_000;

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

/** A file's identity and times, `absent`, or undefined when it cannot tell. */
async function stampOf(path: string): Promise<string | undefined> {
  try {
    const found = await stat(path, { bigint: true });
    return `${found.dev}:${found.ino}:${found.size}:${found.mtimeNs}:${found.ctimeNs}`;
  } catch (error) {
    const code = errorCode(error);
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : undefined;
  }
}

async function rootIdentityOf(root: string): Promise<string | undefined> {
  try {
    const found = await stat(root, { bigint: true });
    return `${found.dev}:${found.ino}`;
  } catch {
    return undefined;
  }
}

/** The bytes an image stands for; served images share their capture's strings. */
function contentKey(image: W5FileImage): string {
  if (image.state === 'present') return `present:${image.base64}`;
  return image.state === 'unreadable' ? `unreadable:${image.reason}` : 'absent';
}

/** A failure's refusal reason, code or error name: messages may carry paths. */
function failureReason(error: unknown): string {
  if (error instanceof W5CommitRefusedError) return error.reason;
  const code = errorCode(error);
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'unknown';
}

function liveReason(error: unknown): W5DaemonReadLiveReason | undefined {
  if (isW5CaptureLimitRefusal(error)) return 'capture-limit';
  if (
    !(error instanceof W5CommitRefusedError) ||
    error.reason !== 'invalid-state'
  )
    return undefined;
  const { capture } = error.details;
  return capture === 'unsupported-platform' ||
    capture === 'confinement-unavailable'
    ? capture
    : undefined;
}

function isRootRefusal(error: unknown): boolean {
  return (
    error instanceof W5CommitRefusedError &&
    error.reason === 'invalid-state' &&
    (error.details.capture === 'root-unavailable' ||
      error.details.capture === 'root-changed')
  );
}

export function createW5DaemonReadModel(
  options: W5DaemonReadModelOptions,
): W5DaemonReadModel {
  const { events } = options;
  const port = events.port();
  const log = options.log ?? ((): void => undefined);
  const { root } = port;
  const onWork = options.onWork ?? ((): void => undefined);
  let active = false;
  let stopped = false;
  let unobserve: (() => void) | undefined;
  // Bound once the root exists; a root first created after activation binds then.
  let rootIdentity: string | undefined;
  // Per file key: the stat that held across one capture of these bytes.
  const stamps = new Map<string, { stamp: string; content: string }>();
  let failures = 0;
  let retryAt = 0;
  let refreshing: Promise<void> | undefined;

  const pathOf = (file: W5CaptureFile): string => w5RecordPathFor(root, file);
  /** False while the root is missing; a replaced root ends serving, as desktop. */
  const sameRoot = async (): Promise<boolean> => {
    const identity = await rootIdentityOf(root);
    if (identity === undefined) return false;
    rootIdentity ??= identity;
    if (identity === rootIdentity) return true;
    cache.revoke(true);
    return false;
  };
  const stampFiles = async (
    files: readonly W5CaptureFile[],
  ): Promise<Map<string, string | undefined>> =>
    new Map(
      await Promise.all(
        files.map(
          async (file) =>
            [w5ProjectionFileKey(file), await stampOf(pathOf(file))] as const,
        ),
      ),
    );
  /** The files a capture of `request` may return, as far as the root shows. */
  const expectedFiles = async (
    request: W5CaptureRequest,
  ): Promise<W5CaptureFile[]> => {
    const files: W5CaptureFile[] = [...request.files];
    if (!request.discoverWorkspaces) return files;
    files.push({ kind: 'index' });
    try {
      for (const entry of await readdir(root, { withFileTypes: true }))
        if (entry.isDirectory() && isW5CaptureWorkspaceId(entry.name))
          files.push(
            { kind: 'manifest', workspaceId: entry.name },
            { kind: 'worktrees', workspaceId: entry.name },
          );
    } catch {
      // Discovered files stay unstamped; a marked refill names them.
    }
    return files;
  };

  const cache = createW5CommittedReadCache({
    capture: async (request, signal) => {
      // Pinned before any read, so a capture never binds a replaced root.
      await sameRoot();
      signal.throwIfAborted();
      const before = await stampFiles(await expectedFiles(request));
      signal.throwIfAborted();
      onWork('refill-capture');
      let result: W5CaptureResult;
      try {
        result = validateW5RecordCaptureResult(
          await port.capture(request, signal),
        );
      } catch (error) {
        if (isRootRefusal(error)) cache.revoke(true);
        throw error;
      }
      const after = await stampFiles(result.files);
      for (const image of result.files) {
        const key = w5ProjectionFileKey(image);
        const stamp = after.get(key);
        // Unchanged across the capture: these are the bytes it read.
        if (stamp !== undefined && before.get(key) === stamp)
          stamps.set(key, { stamp, content: contentKey(image) });
        else stamps.delete(key);
      }
      return result;
    },
  });

  const settled = (): void => {
    failures = 0;
    retryAt = 0;
  };
  // A failed refill only means fresh reads meanwhile; the next query or
  // decision past the backoff retries it.
  const failed = (error: unknown): void => {
    if (stopped || cache.terminallyRevoked()) return;
    failures += 1;
    retryAt =
      Date.now() +
      Math.min(RETRY_FIRST_MS * 2 ** (failures - 1), RETRY_CEILING_MS);
    try {
      log('W5 read model refill failed', { reason: failureReason(error) });
    } catch {
      // A failing log never rejects the refill's settled chain.
    }
  };
  // The cache hands every caller that joins a queued refill the same promise:
  // each refill settles or fails once.
  const tracked = new WeakMap<Promise<void>, Promise<void>>();
  const track = (run: Promise<void>): Promise<void> => {
    let handled = tracked.get(run);
    if (!handled) {
      handled = run.then(settled, failed);
      tracked.set(run, handled);
    }
    return handled;
  };
  const idle = (): boolean =>
    !active || stopped || cache.terminallyRevoked() || Date.now() < retryAt;
  // The cache marks a rebuild only once its run starts, a microtask later; a
  // second miss before then would queue a broad refill that drops the first's arm.
  let broadPending = false;
  const refillBroad = (): void => {
    broadPending = true;
    void track(cache.refillBroad()).finally(() => {
      broadPending = false;
    });
  };
  /**
   * Desktop's choice, except that nothing serves until a broad refill
   * completes and it recaptures every held file, so no marked refill runs
   * beside it: one would repeat its work and fail with it.
   */
  const kick = (): void => {
    if (idle()) return;
    if (cache.serving()) void track(cache.refillMarked());
    else if (!broadPending && !cache.rebuilding()) refillBroad();
  };
  const kickBroad = (): void => {
    if (idle() || broadPending || cache.rebuilding()) return;
    refillBroad();
  };
  /** One targeted capture of files no refill owes; misses meanwhile join it. */
  const refresh = (files: readonly W5CaptureFile[]): void => {
    if (idle() || refreshing) return;
    const ids = (kind: 'manifest' | 'worktrees'): string[] =>
      files.flatMap((file) =>
        file.kind === kind && 'workspaceId' in file ? [file.workspaceId] : [],
      );
    refreshing = track(
      cache.apply({
        broad: false,
        index: files.some((file) => file.kind === 'index'),
        workspaces: [],
        manifests: ids('manifest'),
        worktreeLists: ids('worktrees'),
      }),
    ).finally(() => {
      refreshing = undefined;
    });
  };

  const observe = (observation: W5CommitObservation): void => {
    if (!active || stopped) return;
    if (observation.kind === 'decision') {
      const { request, outcome } = observation;
      cache.noteOwnDecision(root, {
        files: request.files,
        advance: request.advance,
        outcome,
      });
      kick();
      return;
    }
    cache.revoke();
    // A plain exit relaunches nothing; the next query re-arms the cache.
    if (observation.cause !== 'worker-exit') kick();
  };

  const activate = (): void => {
    active = true;
    unobserve = events.observe(observe);
    cache.setStreamReady(true);
    kick();
  };

  /** Every served file still stands as its capture read it. */
  const unchanged = async (capture: W5CaptureResult): Promise<boolean> => {
    const [rooted, current] = await Promise.all([
      sameRoot(),
      stampFiles(capture.files),
    ]);
    if (!rooted) return false;
    const stale = capture.files.filter((image) => {
      const key = w5ProjectionFileKey(image);
      const held = stamps.get(key);
      return (
        held === undefined ||
        held.content !== contentKey(image) ||
        current.get(key) !== held.stamp
      );
    });
    if (!stale.length) return true;
    onWork('stamp-miss');
    cache.markDirty(stale);
    kick();
    return false;
  };

  /** The cache's capture of `request`, or undefined for the fresh path. */
  const served = async (
    request: W5CaptureRequest,
  ): Promise<W5CaptureResult | undefined> => {
    const result = cache.serve(request);
    if (!result) {
      // Armed, yet outside its files: membership changed since the arm.
      if (
        cache.serving() &&
        cache.projection().serve(request).status === 'served'
      )
        kickBroad();
      else kick();
      return undefined;
    }
    if (result.status === 'unserved') {
      if (result.refresh.length) refresh(result.refresh);
      else kick();
      return undefined;
    }
    if (!(await unchanged(result.capture))) return undefined;
    // Nothing moved during the stats: still the projection's same capture.
    const again = cache.serve(request);
    return again?.status === 'served' && again.capture === result.capture
      ? result.capture
      : undefined;
  };

  const capturedView = (
    capture: W5CaptureResult,
  ): Extract<W5DaemonReadView, { status: 'captured' }> => {
    const uncapturedReads: W5CaptureFile[] = [];
    const image = (file: W5CaptureFile): W5FileImage | undefined =>
      capture.files.find(
        (entry) => w5ProjectionFileKey(entry) === w5ProjectionFileKey(file),
      );
    const read = (path: string): W5FileRead => {
      // Any workspace's file maps, so a read the capture lacked is recorded.
      const file =
        w5RecordTargetFor(root, path) ?? w5UnnameableRecordFor(root, path);
      const found = file && image(file);
      if (!file || !found) {
        if (
          file &&
          !uncapturedReads.some(
            (entry) => w5ProjectionFileKey(entry) === w5ProjectionFileKey(file),
          )
        )
          uncapturedReads.push(file);
        return {
          state: 'unreadable',
          error: new Error('This project file was not part of the read.'),
        };
      }
      if (found.state === 'present')
        return {
          state: 'present',
          raw: Buffer.from(found.base64, 'base64').toString('utf8'),
        };
      return found.state === 'absent'
        ? { state: 'absent' }
        : {
            state: 'unreadable',
            error: new Error(
              `This project file could not be read (${found.reason}).`,
            ),
          };
    };
    return {
      status: 'captured',
      capture,
      uncapturedReads,
      readers: createW5RecordImageReaders({
        root: () => root,
        store: { read: (path) => Promise.resolve(read(path)) },
      }),
      image,
      onParse: () => onWork('parse'),
    };
  };

  /** Today's live read, inside the decision queue so no commit is half-applied. */
  const live = <T>(
    reason: W5DaemonReadLiveReason,
    work: (view: W5DaemonReadView) => Promise<T>,
  ): Promise<T> => {
    onWork('live');
    return runInW5CommitQueue(port, () =>
      work({
        status: 'uncaptured',
        reason,
        readers: createW5RecordImageReaders({
          root: () => root,
          store: { read: readNodeW5File },
        }),
        image: () => undefined,
        onParse: () => undefined,
      }),
    );
  };

  /**
   * Why discovery left out files of a workspace the index names: one it
   * cannot name, or every one behind bytes it will not decode.
   */
  const discoverySkippedReads = async (
    capture: W5CaptureResult,
  ): Promise<W5DaemonReadLiveReason | undefined> => {
    if (capture.discovery !== 'invalid-index') return undefined;
    const index = capture.files.find((file) => file.kind === 'index');
    if (index?.state !== 'present') return undefined;
    const { entries } = await capturedView(capture)
      .readers.index(() => undefined)
      .readStored();
    const has = (
      kind: 'manifest' | 'worktrees',
      workspaceId: string,
    ): boolean =>
      capture.files.some(
        (file) =>
          file.kind === kind &&
          'workspaceId' in file &&
          file.workspaceId === workspaceId,
      );
    if (
      entries.every(
        (entry) => has('manifest', entry.id) && has('worktrees', entry.id),
      )
    )
      return undefined;
    return isUtf8(Buffer.from(index.base64, 'base64'))
      ? 'unsupported-id'
      : 'undecodable-index';
  };

  return {
    async read(request, signal, work) {
      if (!active && !stopped) activate();
      // Today's path reads such a query live.
      if (
        !request.files.every(
          (file) =>
            !('workspaceId' in file) ||
            isW5CaptureWorkspaceId(file.workspaceId),
        )
      )
        return live('unsupported-id', work);
      const hit = stopped ? undefined : await served(request);
      if (hit) {
        onWork('served');
        return work(capturedView(hit));
      }
      let capture: W5CaptureResult;
      try {
        onWork('fresh-capture');
        capture = validateW5RecordCaptureResult(
          await port.capture(request, signal),
        );
      } catch (error) {
        const reason = liveReason(error);
        if (reason) return live(reason, work);
        // As desktop: a failed capture fails the query with its own error.
        if (isRootRefusal(error)) cache.revoke(true);
        throw error;
      }
      const skipped = await discoverySkippedReads(capture);
      if (skipped) return live(skipped, work);
      return work(capturedView(capture));
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      unobserve?.();
      unobserve = undefined;
      cache.revoke(true);
    },
  };
}
