import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type {
  SpawnOptions,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import type { ExecutionHostProcess } from '@canopy/desktop-shared/node/execution-host/port';
import { killProcessGroupByPid } from '@canopy/execution-engine/node/lib/process-kill';
import type { MemoryComponentReading } from '@canopy/core-runtime/node/heap-guard';
import { getExecutionHostPort } from '../execution-host/utility-process-host';
import type {
  ClaudeProcessHostRequest,
  ClaudeProcessHostResponse,
} from '@canopy/desktop-shared/node/agent/claude-process-host-protocol';
import {
  registerHostedClaudeProcess,
  unregisterHostedClaudeProcess,
} from './claude-process-registry';

const WORKER_ENTRY_FILENAME = 'claude-process-host-worker.js';
const WORKER_SERVICE_NAME = 'claude-process-host';
const SHUTDOWN_WAIT_MS = 6_000;
const FORCED_EXIT_CLEANUP_WAIT_MS = 6_000;
const DEFAULT_CLI_MAX_OUTPUT_BYTES = 1024 * 1024;
const OWNER_CHECK_INTERVAL_MS = 60_000;

export type HostedClaudeProcessDiagnostic =
  | { kind: 'claude_process_started'; pid: number }
  | {
      kind: 'claude_process_exited';
      pid: number;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      uptimeMs: number;
    }
  | {
      kind: 'claude_process_untracked';
      pid?: number;
      uptimeMs?: number;
    };

export interface HostedClaudeProcessOwner {
  sessionKey: string;
  sessionInstanceId?: string;
  delegationId?: string;
  isRegistered?: () => boolean;
  recordDiagnostic(diagnostic: HostedClaudeProcessDiagnostic): void;
}

interface WorkerExitState {
  child: ExecutionHostProcess;
  promise: Promise<void>;
  resolve: () => void;
}

interface TrackedClaudeProcess {
  child: ExecutionHostProcess;
  pid: number;
}

interface StdoutCreditHold {
  proxy: ClaudeProcessProxy | null;
}

let worker: ExecutionHostProcess | null = null;
let workerExitState: WorkerExitState | null = null;
let shuttingDown = false;
const active = new Map<string, ClaudeProcessProxy>();
const cleanupProcesses = new Map<string, TrackedClaudeProcess>();
let ownerCheckTimer: NodeJS.Timeout | null = null;

export function claudeStdoutHeldMemoryReading(): MemoryComponentReading {
  let bytes = 0;
  let items = 0;
  for (const proxy of active.values()) {
    const held = proxy.stdoutReadAheadBytes();
    if (held === 0) continue;
    bytes += held;
    items += 1;
  }
  return { bytes, items, processes: active.size };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isResponse(value: unknown): value is ClaudeProcessHostResponse {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (value.type === 'shutdown-complete') return true;
  return (
    (value.type === 'started' ||
      value.type === 'stdout' ||
      value.type === 'stderr' ||
      value.type === 'exit' ||
      value.type === 'error') &&
    typeof value.requestId === 'string'
  );
}

function post(
  child: ExecutionHostProcess,
  message: ClaudeProcessHostRequest,
): void {
  child.postMessage(message);
}

class ClaudeProcessProxy extends EventEmitter implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number | null = null;
  private startedAtMs = 0;
  ownerMissingSinceMs: number | null = null;
  ownerCheckKilled = false;
  private finished = false;
  private errorEmitted = false;
  private stdoutPaused = false;
  private pendingStdoutAckBytes = 0;
  private readonly stdoutCreditHolds = new Set<StdoutCreditHold>();
  private heldStdoutBytes = 0;
  private heldStdoutLimitBytes = 0;
  private readonly abortListener: () => void;
  private readonly stdoutDrainListener = (): void => {
    if (this.finished || !this.stdoutPaused) return;
    this.stdoutPaused = false;
    this.acknowledgeStdout();
  };

  stdoutReadAheadBytes(): number {
    return this.stdoutCreditHolds.size > 0 ? this.heldStdoutBytes : 0;
  }

  private acknowledgeStdout(): void {
    if (
      this.finished ||
      (this.stdoutCreditHolds.size > 0 &&
        this.heldStdoutBytes >= this.heldStdoutLimitBytes) ||
      this.pendingStdoutAckBytes === 0
    ) {
      return;
    }
    const bytes = this.pendingStdoutAckBytes;
    this.pendingStdoutAckBytes = 0;
    try {
      post(this.child, {
        type: 'stdout-ack',
        requestId: this.requestId,
        bytes,
      });
    } catch {}
  }

  constructor(
    readonly requestId: string,
    readonly child: ExecutionHostProcess,
    private readonly executable: string,
    readonly owner: HostedClaudeProcessOwner | null = null,
  ) {
    super();
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback): void => {
        try {
          post(this.child, {
            type: 'stdin',
            requestId: this.requestId,
            dataBase64: Buffer.from(chunk).toString('base64'),
          });
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
      final: (callback): void => {
        try {
          post(this.child, {
            type: 'stdin-end',
            requestId: this.requestId,
          });
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
    });
    this.abortListener = (): void => {
      this.kill('SIGTERM');
    };
  }

  startAbortHandling(signal: AbortSignal): void {
    signal.addEventListener('abort', this.abortListener, { once: true });
    if (signal.aborted) this.abortListener();
  }

  withholdStdoutCreditUntil(
    settlement: PromiseLike<unknown>,
    inFlightLimitBytes = 0,
  ): void {
    if (this.finished) return;
    const hold: StdoutCreditHold = { proxy: this };
    if (this.stdoutCreditHolds.size === 0) this.heldStdoutBytes = 0;
    this.stdoutCreditHolds.add(hold);
    this.heldStdoutLimitBytes = Number.isFinite(inFlightLimitBytes)
      ? Math.max(0, inFlightLimitBytes)
      : 0;
    const release = (): void => {
      const current = hold.proxy;
      hold.proxy = null;
      if (!current || current.finished) return;
      current.stdoutCreditHolds.delete(hold);
      if (current.stdoutCreditHolds.size === 0) current.heldStdoutBytes = 0;
      if (current.stdoutCreditHolds.size === 0 && !current.stdoutPaused) {
        current.acknowledgeStdout();
      }
    };
    void Promise.resolve(settlement).then(release, release);
  }

  kill(signal: NodeJS.Signals): boolean {
    if (this.finished) return false;
    this.killed = true;
    try {
      post(this.child, {
        type: 'kill',
        requestId: this.requestId,
        signal,
      });
      return true;
    } catch {
      return false;
    }
  }

  markStarted(pid: number, startedAtMs: number): void {
    if (
      this.finished ||
      this.pid !== null ||
      !Number.isInteger(pid) ||
      pid <= 0
    ) {
      return;
    }
    this.pid = pid;
    this.startedAtMs = startedAtMs;
    registerHostedClaudeProcess({
      pid,
      startedAtMs,
      executable: this.executable,
      ...(this.owner ? { sessionKey: this.owner.sessionKey } : {}),
      ...(this.owner?.sessionInstanceId !== undefined
        ? { sessionInstanceId: this.owner.sessionInstanceId }
        : {}),
      ...(this.owner?.delegationId !== undefined
        ? { delegationId: this.owner.delegationId }
        : {}),
    });
    this.recordDiagnostic({ kind: 'claude_process_started', pid });
  }

  uptimeMs(): number | undefined {
    return this.pid === null
      ? undefined
      : Math.max(0, Date.now() - this.startedAtMs);
  }

  recordDiagnostic(diagnostic: HostedClaudeProcessDiagnostic): void {
    try {
      this.owner?.recordDiagnostic(diagnostic);
    } catch {}
  }

  receiveStdout(dataBase64: string): void {
    if (this.finished) return;
    const chunk = Buffer.from(dataBase64, 'base64');
    this.pendingStdoutAckBytes += chunk.length;
    if (this.stdoutCreditHolds.size > 0) this.heldStdoutBytes += chunk.length;
    const canAcceptMore = this.stdout.write(chunk);
    if (canAcceptMore) {
      this.acknowledgeStdout();
      return;
    }
    if (this.stdoutPaused) return;
    this.stdoutPaused = true;
    this.stdout.once('drain', this.stdoutDrainListener);
  }

  receiveStderr(dataBase64: string): void {
    if (!this.finished) this.stderr.write(Buffer.from(dataBase64, 'base64'));
  }

  receiveError(error: Error): void {
    if (this.finished || this.errorEmitted) return;
    this.errorEmitted = true;
    this.emit('error', error);
  }

  finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finished) return;
    this.finished = true;
    this.stdout.removeListener('drain', this.stdoutDrainListener);
    this.stdoutPaused = false;
    this.pendingStdoutAckBytes = 0;
    this.heldStdoutBytes = 0;
    for (const hold of Array.from(this.stdoutCreditHolds)) hold.proxy = null;
    this.stdoutCreditHolds.clear();
    this.exitCode = code;
    this.signalCode = signal;
    if (this.pid !== null) {
      unregisterHostedClaudeProcess(this.pid);
      this.recordDiagnostic({
        kind: 'claude_process_exited',
        pid: this.pid,
        exitCode: code,
        signal,
        uptimeMs: this.uptimeMs() ?? 0,
      });
    }
    this.stdin.destroy();
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit('exit', code, signal));
  }

  detachAbortSignal(signal: AbortSignal): void {
    signal.removeEventListener('abort', this.abortListener);
  }
}

