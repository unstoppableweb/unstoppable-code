import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CONFIG_GRANTS } from './operations';

export const CORE_CONFIG_ENVIRONMENT_SAVE_OPERATION =
  'core.config.environment.save';

export const CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 50_000;
const MAX_VARIABLE_ENTRIES = 100_000;

export const CONFIG_ENVIRONMENT_SAVE_ERROR_CODES = [
  'core.config.environment.conflict',
  'core.config.environment.tooLarge',
  'core.config.environment.unavailable',
] as const;

export type ConfigEnvironmentSaveErrorCode =
  (typeof CONFIG_ENVIRONMENT_SAVE_ERROR_CODES)[number];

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
  createdAt: z.string(),
  updatedAt: z.string(),
};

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
  file: PersistedEnvironmentConfigFileSchema,
  expectedGeneration: GENERATION_HASH.nullable(),
  expectedSecureRootHash: GENERATION_HASH.optional(),
  removeLegacyDataFile: z.boolean().optional(),
});

export type ConfigEnvironmentSaveParams = z.output<
  typeof ConfigEnvironmentSaveParamsSchema
>;

export const ConfigEnvironmentSaveResultSchema = z.strictObject({
  generation: GENERATION_HASH,
});

export type ConfigEnvironmentSaveResult = z.output<
  typeof ConfigEnvironmentSaveResultSchema
>;

export const CORE_CONFIG_ENVIRONMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.environment.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.write],
      params: ConfigEnvironmentSaveParamsSchema,
      result: ConfigEnvironmentSaveResultSchema,
      error: inherentOperationErrorSchema(CONFIG_ENVIRONMENT_SAVE_ERROR_CODES),
    }),
  });
