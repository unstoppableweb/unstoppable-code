import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  getGitExecutableDetectionMode,
  getGitExecutableProbeOrder,
  getLinuxGitCandidates,
  gitVersionSupportsAttributeSource,
  getMacGitCandidates,
  getWindowsGitCandidates,
  isMacGitShim,
  parseGitVersion,
  parseWhereExeOutput,
  shouldJoinGitExecutableDetection,
} from '@canopy/core-runtime/node';
import {
  GitIgnoreHostError,
  type GitIgnoreHostFailureCode,
} from '@canopy/core-runtime/node/filesystem/read-only-directory-inputs';
import type {
  GitExecutableSelectionFacts,
  GitExecutableSelectionOrigin,
} from '@canopy/core-runtime/node/git';
import {
  type ExecutableStats,
  executableIdentity,
  GitReadError,
  type GitReadCommand,
  type GitReadEnvironment,
  isHostAbsolute,
  type SelectedGit,
  windowsEnvironmentValue,
} from './commands';
import type { GitReadOutput, GitReadRunner } from './runner';

/** The `stat` fields selection reads; Node's `Stats` satisfies it. */
export interface SelectionStats extends ExecutableStats {
  isFile(): boolean;
}

/**
 * Every filesystem lookup selection makes. A seam because the fixed macOS and
 * Windows candidates cannot be staged on disk.
 */
export interface SelectionIo {
  stat(this: void, target: string): Promise<SelectionStats>;
  realpath(this: void, target: string): Promise<string>;
  /** Rejects unless the current user may execute `target`. */
  access(this: void, target: string): Promise<void>;
}

export const NODE_SELECTION_IO: SelectionIo = Object.freeze({
  stat: (target: string) => stat(target),
  realpath: (target: string) => realpath(target),
  access: (target: string) => access(target, constants.X_OK),
});

export interface SelectionTiming {
  /** One detection, and one login-PATH refresh, each from its own start. */
  readonly detectionDeadlineMs: number;
  /** Fallback retry interval; outside Windows also caches unchanged rejections. */
  readonly revalidateMs: number;
  readonly loginPathTtlMs: number;
}

export const DEFAULT_SELECTION_TIMING: SelectionTiming = Object.freeze({
  detectionDeadlineMs: 30_000,
  revalidateMs: 5 * 60_000,
  loginPathTtlMs: 5 * 60_000,
});

export interface SelectionAccount {
  readonly username: string;
  readonly shell: string | null;
}

export interface SelectionOptions {
  readonly os: PlatformOperatingSystem;
  /** `process.arch`; Linux discovery eligibility follows the shared Git policy. */
  readonly arch: string;
  /** The validated startup snapshot. */
  readonly environment: GitReadEnvironment;
  readonly probeDirectory: string;
  readonly runner: Pick<GitReadRunner, 'run'>;
  readonly io: SelectionIo;
  /** Monotonic clock for the rejection and login-PATH TTLs. */
  readonly now: () => number;
  readonly timing: SelectionTiming;
  readonly hostSignal: AbortSignal;
  /** `os.userInfo()`; it throws for an account without a passwd entry. */
  readonly userInfo: () => SelectionAccount;
  readonly uid: () => number | undefined;
}

/**
 * Why validation refused a chosen Git (CAN-9912): the protocol's
 * `CONFIG_GIT_EXECUTABLE_REJECTIONS`, one per check `validate` makes.
 */
export type GitCandidateRejection =
  | 'not-absolute'
  | 'not-git-exe'
  | 'shim'
  | 'missing'
  | 'not-a-file'
  | 'not-executable'
  | 'inaccessible'
  | 'no-version'
  | 'smoke-failed';

export type GitCandidateVerdict =
  | {
      readonly accepted: true;
      readonly path: string;
      readonly version: string;
    }
  | { readonly accepted: false; readonly reason: GitCandidateRejection };

