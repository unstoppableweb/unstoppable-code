import { constants } from 'node:os';
import * as path from 'node:path';
import type {
  SpawnFailureDetails,
  PlatformExecutionOutcome,
  PlatformExecutionOutput,
  PlatformExecutionProcess,
  PlatformExecutionProcessServices,
} from '@canopy/core-runtime';
import {
  EXECUTION_HOST_CHANNEL_ENV,
  EXECUTION_HOST_STDIO_CHANNEL,
  encodeExecutionHostFrame,
  ExecutionHostFrameReader,
} from './channel';
import { ExecutionProcessError } from '../supervision/execution-process';
import { EXECUTION_HOST_ENTRY_PATTERN, executionHostShellArgs } from './shell';
import {
  type ExecutionHostLaunchRequest,
  type ExecutionHostPort,
  type ExecutionHostProcess,
  type ExecutionProbeRequest,
  type ExecutionProbeResult,
  ReportedExecutionHost,
} from './port';

const OUTPUT_WINDOW_BYTES = 256 * 1024;

export interface ExecutionHostShellCommand {
  readonly executable: string;
  readonly args: readonly string[];
}

export interface OwnedProcessHostPortOptions {
  readonly services: PlatformExecutionProcessServices;
  readonly nodeExecutable?: string;
  readonly shell?: ExecutionHostShellCommand;
  readonly entryDirectory?: string;
  readonly cwd: string;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly refuseCaseAmbiguousKeys?: boolean;
  readonly diagnostics?: (
    stream: 'stdout' | 'stderr',
    bytes: Uint8Array,
  ) => void;
}

export class ExecutionHostEnvironmentAmbiguousError extends Error {
  constructor() {
    super('Ambiguous execution host environment.');
  }
}

function completeEnvironment(
  refuseCaseAmbiguousKeys: boolean,
  ...sources: readonly (
    | Readonly<Record<string, string | undefined>>
    | undefined
  )[]
): Record<string, string> {
  const merged: Record<string, string | undefined> = {};
  for (const source of sources) {
    if (!source) continue;
    if (refuseCaseAmbiguousKeys) {
      const overrides = new Set(
        Object.keys(source).map((key) => key.toUpperCase()),
      );
      for (const key of Object.keys(merged))
        if (overrides.has(key.toUpperCase())) delete merged[key];
    }
    Object.assign(merged, source);
  }
  const seen = new Set<string>();
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (
      value === undefined ||
      key === '' ||
      key.includes('=') ||
      key.includes('\0') ||
      value.includes('\0')
    )
      continue;
    if (refuseCaseAmbiguousKeys) {
      const folded = key.toUpperCase();
      if (seen.has(folded)) throw new ExecutionHostEnvironmentAmbiguousError();
      seen.add(folded);
    }
    environment[key] = value;
  }
  return environment;
}

function exitCode(outcome: PlatformExecutionOutcome): number {
  if (outcome.code !== null) return outcome.code;
  if (outcome.signal !== null) {
    const number: unknown = Reflect.get(constants.signals, outcome.signal);
    if (typeof number === 'number') return 128 + number;
  }
  return 1;
}

async function pump(
  output: PlatformExecutionOutput | null,
  deliver: (bytes: Uint8Array) => void,
): Promise<void> {
  if (!output) return;
  try {
    for (;;) {
      const chunk = await output.read();
      if (chunk === null) return;
      try {
        deliver(chunk);
      } catch (error) {
        process.nextTick(() => {
          throw error;
        });
      }
      output.acknowledge(chunk.byteLength);
    }
  } catch {
    output.discard();
  }
}

class OwnedExecutionHost extends ReportedExecutionHost {
  private child: PlatformExecutionProcess | undefined;
  private readonly queued: Uint8Array[] = [];
  private writing: Promise<void> = Promise.resolve();
  private inputClosed = false;
  private stopping = false;
  startFailure: SpawnFailureDetails | undefined;

