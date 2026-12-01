export interface SandboxPtyDimensions {
  readonly cols: number;
  readonly rows: number;
}
export const SANDBOX_PTY_DEFAULT_COMMAND = '/bin/bash';
export const SANDBOX_PTY_DEFAULT_ARGS: readonly string[] = ['-l'];
export const SANDBOX_PTY_DEFAULT_ENV: Readonly<Record<string, string>> = {
  TERM: 'xterm-256color',
};
export function buildSandboxPtyStartFrame(input: {
  readonly cwd: string;
  readonly dimensions: SandboxPtyDimensions;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}): string {
  return JSON.stringify({
    type: 'start',
    command: input.command ?? SANDBOX_PTY_DEFAULT_COMMAND,
    args: input.args ?? SANDBOX_PTY_DEFAULT_ARGS,
    env: Object.entries({ ...SANDBOX_PTY_DEFAULT_ENV, ...input.env }).map(
      ([key, value]) => `${key}=${value}`,
    ),
    cwd: input.cwd,
    ...input.dimensions,
  });
}
export function buildSandboxPtyResizeFrame(
  dimensions: SandboxPtyDimensions,
): string {
  return JSON.stringify({ type: 'resize', ...dimensions });
}
export function parseSandboxPtyExitFrame(text: string): number | null {
  try {
    const value: unknown = JSON.parse(text.trim());
    if (
      typeof value !== 'object' ||
      value === null ||
      !('type' in value) ||
      value.type !== 'exit'
    )
      return null;
    // Vercel omits the code field on a successful shell exit.
    if (!('code' in value)) return 0;
    return typeof value.code === 'number' && Number.isInteger(value.code)
      ? value.code
      : null;
  } catch {
    return null;
  }
}
