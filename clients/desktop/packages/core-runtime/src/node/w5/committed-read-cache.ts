import {
  isW5CaptureWorkspaceId,
  W5_CAPTURE_LIMITS,
  type W5CaptureFile,
  type W5CaptureRequest,
  type W5CaptureResult,
  type W5FileImage,
} from './commit-log/capture-contract';
import type { W5Resource } from './commit-log/commit-log';
import { isRecord } from './commit-log/is-record';
import { classifyW5CommitFile } from './commit-events';
import type { W5StoreDecision } from './commit-log-file-store';
import {
  createW5CommittedProjection,
  w5ProjectionFileKey,
  type W5CommittedProjection,
  type W5ProjectionServe,
} from './committed-projection';
import { isW5CaptureLimitRefusal } from './record-port/batching-reader';

export interface W5ReadCacheInvalidation {
  readonly broad: boolean;
  readonly index: boolean;
  readonly workspaces: readonly string[];
  readonly manifests: readonly string[];
  readonly worktreeLists: readonly string[];
  readonly commitId?: number;
}

export type W5ReadCacheCapture = (
  request: W5CaptureRequest,
  signal: AbortSignal,
) => Promise<W5CaptureResult>;

export type W5ReadCacheListener = (
  resources: readonly W5Resource[],
  commitId: number,
) => void;

export interface W5CommittedReadCache {
  readonly signal: AbortSignal;
  revoke(terminal?: boolean): void;
  terminallyRevoked(): boolean;
  setStreamReady(live: boolean): void;
  serving(): boolean;
  serve(request: W5CaptureRequest): W5ProjectionServe | undefined;
  projection(): W5CommittedProjection;
  warmed(): boolean;
  rebuilding(): boolean;
  owed(): boolean;
  noteOwnDecision(root: string, decision: W5StoreDecision): void;
  markDirty(files: readonly W5CaptureFile[]): void;
  refillMarked(): Promise<void>;
  refillBroad(): Promise<void>;
  apply(plan: W5ReadCacheInvalidation): Promise<void>;
  onResourcesChanged(listener: W5ReadCacheListener): () => void;
}

export const W5_READ_CACHE_IDLE_RETRIES = 5;

function coalesced<T extends readonly unknown[]>(
  run: (...args: T) => Promise<void>,
): (...args: T) => Promise<void> {
  let inFlight: Promise<void> | undefined;
  let queued: Promise<void> | undefined;
  const start = (...args: T): Promise<void> => {
    const pending: Promise<void> = Promise.resolve()
      .then(() => run(...args))
      .finally(() => {
        if (inFlight === pending) inFlight = undefined;
      });
    inFlight = pending;
    return pending;
  };
  return (...args) => {
    if (!inFlight) return start(...args);
    queued ??= inFlight
      .catch(() => undefined)
      .then(() => {
        queued = undefined;
        return start(...args);
      });
    return queued;
  };
}

function plannedFiles(plan: W5ReadCacheInvalidation): W5CaptureFile[] {
  const files = new Map<string, W5CaptureFile>();
  const add = (file: W5CaptureFile): void => {
    files.set(w5ProjectionFileKey(file), file);
  };
  if (plan.index || plan.workspaces.length) add({ kind: 'index' });
  for (const workspaceId of [...plan.workspaces, ...plan.manifests])
    add({ kind: 'manifest', workspaceId });
  for (const workspaceId of plan.worktreeLists)
    add({ kind: 'worktrees', workspaceId });
  return Array.from(files.values());
}

function resourceOf(file: W5CaptureFile): W5Resource | undefined {
  if (file.kind === 'index') return { kind: 'workspaces' };
  if (file.kind === 'manifest')
    return { kind: 'workspace', workspaceId: file.workspaceId };
  if (file.kind === 'worktrees')
    return { kind: 'worktrees', workspaceId: file.workspaceId };
  return undefined;
}

function imageKey(image: W5FileImage | undefined): string | undefined {
  if (!image) return undefined;
  if (image.state === 'present') return `present:${image.base64}`;
  return image.state === 'unreadable' ? `unreadable:${image.reason}` : 'absent';
}

