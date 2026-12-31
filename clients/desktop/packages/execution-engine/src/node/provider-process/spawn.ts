import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformSupervisionServices } from '@canopy/core-runtime';
import {
  killProcessGroupByPid,
  signalExitedProcessGroup,
} from '@canopy/execution-engine/node/lib/process-kill';
import {
  delay,
  reapDescendantGroupsWithReason,
  traceWithin,
} from './descendant-groups';
import type {
  DescendantCleanup,
  DescendantGroups,
  DescendantReapReason,
} from './descendant-groups';

const RECORD_INTERVAL_MS = 1_000;

export type ProviderProcessOwnerKind =
  | 'turn'
  | 'subagent'
  | 'helper'
  | 'pipeline'
  | 'discovery';

export interface ProviderProcessOwner {
  readonly kind: ProviderProcessOwnerKind;
  readonly id: string;
}

export type ProviderProcessStdin = 'pipe' | 'ignore';

export interface ProviderProcessRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly owner: ProviderProcessOwner;
  readonly stdin?: ProviderProcessStdin;
  readonly reapDescendantGroups?: boolean;
  readonly windowsVerbatimArguments?: boolean;
}

export interface ProviderProcessStopOptions {
  readonly graceMs?: number;
}

export interface ProviderProcess {
  readonly pid: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable;
  readonly stderr: Readable;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(event: 'error', listener: (error: ProviderProcessError) => void): this;
  stop(options?: ProviderProcessStopOptions): Promise<void>;
  recordDescendants?(): void;
  stopCleanup?(): Promise<ProviderProcessCleanup | undefined>;
  stopCleanupReason?(): Promise<ProviderProcessCleanupReason | undefined>;
}

export type ProviderProcessCleanup = DescendantCleanup;

export type ProviderProcessCleanupReason =
  | 'record-dropped'
  | 'record-incomplete'
  | 'stop-trace-incomplete'
  | 'reap-failed'
  | DescendantReapReason;

export type ProviderProcessSpawner = (
  request: ProviderProcessRequest,
) => ProviderProcess;

export class ProviderProcessError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = 'ProviderProcessError';
  }
}

export const PROVIDER_PROCESS_DEFAULT_GRACE_MS = 1500;
export const PROVIDER_PROCESS_OWNER_ID_MAX = 200;
export const PROVIDER_PROCESS_OWNER_ERROR_CODE = 'ERR_PROVIDER_PROCESS_OWNER';
export const PROVIDER_PROCESS_HOST_EXIT_ERROR_CODE =
  'ERR_PROVIDER_PROCESS_HOST_EXIT';

const OWNER_KINDS: ReadonlySet<unknown> = new Set<ProviderProcessOwnerKind>([
  'turn',
  'subagent',
  'helper',
  'pipeline',
  'discovery',
]);

export function isProviderProcessOwner(
  value: unknown,
): value is ProviderProcessOwner {
  if (typeof value !== 'object' || value === null) return false;
  const id: unknown = Reflect.get(value, 'id');
  return (
    OWNER_KINDS.has(Reflect.get(value, 'kind')) &&
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= PROVIDER_PROCESS_OWNER_ID_MAX
  );
}

export function providerProcessErrorFrom(
  error: unknown,
  command: string,
): ProviderProcessError {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  if (typeof code === 'string')
    return new ProviderProcessError(`spawn ${command} ${code}`, code);
  return new ProviderProcessError('The provider process failed.', undefined);
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  const effective: NodeJS.Signals =
    hostPlatformOperatingSystem() === 'win32' ? 'SIGKILL' : signal;
  void killProcessGroupByPid(pid, effective).catch(() => undefined);
}

