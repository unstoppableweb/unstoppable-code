// ---------------------------------------------------------------------------
// The user's environment config: its shapes, normalization and runtime
// resolution (moved from desktop-shared, CAN-10295). Pure and browser-safe:
// no Node, Electron or brand imports. Desktop-shared re-exports it with the
// brand's default environment names bound; the daemon passes its own.
// ---------------------------------------------------------------------------

/**
 * Which editor the renderer presents by default for user-configured
 * environment variables. Both modes operate on the same persisted list of
 * `variables`; the mode only controls which UI is mounted first.
 */
export type UserEnvironmentUiMode = 'key-value' | 'bulk';

/**
 * Discriminates the three runtimes that can receive an environment
 * assignment. The renderer surfaces a separate slot for each runtime; the
 * backend resolves an effective environment per runtime at spawn time.
 */
export type EnvironmentRuntime = 'canopy' | 'agent' | 'pipeline';

/**
 * Classifies one of the four protected default environments. The `'overall'`
 * kind is the root default that the three runtime-scoped defaults inherit
 * from. These kinds are preserved verbatim by the backend and must not be
 * stripped or repurposed by a save payload.
 */
export type DefaultEnvironmentKind =
  | 'overall'
  | 'canopy'
  | 'agent'
  | 'pipeline';

/** A single user-configured environment variable. */
export interface UserEnvironmentEntry<V = string> {
  key: string;
  value: V;
  /**
   * When true, pipeline runtime resolution exposes this variable through
   * spawn-only secretEnv instead of persisted execution env. Other runtimes
   * still receive the variable as a normal process environment value.
   */
  secret?: boolean;
}

/**
 * A user-configurable environment. Environments form a tree: each has at
 * most one parent and inherits its parent's variables, with the child's own
 * variables overriding inherited ones at runtime resolution.
 *
 * `isDefault` marks the four protected seed environments
 * (see {@link DEFAULT_ENVIRONMENT_IDS}). Protected defaults may have their
 * `variables` and `uiMode` edited but their `id`, `name`, `parentId`,
 * `isDefault`, and `defaultKind` are kept at the canonical seed values.
 */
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

/**
 * Per-runtime environment id triple. Each slot points to the environment id
 * the runtime should resolve to, or `null` when no environment is assigned
 * for that runtime. The backend's resolver follows parent chains starting
 * from this id.
 */
export interface EnvironmentRuntimeAssignments {
  canopy: string | null;
  agent: string | null;
  pipeline: string | null;
}

/**
 * Override assignment for a specific workspace. The `workspaceId` is whatever
 * single identifier the renderer surfaces — `projectId` for single-repo
 * projects and `workspaceId` for multi-repo workspaces. The contract stores
 * it verbatim; runtime resolution compares it to whatever the spawning code
 * forwards.
 *
 * `runtimes` is `Partial` because a workspace may only override one runtime
 * slot and inherit the rest from {@link EnvironmentConfigData.globalRuntimes}.
 */
export interface WorkspaceEnvironmentAssignment {
  workspaceId: string;
  runtimes: Partial<EnvironmentRuntimeAssignments>;
  updatedAt: string;
}

/**
 * The full environment config: the tree of environments, the global runtime
 * assignment triple, and the list of per-workspace overrides. Main works on
 * the plaintext form; the wire carries `EnvironmentConfigView`, where
 * values marked secret are stored-secret values. Persisted file shapes (see
 * `PersistedEnvironmentConfigFile`) keep variables encrypted at rest.
 */
export interface EnvironmentConfigData<V = string> {
  version: 2;
  environments: EnvironmentDefinition<V>[];
  globalRuntimes: EnvironmentRuntimeAssignments;
  workspaceAssignments: WorkspaceEnvironmentAssignment[];
}

/**
 * Request shape for the backend's runtime environment resolver. Callers
 * supply the runtime slot to look up; the optional `workspaceId` matches the
 * key the renderer used when saving a workspace assignment.
 */
export interface ResolveEnvironmentRequest {
  values?: 'all' | 'public';
  workspaceId?: string;
  runtime: EnvironmentRuntime;
}

