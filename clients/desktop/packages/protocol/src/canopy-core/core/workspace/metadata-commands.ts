import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { CORE_WORKSPACE_UPDATE_ISSUE_TRACKER_REVISION } from './commands';
import {
  CORE_WORKSPACE_DEV_SERVER_PATTERNS_MAX_ITEMS,
  CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS,
  CORE_WORKSPACE_SCRIPT_MAP_MAX_ENTRIES,
} from './guarded-commands';

export const CORE_WORKSPACE_METADATA_GRANTS = {
  write: 'core.workspace.write',
} as const;

const slug = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const revision = z.int().nonnegative();
const scriptName = z.string().min(1).max(512);
const scriptMapKey = scriptName.meta({ type: undefined });

const errorCode = {
  notFound: 'core.workspace.notFound',
  readOnly: 'core.workspace.readOnly',
  configurationUnavailable: 'core.workspace.configurationUnavailable',
  repositoryNotFound: 'core.workspace.repositoryNotFound',
  invalidState: 'core.workspace.invalidState',
  revisionConflict: 'core.workspace.revisionConflict',
  idempotencyKeyReused: 'core.workspace.idempotencyKeyReused',
  requestInProgress: 'core.workspace.requestInProgress',
  recoveryRequired: 'core.workspace.recoveryRequired',
  outcomeExpired: 'core.workspace.outcomeExpired',
} as const;

const KEYED_CODES = [
  errorCode.revisionConflict,
  errorCode.idempotencyKeyReused,
  errorCode.requestInProgress,
  errorCode.recoveryRequired,
  errorCode.outcomeExpired,
] as const;

export const CORE_WORKSPACE_METADATA_ERROR_CODES = {
  'core.workspace.reorder': [
    errorCode.notFound,
    errorCode.invalidState,
    ...KEYED_CODES,
  ],
  'core.workspace.scripts.update': [
    errorCode.readOnly,
    errorCode.configurationUnavailable,
    errorCode.repositoryNotFound,
    ...KEYED_CODES,
  ],
  'core.workspace.planDetection.update': [
    errorCode.readOnly,
    errorCode.configurationUnavailable,
    ...KEYED_CODES,
  ],
  'core.workspace.privateMemory.update': [
    errorCode.notFound,
    errorCode.configurationUnavailable,
    errorCode.invalidState,
    ...KEYED_CODES,
  ],
  'core.workspace.repository.add': [
    errorCode.notFound,
    errorCode.configurationUnavailable,
    errorCode.invalidState,
    ...KEYED_CODES,
  ],
  'core.workspace.repository.remove': [
    errorCode.notFound,
    errorCode.configurationUnavailable,
    ...KEYED_CODES,
  ],
} as const;

export type CoreWorkspaceMetadataOperation =
  keyof typeof CORE_WORKSPACE_METADATA_ERROR_CODES;

type WorkspaceErrorCode = `core.workspace.${string}`;

function metadataError<
  const Codes extends readonly [WorkspaceErrorCode, ...WorkspaceErrorCode[]],
>(codes: Codes): z.ZodType<z.output<typeof CanopyErrorPayloadSchema>> {
  return CanopyErrorPayloadSchema.extend({
    code: z.enum(codes).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });
}

export const CORE_WORKSPACE_REORDER_MAX_VISIBLE = 4096;

export const CoreWorkspaceReorderParamsSchema = z.strictObject({
  visibleWorkspaceIds: z
    .array(slug)
    .min(1)
    .max(CORE_WORKSPACE_REORDER_MAX_VISIBLE),
  activeWorkspaceId: slug,
  overWorkspaceId: slug,
  expectedRevision: revision.optional(),
});
export type CoreWorkspaceReorderParams = z.output<
  typeof CoreWorkspaceReorderParamsSchema
>;

export const CORE_WORKSPACE_REORDER_ORDER_REVISION = 2;

export const CoreWorkspaceReorderOrderParamsSchema = z.strictObject({
  workspaceOrder: z.array(slug).min(1).max(CORE_WORKSPACE_REORDER_MAX_VISIBLE),
  expectedRevision: revision.optional(),
});
export type CoreWorkspaceReorderOrderParams = z.output<
  typeof CoreWorkspaceReorderOrderParamsSchema
>;

export const CoreWorkspaceReorderRequestSchema = z.union([
  CoreWorkspaceReorderParamsSchema,
  CoreWorkspaceReorderOrderParamsSchema,
]);
export type CoreWorkspaceReorderRequest = z.output<
  typeof CoreWorkspaceReorderRequestSchema
>;

export const CORE_WORKSPACE_METADATA_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.workspace.update': CORE_WORKSPACE_UPDATE_ISSUE_TRACKER_REVISION,
  'core.workspace.reorder': CORE_WORKSPACE_REORDER_ORDER_REVISION,
};

export const CoreWorkspaceReorderResultSchema = z.strictObject({
  acknowledged: z.literal(true),
});
export type CoreWorkspaceReorderResult = z.output<
  typeof CoreWorkspaceReorderResultSchema
