import { readFile } from 'node:fs/promises';
import { legacyPatCiphertextGeneration } from '@canopy/core-runtime/node/vault';
import type {
  ConfigEnvironmentSaveParams,
  CoreConfigPersistedEnvironmentDefinition,
  CoreConfigPersistedEnvironmentFile,
} from '@canopy/protocol/canopy-core';
import type {
  EnvironmentConfigData,
  EnvironmentConfigView,
  LoadEnvironmentConfigSuccessResponse,
  SaveEnvironmentConfigSuccessResponse,
  UserEnvironmentData,
  UserEnvironmentEntry,
  UserEnvironmentUiMode,
} from '@canopy/desktop-shared/types';
import {
  getEnvironmentConfigFilePath,
  getLegacyEnvironmentConfigFilePath,
  getUserEnvironmentFilePath,
} from '@canopy/execution-engine/canopy-paths';
import {
  DEFAULT_ENVIRONMENT_IDS,
  DEFAULT_USER_ENVIRONMENT,
  createDefaultEnvironmentConfig,
  normalizeEnvironmentConfig,
  normalizeUserEnvironmentEntries,
  validateEnvironmentConfigUpdate,
} from '@canopy/desktop-shared/lib/user-environment';
import {
  getEnvironmentValueWritePolicy,
  type EnvironmentValueWritePolicy,
} from './secure-storage-policy';
import {
  isPersistedEnvironmentConfigFile,
  normalizePersistedFile,
  projectEnvironmentConfig,
  resolveEnvironmentConfigInput,
  tryDecryptEntries,
} from './user-environment-persisted';
import { daemonCredentialRoute } from '../canopy-runtime/daemon-credential-route';
import { saveEnvironmentConfigInDaemon } from '../canopy-runtime/daemon-environment-config-route';

const USER_ENVIRONMENT_FILE_VERSION = 1;

interface LegacyEnvironmentRead {
  data: UserEnvironmentData;
  canPersistMigration: boolean;
  encryptedVariablesUnavailable: boolean;
}

interface EnvironmentConfigReadState {
  readonly data: EnvironmentConfigData;
  readonly generation: string | null;
  readonly fromLegacyEnvironmentConfig: boolean;
}

let writeQueue: Promise<void> = Promise.resolve();
let pendingUncertainGenerationBaseline: string | null | undefined;
const reconciledCommitListeners = new Set<() => Promise<void> | void>();

/**
 * Subscribe to post-uncertain-save reconciliation so active runtimes
 * (injection cache, delegations, Ollama sessions) refresh immediately on an
 * uncertain outcome or whenever a late-finishing daemon install is observed.
 */
export function onEnvironmentConfigReconciledCommit(
  listener: () => Promise<void> | void,
): () => void {
  reconciledCommitListeners.add(listener);
  return (): void => {
    reconciledCommitListeners.delete(listener);
  };
}

async function notifyActiveRuntimeRefresh(): Promise<void> {
  for (const listener of Array.from(reconciledCommitListeners)) {
    try {
      await listener();
    } catch {
      // Best-effort runtime refresh must never break environment reads or errors.
    }
  }
}

/**
 * Called by both async (`readCurrentEnvironmentConfigFile`) and sync
 * (`user-environment-runtime.ts`) readers of `<secure>/environments.json` so a
 * late-finishing daemon install after an uncertain reply reseeds the vault
 * mirror and refreshes active runtimes strictly once without replaying writes.
 */
export function noteObservedEnvironmentConfigGeneration(
  generation: string,
): void {
  if (
    pendingUncertainGenerationBaseline !== undefined &&
    generation !== pendingUncertainGenerationBaseline
  ) {
    pendingUncertainGenerationBaseline = undefined;
    void daemonCredentialRoute.seedFamily('user-environment-secrets');
    void notifyActiveRuntimeRefresh();
  }
}

