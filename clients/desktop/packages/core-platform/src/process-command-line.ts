import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { hostPlatformOperatingSystem } from './platform-services';

export function processCommandLine(
  pid: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const os = hostPlatformOperatingSystem();
  if (os === 'linux') {
    return readFile(`/proc/${String(pid)}/cmdline`, 'utf8').then(
      (raw) => raw.split('\0').join(' '),
      () => null,
    );
  }
  if (os === 'darwin') {
    return new Promise((resolve) => {
      let output: string | null | undefined;
      let closed = false;
      const settle = (): void => {
        if (output !== undefined && closed) resolve(output);
      };
      execFile(
        '/bin/ps',
        ['-p', String(pid), '-o', 'command='],
        { timeout: 2_000, signal },
        (error, stdout) => {
          output = error ? null : stdout;
          settle();
        },
      ).once('close', () => {
        closed = true;
        settle();
      });
    });
  }
  return Promise.resolve(null);
}