>;

const devServerPatternEntry = z.union([
  z.string().min(1),
  z.strictObject({
    pattern: z.string().min(1),
    label: z.string().optional(),
    openTarget: z.enum(['in-app', 'external']).optional(),
    autoOpen: z.boolean().optional(),
  }),
]);

export const CoreWorkspaceScriptValueSchema = z.union([
  z.string(),
  z.null(),
  z.strictObject({
    command: z.string(),
    interactive: z.boolean().optional(),
    timeoutSeconds: z.int().min(1).max(2_000_000).nullable().optional(),
    devServerPattern: z
      .union([
        devServerPatternEntry,
        z
          .array(devServerPatternEntry)
          .max(CORE_WORKSPACE_DEV_SERVER_PATTERNS_MAX_ITEMS),
      ])
      .optional(),
    shell: z
      .strictObject({
        windows: z.enum(['cmd', 'powershell', 'bash']).optional(),
        mac: z.enum(['zsh', 'bash']).optional(),
        linux: z.enum(['bash', 'zsh']).optional(),
      })
      .optional(),
  }),
]);

const scriptMap = boundedRecord(
  z.record(scriptMapKey, CoreWorkspaceScriptValueSchema),
  CORE_WORKSPACE_SCRIPT_MAP_MAX_ENTRIES,
);

export const CoreWorkspaceScriptsChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('replace'),
    scripts: scriptMap.optional(),
  }),
  z.strictObject({
    kind: z.literal('merge-commands'),
    commands: boundedRecord(
      z.record(scriptMapKey, z.string()),
      CORE_WORKSPACE_SCRIPT_MAP_MAX_ENTRIES,
    ),
  }),
  z.strictObject({
    kind: z.literal('repositories'),
    repos: z
      .array(z.strictObject({ repoId: slug, scripts: scriptMap.optional() }))
      .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
  }),
  z.strictObject({
    kind: z.literal('definition'),
    repoId: slug.optional(),
    name: scriptName,
    value: CoreWorkspaceScriptValueSchema,
  }),
  z.strictObject({
    kind: z.literal('remove-definition'),
    repoId: slug.optional(),
    name: scriptName,
  }),
]);
export type CoreWorkspaceScriptsChange = z.output<
  typeof CoreWorkspaceScriptsChangeSchema
>;

export const CoreWorkspaceScriptsUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  change: CoreWorkspaceScriptsChangeSchema,
});
export type CoreWorkspaceScriptsUpdateParams = z.output<
  typeof CoreWorkspaceScriptsUpdateParamsSchema
>;

export const CoreWorkspaceScriptsUpdateResultSchema = z
  .object({})
  .catchall(CanopyJsonValueSchema);
export type CoreWorkspaceScriptsUpdateResult = z.output<
  typeof CoreWorkspaceScriptsUpdateResultSchema
>;

export const CORE_WORKSPACE_PLAN_DETECTION_LIMITS = {
  rules: 1000,
  idLength: 512,
  labelLength: 4096,
  patternLength: 4096,
} as const;

export const CoreWorkspacePlanDetectionRuleSchema = z.strictObject({
  id: z.string().min(1).max(CORE_WORKSPACE_PLAN_DETECTION_LIMITS.idLength),
  label: z.string().max(CORE_WORKSPACE_PLAN_DETECTION_LIMITS.labelLength),
  kind: z.enum(['include', 'exclude']),
  pattern: z
    .string()
    .min(1)
    .max(CORE_WORKSPACE_PLAN_DETECTION_LIMITS.patternLength),
  enabled: z.boolean(),
});

export const CoreWorkspacePlanDetectionSchema = z.strictObject({
  disabledRuleIds: z
    .array(z.string().min(1).max(CORE_WORKSPACE_PLAN_DETECTION_LIMITS.idLength))
    .max(CORE_WORKSPACE_PLAN_DETECTION_LIMITS.rules)
    .optional(),
  customRules: z
    .array(CoreWorkspacePlanDetectionRuleSchema)
    .max(CORE_WORKSPACE_PLAN_DETECTION_LIMITS.rules)
    .optional(),
});
export type CoreWorkspacePlanDetection = z.output<
  typeof CoreWorkspacePlanDetectionSchema
>;

export const CoreWorkspacePlanDetectionUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  planDetection: CoreWorkspacePlanDetectionSchema,
});
export type CoreWorkspacePlanDetectionUpdateParams = z.output<
  typeof CoreWorkspacePlanDetectionUpdateParamsSchema
>;

export const CoreWorkspacePlanDetectionUpdateResultSchema = z.strictObject({});
export type CoreWorkspacePlanDetectionUpdateResult = z.output<
  typeof CoreWorkspacePlanDetectionUpdateResultSchema
>;

export const CORE_WORKSPACE_STANDALONE_CHAT_ID = 'standalone-chat';

