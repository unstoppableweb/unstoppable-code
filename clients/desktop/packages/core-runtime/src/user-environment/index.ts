export * from './turn-variables';

export type UserEnvironmentUiMode = 'key-value' | 'bulk';

export type EnvironmentRuntime = 'canopy' | 'agent' | 'pipeline';

export type DefaultEnvironmentKind =
  | 'overall'
  | 'canopy'
  | 'agent'
  | 'pipeline';

export interface UserEnvironmentEntry<V = string> {
  key: string;
  value: V;
  secret?: boolean;
}

export interface EnvironmentDefinition<V = string> {
  id: string;
  name: string;
  parentId: string | null;
  isDefault: boolean;
  defaultKind?: DefaultEnvironmentKind;
  uiMode: UserEnvironmentUiMode;
  variables: UserEnvironmentEntry<V>[];
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentRuntimeAssignments {
  canopy: string | null;
  agent: string | null;
  pipeline: string | null;
}

export interface WorkspaceEnvironmentAssignment {
  workspaceId: string;
  runtimes: Partial<EnvironmentRuntimeAssignments>;
  updatedAt: string;
}

export interface EnvironmentConfigData<V = string> {
  version: 2;
  environments: EnvironmentDefinition<V>[];
  globalRuntimes: EnvironmentRuntimeAssignments;
  workspaceAssignments: WorkspaceEnvironmentAssignment[];
}

export interface ResolveEnvironmentRequest {
  values?: 'all' | 'public';
  workspaceId?: string;
  runtime: EnvironmentRuntime;
}

export interface ResolvedEnvironment<V = string> {
  environmentId: string | null;
  environmentName: string | null;
  variables: UserEnvironmentEntry<V>[];
  publicApplied: Record<string, V>;
  secretApplied: Record<string, V>;
  applied: Record<string, V>;
  inheritedEnvironmentIds: string[];
}

export type DefaultEnvironmentNames = Readonly<
  Record<DefaultEnvironmentKind, string>
>;

const VALID_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const DEFAULT_ENVIRONMENT_IDS = {
  overall: 'default-overall',
  canopy: 'default-canopy',
  agent: 'default-agent',
  pipeline: 'default-pipeline',
} as const;

export const DEFAULT_ENVIRONMENT_KIND_ORDER: readonly DefaultEnvironmentKind[] =
  ['overall', 'canopy', 'agent', 'pipeline'];

export const DEFAULT_ENVIRONMENT_ID_SET: ReadonlySet<string> = new Set(
  Object.values(DEFAULT_ENVIRONMENT_IDS),
);

export const DEFAULT_ENVIRONMENT_PARENTS: Readonly<
  Record<DefaultEnvironmentKind, string | null>
> = {
  overall: null,
  canopy: DEFAULT_ENVIRONMENT_IDS.overall,
  agent: DEFAULT_ENVIRONMENT_IDS.overall,
  pipeline: DEFAULT_ENVIRONMENT_IDS.overall,
};

export const USER_ENVIRONMENT_RUNTIMES: readonly EnvironmentRuntime[] = [
  'canopy',
  'agent',
  'pipeline',
];

const DEFAULT_GLOBAL_RUNTIMES: EnvironmentRuntimeAssignments = {
  canopy: DEFAULT_ENVIRONMENT_IDS.canopy,
  agent: DEFAULT_ENVIRONMENT_IDS.agent,
  pipeline: DEFAULT_ENVIRONMENT_IDS.pipeline,
};

const RESERVED_KEYS: ReadonlySet<string> = new Set(['PATH']);

export function defaultEnvironmentNames(
  productShortName: string,
): DefaultEnvironmentNames {
  return {
    overall: 'Overall',
    canopy: productShortName,
    agent: 'Agents',
    pipeline: 'Workflows',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUiMode(value: unknown): value is UserEnvironmentUiMode {
  return value === 'key-value' || value === 'bulk';
}

export function getDefaultEnvironmentIdForRuntime(
  runtime: EnvironmentRuntime,
): string {
  return DEFAULT_ENVIRONMENT_IDS[runtime];
}

export function getDefaultEnvironmentIdForKind(
  kind: DefaultEnvironmentKind,
): string {
  return DEFAULT_ENVIRONMENT_IDS[kind];
}

export function isValidUserEnvironmentKey(key: string): boolean {
  return VALID_KEY_PATTERN.test(key);
}

const SENSITIVE_ENV_SUFFIXES = [
  '_KEY',
  '_TOKEN',
  '_SECRET',
  '_PASSWORD',
  '_CREDENTIALS',
];

export function hasSensitiveEnvSuffix(key: string): boolean {
  const upper = key.toUpperCase();
  return SENSITIVE_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix));
}

export function isReservedUserEnvironmentKey(key: string): boolean {
  return RESERVED_KEYS.has(key);
}

export function normalizeUserEnvironmentEntries(
  entries: ReadonlyArray<{ key: unknown; value: unknown; secret?: unknown }>,
): UserEnvironmentEntry[] {
  const byKey = new Map<string, UserEnvironmentEntry>();
  for (const entry of entries) {
    if (typeof entry.key !== 'string') {
      continue;
    }
    const key = entry.key.trim();
    if (!isValidUserEnvironmentKey(key) || isReservedUserEnvironmentKey(key)) {
      continue;
    }
    const value = typeof entry.value === 'string' ? entry.value : '';
    byKey.set(key, {
      key,
      value,
      ...(entry.secret === true ? { secret: true } : {}),
    });
  }

  const result: UserEnvironmentEntry[] = [];
  byKey.forEach((entry) => {
    result.push(entry);
  });
  return result;
}

export function splitAppliedUserEnvironment<V>(
  entries: ReadonlyArray<UserEnvironmentEntry<V>>,
): {
  publicApplied: Record<string, V>;
  secretApplied: Record<string, V>;
} {
  const publicApplied: Record<string, V> = {};
  const secretApplied: Record<string, V> = {};
  for (const entry of entries) {
    if (isReservedUserEnvironmentKey(entry.key)) {
      continue;
    }
    if (entry.secret === true) {
      secretApplied[entry.key] = entry.value;
    } else {
      publicApplied[entry.key] = entry.value;
    }
  }
  return { publicApplied, secretApplied };
}

function createDefaultEnvironment(
  kind: DefaultEnvironmentKind,
  now: string,
  names: DefaultEnvironmentNames,
  overrides?: Partial<EnvironmentDefinition>,
): EnvironmentDefinition {
  return {
    id: DEFAULT_ENVIRONMENT_IDS[kind],
    name: names[kind],
    parentId: DEFAULT_ENVIRONMENT_PARENTS[kind],
    isDefault: true,
    defaultKind: kind,
    uiMode: overrides?.uiMode ?? 'key-value',
    variables: overrides?.variables ?? [],
    createdAt: overrides?.createdAt ?? now,
    updatedAt: overrides?.updatedAt ?? now,
  };
}

export function createDefaultEnvironmentConfig(
  now: string,
  names: DefaultEnvironmentNames,
): EnvironmentConfigData {
  return {
    version: 2,
    environments: [
      createDefaultEnvironment('overall', now, names),
      createDefaultEnvironment('canopy', now, names),
      createDefaultEnvironment('agent', now, names),
      createDefaultEnvironment('pipeline', now, names),
    ],
    globalRuntimes: { ...DEFAULT_GLOBAL_RUNTIMES },
    workspaceAssignments: [],
  };
}

function normalizeEnvironmentDefinition(
  value: unknown,
  now: string,
): EnvironmentDefinition | null {
  if (!isRecord(value)) {
    return null;
  }

  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (!id) {
    return null;
  }

  const defaultKind = isDefaultEnvironmentKind(value.defaultKind)
    ? value.defaultKind
    : undefined;
  const uiMode = isUiMode(value.uiMode) ? value.uiMode : 'key-value';
  const rawVariables = Array.isArray(value.variables) ? value.variables : [];

  return {
    id,
    name:
      typeof value.name === 'string' && value.name.trim().length > 0
        ? value.name.trim()
        : id,
    parentId: typeof value.parentId === 'string' ? value.parentId : null,
    isDefault: value.isDefault === true || defaultKind !== undefined,
    defaultKind,
    uiMode,
    variables: normalizeUserEnvironmentEntries(
      rawVariables.filter(isRecord).map((entry) => ({
        key: entry.key,
        value: entry.value,
        secret: entry.secret,
      })),
    ),
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : now,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : now,
  };
}

function isDefaultEnvironmentKind(
  value: unknown,
): value is DefaultEnvironmentKind {
  return (
    value === 'overall' ||
    value === 'canopy' ||
    value === 'agent' ||
    value === 'pipeline'
  );
}

function normalizeRuntimeAssignments(
  value: unknown,
  validIds: ReadonlySet<string>,
  fallbackDefaults: boolean,
): EnvironmentRuntimeAssignments {
  const input = isRecord(value) ? value : {};
  const result: EnvironmentRuntimeAssignments = {
    canopy: null,
    agent: null,
    pipeline: null,
  };

  for (const runtime of USER_ENVIRONMENT_RUNTIMES) {
    const candidate = input[runtime];
    if (typeof candidate === 'string' && validIds.has(candidate)) {
      result[runtime] = candidate;
    } else if (fallbackDefaults) {
      result[runtime] = getDefaultEnvironmentIdForRuntime(runtime);
    }
  }

  return result;
}

function normalizeWorkspaceAssignments(
  value: unknown,
  validIds: ReadonlySet<string>,
  now: string,
): WorkspaceEnvironmentAssignment[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const byWorkspaceId = new Map<string, WorkspaceEnvironmentAssignment>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.workspaceId !== 'string') {
      continue;
    }
    const workspaceId = item.workspaceId;
    if (!workspaceId.trim()) {
      continue;
    }

