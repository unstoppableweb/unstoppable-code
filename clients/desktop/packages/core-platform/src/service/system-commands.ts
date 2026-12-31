import { execFile } from 'node:child_process';

export interface ServiceCommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ServiceCommandOptions {
  readonly timeoutMs?: number;
  readonly environment?: Readonly<Record<string, string>>;
}

export type ServiceCommandRunner = (
  command: string,
  args: readonly string[],
  options?: ServiceCommandOptions,
) => Promise<ServiceCommandResult>;

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export const runServiceSystemCommand: ServiceCommandRunner = (
  command,
  args,
  options,
) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        encoding: 'utf8',
        timeout: Math.max(
          1,
          Math.min(
            COMMAND_TIMEOUT_MS,
            options?.timeoutMs ?? COMMAND_TIMEOUT_MS,
          ),
        ),
        maxBuffer: MAX_OUTPUT_BYTES,
        env: { ...process.env, ...options?.environment },
      },
      (error, stdout, stderr) => {
        const code: unknown = error === null ? 0 : Reflect.get(error, 'code');
        resolve({
          code: typeof code === 'number' ? code : null,
          stdout,
          stderr,
        });
      },
    );
  });
