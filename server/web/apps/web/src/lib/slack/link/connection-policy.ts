import type {
  ConnectionPolicy,
  PolicyToolCatalog,
} from '@/lib/oauth-server/contract';
import { baselinePolicy } from '@/lib/oauth-server/connection-policy';

export const SLACK_POLICY_DISABLED_TOOLS_MAX = 128;

export function slackConnectionDisabledTools(
  catalog: PolicyToolCatalog,
): string[] {
  return catalog
    .filter((entry) => entry.servers.includes('tasks'))
    .filter((entry) => entry.group === 'account')
    .map((entry) => entry.name);
}

export function buildSlackConnectionPolicy(
  remoteId: string,
  catalog: PolicyToolCatalog,
): ConnectionPolicy | null {
  const disabled = slackConnectionDisabledTools(catalog);
  if (disabled.length > SLACK_POLICY_DISABLED_TOOLS_MAX) return null;
  const baseline = baselinePolicy('tasks');
  return {
    ...baseline,
    groups: { account: 'read' },
    tools: { disabled, enabledDefaultOff: [] },
    organizations: { mode: 'selected', organizationIds: [], overrides: [] },
    hosts: {
      ...baseline.hosts,
      managed: false,
      connected: { mode: 'selected', remoteIds: [remoteId] },
    },
    duration: { expiresAt: null },
  };
}