function handleMessage(source: ExecutionHostProcess, message: unknown): void {
  const payload = isResponse(message)
    ? message
    : isRecord(message) && 'data' in message
      ? message.data
      : message;
  if (!isResponse(payload) || payload.type === 'shutdown-complete') return;

  const proxy = active.get(payload.requestId);
  if (!proxy || proxy.child !== source) return;
  if (payload.type === 'started') {
    cleanupProcesses.set(payload.requestId, {
      child: source,
      pid: payload.pid,
    });
    proxy.markStarted(
      payload.pid,
      typeof payload.startedAtMs === 'number' &&
        Number.isFinite(payload.startedAtMs)
        ? payload.startedAtMs
        : Date.now(),
    );
  } else if (payload.type === 'stdout') {
    proxy.receiveStdout(payload.dataBase64);
  } else if (payload.type === 'stderr') {
    proxy.receiveStderr(payload.dataBase64);
  } else if (payload.type === 'error') {
    proxy.receiveError(new Error(payload.message));
    if (payload.exitPending === true) return;
    active.delete(payload.requestId);
    cleanupProcesses.delete(payload.requestId);
    proxy.finish(null, null);
  } else if (payload.type === 'exit') {
    active.delete(payload.requestId);
    cleanupProcesses.delete(payload.requestId);
    proxy.finish(payload.code, payload.signal);
  }
}