class DirectProviderProcess extends EventEmitter implements ProviderProcess {
  readonly stdin: Writable | null;
  readonly stdout: Readable;
  readonly stderr: Readable;
  private readonly child: ChildProcess | undefined;
  private readonly closed: Promise<void>;
  private markClosed: () => void = () => undefined;
  private errorEmitted = false;
  private closeEmitted = false;
  private exitEmitted = false;
  private childExited = false;
  private spawned = false;
  private stopping: Promise<void> | undefined;
  private readonly reapsDescendants: boolean;
  private readonly supervision: PlatformSupervisionServices | undefined;
  private readonly recorded: DescendantGroups = new Map();
  private recording: Promise<void> | undefined;
  private recordingIncomplete = false;
  private incompleteReason: ProviderProcessCleanupReason | undefined;
  private cleanupReason: ProviderProcessCleanupReason | undefined;
  private recordingRequested = false;
  private readonly recordWait = new AbortController();
  private recordQueued = false;
  private trailingRecord = false;
  private lastRecordAt = Number.NEGATIVE_INFINITY;
  private cleanupOutcome: ProviderProcessCleanup | undefined;

  constructor(
    request: ProviderProcessRequest,
    supervision?: PlatformSupervisionServices,
  ) {
    super();
    this.supervision = supervision;
    this.closed = new Promise<void>((resolve) => {
      this.markClosed = resolve;
    });
    this.reapsDescendants =
      request.reapDescendantGroups === true &&
      hostPlatformOperatingSystem() !== 'win32';
    if (!isProviderProcessOwner(request.owner)) {
      this.child = undefined;
      [this.stdin, this.stdout, this.stderr] = placeholderStreams(
        request.stdin,
      );
      this.failLater(
        new ProviderProcessError(
          'The provider process owner is invalid.',
          PROVIDER_PROCESS_OWNER_ERROR_CODE,
        ),
      );
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: request.env,
        detached: hostPlatformOperatingSystem() !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: request.windowsVerbatimArguments,
        stdio: [request.stdin ?? 'pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.child = undefined;
      [this.stdin, this.stdout, this.stderr] = placeholderStreams(
        request.stdin,
      );
      this.failLater(providerProcessErrorFrom(error, request.command));
      return;
    }
    const { stdin, stdout, stderr } = child;
    if (!stdout || !stderr)
      throw new Error('Provider process output is not piped.');
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = stderr;
    this.child = child;
    child.once('spawn', () => {
      this.spawned = true;
    });
    child.on('error', (error) => {
      this.emitError(providerProcessErrorFrom(error, request.command));
    });
    child.once('exit', (code, signal) => {
      this.childExited = true;
      if (this.spawned) this.emitExit(code, signal);
    });
    child.once('close', (code, signal) => {
      if (this.spawned) this.emitClose(code, signal);
      else this.emitClose(null, null);
    });
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  recordDescendants(): void {
    if (!this.canRecord()) return;
    this.trailingRecord = true;
    this.record(true);
  }

  private canRecord(): boolean {
    return (
      this.reapsDescendants &&
      !this.stopping &&
      !this.childExited &&
      this.pid !== undefined
    );
  }

  private record(requested: boolean): void {
    const pid = this.pid;
    if (pid === undefined) return;
    if (this.recording) {
      if (requested) this.recordQueued = true;
      return;
    }
    const wait = Math.max(
      0,
      this.lastRecordAt + RECORD_INTERVAL_MS - performance.now(),
    );
    this.recordingRequested = requested;
    this.recording = delay(wait, true, this.recordWait.signal)
      .then(async () => {
        if (this.stopping || this.childExited) {
          if (requested) this.markIncomplete('record-dropped');
          return;
        }
        this.lastRecordAt = performance.now();
        if (
          !(await traceWithin(
            pid,
            this.recorded,
            undefined,
            this.supervision,
          )) &&
          requested
        )
          this.markIncomplete('record-incomplete');
      })
      .catch(() => {
        if (requested) this.markIncomplete('record-incomplete');
      })
      .finally(() => {
        this.recording = undefined;
        if (this.recordQueued) {
          this.recordQueued = false;
          if (this.canRecord()) this.record(true);
          else this.markIncomplete('record-dropped');
          return;
        }
        if (this.trailingRecord && this.canRecord()) {
          this.trailingRecord = false;
          this.record(false);
        }
      });
  }

  stopCleanup(): Promise<ProviderProcessCleanup | undefined> {
    if (!this.reapsDescendants || !this.stopping)
      return Promise.resolve(undefined);
    return this.stopping.then(() => this.cleanupOutcome);
  }

  stopCleanupReason(): Promise<ProviderProcessCleanupReason | undefined> {
    if (!this.reapsDescendants || !this.stopping)
      return Promise.resolve(undefined);
    return this.stopping.then(() => this.cleanupReason);
  }

  private markIncomplete(reason: ProviderProcessCleanupReason): void {
    this.recordingIncomplete = true;
    this.incompleteReason ??= reason;
  }

  stop(options: ProviderProcessStopOptions = {}): Promise<void> {
    this.stopping ??= this.runStop(
      options.graceMs ?? PROVIDER_PROCESS_DEFAULT_GRACE_MS,
    );
    return this.stopping;
  }

  private async runStop(graceMs: number): Promise<void> {
    const pid = this.pid;
    if (pid === undefined || pid <= 0) {
      this.cleanupOutcome = 'none';
      await this.closed;
      return;
    }
    const groups = this.recorded;
    this.signal(pid, 'SIGTERM');
    this.recordWait.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      if (
        this.reapsDescendants &&
        graceMs > 0 &&
        !this.childExited &&
        !(await traceWithin(pid, groups, 1_000, this.supervision))
      )
        this.markIncomplete('stop-trace-incomplete');
    } finally {
      if (timer) clearTimeout(timer);
      this.signal(pid, 'SIGKILL');
    }
    if (this.reapsDescendants) {
      if (graceMs > 0) await this.recording;
      else if (this.recording && (this.recordingRequested || this.recordQueued))
        this.markIncomplete('record-dropped');
      const reaped = await reapDescendantGroupsWithReason(
        groups,
        pid,
        graceMs,
        this.supervision,
      ).catch(
        (): { cleanup: ProviderProcessCleanup; reason: 'reap-failed' } => ({
          cleanup: 'unverified',
          reason: 'reap-failed',
        }),
      );
      if (this.recordingIncomplete) {
        this.cleanupOutcome = 'unverified';
        this.cleanupReason = this.incompleteReason;
      } else {
        this.cleanupOutcome = reaped.cleanup;
        this.cleanupReason = reaped.reason;
      }
    }
    await this.closed;
  }

  private signal(pid: number, signal: NodeJS.Signals): void {
    if (this.childExited || this.closeEmitted)
      signalExitedProcessGroup(pid, signal);
    else signalGroup(pid, signal);
  }

  private failLater(error: ProviderProcessError): void {
    process.nextTick(() => {
      this.emitError(error);
      this.emitClose(null, null);
    });
  }

  private emitError(error: ProviderProcessError): void {
    if (this.errorEmitted || this.closeEmitted) return;
    this.errorEmitted = true;
    this.emit('error', error);
  }

  private emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitEmitted || this.closeEmitted) return;
    this.exitEmitted = true;
    this.emit('exit', code, signal);
  }

  private emitClose(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit('close', code, signal);
    this.markClosed();
  }
}

function placeholderStreams(
  mode: ProviderProcessStdin | undefined,
): [Writable | null, Readable, Readable] {
  const stdin = mode === 'ignore' ? null : new PassThrough();
  stdin?.resume();
  const stdout = new PassThrough();
  stdout.end();
  const stderr = new PassThrough();
  stderr.end();
  return [stdin, stdout, stderr];
}

export function spawnProviderProcessDirect(
  request: ProviderProcessRequest,
  supervision?: PlatformSupervisionServices,
): ProviderProcess {
  return new DirectProviderProcess(request, supervision);
}
