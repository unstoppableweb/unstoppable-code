import { buildDelegationCursorEnvironment } from '@canopy/desktop-shared/node/delegation/environment';
import { withoutStepStartupInjection } from '@canopy/desktop-shared/node/provider-process/step-environment';
import { getEnhancedEnv } from '../pipelines/config-paths';

const HOME_KEYS = new Set([
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
]);

export function copilotLaunchEnvironment(options: {
  workspaceId?: string;
  executionKind?: 'agent' | 'pipeline';
  restrictedEnvironment?: boolean;
  environment?: Record<string, string>;
}): Record<string, string | undefined> {
  const baseEnvironment = getEnhancedEnv({
    includeCanopySecrets: false,
    environment: options.workspaceId
      ? {
          runtime: options.executionKind ?? 'agent',
          workspaceId: options.workspaceId,
        }
      : false,
  });
  return {
    ...(options.restrictedEnvironment
      ? buildDelegationCursorEnvironment(baseEnvironment)
      : baseEnvironment),
    ...Object.fromEntries(
      Object.entries(
        withoutStepStartupInjection(options.environment ?? {}),
      ).filter(([key]) => !HOME_KEYS.has(key.toUpperCase())),
    ),
  };
}
