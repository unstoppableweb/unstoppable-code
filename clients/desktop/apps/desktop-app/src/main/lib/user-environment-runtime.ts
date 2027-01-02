import { codexProfileDigest } from '@canopy/execution-engine/node/codex-runtime/profile-digest-key';
import {
  legacyPatCiphertextGeneration,
  userEnvironmentForInjection,
} from '@canopy/core-runtime/node/vault';
import { readFileSync, statSync } from 'node:fs';
import type {
  EnvironmentConfigData,
  PersistedEnvironmentConfigFile,
  PersistedEnvironmentDefinition,
  ResolveEnvironmentRequest,
  UserEnvironmentEntry,
  UserEnvironmentUiMode,
} from '@canopy/desktop-shared/types';
import {
  getEnvironmentConfigFilePath,
  getInternalLegacySharedEnvironmentConfigFilePath,
  getLegacyEnvironmentConfigFilePath,
  getUserEnvironmentFilePath,
} from '@canopy/execution-engine/canopy-paths';
import {
  DEFAULT_ENVIRONMENT_IDS,
  createDefaultEnvironmentConfig,
  normalizeEnvironmentConfig,
  normalizeUserEnvironmentEntries,
  resolveEnvironmentForRuntime,
} from '@canopy/desktop-shared/lib/user-environment';
import {
  noteSpawnEnvironmentFailure,
  noteSpawnEnvironmentSuccess,
  registerUserEnvironmentInjector,
} from '../pipelines/config-paths';
import { isMissingFileError } from './fs-utils';
import { getSecretStoragePolicy } from './secure-storage-policy';
import {
  classifySpawnEnvironmentFailure,
  SpawnEnvironmentDataError,
} from './spawn-environment-failure';
import {
  noteObservedEnvironmentConfigGeneration,
  readEnvironmentConfig,
} from './user-environment-store';
import { initializeSpawnEnvironmentFailureReporting } from '../observability/spawn-environment-failure-reporter';

let cachedConfig: EnvironmentConfigData | null = null;
let cachedFileMtimeMs: number | null = null;
let cachedBackend: string | null = null;
let cachedRequiresDecryption = false;

interface ConfigRead {
  config: EnvironmentConfigData;
  requiresDecryption: boolean;
}
interface ReadContext {
  requiresDecryption: boolean;
}
let nextFileMtimeCheckAt = 0;
const FILE_MTIME_RECHECK_INTERVAL_MS = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUiMode(value: unknown): value is UserEnvironmentUiMode {
  return value === 'key-value' || value === 'bulk';
}

function decryptEntries(encryptedBase64: string): UserEnvironmentEntry[] {
  const decrypted = getSecretStoragePolicy({ forSpawn: true }).decrypt(
    Buffer.from(encryptedBase64, 'base64'),
  );
  const parsed: unknown = JSON.parse(decrypted);
  if (!Array.isArray(parsed))
    throw new SpawnEnvironmentDataError(
      'Invalid encrypted environment variables',
    );
  return normalizeUserEnvironmentEntries(
    parsed.filter(isRecord).map((entry) => ({
      key: entry.key,
      value: entry.value,
      secret: entry.secret,
    })),
  );
}

function extractEntries(
  data: {
    encrypted?: unknown;
    encryptedVariables?: unknown;
    plaintextVariables?: unknown;
    variables?: unknown;
  },
  context: ReadContext,
): UserEnvironmentEntry[] {
  if (typeof data.encrypted === 'string' && data.encrypted.length > 0) {
    context.requiresDecryption = true;
    return decryptEntries(data.encrypted);
  }
  if (
    typeof data.encryptedVariables === 'string' &&
    data.encryptedVariables.length > 0
  ) {
    context.requiresDecryption = true;
    return decryptEntries(data.encryptedVariables);
  }
  const fallback = Array.isArray(data.plaintextVariables)
    ? data.plaintextVariables
    : Array.isArray(data.variables)
      ? data.variables
      : [];
  return normalizeUserEnvironmentEntries(
    fallback.filter(isRecord).map((entry) => ({
      key: entry.key,
      value: entry.value,
      secret: entry.secret,
    })),
  );
}

