import { fork, type ChildProcess, type StdioOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { constants as osConstants } from 'node:os';
import type { ForkOptions } from 'electron';
import {
  EXECUTION_HOST_CHANNEL_ENV,
  EXECUTION_HOST_IPC_CHANNEL,
} from '@canopy/core-platform/execution-host/channel';

export type HelperProcessStdioMode = 'ignore' | 'inherit' | 'pipe';

export type HelperProcessStdio =
  | HelperProcessStdioMode
  | readonly [
      HelperProcessStdioMode,
      HelperProcessStdioMode,
      HelperProcessStdioMode,
    ];

export interface HelperProcessOptions {
  /** Diagnostic process name forwarded to Electron's `utilityProcess.fork`. */
  readonly serviceName?: string;
  /** Child environment; inherits `process.env` when omitted. */
  readonly env?: NodeJS.ProcessEnv;
  /** Node flags for the child. Plain Node defaults to `[]` (never inherits parent flags); Electron applies its own default. */
  readonly execArgv?: readonly string[];
  /** Child working directory; inherits `process.cwd()` when omitted. */
  readonly cwd?: string;
  /** Stdio configuration for stdin/stdout/stderr; IPC is always attached. */
  readonly stdio?: HelperProcessStdio;
}

export interface HelperProcess {
  readonly pid: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: 'spawn', listener: () => void): this;
  on(event: 'message', listener: (message: unknown) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  on(event: 'error', listener: () => void): this;
  once(event: 'spawn', listener: () => void): this;
  once(event: 'message', listener: (message: unknown) => void): this;
  once(event: 'exit', listener: (code: number) => void): this;
  once(event: 'error', listener: () => void): this;
  removeListener(event: 'spawn', listener: () => void): this;
  removeListener(event: 'message', listener: (message: unknown) => void): this;
  removeListener(event: 'exit', listener: (code: number) => void): this;
  removeListener(event: 'error', listener: () => void): this;
}

const EXIT_DRAIN_GRACE_MS = 2_000;

interface UtilityProcessModule {
  utilityProcess: {
    fork(
      modulePath: string,
      args: string[],
      options: ForkOptions,
    ): HelperProcess;
  };
}

function isUtilityProcessModule(value: unknown): value is UtilityProcessModule {
  const utilityProcess: unknown = Reflect.get(Object(value), 'utilityProcess');
  return typeof Reflect.get(Object(utilityProcess), 'fork') === 'function';
}

interface IpcSender {
  send(message: unknown, callback: (error: Error | null) => void): boolean;
}

function isIpcSender(value: unknown): value is IpcSender {
  return typeof Reflect.get(Object(value), 'send') === 'function';
}

function isElectronRuntime(): boolean {
  // `process.versions.electron` is also set when the Electron binary runs as
  // plain Node (`ELECTRON_RUN_AS_NODE=1`), where `utilityProcess` does not
  // exist. Only the Electron main process has it.
  return (
    typeof process.versions.electron === 'string' &&
    process.versions.electron.length > 0 &&
    Reflect.get(process, 'type') === 'browser'
  );
}

function resolveNodeForkStdio(
  stdio: HelperProcessStdio | undefined,
): StdioOptions {
  if (stdio === undefined) return ['ignore', 'inherit', 'inherit', 'ipc'];
  if (typeof stdio === 'string') return ['ignore', stdio, stdio, 'ipc'];
  return [stdio[0], stdio[1], stdio[2], 'ipc'];
}

function toNumericExitCode(
  code: number | null,
  signal: NodeJS.Signals | null,
): number {
  if (code !== null) return code;
  if (signal !== null) {
    const number: unknown = Reflect.get(osConstants.signals, signal);
    if (typeof number === 'number') return 128 + number;
  }
  return 1;
}

class NodeForkHelperProcess extends EventEmitter implements HelperProcess {
  private spawned = false;
  private exited = false;
  private disconnected: boolean;
  private pendingExitCode: number | undefined;

  public constructor(private readonly child: ChildProcess) {
    super();
    this.disconnected = !child.connected;

    child.on('spawn', () => {
      if (this.spawned || this.exited) return;
      this.spawned = true;
      this.emit('spawn');
    });

    child.on('message', (message: unknown) => {
      if (!this.exited) this.emit('message', message);
    });

    child.on('disconnect', () => {
      this.disconnected = true;
      if (this.pendingExitCode !== undefined) {
        this.finishExit(this.pendingExitCode);
      }
    });

    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      const numericCode = toNumericExitCode(code, signal);
      if (this.disconnected || !child.connected) {
        this.finishExit(numericCode);
      } else {
        // Wait for the IPC pipe to drain and emit `disconnect` so every
        // message the child sent before exiting is delivered before `exit`.
        this.pendingExitCode = numericCode;
        // A descendant holding the IPC fd open would keep `disconnect` from
        // ever arriving; settle anyway once the pipe has had time to drain.
        setTimeout(
          () => this.finishExit(numericCode),
          EXIT_DRAIN_GRACE_MS,
        ).unref();
      }
    });

    child.on('error', (error: Error) => {
      if (this.exited) return;
      if (this.listenerCount('error') > 0) {
        this.emit('error', error);
      }
      // A spawn failure emits `error` without `exit`; report exit 1 so callers
      // waiting on `exit` always settle.
      if (!this.spawned) {
        this.disconnected = true;
        this.finishExit(1);
      }
    });
  }

  public get pid(): number | undefined {
    return this.child.pid;
  }

  public get stdout(): NodeJS.ReadableStream | null {
    return this.child.stdout;
  }

  public get stderr(): NodeJS.ReadableStream | null {
    return this.child.stderr;
  }

  public postMessage(message: unknown): void {
    // Like utilityProcess.postMessage, a closed channel drops the message.
    if (this.exited || !this.child.connected) return;
    // ChildProcess.send is typed for Serializable only; accept any value here.
    const target: unknown = this.child;
    if (!isIpcSender(target)) return;
    target.send(message, (error: Error | null): void => {
      if (!error || this.exited) return;
      if (this.listenerCount('error') > 0) this.emit('error', error);
      // A broken pipe means no reply can arrive: end the child so exit-based
      // failure paths in the runners settle their pending requests.
      this.child.kill();
    });
  }

  public kill(): boolean {
    if (
      this.exited ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      return false;
    }
    return this.child.kill();
  }

  private finishExit(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.pendingExitCode = undefined;
    this.emit('exit', code);
  }
}