/** The submitted config breaks a rule the user can fix; not a defect. */
export class EnvironmentConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentConfigValidationError';
  }
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUiMode(value: unknown): value is UserEnvironmentUiMode {
  return value === 'key-value' || value === 'bulk';
}

function getEncryptionAvailable(): boolean {
  return getEnvironmentValueWritePolicy().encryptionAvailable;
}

function extractLegacyEntries(data: {
  encrypted?: unknown;
  plaintextVariables?: unknown;
  variables?: unknown;
}): {
  variables: UserEnvironmentEntry[];
  canPersistMigration: boolean;
  encryptedVariablesUnavailable: boolean;
} {
  if (typeof data.encrypted === 'string' && data.encrypted.length > 0) {
    const decrypted = tryDecryptEntries(data.encrypted);
    return {
      variables: decrypted.entries,
      canPersistMigration: decrypted.ok,
      encryptedVariablesUnavailable: !decrypted.ok,
    };
  }
  const fallback = Array.isArray(data.plaintextVariables)
    ? data.plaintextVariables
    : Array.isArray(data.variables)
      ? data.variables
      : [];
  return {
    variables: normalizeUserEnvironmentEntries(
      fallback.filter(isRecord).map((entry) => ({
        key: entry.key,
        value: entry.value,
        secret: entry.secret,
      })),
    ),
    canPersistMigration: true,
    encryptedVariablesUnavailable: false,
  };
}

function parseLegacyEnvironmentFile(value: unknown): LegacyEnvironmentRead {
  if (
    !isRecord(value) ||
    value.version !== USER_ENVIRONMENT_FILE_VERSION ||
    !isRecord(value.data)
  ) {
    return {
      data: { ...DEFAULT_USER_ENVIRONMENT, variables: [] },
      canPersistMigration: false,
      encryptedVariablesUnavailable: false,
    };
  }

  const legacyEntries = extractLegacyEntries(value.data);
  return {
    data: {
      uiMode: isUiMode(value.data.uiMode) ? value.data.uiMode : 'key-value',
      variables: legacyEntries.variables,
    },
    canPersistMigration: legacyEntries.canPersistMigration,
    encryptedVariablesUnavailable: legacyEntries.encryptedVariablesUnavailable,
  };
}

