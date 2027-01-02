import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { absorbClosedStderr } from './stderr-closure';
import { listenForStopSignals, type StopSignalHost } from './stop-signals';

export const EXIT_RECORD_FLAG = '--exit-record';

export interface RecordedExit {
  readonly failure: string;
  code(): number;
}

export interface DaemonExitRecord {
  record(code: number, refusal: boolean): RecordedExit;
}

export interface ExitRecordProcess extends StopSignalHost {
  readonly pid: number;
  readonly stderr: Parameters<typeof absorbClosedStderr>[0] & {
    write(text: string): unknown;
  };
  exitCode?: number | string | null | undefined;
  on(event: 'exit', listener: (code: number) => void): unknown;
  on(...args: Parameters<StopSignalHost['on']>): unknown;
}

function failureMessage(action: string, error: unknown): string {
  const reason =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'unknown error';
  return `Could not ${action} the exit record: ${reason}.\n`;
}

function argumentValue(
  argv: readonly string[],
  flag: string,
): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

function exitRecordPath(argv: readonly string[]): string | undefined {
  if (argumentValue(argv, '--lifetime') !== 'service') return undefined;
  const path = argumentValue(argv, EXIT_RECORD_FLAG);
  return path !== undefined && isAbsolute(path) ? path : undefined;
}

function writeRecord(path: string, pid: number, code: number): void {
  const staged = `${path}.${pid}.tmp`;
  try {
    writeFileSync(staged, `${JSON.stringify({ code })}\n`, { mode: 0o600 });
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

export function openDaemonExitRecord(
  argv: readonly string[],
  host: ExitRecordProcess,
): DaemonExitRecord | undefined {
  const path = exitRecordPath(argv);
  if (path === undefined) return undefined;
  absorbClosedStderr(host.stderr, hostOperatingSystem() ?? '');
  const { signal: stopRequested } = listenForStopSignals(host);
  let ended: RecordedExit | undefined;
  const record = (code: number, refusal: boolean): RecordedExit => {
    let failure = '';
    try {
      writeRecord(path, host.pid, code);
    } catch (error) {
      failure = failureMessage('write', error);
    }
    ended = {
      failure,
      code: (): number =>
        failure === '' && (refusal || stopRequested.aborted) ? 0 : code,
    };
    return ended;
  };
  host.on('exit', (code) => {
    if (!ended) {
      const { failure } = record(code === 0 ? 1 : code, false);
      if (failure !== '') host.stderr.write(failure);
    }
    host.exitCode = ended?.code() ?? code;
  });
  try {
    rmSync(path, { force: true });
  } catch (error) {
    host.stderr.write(failureMessage('clear', error));
  }
  return { record };
}