export interface GitSelection {
  /**
   * The executable for one chunk; reads the saved value only when needed.
   * Its version is the one validation parsed, kept only while the file's
   * `stat` identity is unchanged.
   */
  select(
    this: void,
    readSaved: (signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
  ): Promise<SelectedGit>;
  /**
   * The selection `select` would make, as facts with its path. `recheck`
   * skips the fast path that keeps an unchanged earlier selection and the
   * remembered rejection of an unchanged explicit value; on Linux it also
   * awaits a fresh login PATH before discovery. Windows observations
   * always validate anew; forced Windows and Linux rechecks do not join
   * in-flight detection. A selection failure is a result; an abort or a
   * failed saved-value read rejects.
   */
  observe(
    this: void,
    readSaved: (signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
    recheck: boolean,
  ): Promise<GitExecutableSelectionFacts>;
  /**
   * Validates one chosen file as `select` validates an explicit value, for
   * Settings' Browse (CAN-9912). It keeps and forgets nothing: the next
   * selection reads the saved value as before. A stop, the detection
   * deadline or `signal` rejects.
   */
  validateCandidate(
    this: void,
    candidate: string,
    signal: AbortSignal,
  ): Promise<GitCandidateVerdict>;
  /** Starts a stale login-PATH refresh where discovery uses one. */
  prewarm(this: void): void;
  /** `idle` once no detection or login-PATH refresh runs. */
  whenIdle(this: void, signal: AbortSignal): Promise<'idle' | 'pending'>;
}

// desktop-shared config-paths fallbacks when the login probe has not answered.
const MACOS_DEFAULT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const LINUX_DEFAULT_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const LINUX_PATH_MARKER = '__CANOPY_LOGIN_PATH__';

/** Ends a whole detection: host stop, no Windows waiters, or deadline. */
class DetectionEnded extends Error {
  constructor(readonly code: 'stopped' | 'deadline_exceeded') {
    super(code);
  }
}

/**
 * One detection or login-PATH refresh: its deadline, and a signal that aborts
 * with `DetectionEnded` at that deadline or the host's stop.
 */
interface Scope {
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
}

// A caller that reserves filesystem capacity needs the actual completion of
// selection and its lookups, even when cancellation wins the reply race.
const selectionWork = new AsyncLocalStorage<Set<Promise<unknown>>>();

export async function withGitSelectionSettlement<T>(
  run: () => Promise<T>,
): Promise<T> {
  const pending = new Set<Promise<unknown>>();
  try {
    return await selectionWork.run(pending, run);
  } finally {
    // An in-flight selection can start a lookup while we wait for it.
    while (pending.size) await Promise.allSettled([...pending]);
  }
}

export function trackSelection<T>(work: Promise<T>): Promise<T> {
  const pending = selectionWork.getStore();
  if (pending) {
    pending.add(work);
    const settled = (): void => {
      pending.delete(work);
    };
    void work.then(settled, settled);
  }
  return work;
}

/** `work()`, or the first signal's abort reason; `work` itself runs on. */
async function within<T>(
  work: () => Promise<T>,
  signals: readonly AbortSignal[],
): Promise<T> {
  const outcome = await new Promise<
    { readonly value: T } | { readonly error: unknown }
  >((settle) => {
    const preAborted = signals.find((signal) => signal.aborted);
    if (preAborted) return settle({ error: preAborted.reason });
    let done = false;
    const listeners = signals.map((signal): [AbortSignal, () => void] => [
      signal,
      (): void => finish({ error: signal.reason }),
    ]);
    function finish(
      result: { readonly value: T } | { readonly error: unknown },
    ): void {
      if (done) return;
      done = true;
      listeners.forEach(([signal, listener]) =>
        signal.removeEventListener('abort', listener),
      );
      settle(result);
    }
    listeners.forEach(([signal, listener]) =>
      signal.addEventListener('abort', listener, { once: true }),
    );
    let pending: Promise<T>;
    try {
      pending = trackSelection(work());
    } catch (error) {
      return finish({ error });
    }
    pending.then(
      (value) => finish({ value }),
      (error: unknown) => finish({ error }),
    );
  });
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

/** Rethrows the abort reason of the first aborted signal. */
function throwIfEnded(signals: readonly AbortSignal[]): void {
  signals.forEach((signal) => signal.throwIfAborted());
}

/**
 * A validated Git: its path, parsed version, and `stat` identity from before
 * the version probe. A replacement during or after the probe therefore fails
 * the runner's spawn-time identity check, which binds the version.
 */
interface Validated {
  readonly path: string;
  readonly version: string;
  readonly identity: string;
}

type Verdict =
  | Validated
  /** `identity`: the validated file's, when validation reached its `stat`. */
  | {
      readonly rejected: true;
      readonly identity: string | undefined;
      readonly unusable: boolean;
      readonly reason: GitCandidateRejection;
    };

type Detected = (
  | (Validated & {
      readonly fromSaved: boolean;
      readonly origin: GitExecutableSelectionOrigin;
      readonly revalidateAt: number;
    })
  | { readonly failure: GitIgnoreHostFailureCode }
) & { readonly wingetAvailable?: boolean };

class SelectionFailed extends GitIgnoreHostError {
  constructor(
    readonly facts: Extract<Detected, { failure: GitIgnoreHostFailureCode }>,
  ) {
    super(facts.failure);
  }
}

type SelectionResult = SelectedGit & {
  readonly origin: GitExecutableSelectionOrigin;
  readonly wingetAvailable?: boolean;
};

interface Accepted extends Validated {
  readonly wingetAvailable?: boolean;
  readonly key: string;
  readonly saved: string;
  readonly fromSaved: boolean;
  readonly origin: GitExecutableSelectionOrigin;
  /** A rejected explicit value is retried from here, through detection. */
  readonly revalidateAt: number;
}

function errnoCode(error: unknown): string | undefined {
  const code: unknown = Reflect.get(Object(error), 'code');
  return typeof code === 'string' ? code : undefined;
}

const missing = (code: string | undefined): boolean =>
  code === 'ENOENT' || code === 'ENOTDIR';

const exitedZero = (output: GitReadOutput | null): output is GitReadOutput =>
  output !== null && output.code === 0 && output.signal === null;

const identityOfError = (error: unknown): string =>
  `error:${errnoCode(error) ?? 'unknown'}`;

/** Counts outstanding host work for `stop()`. */
function createWork(): {
  track<T>(this: void, work: Promise<T>): Promise<T>;
  whenIdle(this: void, signal: AbortSignal): Promise<'idle' | 'pending'>;
} {
  const outstanding = new Set<Promise<unknown>>();
  return {
    track<T>(work: Promise<T>): Promise<T> {
      outstanding.add(work);
      const forget = (): void => void outstanding.delete(work);
      work.then(forget, forget);
      return work;
    },
    async whenIdle(signal: AbortSignal): Promise<'idle' | 'pending'> {
      let abort = (): void => undefined;
      const aborted = new Promise<'pending'>((settle) => {
        abort = (): void => settle('pending');
        signal.addEventListener('abort', abort, { once: true });
      });
      try {
        // Work tracked while waiting (a detection's refresh) is waited for too.
        while (outstanding.size > 0) {
          if (signal.aborted) return 'pending';
          const settled = Promise.allSettled(Array.from(outstanding)).then(
            () => 'idle' as const,
          );
          if ((await Promise.race([settled, aborted])) === 'pending')
            return 'pending';
        }
        return 'idle';
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
  };
}

/**
 * Desktop's `detectGitExecutableInternal` and `getResolvedGitExecutableForSpawn`
 * (apps/desktop-app git-executable.ts), read-only: nothing is installed,
 * saved, cleared or published. Outside Windows, a failed explicit value is
 * remembered for `revalidateMs` while its file is unchanged instead of cleared;
 * a forced recheck validates it anew.
 */
export function createGitSelection(options: SelectionOptions): GitSelection {
  const { os, environment, probeDirectory, runner, io, now, timing } = options;
  const linuxDiscovery =
    getGitExecutableDetectionMode(os, options.arch) === 'linux';
  const work = createWork();
  const override = (
    (os === 'win32'
      ? windowsEnvironmentValue(environment, 'CANOPY_GIT_EXECUTABLE')
      : environment.CANOPY_GIT_EXECUTABLE) ?? ''
  ).trim();

  // ----------------------------------------------------- probe environment

  let account: SelectionAccount | null | undefined;
  function accountFacts(): SelectionAccount | null {
    if (account === undefined) {
      try {
        const info = options.userInfo();
        account = { username: info.username, shell: info.shell };
      } catch {
        account = null;
      }
    }
    return account;
  }

  let macEnvironment: GitReadEnvironment | undefined;
  /**
   * macOS probes run with a login shell and the account's names, which a
   * GUI-launched desktop inherits and the daemon's allowlisted startup
   * environment may lack.
   */
  function probeEnvironment(): GitReadEnvironment {
    if (os !== 'darwin') return environment;
    if (macEnvironment) return macEnvironment;
    const facts = accountFacts();
    const accountShell = facts?.shell ?? '';
    const shell =
      environment.SHELL ||
      (path.posix.isAbsolute(accountShell) ? accountShell : '/bin/zsh');
    macEnvironment = Object.freeze({
      ...environment,
      SHELL: shell,
      ...(facts ? { USER: facts.username, LOGNAME: facts.username } : {}),
    });
    return macEnvironment;
  }

  function scratchRoot(): string {
    const configured = environment.TMPDIR;
    return configured && path.posix.isAbsolute(configured)
      ? configured
      : '/tmp';
  }

  // ----------------------------------------------------------------- probes

  /** A scope from now; `close` once its work settles. */
  function openScope(): Scope & {
    stop(this: void): void;
    /** Ends the scope with the caller's own reason (CAN-9912 Browse). */
    cancel(this: void, reason: unknown): void;
    close(this: void): void;
  } {
    const deadlineAt = performance.now() + timing.detectionDeadlineMs;
    const ending = new AbortController();
    const host = options.hostSignal;
    const stop = (): void => ending.abort(new DetectionEnded('stopped'));
    const timer = setTimeout(
      () => ending.abort(new DetectionEnded('deadline_exceeded')),
      timing.detectionDeadlineMs,
    );
    timer.unref?.();
    if (host.aborted) stop();
    else host.addEventListener('abort', stop, { once: true });
    return {
      deadlineAt,
      signal: ending.signal,
      stop,
      cancel: (reason): void => ending.abort(reason),
      close: (): void => {
        clearTimeout(timer);
        host.removeEventListener('abort', stop);
      },
    };
  }

  /** `work` until `scope` ends; a stalled lookup or probe is abandoned. */
  const scoped = <T>(scope: Scope, work: () => Promise<T>): Promise<T> =>
    within(work, [scope.signal]);

  /**
   * One probe in `probeDirectory`. A stop or the detection deadline ends the
   * detection; any other failure is this probe's alone (`null`).
   */
  async function probe(
    command: GitReadCommand,
    scope: Scope,
    environment: GitReadEnvironment = probeEnvironment(),
  ): Promise<GitReadOutput | null> {
    try {
      return await scoped(scope, () =>
        runner.run(command, {
          cwd: probeDirectory,
          environment,
          deadlineAt: scope.deadlineAt,
          signal: scope.signal,
        }),
      );
    } catch (error) {
      if (error instanceof DetectionEnded) throw error;
      if (options.hostSignal.aborted) throw new DetectionEnded('stopped');
      // A scope its caller cancelled ends here, never as a failed probe; a
      // stop or deadline keeps the handling below.
      if (
        scope.signal.aborted &&
        !(scope.signal.reason instanceof DetectionEnded)
      )
        throw scope.signal.reason;
      const cause =
        error instanceof GitReadError && error.code === 'cleanup_unconfirmed'
          ? error.failure
          : error;
      if (cause instanceof GitReadError && cause.code === 'deadline_exceeded')
        throw new DetectionEnded('deadline_exceeded');
      return null;
    }
  }

  // ------------------------------------------------------------- login PATH

  let loginPath: string | undefined;
  let loginPathAt = 0;
  let refreshing: Promise<void> | null = null;

  const loginPathFallback = (): string =>
    environment.PATH || (os === 'linux' ? LINUX_DEFAULT_PATH : MACOS_DEFAULT_PATH); // prettier-ignore
  const loginPathFresh = (): boolean =>
    loginPath !== undefined && now() - loginPathAt < timing.loginPathTtlMs;

  /**
   * Probes swallow every failure here: a missing login PATH is not fatal. The
   * refresh still ends with its scope.
   */
  async function quietProbe(
    command: GitReadCommand,
    scope: Scope,
  ): Promise<GitReadOutput | null> {
    try {
      return await probe(command, scope);
    } catch {
      scope.signal.throwIfAborted();
      return null;
    }
  }

  /** desktop-shared config-paths: the last non-empty line, trimmed. */
  async function macLoginPath(scope: Scope): Promise<string | undefined> {
    const output = await quietProbe({ kind: 'macos-login-shell-path' }, scope);
    if (!exitedZero(output)) return undefined;
    const lines = output.stdout.split('\n').filter((line) => line.trim());
    return lines[lines.length - 1]?.trim() || undefined;
  }

  async function executableShell(
    shell: string,
    scope: Scope,
  ): Promise<boolean> {
    if (!path.posix.isAbsolute(shell) || /[\0\r\n]/.test(shell)) return false;
    try {
      if (!(await scoped(scope, () => io.stat(shell))).isFile()) return false;
      await scoped(scope, () => io.access(shell));
      return true;
    } catch {
      scope.signal.throwIfAborted();
      return false;
    }
  }

  /** desktop-shared config-paths `getLinuxAccountShell`. */
  async function accountShell(scope: Scope): Promise<string | undefined> {
    const uid = options.uid();
    if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0)
      return undefined;
    const output = await quietProbe({ kind: 'getent-passwd', uid }, scope);
    if (!exitedZero(output)) return undefined;
    const records = output.stdout.trim().split('\n');
    if (records.length !== 1) return undefined;
    const fields = (records[0] ?? '').split(':');
    return fields.length === 7 && fields[2] === String(uid)
      ? fields[6]
      : undefined;
  }

  /** desktop-shared config-paths `resolveLinuxLoginShellPath`. */
  async function linuxLoginPath(scope: Scope): Promise<string | undefined> {
    const shell = environment.SHELL?.trim() || (await accountShell(scope));
    const shells =
      shell && shell !== '/bin/bash' ? [shell, '/bin/bash'] : ['/bin/bash'];
    for (const candidate of shells) {
      if (!(await executableShell(candidate, scope))) continue;
      const output = await quietProbe(
        { kind: 'linux-login-shell-path', shell: candidate },
        scope,
      );
      if (!exitedZero(output)) continue;
      const markerAt = output.stdout.lastIndexOf(LINUX_PATH_MARKER);
      if (markerAt < 0) continue;
      const value =
        (output.stdout.slice(markerAt + LINUX_PATH_MARKER.length).split('\n')[0] ?? '') // prettier-ignore
          .replace(/\r$/, '');
      if (value.trim().length > 0 && !/[\0\r]/.test(value)) return value;
    }
    return undefined;
  }

  /**
   * Shared by every caller, under its own scope from its start; a failed
   * probe keeps the previous value. A detection awaiting it stops waiting at
   * its own deadline.
   */
  function refreshLoginPath(): Promise<void> {
    if (refreshing) return refreshing;
    // Nothing starts after a stop, which may already have reported idle.
    if (options.hostSignal.aborted) return Promise.resolve();
    const scope = openScope();
    const resolving =
      os === 'darwin' ? macLoginPath(scope) : linuxLoginPath(scope);
    const refresh = resolving
      .catch(() => undefined)
      .then((resolved) => {
        scope.close();
        loginPath = resolved ?? loginPath ?? loginPathFallback();
        loginPathAt = now();
        refreshing = null;
      });
    refreshing = work.track(refresh);
    return refresh;
  }

  /** macOS: stale-while-revalidate, as desktop's `getLoginShellPath`. */
  function currentLoginPath(): string {
    if (!loginPathFresh()) void refreshLoginPath();
    return loginPath ?? loginPathFallback();
  }

  /**
   * Linux: desktop awaits `prewarmLoginShellPath` before discovery; a forced
   * recheck refreshes even a fresh login PATH, sharing an in-flight probe.
   */
  async function awaitedLoginPath(
    scope: Scope,
    force: boolean,
  ): Promise<string> {
    if (force || !loginPathFresh()) await scoped(scope, refreshLoginPath);
    return loginPath ?? loginPathFallback();
  }

  // ------------------------------------------------------------- validation

  /** desktop `validateGitExecutable`; the rejection carries the file's identity. */
  async function validate(candidate: string, scope: Scope): Promise<Verdict> {
    const value = candidate.trim();
    let identity: string | undefined;
    let unusable = true;
    const reject = (reason: GitCandidateRejection): Verdict => ({
      rejected: true,
      identity,
      unusable,
      reason,
    });
    if (!value || !isHostAbsolute(os, value)) return reject('not-absolute');
    if (os === 'darwin' && isMacGitShim(value)) return reject('shim');
    if (os === 'win32' && path.win32.basename(value).toLowerCase() !== 'git.exe') return reject('not-git-exe'); // prettier-ignore

    let target = value;
    let validated: string;
    let step: 'lookup' | 'access' = 'lookup';
    try {
      if (os === 'darwin') {
        target = await scoped(scope, () => io.realpath(value));
        if (isMacGitShim(target)) return reject('shim');
      }
      const found = await scoped(scope, () => io.stat(target));
      validated = identity = executableIdentity(found);
      if (!found.isFile()) return reject('not-a-file');
      step = 'access';
      if (os === 'linux') await scoped(scope, () => io.access(target));
    } catch (error) {
      scope.signal.throwIfAborted();
      identity ??= identityOfError(error);
      // Desktop Windows detection treats every failed stat as a missing file.
      const absent = os === 'win32' || missing(errnoCode(error));
      unusable = !absent;
      return reject(
        absent
          ? 'missing'
          : step === 'access'
            ? 'not-executable'
            : 'inaccessible',
      );
    }

    const probed = await probe({ kind: 'git-version', executable: target }, scope); // prettier-ignore
    const version = exitedZero(probed)
      ? parseGitVersion(`${probed.stdout}\n${probed.stderr}`, {
          numeric: os === 'linux',
        })
      : null;
    if (!version) return reject('no-version');
    if (os === 'darwin') {
      const smoke = await probe(
        {
          kind: 'git-bare-init-smoke',
          executable: target,
          temporaryRoot: scratchRoot(),
        },
        scope,
      );
      if (!exitedZero(smoke)) return reject('smoke-failed');
    }
    return { path: target, version, identity: validated };
  }

  // -------------------------------------------------------------- discovery

  function windowsWingetEnvironment(): GitReadEnvironment {
    const localAppData = windowsEnvironmentValue(environment, 'LOCALAPPDATA');
    const currentPath = windowsEnvironmentValue(environment, 'PATH');
    if (
      !localAppData ||
      !currentPath ||
      !isHostAbsolute('win32', localAppData) ||
      /[;"\r\n]/.test(localAppData)
    )
      return environment;
    // The daemon launch PATH omits App Installer's per-user aliases. Only
    // winget discovery may search them; Git and spawn environments stay intact.
    return Object.freeze({
      ...Object.fromEntries(
        Object.entries(environment).filter(
          ([key]) => key.toUpperCase() !== 'PATH',
        ),
      ),
      PATH: `${currentPath};${path.win32.join(localAppData, 'Microsoft', 'WindowsApps')}`,
    });
  }

  async function macCandidates(scope: Scope): Promise<string[]> {
    const currentPath = currentLoginPath();
    const printed = await probe({ kind: 'xcode-select-print-path' }, scope);
    return getMacGitCandidates({
      loginPath: currentPath,
      developerDir: exitedZero(printed) ? printed.stdout.trim() : null,
      paths: {
        join: (...parts) => path.posix.join(...parts),
        isAbsolute: (value) => path.posix.isAbsolute(value),
      },
    });
  }

  /** `where.exe git` runs in the trusted probe directory. */
  async function windowsCandidates(scope: Scope): Promise<string[]> {
    const where = await probe({ kind: 'where-git' }, scope);
    const value = (name: string): string | undefined =>
      windowsEnvironmentValue(environment, name);
    return [
      ...(exitedZero(where) ? parseWhereExeOutput(where.stdout) : []),
      ...getWindowsGitCandidates({
        programFiles: value('ProgramFiles'),
        programFilesX86: value('ProgramFiles(x86)'),
        localAppData: value('LOCALAPPDATA'),
        join: (...parts) => path.win32.join(...parts),
      }),
    ];
  }

  // ------------------------------------------------------- shared selection

  let accepted: Accepted | null = null;
  interface Detection {
    readonly token: symbol;
    readonly work: Promise<Detected>;
    readonly stop: () => void;
    waiters: number;
  }
  const inFlight = new Map<string, Detection>();

  // Stop Windows PATH discovery before the next filesystem probe,
  // synchronously on the last abort, even if the current stat
  // settles in the same turn. Its raw promise remains in selectionWork.
  function waitForDetection(
    key: string,
    detection: Detection,
    signal: AbortSignal,
  ): Promise<Detected> {
    if (os !== 'win32') return detection.work;
    detection.waiters++;
    const leave = (): void => {
      if (--detection.waiters > 0) return;
      if (inFlight.get(key) === detection) inFlight.delete(key);
      if (current === detection.token) current = null;
      detection.stop();
    };
    if (signal.aborted) leave();
    else signal.addEventListener('abort', leave, { once: true });
    return detection.work.finally(() =>
      signal.removeEventListener('abort', leave),
    );
  }

  /**
   * The detection serving the latest request: the only one that records.
   * `null` while that request needs none.
   */
  let current: symbol | null = null;
  /** Requests are ordered by when they read the saved value. */
  let savedReads = 0;
  /** The newest read whose request has established its key: the latest. */
  let latestRequest = 0;
  /** Explicit values that failed, by value: the file identity and time then. */
  const rejections = new Map<
    string,
    { readonly identity: string; readonly at: number }
  >();
  let linuxDiscovered: string | null = null;

  /**
   * The value's `stat` identity, or the lookup error's. Ends with the first
   * of `signals` to abort, rethrowing its reason.
   */
  async function identityOf(
    value: string,
    signals: readonly AbortSignal[],
  ): Promise<string> {
    if (!value) return 'none';
    if (!isHostAbsolute(os, value)) return 'relative';
    try {
      return executableIdentity(await within(() => io.stat(value), signals));
    } catch (error) {
      throwIfEnded(signals);
      return identityOfError(error);
    }
  }

  /**
   * An explicit value (saved or override): skipped while rejected for an
   * unchanged file, else validated. Windows and forced rechecks always
   * retry, so a repaired Git is seen at once. Only the current detection
   * records.
   */
  async function tryExplicit(
    value: string,
    knownIdentity: string | undefined,
    scope: Scope,
    isCurrent: () => boolean,
    force: boolean,
  ): Promise<
    Validated | { readonly rejectedAt: number; readonly unusable: boolean }
  > {
    const prior = rejections.get(value);
    if (
      os !== 'win32' &&
      !force &&
      prior &&
      now() - prior.at < timing.revalidateMs
    ) {
      const identity =
        knownIdentity ?? (await identityOf(value, [scope.signal]));
      if (identity === prior.identity)
        return { rejectedAt: prior.at, unusable: true };
    }
    const verdict = await validate(value, scope);
    if ('path' in verdict) {
      if (isCurrent()) rejections.delete(value);
      return verdict;
    }
    const at = now();
    // Recorded as the check above reads it: a value rejected before its stat
    // (relative, a shim) is keyed by `identityOf` too.
    const identity =
      knownIdentity ??
      verdict.identity ??
      (await identityOf(value, [scope.signal]));
    // Only while current: a failure seen then is real for this identity, so it
    // stays after a later supersession. Revisit if supersession must roll back.
    if (isCurrent()) rejections.set(value, { identity, at });
    return { rejectedAt: at, unusable: verdict.unusable };
  }

  async function detectMacOrWindows(
    saved: string,
    savedIdentity: string,
    scope: Scope,
    isCurrent: () => boolean,
    force: boolean,
  ): Promise<Detected> {
    let revalidateAt = Number.POSITIVE_INFINITY;
    let foundUnusable = false;
    // As desktop: the first valid Git that can ignore in-tree attributes
    // wins, else the first valid one (CAN-10194).
    let fallback: Detected | undefined;
    const explicit: [string, string | undefined][] = [];
    if (saved) explicit.push([saved, savedIdentity]);
    if (override && override !== saved) explicit.push([override, undefined]);
    for (const [value, identity] of explicit) {
      const outcome = await tryExplicit(
        value,
        identity,
        scope,
        isCurrent,
        force,
      );
      if ('path' in outcome) {
        const selected: Detected = {
          ...outcome,
          fromSaved: value === saved,
          origin: value === saved ? 'saved' : 'override',
          revalidateAt,
        };
        if (gitVersionSupportsAttributeSource(outcome.version)) return selected;
        // Desktop reads an override only when the saved Git is unusable, as
        // before CAN-10194: a valid saved Git always outranked an override.
        // A browsed Git is replaced too; the preference can't tell it apart.
        fallback = selected;
        break;
      }
      if (os === 'win32' && outcome.unusable) foundUnusable = true;
      revalidateAt = Math.min(
        revalidateAt,
        outcome.rejectedAt + timing.revalidateMs,
      );
    }

    const candidates =
      os === 'darwin'
        ? await macCandidates(scope)
        : await windowsCandidates(scope);
    for (const candidate of getGitExecutableProbeOrder(os, candidates)) {
      const verdict = await validate(candidate, scope);
      if ('path' in verdict) {
        const discovered: Detected = { ...verdict, fromSaved: false, origin: 'discovered', revalidateAt }; // prettier-ignore
        if (gitVersionSupportsAttributeSource(verdict.version))
          return discovered;
        fallback ??= discovered;
        continue;
      }
      if (os === 'win32' && verdict.unusable) foundUnusable = true;
    }
    if (fallback) return fallback;
    return {
      failure:
        os === 'win32' && foundUnusable
          ? 'selection_rejected'
          : 'git_unavailable',
    };
  }

  /**
   * desktop `detectLinuxGitExecutable`: a broken explicit choice is reported,
   * never replaced. The snapshot override counts as explicit even when a
   * desktop published it as its own discovery: the daemon cannot tell.
   * Discovery-cache writes follow the overlay's rule: only while current, and
   * kept after a later supersession.
   */
  async function detectLinux(
    saved: string,
    savedIdentity: string,
    scope: Scope,
    isCurrent: () => boolean,
    force: boolean,
  ): Promise<Detected> {
    const explicit = saved || override;
    if (explicit) {
      const outcome = await tryExplicit(
        explicit,
        saved ? savedIdentity : undefined,
        scope,
        isCurrent,
        force,
      );
      if ('path' in outcome)
        return {
          ...outcome,
          fromSaved: Boolean(saved),
          origin: saved ? 'saved' : 'override',
          revalidateAt: Number.POSITIVE_INFINITY,
        };
      return { failure: 'git_unavailable' };
    }
    const accept = (
      found: Validated,
      origin: GitExecutableSelectionOrigin,
    ): Detected => {
      if (isCurrent()) linuxDiscovered = found.path;
      return { ...found, fromSaved: false, origin, revalidateAt: Number.POSITIVE_INFINITY }; // prettier-ignore
    };
    const cached = linuxDiscovered;
    if (cached) {
      const verdict = await validate(cached, scope);
      if ('path' in verdict) return accept(verdict, 'discovery-cache');
      if (isCurrent() && linuxDiscovered === cached) linuxDiscovered = null;
    }
    for (const { path: candidate, source } of getLinuxGitCandidates(
      await awaitedLoginPath(scope, force),
    )) {
      const verdict = await validate(candidate, scope);
      if ('path' in verdict) return accept(verdict, source);
    }
    return { failure: 'git_unavailable' };
  }

  /**
   * One detection under its own scope: every lookup, probe and awaited
   * login-PATH refresh ends with it, so it settles by its deadline.
   */
  async function runDetection(
    saved: string,
    savedIdentity: string,
    isServing: () => boolean,
    scope: ReturnType<typeof openScope>,
    force: boolean,
  ): Promise<Detected> {
    const isCurrent = (): boolean => isServing() && !scope.signal.aborted;
    let wingetAvailable = false;
    const windowsFacts = (): { wingetAvailable?: boolean } =>
      os === 'win32' ? { wingetAvailable } : {};
    try {
      if (os === 'win32') {
        const winget = await probe(
          { kind: 'where-winget' },
          scope,
          windowsWingetEnvironment(),
        );
        wingetAvailable =
          exitedZero(winget) && parseWhereExeOutput(winget.stdout).length > 0;
      }
      const detected =
        os === 'linux'
          ? await detectLinux(saved, savedIdentity, scope, isCurrent, force)
          : await detectMacOrWindows(
              saved,
              savedIdentity,
              scope,
              isCurrent,
              force,
            );
      return { ...detected, ...windowsFacts() };
    } catch (error) {
      return {
        ...windowsFacts(),
        failure:
          error instanceof DetectionEnded ? error.code : 'git_unavailable',
      };
    } finally {
      scope.close();
    }
  }

  /**
   * Single-flight per key unless a Windows or Linux recheck is forced (as
   * desktop: a forced Linux recheck must not reuse a login PATH read before
   * it). The latest request's detection, started or joined, is current.
   */
  function detect(
    key: string,
    saved: string,
    savedIdentity: string,
    isLatest: () => boolean,
    force: boolean,
    signal: AbortSignal,
  ): Promise<Detected> {
    const pending = inFlight.get(key);
    if (pending && shouldJoinGitExecutableDetection(os, force)) {
      if (isLatest()) current = pending.token;
      return waitForDetection(key, pending, signal);
    }
    if (options.hostSignal.aborted)
      return Promise.resolve({ failure: 'stopped' });
    const token = Symbol(key);
    if (isLatest()) current = token;
    const isServing = (): boolean =>
      current === token && !options.hostSignal.aborted;
    const scope = openScope();
    const detection = work.track(
      runDetection(saved, savedIdentity, isServing, scope, force).then(
        (detected) => {
          if (inFlight.get(key)?.token === token) inFlight.delete(key);
          if (isServing())
            accepted = 'path' in detected ? { ...detected, key, saved } : null;
          return detected;
        },
      ),
    );
    const flight = { token, work: detection, stop: scope.stop, waiters: 0 };
    // A Windows recheck delayed in stat must not replace newer joinable work.
    if (os !== 'win32' || isLatest()) inFlight.set(key, flight);
    return waitForDetection(key, flight, signal);
  }

  /**
   * desktop's spawn fast path: the file's `stat` keeps the selection, `null`
   * re-runs detection (ENOENT, ENOTDIR, or no longer the validated file). Any
   * other lookup error does not prove the installation gone and is surfaced.
   */
  async function stillSelected(
    selected: string,
    signals: readonly AbortSignal[],
  ): Promise<SelectionStats | null> {
    const look = <T>(work: () => Promise<T>): Promise<T> =>
      within(work, signals);
    try {
      const real =
        os === 'darwin' ? await look(() => io.realpath(selected)) : selected;
      if (real !== selected || (os === 'darwin' && isMacGitShim(real)))
        return null;
      const found = await look(() => io.stat(real));
      if (!found.isFile()) return null;
      if (os === 'linux') await look(() => io.access(selected));
      return found;
    } catch (error) {
      throwIfEnded(signals);
      if (missing(errnoCode(error))) return null;
      throw new GitIgnoreHostError('selection_rejected');
    }
  }

  /**
   * A replaced file keeps the selection, as desktop, but not its version. The
   * file can still change before its spawn, so the identity goes with it.
   */
  function selectedGit(
    selected: Accepted,
    current: SelectionStats,
  ): SelectedGit {
    return executableIdentity(current) === selected.identity
      ? {
          executable: selected.path,
          version: selected.version,
          identity: selected.identity,
        }
      : { executable: selected.path, version: undefined };
  }

  /** The fast path's selection, unless rechecked or no longer selected. */
  async function keptSelection(
    selected: Accepted,
    requested: readonly AbortSignal[],
    recheck: boolean,
  ): Promise<SelectionResult | null> {
    if (recheck) return null;
    const found = await stillSelected(selected.path, requested);
    return found
      ? {
          ...selectedGit(selected, found),
          origin: selected.origin,
          ...(os === 'win32'
            ? { wingetAvailable: selected.wingetAvailable }
            : {}),
        }
      : null;
  }

  /** The request's own lookups end with the stop or the request's signal. */
  async function selectOnce(
    readSaved: (signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
    recheck = false,
    observation = false,
  ): Promise<SelectionResult> {
    const raw = await readSaved(signal);
    const read = ++savedReads;
    if (typeof raw !== 'string')
      throw new GitIgnoreHostError('invalid_request');
    const saved = raw.trim();
    const requested = [options.hostSignal, signal];
    const savedIdentity = await identityOf(saved, requested);
    // A stop during the lookup starts no detection after `whenIdle` settled.
    if (options.hostSignal.aborted) throw new GitIgnoreHostError('stopped');
    // R6 overlay keying omits the override's identity: a repaired override
    // waits behind a selected fallback until detection re-runs (the TTL, a
    // failed fast path, a saved-value change). Revisit if it must win at once.
    const key = JSON.stringify([saved, savedIdentity]);
    // Unless a newer read already established its key, this request is now
    // the latest: a pending detection for another key no longer serves it,
    // even when the fast path keeps its selection.
    if (read > latestRequest) {
      latestRequest = read;
      current = inFlight.get(key)?.token ?? null;
      // Desktop holds no discovery while a choice is saved: it forgets it on
      // every save or clear (`setCachedGitExecutablePath`,
      // `clearCachedGitExecutablePath`). So the latest request's saved choice
      // drops it, whichever detection serves that request. An override needs
      // no clear: with one, Linux never discovers.
      if (os === 'linux' && saved) linuxDiscovered = null;
    }
    const isLatest = (): boolean => read === latestRequest;
    const selected = accepted;
    if (selected?.key === key && now() < selected.revalidateAt) {
      const kept = await keptSelection(
        selected,
        requested,
        recheck || (os === 'win32' && observation),
      );
      if (kept) return kept;
    } else if (
      (os !== 'win32' || !observation) &&
      selected?.fromSaved &&
      selected.saved === saved &&
      savedIdentity.startsWith('error:') &&
      !missing(savedIdentity.slice('error:'.length))
    ) {
      // The saved file became unreadable: as desktop, keep it and surface that.
      throw new GitIgnoreHostError('selection_rejected');
    }
    throwIfEnded(requested);
    const detected = await detect(
      key,
      saved,
      savedIdentity,
      isLatest,
      recheck,
      signal,
    );
    if ('failure' in detected)
      throw os === 'win32'
        ? new SelectionFailed(detected)
        : new GitIgnoreHostError(detected.failure);
    return {
      executable: detected.path,
      version: detected.version,
      identity: detected.identity,
      origin: detected.origin,
      ...(os === 'win32' ? { wingetAvailable: detected.wingetAvailable } : {}),
    };
  }

  async function select(
    readSaved: (signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
  ): Promise<SelectedGit> {
    // desktop: an unrequired platform spawns the override or `git` unvalidated.
    if (os === 'linux' && !linuxDiscovery)
      return { executable: override || 'git', version: undefined };
    try {
      // One shared read may run eight Git commands, but only one of its
      // preference reads or executable lookups may use a worker at a time.
      // Recheck after waking alongside other waiters. Register the winner
      // before yielding, and let the subprocess run outside this queue.
      const pending = selectionWork.getStore();
      while (pending?.size) await Promise.allSettled([...pending]);
      signal.throwIfAborted();
      const { executable, version, identity } = await trackSelection(
        selectOnce(readSaved, signal),
      );
      return identity === undefined
        ? { executable, version }
        : { executable, version, identity };
    } catch (error) {
      if (options.hostSignal.aborted) throw new GitIgnoreHostError('stopped');
      throw error;
    }
  }

  async function observe(
    readSaved: (signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
    recheck: boolean,
  ): Promise<GitExecutableSelectionFacts> {
    if (os === 'linux' && !linuxDiscovery)
      return { ready: true, version: null, path: override || null, origin: 'unvalidated', override: Boolean(override) }; // prettier-ignore
    let saved = '';
    const reading = async (readSignal: AbortSignal): Promise<unknown> => {
      const raw = await readSaved(readSignal);
      if (typeof raw === 'string') saved = raw.trim();
      return raw;
    };
    try {
      const chosen = await selectOnce(reading, signal, recheck, true);
      return {
        ready: true,
        version: chosen.version ?? null,
        path: chosen.executable,
        origin: chosen.origin,
        override: Boolean(override),
        ...(os === 'win32'
          ? { wingetAvailable: chosen.wingetAvailable ?? false }
          : {}),
      };
    } catch (error) {
      if (options.hostSignal.aborted)
        return { ready: false, code: 'stopped', explicit: false };
      if (!(error instanceof GitIgnoreHostError)) throw error;
      // A kept selection that cannot be looked up is the explicit choice's
      // failure only when that choice was selected (a discovered fallback
      // is a candidate's); Linux x64/arm64 also report any broken explicit
      // choice instead of replacing it.
      const rejectedOrigin = accepted?.origin;
      return {
        ready: false,
        code: error.code,
        ...(os === 'win32'
          ? {
              wingetAvailable:
                error instanceof SelectionFailed
                  ? (error.facts.wingetAvailable ?? false)
                  : false,
            }
          : {}),
        explicit:
          (os !== 'win32' &&
            error.code === 'selection_rejected' &&
            (rejectedOrigin === 'saved' || rejectedOrigin === 'override')) ||
          (linuxDiscovery && Boolean(saved || override)),
      };
    }
  }

  async function validateCandidate(
    candidate: string,
    signal: AbortSignal,
  ): Promise<GitCandidateVerdict> {
    signal.throwIfAborted();
    if (options.hostSignal.aborted) throw new GitIgnoreHostError('stopped');
    const scope = openScope();
    // The caller's abort ends the probes too: none starts after it, and a
    // running one is killed. The scope stays open, and the work tracked for
    // idle, until the validation itself settles.
    const cancel = (): void => scope.cancel(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    const validating = work.track(
      validate(candidate, scope).finally(() => {
        signal.removeEventListener('abort', cancel);
        scope.close();
      }),
    );
    try {
      const verdict = await within(() => validating, [signal, scope.signal]);
      return 'rejected' in verdict
        ? { accepted: false, reason: verdict.reason }
        : { accepted: true, path: verdict.path, version: verdict.version };
    } catch (error) {
      if (error instanceof DetectionEnded)
        throw new GitIgnoreHostError(error.code);
      throw error;
    }
  }

  function prewarm(): void {
    if (os === 'darwin' || linuxDiscovery)
      if (!loginPathFresh()) void refreshLoginPath();
  }

  return Object.freeze({
    select,
    observe,
    validateCandidate,
    prewarm,
    whenIdle: (signal: AbortSignal) => work.whenIdle(signal),
  });
}