function indexedWorkspaces(image: W5FileImage | undefined): string[] {
  if (image?.state !== 'present') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(image.base64, 'base64').toString('utf8'));
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.workspaces)) return [];
  return parsed.workspaces.flatMap((entry: unknown) =>
    isRecord(entry) && isW5CaptureWorkspaceId(entry.id) ? [entry.id] : [],
  );
}

export function createW5CommittedReadCache(options: {
  readonly capture: W5ReadCacheCapture;
  readonly servingCoverage?: (
    projection: W5CommittedProjection,
  ) =>
    | readonly W5CaptureFile[]
    | undefined
    | Promise<readonly W5CaptureFile[] | undefined>;
}): W5CommittedReadCache {
  let projection = createW5CommittedProjection();
  let sequence = 0;
  let revokedAt = 0;
  let servingToken:
    | { readonly ticket: number; readonly files: ReadonlySet<string> }
    | undefined;
  let live = false;
  let terminal = false;
  const lifetime = new AbortController();
  const lifetimeAbort = new DOMException(
    'This operation was aborted',
    'AbortError',
  );
  const whileLive = <T>(pending: Promise<T>): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => reject(lifetimeAbort);
      if (lifetime.signal.aborted) abort();
      else lifetime.signal.addEventListener('abort', abort, { once: true });
      const cleanup = (): void => {
        lifetime.signal.removeEventListener('abort', abort);
      };
      pending.then(cleanup, cleanup);
      pending.then(resolve, reject);
    });
  };
  const revoke = (permanent = false): void => {
    revokedAt = ++sequence;
    servingToken = undefined;
    if (permanent && !terminal) {
      terminal = true;
      building = undefined;
      lifetime.abort(lifetimeAbort);
    }
  };
  let building: W5CommittedProjection | undefined;
  let warm = false;
  let logId: string | undefined;
  let highWater = 0;
  let abandonedHigh = 0;
  const oversized = new Set<string>();
  let idleRuns = 0;
  let restarts = 0;
  const listeners = new Set<W5ReadCacheListener>();

  const retryPlan = (): W5CaptureRequest | null =>
    projection.refillPlan(oversized);
  const standing = (plan: W5CaptureRequest | null): string =>
    plan
      ? plan.files
          .map(
            (file) =>
              `${w5ProjectionFileKey(file)}=${projection.state(file)}@${projection.commitId(file)}`,
          )
          .join('|')
      : '';
  const resetIdle = (): void => {
    idleRuns = 0;
    restarts += 1;
  };
  const restart = (files: readonly W5CaptureFile[]): void => {
    resetIdle();
    for (const file of files) oversized.delete(w5ProjectionFileKey(file));
  };

  const reporting = (
    files: readonly W5CaptureFile[],
    commitId: number,
    change: () => void,
  ): void => {
    if (terminal) return;
    const before = files.map((file) => imageKey(projection.image(file)));
    change();
    if (!listeners.size) return;
    const resources = files.flatMap((file, index) => {
      const after = imageKey(projection.image(file));
      const resource = resourceOf(file);
      return after !== undefined && after !== before[index] && resource
        ? [resource]
        : [];
    });
    if (!resources.length) return;
    for (const listener of Array.from(listeners)) {
      if (terminal) return;
      try {
        listener(resources, commitId);
      } catch {}
    }
  };

  const install = (
    target: W5CommittedProjection,
    result: W5CaptureResult,
    ticket: number,
  ): void => {
    if (terminal) return;
    const run = (): void =>
      target.installCapture(result, { ticket, authoritative: true });
    if (target === projection)
      reporting(result.files, result.log.commitId, run);
    else run();
  };

  const captureInto = async (
    request: W5CaptureRequest,
  ): Promise<W5CaptureResult> => {
    lifetime.signal.throwIfAborted();
    const targets = [projection, building].flatMap((target) =>
      target ? [{ target, ticket: target.ticket() }] : [],
    );
    const floor = highWater;
    const abandonedFloor = abandonedHigh;
    const result = await whileLive(options.capture(request, lifetime.signal));
    lifetime.signal.throwIfAborted();
    const { commitId } = result.log;
    const abandonedCount = commitId - result.log.retainedCommits;
    const open = targets.filter(
      ({ target }) => target === projection || target === building,
    );
    if (!open.length) return result;
    if (
      (logId !== undefined && result.log.logId !== logId) ||
      commitId < floor ||
      abandonedCount < abandonedFloor
    ) {
      projection = createW5CommittedProjection();
      revoke();
      building = undefined;
      warm = false;
      logId = result.log.logId;
      highWater = commitId;
      abandonedHigh = abandonedCount;
      oversized.clear();
      resetIdle();
      install(projection, result, projection.ticket());
      return result;
    }
    logId = result.log.logId;
    highWater = Math.max(highWater, commitId);
    abandonedHigh = Math.max(abandonedHigh, abandonedCount);
    for (const { target, ticket } of open) install(target, result, ticket);
    return result;
  };

  const markDirty = (files: readonly W5CaptureFile[]): void => {
    if (terminal) return;
    projection.markDirty(files, { hold: true });
    building?.markDirty(files, { hold: true });
  };

  const captureFiles = async (
    files: readonly W5CaptureFile[],
  ): Promise<void> => {
    if (terminal || !files.length) return;
    if (files.length <= W5_CAPTURE_LIMITS.files)
      try {
        await captureInto({ files, discoverWorkspaces: false });
        if (terminal) return;
        for (const file of files) oversized.delete(w5ProjectionFileKey(file));
        return;
      } catch (error) {
        if (terminal || !isW5CaptureLimitRefusal(error)) throw error;
        if (files.length === 1) {
          for (const file of files) oversized.add(w5ProjectionFileKey(file));
          return markDirty(files);
        }
      }
    const middle = Math.ceil(files.length / 2);
    await captureFiles(files.slice(0, middle));
    await captureFiles(files.slice(middle));
  };

  const runMarked = coalesced(async () => {
    if (terminal) return;
    const plan = retryPlan();
    if (!plan) return;
    const before = standing(plan);
    const since = restarts;
    try {
      await captureFiles(plan.files);
    } catch (error) {
      if (!terminal) throw error;
      return;
    }
    if (terminal || since !== restarts) return;
    idleRuns = standing(retryPlan()) === before ? idleRuns + 1 : 0;
  });

  const discoverWithin = async (
    held: readonly W5CaptureFile[],
  ): Promise<boolean> => {
    lifetime.signal.throwIfAborted();
    const count =
      held.length + (held.some((file) => file.kind === 'index') ? 0 : 1);
    if (count > W5_CAPTURE_LIMITS.files) return false;
    try {
      await captureInto({ files: held, discoverWorkspaces: true });
      return true;
    } catch (error) {
      if (!isW5CaptureLimitRefusal(error)) throw error;
      return false;
    }
  };

  const broadOnce = async (fresh: W5CommittedProjection): Promise<void> => {
    const held = fresh.files();
    oversized.clear();
    if (!(await discoverWithin(held))) {
      const index = await captureInto({
        files: [{ kind: 'index' }],
        discoverWorkspaces: false,
      });
      const files = new Map<string, W5CaptureFile>();
      for (const workspaceId of indexedWorkspaces(index.files[0]))
        for (const kind of ['manifest', 'worktrees'] as const)
          files.set(`${kind}:${workspaceId}`, { kind, workspaceId });
      for (const file of held)
        if (file.kind !== 'index') files.set(w5ProjectionFileKey(file), file);
      await captureFiles(Array.from(files.values()));
    }
    if (building !== fresh) return;
    const plan = fresh.refillPlan(oversized);
    if (plan) await captureFiles(plan.files);
  };
  const runBroad = coalesced(async (requestedTicket: number) => {
    if (terminal) return;
    let ticket = requestedTicket;
    const since = restarts;
    const held = new Map<string, W5CaptureFile>();
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) ticket = ++sequence;
        for (const file of projection.files())
          held.set(w5ProjectionFileKey(file), file);
        const fresh = createW5CommittedProjection();
        fresh.markDirty(Array.from(held.values()), { hold: true });
        building = fresh;
        await broadOnce(fresh);
        if (terminal) return;
        if (building !== fresh) continue;
        const files = new Map(held);
        for (const file of fresh.files())
          files.set(w5ProjectionFileKey(file), file);
        reporting(Array.from(files.values()), highWater, () => {
          projection = fresh;
        });
        if (terminal) return;
        warm = true;
        const coverage = options.servingCoverage
          ? await whileLive(
              Promise.resolve(options.servingCoverage(projection)),
            )
          : projection.files();
        if (terminal) return;
        building = undefined;
        if (coverage !== undefined && ticket > revokedAt && live && !terminal)
          servingToken = {
            ticket,
            files: new Set(coverage.map(w5ProjectionFileKey)),
          };
        if (servingToken) resetIdle();
        else if (live && !terminal && since === restarts) idleRuns += 1;
        return;
      }
    } catch (error) {
      if (terminal) return;
      building = undefined;
      warm = false;
      revoke();
      projection.markDirty(projection.files());
      throw error;
    }
  });
  const refillBroad = (): Promise<void> => {
    if (terminal) return Promise.resolve();
    revoke();
    return runBroad(++sequence);
  };

  return {
    signal: lifetime.signal,
    revoke(permanent): void {
      if (terminal) return;
      resetIdle();
      revoke(permanent);
    },
    setStreamReady(ready): void {
      if (terminal) return;
      if (!ready || ready !== live) {
        resetIdle();
        revoke();
      }
      live = ready;
    },
    serving: () => servingToken !== undefined,
    terminallyRevoked: () => terminal,
    serve(request): W5ProjectionServe | undefined {
      const token = servingToken;
      if (!token) return undefined;
      const result = projection.serve(request);
      if (
        result.status === 'served' &&
        !result.capture.files.every((file) =>
          token.files.has(w5ProjectionFileKey(file)),
        )
      )
        return undefined;
      return result;
    },
    markDirty(files): void {
      if (terminal || !files.length) return;
      restart(files);
      markDirty(files);
    },
    projection: () => projection,
    warmed: () => warm,
    rebuilding: () => building !== undefined,
    owed(): boolean {
      if (terminal) return false;
      if (!warm) return true;
      return (
        idleRuns < W5_READ_CACHE_IDLE_RETRIES &&
        ((live && !terminal && servingToken === undefined) ||
          retryPlan() !== null)
      );
    },
    noteOwnDecision(root, decision): void {
      if (terminal) return;
      const { outcome } = decision;
      if (
        outcome.status === 'conflict' ||
        outcome.status === 'recovery-required' ||
        (outcome.status === 'failed' && outcome.maybeCommitted)
      )
        revoke();
      if (outcome.status === 'applied' || outcome.status === 'conflict')
        highWater = Math.max(highWater, outcome.commitId);
      const written = decision.files.flatMap(({ path }) => {
        const file = classifyW5CommitFile(root, path);
        return file ? [file] : [];
      });
      restart(written);
      const note = (target: W5CommittedProjection): void => {
        const newer =
          'commitId' in outcome
            ? written.filter(
                (file) => (target.commitId(file) ?? 0) > outcome.commitId,
              )
            : [];
        target.noteOwnDecision(root, decision);
        if (newer.length) target.markDirty(newer);
      };
      reporting(written, 'commitId' in outcome ? outcome.commitId : 0, () =>
        note(projection),
      );
      if (building) note(building);
    },
    refillMarked: () => runMarked(),
    refillBroad,
    async apply(plan): Promise<void> {
      if (terminal) return;
      resetIdle();
      if (plan.broad || (live && !servingToken)) return refillBroad();
      const files = plannedFiles(plan);
      restart(files);
      const { commitId } = plan;
      if (
        commitId !== undefined &&
        [projection, building].every(
          (target) =>
            !target || files.every((file) => target.holds(file, commitId)),
        )
      )
        return;
      markDirty(files);
      try {
        await captureFiles(files);
      } catch (error) {
        if (terminal) return;
        markDirty(files);
        throw error;
      }
    },
    onResourcesChanged(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
