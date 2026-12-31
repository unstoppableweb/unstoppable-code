import { z } from 'zod';
import {
  CLAUDE_MOD_COMPOSER_TEXT_LIMIT,
  EXTENSION_UI_LIMITS,
  parseClaudeModSurfaceCommand,
} from '../../../extension-ui';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_CATALOG_CLAUDE_MODS_GRANTS = {
  read: 'core.catalog.claudeMods.read',
  write: 'core.catalog.claudeMods.write',
} as const;

export const CORE_CATALOG_CLAUDE_MODS_CONFIG_DIR_MISMATCH_CODE =
  'core.catalog.claudeMods.configDirMismatch' as const;

export const CORE_CATALOG_CLAUDE_MODS_ERROR_CODES = [
  CORE_CATALOG_CLAUDE_MODS_CONFIG_DIR_MISMATCH_CODE,
] as const;

const ClaudeModsPluginIdSchema = z
  .string()
  .regex(/^[^@\s/\\]{1,200}@[^@\s\\]{1,200}$/);

const ClaudeModsContentDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const ClaudeModsContextIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/);

const ClaudeModsDetailsPartSchema = z.string().regex(/^[^\s\\]{1,200}$/);

const ClaudeConfigDirHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const CatalogClaudeModsChatContextSchema = z.strictObject({
  projectId: ClaudeModsContextIdSchema,
  worktreeId: ClaudeModsContextIdSchema,
  chatId: ClaudeModsContextIdSchema,
  repoId: ClaudeModsContextIdSchema.optional(),
});
export type CatalogClaudeModsChatContext = z.output<
  typeof CatalogClaudeModsChatContextSchema
>;

export const CatalogClaudeModPluginDetailsTargetSchema = z.strictObject({
  marketplaceId: ClaudeModsDetailsPartSchema,
  pluginName: ClaudeModsDetailsPartSchema,
});
export type CatalogClaudeModPluginDetailsTarget = z.output<
  typeof CatalogClaudeModPluginDetailsTargetSchema
>;

export const CatalogClaudeModPluginStatusSchema = z.enum([
  'allowed',
  'changed',
  'not-allowed',
  'unavailable',
]);
export type CatalogClaudeModPluginStatus = z.output<
  typeof CatalogClaudeModPluginStatusSchema
>;

export const CatalogClaudeModPluginStateSchema = z.strictObject({
  pluginId: ClaudeModsPluginIdSchema,
  status: CatalogClaudeModPluginStatusSchema,
  contentDigest: ClaudeModsContentDigestSchema.optional(),
  details: CatalogClaudeModPluginDetailsTargetSchema.optional(),
});
export type CatalogClaudeModPluginState = z.output<
  typeof CatalogClaudeModPluginStateSchema
>;

export const CatalogClaudeModsStateSchema = z.strictObject({
  enabled: z.boolean(),
  modsDisabled: z.boolean(),
  authorityUnreadable: z.boolean(),
  plugin: CatalogClaudeModPluginStateSchema.optional(),
});
export type CatalogClaudeModsState = z.output<
  typeof CatalogClaudeModsStateSchema
>;