async function terminateTrackedProcessGroups(
  child: ExecutionHostProcess,
): Promise<void> {
  const tracked = Array.from(cleanupProcesses.entries()).filter(
    ([, process]) => process.child === child,
  );
  const pids = Array.from(new Set(tracked.map(([, process]) => process.pid)));
  await Promise.allSettled(
    pids.map((pid) => killProcessGroupByPid(pid, 'SIGKILL')),
  );
  for (const [requestId, process] of tracked) {
    if (cleanupProcesses.get(requestId) === process) {
      cleanupProcesses.delete(requestId);
    }
  }
}

function ensureWorker(): ExecutionHostProcess {
  if (shuttingDown) throw new Error('Claude process host is shutting down.');
  if (worker) return worker;

  const child = getExecutionHostPort().launch({
    entry: WORKER_ENTRY_FILENAME,
    serviceName: WORKER_SERVICE_NAME,
  });
  worker = child;
  let resolveExit = (): void => undefined;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const exitState: WorkerExitState = {
    child,
    promise: exitPromise,
    resolve: resolveExit,
  };
  workerExitState = exitState;
  child.on('message', (message) => handleMessage(child, message));
  child.once('exit', (code) => {
    void (async (): Promise<void> => {
      if (worker === child) worker = null;
      await terminateTrackedProcessGroups(child);
      for (const [requestId, proxy] of Array.from(active.entries())) {
        if (proxy.child !== child) continue;
        active.delete(requestId);
        if (!shuttingDown) {
          proxy.receiveError(
            new Error(
              `Claude process host exited before the Claude process (code ${code}).`,
            ),
          );
        }
        proxy.finish(null, 'SIGKILL');
      }
      exitState.resolve();
      if (workerExitState === exitState) workerExitState = null;
    })();
  });
  return child;
}

