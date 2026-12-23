import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { withGitRequestContextEnv } from '@canopy/desktop-shared/node/git-request-context';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  CanopyHostExecutionSchema,
  type CanopyHostExecution,
} from '@canopy/protocol/canopy-core';

/**
 * Operation families whose daemon-served Git runs with an environment
 * Electron forwards per request (CAN-5496). A push's
 * token comes from the daemon vault (CAN-4415), never from here.
 */
export type DaemonGitEnvironmentFamily =
  | 'repository-read'
  | 'branch-list'
  | 'repository-write';

/**
 * What the daemon's push refuses as forwarded credential authority (K10):
 * tokens, askpass helpers and Git config injected through the environment.
 * The write family drops them, so a variable Electron happened to inherit
 * never fails a routed push.
 */
function carriesCredentialAuthority(key: string): boolean {
  const name = key.toUpperCase();
  return (
    name === 'GH_TOKEN' ||
    name === 'GITHUB_TOKEN' ||
    name.includes('ASKPASS') ||
    name.startsWith('GIT_CONFIG')
  );
}

/**
 * Fixed text: never names a variable or value. It classifies itself
 * (CAN-10730), so every daemon Git route that refuses with it presents one app
 * error with fixed copy instead of `app.unexpected`.
 */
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

/** Git Credential Manager's values that turn its prompts off. */
const GCM_PROMPTS_OFF = new Set(['never', 'false', '0', 'no']);

/**
 * The `_execution` input for one daemon-served Git request of `family`.
 * Build it inside the request's async context, once per request, and pass it
 * straight to the client call option: never cache, persist or log it.
 * Entries a child environment cannot hold (Windows drive-cwd keys such as
 * `=C:`) are dropped; Git's terminal prompt is always off. A Windows write
 * (CAN-9905) asks the daemon to let Git Credential Manager show its own
 * sign-in (`GCM_INTERACTIVE=auto`), as main's in-process Git does, unless
 * the user turned GCM's prompts off; everything else is non-interactive.
 */
export function daemonGitRequestExecution(
  family: DaemonGitEnvironmentFamily,
  platform: PlatformOperatingSystem = hostPlatformOperatingSystem(),
): CanopyHostExecution {
  const childEnvironment: Record<string, string> = {};
  const signIn = family === 'repository-write' && platform === 'win32';
  let promptsOff = false;
  // Other reads still need their inherited Git configuration (e.g. URL rewrites).
  const dropAuthority =
    family === 'repository-write' ||
    (family === 'branch-list' && platform === 'win32');
  const environment = withGitRequestContextEnv(
    getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
  );
  for (const [key, value] of Object.entries(environment)) {
    if (typeof value !== 'string') continue;
    const name = key.toUpperCase();
    // Only the switches set below reach the daemon, in one spelling.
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