export const CatalogClaudeModsGetParamsSchema = z.strictObject({
  admissionEnabled: z.boolean(),
  pluginId: ClaudeModsPluginIdSchema.optional(),
  context: CatalogClaudeModsChatContextSchema.optional(),
  claudeConfigDirHash: ClaudeConfigDirHashSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogClaudeModsGetParams = z.output<
  typeof CatalogClaudeModsGetParamsSchema
>;

export const CatalogClaudeModsUpdateErrorCodeSchema = z.enum([
  'flag-off',
  'invalid-input',
  'plugin-not-found',
  'plugin-ambiguous',
  'not-a-mod',
  'plugin-unreadable',
  'digest-changed',
  'authority-unreadable',
  'save-failed',
  'save-outcome-unknown',
]);
export type CatalogClaudeModsUpdateErrorCode = z.output<
  typeof CatalogClaudeModsUpdateErrorCodeSchema
>;

export const CatalogClaudeModsUpdateActionSchema = z.discriminatedUnion(
  'action',
  [
    z.strictObject({
      action: z.literal('allow'),
      pluginId: ClaudeModsPluginIdSchema,
      contentDigest: ClaudeModsContentDigestSchema,
      context: CatalogClaudeModsChatContextSchema.optional(),
    }),
    z.strictObject({
      action: z.literal('disallow'),
      pluginId: ClaudeModsPluginIdSchema,
      context: CatalogClaudeModsChatContextSchema.optional(),
    }),
    z.strictObject({
      action: z.literal('set-mods-disabled'),
      modsDisabled: z.boolean(),
    }),
  ],
);
export type CatalogClaudeModsUpdateAction = z.output<
  typeof CatalogClaudeModsUpdateActionSchema
>;

export const CatalogClaudeModsUpdateParamsSchema = z.strictObject({
  admissionEnabled: z.boolean(),
  update: CatalogClaudeModsUpdateActionSchema,
  claudeConfigDirHash: ClaudeConfigDirHashSchema.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CatalogClaudeModsUpdateParams = z.output<
  typeof CatalogClaudeModsUpdateParamsSchema
>;

export const CatalogClaudeModsUpdateResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    state: CatalogClaudeModsStateSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    code: CatalogClaudeModsUpdateErrorCodeSchema,
  }),
]);
export type CatalogClaudeModsUpdateResult = z.output<
  typeof CatalogClaudeModsUpdateResultSchema
>;

export const CatalogClaudeProjectServersSchema = z.strictObject({
  pluginId: ClaudeModsPluginIdSchema,
  folder: z.string().min(1).max(4096),
  project: z.string().min(1).max(200).optional(),
  contentDigest: ClaudeModsContentDigestSchema,
  servers: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(200),
        command: z.string().max(500).optional(),
        helper: z.string().max(500).optional(),
      }),
    )
    .max(50),
  runsHooks: z.boolean(),
  available: z.boolean(),
  answer: z.enum(['none', 'changed', 'allowed', 'refused']),
});
export type CatalogClaudeProjectServers = z.output<
  typeof CatalogClaudeProjectServersSchema
>;

export const CatalogClaudeProjectServersGetParamsSchema = z.strictObject({
  admissionEnabled: z.boolean(),
  context: CatalogClaudeModsChatContextSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogClaudeProjectServersGetParams = z.output<
  typeof CatalogClaudeProjectServersGetParamsSchema
>;

export const CatalogClaudeProjectServersGetResultSchema = z.strictObject({
  projectServers: z.array(CatalogClaudeProjectServersSchema),
});
export type CatalogClaudeProjectServersGetResult = z.output<
  typeof CatalogClaudeProjectServersGetResultSchema
>;

export const CatalogClaudeProjectServersAnswerParamsSchema = z.strictObject({
  admissionEnabled: z.boolean(),
  pluginId: ClaudeModsPluginIdSchema,
  contentDigest: ClaudeModsContentDigestSchema,
  allowed: z.boolean(),
  where: z.union([
    z.strictObject({ context: CatalogClaudeModsChatContextSchema }),
    z.strictObject({ folder: z.string().min(1).max(4096) }),
  ]),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CatalogClaudeProjectServersAnswerParams = z.output<
  typeof CatalogClaudeProjectServersAnswerParamsSchema
>;

export const CatalogClaudeProjectServersAnswerResultSchema =
  z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true) }),
    z.strictObject({
      ok: z.literal(false),
      code: CatalogClaudeModsUpdateErrorCodeSchema,
    }),
  ]);
export type CatalogClaudeProjectServersAnswerResult = z.output<
  typeof CatalogClaudeProjectServersAnswerResultSchema
>;

