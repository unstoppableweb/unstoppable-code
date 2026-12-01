import {
  CONNECTION_POLICY_SCHEMA_VERSION,
  CONFIRMATION_CLASSES,
  MANAGED_HOST,
  POLICY_LIMIT_BOUNDS,
  POLICY_MAX_BYTES,
  POLICY_TARGET_MAX,
  SERVER_TOOL_GROUPS,
  TOOL_ACCESS,
  TOOL_NAME_PATTERN,
  isCanonicalUuid,
  storeError,
  storeOk,
  type ConfirmationClass,
  type ConfirmationRule,
  type ConnectionPolicy,
  type HostedMcpServer,
  type OAuthStoreResult,
  type PolicyIssue,
  type ToolAccess,
  type ToolGroup,
} from './contract';
import { isGrantableGroupScope } from './scopes';

/**
 * Structural, catalog-free validation of a `ConnectionPolicy`: exact keys and
 * enums, server-owned groups and targets, identifier formats, bounds, limits
 * and size. Use it to read a stored policy. Saving a policy also needs the
 * catalog checks and the duration window in `connection-policy.ts`.
 */

/** Upper bound on each tool-name list before the catalog narrows it. */
const TOOL_LIST_MAX = 128;
const AI_CREDIT_CEILING_PATTERN = /^(0|[1-9][0-9]{0,11})(\.[0-9]{0,5}[1-9])?$/;
const UTC_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

type Issues = PolicyIssue[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((candidate) => candidate === value);
}

function record(
  value: unknown,
  path: string,
  keys: readonly string[],
  issues: Issues,
  optionalKeys: readonly string[] = [],
): Record<string, unknown> | null {
  if (!isRecord(value)) {
    issues.push({ path, code: 'invalid_type' });
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key) && !optionalKeys.includes(key)) {
      issues.push({ path: path ? `${path}.${key}` : key, code: 'unknown_key' });
    }
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) {
      issues.push({ path: path ? `${path}.${key}` : key, code: 'required' });
    }
  }
  return value;
}

function stringList(
  value: unknown,
  path: string,
  max: number,
  isValid: (item: string) => boolean,
  issues: Issues,
): string[] {
  if (!Array.isArray(value)) {
    issues.push({ path, code: 'invalid_type' });
    return [];
  }
  if (value.length > max) issues.push({ path, code: 'too_many' });
  const items: string[] = [];
  value.forEach((item, index) => {
    if (typeof item !== 'string' || !isValid(item)) {
      issues.push({ path: `${path}.${index}`, code: 'invalid_value' });
    } else {
      items.push(item);
    }
  });
  if (new Set(items).size !== items.length) {
    issues.push({ path, code: 'duplicate' });
  }
  return items;
}

function selectionMode(
  value: unknown,
  path: string,
  issues: Issues,
): 'all' | 'selected' {
  if (!isOneOf(['all', 'selected'], value)) {
    issues.push({ path, code: 'invalid_value' });
    return 'selected';
  }
  return value;
}

function accessRank(access: ToolAccess): number {
  return TOOL_ACCESS.indexOf(access);
}

function parseGroups(
  value: unknown,
  server: HostedMcpServer,
  issues: Issues,
): ConnectionPolicy['groups'] {
  const groups: ConnectionPolicy['groups'] = {};
  if (!isRecord(value)) {
    issues.push({ path: 'groups', code: 'invalid_type' });
    return groups;
  }
  for (const [key, access] of Object.entries(value)) {
    const path = `groups.${key}`;
    if (!isOneOf<ToolGroup>(SERVER_TOOL_GROUPS[server], key)) {
      issues.push({ path, code: 'group_not_on_server' });
    } else if (!isOneOf(TOOL_ACCESS, access)) {
      issues.push({ path, code: 'invalid_value' });
    } else if (!isGrantableGroupScope(`${key}:${access}`, server)) {
      issues.push({ path, code: 'not_grantable' });
    } else {
      groups[key] = access;
    }
  }
  if (!Object.hasOwn(value, 'account')) {
    issues.push({ path: 'groups.account', code: 'required' });
  } else if (server === 'tasks' && value.account !== 'read') {
    issues.push({ path: 'groups.account', code: 'read_only_on_server' });
  }
  return groups;
}

/** The group whose access an organization cap may not exceed, per server. */
const ORGANIZATION_SCOPED_GROUP: Record<HostedMcpServer, ToolGroup> = {
  account: 'org',
  tasks: 'tasks',
};

