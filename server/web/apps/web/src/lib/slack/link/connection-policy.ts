// ---------------------------------------------------------------------------
// The policy of the first-party "Slack" connection (CAN-7606).
//
// A Tasks-server connection that grants nothing through MCP: the connection
// has no bearer token at all (its client is unresolvable and the bearer check
// refuses FIRST_PARTY), and the policy is narrowed anyway:
// - `groups: { account: 'read' }`, the minimum a Tasks policy may hold, with
//   every Tasks tool in the `account` group disabled, so `expandPolicyTools`
//   is empty. The disabled list is taken from the catalog at link time, so a
//   tool added to that group later is disabled for every new link; rows
//   stored earlier keep their list (they hold no token either way);
// - no organization (`selected` with none), so it stages no organization
//   inclusion and never shows on an organization's agents list;
// - no managed host, and exactly the linked computer as a connected host,
//   which is what External agents shows and what the resolver re-checks;
// - no expiry (decision 4); Pause and Disconnect cover it.
// The Slack least privilege itself is the desktop's Slack session profile
// (CAN-7604). A future Tasks policy schema bump must migrate these rows;
// until then the resolver fails closed (`connection_invalid`).
// ---------------------------------------------------------------------------

import type {
  ConnectionPolicy,
  PolicyToolCatalog,
} from '@/lib/oauth-server/contract';
import { baselinePolicy } from '@/lib/oauth-server/connection-policy';

/** The stored policy's tool-list bound (`connection-policy-shape.ts`). */
export const SLACK_POLICY_DISABLED_TOOLS_MAX = 128;

/** Every Tasks catalog tool in the `account` group, by name. */
export function slackConnectionDisabledTools(
  catalog: PolicyToolCatalog,
): string[] {
  return catalog
    .filter((entry) => entry.servers.includes('tasks'))
    .filter((entry) => entry.group === 'account')
    .map((entry) => entry.name);
}

/**
 * The Slack connection's policy for one computer, or `null` when the catalog
 * has outgrown the disabled-list bound (the link then fails; never loosen
 * the policy to fit).
 */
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
