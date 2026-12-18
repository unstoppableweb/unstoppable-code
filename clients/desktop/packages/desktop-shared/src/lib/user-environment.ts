// ---------------------------------------------------------------------------
// Shared helpers for user-configured environment variables.
//
// Consumed by:
//   - the renderer's top-level Environments page, workspace Environment tabs,
//     and shared variable editors (load/save, bulk<->key-value conversion,
//     validation),
//   - the main-process environment-config IPC handler (normalization on
//     read/write),
//   - pipelines/config-paths.ts where `getEnhancedEnv()` merges the user
//     values into the env handed to every spawned subprocess.
//
// Functions are pure and have no Node/Electron/React dependencies.
// ---------------------------------------------------------------------------

import type {
  DefaultEnvironmentKind,
  EnvironmentConfigData,
  EnvironmentDefinition,
  EnvironmentUsage,
  EnvironmentValue,
  UserEnvironmentData,
  UserEnvironmentEntry,
  UserEnvironmentUiMode,
} from '@canopy/execution-engine/types/user-environment';
import { BRAND } from '@canopy/brand/current';
import {
  DEFAULT_ENVIRONMENT_ID_SET,
  DEFAULT_ENVIRONMENT_IDS,
  DEFAULT_ENVIRONMENT_KIND_ORDER,
  DEFAULT_ENVIRONMENT_PARENTS,
  USER_ENVIRONMENT_RUNTIMES as RUNTIMES,
  createDefaultEnvironmentConfig as createDefaultEnvironmentConfigNamed,
  defaultEnvironmentNames,
  ensureDefaultEnvironments as ensureDefaultEnvironmentsNamed,
  findCycleEnvironmentIds,
  isReservedUserEnvironmentKey,
  isValidUserEnvironmentKey,
  normalizeEnvironmentConfig as normalizeEnvironmentConfigNamed,
  normalizeUserEnvironmentEntries,
} from '@canopy/core-runtime/user-environment';

// The config normalization and resolver chain moved to core-runtime
// (CAN-10295) so the daemon shares it; importers keep this path.
export {
  DEFAULT_ENVIRONMENT_ID_SET,
  DEFAULT_ENVIRONMENT_IDS,
  DEFAULT_ENVIRONMENT_KIND_ORDER,
  getDefaultEnvironmentIdForKind,
  getDefaultEnvironmentIdForRuntime,
  isReservedUserEnvironmentKey,
  isValidUserEnvironmentKey,
  normalizeUserEnvironmentEntries,
  resolveEnvironmentForRuntime,
  resolveEnvironmentSecretSlots,
  resolveEnvironmentVariables,
  splitAppliedUserEnvironment,
} from '@canopy/core-runtime/user-environment';

const DEFAULT_ENVIRONMENT_NAMES = defaultEnvironmentNames(BRAND.shortName);

const DEFAULT_ENVIRONMENT_KIND_SORT_INDEX = new Map<
  DefaultEnvironmentKind,
  number
>(DEFAULT_ENVIRONMENT_KIND_ORDER.map((kind, index) => [kind, index]));

const ASSIGNED_ENVIRONMENT_DELETE_MESSAGE =
  'Assigned environments cannot be deleted. Remove its runtime assignments first.';
const PARENT_ENVIRONMENT_DELETE_MESSAGE =
  'Parent environments cannot be deleted while another environment inherits from them.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUiMode(value: unknown): value is UserEnvironmentUiMode {
  return value === 'key-value' || value === 'bulk';
}

export function createDefaultEnvironmentConfig(
  now: string,
): EnvironmentConfigData {
  return createDefaultEnvironmentConfigNamed(now, DEFAULT_ENVIRONMENT_NAMES);
}

export function ensureDefaultEnvironments(
  data: EnvironmentConfigData,
  now: string,
): EnvironmentConfigData {
  return ensureDefaultEnvironmentsNamed(data, now, DEFAULT_ENVIRONMENT_NAMES);
}

export function normalizeEnvironmentConfig(
  value: unknown,
  now: string,
): EnvironmentConfigData {
  return normalizeEnvironmentConfigNamed(value, now, DEFAULT_ENVIRONMENT_NAMES);
}

export function getEnvironmentSortOrder(
  environment: Pick<
    EnvironmentDefinition,
    'defaultKind' | 'id' | 'isDefault' | 'name'
  >,
): number {
  if (!environment.isDefault) {
    return Number.POSITIVE_INFINITY;
  }

  if (environment.defaultKind) {
    return (
      DEFAULT_ENVIRONMENT_KIND_SORT_INDEX.get(environment.defaultKind) ??
      Number.POSITIVE_INFINITY
    );
  }

  const matchingKind = DEFAULT_ENVIRONMENT_KIND_ORDER.find(
    (kind) => DEFAULT_ENVIRONMENT_IDS[kind] === environment.id,
  );
  return matchingKind
    ? (DEFAULT_ENVIRONMENT_KIND_SORT_INDEX.get(matchingKind) ??
        Number.POSITIVE_INFINITY)
    : Number.POSITIVE_INFINITY;
}