function checkHostedProcessOwners(): void {
  const now = Date.now();
  let owned = 0;
  for (const proxy of Array.from(active.values())) {
    const isRegistered = proxy.owner?.isRegistered;
    if (!isRegistered) continue;
    owned += 1;
    if (proxy.ownerCheckKilled) continue;
    let registered: boolean;
    try {
      registered = isRegistered();
    } catch {
      registered = true;
    }
    if (registered) {
      proxy.ownerMissingSinceMs = null;
      continue;
    }
    if (proxy.ownerMissingSinceMs === null) {
      proxy.ownerMissingSinceMs = now;
      continue;
    }
    proxy.ownerCheckKilled = true;
    const uptimeMs = proxy.uptimeMs();
    proxy.recordDiagnostic({
      kind: 'claude_process_untracked',
      ...(proxy.pid !== null ? { pid: proxy.pid } : {}),
      ...(uptimeMs !== undefined ? { uptimeMs } : {}),
    });
    proxy.kill('SIGKILL');
  }
  if (owned === 0) stopOwnerCheck();
}

function ensureOwnerCheck(): void {
  if (ownerCheckTimer) return;
  ownerCheckTimer = setInterval(
    checkHostedProcessOwners,
    OWNER_CHECK_INTERVAL_MS,
  );
  ownerCheckTimer.unref?.();
}

function stopOwnerCheck(): void {
  if (!ownerCheckTimer) return;
  clearInterval(ownerCheckTimer);
  ownerCheckTimer = null;
}

function spawnHostedClaudeProcess(
  options: SpawnOptions,
  captureStderr = false,
  owner: HostedClaudeProcessOwner | null = null,
): ClaudeProcessProxy {
  const child = ensureWorker();
  const requestId = randomUUID();
  const proxy = new ClaudeProcessProxy(
    requestId,
    child,
    options.command,
    owner,
  );
  active.set(requestId, proxy);
  if (owner?.isRegistered) ensureOwnerCheck();
  proxy.once('exit', () => proxy.detachAbortSignal(options.signal));
  try {
    post(child, {
      type: 'spawn',
      requestId,
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      captureStderr,
    });
    proxy.startAbortHandling(options.signal);
  } catch (error) {
    active.delete(requestId);
    queueMicrotask(() => {
      proxy.receiveError(
        error instanceof Error ? error : new Error(String(error)),
      );
      proxy.finish(null, null);
    });
  }
  return proxy;
}

export function spawnClaudeCodeProcessOffMain(
  options: SpawnOptions,
  owner?: HostedClaudeProcessOwner,
  onStderr?: (chunk: Buffer) => void,
): SpawnedProcess {
  const proxy = spawnHostedClaudeProcess(
    options,
    onStderr !== undefined,
    owner ?? null,
  );
  if (onStderr) proxy.stderr.on('data', onStderr);
  return proxy;
}

export function withholdClaudeProcessStdoutCreditUntil(
  process: SpawnedProcess,
  settlement: PromiseLike<unknown>,
  inFlightLimitBytes = 0,
): void {
  if (process instanceof ClaudeProcessProxy) {
    process.withholdStdoutCreditUntil(settlement, inFlightLimitBytes);
  }
}

export interface ClaudeCliProcessOptions {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes?: number;
}

export interface ClaudeCliProcessResult {
  stdout: string;
  stderr: string;
}

