import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { withGitRequestContextEnv } from '@canopy/desktop-shared/node/git-request-context';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  CanopyHostExecutionSchema,
  type CanopyHostExecution,
} from '@canopy/protocol/canopy-core';

export type DaemonGitEnvironmentFamily =
  | 'repository-read'
  | 'branch-list'
  | 'repository-write';

function carriesCredentialAuthority(key: string): boolean {
  const name = key.toUpperCase();
  return (
    name === 'GH_TOKEN' ||
    name === 'GITHUB_TOKEN' ||
    name.includes('ASKPASS') ||
    name.startsWith('GIT_CONFIG')
  );
}

export class DaemonGitEnvironmentError extends Error {
  static readonly appErrorCode = 'external.git_environment_too_large';

  constructor() {
    super('The Git environment exceeds the host execution limits.');
    this.name = 'DaemonGitEnvironmentError';
    classifyError(this, DaemonGitEnvironmentError.appErrorCode);
  }
}

function holdable(key: string, value: string): boolean {
  return (
    key !== '' &&
    !key.includes('=') &&
    !key.includes('\0') &&
    !value.includes('\0')
  );
}

const GCM_PROMPTS_OFF = new Set(['never', 'false', '0', 'no']);

export function daemonGitRequestExecution(
  family: DaemonGitEnvironmentFamily,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): CanopyHostExecution {
  const childEnvironment: Record<string, string> = {};
  const signIn = family === 'repository-write' && platform === 'win32';
  let promptsOff = false;
  const dropAuthority =
    family === 'repository-write' ||
    (family === 'branch-list' && platform === 'win32');
  const environment = withGitRequestContextEnv(
    getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
  );
  for (const [key, value] of Object.entries(environment)) {
    if (typeof value !== 'string') continue;
    const name = key.toUpperCase();
    if (name === 'GCM_INTERACTIVE' || name === 'GIT_TERMINAL_PROMPT') {
      if (signIn && name === 'GCM_INTERACTIVE')
        promptsOff ||= GCM_PROMPTS_OFF.has(value.trim().toLowerCase());
      continue;
    }
    if (
      holdable(key, value) &&
      !(dropAuthority && carriesCredentialAuthority(key))
    )
      childEnvironment[key] = value;
  }
  childEnvironment.GIT_TERMINAL_PROMPT = '0';
  childEnvironment.GCM_INTERACTIVE = signIn && !promptsOff ? 'auto' : 'never';
  const parsed = CanopyHostExecutionSchema.safeParse({ childEnvironment });
  if (!parsed.success) throw new DaemonGitEnvironmentError();
  return parsed.data;
}