export function compareEnvironmentDefinitions<V extends EnvironmentValue>(
  a: EnvironmentDefinition<V>,
  b: EnvironmentDefinition<V>,
): number {
  const aOrder = getEnvironmentSortOrder(a);
  const bOrder = getEnvironmentSortOrder(b);
  if (aOrder !== bOrder) {
    return aOrder < bOrder ? -1 : 1;
  }

  if (a.isDefault !== b.isDefault) {
    return a.isDefault ? -1 : 1;
  }

  const nameDelta = a.name.localeCompare(b.name);
  return nameDelta !== 0 ? nameDelta : a.id.localeCompare(b.id);
}

export const DEFAULT_USER_ENVIRONMENT: UserEnvironmentData = {
  uiMode: 'key-value',
  variables: [],
};

function stripSurroundingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * Parse a bulk `KEY=VALUE` text block into structured entries.
 *
 * - Blank lines and lines starting with `#` (after optional whitespace) are
 *   ignored.
 * - Leading `export ` is stripped so users can paste shell-style snippets.
 * - Values may be wrapped in matching single or double quotes; quotes are
 *   removed and inner content is taken verbatim (no escape sequence handling).
 * - Lines without `=` or with an invalid key are dropped (no exceptions).
 *
 * Duplicate keys: last occurrence wins.
 */
export function parseBulkEnvironment(text: string): UserEnvironmentEntry[] {
  const lines = text.split(/\r?\n/);
  const byKey = new Map<string, string>();

  for (const rawLine of lines) {
    let line = rawLine.trimStart();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }

    if (line.startsWith('export ')) {
      line = line.slice('export '.length).trimStart();
    }

    const equalsIndex = line.indexOf('=');
    if (equalsIndex <= 0) {
      continue;
    }

    const key = line.slice(0, equalsIndex).trim();
    if (!isValidUserEnvironmentKey(key)) {
      continue;
    }

    const value = stripSurroundingQuotes(line.slice(equalsIndex + 1));
    byKey.set(key, value);
  }

  const entries: UserEnvironmentEntry[] = [];
  byKey.forEach((value, key) => {
    entries.push({ key, value });
  });
  return entries;
}

/** Serialize structured entries back to a bulk `KEY=VALUE` text block. */
export function serializeBulkEnvironment(
  entries: ReadonlyArray<UserEnvironmentEntry>,
): string {
  return entries.map((entry) => `${entry.key}=${entry.value}`).join('\n');
}

/**
 * Normalize an unknown shape (parsed JSON from disk, or partial input from an
 * IPC caller) into a valid `UserEnvironmentData` object. Invalid fields fall
 * back to defaults; this function never throws.
 */
export function normalizeUserEnvironment(value: unknown): UserEnvironmentData {
  if (!isRecord(value)) {
    return {
      uiMode: DEFAULT_USER_ENVIRONMENT.uiMode,
      variables: [],
    };
  }

  const uiMode = isUiMode(value.uiMode)
    ? value.uiMode
    : DEFAULT_USER_ENVIRONMENT.uiMode;

  const rawVariables = Array.isArray(value.variables) ? value.variables : [];
  const variables = normalizeUserEnvironmentEntries(
    rawVariables.filter(isRecord).map((entry) => ({
      key: entry.key,
      value: entry.value,
      secret: entry.secret,
    })),
  );

  return { uiMode, variables };
}

/**
 * Project the user's variables into a plain `Record<string, string>` ready to
 * be merged into `process.env`. Reserved keys (e.g. PATH) are dropped so they
 * cannot silently break Canopy's bundled-bin PATH handling.
 */
export function toAppliedUserEnvironment<V extends EnvironmentValue>(
  entries: ReadonlyArray<UserEnvironmentEntry<V>>,
): Record<string, V> {
  const applied: Record<string, V> = {};
  for (const entry of entries) {
    if (isReservedUserEnvironmentKey(entry.key)) {
      continue;
    }
    applied[entry.key] = entry.value;
  }
  return applied;
}

