import { isCloudAgentsEnabledForBrowserUser } from '@/lib/feature-flags/cloud';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import type { ToolDefinition } from './types';

type FeatureGatePredicate = (
  flagUser: BrowserFeatureFlagUser,
) => Promise<boolean>;

export const MCP_FEATURE_GATES = Object.freeze({
  // The deployment kill switch and a configured Agentic Core, the same gate
  // the cloud routes apply.
  'cloud:agents': () => isCloudAgentsEnabledForBrowserUser(),
  'cloud:git': async () => isCloudGitEnabled(),
  billing: (flagUser) => isCanopyBillingEnabledForBrowserUser(flagUser),
  'digests:list': async () =>
    (await isDigestsEnabled('digest-list')) ||
    (await isDigestsEnabled('org-digest-list')),
  'digests:detail': async () =>
    (await isDigestsEnabled('digest-detail')) ||
    (await isDigestsEnabled('org-digest-detail')),
  'digests:preferences': async () =>
    (await isDigestsEnabled('digest-preferences')) ||
    (await isDigestsEnabled('org-digest-preferences')),
  'digests:request': async () =>
    (await isDigestsEnabled('digest-generate')) &&
    ((await isDigestsEnabled('digest-list')) ||
      (await isDigestsEnabled('org-digest-list'))),
  'digests:sharing': async () =>
    (await isDigestsEnabled('digest-detail-share')) ||
    (await isDigestsEnabled('org-digest-detail-share')) ||
    (await isDigestsEnabled('digest-list')),
  // Always open: organization projects and the Remote Control tools no longer
  // have a rollout flag. The gate IDs stay so the tool registrations keep
  // their declarations; each tool's own account checks still apply.
  'org:projects': async () => true,
  'remote:control': async () => true,
} satisfies Record<string, FeatureGatePredicate>);

function isFeatureGateId(
  value: string,
): value is keyof typeof MCP_FEATURE_GATES {
  return Object.hasOwn(MCP_FEATURE_GATES, value);
}

/** Evaluates only requested gates and fails closed independently for each one. */
export async function evaluateOpenFeatureGates(
  flagUser: BrowserFeatureFlagUser,
  gateIds: Iterable<string>,
): Promise<ReadonlySet<string>> {
  const open = new Set<string>();
  for (const gateId of new Set(gateIds)) {
    if (!isFeatureGateId(gateId)) continue;
    try {
      if (await MCP_FEATURE_GATES[gateId](flagUser)) open.add(gateId);
    } catch {
      // A failed flag evaluation closes only this gate.
    }
  }
  return open;
}

/** Returns each feature gate referenced by the registry once, in registry order. */
export function registryFeatureGates(
  registry: readonly ToolDefinition[],
): string[] {
  const gates = new Set<string>();
  for (const tool of registry) {
    for (const gate of tool.featureGates) gates.add(gate);
    if (tool.hostFeatureGates !== null) {
      for (const gate of tool.hostFeatureGates.managed) gates.add(gate);
      for (const gate of tool.hostFeatureGates.connected) gates.add(gate);
    }
  }
  return [...gates];
}