const resolvedWorkspaceId = slug
  .refine(
    (id) => id !== CORE_WORKSPACE_STANDALONE_CHAT_ID,
    'Expected a workspace, not the standalone chat sentinel',
  )
  .meta({ not: { const: CORE_WORKSPACE_STANDALONE_CHAT_ID } });

export const CoreWorkspacePrivateMemoryUpdateParamsSchema = z.strictObject({
  workspaceId: resolvedWorkspaceId,
  privateMemory: z.boolean(),
  expectedRevision: revision.optional(),
});
export type CoreWorkspacePrivateMemoryUpdateParams = z.output<
  typeof CoreWorkspacePrivateMemoryUpdateParamsSchema
>;

export const CoreWorkspacePrivateMemoryUpdateResultSchema = z.strictObject({
  workspaceId: slug,
  privateMemory: z.boolean(),
});
export type CoreWorkspacePrivateMemoryUpdateResult = z.output<
  typeof CoreWorkspacePrivateMemoryUpdateResultSchema
>;

export const CoreWorkspaceRepositorySelectionSchema = z.strictObject({
  kind: z.literal('local_picker_selection'),
  selectionId: z.string().min(1).max(512),
});

export const CORE_WORKSPACE_NEW_REPOSITORY_MAX = 128;

export const CoreWorkspaceRepositoryAddParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  repository: z.strictObject({
    selection: CoreWorkspaceRepositorySelectionSchema,
    id: slug.max(CORE_WORKSPACE_NEW_REPOSITORY_MAX).optional(),
    name: z
      .string()
      .min(1)
      .max(CORE_WORKSPACE_NEW_REPOSITORY_MAX)
      .regex(/\S/)
      .optional(),
  }),
});
export type CoreWorkspaceRepositoryAddParams = z.output<
  typeof CoreWorkspaceRepositoryAddParamsSchema
>;

const remoteManifestUrl = z
  .string()
  .regex(
    /^(?:(?![Ff][Ii][Ll][Ee]:)[A-Za-z][A-Za-z0-9+.-]+:\/\/[^\s/?#@\\]+(?:\/[^\s?#]*)?|git@[^:/\s]+:[^?#\s]+)$/,
  );

export const CoreWorkspaceRepositorySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  source: z.enum(['local', 'manifest']).optional(),
  manifestUrl: remoteManifestUrl.optional(),
});
export type CoreWorkspaceRepository = z.output<
  typeof CoreWorkspaceRepositorySchema
>;

export const CoreWorkspaceRepositoryAddResultSchema = z.strictObject({
  repository: CoreWorkspaceRepositorySchema,
});
export type CoreWorkspaceRepositoryAddResult = z.output<
  typeof CoreWorkspaceRepositoryAddResultSchema
>;

export const CoreWorkspaceRepositoryRemoveParamsSchema = z.strictObject({
  workspaceId: slug,
  repoId: slug,
  expectedRevision: revision.optional(),
});
export type CoreWorkspaceRepositoryRemoveParams = z.output<
  typeof CoreWorkspaceRepositoryRemoveParamsSchema
>;

export const CoreWorkspaceRepositoryRemoveResultSchema = z.strictObject({
  removed: CoreWorkspaceRepositorySchema.nullable(),
});
export type CoreWorkspaceRepositoryRemoveResult = z.output<
  typeof CoreWorkspaceRepositoryRemoveResultSchema
>;

const codes = CORE_WORKSPACE_METADATA_ERROR_CODES;

export const CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.reorder': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_METADATA_GRANTS.write],
      params: CoreWorkspaceReorderRequestSchema,
      result: CoreWorkspaceReorderResultSchema,
      error: metadataError(codes['core.workspace.reorder']),
    }),
    'core.workspace.scripts.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_METADATA_GRANTS.write],
      params: CoreWorkspaceScriptsUpdateParamsSchema,
      result: CoreWorkspaceScriptsUpdateResultSchema,
      error: metadataError(codes['core.workspace.scripts.update']),
    }),
    'core.workspace.planDetection.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_METADATA_GRANTS.write],
      params: CoreWorkspacePlanDetectionUpdateParamsSchema,
      result: CoreWorkspacePlanDetectionUpdateResultSchema,
      error: metadataError(codes['core.workspace.planDetection.update']),
    }),
    'core.workspace.privateMemory.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_METADATA_GRANTS.write],
      params: CoreWorkspacePrivateMemoryUpdateParamsSchema,
      result: CoreWorkspacePrivateMemoryUpdateResultSchema,
      error: metadataError(codes['core.workspace.privateMemory.update']),
    }),
    'core.workspace.repository.add': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_METADATA_GRANTS.write],
      params: CoreWorkspaceRepositoryAddParamsSchema,
      result: CoreWorkspaceRepositoryAddResultSchema,
      error: metadataError(codes['core.workspace.repository.add']),
    }),
    'core.workspace.repository.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_METADATA_GRANTS.write],
      params: CoreWorkspaceRepositoryRemoveParamsSchema,
      result: CoreWorkspaceRepositoryRemoveResultSchema,
      error: metadataError(codes['core.workspace.repository.remove']),
    }),
  });