function parseOrganizations(
  value: unknown,
  groups: ConnectionPolicy['groups'],
  server: HostedMcpServer,
  issues: Issues,
): ConnectionPolicy['organizations'] {
  const source = record(
    value,
    'organizations',
    ['mode', 'organizationIds', 'overrides'],
    issues,
  );
  const mode = selectionMode(source?.mode, 'organizations.mode', issues);
  const organizationIds = stringList(
    source ? source.organizationIds : [],
    'organizations.organizationIds',
    POLICY_TARGET_MAX,
    isCanonicalUuid,
    issues,
  );
  if (mode === 'all' && organizationIds.length > 0) {
    issues.push({
      path: 'organizations.organizationIds',
      code: 'must_be_empty',
    });
  }
  const overrides: ConnectionPolicy['organizations']['overrides'] = [];
  const rawOverrides = source ? source.overrides : [];
  if (!Array.isArray(rawOverrides)) {
    issues.push({ path: 'organizations.overrides', code: 'invalid_type' });
  } else {
    if (rawOverrides.length > POLICY_TARGET_MAX) {
      issues.push({ path: 'organizations.overrides', code: 'too_many' });
    }
    rawOverrides.forEach((raw, index) => {
      const path = `organizations.overrides.${index}`;
      const item = record(raw, path, ['organizationId', 'access'], issues);
      if (!item) return;
      const { organizationId, access } = item;
      if (
        typeof organizationId !== 'string' ||
        !isCanonicalUuid(organizationId)
      ) {
        issues.push({ path: `${path}.organizationId`, code: 'invalid_value' });
        return;
      }
      if (!isOneOf(TOOL_ACCESS, access)) {
        issues.push({ path: `${path}.access`, code: 'invalid_value' });
        return;
      }
      const scopedAccess = groups[ORGANIZATION_SCOPED_GROUP[server]];
      if (
        scopedAccess === undefined ||
        accessRank(access) > accessRank(scopedAccess)
      ) {
        issues.push({ path: `${path}.access`, code: 'widens_group_access' });
      }
      overrides.push({ organizationId, access });
    });
    const ids = overrides.map((override) => override.organizationId);
    if (new Set(ids).size !== ids.length) {
      issues.push({ path: 'organizations.overrides', code: 'duplicate' });
    }
  }
  return { mode, organizationIds, overrides };
}

function parseHosts(
  value: unknown,
  server: HostedMcpServer,
  issues: Issues,
): ConnectionPolicy['hosts'] {
  const source = record(
    value,
    'hosts',
    ['managed', 'connected', 'exposeNames'],
    issues,
  );
  const managed = source?.managed;
  if (typeof managed !== 'boolean') {
    issues.push({ path: 'hosts.managed', code: 'invalid_type' });
  }
  const connected = record(
    source?.connected,
    'hosts.connected',
    ['mode', 'remoteIds'],
    issues,
  );
  const mode = selectionMode(connected?.mode, 'hosts.connected.mode', issues);
  const remoteIds = stringList(
    connected ? connected.remoteIds : [],
    'hosts.connected.remoteIds',
    POLICY_TARGET_MAX,
    isCanonicalUuid,
    issues,
  );
  if (mode === 'all' && remoteIds.length > 0) {
    issues.push({ path: 'hosts.connected.remoteIds', code: 'must_be_empty' });
  }
  const exposeNames = source?.exposeNames;
  if (typeof exposeNames !== 'boolean') {
    issues.push({ path: 'hosts.exposeNames', code: 'invalid_type' });
  }
  if (server === 'account') {
    if (managed !== false) {
      issues.push({ path: 'hosts.managed', code: 'not_available_on_server' });
    }
    if (mode !== 'selected') {
      issues.push({
        path: 'hosts.connected.mode',
        code: 'not_available_on_server',
      });
    }
    if (remoteIds.length > 0) {
      issues.push({ path: 'hosts.connected.remoteIds', code: 'must_be_empty' });
    }
    if (exposeNames !== false) {
      issues.push({
        path: 'hosts.exposeNames',
        code: 'not_available_on_server',
      });
    }
  }
  return {
    managed: managed === true,
    connected: { mode, remoteIds },
    exposeNames: exposeNames === true,
  };
}

