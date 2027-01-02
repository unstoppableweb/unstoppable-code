import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type {
  PlatformOperatingSystem,
  PlatformExecutionProcessServices,
  PlatformExecutionOutput,
} from '@canopy/core-runtime';
import { trackSelection } from './selection';
import { createChildServices } from '../supervision/child';
import {
  createExecutionProcessServices,
  ExecutionProcessError,
  type ExecutionProcessOperations,
  type ExecutionProcessRootExit,
} from '../supervision/execution-process';
import { killProcessTree } from '../supervision/kill-tree';
import { createJobLauncher } from '../supervision/owned-child';
import {
  captureWindowsClosureContext,
  observeWindowsClosure,
} from '../supervision/windows-closure';
import {
  NODE_SUPERVISION,
  type SupervisionOperations,
} from '../supervision/shared';
import {
  dischargesFsmonitor,
  executableIdentity,
  GitReadError,
  type GitReadCommand,
  type GitReadEnvironment,
  type GitReadPlan,
  gitReadExpiryOf,
  isHostAbsolute,
  isRepositoryCommand,
  requiresWindowsContainment,
  planGitReadCommand,
  readsWorkingTree,
  searchPath,
  type SelectedGit,
  validateEnvironment,
  windowsChildEnvironment,
  windowsEnvironmentValue,
} from './commands';
import {
  type ExecutableProbe,
  nodeExecutableProbe,
  resolveBareCommand,
} from './resolve';

export interface GitReadTiming {
  readonly drainMs: number;
  readonly cleanupReserveMs: number;
  readonly escalateMs: number;
  readonly requestDeadlineMs: number;
}

const DEFAULT_TIMING: GitReadTiming = {
  drainMs: 250,
  cleanupReserveMs: 2_000,
  escalateMs: 1_000,
  requestDeadlineMs: 30_000,
};
const CHECK_IGNORE_CHUNK_SIZE = 5_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface GitReadRunnerOptions {
  readonly os: PlatformOperatingSystem;
  readonly nativePath?: string;
  readonly createWindowsProcesses?: (
    onRootTreeEmpty: NonNullable<ExecutionProcessOperations['onRootTreeEmpty']>,
  ) => PlatformExecutionProcessServices;
  readonly hostSignal?: AbortSignal;
  readonly operations?: Partial<SupervisionOperations>;
  readonly timing?: Partial<GitReadTiming>;
  readonly scratch?: Partial<ScratchOperations>;
  readonly isExecutable?: ExecutableProbe;
  readonly imageIdentity?: (file: string) => string | undefined;
  readonly onScratchCleanupFailure?: (error: unknown) => void;
  readonly onKillCleanup?: (outcome: 'failed' | 'cleanup_unconfirmed') => void;
}

export interface ScratchOperations {
  create(prefix: string): Promise<string>;
  remove(directory: string): Promise<void>;
}

const NODE_SCRATCH: ScratchOperations = {
  create: (prefix) => mkdtemp(prefix),
  remove: (directory) => rm(directory, { recursive: true, force: true }),
};

export interface GitReadRequest {
  readonly cwd: string;
  readonly environment: GitReadEnvironment;
  readonly deadlineAt: number;
  readonly signal?: AbortSignal;
}

export interface GitReadOutput {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stdoutBytes?: Uint8Array;
  readonly stdoutTruncated?: boolean;
  readonly stderr: string;
  readonly pipes: 'closed' | 'abandoned';
}

export interface GitCheckIgnoreSelection {
  readonly cwd: string;
  readonly paths: readonly string[];
  readonly environment: GitReadEnvironment;
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
  readonly executableForChunk: (
    chunk: number,
    signal: AbortSignal,
    deadlineAt: number,
  ) => Promise<string | SelectedGit>;
  readonly onChunkStarted?: (chunk: number, started: SelectedGit) => void;
}

export interface GitIgnoredListingSelection {
  readonly cwd: string;
  readonly environment: GitReadEnvironment;
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
  readonly selectExecutable: (
    signal: AbortSignal,
    deadlineAt: number,
  ) => Promise<string | SelectedGit>;
  readonly onStarted?: (started: SelectedGit) => void;
}

export interface GitReadRunner {
  run(command: GitReadCommand, request: GitReadRequest): Promise<GitReadOutput>;
  checkIgnoredPathsWith(
    executable: string | SelectedGit,
    cwd: string,
    paths: readonly string[],
    environment: GitReadEnvironment,
    signal?: AbortSignal,
  ): Promise<Set<string>>;
  checkIgnoredPathsSelected(
    request: GitCheckIgnoreSelection,
  ): Promise<Set<string>>;
  listIgnoredPathsSelected(
    request: GitIgnoredListingSelection,
  ): Promise<string[]>;
  whenIdle(signal: AbortSignal): Promise<'idle' | 'pending'>;
}

type Settlement =
  | { readonly output: GitReadOutput }
  | { readonly error: unknown };

