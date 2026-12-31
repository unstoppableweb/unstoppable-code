import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CORE_SCRIPT_LIFECYCLE_ROLES,
  CoreScriptCommandSchema,
  CoreScriptCommandShellSchema,
  CoreScriptDevServerPatternSchema,
  MAX_SCRIPT_TIMEOUT_SECONDS,
} from '../../script-values';

export {
  CORE_SCRIPT_LIFECYCLE_ROLES,
  CoreScriptCommandSchema,
  CoreScriptCommandShellSchema,
  CoreScriptDevServerPatternSchema,
};

export const CORE_SCRIPT_GRANTS = {
  read: 'core.script.read',
  write: 'core.script.write',
} as const;

export const CORE_SCRIPT_ERROR_CODES = [
  'core.script.notFound',
  'core.script.invalidDefinition',
  'core.script.readOnly',
  'core.script.configurationUnavailable',
  'core.script.revisionConflict',
  'core.script.idempotencyKeyReused',
  'core.script.requestInProgress',
  'core.script.recoveryRequired',
  'core.script.outcomeExpired',
] as const;

export type CoreScriptErrorCode = (typeof CORE_SCRIPT_ERROR_CODES)[number];

const id = z
  .string()
  .min(1)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const scriptName = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value, 'Script names are trimmed');
const settingName = scriptName.max(512);

export const CoreScriptTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project'),
    workspaceId: id,
    worktreeId: id.optional(),
  }),
  z.strictObject({
    kind: z.literal('workspace-root'),
    workspaceId: id,
    worktreeId: id.optional(),
  }),
  z.strictObject({
    kind: z.literal('workspace-repo'),
    workspaceId: id,
    repoId: id,
    worktreeId: id.optional(),
  }),
]);
export type CoreScriptTarget = z.output<typeof CoreScriptTargetSchema>;

export const CORE_SCRIPT_SOURCE_KINDS = [
  'local-override',
  'local-disabled',
  'repo-conductor',
  'repo-canopy',
  'workspace-conductor',
  'workspace-manifest',
  'workspace-manifest-disabled',
  'workspace-hook',
  'workspace-hook-disabled',
  'none',
] as const;
export const CoreScriptSourceKindSchema = z.enum(CORE_SCRIPT_SOURCE_KINDS);
export type CoreScriptSourceKind = z.output<typeof CoreScriptSourceKindSchema>;

export const CoreScriptShellSelectionSchema = z.strictObject({
  windows: z.enum(['default', 'cmd', 'powershell', 'bash']),
  mac: z.enum(['default', 'zsh', 'bash']),
  linux: z.enum(['bash', 'zsh']),
});

export const CoreScriptTimeoutSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('none'),
    reason: z.enum(['launch', 'interactive', 'disabled']),
  }),
  z.strictObject({ kind: z.literal('default') }),
  z.strictObject({
    kind: z.literal('custom'),
    seconds: z.int().min(1).max(MAX_SCRIPT_TIMEOUT_SECONDS),
  }),
]);

const devServerPattern = CoreScriptDevServerPatternSchema;
const commandShell = CoreScriptCommandShellSchema;
const command = CoreScriptCommandSchema;
const commandText = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, 'Commands are not blank');

const definitionFields = {
  interactive: z.boolean().optional(),
  timeoutSeconds: z
    .int()
    .min(1)
    .max(MAX_SCRIPT_TIMEOUT_SECONDS)
    .nullable()
    .optional(),
  devServerPattern: devServerPattern.optional(),
  shell: commandShell.optional(),
};

export const CoreScriptValueSchema = z.union([
  command,
  z.strictObject({ command, ...definitionFields }),
  z.null(),
]);

const storedScriptValue = z.union([
  commandText,
  z.strictObject({ command: commandText, ...definitionFields }),
  z.null(),
]);

const resolvedBase = {
  name: z.string().min(1),
  lifecycle: z.enum(CORE_SCRIPT_LIFECYCLE_ROLES),
  source: CoreScriptSourceKindSchema,
};

export const CoreScriptDefinitionSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('disabled'), ...resolvedBase }),
  z.strictObject({
    state: z.literal('enabled'),
    ...resolvedBase,
    command: z.string().min(1),
    interactive: z.boolean(),
    timeout: CoreScriptTimeoutSchema,
    shell: CoreScriptShellSelectionSchema,
    devServerPattern: devServerPattern.optional(),
  }),
]);
export type CoreScriptDefinition = z.output<typeof CoreScriptDefinitionSchema>;

