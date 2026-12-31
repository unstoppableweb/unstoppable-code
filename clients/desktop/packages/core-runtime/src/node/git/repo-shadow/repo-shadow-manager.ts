import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  REPO_SHADOW_PIN_MAX_MS,
  REPO_SHADOW_PIN_PREPARE_MS,
  REPO_SHADOW_PIN_QUEUE_WAIT_MS,
  REPO_SHADOW_PIN_TTL_MS,
  WORKER_GIT_REPO_SHADOW_MAX_REAPED,
  type WorkerGitRepoShadowStale,
} from '@canopy/protocol/canopy-core';
import {
  GitRepositoryWriteError,
  gitWriteExitError,
  type GitRepositoryWrite,
  type GitRepositoryWriteOutput,
} from '../repository-writes';

export const REPO_SHADOW_MAX_AGE_MS = 15 * 60 * 1000;

export const REPO_SHADOW_FAILURE_TTL_MS = 60 * 1000;

export interface RepoShadowGit {
  run(
    write: GitRepositoryWrite,
    cwd: string,
  ): Promise<GitRepositoryWriteOutput>;
  defaultBranch(repoRoot: string): Promise<string | null>;
  hasOriginUrl(repoRoot: string): Promise<boolean>;
  remoteHead(repoRoot: string): Promise<string | null>;
  linkedRoot(checkout: string): Promise<string>;
}

export interface RepoShadowRecordedRoots {
  readonly complete: boolean;
  readonly sources: readonly string[];
  readonly referenced: readonly string[];
}

export interface RepoShadowManagerOptions {
  readonly dataRoot: string;
  readonly backgroundGit: RepoShadowGit;
  readonly recordedRoots: () => Promise<RepoShadowRecordedRoots>;
  readonly now?: () => number;
  readonly monotonic?: () => number;
  readonly pinTtlMs?: number;
  readonly pinMaxMs?: number;
  readonly pinQueueWaitMs?: number;
  readonly pinPrepareMs?: number;
  readonly reaped?: (keys: readonly string[]) => Promise<void>;
}

export interface RepoShadowInfo {
  readonly repoRoot: string;
  readonly checkoutPath: string;
  readonly defaultBranch: string;
  readonly lastSyncAt: string;
  readonly stale?: WorkerGitRepoShadowStale;
}

export interface RepoShadowPinHolder {
  readonly clientInstanceId: string;
  readonly transportLeaseId: string;
}

export interface RepoShadowPinGrant {
  readonly leaseId: string;
  readonly checkoutPath: string;
  readonly headSha: string;
  readonly expiresAt: number;
}

export class RepoShadowNoDefaultBranchError extends Error {
  override readonly name = 'RepoShadowNoDefaultBranchError';
  constructor() {
    super('The repository has no remote default branch to mirror.');
  }
}

export class RepoShadowFetchError extends Error {
  override readonly name = 'RepoShadowFetchError';
  readonly stale: WorkerGitRepoShadowStale;

  constructor(
    stale: WorkerGitRepoShadowStale,
    readonly fetchError: GitRepositoryWriteError,
  ) {
    const reasons = {
      authFailed: 'Authentication failed',
      originUnavailable: 'Git could not open the remote repository',
      timeout: 'Git timed out',
      exitStatus: 'Git failed',
    };
    const status =
      stale.exitCode === undefined ? '' : ` (exit ${stale.exitCode})`;
    super(`Couldn't fetch from origin. ${reasons[stale.cause]}${status}.`);
    this.stale = stale;
  }
}

export class RepoShadowCancelledError extends Error {
  override readonly name = 'RepoShadowCancelledError';
  constructor() {
    super('Repository shadow preparation was cancelled.');
  }
}

export class RepoShadowPinNotFoundError extends Error {
  override readonly name = 'RepoShadowPinNotFoundError';
  constructor() {
    super('The repository shadow pin is not held.');
  }
}

export class RepoShadowPinTimeoutError extends Error {
  override readonly name = 'RepoShadowPinTimeoutError';
  constructor(readonly stage: 'queue' | 'prepare') {
    super(
      stage === 'queue'
        ? 'The repository shadow was busy; try again later.'
        : 'The repository shadow took too long to prepare.',
    );
  }
}

export class RepoShadowContainmentError extends Error {
  override readonly name = 'RepoShadowContainmentError';
  constructor() {
    super('The repository shadow location is not confined to the data root.');
  }
}