export function validateEnvironmentConfig<V extends EnvironmentValue>(
  config: EnvironmentConfigData<V>,
): { ok: true } | { ok: false; message: string } {
  if (!isRecord(config) || config.version !== 2) {
    return { ok: false, message: 'Invalid environment config version.' };
  }

  const ids = new Set<string>();
  for (const environment of config.environments) {
    if (!environment.id || ids.has(environment.id)) {
      return { ok: false, message: 'Environment ids must be unique.' };
    }
    if (
      !DEFAULT_ENVIRONMENT_ID_SET.has(environment.id) &&
      (environment.isDefault === true || environment.defaultKind !== undefined)
    ) {
      return {
        ok: false,
        message: 'Only seeded default environments can be marked as default.',
      };
    }
    ids.add(environment.id);
    for (const entry of environment.variables) {
      const key = entry.key.trim();
      if (!isValidUserEnvironmentKey(key)) {
        return {
          ok: false,
          message: `Invalid environment variable key: ${entry.key}`,
        };
      }
      if (isReservedUserEnvironmentKey(key)) {
        return {
          ok: false,
          message: `${key} cannot be configured as an environment variable.`,
        };
      }
    }
  }

  for (const kind of ['overall', 'canopy', 'agent', 'pipeline'] as const) {
    const environment = config.environments.find(
      (candidate) => candidate.id === DEFAULT_ENVIRONMENT_IDS[kind],
    );
    if (
      !environment ||
      environment.isDefault !== true ||
      environment.defaultKind !== kind
    ) {
      return {
        ok: false,
        message: `${DEFAULT_ENVIRONMENT_NAMES[kind]} is protected and cannot be removed or repurposed.`,
      };
    }
    if (environment.parentId !== DEFAULT_ENVIRONMENT_PARENTS[kind]) {
      return {
        ok: false,
        message: `${DEFAULT_ENVIRONMENT_NAMES[kind]} has a protected parent assignment.`,
      };
    }
  }

  for (const environment of config.environments) {
    if (environment.parentId && !ids.has(environment.parentId)) {
      return {
        ok: false,
        message: `${environment.name} has an unknown parent environment.`,
      };
    }
  }

  if (findCycleEnvironmentIds(config.environments).size > 0) {
    return {
      ok: false,
      message: 'Environment inheritance cannot contain a cycle.',
    };
  }

  for (const runtime of RUNTIMES) {
    const environmentId = config.globalRuntimes[runtime];
    if (!environmentId || !ids.has(environmentId)) {
      return {
        ok: false,
        message: `Global ${runtime} runtime must reference an existing environment.`,
      };
    }
  }

  for (const assignment of config.workspaceAssignments) {
    for (const runtime of RUNTIMES) {
      const environmentId = assignment.runtimes[runtime];
      if (
        environmentId !== undefined &&
        environmentId !== null &&
        !ids.has(environmentId)
      ) {
        return {
          ok: false,
          message: `Workspace ${assignment.workspaceId} ${runtime} runtime references an unknown environment.`,
        };
      }
    }
  }

  return { ok: true };
}

function isEnvironmentAssigned<V extends EnvironmentValue>(
  config: EnvironmentConfigData<V>,
  environmentId: string,
): boolean {
  for (const runtime of RUNTIMES) {
    if (config.globalRuntimes[runtime] === environmentId) {
      return true;
    }
  }

  for (const assignment of config.workspaceAssignments) {
    for (const runtime of RUNTIMES) {
      if (assignment.runtimes[runtime] === environmentId) {
        return true;
      }
    }
  }

  return false;
}

function isEnvironmentParent<V extends EnvironmentValue>(
  config: EnvironmentConfigData<V>,
  environmentId: string,
): boolean {
  return config.environments.some(
    (environment) => environment.parentId === environmentId,
  );
}

export function validateEnvironmentConfigUpdate<
  P extends EnvironmentValue,
  N extends EnvironmentValue,
>(
  previous: EnvironmentConfigData<P>,
  next: EnvironmentConfigData<N>,
): { ok: true } | { ok: false; message: string } {
  const nextIds = new Set(
    next.environments.map((environment) => environment.id),
  );
  for (const environment of previous.environments) {
    if (nextIds.has(environment.id)) {
      continue;
    }
    if (DEFAULT_ENVIRONMENT_ID_SET.has(environment.id)) {
      continue;
    }

    if (isEnvironmentAssigned(next, environment.id)) {
      return { ok: false, message: ASSIGNED_ENVIRONMENT_DELETE_MESSAGE };
    }

    if (isEnvironmentParent(next, environment.id)) {
      return { ok: false, message: PARENT_ENVIRONMENT_DELETE_MESSAGE };
    }
  }

  const nextValidation = validateEnvironmentConfig(next);
  if (!nextValidation.ok) {
    return nextValidation;
  }

  return { ok: true };
}

export function getEnvironmentUsage<V extends EnvironmentValue>(
  config: EnvironmentConfigData<V>,
  workspaces: ReadonlyArray<{
    id?: string;
    workspaceId?: string;
    name?: string;
  }> = [],
): EnvironmentUsage[] {
  const workspaceNames = new Map<string, string>();
  for (const workspace of workspaces) {
    const id = workspace.workspaceId ?? workspace.id;
    if (id && workspace.name) {
      workspaceNames.set(id, workspace.name);
    }
  }

  const usage: EnvironmentUsage[] = [];
  for (const runtime of RUNTIMES) {
    const environmentId = config.globalRuntimes[runtime];
    if (environmentId) {
      usage.push({ environmentId, kind: 'global-runtime', runtime });
    }
  }
  for (const assignment of config.workspaceAssignments) {
    for (const runtime of RUNTIMES) {
      const environmentId = assignment.runtimes[runtime];
      if (environmentId) {
        usage.push({
          environmentId,
          kind: 'workspace-runtime',
          runtime,
          workspaceId: assignment.workspaceId,
          workspaceName: workspaceNames.get(assignment.workspaceId),
        });
      }
    }
  }
  for (const environment of config.environments) {
    if (environment.parentId) {
      usage.push({
        environmentId: environment.parentId,
        kind: 'parent',
        childEnvironmentId: environment.id,
      });
    }
  }
  return usage;
}
