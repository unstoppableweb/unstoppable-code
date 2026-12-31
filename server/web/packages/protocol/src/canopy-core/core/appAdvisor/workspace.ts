import {
  CoreAppAdvisorSettingsViewParamsSchema,
  CoreAppAdvisorSettingsViewResultSchema,
} from './settings-view';
export * from './settings-view';
import { z } from 'zod';
import { MAX_ARCHIVE_RETENTION_DAYS } from '../../../archive-retention';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '../../errors';
import { APP_ADVISOR_PROJECT_ID } from '../../../chat-targets';
import { CoreWorkspaceBaselineFileIndexGetResultSchema } from '../workspace/reads';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

export const CORE_APP_ADVISOR_WORKSPACE_GRANTS = {
  instructionsRead: 'core.appAdvisor.instructions.read',
  instructionsWrite: 'core.appAdvisor.instructions.write',
  settingsRead: 'core.appAdvisor.settings.read',
  settingsWrite: 'core.appAdvisor.settings.write',
} as const;

export const CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES = [
  'core.appAdvisor.callerRefused',
  'core.appAdvisor.instructions.conflict',
  'core.appAdvisor.instructions.unsupportedLayout',
  'core.appAdvisor.instructions.saveFailed',
  'core.appAdvisor.settings.revisionConflict',
  'core.appAdvisor.settings.saveFailed',
] as const;

export type CoreAppAdvisorWorkspaceErrorCode =
  (typeof CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES)[number];

export const CoreAppAdvisorInstructionsScaffoldParamsSchema = z.strictObject(
  {},
);
export const CoreAppAdvisorInstructionsScaffoldResultSchema = z.strictObject({
  ok: z.literal(true),
});

export const CoreAppAdvisorInstructionsLoadParamsSchema = z.strictObject({});
export const CoreAppAdvisorInstructionsLoadResultSchema = z.strictObject({
  content: z.string(),
  revision: z.string().min(1),
});

export const CoreAppAdvisorInstructionsSaveParamsSchema = z.strictObject({
  content: z.string(),
  revision: z.string().min(1).max(256),
});

export const CoreAppAdvisorInstructionsSaveResultSchema = z.strictObject({
  revision: z.string().min(1),
});

export const CoreAppAdvisorSettingsSaveParamsSchema = z.strictObject({
  description: z.string().optional(),
  archiveRetentionDays: z
    .number()
    .int()
    .min(0)
    .max(MAX_ARCHIVE_RETENTION_DAYS)
    .nullable()
    .optional(),
  autoArchiveDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_ARCHIVE_RETENTION_DAYS)
    .nullable()
    .optional(),
  expectedConfigRevision: z.number().int().nonnegative().optional(),
});

export const CoreAppAdvisorSettingsReadParamsSchema = z.strictObject({});

export const CoreAppAdvisorSettingsSaveResultSchema = z.strictObject({
  version: z.literal(1),
  description: z.string().optional(),
  archiveRetentionDays: z
    .number()
    .int()
    .min(0)
    .max(MAX_ARCHIVE_RETENTION_DAYS)
    .nullable(),
  autoArchiveDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_ARCHIVE_RETENTION_DAYS)
    .nullable(),
});

export const CoreAppAdvisorSettingsReadResultSchema =
  CoreAppAdvisorSettingsSaveResultSchema;

export const CoreAppAdvisorSettingsLoadParamsSchema = z.strictObject({});
export const CoreAppAdvisorSettingsLoadResultSchema = z.strictObject({
  settings: CoreAppAdvisorSettingsReadResultSchema,
  legacyExpiry: z
    .strictObject({
      entryIds: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)),
      beforeMs: z.number().int(),
    })
    .nullable(),
});
export type CoreAppAdvisorSettingsLoadResult = z.output<
  typeof CoreAppAdvisorSettingsLoadResultSchema
>;

const appAdvisorFileIndexCursor = z.string().min(1).max(512);
export const CoreAppAdvisorFileIndexGetParamsSchema = z.strictObject({
  cursor: appAdvisorFileIndexCursor.optional(),
});
export const CoreAppAdvisorFileIndexRepoSchema =
  CoreWorkspaceBaselineFileIndexGetResultSchema.shape.repos.element.extend({
    repoId: z.literal(APP_ADVISOR_PROJECT_ID),
    rootKind: z.literal('git-repo'),
    truncated: z.boolean(),
  });
export const CoreAppAdvisorFileIndexGetResultSchema = z.strictObject({
  repos: z.array(CoreAppAdvisorFileIndexRepoSchema).max(1),
  nextCursor: appAdvisorFileIndexCursor.nullable(),
});

