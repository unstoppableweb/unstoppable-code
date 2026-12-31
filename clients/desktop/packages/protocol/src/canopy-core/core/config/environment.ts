import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CONFIG_GRANTS } from './operations';

/*
 * `core.config.environment.save` (CAN-9905): the core daemon is the sole
 * writer of `<secure>/environments.json` (and cleans up the legacy
 * `<data>/environments.json` file after a legacy migration commits).
 *
 * Electron `safeStorage` encryption keys never leave Electron main: main
 * resolves kept stored-secret references against the current file, validates
 * and normalizes the config, encodes each environment's variables with its
 * `safeStorage` write policy (`encryptedVariables` when OS encryption is
 * available, `plaintextVariables` only under the historical Electron
 * safeStorage-present-unavailable exception), and sends the persisted file
 * document together with the SHA-256 generation of the `<secure>/environments.json`
 * bytes it read (`null` when absent). The daemon verifies `expectedGeneration`
 * under its serialized write queue and installs the new file atomically.
 */

export const CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION =
  'core.config.environment.save';

/** Upper bound on serialized `<secure>/environments.json` UTF-8 bytes. */
export const CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES = 2 * 1024 * 1024;
/**
 * Protocol list upper bounds exceeding what fits inside the 2 MiB file cap so
 * no valid existing document is rejected before the document size check.
 */
const MAX_LIST_ENTRIES = 50_000;
const MAX_VARIABLE_ENTRIES = 100_000;

export const CONFIG_ENVIRONMENT_SAVE_ERROR_CODES = [
  /** `conflict`: `<secure>/environments.json` changed since the caller read it. */
  'core.config.environment.conflict',
  /** `invalid_argument`: the serialized file exceeds the 2 MiB maximum byte size (malformed payloads or non-canonical Base64 return `invalid_argument` without this code). */
  'core.config.environment.tooLarge',
  /** `unavailable`: `<secure>/environments.json` could not be read or written (`details.effects: 'none'`), or durability could not be confirmed after atomic replacement (`details.effects: 'unknown'`). */
  'core.config.environment.unavailable',
] as const;

export type ConfigEnvironmentSaveErrorCode =
  (typeof CONFIG_ENVIRONMENT_SAVE_ERROR_CODES)[number];

/** Strict canonical padded Base64 matching `Buffer.toString('base64')` (zero padding bits). */
export const CORE_CONFIG_ENVIRONMENT_BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;

const GENERATION_HASH = z.string().regex(/^[0-9a-f]{64}$/);
const NON_EMPTY_STRING = z.string().min(1);
const BASE64_CIPHERTEXT = z
  .string()
  .min(4)
  .regex(CORE_CONFIG_ENVIRONMENT_BASE64_PATTERN);

export const PersistedUserEnvironmentEntrySchema = z.strictObject({
  key: NON_EMPTY_STRING,
  value: z.string(),
  secret: z.boolean().optional(),
});

const PersistedEnvironmentBaseFields = {
  id: NON_EMPTY_STRING,
  name: NON_EMPTY_STRING,
  parentId: NON_EMPTY_STRING.nullable(),
  isDefault: z.boolean(),
  defaultKind: z.enum(['overall', 'canopy', 'agent', 'pipeline']).optional(),
  uiMode: z.enum(['key-value', 'bulk']),
  // Existing persisted configs and normalizer preserve `""` timestamps.
  createdAt: z.string(),
  updatedAt: z.string(),
};

/**
 * Each persisted environment carries either `encryptedVariables` (base64
 * safeStorage ciphertext) or `plaintextVariables` (only under Electron's
 * native-unavailable exception), never both and never neither.
 */
export const PersistedEnvironmentDefinitionSchema = z.union([
  z.strictObject({
    ...PersistedEnvironmentBaseFields,
    encryptedVariables: BASE64_CIPHERTEXT,
  }),
  z.strictObject({
    ...PersistedEnvironmentBaseFields,
    plaintextVariables: z
      .array(PersistedUserEnvironmentEntrySchema)
      .max(MAX_VARIABLE_ENTRIES),
  }),
]);

export type CoreConfigPersistedEnvironmentDefinition = z.output<
  typeof PersistedEnvironmentDefinitionSchema
>;

export const PersistedEnvironmentRuntimeAssignmentsSchema = z.strictObject({
  canopy: NON_EMPTY_STRING.nullable(),
  agent: NON_EMPTY_STRING.nullable(),
  pipeline: NON_EMPTY_STRING.nullable(),
});

export const PersistedWorkspaceEnvironmentAssignmentSchema = z.strictObject({
  workspaceId: NON_EMPTY_STRING,
  runtimes: z.strictObject({
    canopy: NON_EMPTY_STRING.nullable().optional(),
    agent: NON_EMPTY_STRING.nullable().optional(),
    pipeline: NON_EMPTY_STRING.nullable().optional(),
  }),
  updatedAt: z.string(),
});

export const PersistedEnvironmentConfigFileSchema = z.strictObject({
  version: z.literal(2),
  data: z.strictObject({
    environments: z
      .array(PersistedEnvironmentDefinitionSchema)
      .min(1)
      .max(MAX_LIST_ENTRIES),
    globalRuntimes: PersistedEnvironmentRuntimeAssignmentsSchema,
    workspaceAssignments: z
      .array(PersistedWorkspaceEnvironmentAssignmentSchema)
      .max(MAX_LIST_ENTRIES),
  }),
});

export type CoreConfigPersistedEnvironmentFile = z.output<
  typeof PersistedEnvironmentConfigFileSchema
>;

export const ConfigEnvironmentSaveParamsSchema = z.strictObject({
  /** The full version-2 `environments.json` payload to install atomically. */
  file: PersistedEnvironmentConfigFileSchema,
  /**
   * SHA-256 hex digest of `<secure>/environments.json` bytes observed before
   * preparing `file`, or `null` when `<secure>/environments.json` was absent.
   */
  expectedGeneration: GENERATION_HASH.nullable(),
  /**
   * Optional SHA-256 hex digest of the caller's canonical secure storage
   * directory path. When supplied, the daemon refuses the write if its own
   * `secureDataRoot` resolves to a different directory (preventing writes into
   * a surviving daemon's stale `CANOPY_SECURE_DATA_DIR`).
   */
  expectedSecureRootHash: GENERATION_HASH.optional(),
  /**
   * When true (legacy `<data>/environments.json` migration only), the daemon
   * removes `<data>/environments.json` after atomically committing
   * `<secure>/environments.json`.
   */
  removeLegacyDataFile: z.boolean().optional(),
});

export type ConfigEnvironmentSaveParams = z.output<
  typeof ConfigEnvironmentSaveParamsSchema
>;

export const ConfigEnvironmentSaveResultSchema = z.strictObject({
  /** SHA-256 hex digest of the newly written `<secure>/environments.json` bytes. */
  generation: GENERATION_HASH,
});

export type ConfigEnvironmentSaveResult = z.output<
  typeof ConfigEnvironmentSaveResultSchema
>;

/** Daemon-only; never in the desktop's in-process registry. */
export const CORE_CONFIG_ENVIRONMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.environment.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      // Compare-and-swap on `expectedGeneration` ensures a duplicate delivery
      // never clobbers a newer save.
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.write],
      params: ConfigEnvironmentSaveParamsSchema,
      result: ConfigEnvironmentSaveResultSchema,
      error: inherentOperationErrorSchema(CONFIG_ENVIRONMENT_SAVE_ERROR_CODES),
    }),
  });
