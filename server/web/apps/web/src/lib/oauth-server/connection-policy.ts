import {
  ACCOUNT_BASELINE_DISABLED_TOOLS,
  CONNECTION_POLICY_SCHEMA_VERSION,
  MAX_TOOLS_PER_CONNECTION,
  POLICY_DURATION_MAX_MS,
  POLICY_DURATION_MIN_MS,
  POLICY_LIMIT_BOUNDS,
  TOOL_ACCESS,
  storeError,
  type CatalogHostSupport,
  type ConnectionPolicy,
  type HostedMcpServer,
  type OAuthStoreResult,
  type PolicyIssue,
  type PolicyToolCatalog,
} from './contract';
import { parseStoredConnectionPolicy } from './connection-policy-shape';

export type ConnectionPolicyValidationContext = {
  server: HostedMcpServer;
  catalog: PolicyToolCatalog;
  now: Date;
  existingExpiresAt?: string | null;
};

function accessRank(access: (typeof TOOL_ACCESS)[number]): number {
  return TOOL_ACCESS.indexOf(access);
}

/** The policy allows at least one host kind the tool runs on. */
function policyAllowsHostKind(
  policy: ConnectionPolicy,
  support: CatalogHostSupport,
): boolean {
  const connected =
    policy.hosts.connected.mode === 'all' ||
    policy.hosts.connected.remoteIds.length > 0;
  return (
    (support.managed && policy.hosts.managed) ||
    (support.connected && connected)
  );
}

/**
 * Resolve the ordered tool set permitted by the policy's group ceiling and
 * explicit tool exceptions.
 */
export function expandPolicyTools(
  policy: ConnectionPolicy,
  server: HostedMcpServer,
  catalog: PolicyToolCatalog,
): string[] {
  const disabled = new Set(policy.tools.disabled);
  const enabledDefaultOff = new Set(policy.tools.enabledDefaultOff);

  return catalog
    .filter((entry) => {
      if (!entry.servers.includes(server)) return false;
      if (disabled.has(entry.name)) return false;
      if (entry.defaultOff && !enabledDefaultOff.has(entry.name)) return false;
      if (
        server === 'tasks' &&
        entry.hostSupport !== null &&
        !policyAllowsHostKind(policy, entry.hostSupport)
      ) {
        return false;
      }

      const groupAccess = policy.groups[entry.group];
      return (
        groupAccess !== undefined &&
        accessRank(groupAccess) >= accessRank(entry.access)
      );
    })
    .map((entry) => entry.name);
}

/** Validate the stored shape, catalog membership, expansion size and expiry. */
export function validateConnectionPolicy(
  input: unknown,
  ctx: ConnectionPolicyValidationContext,
): OAuthStoreResult<ConnectionPolicy> {
  const parsed = parseStoredConnectionPolicy(input, ctx.server);
  if (!parsed.ok) return parsed;

  const issues: PolicyIssue[] = [];
  if (
    ctx.server === 'tasks' &&
    parsed.value.groups.tasks !== undefined &&
    !parsed.value.hosts.managed &&
    parsed.value.hosts.connected.mode !== 'all' &&
    parsed.value.hosts.connected.remoteIds.length === 0
  ) {
    issues.push({ path: 'hosts', code: 'no_hosts' });
  }
  const names = [
    ...parsed.value.tools.disabled,
    ...parsed.value.tools.enabledDefaultOff,
  ];

  for (const name of names) {
    const namedEntries = ctx.catalog.filter((entry) => entry.name === name);
    const entry = namedEntries.find((candidate) =>
      candidate.servers.includes(ctx.server),
    );
    if (!entry) {
      issues.push({
        path: parsed.value.tools.disabled.includes(name)
          ? 'tools.disabled'
          : 'tools.enabledDefaultOff',
        code: namedEntries.length === 0 ? 'unknown_tool' : 'tool_not_on_server',
      });
      continue;
    }
    if (
      parsed.value.tools.enabledDefaultOff.includes(name) &&
      !entry.defaultOff
    ) {
      issues.push({
        path: 'tools.enabledDefaultOff',
        code: 'not_default_off',
      });
    }
  }

  if (
    expandPolicyTools(parsed.value, ctx.server, ctx.catalog).length >
    MAX_TOOLS_PER_CONNECTION
  ) {
    issues.push({ path: 'tools', code: 'too_many_expanded_tools' });
  }

  const expiresAt = parsed.value.duration.expiresAt;
  if (expiresAt !== null && expiresAt !== ctx.existingExpiresAt) {
    const durationMs = Date.parse(expiresAt) - ctx.now.getTime();
    if (
      durationMs < POLICY_DURATION_MIN_MS ||
      durationMs > POLICY_DURATION_MAX_MS
    ) {
      issues.push({
        path: 'duration.expiresAt',
        code: 'duration_out_of_range',
      });
    }
  }

  return issues.length > 0 ? storeError('invalid_policy', issues) : parsed;
}

/** The conservative default policy for a newly connected hosted MCP server. */
export function baselinePolicy(server: HostedMcpServer): ConnectionPolicy {
  return {
    schemaVersion: CONNECTION_POLICY_SCHEMA_VERSION,
    groups: { account: 'read' },
    tools: {
      disabled:
        server === 'account' ? [...ACCOUNT_BASELINE_DISABLED_TOOLS] : [],
      enabledDefaultOff: [],
    },
    organizations: { mode: 'all', organizationIds: [], overrides: [] },
    hosts: {
      managed: server === 'tasks',
      connected: { mode: 'selected', remoteIds: [] },
      exposeNames: false,
    },
    projects: { mode: 'all', targets: [] },
    confirmation: {
      profile: 'act',
      settings: 'act',
      membership: 'act',
      sharing: 'act',
      content: 'act',
      task: 'act',
      pipeline: 'act',
      destructive: 'ask_first',
    },
    limits: {
      callsPerMinute: POLICY_LIMIT_BOUNDS.callsPerMinute.default,
      tasksPerHour: POLICY_LIMIT_BOUNDS.tasksPerHour.default,
      emailPerHour: POLICY_LIMIT_BOUNDS.emailPerHour.default,
      liveReadsPerMinute: POLICY_LIMIT_BOUNDS.liveReadsPerMinute.default,
      aiCreditCeiling: null,
    },
    duration: { expiresAt: null },
  };
}
