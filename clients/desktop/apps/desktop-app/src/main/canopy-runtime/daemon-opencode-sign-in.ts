import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { pickOpenCodeSignInVariables } from '@canopy/core-runtime/node/agent/host-requests';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';

export function openCodeSignInForDaemon(
  names: readonly string[] = [],
): Record<string, string> {
  return pickOpenCodeSignInVariables(
    getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
    names,
    BRAND.environment.prefixes,
    hostOperatingSystem() === 'win32',
  );
}
