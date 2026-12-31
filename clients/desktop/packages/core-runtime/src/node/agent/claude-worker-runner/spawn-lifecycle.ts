import { AsyncLocalStorage } from 'node:async_hooks';
import { WORKER_TERMINAL_LOST_SIGNAL } from '@canopy/protocol/canopy-core';
/** Proves no live PTY exists (pre-spawn failure or confirmed cleanup). */
export class ClaudeWorkerSpawnConfirmedNoTerminalError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ClaudeWorkerSpawnConfirmedNoTerminalError';
  }
}
/** Rejects re-entrant dispose()/cancel() while a teardown hook is in flight. */
export class ClaudeWorkerDisposeReentryError extends Error {
  public constructor(msg = 'Cannot re-enter dispose() during teardown.') {
    super(msg);
    this.name = 'ClaudeWorkerDisposeReentryError';
  }
}
export type ClaudeWorkerSpawnErrorClassification =
  | 'no_terminal'
  | 'unconfirmed';
type Classif = ClaudeWorkerSpawnErrorClassification;
export interface ClaudeWorkerSpawnedTerminal {
  readonly terminalId: string;
  readonly unsubscribeExit?: () => Promise<void> | void;
}
export interface ClaudeWorkerTerminalExit {
  readonly exitCode: number | null;
  readonly signal: string | null;
}
type Spawned = ClaudeWorkerSpawnedTerminal;
type Exit = ClaudeWorkerTerminalExit;
export interface ClaudeWorkerSpawnLifecyclePorts {
  readonly spawn: (s: AbortSignal, cb: (e: Exit) => void) => Promise<Spawned>;
  readonly release: (terminalId: string) => Promise<void>;
  readonly removeRuntimeDir: () => Promise<void>;
  readonly onDisposeAuxResources?: () => Promise<void> | void;
  readonly onExit?: (exit: Exit) => Promise<void> | void;
  readonly classifySpawnError?: (error: unknown) => Classif;
}
export interface ClaudeWorkerDisposeResult {
  readonly terminalId: string | undefined;
  readonly terminalExitConfirmed: boolean;
  readonly runtimeDirRemoved: boolean;
  readonly releaseError?: unknown;
  readonly removeError?: unknown;
  readonly auxDisposeError?: unknown;
}
type DR = ClaudeWorkerDisposeResult;
type DisposeP = Promise<DR>;
type HookFn = () => Promise<void> | void;
export type ClaudeWorkerStartResult =
  | { readonly status: 'started'; readonly terminalId: string }
  | { readonly status: 'cancelled'; readonly dispose: DR }
  | {
      readonly status: 'failed';
      readonly error: unknown;
      readonly dispose: DR;
    };