    const runtimes = normalizeRuntimeAssignments(
      item.runtimes,
      validIds,
      false,
    );
    const filtered: Partial<EnvironmentRuntimeAssignments> = {};
    for (const runtime of USER_ENVIRONMENT_RUNTIMES) {
      if (runtimes[runtime]) {
        filtered[runtime] = runtimes[runtime];
      }
    }
    if (Object.keys(filtered).length === 0) {
      continue;
    }

    byWorkspaceId.set(workspaceId, {
      workspaceId,
      runtimes: filtered,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : now,
    });
  }

  return Array.from(byWorkspaceId.values());
}

export function findCycleEnvironmentIds<V>(
  environments: ReadonlyArray<EnvironmentDefinition<V>>,
): Set<string> {
  const byId = new Map(
    environments.map((environment) => [environment.id, environment]),
  );
  const cyclic = new Set<string>();

  for (const environment of environments) {
    const seen = new Set<string>();
    let current: EnvironmentDefinition<V> | undefined = environment;
    while (current?.parentId) {
      if (seen.has(current.id)) {
        for (const id of Array.from(seen)) {
          cyclic.add(id);
        }
        cyclic.add(current.id);
        break;
      }
      seen.add(current.id);
      current = byId.get(current.parentId);
    }
  }

  return cyclic;
}

