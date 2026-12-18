import { homedir } from 'node:os';
import { brandEnvName, getBrandEnv } from '@canopy/execution-engine/brand/env';
import {
  resolveClaudeConfigDir,
  resolveCodexHome,
  resolveExplicitCodexHome,
} from '@canopy/core-runtime/node/external-projects/provider-paths';
import type { InheritedCursorRoots } from './inherited-capabilities';

/**
 * `<BRAND>_CURSOR_USER_HOME` relocates the `.cursor`, `.agents`, and `.grok`
 * roots a Cursor chat inherits skills from; they have no vendor relocation
 * variable of their own. The Electron test harness sets it so a suite never
 * reads the developer's real skills. A packaged build never sets it.
 */
export const CURSOR_USER_HOME_ENV_SUFFIX = 'CURSOR_USER_HOME';

/**
 * Where a Cursor chat looks for the user's own skills and commands. Claude
 * and Codex roots follow the same relocation variables the rest of the app
 * honors, so a relocated store is read from one place everywhere.
 */
export function resolveInheritedCursorRoots(
  env: Readonly<Record<string, string | undefined>> = process.env,
): InheritedCursorRoots {
  return {
    userHome: getBrandEnv(env, CURSOR_USER_HOME_ENV_SUFFIX) ?? homedir(),
    claudeConfigDir: resolveClaudeConfigDir(env),
    codexHome: resolveCodexHome(env),
  };
}

/** The provider folders a desktop launches its daemon with (CAN-9909). */
export interface InheritedProviderHomes {
  readonly home?: string;
  readonly codexHome?: string;
  readonly cursorUserHome: { readonly name: string; readonly value: string };
}

/**
 * The daemon's launch environment is the single authority for the provider
 * folders it reads, so the desktop launches it with the HOME, Codex home and
 * Cursor home main resolves here, with the same helpers its own chat
 * discovery uses. On Windows the daemon otherwise gets no HOME, so a Codex
 * home main derives from HOME would differ from the daemon's; with HOME
 * forwarded, both derive it alike. Only forward the Codex home variable
 * when explicitly set so Codex (which ignores HOME on Windows) and other
 * daemon readers keep their own defaults.
 */
export function resolveInheritedProviderHomes(
  env: Readonly<Record<string, string | undefined>> = process.env,
): InheritedProviderHomes {
  const roots = resolveInheritedCursorRoots(env);
  const codexHome = resolveExplicitCodexHome(env);
  return {
    ...(env.HOME ? { home: env.HOME } : {}),
    ...(codexHome ? { codexHome } : {}),
    cursorUserHome: {
      name: brandEnvName(CURSOR_USER_HOME_ENV_SUFFIX),
      value: roots.userHome,
    },
  };
}
