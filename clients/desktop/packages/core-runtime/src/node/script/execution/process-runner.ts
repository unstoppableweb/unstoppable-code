import type { ScriptOutputMask } from './output-masking';
import type {
  ActiveScriptRun,
  ScriptProcessResult,
  ScriptRunRegistry,
  ScriptRunTracking,
} from './run-registry';
import {
  buildScriptShellCommand,
  type ScriptCommandShell,
  type ScriptShellCommand,
  type ScriptShellHost,
} from './shell-command';

export const FORCE_KILL_DELAY_MS = 5_000;
export const MAX_SCRIPT_OUTPUT_BYTES = 256 * 1024;

const EMIT_FLUSH_INTERVAL_MS = 250;

const EMIT_FLUSH_LINE_THRESHOLD = 120;

export interface ScriptChildProcess {
  readonly pid: number | undefined;
  readonly stdout: ScriptChildOutput | null;
  readonly stderr: ScriptChildOutput | null;
  onError(listener: (error: Error) => void): void;
  onClose(listener: (code: number | null) => void): void;
  killGroup(signal: NodeJS.Signals): void;
  forced?(): Promise<void>;
  onPid?(listener: (pid: number) => void): void;
}

export interface ScriptChildOutput {
  onData(listener: (chunk: Buffer) => void): void;
  destroy(): void;
}

export interface ScriptSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv | undefined;
  detached: boolean;
}

export interface ScriptProcessHost extends ScriptShellHost {
  spawn(
    command: string,
    args: string[],
    options: ScriptSpawnOptions,
  ): ScriptChildProcess;
  prepareLaunch(
    command: string,
    args: string[],
    background: boolean,
  ): { command: string; args: string[] };
  lowerPriority(pid: number): void;
  drainOwnedProcess(pid: number, isOwned: () => boolean): Promise<void>;
  assertStartAllowed?(projectId: string, worktreeId: string): void;
  registerProcess?(
    pid: number,
    tracking: ScriptRunTracking,
  ): { unregister(): void } | undefined;
}

export interface RunScriptProcessOptions {
  script: string;
  cwd: string;
  shell?: ScriptCommandShell;
  shellStartup?: 'interactive' | 'login';
  timeoutMs?: number | null;
  onChunk?: (lines: string[]) => void;
  maxLineLength?: number;
  onData?: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
  mask?: ScriptOutputMask;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  tracking?: ScriptRunTracking;
  backgroundPriority?: boolean;
  onProcessStarted?: () => void;
  onProcessPid?: (pid: number) => void;
}

export interface ScriptProcessOutcome extends ScriptProcessResult {
  outputBytes: number;
  outputTruncated: boolean;
  failure: 'shell-unavailable' | 'spawn-failed' | null;
}