const surfaceId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const name = z.string().min(1).max(EXTENSION_UI_LIMITS.name);
const text = z.string().max(EXTENSION_UI_LIMITS.text);
const draft = z.string().max(CLAUDE_MOD_COMPOSER_TEXT_LIMIT);
const control = {
  press: z.strictObject({ plugin: name, handle: z.int() }),
  key: name,
};
const site = { site: z.enum(['band', 'pane']), instanceId: name };
const surfaceCommand = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('resend') }),
    z.strictObject({
      kind: z.literal('press'),
      ...control,
      href: z.string().max(2048).optional(),
    }),
    z.strictObject({
      kind: z.literal('input'),
      ...control,
      event: z.enum(['change', 'submit']),
      value: text,
    }),
    z.strictObject({ kind: z.literal('select'), ...control, value: text }),
    z.strictObject({ kind: z.literal('pane-show'), paneId: name }),
    z.strictObject({ kind: z.literal('pane-close'), paneId: name }),
    z.strictObject({ kind: z.literal('pane-focus'), paneId: name.nullable() }),
    z.strictObject({
      kind: z.literal('pane-resize'),
      paneId: name,
      columns: z.int(),
      rows: z.int(),
    }),
    z.strictObject({
      kind: z.literal('scroll'),
      ...site,
      offset: z.int(),
      by: z.int(),
      bodyRows: z.int(),
      contentRows: z.int(),
    }),
    z.strictObject({
      kind: z.literal('focus'),
      ...site,
      isHeld: z.boolean(),
      element: z.strictObject({ plugin: name, key: name }).nullable(),
    }),
    z.strictObject({
      kind: z.literal('composer-use'),
      inUse: z.boolean(),
      answererId: name,
    }),
    z.strictObject({
      kind: z.literal('composer-answer'),
      requestId: name,
      answer: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('read'),
          text: draft,
          cursor: z.int(),
        }),
        z.strictObject({
          kind: z.literal('selection'),
          text: draft.nullable(),
        }),
        z.strictObject({ kind: z.literal('copy'), copied: z.boolean() }),
        z.strictObject({ kind: z.literal('fill'), filled: z.boolean() }),
      ]),
    }),
  ])
  .refine((value) => parseClaudeModSurfaceCommand(value) !== null);

const surfaceParams = z.strictObject({
  projectId: surfaceId,
  worktreeId: surfaceId,
  chatId: surfaceId,
  command: surfaceCommand,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

const claudeModsInstructionError = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_CATALOG_CLAUDE_MODS_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export const CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.claudeMods.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_CLAUDE_MODS_GRANTS.read],
      params: CatalogClaudeModsGetParamsSchema,
      result: CatalogClaudeModsStateSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_CLAUDE_MODS_ERROR_CODES),
    }),
    'core.catalog.claudeMods.projectServers.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_CLAUDE_MODS_GRANTS.read],
      params: CatalogClaudeProjectServersGetParamsSchema,
      result: CatalogClaudeProjectServersGetResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_CLAUDE_MODS_ERROR_CODES),
    }),
  });

export const CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.claudeMods.surfaceCommand': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_CATALOG_CLAUDE_MODS_GRANTS.write],
      params: surfaceParams,
      result: z.strictObject({}),
      error: CanopyErrorPayloadSchema.extend({
        code: z.never().optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
    }),
    'core.catalog.claudeMods.projectServers.answer': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_CATALOG_CLAUDE_MODS_GRANTS.write],
      params: CatalogClaudeProjectServersAnswerParamsSchema,
      result: CatalogClaudeProjectServersAnswerResultSchema,
      error: claudeModsInstructionError,
    }),
    'core.catalog.claudeMods.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_CATALOG_CLAUDE_MODS_GRANTS.write],
      params: CatalogClaudeModsUpdateParamsSchema,
      result: CatalogClaudeModsUpdateResultSchema,
      error: claudeModsInstructionError,
    }),
  });

export const CORE_CATALOG_CLAUDE_MODS_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS),
];