type Waited<T> =
  | { readonly value: T }
  | { readonly error: unknown }
  | { readonly aborted: unknown }
  | { readonly expired: true };

function timerAt(at: number, run: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    const wait = at - performance.now();
    timer = setTimeout(
      () => (wait > MAX_TIMER_MS ? arm() : run()),
      Math.min(Math.max(0, wait), MAX_TIMER_MS),
    );
  };
  arm();
  return () => clearTimeout(timer);
}

function createActivity(): {
  begin(): () => void;
  track<T>(work: Promise<T>): Promise<T>;
  whenIdle(signal: AbortSignal): Promise<'idle' | 'pending'>;
} {
  let outstanding = 0;
  const waiters = new Set<() => void>();
  function begin(): () => void {
    outstanding += 1;
    let ended = false;
    return (): void => {
      if (ended) return;
      ended = true;
      outstanding -= 1;
      if (outstanding === 0) waiters.forEach((wake) => wake());
    };
  }
  function track<T>(work: Promise<T>): Promise<T> {
    const end = begin();
    work.then(end, end);
    return work;
  }
  function whenIdle(signal: AbortSignal): Promise<'idle' | 'pending'> {
    return new Promise((settle) => {
      if (outstanding === 0) return settle('idle');
      if (signal.aborted) return settle('pending');
      const finish = (state: 'idle' | 'pending'): void => {
        waiters.delete(wake);
        signal.removeEventListener('abort', abort);
        settle(state);
      };
      const wake = (): void => finish('idle');
      const abort = (): void => finish('pending');
      waiters.add(wake);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  return { begin, track, whenIdle };
}

class StreamCapture {
  private readonly decoder = new StringDecoder('utf8');
  private readonly chunks: string[] = [];
  private bytes = 0;
  overflowed = false;

  constructor(private readonly limit: number) {}

  write(chunk: Buffer): boolean {
    return this.add(this.decoder.write(chunk));
  }

  end(): boolean {
    return this.add(this.decoder.end());
  }

  text(): string {
    return this.chunks.join('');
  }

  private add(text: string): boolean {
    if (text === '' || this.overflowed) return false;
    this.bytes += Buffer.byteLength(text, 'utf8');
    if (this.bytes > this.limit) return (this.overflowed = true);
    this.chunks.push(text);
    return false;
  }
}

class BinaryCapture {
  private readonly chunks: Buffer[] = [];
  private total = 0;
  overflowed = false;
  truncated = false;

  constructor(
    private readonly limit: number,
    private readonly truncateOnLimit: boolean,
  ) {}

  write(chunk: Buffer): boolean {
    if (this.overflowed || this.truncated || chunk.byteLength === 0)
      return false;
    const remaining = this.limit - this.total;
    if (chunk.byteLength <= remaining) {
      this.chunks.push(Buffer.from(chunk));
      this.total += chunk.byteLength;
      return false;
    }
    if (this.truncateOnLimit) {
      if (remaining > 0) {
        this.chunks.push(Buffer.from(chunk.subarray(0, remaining)));
        this.total += remaining;
      }
      this.truncated = true;
      return true;
    }
    this.overflowed = true;
    return true;
  }

  end(): boolean {
    return false;
  }

  bytes(): Uint8Array {
    return Buffer.concat(this.chunks, this.total);
  }
}

function versioned(selected: string | SelectedGit): SelectedGit {
  if (typeof selected !== 'object' || selected === null)
    return { executable: selected, version: undefined };
  const { executable, version, identity } = selected;
  return {
    executable,
    version: typeof version === 'string' ? version : undefined,
    ...(typeof identity === 'string' ? { identity } : {}),
  };
}

function nodeImageIdentity(file: string): string | undefined {
  try {
    return executableIdentity(statSync(file));
  } catch {
    return undefined;
  }
}

export function supervisionFor(
  environment: GitReadEnvironment,
  overrides?: Partial<SupervisionOperations>,
): SupervisionOperations {
  const systemRoot = (): string =>
    windowsEnvironmentValue(environment, 'SystemRoot') ?? '';
  return { ...NODE_SUPERVISION, systemRoot, ...overrides };
}

export function createGitReadRunner(
  options: GitReadRunnerOptions,
): GitReadRunner {
  const { os, hostSignal } = options;
  const checkClosureContext =
    os === 'win32' ? captureWindowsClosureContext() : undefined;
  const timing: GitReadTiming = { ...DEFAULT_TIMING, ...options.timing };
  const scratch: ScratchOperations = { ...NODE_SCRATCH, ...options.scratch };
  const isExecutable = options.isExecutable ?? nodeExecutableProbe(os);
  const imageIdentity = options.imageIdentity ?? nodeImageIdentity;
  const imageIs = (file: string, identity: string | undefined): boolean =>
    identity !== undefined && imageIdentity(file) === identity;
  const childOptions = createChildServices(os).childProcessOptions({
    lifetime: 'owned',
  });
  const activity = createActivity();
  const windowsLauncher =
    os === 'win32' && options.nativePath !== undefined
      ? createJobLauncher({ os, nativePath: options.nativePath })
      : undefined;

  function reportKill(outcome: 'failed' | 'cleanup_unconfirmed'): void {
    try {
      options.onKillCleanup?.(outcome);
    } catch {}
  }

  function signalsOf(request: GitReadRequest): AbortSignal[] {
    return [request.signal, hostSignal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
  }

  function execute(
    kind: GitReadCommand['kind'],
    plan: GitReadPlan,
    request: GitReadRequest,
    identity?: string,
    onSpawned?: () => void,
  ): Promise<Settlement> {
    return new Promise((settle) => {
      const reject = (error: unknown): void => settle({ error });
      const signals = signalsOf(request);
      const preAborted = signals.find((signal) => signal.aborted);
      if (preAborted) return reject(preAborted.reason);
      const startedAt = performance.now();
      const stopBy = request.deadlineAt - timing.cleanupReserveMs;
      if (stopBy <= startedAt)
        return reject(new GitReadError('deadline_exceeded'));
      const probeLimited =
        plan.timeoutMs !== undefined && startedAt + plan.timeoutMs <= stopBy;

      const closure = os === 'win32' ? observeWindowsClosure('git') : undefined;
      if (isRepositoryCommand(kind)) closure?.unsafe();
      const discharged =
        closure !== undefined && readsWorkingTree(kind)
          ? dischargesFsmonitor(plan.args) && imageIs(plan.file, identity)
          : undefined;
      if (discharged === false) closure?.unsafe();
      let child: ChildProcess;
      try {
        child = spawn(plan.file, [...plan.args], {
          ...childOptions,
          cwd: request.cwd,
          env: plan.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        closure?.unsafe();
        closure?.close();
        return reject(error);
      }
      if (discharged && !imageIs(plan.file, identity)) closure?.unsafe();
      const rootEnded = activity.begin();
      if (onSpawned)
        child.once('spawn', () => {
          try {
            onSpawned();
          } catch {}
        });
      child.once('close', (code, signal) => {
        if (signal !== null || code === null || code === 259) closure?.unsafe();
        closure?.close();
        rootEnded();
      });

      const ops = supervisionFor(plan.env, options.operations);
      const binaryStdout =
        plan.binary === true
          ? new BinaryCapture(plan.maxBuffer, plan.truncateOnMaxBuffer === true)
          : null;
      const textStdout =
        binaryStdout === null ? new StreamCapture(plan.maxBuffer) : null;
      const stdoutSink: StreamCapture | BinaryCapture =
        binaryStdout ?? textStdout ?? new StreamCapture(plan.maxBuffer);
      const stderr = new StreamCapture(plan.maxBuffer);
      const timers = new Set<ReturnType<typeof setTimeout>>();
      let settled = false;
      let pipesClosed = false;
      let exit: { code: number | null; signal: string | null } | undefined;
      let spawnError: unknown;
      let cause: { readonly error: unknown } | undefined;
      let aborted = false;
      let killFailure: unknown;
      let stopping = false;
      let cleanupEnd = request.deadlineAt;
      let cleanupExpired = false;
      let killsInFlight = 0;
      let finishPending = false;

      const after = (at: number, run: () => void): void => {
        const wait = at - performance.now();
        const timer = setTimeout(
          () => {
            timers.delete(timer);
            if (wait > MAX_TIMER_MS) after(at, run);
            else run();
          },
          Math.min(Math.max(0, wait), MAX_TIMER_MS),
        );
        timers.add(timer);
      };

      const finish = (): void => {
        if (settled) return;
        if (killsInFlight > 0 && !cleanupExpired) {
          finishPending = true;
          return;
        }
        settled = true;
        if (!pipesClosed && spawnError === undefined) closure?.unsafe();
        for (let kill = 0; kill < killsInFlight; kill += 1)
          reportKill('cleanup_unconfirmed');
        timers.forEach(clearTimeout);
        const confirmed = exit !== undefined || spawnError !== undefined;
        if (spawnError !== undefined) cause ??= { error: spawnError };
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (!confirmed) child.unref();
        const failure = killFailure ?? cause?.error;
        const truncatedStdout = binaryStdout?.truncated === true;
        const output: GitReadOutput = Object.freeze({
          code: truncatedStdout ? 0 : (exit?.code ?? null),
          signal: truncatedStdout ? null : (exit?.signal ?? null),
          stdout: textStdout ? textStdout.text() : '',
          ...(binaryStdout
            ? {
                stdoutBytes: binaryStdout.bytes(),
                stdoutTruncated: truncatedStdout,
              }
            : {}),
          stderr: stderr.text(),
          pipes: pipesClosed ? 'closed' : 'abandoned',
        });
        const deliver = (): void => {
          listeners.forEach(([signal, listener]) =>
            signal.removeEventListener('abort', listener),
          );
          if (!confirmed)
            reject(
              new GitReadError('cleanup_unconfirmed', {
                failure,
                expired: gitReadExpiryOf(cause?.error),
              }),
            );
          else if (cause) reject(cause.error);
          else settle({ output });
        };
        if (!confirmed || pipesClosed) deliver();
        else child.once('close', deliver);
      };

      const signalGroup = (mode: 'graceful' | 'force'): void => {
        if (settled || child.exitCode !== null || child.signalCode !== null)
          return;
        const pid = child.pid;
        if (pid === undefined) return;
        closure?.unsafe();
        killsInFlight += 1;
        const killEnded = activity.begin();
        killProcessTree(os, { pid, mode }, ops)
          .catch((error: unknown) => {
            if (!settled) killFailure ??= error;
            else reportKill('failed');
          })
          .finally(() => {
            killsInFlight -= 1;
            killEnded();
            if (finishPending && killsInFlight === 0) finish();
          });
      };

      const stop = (): void => {
        if (stopping || settled) return;
        stopping = true;
        if (exit !== undefined) return finish();
        cleanupEnd = Math.min(
          performance.now() + timing.cleanupReserveMs,
          request.deadlineAt,
        );
        setImmediate(() => signalGroup(plan.killMode));
        if (plan.killMode === 'graceful' && os !== 'win32')
          after(performance.now() + timing.escalateMs, () =>
            signalGroup('force'),
          );
        after(cleanupEnd, () => {
          cleanupExpired = true;
          finish();
        });
      };

      const fail = (error: unknown): void => {
        closure?.unsafe();
        cause ??= { error };
      };

      const listeners = signals.map((signal): [AbortSignal, () => void] => [
        signal,
        (): void => {
          aborted = true;
          fail(signal.reason);
          stop();
        },
      ]);
      listeners.forEach(([signal, listener]) =>
        signal.addEventListener('abort', listener, { once: true }),
      );

      const capture = (
        stream: NodeJS.ReadableStream | null,
        sink: StreamCapture | BinaryCapture,
        name: 'stdout' | 'stderr',
      ): void => {
        const overflow = (crossed: boolean): void => {
          if (!crossed) return;
          if (sink instanceof BinaryCapture && sink.truncated) {
            stop();
            return;
          }
          fail(new GitReadError('output_limit', { stream: name }));
          stop();
        };
        stream?.on('data', (chunk: Buffer) => overflow(sink.write(chunk)));
        stream?.on('end', () => overflow(sink.end()));
        stream?.on('error', () => undefined);
      };
      capture(child.stdout, stdoutSink, 'stdout');
      capture(child.stderr, stderr, 'stderr');

      child.stdin?.on('error', (error) => {
        if (pipesClosed || settled) return;
        fail(error);
        stop();
      });
      if (plan.input?.byteLength) child.stdin?.end(plan.input);
      else if (plan.input) child.stdin?.end();

      child.on('error', (error) => {
        if (child.pid !== undefined) return;
        closure?.unsafe();
        spawnError = error;
        finish();
      });
      child.once('exit', (code, signal) => {
        exit = { code, signal };
        if (aborted) return finish();
        const drainEnd = Math.min(
          performance.now() + timing.drainMs,
          stopping ? cleanupEnd : request.deadlineAt,
        );
        after(drainEnd, finish);
      });
      child.once('close', () => {
        pipesClosed = true;
        if (exit !== undefined) finish();
      });

      const expire = (code: 'timeout' | 'deadline_exceeded'): void => {
        if (exit !== undefined) return;
        fail(new GitReadError(code));
        stop();
      };
      after(stopBy, () => expire('deadline_exceeded'));
      if (probeLimited && plan.timeoutMs !== undefined)
        after(startedAt + plan.timeoutMs, () => expire('timeout'));
    });
  }

  function validateRequest(request: GitReadRequest): GitReadEnvironment {
    if (
      typeof request.cwd !== 'string' ||
      !isHostAbsolute(os, request.cwd) ||
      typeof request.deadlineAt !== 'number' ||
      !Number.isFinite(request.deadlineAt)
    )
      throw new GitReadError('invalid_request');
    return validateEnvironment(request.environment);
  }

  async function resolved(
    plan: GitReadPlan,
    request: GitReadRequest,
  ): Promise<GitReadPlan> {
    if (isHostAbsolute(os, plan.file)) return plan;
    const signals = signalsOf(request);
    signals.forEach((signal) => signal.throwIfAborted());
    const stopBy = request.deadlineAt - timing.cleanupReserveMs;
    if (stopBy <= performance.now())
      throw new GitReadError('deadline_exceeded');
    const lookup = trackSelection(
      resolveBareCommand(
        os,
        plan.file,
        searchPath(os, plan.env),
        (candidate) => {
          signals.forEach((signal) => signal.throwIfAborted());
          if (performance.now() >= stopBy)
            throw new GitReadError('deadline_exceeded');
          return isExecutable(candidate);
        },
      ),
    );
    const found = await waitWithin(lookup, stopBy, signals);
    if ('aborted' in found) throw found.aborted;
    if ('expired' in found) throw new GitReadError('deadline_exceeded');
    if ('error' in found) throw found.error;
    if (found.value === undefined) throw new GitReadError('command_not_found');
    return Object.freeze({ ...plan, file: found.value });
  }

  async function outputOf(work: Promise<Settlement>): Promise<GitReadOutput> {
    const settlement = await work;
    if ('error' in settlement) throw settlement.error;
    return settlement.output;
  }

  async function executeWindowsRepository(
    kind: GitReadCommand['kind'],
    plan: GitReadPlan,
    request: GitReadRequest,
    containedOnly = false,
  ): Promise<GitReadOutput> {
    const signals = signalsOf(request);
    signals.forEach((signal) => signal.throwIfAborted());
    const startedAt = performance.now();
    const stopBy = request.deadlineAt - timing.cleanupReserveMs;
    if (stopBy <= startedAt) throw new GitReadError('deadline_exceeded');
    const probeLimited =
      plan.timeoutMs !== undefined && startedAt + plan.timeoutMs < stopBy;
    const closure = observeWindowsClosure('git');
    const custodyEnded = activity.begin();
    let recordExit: (exit: ExecutionProcessRootExit) => void = () => undefined;
    const rootExited = new Promise<ExecutionProcessRootExit>((resolve) => {
      recordExit = resolve;
    });
    const observe = (empty: boolean, exit: ExecutionProcessRootExit): void => {
      if (!empty) closure?.unsafe();
      recordExit(exit);
    };
    const processes =
      options.createWindowsProcesses?.(observe) ??
      createExecutionProcessServices(
        { os: 'win32', nativePath: options.nativePath, windowsLauncher },
        { onRootTreeEmpty: observe },
      );
    const binaryStdout =
      plan.binary === true
        ? new BinaryCapture(plan.maxBuffer, plan.truncateOnMaxBuffer === true)
        : null;
    const textStdout =
      binaryStdout === null ? new StreamCapture(plan.maxBuffer) : null;
    const stdoutSink: StreamCapture | BinaryCapture =
      binaryStdout ?? textStdout ?? new StreamCapture(plan.maxBuffer);
    const stderr = new StreamCapture(plan.maxBuffer);
    let signalTruncated: (() => void) | undefined;
    const stdoutTruncatedPromise = new Promise<'truncated'>((resolve) => {
      signalTruncated = (): void => resolve('truncated');
    });
    const capture = async (
      stream: PlatformExecutionOutput | null,
      sink: StreamCapture | BinaryCapture,
      name: 'stdout' | 'stderr',
    ): Promise<void> => {
      if (!stream) return;
      for (;;) {
        const chunk = await stream.read();
        if (chunk === null) {
          if (sink.end())
            throw new GitReadError('output_limit', { stream: name });
          return;
        }
        const overflow = sink.write(Buffer.from(chunk));
        stream.acknowledge(chunk.byteLength);
        if (overflow) {
          if (sink instanceof BinaryCapture && sink.truncated) {
            signalTruncated?.();
            return;
          }
          throw new GitReadError('output_limit', { stream: name });
        }
      }
    };
    type CapturedRoot = {
      readonly outcome: ExecutionProcessRootExit | 'truncated';
      readonly captured: Promise<void>;
    };
    type NotStarted = { readonly notStarted: ExecutionProcessError };
    const running = activity.track(
      processes
        .start({
          executable: plan.file,
          args: plan.args,
          cwd: request.cwd,
          environment: plan.env,
          stdin: 'ignore',
        })
        .then(
          async (child): Promise<CapturedRoot> => {
            const captured = activity.track(
              Promise.all([
                capture(child.stdout, stdoutSink, 'stdout'),
                capture(child.stderr, stderr, 'stderr'),
              ]).then(() => undefined),
            );
            const completed = child.outcome.then(
              (outcome): ExecutionProcessRootExit => {
                if (outcome.kind === 'lost' || outcome.output !== 'complete') {
                  closure?.unsafe();
                  throw new GitReadError('cleanup_unconfirmed');
                }
                return outcome;
              },
            );
            const outcome = await Promise.race([
              rootExited,
              completed,
              stdoutTruncatedPromise,
              captured.then(() => rootExited),
            ]);
            if (
              outcome !== 'truncated' &&
              (outcome.kind !== 'exited' ||
                outcome.code === null ||
                outcome.code === 259)
            )
              closure?.unsafe();
            return { outcome, captured };
          },
          (error: unknown): NotStarted => {
            if (error instanceof ExecutionProcessError)
              return { notStarted: error };
            throw error;
          },
        ),
    );
    const probeEnd =
      plan.timeoutMs === undefined ? stopBy : startedAt + plan.timeoutMs;
    const exited = await waitWithin(
      running,
      Math.min(stopBy, probeEnd),
      signals,
    );
    let result: Waited<GitReadOutput | NotStarted>;
    if (!('value' in exited)) result = exited;
    else if ('notStarted' in exited.value) {
      closure?.unsafe();
      result = { value: exited.value };
    } else {
      const root = exited.value;
      if (root.outcome === 'truncated' && binaryStdout) {
        result = {
          value: Object.freeze({
            code: 0,
            signal: null,
            stdout: '',
            stdoutBytes: binaryStdout.bytes(),
            stdoutTruncated: true,
            stderr: stderr.text(),
            pipes: 'abandoned',
          }),
        };
      } else {
        const drained = await waitWithin(
          root.captured,
          Math.min(performance.now() + timing.drainMs, request.deadlineAt),
          signals,
        );
        if ('value' in drained || 'expired' in drained) {
          const pipes = 'value' in drained ? 'closed' : 'abandoned';
          if (pipes === 'abandoned') closure?.unsafe();
          const rootOutcome =
            root.outcome === 'truncated' ? null : root.outcome;
          result = {
            value: Object.freeze({
              code: rootOutcome?.code ?? 0,
              signal: rootOutcome?.signal ?? null,
              stdout: textStdout ? textStdout.text() : '',
              ...(binaryStdout
                ? {
                    stdoutBytes: binaryStdout.bytes(),
                    stdoutTruncated: binaryStdout.truncated,
                  }
                : {}),
              stderr: stderr.text(),
              pipes,
            }),
          };
        } else result = drained;
      }
    }
    const failure =
      'aborted' in result
        ? result.aborted
        : 'expired' in result
          ? new GitReadError(probeLimited ? 'timeout' : 'deadline_exceeded')
          : 'error' in result
            ? result.error
            : undefined;
    if (!('value' in result)) closure?.unsafe();
    let cleanupAbort: { readonly reason: unknown } | undefined;
    const listeners = signals.map((signal): [AbortSignal, () => void] => [
      signal,
      (): void => {
        closure?.unsafe();
        cleanupAbort ??= { reason: signal.reason };
      },
    ]);
    listeners.forEach(([signal, listener]) => {
      signal.addEventListener('abort', listener, { once: true });
      if (signal.aborted) listener();
    });
    const cleanup = activity.track(
      processes.shutdown().then(
        () => {
          custodyEnded();
          closure?.close();
        },
        (error: unknown) => {
          closure?.unsafe();
          reportKill('failed');
          throw error;
        },
      ),
    );
    const cleaned = await waitWithin(
      cleanup,
      Math.min(request.deadlineAt, performance.now() + timing.cleanupReserveMs),
      [],
    );
    listeners.forEach(([signal, listener]) =>
      signal.removeEventListener('abort', listener),
    );
    const confirmed = 'value' in cleaned;
    if (!confirmed) {
      closure?.unsafe();
      reportKill('cleanup_unconfirmed');
    }
    if ('value' in result) {
      const { value } = result;
      if ('notStarted' in value) {
        if (cleanupAbort) throw cleanupAbort.reason;
        if (containedOnly) throw new GitReadError('unsupported_command');
        return outputOf(
          execute(
            kind,
            { ...plan, input: plan.input ?? new Uint8Array() },
            request,
          ),
        );
      }
      if (cleanupAbort)
        throw confirmed
          ? cleanupAbort.reason
          : new GitReadError('cleanup_unconfirmed', {
              failure: 'error' in cleaned ? cleaned.error : cleanupAbort.reason,
            });
      return value;
    }
    if (!confirmed)
      throw new GitReadError('cleanup_unconfirmed', {
        failure: 'error' in cleaned ? cleaned.error : failure,
        expired: 'expired' in result ? gitReadExpiryOf(failure) : undefined,
      });
    if ('aborted' in result) throw result.aborted;
    if ('expired' in result) throw failure;
    if (result.error instanceof ExecutionProcessError) {
      switch (result.error.code) {
        case 'invalid_argument':
          throw new GitReadError('invalid_request');
        case 'failed_precondition':
          throw new GitReadError('command_not_found');
        case 'unavailable':
          throw new GitReadError('cleanup_unconfirmed', {
            failure: result.error,
          });
      }
    }
    throw result.error;
  }

  function waitWithin<T>(
    work: Promise<T>,
    at: number,
    signals: readonly AbortSignal[],
  ): Promise<Waited<T>> {
    return new Promise((settle) => {
      const preAborted = signals.find((signal) => signal.aborted);
      if (preAborted) return settle({ aborted: preAborted.reason });
      const listeners = signals.map((signal): [AbortSignal, () => void] => [
        signal,
        (): void => finish({ aborted: signal.reason }),
      ]);
      let cancelTimer = (): void => undefined;
      let done = false;
      function finish(result: Waited<T>): void {
        if (done) return;
        done = true;
        cancelTimer();
        listeners.forEach(([signal, listener]) =>
          signal.removeEventListener('abort', listener),
        );
        settle(result);
      }
      listeners.forEach(([signal, listener]) =>
        signal.addEventListener('abort', listener, { once: true }),
      );
      cancelTimer = timerAt(at, () => finish({ expired: true }));
      work.then(
        (value) => finish({ value }),
        (error: unknown) => finish({ error }),
      );
    });
  }

  function reportScratchFailure(error: unknown): void {
    try {
      options.onScratchCleanupFailure?.(error);
    } catch {}
  }

  function removeScratch(directory: string): Promise<void> {
    return activity.track(
      Promise.resolve()
        .then(() => scratch.remove(directory))
        .catch(reportScratchFailure),
    );
  }

  async function awaitRemoval(
    removal: Promise<void>,
    at: number,
    signals: readonly AbortSignal[],
  ): Promise<{ readonly aborted: unknown } | undefined> {
    const first = await waitWithin(removal, at, signals);
    const last = 'aborted' in first ? await waitWithin(removal, at, []) : first;
    if ('expired' in last)
      reportScratchFailure(new GitReadError('cleanup_unconfirmed'));
    return 'aborted' in first ? first : undefined;
  }

  async function runBareInitSmoke(
    command: Extract<GitReadCommand, { kind: 'git-bare-init-smoke' }>,
    request: GitReadRequest,
  ): Promise<GitReadOutput> {
    const { environment } = request;
    const { file } = await resolved(
      planGitReadCommand(os, command, environment, command.temporaryRoot),
      request,
    );
    const signals = signalsOf(request);
    signals.forEach((signal) => signal.throwIfAborted());
    const stopBy = request.deadlineAt - timing.cleanupReserveMs;
    if (stopBy <= performance.now())
      throw new GitReadError('deadline_exceeded');
    let abortedAt: number | undefined;
    const noteAbort = (): void => {
      abortedAt ??= performance.now();
    };
    signals.forEach((signal) =>
      signal.addEventListener('abort', noteAbort, { once: true }),
    );
    const cleanupEnd = (): number =>
      Math.min(
        (abortedAt ?? performance.now()) + timing.cleanupReserveMs,
        request.deadlineAt,
      );

    try {
      const creating = Promise.resolve().then(() =>
        scratch.create(path.join(command.temporaryRoot, 'git-validation-')),
      );
      const created = await waitWithin(creating, stopBy, signals);
      if ('error' in created) throw created.error;
      if (!('value' in created)) {
        const removal = activity.track(
          creating.then(removeScratch, () => undefined),
        );
        await awaitRemoval(removal, cleanupEnd(), []);
        throw 'aborted' in created
          ? created.aborted
          : new GitReadError('deadline_exceeded');
      }

      const directory = created.value;
      const settlement = await Promise.resolve()
        .then(() =>
          execute(
            command.kind,
            {
              ...planGitReadCommand(os, command, environment, directory),
              file,
            },
            request,
          ),
        )
        .catch((error: unknown): Settlement => ({ error }));
      const aborted = await awaitRemoval(
        removeScratch(directory),
        cleanupEnd(),
        signals,
      );
      if ('error' in settlement) throw settlement.error;
      if (aborted) throw aborted.aborted;
      return settlement.output;
    } finally {
      signals.forEach((signal) =>
        signal.removeEventListener('abort', noteAbort),
      );
    }
  }

  async function tracked<T>(work: () => Promise<T>): Promise<T> {
    checkClosureContext?.();
    const end = activity.begin();
    try {
      return await work();
    } finally {
      end();
    }
  }

  async function runUntracked(
    command: GitReadCommand,
    request: GitReadRequest,
    onSpawned?: () => void,
  ): Promise<GitReadOutput> {
    const environment = validateRequest(request);
    const checked = { ...request, environment };
    if (command.kind === 'git-bare-init-smoke')
      return runBareInitSmoke(command, checked);
    const plan = await resolved(
      planGitReadCommand(os, command, environment),
      checked,
    );
    if (os === 'win32' && isRepositoryCommand(command.kind))
      return executeWindowsRepository(
        command.kind,
        plan,
        checked,
        requiresWindowsContainment(command),
      );
    return outputOf(
      execute(
        command.kind,
        plan,
        checked,
        (command.kind === 'git-check-ignore' ||
          command.kind === 'git-ls-files-ignored') &&
          typeof command.identity === 'string'
          ? command.identity
          : undefined,
        onSpawned,
      ),
    );
  }

  function run(
    command: GitReadCommand,
    request: GitReadRequest,
  ): Promise<GitReadOutput> {
    return tracked(() => runUntracked(command, request));
  }

  async function selectExecutable(
    deadlineAt: number,
    choose: (signal: AbortSignal) => Promise<string | SelectedGit>,
    signals: readonly AbortSignal[],
  ): Promise<string | SelectedGit> {
    signals.forEach((signal) => signal.throwIfAborted());
    const stopBy = deadlineAt - timing.cleanupReserveMs;
    if (stopBy <= performance.now())
      throw new GitReadError('deadline_exceeded');
    const selection = new AbortController();
    const selecting = Promise.resolve().then(() => choose(selection.signal));
    const selected = await waitWithin(selecting, stopBy, signals);
    if ('value' in selected) return selected.value;
    if ('error' in selected) throw selected.error;
    const failure =
      'aborted' in selected
        ? selected.aborted
        : new GitReadError('deadline_exceeded');
    selection.abort(failure);
    throw failure;
  }

  function validSelection(request: GitCheckIgnoreSelection): boolean {
    return (
      typeof request === 'object' &&
      request !== null &&
      Array.isArray(request.paths) &&
      request.paths.every((entry) => typeof entry === 'string') &&
      request.signal instanceof AbortSignal &&
      typeof request.executableForChunk === 'function' &&
      typeof request.deadlineAt === 'number' &&
      Number.isFinite(request.deadlineAt)
    );
  }

  async function checkIgnoredPathsUntracked(
    request: GitCheckIgnoreSelection,
  ): Promise<Set<string>> {
    if (!validSelection(request)) throw new GitReadError('invalid_request');
    const { cwd, paths, deadlineAt, signal } = request;
    const signals = signalsOf(request);
    signals.forEach((each) => each.throwIfAborted());
    const ignored = new Set<string>();
    if (paths.length === 0) return ignored;
    const environment = validateRequest(request);
    if (os === 'win32') windowsChildEnvironment(environment);
    const { onChunkStarted } = request;
    for (let i = 0; i < paths.length; i += CHECK_IGNORE_CHUNK_SIZE) {
      const index = i / CHECK_IGNORE_CHUNK_SIZE;
      const selected = versioned(
        await selectExecutable(
          deadlineAt,
          (selectionSignal) =>
            request.executableForChunk(index, selectionSignal, deadlineAt),
          signals,
        ),
      );
      const { executable, version, identity } = selected;
      const chunk = paths.slice(i, i + CHECK_IGNORE_CHUNK_SIZE);
      const input = Buffer.from(`${chunk.join('\0')}\0`, 'utf8');
      const output = await runUntracked(
        { kind: 'git-check-ignore', executable, input, version, identity },
        { cwd, environment, deadlineAt, signal },
        typeof onChunkStarted === 'function'
          ? (): void => onChunkStarted(index, Object.freeze(selected))
          : undefined,
      );
      if (output.code === 0 && output.signal === null)
        output.stdout
          .split('\0')
          .filter(Boolean)
          .forEach((ignoredPath) => ignored.add(ignoredPath));
      else if (output.code !== 1)
        throw new GitReadError('exit_status', {
          exitCode: output.code,
          signal: output.signal,
        });
    }
    return ignored;
  }

  function checkIgnoredPathsSelected(
    request: GitCheckIgnoreSelection,
  ): Promise<Set<string>> {
    return tracked(() => checkIgnoredPathsUntracked(request));
  }

  async function listIgnoredPathsUntracked(
    request: GitIgnoredListingSelection,
  ): Promise<string[]> {
    if (
      typeof request !== 'object' ||
      request === null ||
      !(request.signal instanceof AbortSignal) ||
      typeof request.selectExecutable !== 'function' ||
      typeof request.deadlineAt !== 'number' ||
      !Number.isFinite(request.deadlineAt)
    )
      throw new GitReadError('invalid_request');
    const { cwd, deadlineAt, signal, onStarted } = request;
    const signals = signalsOf(request);
    signals.forEach((each) => each.throwIfAborted());
    const environment = validateRequest(request);
    if (os === 'win32') windowsChildEnvironment(environment);
    const selected = versioned(
      await selectExecutable(
        deadlineAt,
        (selectionSignal) =>
          request.selectExecutable(selectionSignal, deadlineAt),
        signals,
      ),
    );
    const { executable, version, identity } = selected;
    const output = await runUntracked(
      { kind: 'git-ls-files-ignored', executable, version, identity },
      { cwd, environment, deadlineAt, signal },
      typeof onStarted === 'function'
        ? (): void => onStarted(Object.freeze(selected))
        : undefined,
    );
    if (output.code === 0 && output.signal === null)
      return output.stdout.split('\0').filter(Boolean);
    throw new GitReadError('exit_status', {
      exitCode: output.code,
      signal: output.signal,
    });
  }

  function listIgnoredPathsSelected(
    request: GitIgnoredListingSelection,
  ): Promise<string[]> {
    return tracked(() => listIgnoredPathsUntracked(request));
  }

  function checkIgnoredPathsWith(
    executable: string | SelectedGit,
    cwd: string,
    paths: readonly string[],
    environment: GitReadEnvironment,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Set<string>> {
    return checkIgnoredPathsSelected({
      cwd,
      paths,
      environment,
      deadlineAt: performance.now() + timing.requestDeadlineMs,
      signal,
      executableForChunk: () => Promise.resolve(executable),
    });
  }

  function whenIdle(signal: AbortSignal): Promise<'idle' | 'pending'> {
    checkClosureContext?.();
    if (!(signal instanceof AbortSignal))
      return Promise.reject(new GitReadError('invalid_request'));
    return activity.whenIdle(signal);
  }

  return Object.freeze({
    run,
    checkIgnoredPathsWith,
    checkIgnoredPathsSelected,
    listIgnoredPathsSelected,
    whenIdle,
  });
}
