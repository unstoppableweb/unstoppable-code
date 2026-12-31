import type { ScriptProcessOutcome } from '../script/execution/process-runner';

const TIMEOUT_MS = 60_000;
const MAX_STDOUT_BYTES = 256 * 1024;

export type AutomationIfCommandResult =
  | { outcome: 'run'; stdout: string; stderr?: string }
  | { outcome: 'skip'; exitCode: number; stdout?: string; stderr?: string }
  | { outcome: 'error'; message: string; stdout?: string; stderr?: string };

export type AutomationIfCommandDecision =
  | { kind: 'run'; output: string }
  | { kind: 'skip'; message: string }
  | { kind: 'fail'; message: string };

export interface IfCommandProcessEnd {
  exitCode: number | null;
  output: string;
  failure: ScriptProcessOutcome['failure'];
}

export type RunIfCommandProcess = (args: {
  command: string;
  signal: AbortSignal;
  onData: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
}) => Promise<IfCommandProcessEnd>;

export function decideIfCommandGate(
  result: AutomationIfCommandResult,
): AutomationIfCommandDecision {
  switch (result.outcome) {
    case 'run':
      return { kind: 'run', output: result.stdout };
    case 'skip':
      return {
        kind: 'skip',
        message: `If Command exited ${result.exitCode}; action skipped.`,
      };
    case 'error':
      return { kind: 'fail', message: `If Command failed: ${result.message}` };
  }
}

export async function runAutomationIfCommand(args: {
  command: string;
  runProcess: RunIfCommandProcess;
  signal?: AbortSignal;
}): Promise<AutomationIfCommandResult> {
  const stop = new AbortController();
  let stdoutCapped = false;
  let totalBytes = 0;
  let stderrBytes = 0;
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const getCapturedStdout = (): string =>
    Buffer.concat(stdoutChunks).toString('utf8').trim();
  const getCapturedStderr = (): string =>
    Buffer.concat(stderrChunks).toString('utf8').trim();

  return await new Promise<AutomationIfCommandResult>((resolve) => {
    let settled = false;
    let abortListener: (() => void) | undefined;
    const finish = (result: AutomationIfCommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (args.signal && abortListener) {
        args.signal.removeEventListener('abort', abortListener);
      }
      resolve(result);
    };
    const finishEarly = (result: AutomationIfCommandResult): void => {
      finish(result);
      stop.abort();
    };

    const onData = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      if (settled) return;
      if (stream === 'stderr') {
        const remaining = MAX_STDOUT_BYTES - stderrBytes;
        if (remaining > 0) {
          const slice = chunk.subarray(0, remaining);
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        }
        return;
      }
      const remaining = MAX_STDOUT_BYTES - totalBytes;
      const slice =
        chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      totalBytes += slice.length;
      if (totalBytes >= MAX_STDOUT_BYTES) {
        stdoutCapped = true;
        finishEarly({
          outcome: 'run',
          stdout: getCapturedStdout(),
          stderr: getCapturedStderr(),
        });
      }
    };

    const timeoutTimer = setTimeout(() => {
      if (stdoutCapped) return;
      finishEarly({
        outcome: 'error',
        message: `If Command timed out after ${TIMEOUT_MS}ms.`,
        stdout: getCapturedStdout(),
        stderr: getCapturedStderr(),
      });
    }, TIMEOUT_MS);

    if (args.signal) {
      abortListener = (): void => {
        if (stdoutCapped) return;
        finishEarly({
          outcome: 'error',
          message: 'If Command aborted.',
          stdout: getCapturedStdout(),
          stderr: getCapturedStderr(),
        });
      };
      if (args.signal.aborted) {
        abortListener();
      } else {
        args.signal.addEventListener('abort', abortListener, { once: true });
      }
    }

    const running = args.runProcess({
      command: args.command,
      signal: stop.signal,
      onData,
    });
    running.then(
      (ended) => {
        if (ended.failure !== null) {
          finish({
            outcome: 'error',
            message: ended.output,
            stdout: getCapturedStdout(),
            stderr: getCapturedStderr(),
          });
          return;
        }
        const stdout = getCapturedStdout();
        if (ended.exitCode === 0) {
          finish({ outcome: 'run', stdout, stderr: getCapturedStderr() });
        } else {
          finish({
            outcome: 'skip',
            exitCode: ended.exitCode ?? 1,
            stdout,
            stderr: getCapturedStderr(),
          });
        }
      },
      (error: unknown) => {
        finish({
          outcome: 'error',
          message: String(error),
          stdout: getCapturedStdout(),
          stderr: getCapturedStderr(),
        });
      },
    );
  });
}
