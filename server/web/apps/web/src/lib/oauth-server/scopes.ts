import {
  SERVER_TOOL_GROUPS,
  TOOL_ACCESS,
  type ConnectionPolicy,
  type HostedMcpServer,
  type ToolAccess,
  type ToolGroup,
} from './contract';

export type OAuthGroupScope = `${ToolGroup}:${ToolAccess}`;

export const OFFLINE_ACCESS_SCOPE = 'offline_access';

export const RESERVED_GROUP_SCOPES: readonly OAuthGroupScope[] = [
  'tasks:destructive',
];

export const GRANTABLE_GROUP_SCOPES: Record<
  HostedMcpServer,
  readonly OAuthGroupScope[]
> = {
  account: [
    'account:read',
    'account:write',
    'digests:read',
    'digests:write',
    'usage:read',
    'billing:read',
    'org:read',
    'org:write',
    'org:destructive',
    'library:read',
    'library:write',
    'library:destructive',
    'work:read',
    'work:write',
    'memory:read',
    'memory:write',
  ],
  tasks: ['account:read', 'tasks:read', 'tasks:write'],
};

const LEGACY_TASKS_SCOPE_ALIASES: Readonly<Record<string, string>> = {
  'cloud:read': 'tasks:read',
  'cloud:write': 'tasks:write',
  'remote:read': 'tasks:read',
  'remote:write': 'tasks:write',
};

export function normalizeLegacyTasksScopes(
  scopes: readonly string[],
  server: HostedMcpServer,
): string[] | null {
  const normalized = scopes.map((scope) =>
    server === 'tasks' ? (LEGACY_TASKS_SCOPE_ALIASES[scope] ?? scope) : scope,
  );
  return [...new Set(normalized)];
}

export const SCOPE_PARAMETER_MAX_LENGTH = 1024;

export function isGrantableGroupScope(
  scope: string,
  server: HostedMcpServer,
): scope is OAuthGroupScope {
  return GRANTABLE_GROUP_SCOPES[server].some(
    (grantable) => grantable === scope,
  );
}

export function isGrantableScope(
  scope: string,
  server: HostedMcpServer,
): boolean {
  return scope === OFFLINE_ACCESS_SCOPE || isGrantableGroupScope(scope, server);
}

function accessRank(access: ToolAccess): number {
  return TOOL_ACCESS.indexOf(access);
}

export function scopeClosure(
  groups: ConnectionPolicy['groups'],
  server: HostedMcpServer,
): OAuthGroupScope[] {
  const granted = new Set<string>(['account:read']);
  for (const group of SERVER_TOOL_GROUPS[server]) {
    const access = groups[group];
    if (access === undefined) continue;
    for (const tier of TOOL_ACCESS) {
      if (accessRank(tier) <= accessRank(access))
        granted.add(`${group}:${tier}`);
    }
  }
  return GRANTABLE_GROUP_SCOPES[server].filter((scope) => granted.has(scope));
}

export function grantedScopes(
  policy: Pick<ConnectionPolicy, 'groups'>,
  server: HostedMcpServer,
): string[] {
  return [...scopeClosure(policy.groups, server), OFFLINE_ACCESS_SCOPE];
}

export function grantedScopeString(
  policy: Pick<ConnectionPolicy, 'groups'>,
  server: HostedMcpServer,
): string {
  return grantedScopes(policy, server).join(' ');
}

export function parseScopeParameter(value: string): string[] | null {
  if (value.length === 0 || value.length > SCOPE_PARAMETER_MAX_LENGTH) {
    return null;
  }
  const scopes = value.split(' ');
  if (scopes.some((scope) => !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope))) {
    return null;
  }
  return new Set(scopes).size === scopes.length ? scopes : null;
}

export function sameScopeSet(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return (
    leftSet.size === rightSet.size &&
    [...leftSet].every((scope) => rightSet.has(scope))
  );
}
