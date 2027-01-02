import { brandEnvName } from '@canopy/execution-engine/brand/env';
import type { TerminalBrowserTokens } from './token';

export const TERMINAL_BROWSER_TOKEN_ENV_VAR = brandEnvName(
  'TERMINAL_BROWSER_TOKEN',
);

interface ReadyShim {
  readonly path: string;
  readonly tokens: TerminalBrowserTokens;
}

let shim: ReadyShim | null = null;

export function setTerminalBrowserShim(next: ReadyShim | null): void {
  shim = next;
}

export function terminalBrowserShellEnvironment(
  projectId: string,
  worktreeId: string,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (shim === null) return {};
  if (typeof environment.BROWSER === 'string') return {};
  return {
    BROWSER: shim.path,
    [TERMINAL_BROWSER_TOKEN_ENV_VAR]: shim.tokens.mint({
      projectId,
      worktreeId,
    }),
  };
}