/**
 * Result of resolving an effective environment for a runtime slot. The
 * resolver walks the parent chain from the assigned environment up to the
 * root, merging variables with child-overrides-parent precedence, and
 * returns:
 *
 *  - `environmentId` / `environmentName`: the leaf environment that drives
 *    the resolution, or `null` when no environment is assigned for the slot.
 *  - `variables`: the leaf environment's own (unmerged) variables, useful
 *    for UI display.
 *  - `applied`: the merged key/value map ready to be spread into
 *    `process.env`. Reserved keys (see PATH) are excluded.
 *  - `inheritedEnvironmentIds`: ids walked above the leaf, leaf-most first.
 *    Empty when the leaf has no parent.
 */
export interface ResolvedEnvironment<V = string> {
  environmentId: string | null;
  environmentName: string | null;
  variables: UserEnvironmentEntry<V>[];
  publicApplied: Record<string, V>;
  secretApplied: Record<string, V>;
  applied: Record<string, V>;
  inheritedEnvironmentIds: string[];
}

/** The display name of each protected default environment. */
export type DefaultEnvironmentNames = Readonly<
  Record<DefaultEnvironmentKind, string>
>;

const VALID_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Stable ids the backend uses for the four protected default environments:
 * a single root (`overall`) and one child per runtime slot. The renderer
 * relies on these to identify default rows for the protected-name/protected-
 * delete guards; the backend seeds environments with these exact ids on
 * first run so saved {@link WorkspaceEnvironmentAssignment.runtimes} entries
 * survive across upgrades.
 *
 * The seed shape these constants drive:
 *  - `Overall`:   `parentId: null`,              `defaultKind: 'overall'`
 *  - `Canopy`:    `parentId: 'default-overall'`, `defaultKind: 'canopy'`
 *  - `Agents`:    `parentId: 'default-overall'`, `defaultKind: 'agent'`
 *  - `Pipelines`: `parentId: 'default-overall'`, `defaultKind: 'pipeline'`
 *
 * Seed `globalRuntimes` use these ids too:
 *  - `canopy:   'default-canopy'`
 *  - `agent:    'default-agent'`
 *  - `pipeline: 'default-pipeline'`
 */
export const DEFAULT_ENVIRONMENT_IDS = {
  overall: 'default-overall',
  canopy: 'default-canopy',
  agent: 'default-agent',
  pipeline: 'default-pipeline',
} as const;

export const DEFAULT_ENVIRONMENT_KIND_ORDER: readonly DefaultEnvironmentKind[] =
  ['overall', 'canopy', 'agent', 'pipeline'];

/**
 * Set of seeded default-environment ids, indexed by id for `has()` checks.
 * Exposed as a `ReadonlySet<string>` so renderer guards can ask
 * `DEFAULT_ENVIRONMENT_ID_SET.has(id)` without depending on the literal
 * union shape.
 */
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

/**
 * Environment variables that the user cannot override through this UI. PATH is
 * recomputed by `getEnhancedEnv()` to prepend Canopy's bundled bin directory,
 * so any user-supplied PATH would be silently lost — surface that as a hard
 * skip instead of letting users think it took effect.
 */
const RESERVED_KEYS: ReadonlySet<string> = new Set(['PATH']);

/** The default environment names, with the product's name for its own runtime. */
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

/**
 * Returns the seeded default environment id for a runtime slot. Used by the
 * backend to fall back to the seed when a saved global assignment points at
 * a stale id, and by the renderer to render runtime defaults.
 */
export function getDefaultEnvironmentIdForRuntime(
  runtime: EnvironmentRuntime,
): string {
  return DEFAULT_ENVIRONMENT_IDS[runtime];
}

/**
 * Returns the seeded default environment id for a default-environment
 * "kind" classifier. Symmetrical helper to
 * {@link getDefaultEnvironmentIdForRuntime} so the four protected defaults
 * can be looked up by either coordinate.
 */
export function getDefaultEnvironmentIdForKind(
  kind: DefaultEnvironmentKind,
): string {
  return DEFAULT_ENVIRONMENT_IDS[kind];
}

/** True if `key` is a syntactically valid env var name (POSIX-ish). */
export function isValidUserEnvironmentKey(key: string): boolean {
  return VALID_KEY_PATTERN.test(key);
}

/** True if `key` is reserved and must not be applied to spawned subprocesses. */
export function isReservedUserEnvironmentKey(key: string): boolean {
  return RESERVED_KEYS.has(key);
}

/**
 * Normalize structured entries: trim keys, drop invalid/empty/reserved keys,
 * and collapse duplicates with last-occurrence-wins semantics. Empty values
 * are preserved (users may want to clear a variable that exists in the parent
 * environment).
 */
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

/** Secret entries the runtime applies, with the environment that supplies each. */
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