export const CORE_APP_ADVISOR_WORKSPACE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.appAdvisor.settings.read': defineCanopyQuery({
      plane: 'core',
      domain: 'appAdvisor',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead],
      params: CoreAppAdvisorSettingsReadParamsSchema,
      result: CoreAppAdvisorSettingsReadResultSchema,
      error: inherentOperationErrorSchema(
        CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES,
      ),
    }),
    'core.appAdvisor.fileIndex.get': defineCanopyQuery({
      plane: 'core',
      domain: 'appAdvisor',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead],
      params: CoreAppAdvisorFileIndexGetParamsSchema,
      result: CoreAppAdvisorFileIndexGetResultSchema,
      error: inherentOperationErrorSchema(
        CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES,
      ),
    }),
  });

export const CORE_APP_ADVISOR_WORKSPACE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.appAdvisor.instructions.scaffold': defineCanopyInstruction({
      plane: 'core',
      domain: 'appAdvisor',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsWrite],
      params: CoreAppAdvisorInstructionsScaffoldParamsSchema,
      result: CoreAppAdvisorInstructionsScaffoldResultSchema,
      error: inherentOperationErrorSchema(
        CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES,
      ),
    }),
    'core.appAdvisor.instructions.load': defineCanopyInstruction({
      plane: 'core',
      domain: 'appAdvisor',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead],
      params: CoreAppAdvisorInstructionsLoadParamsSchema,
      result: CoreAppAdvisorInstructionsLoadResultSchema,
      error: inherentOperationErrorSchema(
        CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES,
      ),
    }),
    'core.appAdvisor.instructions.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'appAdvisor',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      abandonedRetry: 'same_idempotency_key',
      requiredGrants: [CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsWrite],
      params: CoreAppAdvisorInstructionsSaveParamsSchema,
      result: CoreAppAdvisorInstructionsSaveResultSchema,
      error: keyedOperationErrorSchema([
        ...CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
    }),
    'core.appAdvisor.settings.view': defineCanopyInstruction({
      plane: 'core',
      domain: 'appAdvisor',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead,
        CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead,
      ],
      params: CoreAppAdvisorSettingsViewParamsSchema,
      result: CoreAppAdvisorSettingsViewResultSchema,
      error: inherentOperationErrorSchema(
        CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES,
      ),
    }),
    'core.appAdvisor.settings.load': defineCanopyInstruction({
      plane: 'core',
      domain: 'appAdvisor',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead,
        CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsWrite,
      ],
      params: CoreAppAdvisorSettingsLoadParamsSchema,
      result: CoreAppAdvisorSettingsLoadResultSchema,
      error: inherentOperationErrorSchema(
        CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES,
      ),
    }),
    'core.appAdvisor.settings.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'appAdvisor',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      abandonedRetry: 'same_idempotency_key',
      requiredGrants: [CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsWrite],
      params: CoreAppAdvisorSettingsSaveParamsSchema,
      result: CoreAppAdvisorSettingsSaveResultSchema,
      error: keyedOperationErrorSchema([
        ...CORE_APP_ADVISOR_WORKSPACE_ERROR_CODES,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
    }),
  });

export const CORE_APP_ADVISOR_WORKSPACE_OPERATIONS = Object.freeze([
  'core.appAdvisor.instructions.scaffold',
  'core.appAdvisor.instructions.load',
  'core.appAdvisor.instructions.save',
  'core.appAdvisor.settings.load',
  'core.appAdvisor.settings.read',
  'core.appAdvisor.settings.save',
  'core.appAdvisor.settings.view',
  'core.appAdvisor.fileIndex.get',
] as const);

export type CoreAppAdvisorSettingsReadParams = z.output<
  typeof CoreAppAdvisorSettingsReadParamsSchema
>;
export type CoreAppAdvisorSettingsReadResult = z.output<
  typeof CoreAppAdvisorSettingsReadResultSchema
>;

export type CoreAppAdvisorInstructionsScaffoldParams = z.output<
  typeof CoreAppAdvisorInstructionsScaffoldParamsSchema
>;
export type CoreAppAdvisorInstructionsScaffoldResult = z.output<
  typeof CoreAppAdvisorInstructionsScaffoldResultSchema
>;
export type CoreAppAdvisorInstructionsLoadParams = z.output<
  typeof CoreAppAdvisorInstructionsLoadParamsSchema
>;
export type CoreAppAdvisorInstructionsLoadResult = z.output<
  typeof CoreAppAdvisorInstructionsLoadResultSchema
>;
export type CoreAppAdvisorInstructionsSaveParams = z.output<
  typeof CoreAppAdvisorInstructionsSaveParamsSchema
>;
export type CoreAppAdvisorInstructionsSaveResult = z.output<
  typeof CoreAppAdvisorInstructionsSaveResultSchema
>;
export type CoreAppAdvisorSettingsSaveParams = z.output<
  typeof CoreAppAdvisorSettingsSaveParamsSchema
>;
export type CoreAppAdvisorSettingsSaveResult = z.output<
  typeof CoreAppAdvisorSettingsSaveResultSchema
>;
export type CoreAppAdvisorFileIndexGetParams = z.output<
  typeof CoreAppAdvisorFileIndexGetParamsSchema
>;
export type CoreAppAdvisorFileIndexGetResult = z.output<
  typeof CoreAppAdvisorFileIndexGetResultSchema
>;