async function readLegacyUserEnvironmentFile(): Promise<LegacyEnvironmentRead | null> {
  let raw: string;
  try {
    raw = await readFile(getUserEnvironmentFilePath(), 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw new Error(
      `Legacy store read failed (${reportedReadErrorCode(error)})`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      data: { ...DEFAULT_USER_ENVIRONMENT, variables: [] },
      canPersistMigration: false,
      encryptedVariablesUnavailable: false,
    };
  }
  return parseLegacyEnvironmentFile(parsed);
}

async function readLegacyEnvironmentConfigFile(): Promise<EnvironmentConfigData | null> {
  let raw: string;
  try {
    raw = await readFile(getLegacyEnvironmentConfigFilePath(), 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw new Error(
      `Legacy store read failed (${reportedReadErrorCode(error)})`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPersistedEnvironmentConfigFile(parsed)) {
    return null;
  }
  return normalizePersistedFile(parsed, new Date().toISOString());
}

function assertLegacyVariablesAvailable(
  legacy: LegacyEnvironmentRead | null,
): void {
  if (!legacy?.encryptedVariablesUnavailable) {
    return;
  }
  throw new Error(
    'OS encryption unavailable — cannot safely read encrypted legacy environment variables.',
  );
}

function configFromLegacy(
  legacy: LegacyEnvironmentRead | null,
  now: string,
): EnvironmentConfigData {
  const config = createDefaultEnvironmentConfig(now);
  if (!legacy) {
    return config;
  }

  return {
    ...config,
    environments: config.environments.map((environment) =>
      environment.id === DEFAULT_ENVIRONMENT_IDS.overall
        ? {
            ...environment,
            uiMode: legacy.data.uiMode,
            variables: legacy.data.variables,
            updatedAt: now,
          }
        : environment,
    ),
  };
}

function serializeEnvironment(
  environment: EnvironmentConfigData['environments'][number],
  writePolicy: EnvironmentValueWritePolicy,
): CoreConfigPersistedEnvironmentDefinition {
  const base = {
    id: environment.id,
    name: environment.name,
    parentId: environment.parentId,
    isDefault: environment.isDefault,
    ...(environment.defaultKind !== undefined
      ? { defaultKind: environment.defaultKind }
      : {}),
    uiMode: environment.uiMode,
    createdAt: environment.createdAt,
    updatedAt: environment.updatedAt,
  };
  const encoded = writePolicy.encode(JSON.stringify(environment.variables));
  if (encoded.kind === 'encrypted') {
    return {
      ...base,
      encryptedVariables: encoded.value.toString('base64'),
    };
  }
  return {
    ...base,
    plaintextVariables: environment.variables.map((entry) => ({
      key: entry.key,
      value: entry.value,
      ...(entry.secret !== undefined ? { secret: entry.secret } : {}),
    })),
  };
}

const REPORTED_READ_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EISDIR',
  'ENOTDIR',
  'EBUSY',
  'EAGAIN',
  'ELOOP',
  'ENAMETOOLONG',
  'ESTALE',
]);

function reportedReadErrorCode(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined;
  return typeof code === 'string' && REPORTED_READ_ERROR_CODES.has(code)
    ? code
    : 'UNKNOWN';
}

async function readCurrentEnvironmentConfigFile(now: string): Promise<
  | {
      readonly status: 'current';
      readonly value: EnvironmentConfigData;
      readonly generation: string;
    }
  | { readonly status: 'absent' }
> {
  let raw: Buffer;
  try {
    raw = await readFile(getEnvironmentConfigFilePath());
  } catch (error) {
    if (isMissingFileError(error)) {
      return { status: 'absent' };
    }
    throw new Error(
      `Secure store read failed (${reportedReadErrorCode(error)})`,
    );
  }
  const generation = legacyPatCiphertextGeneration(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('Invalid persisted environment config');
  }
  if (!isPersistedEnvironmentConfigFile(parsed)) {
    throw new Error('Invalid persisted environment config');
  }
  noteObservedEnvironmentConfigGeneration(generation);
  return {
    status: 'current',
    value: normalizePersistedFile(parsed, now),
    generation,
  };
}

async function readEnvironmentConfigDataWithGeneration(
  options: { persistLegacyMigration?: boolean } = {},
): Promise<EnvironmentConfigReadState> {
  const persistLegacyMigration = options.persistLegacyMigration ?? true;
  const now = new Date().toISOString();
  const current = await readCurrentEnvironmentConfigFile(now);
  if (current.status === 'current') {
    return {
      data: current.value,
      generation: current.generation,
      fromLegacyEnvironmentConfig: false,
    };
  }

  const legacyConfig = await readLegacyEnvironmentConfigFile();
  if (legacyConfig) {
    if (persistLegacyMigration) {
      try {
        const persisted = await persistEnvironmentConfig(legacyConfig, {
          expectedGeneration: null,
          removeLegacyDataFile: true,
        });
        return {
          data: legacyConfig,
          generation: persisted.generation,
          fromLegacyEnvironmentConfig: false,
        };
      } catch {
        // Another concurrent reader or save may have already migrated
        // `<secure>/environments.json` and caused our CAS to conflict.
        const raced = await readCurrentEnvironmentConfigFile(now);
        if (raced.status === 'current') {
          return {
            data: raced.value,
            generation: raced.generation,
            fromLegacyEnvironmentConfig: false,
          };
        }
      }
    }
    return {
      data: legacyConfig,
      generation: null,
      fromLegacyEnvironmentConfig: true,
    };
  }

  // Another concurrent reader may have migrated and removed
  // `<data>/environments.json` between our initial read and checking legacy.
  // Re-read the canonical file before falling through to v1 or defaults.
  const migratedAfterLegacy = await readCurrentEnvironmentConfigFile(now);
  if (migratedAfterLegacy.status === 'current') {
    return {
      data: migratedAfterLegacy.value,
      generation: migratedAfterLegacy.generation,
      fromLegacyEnvironmentConfig: false,
    };
  }

  const legacy = await readLegacyUserEnvironmentFile();
  assertLegacyVariablesAvailable(legacy);
  const migrated = configFromLegacy(legacy, now);
  if (legacy?.canPersistMigration && persistLegacyMigration) {
    try {
      const persisted = await persistEnvironmentConfig(migrated, {
        expectedGeneration: null,
      });
      return {
        data: migrated,
        generation: persisted.generation,
        fromLegacyEnvironmentConfig: false,
      };
    } catch {
      const raced = await readCurrentEnvironmentConfigFile(now);
      if (raced.status === 'current') {
        return {
          data: raced.value,
          generation: raced.generation,
          fromLegacyEnvironmentConfig: false,
        };
      }
    }
  }
  return {
    data: migrated,
    generation: null,
    fromLegacyEnvironmentConfig: false,
  };
}

/** Plaintext for main's own consumers; never reply with it over IPC. */
export async function readEnvironmentConfig(): Promise<{
  data: EnvironmentConfigData;
  encryptionAvailable: boolean;
}> {
  return {
    data: (await readEnvironmentConfigDataWithGeneration()).data,
    encryptionAvailable: getEncryptionAvailable(),
  };
}

/** The reply form: values marked secret are stored-secret values. */
export async function readEnvironmentConfigView(): Promise<LoadEnvironmentConfigSuccessResponse> {
  const { data, encryptionAvailable } = await readEnvironmentConfig();
  return { data: projectEnvironmentConfig(data), encryptionAvailable };
}

/**
 * Saves a config whose kept stored secrets resolve against the config on
 * disk, inside the write queue, routes the write through core-daemon, and
 * replies with the saved view.
 */
export async function writeEnvironmentConfig(
  next: EnvironmentConfigView,
): Promise<SaveEnvironmentConfigSuccessResponse> {
  const writeOperation = writeQueue.then(
    async (): Promise<SaveEnvironmentConfigSuccessResponse> => {
      const currentState = await readEnvironmentConfigDataWithGeneration({
        persistLegacyMigration: false,
      });
      const resolved = resolveEnvironmentConfigInput(next, currentState.data);
      const updateValidation = validateEnvironmentConfigUpdate(
        currentState.data,
        resolved,
      );
      if (!updateValidation.ok) {
        throw new EnvironmentConfigValidationError(updateValidation.message);
      }

      const normalized = normalizeEnvironmentConfig(
        resolved,
        new Date().toISOString(),
      );
      const saved = await persistEnvironmentConfigUnlocked(normalized, {
        expectedGeneration: currentState.generation,
        ...(currentState.fromLegacyEnvironmentConfig
          ? { removeLegacyDataFile: true }
          : {}),
      });
      return {
        ok: true,
        data: projectEnvironmentConfig(saved.data),
        encryptionAvailable: saved.encryptionAvailable,
      };
    },
  );
  writeQueue = writeOperation.then(
    () => undefined,
    () => undefined,
  );
  return writeOperation;
}

interface PersistedEnvironmentConfig {
  data: EnvironmentConfigData;
  encryptionAvailable: boolean;
  generation: string;
}

function isUncertainSaveError(error: unknown): boolean {
  if (!isRecord(error) || !isRecord(error.payload)) return false;
  return (
    isRecord(error.payload.details) &&
    error.payload.details.effects === 'unknown'
  );
}

async function persistEnvironmentConfigUnlocked(
  normalized: EnvironmentConfigData,
  options: {
    readonly expectedGeneration: string | null;
    readonly removeLegacyDataFile?: boolean;
  },
): Promise<PersistedEnvironmentConfig> {
  const writePolicy = getEnvironmentValueWritePolicy();
  const encryptionAvailable = writePolicy.encryptionAvailable;
  const file = buildPersistedEnvironmentFile(normalized, writePolicy);
  const params: ConfigEnvironmentSaveParams = {
    file,
    expectedGeneration: options.expectedGeneration,
    ...(options.removeLegacyDataFile === true
      ? { removeLegacyDataFile: true }
      : {}),
  };

  let saved: { readonly generation: string };
  try {
    saved = await saveEnvironmentConfigInDaemon(params);
  } catch (error) {
    // If the save outcome is uncertain (lost reply, timeout, lease expiry/move
    // after install, or post-install directory flush failure), inspect the
    // canonical file without replaying the write. If disk already moved to a
    // new generation, reseed the daemon's vault mirror and refresh active
    // runtimes immediately; otherwise arm late reconciliation so an in-flight
    // async replacement that finishes shortly afterward is still reconciled.
    if (isUncertainSaveError(error)) {
      // Arm late-install detection synchronously BEFORE any await so both the
      // immediate reconciliation read and any concurrent reader observe and
      // consume the same pending baseline strictly once (reseeding the vault
      // mirror and triggering runtime refresh). Never await runtime refresh
      // (which may call a stalled daemon RPC such as Ollama) while holding
      // `writeQueue`; listeners still invalidate the sync injection cache
      // synchronously before their first await.
      pendingUncertainGenerationBaseline = options.expectedGeneration;
      await readCurrentEnvironmentConfigFile(new Date().toISOString()).catch(
        () => null,
      );
      if (pendingUncertainGenerationBaseline !== undefined) {
        // Disk has not yet advanced past the baseline: refresh active runtimes
        // immediately (without blocking `writeQueue`) while keeping late
        // reconciliation armed for subsequent async and sync reads.
        void notifyActiveRuntimeRefresh();
      }
    }
    throw error;
  }
  pendingUncertainGenerationBaseline = undefined;
  // Core-daemon is the sole writer of `<secure>/environments.json` (saves and
  // both legacy migrations). Refresh the daemon's `user-environment-secrets`
  // vault mirror immediately so daemon-composed launches observe the new
  // generation without waiting for the next attach.
  void daemonCredentialRoute.seedFamily('user-environment-secrets');

  return {
    data: normalized,
    encryptionAvailable,
    generation: saved.generation,
  };
}

function buildPersistedEnvironmentFile(
  normalized: EnvironmentConfigData,
  writePolicy: EnvironmentValueWritePolicy = getEnvironmentValueWritePolicy(),
): CoreConfigPersistedEnvironmentFile {
  return {
    version: 2,
    data: {
      environments: normalized.environments.map((environment) =>
        serializeEnvironment(environment, writePolicy),
      ),
      globalRuntimes: normalized.globalRuntimes,
      workspaceAssignments: normalized.workspaceAssignments.map(
        (assignment) => ({
          workspaceId: assignment.workspaceId,
          runtimes: {
            ...(assignment.runtimes.canopy !== undefined
              ? { canopy: assignment.runtimes.canopy }
              : {}),
            ...(assignment.runtimes.agent !== undefined
              ? { agent: assignment.runtimes.agent }
              : {}),
            ...(assignment.runtimes.pipeline !== undefined
              ? { pipeline: assignment.runtimes.pipeline }
              : {}),
          },
          updatedAt: assignment.updatedAt,
        }),
      ),
    },
  };
}

async function persistEnvironmentConfig(
  normalized: EnvironmentConfigData,
  options: {
    readonly expectedGeneration: string | null;
    readonly removeLegacyDataFile?: boolean;
  },
): Promise<PersistedEnvironmentConfig> {
  const writeOperation = writeQueue.then(() =>
    persistEnvironmentConfigUnlocked(normalized, options),
  );
  writeQueue = writeOperation.then(
    () => undefined,
    () => undefined,
  );
  return writeOperation;
}