function parseProjects(
  value: unknown,
  server: HostedMcpServer,
  hosts: ConnectionPolicy['hosts'],
  issues: Issues,
): ConnectionPolicy['projects'] {
  const source = record(value, 'projects', ['mode', 'targets'], issues);
  const mode = selectionMode(source?.mode, 'projects.mode', issues);
  const targets: ConnectionPolicy['projects']['targets'] = [];
  const rawTargets = source ? source.targets : [];
  if (!Array.isArray(rawTargets)) {
    issues.push({ path: 'projects.targets', code: 'invalid_type' });
    return { mode, targets };
  }
  if (rawTargets.length > POLICY_TARGET_MAX) {
    issues.push({ path: 'projects.targets', code: 'too_many' });
  }
  rawTargets.forEach((raw, index) => {
    const path = `projects.targets.${index}`;
    const target = record(raw, path, ['host', 'projectId'], issues);
    if (!target) return;
    const { host, projectId } = target;
    if (typeof projectId !== 'string' || !isCanonicalUuid(projectId)) {
      issues.push({ path: `${path}.projectId`, code: 'invalid_value' });
      return;
    }
    if (typeof host !== 'string') {
      issues.push({ path: `${path}.host`, code: 'invalid_value' });
      return;
    }
    if (host !== MANAGED_HOST && !isCanonicalUuid(host)) {
      issues.push({ path: `${path}.host`, code: 'invalid_value' });
      return;
    }
    targets.push({ host, projectId });
    const enabled =
      host === MANAGED_HOST
        ? hosts.managed
        : hosts.connected.mode === 'all' ||
          hosts.connected.remoteIds.includes(host);
    if (server === 'tasks' && !enabled) {
      issues.push({ path: `${path}.host`, code: 'host_not_enabled' });
    }
  });
  const keys = targets.map((target) => `${target.host}:${target.projectId}`);
  if (new Set(keys).size !== keys.length) {
    issues.push({ path: 'projects.targets', code: 'duplicate' });
  }
  if ((mode === 'all' || server === 'account') && rawTargets.length > 0) {
    issues.push({ path: 'projects.targets', code: 'must_be_empty' });
  }
  return { mode, targets };
}

function normalizeLegacyAccountPolicy(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    ...input,
    schemaVersion: CONNECTION_POLICY_SCHEMA_VERSION,
    hosts: {
      managed: false,
      connected: { mode: 'selected', remoteIds: [] },
      exposeNames: false,
    },
  };
  delete normalized.remotes;

  const projects = input.projects;
  if (!isRecord(projects) || !Array.isArray(projects.targets)) {
    return normalized;
  }
  const targets = projects.targets.map((raw) => {
    if (!isRecord(raw)) return raw;
    const { group, ...withoutGroup } = raw;
    if (group === 'cloud') {
      return { ...withoutGroup, host: MANAGED_HOST };
    }
    if (group === 'remote') {
      const { remoteId, ...withoutRemoteId } = withoutGroup;
      return { ...withoutRemoteId, host: remoteId };
    }
    return raw;
  });
  normalized.projects = { ...projects, targets };
  return normalized;
}

function parseConfirmation(
  value: unknown,
  issues: Issues,
): ConnectionPolicy['confirmation'] {
  const source = record(value, 'confirmation', CONFIRMATION_CLASSES, issues);
  const rule = (key: ConfirmationClass): ConfirmationRule => {
    const raw = source?.[key];
    if (!isOneOf(['act', 'ask_first'], raw)) {
      issues.push({ path: `confirmation.${key}`, code: 'invalid_value' });
      return 'ask_first';
    }
    return raw;
  };
  const confirmation: ConnectionPolicy['confirmation'] = {
    profile: rule('profile'),
    settings: rule('settings'),
    membership: rule('membership'),
    sharing: rule('sharing'),
    content: rule('content'),
    task: rule('task'),
    pipeline: rule('pipeline'),
    destructive: rule('destructive'),
  };
  if (source && confirmation.destructive !== 'ask_first') {
    issues.push({ path: 'confirmation.destructive', code: 'must_ask_first' });
  }
  return confirmation;
}

function parseLimits(
  value: unknown,
  issues: Issues,
): ConnectionPolicy['limits'] {
  const source = record(
    value,
    'limits',
    [...Object.keys(POLICY_LIMIT_BOUNDS), 'aiCreditCeiling'],
    issues,
  );
  const bounded = (key: keyof typeof POLICY_LIMIT_BOUNDS): number => {
    const raw = source?.[key];
    const bound = POLICY_LIMIT_BOUNDS[key];
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < bound.min ||
      raw > bound.max
    ) {
      issues.push({ path: `limits.${key}`, code: 'out_of_range' });
      return bound.default;
    }
    return raw;
  };
  const ceiling = source?.aiCreditCeiling ?? null;
  let aiCreditCeiling: string | null = null;
  if (typeof ceiling === 'string' && AI_CREDIT_CEILING_PATTERN.test(ceiling)) {
    aiCreditCeiling = ceiling;
  } else if (ceiling !== null) {
    issues.push({ path: 'limits.aiCreditCeiling', code: 'invalid_value' });
  }
  return {
    callsPerMinute: bounded('callsPerMinute'),
    tasksPerHour: bounded('tasksPerHour'),
    emailPerHour: bounded('emailPerHour'),
    liveReadsPerMinute: bounded('liveReadsPerMinute'),
    aiCreditCeiling,
  };
}

