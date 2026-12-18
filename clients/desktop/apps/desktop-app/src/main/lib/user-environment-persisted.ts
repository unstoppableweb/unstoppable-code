import { readFile } from 'node:fs/promises';
import type {
  EnvironmentConfigData,
  PersistedEnvironmentConfigFile,
  PersistedEnvironmentDefinition,
  UserEnvironmentEntry,
} from '@canopy/desktop-shared/types';
import type {
  EnvironmentConfigView,
  UserEnvironmentEntryView,
} from '@canopy/execution-engine/types/user-environment';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { getEnvironmentConfigFilePath } from '@canopy/execution-engine/canopy-paths';
import {
  ENVIRONMENT_SECRET_RECORD,
  environmentSecretSlot,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  encodeUserEnvironmentDocument,
  legacyPatCiphertextGeneration,
  USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
} from '@canopy/core-runtime/node/vault';
import {
  normalizeEnvironmentConfig,
  normalizeUserEnvironmentEntries,
} from '@canopy/desktop-shared/lib/user-environment';
import { isMissingFileError } from './fs-utils';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
} from './secure-storage-policy';
import {
  createStoredSecretResolver,
  StoredSecretError,
  toStoredSecretValue,
} from './stored-secrets';

// The forms of `environments.json` (CAN-10295): its decode, which the store
// and the daemon seed share, the reply view and the seed. Kept out of the
// store, which imports the seed's route.

export class EnvironmentStorageUnavailableError extends Error {
  readonly secureStorageFailure: SecureStorageFailure | undefined;

