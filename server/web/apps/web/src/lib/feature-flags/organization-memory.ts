import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';
import { serverOnlyVariation } from './server';

const ORGANIZATION_MEMORY_FLAG =
  SERVER_ONLY_FEATURE_FLAGS.organizationMemoryEnabled;

export function organizationMemoryFeatureFlagContext(
  organizationExternalId: string,
) {
  return {
    kind: 'organization',
    key: organizationExternalId,
  } as const;
}

export async function isOrganizationMemoryEnabled(
  organizationExternalId: string,
): Promise<boolean> {
  return serverOnlyVariation(
    ORGANIZATION_MEMORY_FLAG.key,
    organizationMemoryFeatureFlagContext(organizationExternalId),
  );
}
