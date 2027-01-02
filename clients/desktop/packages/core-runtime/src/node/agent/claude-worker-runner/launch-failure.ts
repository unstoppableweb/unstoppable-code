import { ClaudeWorkerLaunchRefusedError } from '../claude-worker-launch/types';
import type { ClaudeWorkerTerminalExit } from './spawn-lifecycle';

export type ClaudeWorkerLaunchStep =
  | 'settings and sign-in check'
  | 'first folder check'
  | 'tool server start'
  | 'runtime folder'
  | 'scratch folder'
  | 'folder trust'
  | 'approval session'
  | 'tool route'
  | 'network settings'
  | 'program lookup'
  | 'launch build'
  | 'launch files'
  | 'sign-in guard'
  | 'second folder check'
  | 'command size check'
  | 'process start'
  | 'owner check'
  | 'session start';

const ERROR_NAME = /^[A-Za-z0-9]{0,60}(?:Error|Exception)$/;
const ERROR_CODE = /^(?:E[A-Z0-9_]{1,63}|[A-Za-z][A-Za-z_.]{0,63})$/;
const EXIT_SIGNAL = /^[A-Za-z0-9-]{1,32}$/;

const PROGRAM_LOOKUP_ERROR = 'ClaudeWorkerLaunchBinaryError';
const PROGRAM_LOOKUP_TEXTS = [
  /^Bundled (?:claude|rg|rtk) binary is unavailable for Claude worker launch\.$/,
  /^Packaged builds cannot override bundled (?:claude|rg|rtk) binary\.$/,
  /^Configured (?:claude|rg|rtk|nodeExecutablePath|gitBashPath) override is missing or invalid\.$/,
];

function fixedMessageOf(error: Error): string | undefined {
  const { message, name } = error;
  if (error instanceof ClaudeWorkerLaunchRefusedError) return message;
  return name === PROGRAM_LOOKUP_ERROR &&
    PROGRAM_LOOKUP_TEXTS.some((text) => text.test(message))
    ? message
    : undefined;
}

export function describeLaunchError(error: unknown): string {
  try {
    if (!(error instanceof Error)) return 'unknown error';
    const name = ERROR_NAME.test(error.name) ? error.name : 'unknown error';
    const code: unknown = Reflect.get(error, 'code');
    const label =
      typeof code === 'string' && ERROR_CODE.test(code)
        ? `${name} (${code})`
        : name;
    const message = fixedMessageOf(error);
    return message === undefined ? label : `${label}: ${message}`;
  } catch {
    return 'unknown error';
  }
}

export function describeLaunchExit(exit: ClaudeWorkerTerminalExit): string {
  const signal =
    exit.signal === null
      ? 'none'
      : EXIT_SIGNAL.test(exit.signal)
        ? exit.signal
        : 'unknown';
  return `the process ended before its session started (exit code ${exit.exitCode ?? 'none'}, signal ${signal})`;
}

export function describeStartupTimeout(
  timeoutMs: number,
  reached: ClaudeWorkerLaunchStep,
): string {
  const cause = `no SessionStart arrived within ${timeoutMs / 1_000} seconds`;
  return reached === 'session start'
    ? cause
    : `${cause}; the launch was still at step "${reached}"`;
}

export function claudeWorkerLaunchFailureLine(failure: {
  readonly workerId: string;
  readonly kind: string;
  readonly step: ClaudeWorkerLaunchStep;
  readonly cause: string;
}): string {
  return `Claude worker ${failure.workerId} (${failure.kind}) failed to start at step "${failure.step}": ${failure.cause}`;
}