  constructor(error: unknown) {
    super(
      'OS encryption unavailable; cannot safely read encrypted environment variables.',
    );
    this.name = 'EnvironmentStorageUnavailableError';
    this.secureStorageFailure = getSecureStorageFailure(error) ?? undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function tryDecryptEntries(encryptedBase64: string): {
  entries: UserEnvironmentEntry[];
  ok: boolean;
} {
  let json: string;
  try {
    json = getSecretStoragePolicy().decrypt(
      Buffer.from(encryptedBase64, 'base64'),
    );
  } catch (error) {
    throw new EnvironmentStorageUnavailableError(error);
  }
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return { entries: [], ok: false };
    return {
      entries: normalizeUserEnvironmentEntries(
        parsed.filter(isRecord).map((entry) => ({
          key: entry.key,
          value: entry.value,
          secret: entry.secret,
        })),
      ),
      ok: true,
    };
  } catch {
    return { entries: [], ok: false };
  }
}

export function isPersistedEnvironmentConfigFile(
  value: unknown,
): value is PersistedEnvironmentConfigFile {
  return (
    isRecord(value) &&
    value.version === 2 &&
    isRecord(value.data) &&
    Array.isArray(value.data.environments)
  );
}

function normalizePersistedEnvironment(
  environment: PersistedEnvironmentDefinition,
): Record<string, unknown> {
  let variables: UserEnvironmentEntry[] = [];
  if (
    typeof environment.encryptedVariables === 'string' &&
    environment.encryptedVariables.length > 0
  ) {
    const decrypted = tryDecryptEntries(environment.encryptedVariables);
    if (!decrypted.ok) {
      throw new EnvironmentStorageUnavailableError(undefined);
    }
    variables = decrypted.entries;
  } else if (Array.isArray(environment.plaintextVariables)) {
    variables = normalizeUserEnvironmentEntries(
      environment.plaintextVariables.filter(isRecord).map((entry) => ({
        key: entry.key,
        value: entry.value,
        secret: entry.secret,
      })),
    );
  }

  return {
    ...environment,
    variables,
  };
}

export function normalizePersistedFile(
  file: PersistedEnvironmentConfigFile,
  now: string,
): EnvironmentConfigData {
  return normalizeEnvironmentConfig(
    {
      ...file.data,
      environments: file.data.environments.map(normalizePersistedEnvironment),
    },
    now,
  );
}

/** The reply form: values marked secret become stored-secret values. */
export function projectEnvironmentConfig(
  data: EnvironmentConfigData,
): EnvironmentConfigView {
  return {
    ...data,
    environments: data.environments.map((environment) => ({
      ...environment,
      variables: environment.variables.map(
        (entry): UserEnvironmentEntryView =>
          entry.secret === true
            ? {
                ...entry,
                value: toStoredSecretValue(
                  'environment',
                  ENVIRONMENT_SECRET_RECORD,
                  environmentSecretSlot(environment.id, entry.key),
                  entry.value,
                ),
              }
            : entry,
      ),
    })),
  };
}

/**
 * Replaces each kept stored secret in a save with the value `current` holds.
 * Refuses the save when a reference names no stored secret, or when a kept
 * value would lose its secret mark and come back as text on the next load.
 * Any other non-string value becomes empty, as normalization would make it.
 */
export function resolveEnvironmentConfigInput(
  next: EnvironmentConfigView,
  current: EnvironmentConfigData,
): EnvironmentConfigData {
  const resolver = createStoredSecretResolver(
    'environment',
    ENVIRONMENT_SECRET_RECORD,
    current.environments.flatMap((environment) =>
      environment.variables
        .filter((entry) => entry.secret === true)
        .map((entry) => ({
          slot: environmentSecretSlot(environment.id, entry.key),
          value: entry.value,
        })),
    ),
  );
  if (!Array.isArray(next.environments)) {
    return { ...next, environments: [] };
  }
  return {
    ...next,
    environments: next.environments.map((environment) => ({
      ...environment,
      variables: Array.isArray(environment.variables)
        ? environment.variables.map((entry) => {
            const { value } = entry;
            if (typeof value !== 'object' || value === null) {
              return {
                ...entry,
                value: typeof value === 'string' ? value : '',
              };
            }
            if (entry.secret !== true) {
              throw new StoredSecretError(
                'stored_secret_reveal',
                'Re-enter a saved secret before unmarking it as secret.',
              );
            }
            return { ...entry, value: resolver.resolve(value) };
          })
        : [],
    })),
  };
}

export type UserEnvironmentSeedRefusal = 'tooLarge' | 'unreadable';

export type UserEnvironmentSeedRead =
  | {
      readonly kind: 'seed';
      readonly material: string;
      readonly generation: string;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly reason: UserEnvironmentSeedRefusal };

const SIZE_BUCKETS = [
  [64 * 1024, 'under-64k'],
  [256 * 1024, 'under-256k'],
  [USER_ENVIRONMENT_SECRETS_FAMILY_ROW.maxBytes + 1, 'under-limit'],
] as const;

function sizeBucket(bytes: number | null): string {
  if (bytes === null) return 'unknown';
  for (const [below, bucket] of SIZE_BUCKETS) if (bytes < below) return bucket;
  return 'over-limit';
}

// Counts only: never a generation (a hash of a file that can hold
// plaintext), a value or a path.
const refusals = new Map<string, number>();
function refuse(
  reason: UserEnvironmentSeedRefusal,
  bytes: number | null,
): UserEnvironmentSeedRead {
  const key = `${reason}:${sizeBucket(bytes)}`;
  refusals.set(key, (refusals.get(key) ?? 0) + 1);
  return { kind: 'refused', reason };
}

/** Seed refusals since launch, by reason and size bucket. */
export function userEnvironmentSeedRefusalCounts(): ReadonlyMap<
  string,
  number
> {
  return new Map(refusals);
}

/**
 * CAN-10295: the daemon's `user-environment-secrets` document, encoded from
 * the exact bytes of `<secure>/environments.json` it hashes. Read-only: a
 * config only in a legacy location waits for main's read to migrate it (the
 * daemon hashes this file only). Plaintext and encrypted variables are read
 * alike; a refusal leaves the file authoritative.
 */
export async function readUserEnvironmentSeed(): Promise<UserEnvironmentSeedRead> {
  let bytes: Buffer;
  try {
    bytes = await readFile(getEnvironmentConfigFilePath());
  } catch (error) {
    if (isMissingFileError(error)) return { kind: 'absent' };
    return refuse('unreadable', null);
  }
  const generation = legacyPatCiphertextGeneration(bytes);
  let material: string;
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isPersistedEnvironmentConfigFile(parsed))
      return refuse('unreadable', bytes.length);
    material = encodeUserEnvironmentDocument(
      normalizePersistedFile(parsed, new Date().toISOString()),
    );
  } catch {
    // The caught message is discarded: a JSON.parse message can echo values.
    return refuse('unreadable', bytes.length);
  }
  const length = Buffer.byteLength(material, 'utf8');
  if (length > USER_ENVIRONMENT_SECRETS_FAMILY_ROW.maxBytes)
    return refuse('tooLarge', length);
  return { kind: 'seed', material, generation };
}
