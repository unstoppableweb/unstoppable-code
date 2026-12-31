import { app as electronApp } from 'electron';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { buildFeatureFlagTargetingContext } from '@canopy/core-runtime/feature-flag';
import type { FeatureFlagTargetingContext } from '@canopy/protocol/canopy-core';
import { getStableAnonymousKey } from '../lib/anonymous-id';
import { getEffectiveUsageDataPolicy } from '../lib/usage-data-policy';
import {
  readCanopyServerTargetingInfo,
  readClaudeTargetingInfo,
  readCodexTargetingInfo,
  readGitHubTargetingInfo,
} from './account-targeting';

export { getStableAnonymousKey };

let lastBuiltFeatureFlagIdentity: boolean | null = null;

export function getLastBuiltFeatureFlagIdentity(): boolean | null {
  return lastBuiltFeatureFlagIdentity;
}

export async function buildDesktopFeatureFlagTargeting(): Promise<{
  context: FeatureFlagTargetingContext;
  custodyAccountId: string | null;
  custodyGuest?: boolean;
}> {
  const [anonymousKey, github, claude, codex, canopy] = await Promise.all([
    getStableAnonymousKey(),
    readGitHubTargetingInfo(),
    readClaudeTargetingInfo(),
    readCodexTargetingInfo(),
    readCanopyServerTargetingInfo(),
  ]);
  const identity = getEffectiveUsageDataPolicy().featureFlagIdentity;
  lastBuiltFeatureFlagIdentity = identity;

  return {
    context: buildFeatureFlagTargetingContext({
      anonymousKey,
      operatingSystem: hostOperatingSystem() ?? 'unsupported',
      architecture: process.arch,
      appVersion: electronApp.getVersion(),
      github,
      claude,
      codex,
      canopy,
      reduced: !identity,
    }),
    custodyAccountId: canopy.custodyAccountId ?? null,
    ...(canopy.custodyGuest !== undefined && {
      custodyGuest: canopy.custodyGuest,
    }),
  };
}
