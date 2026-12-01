import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { clientFlagUnconfiguredValue, variation } from './server';

const CANOPY_SHARED_CUSTOM_AGENTS_FLAG =
  CLIENT_FEATURE_FLAGS.canopySharedCustomAgents;
const AGENTS_CRUD_CAPABILITY = 'agents-crud-v1';

function warnFeatureFlagAgentsContext(error: unknown): void {
  loggerFor('feature-flags').warn('Agents feature flag context failed', {
    error,
  });
}

export async function isCanopySharedCustomAgentsEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    return await variation(
      CANOPY_SHARED_CUSTOM_AGENTS_FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    warnFeatureFlagAgentsContext(error);
    return clientFlagUnconfiguredValue(CANOPY_SHARED_CUSTOM_AGENTS_FLAG.key);
  }
}

export async function isCanopySharedCustomAgentsEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  return variation(
    CANOPY_SHARED_CUSTOM_AGENTS_FLAG.key,
    buildApiUserFeatureFlagContext(user),
  );
}

export async function isCanopySharedCustomAgentsEnabledForAnonymous(): Promise<boolean> {
  try {
    return await variation(CANOPY_SHARED_CUSTOM_AGENTS_FLAG.key, {
      kind: 'user',
      key: 'anonymous-agent-public-share',
      anonymous: true,
    });
  } catch (error) {
    warnFeatureFlagAgentsContext(error);
    return false;
  }
}

export function applyCanopySharedCustomAgentsCapability(
  capabilities: readonly string[],
  enabled: boolean,
): string[] {
  return enabled
    ? [...capabilities]
    : capabilities.filter(
        (capability) => capability !== AGENTS_CRUD_CAPABILITY,
      );
}