export const CoreScriptSourceLayerSchema = z.strictObject({
  sourceKey: z.string().min(1),
  source: CoreScriptSourceKindSchema.exclude([
    'local-disabled',
    'workspace-manifest-disabled',
    'workspace-hook-disabled',
    'none',
  ]),
  file: z.string().min(1).optional(),
  note: z.enum(['overridden-fallback', 'not-found', 'used-config']).optional(),
  command: z.string().nullable(),
  status: z.enum(['active', 'disabled', 'overridden', 'absent']),
});
export type CoreScriptSourceLayer = z.output<
  typeof CoreScriptSourceLayerSchema
>;

export const CoreScriptDefinitionListParamsSchema = z.strictObject({
  target: CoreScriptTargetSchema,
  layer: z.enum(['effective', 'local']).optional(),
});
export type CoreScriptDefinitionListParams = z.output<
  typeof CoreScriptDefinitionListParamsSchema
>;
export const CoreScriptDefinitionListResultSchema = z.strictObject({
  definitions: z.array(CoreScriptDefinitionSchema),
  settings: z.record(z.string().min(1), storedScriptValue).optional(),
  revision: z.int().nonnegative().optional(),
});
export type CoreScriptDefinitionListResult = z.output<
  typeof CoreScriptDefinitionListResultSchema
>;

export const CoreScriptDefinitionGetParamsSchema = z.strictObject({
  target: CoreScriptTargetSchema,
  name: scriptName,
});
export type CoreScriptDefinitionGetParams = z.output<
  typeof CoreScriptDefinitionGetParamsSchema
>;
export const CoreScriptDefinitionGetResultSchema = z.strictObject({
  name: z.string().min(1),
  definition: CoreScriptDefinitionSchema.nullable(),
  layers: z.array(CoreScriptSourceLayerSchema),
  effectiveCommand: z.string().nullable(),
});
export type CoreScriptDefinitionGetResult = z.output<
  typeof CoreScriptDefinitionGetResultSchema
>;

const revision = z.int().nonnegative();

export const CoreScriptDefinitionUpsertParamsSchema = z.strictObject({
  target: CoreScriptTargetSchema,
  name: settingName,
  value: CoreScriptValueSchema,
  expectedRevision: revision.optional(),
});
export type CoreScriptDefinitionUpsertParams = z.output<
  typeof CoreScriptDefinitionUpsertParamsSchema
>;
export const CoreScriptDefinitionDeleteParamsSchema = z.strictObject({
  target: CoreScriptTargetSchema,
  name: settingName,
  expectedRevision: revision.optional(),
});
export type CoreScriptDefinitionDeleteParams = z.output<
  typeof CoreScriptDefinitionDeleteParamsSchema
>;
export const CoreScriptDefinitionChangeResultSchema = z.strictObject({
  name: z.string().min(1),
});
export type CoreScriptDefinitionChangeResult = z.output<
  typeof CoreScriptDefinitionChangeResultSchema
>;

export const CoreScriptQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_SCRIPT_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
export const CoreScriptInstructionErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(CORE_SCRIPT_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  },
);

export const CORE_SCRIPT_DEFINITION_QUERIES = defineCanopyQueryRegistry(
  'core',
  {
    'core.script.definition.list': defineCanopyQuery({
      plane: 'core',
      domain: 'script',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_GRANTS.read],
      params: CoreScriptDefinitionListParamsSchema,
      result: CoreScriptDefinitionListResultSchema,
      error: CoreScriptQueryErrorSchema,
    }),
    'core.script.definition.get': defineCanopyQuery({
      plane: 'core',
      domain: 'script',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_SCRIPT_GRANTS.read],
      params: CoreScriptDefinitionGetParamsSchema,
      result: CoreScriptDefinitionGetResultSchema,
      error: CoreScriptQueryErrorSchema,
    }),
  },
);

export const CORE_SCRIPT_DEFINITION_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.script.definition.upsert': defineCanopyInstruction({
      plane: 'core',
      domain: 'script',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_SCRIPT_GRANTS.write],
      params: CoreScriptDefinitionUpsertParamsSchema,
      result: CoreScriptDefinitionChangeResultSchema,
      error: CoreScriptInstructionErrorSchema,
    }),
    'core.script.definition.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'script',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_SCRIPT_GRANTS.write],
      params: CoreScriptDefinitionDeleteParamsSchema,
      result: CoreScriptDefinitionChangeResultSchema,
      error: CoreScriptInstructionErrorSchema,
    }),
  });
