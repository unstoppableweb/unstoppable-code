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

export interface SelectionStats extends ExecutableStats {
  isFile(): boolean;
}

export interface SelectionIo {
  stat(this: void, target: string): Promise<SelectionStats>;
  realpath(this: void, target: string): Promise<string>;
  access(this: void, target: string): Promise<void>;
}

export const NODE_SELECTION_IO: SelectionIo = Object.freeze({
  stat: (target: string) => stat(target),
  realpath: (target: string) => realpath(target),
  access: (target: string) => access(target, constants.X_OK),
});

export interface SelectionTiming {
  readonly detectionDeadlineMs: number;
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
  readonly arch: string;
  readonly environment: GitReadEnvironment;
  readonly probeDirectory: string;
  readonly runner: Pick<GitReadRunner, 'run'>;
  readonly io: SelectionIo;
  readonly now: () => number;
  readonly timing: SelectionTiming;
  readonly hostSignal: AbortSignal;
  readonly userInfo: () => SelectionAccount;
  readonly uid: () => number | undefined;
}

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
  select(
    this: void,
    readSaved: (signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
  ): Promise<SelectedGit>;
  observe(
    this: void,
    readSaved: (signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
    recheck: boolean,
  ): Promise<GitExecutableSelectionFacts>;
  validateCandidate(
    this: void,
    candidate: string,
    signal: AbortSignal,
  ): Promise<GitCandidateVerdict>;
  prewarm(this: void): void;
  whenIdle(this: void, signal: AbortSignal): Promise<'idle' | 'pending'>;
}

const MACOS_DEFAULT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const LINUX_DEFAULT_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const LINUX_PATH_MARKER = '__CANOPY_LOGIN_PATH__';

class DetectionEnded extends Error {
  constructor(readonly code: 'stopped' | 'deadline_exceeded') {
    super(code);
  }
}

interface Scope {
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
}

const selectionWork = new AsyncLocalStorage<Set<Promise<unknown>>>();

export async function withGitSelectionSettlement<T>(
  run: () => Promise<T>,
): Promise<T> {
  const pending = new Set<Promise<unknown>>();
  try {
    return await selectionWork.run(pending, run);
  } finally {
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

function throwIfEnded(signals: readonly AbortSignal[]): void {
  signals.forEach((signal) => signal.throwIfAborted());
}

interface Validated {
  readonly path: string;
  readonly version: string;
  readonly identity: string;
}

type Verdict =
  | Validated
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

  function openScope(): Scope & {
    stop(this: void): void;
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

  const scoped = <T>(scope: Scope, work: () => Promise<T>): Promise<T> =>
    within(work, [scope.signal]);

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

  let loginPath: string | undefined;
  let loginPathAt = 0;
  let refreshing: Promise<void> | null = null;

  const loginPathFallback = (): string =>
    environment.PATH || (os === 'linux' ? LINUX_DEFAULT_PATH : MACOS_DEFAULT_PATH); // prettier-ignore
  const loginPathFresh = (): boolean =>
    loginPath !== undefined && now() - loginPathAt < timing.loginPathTtlMs;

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
      const value = (
        output.stdout
          .slice(markerAt + LINUX_PATH_MARKER.length)
          .split('\n')[0] ?? ''
      ).replace(/\r$/, '');
      if (value.trim().length > 0 && !/[\0\r]/.test(value)) return value;
    }
    return undefined;
  }

  function refreshLoginPath(): Promise<void> {
    if (refreshing) return refreshing;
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

  function currentLoginPath(): string {
    if (!loginPathFresh()) void refreshLoginPath();
    return loginPath ?? loginPathFallback();
  }

  async function awaitedLoginPath(
    scope: Scope,
    force: boolean,
  ): Promise<string> {
    if (force || !loginPathFresh()) await scoped(scope, refreshLoginPath);
    return loginPath ?? loginPathFallback();
  }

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

  let accepted: Accepted | null = null;
  interface Detection {
    readonly token: symbol;
    readonly work: Promise<Detected>;
    readonly stop: () => void;
    waiters: number;
  }
  const inFlight = new Map<string, Detection>();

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

  let current: symbol | null = null;
  let savedReads = 0;
  let latestRequest = 0;
  const rejections = new Map<
    string,
    { readonly identity: string; readonly at: number }
  >();
  let linuxDiscovered: string | null = null;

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
    const identity =
      knownIdentity ??
      verdict.identity ??
      (await identityOf(value, [scope.signal]));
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
    if (os !== 'win32' || isLatest()) inFlight.set(key, flight);
    return waitForDetection(key, flight, signal);
  }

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
    if (options.hostSignal.aborted) throw new GitIgnoreHostError('stopped');
    const key = JSON.stringify([saved, savedIdentity]);
    if (read > latestRequest) {
      latestRequest = read;
      current = inFlight.get(key)?.token ?? null;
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
    if (os === 'linux' && !linuxDiscovery)
      return { executable: override || 'git', version: undefined };
    try {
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
