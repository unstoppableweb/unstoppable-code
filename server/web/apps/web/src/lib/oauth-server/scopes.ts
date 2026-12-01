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

/** Group scopes that name a tier but can never be granted. */
export const RESERVED_GROUP_SCOPES: readonly OAuthGroupScope[] = [
  'tasks:destructive',
];

/**
 * The exact grantable group scopes of each server (16 and 3), in canonical
 * order. `account:read` is on both; on Tasks it admits only `connection_get`.
 */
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

/** Normalize retired input aliases without publishing them as granted scopes. */
export function normalizeLegacyTasksScopes(
  scopes: readonly string[],
  server: HostedMcpServer,
): string[] | null {
  const normalized = scopes.map((scope) =>
    server === 'tasks' ? (LEGACY_TASKS_SCOPE_ALIASES[scope] ?? scope) : scope,
  );
  return [...new Set(normalized)];
}

/** Maximum length of an OAuth `scope` parameter. */
export const SCOPE_PARAMETER_MAX_LENGTH = 1024;

export function isGrantableGroupScope(
  scope: string,
  server: HostedMcpServer,
): scope is OAuthGroupScope {
  return GRANTABLE_GROUP_SCOPES[server].some(
    (grantable) => grantable === scope,
  );
}

/** A grantable group scope of `server`, or `offline_access`. */
export function isGrantableScope(
  scope: string,
  server: HostedMcpServer,
): boolean {
  return scope === OFFLINE_ACCESS_SCOPE || isGrantableGroupScope(scope, server);
}

function accessRank(access: ToolAccess): number {
  return TOOL_ACCESS.indexOf(access);
}

/**
 * The downward closure of a policy's group access, limited to the server's
 * grantable scopes and always including `account:read`. Write includes read;
 * destructive includes write and read.
 */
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

/**
 * The scopes a token response reports for this policy. Every connection is an
 * ongoing grant, so `offline_access` is always approved and always reported.
 */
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

/**
 * Split an OAuth `scope` parameter (RFC 6749 §3.3: single-space separated,
 * case-sensitive). Returns null for an empty, oversized, irregularly spaced
 * or duplicated value.
 */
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

/** Whether two scope lists hold exactly the same values, in any order. */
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