interface ShadowMeta {
  version: 1;
  repoPath: string;
  defaultBranch: string;
  lastSyncAt: string;
}

interface RecordedFailure {
  readonly at: number;
  readonly error: Error;
  readonly strictOnly: boolean;
}

interface HeldPin {
  readonly repoRoot: string;
  readonly holder: RepoShadowPinHolder;
  readonly grantedMono: number;
  readonly grantedWall: number;
  deadline: number;
  detached: boolean;
  timer: ReturnType<typeof setTimeout>;
  readonly release: () => void;
}

export interface RepoShadowManager {
  ensure(
    repoRoot: string,
    git: RepoShadowGit,
    options: {
      readonly bypassFailureCache: boolean;
      readonly signal: AbortSignal;
    },
  ): Promise<RepoShadowInfo>;
  acquirePin(
    repoRoot: string,
    git: RepoShadowGit,
    options: {
      readonly holder: RepoShadowPinHolder;
      readonly force: boolean;
      readonly signal: AbortSignal;
    },
  ): Promise<RepoShadowPinGrant>;
  renewPin(
    leaseId: string,
    holder: RepoShadowPinHolder,
  ): { readonly expiresAt: number };
  pinIsLive(leaseId: string, holder: RepoShadowPinHolder): boolean;
  releasePin(leaseId: string, holder: RepoShadowPinHolder): boolean;
  transportLeaseEnded(transportLeaseId: string): void;
  refreshSources(): void;
  reapUnreferenced(): Promise<string[]>;
  expireAllPins(): void;
}

