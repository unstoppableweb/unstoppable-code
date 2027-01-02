import { execFile } from 'node:child_process';

export type LoginShellProbe = (request: {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
}) => Promise<string | undefined>;

export const execFileLoginShellProbe: LoginShellProbe = (request) =>
  new Promise((resolve) => {
    const child = execFile(
      request.file,
      [...request.args],
      {
        encoding: 'utf8',
        env: request.env,
        timeout: request.timeoutMs,
        maxBuffer: request.maxBuffer,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
    child.unref?.();
  });