export function runClaudeCliProcessOffMain(
  options: ClaudeCliProcessOptions,
): Promise<ClaudeCliProcessResult> {
  const controller = new AbortController();
  const spawned = spawnHostedClaudeProcess(
    {
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      signal: controller.signal,
    },
    true,
  );
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const maxOutputBytes =
      options.maxOutputBytes ?? DEFAULT_CLI_MAX_OUTPUT_BYTES;
    let outputBytes = 0;
    let spawnError: Error | null = null;
    let settled = false;

    const stopCollecting = (): void => {
      spawned.stdout.off('data', collectStdout);
      spawned.stderr.off('data', collectStderr);
      spawned.stdout.resume();
      spawned.stderr.resume();
      stdout.length = 0;
      stderr.length = 0;
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      stopCollecting();
      reject(error);
    };
    const collect = (target: Buffer[], chunk: Buffer): void => {
      if (settled) return;
      const copy = Buffer.from(chunk);
      outputBytes += copy.byteLength;
      if (outputBytes > maxOutputBytes) {
        spawned.kill('SIGKILL');
        fail(
          new Error(
            `Claude CLI command exceeded its ${String(maxOutputBytes)}-byte output limit.`,
          ),
        );
        return;
      }
      target.push(copy);
    };
    function collectStdout(chunk: Buffer): void {
      collect(stdout, chunk);
    }
    function collectStderr(chunk: Buffer): void {
      collect(stderr, chunk);
    }

    const timeout = setTimeout(() => {
      spawned.kill('SIGKILL');
      fail(
        new Error(
          `Claude CLI command exceeded its ${String(options.timeoutMs)}ms deadline.`,
        ),
      );
    }, options.timeoutMs);
    timeout.unref?.();
    spawned.stdout.on('data', collectStdout);
    spawned.stderr.on('data', collectStderr);
    spawned.once('error', (error: Error) => {
      spawnError = error;
    });
    spawned.once(
      'exit',
      (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        clearTimeout(timeout);
        spawned.stdout.off('data', collectStdout);
        spawned.stderr.off('data', collectStderr);
        const stdoutText = Buffer.concat(stdout).toString('utf8');
        const stderrText = Buffer.concat(stderr).toString('utf8');
        if (spawnError) {
          fail(spawnError);
          return;
        }
        if (code !== 0) {
          const detail = stderrText.trim() || stdoutText.trim();
          fail(
            new Error(
              detail ||
                `Claude CLI command exited with code ${String(code)}${signal ? ` (${signal})` : ''}.`,
            ),
          );
          return;
        }
        settled = true;
        resolve({ stdout: stdoutText, stderr: stderrText });
      },
    );
    spawned.stdin.end();
  });
}

export async function shutdownClaudeProcessHost(): Promise<void> {
  shuttingDown = true;
  stopOwnerCheck();
  const child = worker;
  const exitState = workerExitState;
  if (!child) {
    if (!exitState) return;
    let cleanupTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      exitState.promise,
      new Promise<void>((resolve) => {
        cleanupTimer = setTimeout(resolve, FORCED_EXIT_CLEANUP_WAIT_MS);
        cleanupTimer.unref?.();
      }),
    ]);
    if (cleanupTimer) clearTimeout(cleanupTimer);
    return;
  }
  if (!exitState) return;
  try {
    post(child, { type: 'shutdown' });
  } catch {}
  let timer: NodeJS.Timeout | undefined;
  const exited = await Promise.race([
    exitState.promise.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), SHUTDOWN_WAIT_MS);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (exited) return;
  try {
    if (!child.kill())
      child.once('spawn', () => {
        child.kill();
      });
  } catch {}
  let cleanupTimer: NodeJS.Timeout | undefined;
  await Promise.race([
    exitState.promise,
    new Promise<void>((resolve) => {
      cleanupTimer = setTimeout(resolve, FORCED_EXIT_CLEANUP_WAIT_MS);
      cleanupTimer.unref?.();
    }),
  ]);
  if (cleanupTimer) clearTimeout(cleanupTimer);
}
