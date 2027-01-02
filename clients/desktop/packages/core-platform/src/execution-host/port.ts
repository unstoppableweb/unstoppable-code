import { EventEmitter } from 'node:events';
import type { SpawnFailureDetails } from '@canopy/core-runtime';

export interface ExecutionHostPort {
  launch(request: ExecutionHostLaunchRequest): ExecutionHostProcess;
  probe(request: ExecutionProbeRequest): Promise<ExecutionProbeResult>;
}

export interface ExecutionHostLaunchRequest {
  readonly entry: string;
  readonly serviceName: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly budget?: ExecutionHostBudget;
}

export interface ExecutionHostBudget {
  readonly heapMb: number;
  readonly rssMb: number;
}

export const EXECUTION_HOST_LIMIT_EXIT_CODES = Object.freeze({
  heap: 251,
  rss: 252,
});

export type ExecutionHostLimit = keyof typeof EXECUTION_HOST_LIMIT_EXIT_CODES;

export function executionHostLimitFromExitCode(
  code: number,
): ExecutionHostLimit | undefined {
  if (code === EXECUTION_HOST_LIMIT_EXIT_CODES.heap) return 'heap';
  if (code === EXECUTION_HOST_LIMIT_EXIT_CODES.rss) return 'rss';
  return undefined;
}

export type ExecutionHostEvent = 'spawn' | 'message' | 'exit';

export interface ExecutionHostProcess {
  readonly pid: number | undefined;
  readonly startFailure?: SpawnFailureDetails | undefined;
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: 'spawn', listener: () => void): this;
  on(event: 'message', listener: (message: unknown) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  once(event: 'spawn', listener: () => void): this;
  once(event: 'message', listener: (message: unknown) => void): this;
  once(event: 'exit', listener: (code: number) => void): this;
  removeListener(event: ExecutionHostEvent, listener: () => void): this;
}

export interface ExecutionProbeRequest {
  readonly executable: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export type ExecutionProbeResult =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      readonly reason: 'not-started' | 'failed' | 'timeout' | 'too-large';
    };

export abstract class ReportedExecutionHost
  extends EventEmitter
  implements ExecutionHostProcess
{
  private started = false;
  private ended = false;

  abstract get pid(): number | undefined;

  protected get exited(): boolean {
    return this.ended;
  }

  abstract postMessage(message: unknown): void;
  abstract kill(): boolean;

  protected reportSpawn(): void {
    if (this.started || this.ended) return;
    this.started = true;
    this.emit('spawn');
  }

  protected reportMessage(message: unknown): void {
    if (!this.ended) this.emit('message', message);
  }

  protected reportExit(code: number): void {
    if (this.ended) return;
    this.ended = true;
    this.emit('exit', code);
  }
}
