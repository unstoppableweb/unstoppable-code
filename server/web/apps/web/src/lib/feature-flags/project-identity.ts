import { PROJECT_IDENTITY_CAPABILITY } from '@canopy/protocol/project-identity';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { buildApiUserFeatureFlagContext } from './context';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

export async function isProjectIdentityEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  return serverOnlyVariation(
    SERVER_ONLY_FEATURE_FLAGS.memorySyncEnabled.key,
    buildApiUserFeatureFlagContext(user),
  );
}

export function applyProjectIdentityCapability(
  capabilities: readonly string[],
  enabled: boolean,
): string[] {
  const others = capabilities.filter(
    (capability) => capability !== PROJECT_IDENTITY_CAPABILITY,
  );
  return enabled ? [...others, PROJECT_IDENTITY_CAPABILITY] : others;
}