export function ensureDefaultEnvironments(
  data: EnvironmentConfigData,
  now: string,
  names: DefaultEnvironmentNames,
): EnvironmentConfigData {
  const byId = new Map(
    data.environments.map((environment) => [environment.id, environment]),
  );
  const defaults = (['overall', 'canopy', 'agent', 'pipeline'] as const).map(
    (kind) => {
      const existing = byId.get(DEFAULT_ENVIRONMENT_IDS[kind]);
      return createDefaultEnvironment(kind, now, names, {
        uiMode: existing?.uiMode,
        variables: existing?.variables,
        createdAt: existing?.createdAt,
        updatedAt: existing?.updatedAt,
      });
    },
  );

  const defaultIds = new Set(defaults.map((environment) => environment.id));
  return {
    ...data,
    environments: [
      ...defaults,
      ...data.environments.filter(
        (environment) => !defaultIds.has(environment.id),
      ),
    ],
  };
}

export function normalizeEnvironmentConfig(
  value: unknown,
  now: string,
  names: DefaultEnvironmentNames,
): EnvironmentConfigData {
  if (!isRecord(value)) {
    return createDefaultEnvironmentConfig(now, names);
  }

  const rawEnvironments = Array.isArray(value.environments)
    ? value.environments
    : [];
  const environmentsById = new Map<string, EnvironmentDefinition>();
  for (const rawEnvironment of rawEnvironments) {
    const normalized = normalizeEnvironmentDefinition(rawEnvironment, now);
    if (normalized) {
      environmentsById.set(normalized.id, normalized);
    }
  }

  let data: EnvironmentConfigData = {
    version: 2,
    environments: Array.from(environmentsById.values()),
    globalRuntimes: {
      canopy: null,
      agent: null,
      pipeline: null,
    },
    workspaceAssignments: [],
  };
  data = ensureDefaultEnvironments(data, now, names);

  data.environments = data.environments.map((environment) =>
    DEFAULT_ENVIRONMENT_ID_SET.has(environment.id)
      ? environment
      : { ...environment, isDefault: false, defaultKind: undefined },
  );

  const validIds = new Set(
    data.environments.map((environment) => environment.id),
  );
  data.environments = data.environments.map((environment) => ({
    ...environment,
    parentId:
      environment.parentId && validIds.has(environment.parentId)
        ? environment.parentId
        : null,
  }));

  const cyclicIds = findCycleEnvironmentIds(data.environments);
  if (cyclicIds.size > 0) {
    data.environments = data.environments.map((environment) =>
      cyclicIds.has(environment.id)
        ? { ...environment, parentId: null }
        : environment,
    );
  }
  data = ensureDefaultEnvironments(data, now, names);

  data.globalRuntimes = normalizeRuntimeAssignments(
    value.globalRuntimes,
    new Set(data.environments.map((environment) => environment.id)),
    true,
  );
  data.workspaceAssignments = normalizeWorkspaceAssignments(
    value.workspaceAssignments,
    new Set(data.environments.map((environment) => environment.id)),
    now,
  );

  return data;
}