function isShadowMeta(value: unknown): value is ShadowMeta {
  if (typeof value !== 'object' || value === null) return false;
  const record: Record<string, unknown> = { ...value };
  return (
    record.version === 1 &&
    typeof record.repoPath === 'string' &&
    typeof record.defaultBranch === 'string' &&
    typeof record.lastSyncAt === 'string'
  );
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

export function repoShadowKey(repoRoot: string): string {
  return createHash('sha256').update(repoRoot).digest('hex').slice(0, 16);
}

export function createRepoShadowManager(
  options: RepoShadowManagerOptions,
): RepoShadowManager {
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? ((): number => performance.now());
  const ttlMs = options.pinTtlMs ?? REPO_SHADOW_PIN_TTL_MS;
  const maxMs = options.pinMaxMs ?? REPO_SHADOW_PIN_MAX_MS;
  const queueWaitMs = options.pinQueueWaitMs ?? REPO_SHADOW_PIN_QUEUE_WAIT_MS;
  const prepareMs = options.pinPrepareMs ?? REPO_SHADOW_PIN_PREPARE_MS;
  const shadowsRoot = join(options.dataRoot, 'repo-shadows');
  const locks = new Map<string, Promise<unknown>>();
  const failures = new Map<string, RecordedFailure>();
  const keptShadowFailures = new WeakSet<object>();
  const pins = new Map<string, HeldPin>();
  let failureWake: ReturnType<typeof setTimeout> | null = null;
  const backgroundRefreshes = new Set<string>();
  let sourceRun: Promise<void> | null = null;
  let sourceRunAgain = false;

  const dirOf = (repoRoot: string): string =>
    join(shadowsRoot, repoShadowKey(repoRoot));
  const checkoutOf = (repoRoot: string): string =>
    join(dirOf(repoRoot), 'checkout');
  const metaOf = (repoRoot: string): string =>
    join(dirOf(repoRoot), 'meta.json');

  function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(repoRoot) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(repoRoot, settled);
    void settled.finally(() => {
      if (locks.get(repoRoot) === settled) locks.delete(repoRoot);
    });
    return run;
  }

  function recentFailure(repoRoot: string, allowStale = false): Error | null {
    const failure = failures.get(repoRoot);
    if (!failure) return null;
    if (now() - failure.at >= REPO_SHADOW_FAILURE_TTL_MS) {
      failures.delete(repoRoot);
      return null;
    }
    return allowStale && failure.strictOnly ? null : failure.error;
  }

  function shadowError(error: unknown): Error {
    return error instanceof Error ? error : new Error('Shadow sync failed.');
  }

  function recordFailure(repoRoot: string, error: unknown): void {
    if (error instanceof RepoShadowCancelledError) return;
    failures.set(repoRoot, {
      at: now(),
      error: shadowError(error),
      strictOnly: keptShadowFailures.has(error as object),
    });
  }

  async function assertPlain(path: string): Promise<boolean> {
    try {
      const stats = await lstat(path);
      if (stats.isSymbolicLink() || !stats.isDirectory())
        throw new RepoShadowContainmentError();
      return true;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    }
  }

  async function assertConfined(repoRoot: string): Promise<void> {
    await mkdir(shadowsRoot, { recursive: true });
    await assertPlain(shadowsRoot);
    const [realData, realShadows] = await Promise.all([
      realpath(options.dataRoot),
      realpath(shadowsRoot),
    ]);
    if (realShadows !== join(realData, 'repo-shadows'))
      throw new RepoShadowContainmentError();
    if (await assertPlain(dirOf(repoRoot)))
      await assertPlain(checkoutOf(repoRoot));
    try {
      if ((await lstat(metaOf(repoRoot))).isSymbolicLink())
        throw new RepoShadowContainmentError();
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }

  async function readMeta(repoRoot: string): Promise<ShadowMeta | null> {
    try {
      const parsed: unknown = JSON.parse(
        await readFile(metaOf(repoRoot), 'utf8'),
      );
      return isShadowMeta(parsed) && parsed.repoPath === repoRoot
        ? parsed
        : null;
    } catch {
      return null;
    }
  }

  async function writeMeta(repoRoot: string, meta: ShadowMeta): Promise<void> {
    const target = metaOf(repoRoot);
    await mkdir(dirname(target), { recursive: true });
    const staged = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(staged, JSON.stringify(meta, null, 2), 'utf8');
      await rename(staged, target);
    } finally {
      await rm(staged, { force: true }).catch(() => undefined);
    }
  }

  const completed = (meta: ShadowMeta): boolean => {
    const syncedAt = Date.parse(meta.lastSyncAt);
    return Number.isFinite(syncedAt) && syncedAt > 0;
  };

  const fresh = (meta: ShadowMeta, maxAgeMs: number): boolean => {
    const age = now() - Date.parse(meta.lastSyncAt);
    return Number.isFinite(age) && age >= 0 && age < maxAgeMs;
  };

  async function succeeded(
    git: RepoShadowGit,
    write: GitRepositoryWrite,
    cwd: string,
  ): Promise<string> {
    const output = await git.run(write, cwd);
    if (output.exitCode !== 0) throw gitWriteExitError(output);
    return output.stdout;
  }

  function assertLive(signal: AbortSignal | undefined): void {
    if (signal?.aborted === true) throw new RepoShadowCancelledError();
  }

  async function fetchOrigin(
    git: RepoShadowGit,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<RepoShadowFetchError | undefined> {
    let output: GitRepositoryWriteOutput;
    try {
      output = await git.run({ kind: 'fetch-origin', prune: false }, cwd);
    } catch (error) {
      assertLive(signal);
      if (error instanceof GitRepositoryWriteError && error.code === 'timeout')
        return new RepoShadowFetchError(
          { reason: 'fetchFailed', cause: 'timeout' },
          error,
        );
      throw error;
    }
    assertLive(signal);
    if (output.exitCode === 0) return undefined;
    return new RepoShadowFetchError(
      {
        reason: 'fetchFailed',
        cause:
          output.failure === 'authFailed'
            ? 'authFailed'
            : output.originUnavailable
              ? 'originUnavailable'
              : 'exitStatus',
        exitCode: output.exitCode,
      },
      gitWriteExitError(output),
    );
  }

  async function ensureLocked(
    repoRoot: string,
    git: RepoShadowGit,
    maxAgeMs: number,
    signal?: AbortSignal,
    allowStale = false,
  ): Promise<RepoShadowInfo> {
    assertLive(signal);
    await assertConfined(repoRoot);
    const checkoutPath = checkoutOf(repoRoot);
    const meta = await readMeta(repoRoot);
    let strictFetchFailure: unknown;

    async function sync(
      target: ShadowMeta,
      action: 'refresh' | 'create' | 'createAfterFetch',
    ): Promise<RepoShadowInfo> {
      const create = action !== 'refresh';
      const cwd = create ? repoRoot : checkoutPath;
      assertLive(signal);
      const failure =
        action === 'createAfterFetch'
          ? undefined
          : await fetchOrigin(git, cwd, signal);
      if (failure && !allowStale)
        throw (strictFetchFailure = failure.fetchError);
      const branch = target.defaultBranch;
      try {
        await succeeded(
          git,
          create
            ? { kind: 'shadow-worktree-add', path: checkoutPath, branch }
            : { kind: 'shadow-checkout-detached', branch },
          cwd,
        );
      } catch (error) {
        assertLive(signal);
        if (
          failure &&
          error instanceof GitRepositoryWriteError &&
          error.code === 'exit_status'
        )
          throw failure;
        throw error;
      }
      const info = { repoRoot, checkoutPath, defaultBranch: branch };
      if (failure)
        return { ...info, lastSyncAt: target.lastSyncAt, stale: failure.stale };
      const lastSyncAt = new Date(now()).toISOString();
      await writeMeta(repoRoot, { ...target, lastSyncAt });
      return { ...info, lastSyncAt };
    }

    if (meta !== null) {
      if (completed(meta) && fresh(meta, maxAgeMs))
        return { repoRoot, checkoutPath, ...pick(meta) };
      try {
        return await sync(meta, 'refresh');
      } catch (error) {
        if (error instanceof RepoShadowCancelledError) throw error;
        if (error === strictFetchFailure && completed(meta)) {
          keptShadowFailures.add(error as object);
          throw error;
        }
      }
    }
    assertLive(signal);
    const selected = await git.defaultBranch(repoRoot);
    let defaultBranch = selected;
    assertLive(signal);
    if (
      defaultBranch === null &&
      allowStale &&
      (await git.hasOriginUrl(repoRoot))
    ) {
      assertLive(signal);
      const failure = await fetchOrigin(git, repoRoot, signal);
      if (failure) throw failure;
      defaultBranch = await git.defaultBranch(repoRoot);
      assertLive(signal);
    }
    if (defaultBranch === null) throw new RepoShadowNoDefaultBranchError();
    await rm(checkoutPath, { recursive: true, force: true });
    await rm(metaOf(repoRoot), { force: true });
    await git
      .run(
        { kind: 'worktree-remove', path: checkoutPath, force: false },
        repoRoot,
      )
      .catch(() => undefined);
    await mkdir(dirOf(repoRoot), { recursive: true });
    await assertConfined(repoRoot);
    const provisional: ShadowMeta = {
      version: 1,
      repoPath: repoRoot,
      defaultBranch,
      lastSyncAt: new Date(0).toISOString(),
    };
    await writeMeta(repoRoot, provisional);
    return sync(provisional, selected === null ? 'createAfterFetch' : 'create');
  }

  function pick(meta: ShadowMeta): {
    defaultBranch: string;
    lastSyncAt: string;
  } {
    return { defaultBranch: meta.defaultBranch, lastSyncAt: meta.lastSyncAt };
  }

  function lockedEnsure(
    repoRoot: string,
    git: RepoShadowGit,
    maxAgeMs: number,
    bypassFailureCache: boolean,
    signal?: AbortSignal,
    allowStale = false,
  ): Promise<RepoShadowInfo> {
    if (!bypassFailureCache) {
      const failure = recentFailure(repoRoot, allowStale);
      if (failure !== null) return Promise.reject(failure);
    }
    return withRepoLock(repoRoot, async () => {
      try {
        const info = await ensureLocked(
          repoRoot,
          git,
          maxAgeMs,
          signal,
          allowStale,
        );
        if (!allowStale || failures.get(repoRoot)?.strictOnly !== true)
          failures.delete(repoRoot);
        return info;
      } catch (error) {
        recordFailure(repoRoot, error);
        throw error;
      }
    });
  }

  function armFailureWake(): void {
    if (failureWake !== null) return;
    let earliest = Infinity;
    for (const [repoRoot, failure] of failures)
      if (recentFailure(repoRoot) !== null)
        earliest = Math.min(earliest, failure.at + REPO_SHADOW_FAILURE_TTL_MS);
    if (!Number.isFinite(earliest)) return;
    failureWake = setTimeout(
      () => {
        failureWake = null;
        manager.refreshSources();
      },
      Math.max(0, earliest - now()),
    );
    failureWake.unref?.();
  }

  function scheduleRefresh(repoRoot: string): void {
    if (backgroundRefreshes.has(repoRoot)) return;
    if (recentFailure(repoRoot) !== null) {
      armFailureWake();
      return;
    }
    backgroundRefreshes.add(repoRoot);
    void lockedEnsure(
      repoRoot,
      options.backgroundGit,
      REPO_SHADOW_MAX_AGE_MS,
      true,
    )
      .catch(() => undefined)
      .finally(() => backgroundRefreshes.delete(repoRoot));
  }

  async function refreshSourcesOnce(): Promise<void> {
    const recorded = await options.recordedRoots();
    for (const repoRoot of new Set(recorded.sources)) {
      const meta = await readMeta(repoRoot);
      if (
        meta !== null &&
        completed(meta) &&
        fresh(meta, REPO_SHADOW_MAX_AGE_MS)
      )
        continue;
      scheduleRefresh(repoRoot);
    }
  }

  function expire(leaseId: string): void {
    const pin = pins.get(leaseId);
    if (!pin) return;
    pins.delete(leaseId);
    clearTimeout(pin.timer);
    pin.release();
  }

  function elapsed(pin: HeldPin): number {
    const mono = monotonic() - pin.grantedMono;
    const wall = now() - pin.grantedWall;
    if (wall < mono - 1_000 || wall > mono + 2_000) return Infinity;
    return Math.max(mono, wall);
  }

  function current(leaseId: string): HeldPin | null {
    const pin = pins.get(leaseId);
    if (!pin) return null;
    if (elapsed(pin) >= pin.deadline) {
      expire(leaseId);
      return null;
    }
    return pin;
  }

  function arm(leaseId: string, pin: HeldPin): void {
    clearTimeout(pin.timer);
    const deadline = pin.deadline;
    pin.timer = setTimeout(
      () => {
        if (pins.get(leaseId) === pin && pin.deadline === deadline)
          current(leaseId);
        if (pins.get(leaseId) === pin) arm(leaseId, pin);
      },
      Math.max(1, deadline - elapsed(pin)),
    );
    pin.timer.unref?.();
  }

  const sameHolder = (
    a: RepoShadowPinHolder,
    b: RepoShadowPinHolder,
  ): boolean =>
    a.clientInstanceId === b.clientInstanceId &&
    a.transportLeaseId === b.transportLeaseId;

  async function linkedRepoRoot(
    checkoutPath: string,
    expected: string,
  ): Promise<boolean> {
    try {
      return (
        (await options.backgroundGit.linkedRoot(checkoutPath)) === expected
      );
    } catch {
      return false;
    }
  }

  async function reapOne(key: string, meta: ShadowMeta): Promise<boolean> {
    const repoRoot = meta.repoPath;
    return withRepoLock(repoRoot, async () => {
      const recorded = await options.recordedRoots();
      if (!recorded.complete || recorded.referenced.includes(repoRoot))
        return false;
      const dir = join(shadowsRoot, key);
      if (!(await assertPlain(dir))) return false;
      const checkoutPath = join(dir, 'checkout');
      const hasCheckout = await assertPlain(checkoutPath);
      if (hasCheckout) {
        if (!(await linkedRepoRoot(checkoutPath, repoRoot))) return false;
        await succeeded(
          options.backgroundGit,
          { kind: 'worktree-remove', path: checkoutPath },
          repoRoot,
        ).catch(async () => {
          await rm(checkoutPath, { recursive: true, force: true });
          await options.backgroundGit
            .run(
              { kind: 'worktree-remove', path: checkoutPath, force: false },
              repoRoot,
            )
            .catch(() => undefined);
        });
      }
      await rm(join(dir, 'meta.json'), { force: true });
      await rmdir(dir).catch(() => undefined);
      failures.delete(repoRoot);
      return true;
    });
  }

  const manager: RepoShadowManager = {
    ensure(repoRoot, git, { bypassFailureCache, signal }) {
      return lockedEnsure(
        repoRoot,
        git,
        REPO_SHADOW_MAX_AGE_MS,
        bypassFailureCache,
        signal,
        true,
      );
    },

    acquirePin(repoRoot, git, { holder, force, signal }) {
      if (!force) {
        const failure = recentFailure(repoRoot);
        if (failure !== null) return Promise.reject(failure);
      }
      return new Promise<RepoShadowPinGrant>((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void): boolean => {
          if (settled) return false;
          settled = true;
          clearTimeout(queueTimer);
          fn();
          return true;
        };
        const queueTimer = setTimeout(
          () => settle(() => reject(new RepoShadowPinTimeoutError('queue'))),
          queueWaitMs,
        );
        queueTimer.unref?.();
        void withRepoLock(repoRoot, async () => {
          if (settled || signal.aborted) {
            settle(() => reject(new RepoShadowCancelledError()));
            return;
          }
          const refused = force ? null : recentFailure(repoRoot);
          if (refused !== null) {
            settle(() => reject(refused));
            return;
          }
          clearTimeout(queueTimer);
          const prepareStarted = monotonic();
          let grant: Omit<RepoShadowPinGrant, 'leaseId' | 'expiresAt'>;
          try {
            const info = await ensureLocked(
              repoRoot,
              git,
              force ? 0 : REPO_SHADOW_MAX_AGE_MS,
              signal,
            );
            failures.delete(repoRoot);
            const headSha = (
              await succeeded(git, { kind: 'head-sha' }, info.checkoutPath)
            ).trim();
            if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha))
              throw new Error('The repository shadow has no readable HEAD.');
            assertLive(signal);
            if (monotonic() - prepareStarted > prepareMs)
              throw new RepoShadowPinTimeoutError('prepare');
            grant = { checkoutPath: info.checkoutPath, headSha };
          } catch (error) {
            if (!(error instanceof RepoShadowPinTimeoutError))
              recordFailure(repoRoot, error);
            settle(() => reject(shadowError(error)));
            return;
          }
          await new Promise<void>((release) => {
            const leaseId = randomBytes(32).toString('hex');
            const pin: HeldPin = {
              repoRoot,
              holder,
              grantedMono: monotonic(),
              grantedWall: now(),
              deadline: Math.min(ttlMs, maxMs),
              detached: false,
              release,
              timer: setTimeout(() => undefined, 0),
            };
            pins.set(leaseId, pin);
            arm(leaseId, pin);
            if (
              !settle(() =>
                resolve({
                  ...grant,
                  leaseId,
                  expiresAt: pin.grantedWall + pin.deadline,
                }),
              )
            )
              expire(leaseId);
          });
        });
      });
    },

    renewPin(leaseId, holder) {
      const pin = current(leaseId);
      if (!pin || pin.detached || !sameHolder(pin.holder, holder))
        throw new RepoShadowPinNotFoundError();
      pin.deadline = Math.min(elapsed(pin) + ttlMs, maxMs);
      arm(leaseId, pin);
      return { expiresAt: pin.grantedWall + pin.deadline };
    },

    pinIsLive(leaseId, holder) {
      const pin = current(leaseId);
      return pin !== null && !pin.detached && sameHolder(pin.holder, holder);
    },

    releasePin(leaseId, holder) {
      const pin = current(leaseId);
      if (!pin || pin.detached || !sameHolder(pin.holder, holder)) return false;
      expire(leaseId);
      return true;
    },

    transportLeaseEnded(transportLeaseId) {
      for (const pin of pins.values())
        if (pin.holder.transportLeaseId === transportLeaseId)
          pin.detached = true;
    },

    refreshSources() {
      if (sourceRun !== null) {
        sourceRunAgain = true;
        return;
      }
      const run = async (): Promise<void> => {
        do {
          sourceRunAgain = false;
          await refreshSourcesOnce().catch(() => undefined);
        } while (sourceRunAgain);
      };
      sourceRun = run().finally(() => {
        sourceRun = null;
      });
    },

    async reapUnreferenced() {
      const recorded = await options.recordedRoots();
      if (!recorded.complete) return [];
      const referenced = new Set(recorded.referenced);
      let names: string[];
      try {
        if (!(await assertPlain(shadowsRoot))) return [];
        names = (await readdir(shadowsRoot, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
      } catch {
        return [];
      }
      const reaped: string[] = [];
      for (const key of names) {
        if (reaped.length >= WORKER_GIT_REPO_SHADOW_MAX_REAPED) break;
        if (!/^[0-9a-f]{16}$/.test(key)) continue;
        let meta: unknown;
        try {
          meta = JSON.parse(
            await readFile(join(shadowsRoot, key, 'meta.json'), 'utf8'),
          );
        } catch {
          continue;
        }
        if (
          !isShadowMeta(meta) ||
          repoShadowKey(meta.repoPath) !== key ||
          referenced.has(meta.repoPath)
        )
          continue;
        if (await reapOne(key, meta).catch(() => false)) reaped.push(key);
      }
      await options.reaped?.(reaped).catch(() => {});
      return reaped;
    },

    expireAllPins() {
      for (const leaseId of Array.from(pins.keys())) expire(leaseId);
      if (failureWake !== null) clearTimeout(failureWake);
      failureWake = null;
    },
  };
  return manager;
}
