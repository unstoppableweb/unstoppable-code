import { userInfo } from 'node:os';
import {
  captureWindowsClosureContext,
  observeWindowsClosure,
} from '../supervision/windows-closure';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  GitIgnoreHostError,
  type GitIgnoreCheckRequest,
  type GitIgnoredListingRequest,
  type GitIgnoreHostFailureCode,
  type GitIgnoreHostPort,
} from '@canopy/core-runtime/node/filesystem/read-only-directory-inputs';
import {
  GitRepositoryReadError,
  type GitExecutableSelectionFacts,
  type GitExecutableSelectionRequest,
  type GitRepositoryBlobReadRequest,
  type GitRepositoryBlobReadResult,
  type GitRepositoryReadPort,
  type GitRepositoryReadRequest,
} from '@canopy/core-runtime/node/git';
import {
  GIT_DIRECTORY_ENTRY_FAILURE,
  gitRepositoryCommandFor,
  GitReadError,
  type GitReadEnvironment,
  isHostAbsolute,
  lazyFetchRefused,
  type SelectedGit,
  validateEnvironment,
} from './commands';
import {
  createGitReadRunner,
  type GitReadOutput,
  type GitReadRunner,
  type GitReadRunnerOptions,
} from './runner';
import {
  createGitSelection,
  DEFAULT_SELECTION_TIMING,
  type GitCandidateVerdict,
  type GitSelection,
  NODE_SELECTION_IO,
  type SelectionAccount,
  type SelectionIo,
  type SelectionTiming,
} from './selection';

export { withGitSelectionSettlement } from './selection';
export type { GitCandidateRejection, GitCandidateVerdict } from './selection';
export { GIT_DIRECTORY_ENTRY_FAILURE, isHostAbsolute } from './commands';

export interface GitReadHostCleanupReport {
  readonly kind: 'scratch_removal' | 'kill';
  readonly outcome: 'failed' | 'cleanup_unconfirmed';
}

export interface GitReadHostOptions {
  readonly os: PlatformOperatingSystem;
  readonly nativePath?: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly probeDirectory: string;
  readonly onCleanupReport?: (report: GitReadHostCleanupReport) => void;
}

export interface GitReadSelected {
  readonly executable: string;
  readonly version: string | null;
}

export interface GitReadSelections {
  readonly selections: readonly GitReadSelected[];
  readonly overflow: boolean;
}

export const GIT_READ_SELECTION_LIMITS = Object.freeze({
  selections: 4,
  executableLength: 4096,
  versionLength: 256,
});

export interface GitReadHost {
  readonly port: GitIgnoreHostPort;
  readonly repository: GitRepositoryReadPort;
  selectWriteExecutable(
    this: void,
    readSavedExecutablePath: (signal: AbortSignal) => Promise<string>,
    signal: AbortSignal,
  ): Promise<string>;
  validateExecutable(
    this: void,
    candidate: string,
    signal: AbortSignal,
  ): Promise<GitCandidateVerdict>;
  prewarm(this: void): void;
  lastFailure(this: void): GitIgnoreHostFailureCode | null;
  selections(this: void): GitReadSelections;
  stop(
    this: void,
    signal: AbortSignal,
  ): Promise<{ readonly state: 'stopped' | 'cleanup_unconfirmed' }>;
}

export interface GitReadHostTiming extends SelectionTiming {
  readonly requestDeadlineMs: number;
}

export interface GitReadHostSeams {
  readonly arch?: string;
  readonly io?: SelectionIo;
  readonly now?: () => number;
  readonly timing?: Partial<GitReadHostTiming>;
  readonly userInfo?: () => SelectionAccount;
  readonly uid?: () => number | undefined;
  readonly runner?: Pick<
    GitReadRunnerOptions,
    'operations' | 'timing' | 'scratch' | 'isExecutable'
  >;
  readonly createRunner?: (options: GitReadRunnerOptions) => GitReadRunner;
}