export function resolveEnvironmentVariables<V>(
  config: EnvironmentConfigData<V>,
  environmentId: string | null | undefined,
): ResolvedEnvironment<V> {
  const byId = new Map(
    config.environments.map((environment) => [environment.id, environment]),
  );
  const leaf = environmentId ? byId.get(environmentId) : undefined;
  if (!leaf) {
    return {
      environmentId: null,
      environmentName: null,
      variables: [],
      applied: {},
      publicApplied: {},
      secretApplied: {},
      inheritedEnvironmentIds: [],
    };
  }

  const chain: EnvironmentDefinition<V>[] = [];
  const seen = new Set<string>();
  let current: EnvironmentDefinition<V> | undefined = leaf;
  while (current && !seen.has(current.id)) {
    chain.push(current);
    seen.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }

  const byKey = new Map<string, UserEnvironmentEntry<V>>();
  for (const environment of [...chain].reverse()) {
    for (const entry of environment.variables) {
      byKey.set(entry.key, entry);
    }
  }
  const { publicApplied, secretApplied } = splitAppliedUserEnvironment(
    Array.from(byKey.values()),
  );
  const applied = { ...publicApplied, ...secretApplied };

  return {
    environmentId: leaf.id,
    environmentName: leaf.name,
    variables: leaf.variables,
    publicApplied,
    secretApplied,
    applied,
    inheritedEnvironmentIds: chain
      .slice(1)
      .map((environment) => environment.id),
  };
}

export function resolveEnvironmentForRuntime<V>(
  config: EnvironmentConfigData<V>,
  request: ResolveEnvironmentRequest,
): ResolvedEnvironment<V> {
  const workspaceAssignment = request.workspaceId
    ? config.workspaceAssignments.find(
        (assignment) => assignment.workspaceId === request.workspaceId,
      )
    : undefined;
  const environmentId =
    workspaceAssignment?.runtimes[request.runtime] ??
    config.globalRuntimes[request.runtime];
  return resolveEnvironmentVariables(config, environmentId);
}

export function resolveEnvironmentSecretSlots(
  config: EnvironmentConfigData,
  request: ResolveEnvironmentRequest,
): Array<{ key: string; environmentId: string }> {
  const resolved = resolveEnvironmentForRuntime(config, request);
  const environmentId = resolved.environmentId;
  const appliedKeys = new Set(Object.keys(resolved.secretApplied));
  const byId = new Map(
    config.environments.map((environment) => [environment.id, environment]),
  );
  const chain: EnvironmentDefinition[] = [];
  const seen = new Set<string>();
  let environment = environmentId ? byId.get(environmentId) : undefined;
  while (environment && !seen.has(environment.id)) {
    chain.push(environment);
    seen.add(environment.id);
    environment = environment.parentId
      ? byId.get(environment.parentId)
      : undefined;
  }
  const byKey = new Map<
    string,
    { key: string; environmentId: string; secret: boolean }
  >();
  for (const item of chain.reverse()) {
    for (const entry of item.variables) {
      if (!isReservedUserEnvironmentKey(entry.key))
        byKey.set(entry.key, {
          key: entry.key,
          environmentId: item.id,
          secret: entry.secret === true,
        });
    }
  }
  return Array.from(byKey.values()).flatMap((entry) =>
    entry.secret && appliedKeys.has(entry.key)
      ? [{ key: entry.key, environmentId: entry.environmentId }]
      : [],
  );
}

export function stripActionEnvironment(
  env: Record<string, string | undefined>,
  prefixes: readonly string[],
): void {
  for (const prefix of prefixes) {
    delete env[`${prefix}_AGENT_SECRET_VALUES`];
    delete env[`${prefix}_PIPELINE_LEDGER_TOOLS`];
  }
}

export function stripHostChildEnvironment(
  env: Record<string, string | undefined>,
  prefixes: readonly string[],
  modAdmissionEnabled: boolean,
  windows: boolean,
): void {
  stripActionEnvironment(env, prefixes);
  delete env.CHROME_CRASHPAD_PIPE_NAME;
  if (modAdmissionEnabled) delete env.CLAUDE_CODE_PLUGIN_DIRS;
  if (!windows) return;
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (
      name === 'CHROME_CRASHPAD_PIPE_NAME' ||
      (modAdmissionEnabled && name === 'CLAUDE_CODE_PLUGIN_DIRS') ||
      prefixes.some(
        (prefix) =>
          name === `${prefix}_AGENT_SECRET_VALUES` ||
          name === `${prefix}_PIPELINE_LEDGER_TOOLS`,
      )
    )
      delete env[key];
  }
}