export function runScriptProcess(
  host: ScriptProcessHost,
  registry: ScriptRunRegistry,
  options: RunScriptProcessOptions,
): Promise<ScriptProcessOutcome> {
  if (options.tracking) {
    host.assertStartAllowed?.(
      options.tracking.projectId,
      options.tracking.worktreeId,
    );
  }
  const startTime = Date.now();

  return new Promise((resolve) => {
    const exit: { resolve: (result: ScriptProcessResult) => void } = {
      resolve: (): void => undefined,
    };
    const waitForExit = new Promise<ScriptProcessResult>((resolveDone) => {
      exit.resolve = resolveDone;
    });
    let settled = false;
    let stoppedManually = false;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const lineBuffers = { stdout: '', stderr: '' };
    const cutLines: Record<'stdout' | 'stderr', string | null> = {
      stdout: null,
      stderr: null,
    };
    let pendingLines: string[] = [];
    let flushTimer: NodeJS.Timeout | undefined;

    const flushPendingLines = (): void => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (pendingLines.length > 0 && options.onChunk) {
        options.onChunk(pendingLines);
        pendingLines = [];
      }
    };

    const flushBufferedOutput = (): void => {
      for (const stream of ['stdout', 'stderr'] as const) {
        const rest = cutLines[stream] ?? lineBuffers[stream];
        if (options.onChunk && rest.length > 0) pendingLines.push(rest);
        cutLines[stream] = null;
        lineBuffers[stream] = '';
      }
      flushPendingLines();
    };

    const failBeforeProcessStart = (
      error: unknown,
      failure: ScriptProcessOutcome['failure'],
    ): void => {
      const output = options.mask?.text(String(error)) ?? String(error);
      options.onChunk?.(output.split('\n'));
      const response = {
        success: false,
        exitCode: 1,
        output,
        timedOut: false,
        durationMs: Date.now() - startTime,
      };
      exit.resolve(response);
      resolve({
        ...response,
        outputBytes: Buffer.byteLength(output, 'utf8'),
        outputTruncated: false,
        failure,
      });
    };

    let shell: ScriptShellCommand;
    try {
      shell = buildScriptShellCommand(host, options.script, options.shell, {
        interactive: options.shellStartup !== 'login',
        environment: options.env,
      });
    } catch (error) {
      failBeforeProcessStart(error, 'shell-unavailable');
      return;
    }

    const platform = host.platform();
    let child: ScriptChildProcess;
    try {
      const launch = host.prepareLaunch(
        shell.command,
        shell.args,
        options.backgroundPriority === true,
      );
      child = host.spawn(launch.command, launch.args, {
        cwd: options.cwd,
        env: options.env,
        detached: platform !== 'win32',
      });
    } catch (error) {
      shell.cleanup?.();
      failBeforeProcessStart(error, 'spawn-failed');
      return;
    }
    const startedPid = child.pid;
    if (
      options.backgroundPriority &&
      platform !== 'darwin' &&
      typeof startedPid === 'number'
    ) {
      host.lowerPriority(startedPid);
    }
    let resourceHandle: { unregister(): void } | undefined;
    const tracking = options.tracking;
    const spawnedPid = child.pid;
    if (tracking?.script && typeof spawnedPid === 'number') {
      resourceHandle = host.registerProcess?.(spawnedPid, tracking);
    }
    const collectChunk = (chunk: Buffer): void => {
      if (totalBytes >= MAX_SCRIPT_OUTPUT_BYTES) return;
      const remaining = MAX_SCRIPT_OUTPUT_BYTES - totalBytes;
      const slice =
        chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      totalBytes += slice.length;
    };

    const emitLines = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      if (!options.onChunk) return;
      const parts = (lineBuffers[stream] + chunk.toString('utf8')).split(
        /\r?\n/,
      );
      let partial = parts.pop() ?? '';
      const cutLine = cutLines[stream];
      if (cutLine !== null && parts.length > 0) {
        parts[0] = cutLine;
        cutLines[stream] = null;
      }
      const { maxLineLength } = options;
      if (
        cutLines[stream] === null &&
        maxLineLength !== undefined &&
        partial.length > maxLineLength
      ) {
        cutLines[stream] = partial.slice(0, maxLineLength);
        partial = '';
      } else if (cutLines[stream] !== null) {
        partial = partial.endsWith('\r') ? '\r' : '';
      }
      lineBuffers[stream] = partial;
      if (parts.length === 0) return;

      pendingLines.push(...parts);

      if (pendingLines.length >= EMIT_FLUSH_LINE_THRESHOLD) {
        flushPendingLines();
        return;
      }

      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          setImmediate(flushPendingLines);
        }, EMIT_FLUSH_INTERVAL_MS);
      }
    };

    const { mask } = options;
    const masked = mask && { stdout: mask.stream(), stderr: mask.stream() };
    const takeOutput = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      if (chunk.length === 0) return;
      collectChunk(chunk);
      options.onData?.(chunk, stream);
      emitLines(chunk, stream);
    };
    const handleData =
      (stream: 'stdout' | 'stderr') =>
      (chunk: Buffer): void =>
        takeOutput(masked ? masked[stream].write(chunk) : chunk, stream);

    let aborted = false;
    let abortListener: (() => void) | undefined;
    const finalize = (exitCode: number | null, failure?: string): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (flushTimer) clearTimeout(flushTimer);
      registry.delete(activeScript);
      resourceHandle?.unregister();
      resourceHandle = undefined;
      shell.cleanup?.();
      if (options.signal && abortListener) {
        options.signal.removeEventListener('abort', abortListener);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();

      if (masked)
        for (const stream of ['stdout', 'stderr'] as const)
          takeOutput(masked[stream].end(exitCode !== 0), stream);
      flushBufferedOutput();

      const error = failure && (mask?.text(failure) ?? failure);
      let output = Buffer.concat(chunks).toString('utf8');
      const truncated = totalBytes >= MAX_SCRIPT_OUTPUT_BYTES;
      const finalLines: string[] = [];
      if (truncated) {
        output += '\n[output truncated]';
        finalLines.push('[output truncated]');
      }
      if (error) {
        output += (output ? '\n' : '') + error;
        finalLines.push(...error.split('\n'));
      }
      if (finalLines.length > 0 && options.onChunk) {
        options.onChunk(finalLines);
      }

      const response = {
        success:
          !timedOut && !aborted && !stoppedManually && exitCode === 0 && !error,
        exitCode: stoppedManually || aborted ? null : exitCode,
        output,
        timedOut,
        durationMs: Date.now() - startTime,
      };

      exit.resolve(response);
      resolve({
        ...response,
        outputBytes: totalBytes,
        outputTruncated: truncated,
        failure: error && totalBytes === 0 ? 'spawn-failed' : null,
      });
    };

    const stop = (reason: 'manual' | 'abort' | 'timeout' = 'manual'): void => {
      if (settled) return;
      if (reason !== 'timeout') {
        stoppedManually = true;
      }
      child.killGroup('SIGTERM');
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          child.killGroup('SIGKILL');
          finalize(null);
        }, FORCE_KILL_DELAY_MS);
      }
    };
    const activeScript: ActiveScriptRun = {
      stop,
      drain: async () => {
        stoppedManually = true;
        const ownedPid = child.pid;
        if (ownedPid === undefined && !settled) {
          child.killGroup('SIGKILL');
          await waitForExit;
          await child.forced?.();
          return;
        }
        if (ownedPid !== undefined) {
          await host.drainOwnedProcess(
            ownedPid,
            () => registry.has(activeScript) && child.pid === ownedPid,
          );
        }
        finalize(null);
        await waitForExit;
      },
      waitForExit,
      tracking: options.tracking,
    };
    registry.add(activeScript);
    options.onProcessStarted?.();
    if (options.onProcessPid) {
      if (typeof child.pid === 'number') options.onProcessPid(child.pid);
      else child.onPid?.(options.onProcessPid);
    }

    if (options.signal) {
      abortListener = (): void => {
        aborted = true;
        stop('abort');
      };
      if (options.signal.aborted) {
        abortListener();
      } else {
        options.signal.addEventListener('abort', abortListener, { once: true });
      }
    }

    const timeoutTimer =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            stop('timeout');
          }, options.timeoutMs)
        : undefined;

    child.stdout?.onData(handleData('stdout'));
    child.stderr?.onData(handleData('stderr'));

    child.onError((err) => {
      finalize(1, String(err));
    });

    child.onClose((code) => {
      finalize(code);
    });
  });
}