function normalizePersistedEnvironment(
  environment: PersistedEnvironmentDefinition,
  context: ReadContext,
): PersistedEnvironmentDefinition & { variables: UserEnvironmentEntry[] } {
  return {
    ...environment,
    variables: extractEntries(environment, context),
  };
}

function isPersistedEnvironmentConfigFile(
  value: unknown,
): value is PersistedEnvironmentConfigFile {
  return (
    isRecord(value) &&
    value.version === 2 &&
    isRecord(value.data) &&
    Array.isArray(value.data.environments)
  );
}

function readLegacyConfigSync(
  now: string,
  context: ReadContext,
): EnvironmentConfigData {
  const config = createDefaultEnvironmentConfig(now);
  let raw: string;
  try {
    raw = readFileSync(getUserEnvironmentFilePath(), 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return config;
    throw error;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.data)) {
    return config;
  }
  const data = parsed.data;
  const uiMode = isUiMode(data.uiMode) ? data.uiMode : 'key-value';
  const variables = extractEntries(data, context);
  return {
    ...config,
    environments: config.environments.map((environment) =>
      environment.id === DEFAULT_ENVIRONMENT_IDS.overall
        ? { ...environment, uiMode, variables, updatedAt: now }
        : environment,
    ),
  };
}

function configFilePaths(): string[] {
  const internalLegacyPath = getInternalLegacySharedEnvironmentConfigFilePath();
  return [
    getEnvironmentConfigFilePath(),
    ...(internalLegacyPath ? [internalLegacyPath] : []),
    getLegacyEnvironmentConfigFilePath(),
  ];
}