const activeHook = new AsyncLocalStorage<DisposeP>();
/** Coordinates Claude worker PTY spawn, cancel, release, and runtime-dir cleanup (CAN-9909). */
export class ClaudeWorkerSpawnLifecycle {
  private readonly abort = new AbortController();
  private phase: 'idle' | 'spawning' | 'running' | 'ended' = 'idle';
  private cancelled = false;
  private disposed = false;
  private spawnPromise: Promise<void> | undefined;
  private terminalId: string | undefined;
  private unsubscribeExit: HookFn | undefined;
  private terminalExited = false;
  private spawnOutcomeUnconfirmed = false;
  private runtimeDirRemoved = false;
  private auxDisposed = false;
  private activeDispose: DisposeP | undefined;
  private activeHookDepth = 0;
  public constructor(private readonly ports: ClaudeWorkerSpawnLifecyclePorts) {}
  public get currentTerminalId(): string | undefined {
    return this.terminalId;
  }
  public get isTerminalExited(): boolean {
    return this.terminalExited;
  }
  public get isRuntimeDirRemoved(): boolean {
    return this.runtimeDirRemoved;
  }
  public markTerminalExited(): void {
    if (this.terminalId !== undefined && this.phase !== 'spawning')
      this.confirmExit();
  }
  public async start(signal?: AbortSignal): Promise<ClaudeWorkerStartResult> {
    if (this.phase !== 'idle') throw new Error('Spawn lifecycle started.');
    let resolveSpawn!: () => void;
    this.spawnPromise = new Promise<void>((r) => void (resolveSpawn = r));
    this.phase = 'spawning';
    let src: AbortSignal | undefined;
    const onAbort = (): void => void this.cancel(src?.reason).catch(() => {});
    let started = false;
    let failed: { readonly error: unknown } | undefined;
    let id: string | undefined;
    try {
      if (this.cancelled || this.disposed || signal?.aborted) {
        if (!this.abort.signal.aborted) this.abort.abort(signal?.reason);
        this.cancelled = true;
      } else {
        if (signal) {
          src = AbortSignal.any([signal]);
          src.addEventListener('abort', onAbort, { once: true });
        }
        started = true;
        const out = await this.ports.spawn(this.abort.signal, (e) =>
          this.handleExit(e),
        );
        this.terminalId = out.terminalId;
        if (out.unsubscribeExit)
          this.unsubscribeExit = (): Promise<void> | void =>
            out.unsubscribeExit?.();
        this.spawnOutcomeUnconfirmed = false;
        if (this.isAborted(signal)) this.cancelled = true;
        else id = out.terminalId;
      }
    } catch (error: unknown) {
      if (started && !this.terminalExited)
        this.spawnOutcomeUnconfirmed = this.classify(error) !== 'no_terminal';
      if (this.isAborted(signal)) this.cancelled = true;
      else failed = { error };
    } finally {
      src?.removeEventListener('abort', onAbort);
      this.phase = id !== undefined ? 'running' : 'ended';
      resolveSpawn();
    }
    if (id !== undefined) return { status: 'started', terminalId: id };
    const dispose = await this.dispose();
    return failed
      ? { status: 'failed', error: failed.error, dispose }
      : { status: 'cancelled', dispose };
  }
  public cancel(reason?: unknown): DisposeP {
    this.cancelled = this.disposed = true;
    return this.startDispose(reason);
  }
  public dispose(): DisposeP {
    return this.startDispose();
  }
  private startDispose(reason?: unknown): DisposeP {
    let run = this.activeDispose;
    if (run) {
      if (activeHook.getStore() === run || this.activeHookDepth > 0)
        return Promise.reject(new ClaudeWorkerDisposeReentryError());
    } else {
      let res!: (r: DR) => void;
      let rej!: (e: unknown) => void;
      run = new Promise((a, b) => void ((res = a), (rej = b)));
      this.activeDispose = run;
      void this.runDispose(run).then(res, rej);
    }
    if (this.phase === 'spawning' && !this.abort.signal.aborted)
      this.abort.abort(reason);
    return run;
  }
  private confirmExit(): void {
    this.terminalExited = !(this.spawnOutcomeUnconfirmed = false);
  }
  private handleExit(exit: ClaudeWorkerTerminalExit): void {
    if (exit.signal !== WORKER_TERMINAL_LOST_SIGNAL) this.confirmExit();
    else if (!this.terminalExited && this.terminalId === undefined)
      this.spawnOutcomeUnconfirmed = true;
    try {
      void Promise.resolve(this.ports.onExit?.(exit)).catch(() => {});
    } catch {
      /* isolate observer errors */
    }
  }
  private isAborted(sig?: AbortSignal): boolean {
    try {
      return this.cancelled || this.abort.signal.aborted || !!sig?.aborted;
    } catch {
      return this.cancelled || this.abort.signal.aborted;
    }
  }
  private snapshot(releaseError?: unknown, removeError?: unknown): DR {
    return {
      terminalId: this.terminalId,
      terminalExitConfirmed:
        !this.spawnOutcomeUnconfirmed &&
        (this.terminalId === undefined || this.terminalExited),
      runtimeDirRemoved: this.runtimeDirRemoved,
      ...(releaseError !== undefined && { releaseError }),
      ...(removeError !== undefined && { removeError }),
    };
  }
  private classify(error: unknown): ClaudeWorkerSpawnErrorClassification {
    try {
      const out = this.ports.classifySpawnError
        ? this.ports.classifySpawnError(error)
        : error instanceof ClaudeWorkerSpawnConfirmedNoTerminalError
          ? 'no_terminal'
          : 'unconfirmed';
      return out === 'no_terminal' ? 'no_terminal' : 'unconfirmed';
    } catch {
      return 'unconfirmed';
    }
  }
  private async hook(run: DisposeP, fn: HookFn): Promise<[boolean, unknown]> {
    this.activeHookDepth += 1;
    try {
      await activeHook.run(run, fn);
      return [true, undefined];
    } catch (error: unknown) {
      return [false, error];
    } finally {
      this.activeHookDepth -= 1;
    }
  }
  private async runDispose(run: DisposeP): DisposeP {
    this.disposed = true;
    const p = this.ports;
    try {
      if (this.spawnPromise) await this.spawnPromise;
      let relErr: unknown;
      const id = this.terminalId;
      if (id !== undefined && !this.terminalExited) {
        const [ok, err] = await this.hook(run, () => p.release(id));
        if (ok) this.confirmExit();
        else if (!this.terminalExited) relErr = err;
      }
      if (this.terminalExited && this.unsubscribeExit) {
        const fn = this.unsubscribeExit;
        this.unsubscribeExit = undefined;
        await this.hook(run, fn);
      }
      let auxErr: unknown;
      if (!this.auxDisposed) {
        const [ok, e] = await this.hook(run, () => p.onDisposeAuxResources?.());
        if (ok) this.auxDisposed = true;
        else auxErr = e !== undefined ? e : new Error('Aux dispose failed');
      }
      let rmErr: unknown;
      if (this.snapshot().terminalExitConfirmed && !this.runtimeDirRemoved) {
        const [ok, err] = await this.hook(run, () => p.removeRuntimeDir());
        if (ok) this.runtimeDirRemoved = true;
        else rmErr = err;
      }
      const res = this.snapshot(relErr, rmErr);
      return auxErr !== undefined ? { ...res, auxDisposeError: auxErr } : res;
    } finally {
      if (this.activeDispose === run) this.activeDispose = undefined;
    }
  }
}