/**
 * Forks a helper worker under plain Node via `child_process.fork`, preserving
 * `utilityProcess.fork` message (V8 structured clone), env, execArgv, cwd,
 * stdio, kill, and numeric exit-code semantics.
 */
export function forkNodeHelperProcess(
  modulePath: string,
  args: readonly string[] = [],
  options: HelperProcessOptions = {},
): HelperProcess {
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    [EXECUTION_HOST_CHANNEL_ENV]: EXECUTION_HOST_IPC_CHANNEL,
  };
  const child = fork(modulePath, [...args], {
    env,
    execArgv: options.execArgv ? [...options.execArgv] : [],
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    stdio: resolveNodeForkStdio(options.stdio),
    serialization: 'advanced',
  });
  return new NodeForkHelperProcess(child);
}

/**
 * Forks a helper worker script. Under plain Node this uses `child_process.fork`
 * with V8 advanced serialization; under Electron it delegates to
 * `utilityProcess.fork` so packaged builds with `RunAsNode` disabled and
 * workers inside `app.asar` continue working unchanged.
 */
export function forkHelperProcess(
  modulePath: string,
  args: readonly string[] = [],
  options: HelperProcessOptions = {},
): HelperProcess {
  if (isElectronRuntime()) {
    const electronOptions: ForkOptions = {
      ...(options.serviceName !== undefined
        ? { serviceName: options.serviceName }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.execArgv !== undefined
        ? { execArgv: [...options.execArgv] }
        : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.stdio !== undefined
        ? {
            stdio:
              typeof options.stdio === 'string'
                ? options.stdio
                : [...options.stdio],
          }
        : {}),
    };
    // Loaded only under Electron: plain Node has no 'electron' module to load.
    const electron: unknown = createRequire(__filename)('electron');
    if (!isUtilityProcessModule(electron)) {
      throw new Error('Electron utilityProcess is unavailable.');
    }
    return electron.utilityProcess.fork(modulePath, [...args], electronOptions);
  }
  return forkNodeHelperProcess(modulePath, args, options);
}