function parseDuration(
  value: unknown,
  issues: Issues,
): ConnectionPolicy['duration'] {
  const source = record(value, 'duration', ['expiresAt'], issues);
  const raw = source?.expiresAt ?? null;
  if (raw === null) return { expiresAt: null };
  if (
    typeof raw !== 'string' ||
    !UTC_TIMESTAMP_PATTERN.test(raw) ||
    Number.isNaN(Date.parse(raw)) ||
    new Date(raw).toISOString().slice(0, 19) !== raw.slice(0, 19)
  ) {
    issues.push({ path: 'duration.expiresAt', code: 'invalid_value' });
    return { expiresAt: null };
  }
  return { expiresAt: raw };
}

/**
 * Parse a policy for `server` without the tool catalog. Returns the policy
 * rebuilt from validated parts, or `invalid_policy` with every issue found.
 */
export function parseStoredConnectionPolicy(
  input: unknown,
  server: HostedMcpServer,
): OAuthStoreResult<ConnectionPolicy> {
  if (!isRecord(input)) {
    return storeError('invalid_policy', [{ path: '', code: 'invalid_type' }]);
  }
  if (
    server === 'tasks' &&
    input.schemaVersion !== CONNECTION_POLICY_SCHEMA_VERSION
  ) {
    return storeError('invalid_policy', [
      { path: 'schemaVersion', code: 'unsupported_version' },
    ]);
  }
  let normalizedInput: Record<string, unknown> = input;
  if (
    server === 'account' &&
    (input.schemaVersion === 1 || input.schemaVersion === 2)
  ) {
    // Account keeps these stored grants readable while rebuilding their shape.
    normalizedInput = normalizeLegacyAccountPolicy(input);
  }
  const issues: Issues = [];
  const source = record(
    normalizedInput,
    '',
    [
      'schemaVersion',
      'groups',
      'tools',
      'organizations',
      'hosts',
      'projects',
      'confirmation',
      'limits',
      'duration',
    ],
    issues,
    ['textContentCompatibility'],
  );
  if (!source) return storeError('invalid_policy', issues);
  const serializedInput = JSON.stringify(normalizedInput);
  if (
    serializedInput !== undefined &&
    Buffer.byteLength(serializedInput, 'utf8') > POLICY_MAX_BYTES
  ) {
    issues.push({ path: '', code: 'too_large' });
  }
  if (source.schemaVersion !== CONNECTION_POLICY_SCHEMA_VERSION) {
    issues.push({ path: 'schemaVersion', code: 'unsupported_version' });
  }
  const groups = parseGroups(source.groups, server, issues);
  const tools = record(
    source.tools,
    'tools',
    ['disabled', 'enabledDefaultOff'],
    issues,
  );
  const hosts = parseHosts(source.hosts, server, issues);
  const projects = parseProjects(source.projects, server, hosts, issues);
  const isToolName = (name: string): boolean => TOOL_NAME_PATTERN.test(name);
  const policy: ConnectionPolicy = {
    schemaVersion: CONNECTION_POLICY_SCHEMA_VERSION,
    groups,
    tools: {
      disabled: stringList(
        tools ? tools.disabled : [],
        'tools.disabled',
        TOOL_LIST_MAX,
        isToolName,
        issues,
      ),
      enabledDefaultOff: stringList(
        tools ? tools.enabledDefaultOff : [],
        'tools.enabledDefaultOff',
        TOOL_LIST_MAX,
        isToolName,
        issues,
      ),
    },
    organizations: parseOrganizations(
      source.organizations,
      groups,
      server,
      issues,
    ),
    hosts,
    projects,
    confirmation: parseConfirmation(source.confirmation, issues),
    limits: parseLimits(source.limits, issues),
    duration: parseDuration(source.duration, issues),
  };
  const textContentCompatibility = source.textContentCompatibility;
  if (typeof textContentCompatibility === 'boolean') {
    policy.textContentCompatibility = textContentCompatibility;
  } else if (textContentCompatibility !== undefined) {
    issues.push({ path: 'textContentCompatibility', code: 'invalid_type' });
  }
  return issues.length > 0
    ? storeError('invalid_policy', issues)
    : storeOk(policy);
}