function readConfigSync(): ConfigRead {
  const context: ReadContext = { requiresDecryption: false };
  const now = new Date().toISOString();
  const canonicalPath = getEnvironmentConfigFilePath();
  let rawBytes: Buffer | null = null;
  let readCanonical = false;
  for (const path of [...configFilePaths(), canonicalPath]) {
    try {
      rawBytes = readFileSync(path);
      readCanonical = path === canonicalPath;
      break;
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
  }
  if (rawBytes === null) {
    const config = readLegacyConfigSync(now, context);
    return { config, requiresDecryption: context.requiresDecryption };
  }
  const parsed: unknown = JSON.parse(rawBytes.toString('utf8'));
  if (!isPersistedEnvironmentConfigFile(parsed)) {
    throw new SpawnEnvironmentDataError('Invalid persisted environment config');
  }
  if (
    readCanonical &&
    typeof noteObservedEnvironmentConfigGeneration === 'function'
  ) {
    noteObservedEnvironmentConfigGeneration(
      legacyPatCiphertextGeneration(rawBytes),
    );
  }
  const config = normalizeEnvironmentConfig(
    {
      ...parsed.data,
      environments: parsed.data.environments.map((environment) =>
        normalizePersistedEnvironment(environment, context),
      ),
    },
    now,
  );
  return { config, requiresDecryption: context.requiresDecryption };
}

function currentMtime(): number | null {
  for (const path of [...configFilePaths(), getUserEnvironmentFilePath()]) {
    try {
      return statSync(path).mtimeMs;
    } catch (error) {
      if (!isMissingFileError(error)) return null;
    }
  }
  return null;
}

function loadEnvironmentConfig(): EnvironmentConfigData {
  const policy = getSecretStoragePolicy({ forSpawn: true });
  if (cachedConfig !== null && cachedRequiresDecryption) {
    policy.assertCanRead();
    if (policy.getStatus().backend !== cachedBackend) {
      invalidateUserEnvironmentInjectionCache();
    }
  }
  const now = Date.now();
  if (cachedConfig === null || now >= nextFileMtimeCheckAt) {
    const mtime = currentMtime();
    if (cachedConfig === null || mtime !== cachedFileMtimeMs) {
      const result = readConfigSync();
      cachedConfig = result.config;
      cachedRequiresDecryption = result.requiresDecryption;
      cachedBackend = result.requiresDecryption
        ? policy.getStatus().backend
        : null;
      cachedFileMtimeMs = mtime;
    }
    nextFileMtimeCheckAt = now + FILE_MTIME_RECHECK_INTERVAL_MS;
  }
  noteSpawnEnvironmentSuccess('user-environment');
  return (
    cachedConfig ?? createDefaultEnvironmentConfig(new Date().toISOString())
  );
}

function getEnvironmentConfigForInjection(): EnvironmentConfigData {
  try {
    return loadEnvironmentConfig();
  } catch (error) {
    invalidateUserEnvironmentInjectionCache();
    noteSpawnEnvironmentFailure(
      'user-environment',
      classifySpawnEnvironmentFailure(error),
    );
    return createDefaultEnvironmentConfig(new Date().toISOString());
  }
}

function getUserEnvironmentForInjection(
  context?: ResolveEnvironmentRequest,
): Record<string, string> {
  return userEnvironmentForInjection(
    getEnvironmentConfigForInjection(),
    context,
  );
}

export function canInheritLaunchVariables(
  matches: (key: string) => boolean,
): boolean {
  return (
    cachedConfig !== null &&
    !cachedConfig.environments.some((environment) =>
      environment.variables.some(({ key }) => matches(key)),
    )
  );
}

export interface CodexRuntimeEnvironmentProfile {
  environment: Record<string, string>;
  logicalWorkspaceEnvironmentId: string;
  secretVersionFingerprint?: string;
}

export function resolveCodexRuntimeEnvironmentProfile(
  request: ResolveEnvironmentRequest,
): CodexRuntimeEnvironmentProfile {
  const resolved = resolveEnvironmentForRuntime(
    getEnvironmentConfigForInjection(),
    request,
  );
  const secretEntries = Object.entries(resolved.secretApplied).sort(
    ([left], [right]) => left.localeCompare(right),
  );

  return {
    environment: resolved.applied,
    logicalWorkspaceEnvironmentId: `${request.runtime}:${resolved.environmentId ?? 'default'}`,
    ...(secretEntries.length > 0
      ? {
          secretVersionFingerprint: codexProfileDigest(
            JSON.stringify(secretEntries),
          ),
        }
      : {}),
  };
}

export function resolveRuntimeEnvironmentSecrets(
  request: ResolveEnvironmentRequest,
): Record<string, string> {
  return resolveEnvironmentForRuntime(loadEnvironmentConfig(), request)
    .secretApplied;
}

export function readSavedEnvironmentSecrets(): {
  name: string;
  value: string;
}[] {
  return loadEnvironmentConfig().environments.flatMap(({ variables }) =>
    variables.flatMap(({ key, value, secret }) =>
      secret === true ? [{ name: key, value }] : [],
    ),
  );
}

export function resolveRuntimeEnvironmentSecretValues(
  request: ResolveEnvironmentRequest,
): string[] {
  return Object.values(resolveRuntimeEnvironmentSecrets(request));
}

export function readPipelineAgentEnvironmentSecretValues(request: {
  readonly projectId?: string;
}): Promise<readonly string[]> {
  try {
    return Promise.resolve(
      resolveRuntimeEnvironmentSecretValues({
        runtime: 'pipeline',
        ...(request.projectId ? { workspaceId: request.projectId } : {}),
      }),
    );
  } catch (error) {
    noteSpawnEnvironmentFailure(
      'user-environment',
      classifySpawnEnvironmentFailure(error),
    );
    return Promise.reject(
      new Error(
        "Couldn't read the environment variables from your Settings, so the secrets in them can't be hidden.",
      ),
    );
  }
}

export function invalidateUserEnvironmentInjectionCache(): void {
  cachedConfig = null;
  cachedFileMtimeMs = null;
  cachedBackend = null;
  cachedRequiresDecryption = false;
  nextFileMtimeCheckAt = 0;
}

let initialized = false;

export function initializeUserEnvironmentRuntime(): void {
  if (initialized) return;
  initialized = true;
  initializeSpawnEnvironmentFailureReporting();
  registerUserEnvironmentInjector(getUserEnvironmentForInjection);
  void readEnvironmentConfig()
    .then(() => {
      invalidateUserEnvironmentInjectionCache();
      getEnvironmentConfigForInjection();
    })
    .catch(() => {
      invalidateUserEnvironmentInjectionCache();
    });
}
