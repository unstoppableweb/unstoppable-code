import { homedir } from 'node:os';
import { brandEnvName, getBrandEnv } from '@canopy/execution-engine/brand/env';
import {
  resolveClaudeConfigDir,
  resolveCodexHome,
  resolveExplicitCodexHome,
} from '@canopy/core-runtime/node/external-projects/provider-paths';
import type { InheritedCursorRoots } from './inherited-capabilities';

export const CURSOR_USER_HOME_ENV_SUFFIX = 'CURSOR_USER_HOME';

export function resolveInheritedCursorRoots(
  env: Readonly<Record<string, string | undefined>> = process.env,
): InheritedCursorRoots {
  return {
    userHome: getBrandEnv(env, CURSOR_USER_HOME_ENV_SUFFIX) ?? homedir(),
    claudeConfigDir: resolveClaudeConfigDir(env),
    codexHome: resolveCodexHome(env),
  };
}

export interface InheritedProviderHomes {
  readonly home?: string;
  readonly codexHome?: string;
  readonly cursorUserHome: { readonly name: string; readonly value: string };
}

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