  constructor(
    started: Promise<PlatformExecutionProcess>,
    private readonly diagnostics: OwnedProcessHostPortOptions['diagnostics'],
  ) {
    super();
    started.then(
      (child) => this.attach(child),
      (error: unknown) => {
        if (error instanceof ExecutionProcessError)
          this.startFailure = error.details;
        this.reportExit(1);
      },
    );
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  postMessage(message: unknown): void {
    if (this.exited || this.inputClosed)
      throw new Error('The execution host can no longer receive messages.');
    const frame = encodeExecutionHostFrame(message);
    if (!this.child) {
      this.queued.push(frame);
      return;
    }
    this.write(frame);
  }

  kill(): boolean {
    return this.terminate(true);
  }

  private terminate(keepOutput: boolean): boolean {
    const child = this.child;
    if (!child || this.exited) return false;
    this.stopping = true;
    child.terminate({ mode: 'graceful', keepOutput }).catch(() => {});
    return true;
  }

  private write(frame: Uint8Array): void {
    const stdin = this.child?.stdin;
    if (!stdin) return;
    this.writing = this.writing
      .then(() => stdin.write(frame))
      .catch(() => {
        this.inputClosed = true;
      });
  }

  private attach(child: PlatformExecutionProcess): void {
    this.child = child;
    let faulted = false;
    const fault = (): void => {
      faulted = true;
      this.terminate(false);
    };
    const reader = new ExecutionHostFrameReader(
      (message) => {
        if (!faulted) this.reportMessage(message);
      },
      (line) => this.diagnostics?.('stdout', line),
      fault,
      undefined,
      fault,
    );
    const stdout = pump(child.stdout, (bytes) => reader.push(bytes)).finally(
      () => reader.end(),
    );
    const stderr = pump(child.stderr, (bytes) =>
      this.diagnostics?.('stderr', bytes),
    );
    this.reportSpawn();
    const queued = this.queued.splice(0);
    if (!this.stopping) for (const frame of queued) this.write(frame);
    void Promise.allSettled([stdout, stderr])
      .then(() => child.outcome)
      .then((outcome) => {
        this.inputClosed = true;
        this.reportExit(exitCode(outcome));
      });
  }
}

export async function runExecutionProbe(
  services: PlatformExecutionProcessServices,
  cwd: string,
  request: ExecutionProbeRequest,
): Promise<ExecutionProbeResult> {
  let child: PlatformExecutionProcess;
  try {
    child = await services.start({
      executable: request.executable,
      args: request.args,
      cwd,
      environment: completeEnvironment(false, request.environment),
      stdin: 'ignore',
      stderr: 'discard',
    });
  } catch {
    return { ok: false, reason: 'not-started' };
  }
  let stopped: 'timeout' | 'too-large' | undefined;
  let stopping: Promise<void> = Promise.resolve();
  const stop = (reason: 'timeout' | 'too-large'): void => {
    if (stopped) return;
    stopped = reason;
    stopping = child.terminate({ mode: 'force' }).catch(() => undefined);
  };
  const timer = setTimeout(() => stop('timeout'), request.timeoutMs);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    await pump(child.stdout, (chunk) => {
      bytes += chunk.byteLength;
      if (bytes > request.maxOutputBytes) stop('too-large');
      else chunks.push(Buffer.from(chunk));
    });
    const outcome = await child.outcome;
    await stopping;
    if (stopped) return { ok: false, reason: stopped };
    if (outcome.kind !== 'exited' || outcome.code !== 0)
      return { ok: false, reason: 'failed' };
    return { ok: true, stdout: Buffer.concat(chunks).toString('utf8') };
  } finally {
    clearTimeout(timer);
  }
}

function hostCommand(
  options: OwnedProcessHostPortOptions,
  request: ExecutionHostLaunchRequest,
): { executable: string; args: string[] } {
  if (request.budget) {
    if (!options.shell)
      throw new Error('This execution host port cannot enforce a budget.');
    return {
      executable: options.shell.executable,
      args: [
        ...options.shell.args,
        ...executionHostShellArgs({
          entry: request.entry,
          budget: request.budget,
        }),
      ],
    };
  }
  if (
    options.nodeExecutable === undefined ||
    options.entryDirectory === undefined
  )
    throw new Error('This execution host port launches only budgeted hosts.');
  return {
    executable: options.nodeExecutable,
    args: [path.join(options.entryDirectory, request.entry)],
  };
}

export interface OwnedExecutionHostPort extends ExecutionHostPort {
  shutdown(): Promise<void>;
}

export function createOwnedProcessHostPort(
  options: OwnedProcessHostPortOptions,
): OwnedExecutionHostPort {
  const live = new Set<ExecutionHostProcess>();
  let closing = false;
  return {
    launch(request: ExecutionHostLaunchRequest): ExecutionHostProcess {
      if (closing) throw new Error('The execution host port is shut down.');
      if (!EXECUTION_HOST_ENTRY_PATTERN.test(request.entry))
        throw new Error('Unknown execution host entry.');
      const command = hostCommand(options, request);
      const started = options.services.start({
        ...command,
        cwd: options.cwd,
        environment: completeEnvironment(
          options.refuseCaseAmbiguousKeys === true,
          options.environment(),
          request.env,
          {
            [EXECUTION_HOST_CHANNEL_ENV]: EXECUTION_HOST_STDIO_CHANNEL,
          },
          request.budget ? { NODE_OPTIONS: undefined } : undefined,
        ),
        stdin: 'pipe',
        stderr: 'pipe',
        outputWindowBytes: OUTPUT_WINDOW_BYTES,
      });
      const host = new OwnedExecutionHost(started, options.diagnostics);
      live.add(host);
      host.once('exit', () => live.delete(host));
      return host;
    },
    probe: (request) =>
      runExecutionProbe(options.services, options.cwd, request),
    async shutdown(): Promise<void> {
      closing = true;
      await Promise.all(
        Array.from(live, (host) => {
          const exited = new Promise<void>((resolve) =>
            host.once('exit', () => resolve()),
          );
          if (!host.kill()) host.once('spawn', () => host.kill());
          return exited;
        }),
      );
    },
  };
}