function fieldOf(source: unknown, key: string): unknown {
  try {
    return Reflect.get(Object(source), key);
  } catch {
    return undefined;
  }
}

function copyEnvironment(source: unknown): Record<string, unknown> | null {
  try {
    if (typeof source !== 'object' || source === null) return null;
    const copied: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source))
      if (value !== undefined) copied[key] = value;
    return copied;
  } catch {
    return null;
  }
}

const NOT_GIT_REPOSITORY =
  /^fatal:\s+(?:not a git repository|gitfile does not point to a valid repository)\b/i;

function isSpawnFailure(error: unknown): boolean {
  const syscall = fieldOf(error, 'syscall');
  return typeof syscall === 'string' && syscall.startsWith('spawn');
}

function defaultAccount(): SelectionAccount {
  const info = userInfo();
  return { username: info.username, shell: info.shell };
}

export function createGitReadHost(options: GitReadHostOptions): GitReadHost {
  return createGitReadHostWith(options, {});
}

export function createGitReadHostWith(
  options: GitReadHostOptions,
  seams: GitReadHostSeams,
): GitReadHost {
  const os = fieldOf(options, 'os');
  const closure =
    os === 'win32' ? observeWindowsClosure('git-host') : undefined;
  const checkClosureContext =
    os === 'win32' ? captureWindowsClosureContext() : undefined;
  const probeDirectory = fieldOf(options, 'probeDirectory');
  const reporter = fieldOf(options, 'onCleanupReport');
  const snapshot = copyEnvironment(fieldOf(options, 'environment'));
  const timing: GitReadHostTiming = {
    ...DEFAULT_SELECTION_TIMING,
    requestDeadlineMs: 30_000,
    ...seams.timing,
  };
  const stopping = new AbortController();
  let stopped = false;
  let failure: GitIgnoreHostFailureCode | null = null;
  const selected: GitReadSelected[] = [];
  let selectionOverflow = false;

  function recordSelected({ executable, version }: SelectedGit): void {
    const entry = { executable, version: version ?? null };
    if (
      selected.some(
        (kept) =>
          kept.executable === entry.executable &&
          kept.version === entry.version,
      )
    )
      return;
    if (
      selected.length >= GIT_READ_SELECTION_LIMITS.selections ||
      entry.executable.length > GIT_READ_SELECTION_LIMITS.executableLength ||
      (entry.version?.length ?? 0) > GIT_READ_SELECTION_LIMITS.versionLength
    )
      selectionOverflow = true;
    else selected.push(Object.freeze(entry));
  }

  function report(outcome: GitReadHostCleanupReport): void {
    try {
      if (typeof reporter === 'function')
        Reflect.apply(reporter, undefined, [Object.freeze(outcome)]);
    } catch {}
  }

  interface Ready {
    readonly os: PlatformOperatingSystem;
    readonly environment: GitReadEnvironment;
    readonly runner: GitReadRunner;
    readonly selection: GitSelection;
  }
  let ready: Ready | undefined;

  function readiness(): Ready | 'invalid_request' | 'environment_invalid' {
    if (ready !== undefined) return ready;
    const supported = os === 'darwin' || os === 'linux' || os === 'win32';
    if (
      !supported ||
      typeof probeDirectory !== 'string' ||
      !isHostAbsolute(os, probeDirectory)
    )
      return 'invalid_request';
    if (snapshot === null) return 'environment_invalid';
    let environment: GitReadEnvironment;
    try {
      environment = validateEnvironment(snapshot);
    } catch {
      return 'environment_invalid';
    }
    const runner = (seams.createRunner ?? createGitReadRunner)({
      ...seams.runner,
      os,
      nativePath: options.nativePath,
      hostSignal: stopping.signal,
      onKillCleanup: (outcome) => report({ kind: 'kill', outcome }),
      onScratchCleanupFailure: (error) =>
        report({
          kind: 'scratch_removal',
          outcome:
            error instanceof GitReadError &&
            error.code === 'cleanup_unconfirmed'
              ? 'cleanup_unconfirmed'
              : 'failed',
        }),
    });
    const selection = createGitSelection({
      os,
      arch: seams.arch ?? process.arch,
      environment,
      probeDirectory,
      runner,
      io: seams.io ?? NODE_SELECTION_IO,
      now: seams.now ?? ((): number => performance.now()),
      timing,
      hostSignal: stopping.signal,
      userInfo: seams.userInfo ?? defaultAccount,
      uid: seams.uid ?? ((): number | undefined => process.getuid?.()),
    });
    ready = { os, environment, runner, selection };
    return ready;
  }

  function failWith(code: GitIgnoreHostFailureCode): never {
    failure = code;
    throw new GitIgnoreHostError(code);
  }

  function codeOf(error: unknown): GitIgnoreHostFailureCode {
    if (error instanceof GitIgnoreHostError) return error.code;
    if (stopping.signal.aborted) return 'stopped';
    if (error instanceof GitReadError)
      return error.code === 'command_not_found'
        ? 'git_unavailable'
        : error.code;
    return isSpawnFailure(error) ? 'git_unavailable' : 'exit_status';
  }

  async function checkIgnoredPaths(
    request: GitIgnoreCheckRequest,
  ): Promise<Set<string>> {
    checkClosureContext?.();
    const signal = fieldOf(request, 'signal');
    if (signal instanceof AbortSignal) signal.throwIfAborted();
    if (stopped) failWith('stopped');
    const root = fieldOf(request, 'root');
    const paths = fieldOf(request, 'relativePaths');
    const readSaved = fieldOf(request, 'readSavedExecutablePath');
    if (
      !(signal instanceof AbortSignal) ||
      typeof root !== 'string' ||
      !Array.isArray(paths) ||
      typeof readSaved !== 'function'
    )
      failWith('invalid_request');
    if (paths.length === 0) return new Set();
    const host = readiness();
    if (typeof host === 'string') failWith(host);
    const readSavedExecutablePath = (saved: AbortSignal): Promise<unknown> =>
      Promise.resolve().then((): unknown =>
        Reflect.apply(readSaved, request, [saved]),
      );
    try {
      const ignored = await host.runner.checkIgnoredPathsSelected({
        cwd: root,
        paths,
        environment: host.environment,
        deadlineAt: performance.now() + timing.requestDeadlineMs,
        signal,
        executableForChunk: async (_chunk, selectionSignal) => {
          try {
            return await host.selection.select(
              readSavedExecutablePath,
              selectionSignal,
            );
          } catch (error) {
            if (error instanceof GitIgnoreHostError || selectionSignal.aborted)
              throw error;
            throw new GitIgnoreHostError('git_unavailable');
          }
        },
        onChunkStarted: (_chunk, started) => recordSelected(started),
      });
      failure = null;
      return ignored;
    } catch (error) {
      signal.throwIfAborted();
      return failWith(codeOf(error));
    }
  }

  async function untilAborted<T>(
    work: Promise<T>,
    signals: readonly AbortSignal[],
  ): Promise<T> {
    const outcome = await new Promise<
      { readonly value: T } | { readonly error: unknown }
    >((settle) => {
      let done = false;
      const listeners = signals.map((each): [AbortSignal, () => void] => [
        each,
        (): void => finish({ error: each.reason }),
      ]);
      function finish(
        result: { readonly value: T } | { readonly error: unknown },
      ): void {
        if (done) return;
        done = true;
        listeners.forEach(([each, listener]) =>
          each.removeEventListener('abort', listener),
        );
        settle(result);
      }
      const preAborted = signals.find((each) => each.aborted);
      if (preAborted) return finish({ error: preAborted.reason });
      listeners.forEach(([each, listener]) =>
        each.addEventListener('abort', listener, { once: true }),
      );
      work.then(
        (value) => finish({ value }),
        (error: unknown) => finish({ error }),
      );
    });
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  async function runRepositoryCommand(
    request: GitRepositoryReadRequest | GitRepositoryBlobReadRequest,
  ): Promise<GitReadOutput> {
    checkClosureContext?.();
    const signal = fieldOf(request, 'signal');
    if (signal instanceof AbortSignal) signal.throwIfAborted();
    const failRead = (code: GitIgnoreHostFailureCode): never => {
      throw new GitRepositoryReadError(code);
    };
    if (stopped) failRead('stopped');
    const cwd = fieldOf(request, 'cwd');
    const read = fieldOf(request, 'read');
    const readSaved = fieldOf(request, 'readSavedExecutablePath');
    const forwarded = fieldOf(request, 'environment');
    if (
      !(signal instanceof AbortSignal) ||
      typeof cwd !== 'string' ||
      typeof readSaved !== 'function'
    )
      return failRead('invalid_request');
    const host = readiness();
    if (typeof host === 'string') return failRead(host);
    if (!isHostAbsolute(host.os, cwd)) return failRead('invalid_request');
    let environment = host.environment;
    if (forwarded !== undefined) {
      const copied = copyEnvironment(forwarded);
      try {
        environment = validateEnvironment(copied);
      } catch {
        return failRead('invalid_request');
      }
    }
    const deadlineAt = performance.now() + timing.requestDeadlineMs;
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new GitReadError('deadline_exceeded')),
      timing.requestDeadlineMs,
    );
    try {
      const command = gitRepositoryCommandFor(host.os, read);
      const readSavedExecutablePath = (saved: AbortSignal): Promise<unknown> =>
        Promise.resolve().then((): unknown =>
          Reflect.apply(readSaved, request, [saved]),
        );
      const selectionSignal = AbortSignal.any([signal, deadline.signal]);
      const selected = await untilAborted(
        host.selection.select(readSavedExecutablePath, selectionSignal),
        [selectionSignal, stopping.signal],
      ).catch((error: unknown) => {
        if (
          error instanceof GitIgnoreHostError ||
          selectionSignal.aborted ||
          stopping.signal.aborted
        )
          throw error;
        throw new GitIgnoreHostError('git_unavailable');
      });
      const planned = command(selected.executable);
      const output = await host.runner.run(planned, {
        cwd,
        environment,
        deadlineAt,
        signal,
      });
      if (output.code !== 0 || output.signal !== null) {
        const entered = Reflect.get(planned, 'directory') !== undefined;
        const unsignaledExit128 = output.code === 128 && output.signal === null;
        const directoryUnentered =
          unsignaledExit128 &&
          entered &&
          output.stderr.startsWith(`fatal: ${GIT_DIRECTORY_ENTRY_FAILURE}`);
        throw new GitRepositoryReadError('exit_status', {
          exitCode: output.code,
          lazyFetchBlocked: lazyFetchRefused(output.stderr),
          directoryUnentered,
          notGitRepository:
            unsignaledExit128 &&
            entered &&
            !directoryUnentered &&
            NOT_GIT_REPOSITORY.test(output.stderr),
        });
      }
      return output;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GitRepositoryReadError) {
        if (stopping.signal.aborted) return failRead('stopped');
        throw error;
      }
      const code = codeOf(error);
      if (code === 'exit_status' && error instanceof GitReadError)
        throw new GitRepositoryReadError(code, {
          exitCode: error.exitCode,
          lazyFetchBlocked: error.lazyFetchBlocked,
          directoryUnentered: error.directoryUnentered,
        });
      if (
        code === 'cleanup_unconfirmed' &&
        error instanceof GitReadError &&
        error.expired !== undefined
      )
        throw new GitRepositoryReadError(code, { expired: error.expired });
      return failRead(code);
    } finally {
      clearTimeout(timer);
    }
  }

  async function readRepository(
    request: GitRepositoryReadRequest,
  ): Promise<string> {
    return (await runRepositoryCommand(request)).stdout;
  }

  async function readRepositoryBytes(
    request: GitRepositoryBlobReadRequest,
  ): Promise<GitRepositoryBlobReadResult> {
    const read = fieldOf(request, 'read');
    if (fieldOf(read, 'kind') !== 'blob-content') {
      throw new GitRepositoryReadError('invalid_request');
    }
    const output = await runRepositoryCommand(request);
    return {
      data: Buffer.from(output.stdoutBytes ?? new Uint8Array()),
      truncated: output.stdoutTruncated === true,
    };
  }

  async function validateExecutable(
    candidate: string,
    signal: AbortSignal,
  ): Promise<GitCandidateVerdict> {
    checkClosureContext?.();
    signal.throwIfAborted();
    if (stopped) throw new GitRepositoryReadError('stopped');
    const host = readiness();
    if (typeof host === 'string') throw new GitRepositoryReadError(host);
    return untilAborted(host.selection.validateCandidate(candidate, signal), [
      signal,
    ]);
  }

  async function selectExecutable(
    request: GitExecutableSelectionRequest,
  ): Promise<GitExecutableSelectionFacts> {
    checkClosureContext?.();
    const signal = fieldOf(request, 'signal');
    if (signal instanceof AbortSignal) signal.throwIfAborted();
    const readSaved = fieldOf(request, 'readSavedExecutablePath');
    const recheck = fieldOf(request, 'recheck');
    if (stopped) return { ready: false, code: 'stopped', explicit: false };
    if (
      !(signal instanceof AbortSignal) ||
      typeof readSaved !== 'function' ||
      typeof recheck !== 'boolean'
    )
      throw new GitRepositoryReadError('invalid_request');
    const host = readiness();
    if (typeof host === 'string') throw new GitRepositoryReadError(host);
    const readSavedExecutablePath = (saved: AbortSignal): Promise<unknown> =>
      Promise.resolve().then((): unknown =>
        Reflect.apply(readSaved, request, [saved]),
      );
    return untilAborted(
      host.selection.observe(readSavedExecutablePath, signal, recheck),
      [signal],
    );
  }

  async function listIgnoredPathEntries(
    request: GitIgnoredListingRequest,
  ): Promise<string[]> {
    checkClosureContext?.();
    const signal = fieldOf(request, 'signal');
    if (signal instanceof AbortSignal) signal.throwIfAborted();
    if (stopped) failWith('stopped');
    const root = fieldOf(request, 'root');
    const readSaved = fieldOf(request, 'readSavedExecutablePath');
    if (
      !(signal instanceof AbortSignal) ||
      typeof root !== 'string' ||
      typeof readSaved !== 'function'
    )
      failWith('invalid_request');
    const host = readiness();
    if (typeof host === 'string') failWith(host);
    const readSavedExecutablePath = (saved: AbortSignal): Promise<unknown> =>
      Promise.resolve().then((): unknown =>
        Reflect.apply(readSaved, request, [saved]),
      );
    try {
      const entries = await host.runner.listIgnoredPathsSelected({
        cwd: root,
        environment: host.environment,
        deadlineAt: performance.now() + timing.requestDeadlineMs,
        signal,
        selectExecutable: async (selectionSignal) => {
          try {
            return await host.selection.select(
              readSavedExecutablePath,
              selectionSignal,
            );
          } catch (error) {
            if (error instanceof GitIgnoreHostError || selectionSignal.aborted)
              throw error;
            throw new GitIgnoreHostError('git_unavailable');
          }
        },
        onStarted: recordSelected,
      });
      failure = null;
      return entries;
    } catch (error) {
      signal.throwIfAborted();
      return failWith(codeOf(error));
    }
  }

  async function selectWriteExecutable(
    readSaved: (signal: AbortSignal) => Promise<string>,
    signal: AbortSignal,
  ): Promise<string> {
    checkClosureContext?.();
    if (!(signal instanceof AbortSignal) || typeof readSaved !== 'function')
      throw new GitRepositoryReadError('invalid_request');
    signal.throwIfAborted();
    if (stopped) throw new GitRepositoryReadError('stopped');
    const host = readiness();
    if (typeof host === 'string') throw new GitRepositoryReadError(host);
    try {
      const selected = await untilAborted(
        host.selection.select(readSaved, signal),
        [signal, stopping.signal],
      );
      return selected.executable;
    } catch (error) {
      signal.throwIfAborted();
      if (stopping.signal.aborted) throw new GitRepositoryReadError('stopped');
      throw new GitRepositoryReadError(
        error instanceof GitIgnoreHostError ? error.code : 'git_unavailable',
      );
    }
  }

  function prewarm(): void {
    checkClosureContext?.();
    try {
      const host = stopped ? undefined : readiness();
      if (typeof host === 'object') host.selection.prewarm();
    } catch {}
  }

  async function stop(
    signal: AbortSignal,
  ): Promise<{ readonly state: 'stopped' | 'cleanup_unconfirmed' }> {
    checkClosureContext?.();
    if (!(signal instanceof AbortSignal))
      throw new GitIgnoreHostError('invalid_request');
    if (stopped) throw new GitIgnoreHostError('stopped');
    stopped = true;
    stopping.abort(new GitIgnoreHostError('stopped'));
    const host = ready ?? null;
    if (host === null) {
      closure?.close();
      return { state: 'stopped' };
    }
    const selection = await host.selection.whenIdle(signal);
    const runner = await host.runner.whenIdle(signal);
    if (selection !== 'idle' || runner !== 'idle') closure?.unsafe();
    closure?.close();
    return {
      state:
        selection === 'idle' && runner === 'idle'
          ? 'stopped'
          : 'cleanup_unconfirmed',
    };
  }

  async function readRepositoryToplevel(request: {
    readonly cwd: string;
    readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
    readonly signal: AbortSignal;
  }): Promise<string | null> {
    const signal = fieldOf(request, 'signal');
    if (!(signal instanceof AbortSignal))
      throw new GitRepositoryReadError('invalid_request');
    const target = fieldOf(request, 'cwd');
    if (typeof target !== 'string')
      throw new GitRepositoryReadError('invalid_request');
    const readSaved = fieldOf(request, 'readSavedExecutablePath');
    if (typeof readSaved !== 'function')
      throw new GitRepositoryReadError('invalid_request');
    if (typeof probeDirectory !== 'string')
      throw new GitRepositoryReadError('invalid_request');
    try {
      const stdout = await readRepository({
        cwd: probeDirectory,
        read: { kind: 'toplevel', directory: target },
        readSavedExecutablePath: request.readSavedExecutablePath,
        signal,
      });
      const toplevel = stdout.replace(/(?:\r?\n)+$/, '');
      return toplevel.length > 0 ? toplevel : null;
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof GitRepositoryReadError &&
        error.code === 'exit_status' &&
        error.exitCode === 128 &&
        !error.directoryUnentered
      ) {
        return null;
      }
      throw error;
    }
  }

  const operatingSystem =
    os === 'darwin' || os === 'linux' || os === 'win32' ? os : undefined;

  return Object.freeze({
    port: Object.freeze({
      checkIgnoredPaths,
      listIgnoredPathEntries,
      readRepositoryToplevel,
      ...(operatingSystem !== undefined && { operatingSystem }),
    }),
    repository: Object.freeze({
      readRepository,
      readRepositoryBytes,
      selectExecutable,
    }),
    selectWriteExecutable,
    validateExecutable,
    prewarm,
    lastFailure: (): GitIgnoreHostFailureCode | null => failure,
    selections: (): GitReadSelections =>
      Object.freeze({
        selections: Object.freeze([...selected]),
        overflow: selectionOverflow,
      }),
    stop,
  });
}
