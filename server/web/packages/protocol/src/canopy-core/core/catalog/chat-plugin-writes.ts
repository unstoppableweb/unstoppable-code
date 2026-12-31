import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';

export const CHAT_PLUGIN_WRITE_GRANT = 'core.catalog.chatPlugin.write';

export const CHAT_PLUGIN_ERROR_CODES = {
  invalid: 'core.catalog.chatPlugin.invalid',
  writeFailed: 'core.catalog.chatPlugin.writeFailed',
} as const;

export const CHAT_PLUGIN_MAX_SKILLS = 2_000;
export const CHAT_PLUGIN_MAX_WARNINGS = 200;

const SegmentSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      value !== '.' &&
      value !== '..' &&
      !value.includes('/') &&
      !value.includes('\\') &&
      !value.includes('\0'),
    { message: 'Not a single folder name.' },
  );

const SourcePathSchema = z.string().min(1).max(4096);

const meta = CanopyRequestMetadataSchema.optional();
const WarningsSchema = z
  .array(z.string().max(2048))
  .max(CHAT_PLUGIN_MAX_WARNINGS);

const ChatScopeShape = {
  projectId: SegmentSchema,
  worktreeKey: SegmentSchema,
  chatId: SegmentSchema,
};

export const ChatPluginSkillSchema = z.strictObject({
  name: z.string().min(1).max(512),
  sourceDir: SourcePathSchema,
});
export type ChatPluginSkill = z.output<typeof ChatPluginSkillSchema>;

export const ChatPluginSkillDirMaterializeParamsSchema = z.strictObject({
  ...ChatScopeShape,
  skills: z.array(ChatPluginSkillSchema).max(CHAT_PLUGIN_MAX_SKILLS),
  _meta: meta,
});
export type ChatPluginSkillDirMaterializeParams = z.output<
  typeof ChatPluginSkillDirMaterializeParamsSchema
>;

export const ChatPluginSkillDirMaterializeResultSchema = z.strictObject({
  pluginDir: SourcePathSchema.nullable(),
  warnings: WarningsSchema,
});
export type ChatPluginSkillDirMaterializeResult = z.output<
  typeof ChatPluginSkillDirMaterializeResultSchema
>;

export const ChatPluginProjectParamsSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('withoutMcpServers'),
    ...ChatScopeShape,
    sourcePluginPath: SourcePathSchema,
    marketplaceId: z.string().min(1).max(512),
    pluginName: z.string().min(1).max(512),
    _meta: meta,
  }),
  z.strictObject({
    kind: z.literal('launch'),
    ...ChatScopeShape,
    sourcePluginPath: SourcePathSchema,
    removeModules: z.boolean(),
    removeMcpServers: z.boolean(),
    _meta: meta,
  }),
]);
export type ChatPluginProjectParams = z.output<
  typeof ChatPluginProjectParamsSchema
>;

export const ChatPluginProjectResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    path: SourcePathSchema,
    warnings: WarningsSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    errorCode: z.string().max(64).nullable(),
    warnings: WarningsSchema,
  }),
]);
export type ChatPluginProjectResult = z.output<
  typeof ChatPluginProjectResultSchema
>;

export const ChatPluginRemoveParamsSchema = z.strictObject({
  projectId: SegmentSchema,
  worktreeKey: SegmentSchema,
  chatId: SegmentSchema.optional(),
  _meta: meta,
});
export type ChatPluginRemoveParams = z.output<
  typeof ChatPluginRemoveParamsSchema
>;

export const ChatPluginRemoveResultSchema = z.strictObject({
  removed: z.boolean(),
  errorCode: z.string().max(64).nullable(),
});
export type ChatPluginRemoveResult = z.output<
  typeof ChatPluginRemoveResultSchema
>;

const RelativeFolderSchema = z.array(SegmentSchema).min(2).max(3);

export const ChatPluginRelocateParamsSchema = z.strictObject({
  source: RelativeFolderSchema,
  destination: RelativeFolderSchema,
  mode: z.enum(['merge', 'renameIfAbsent']),
  _meta: meta,
});
export type ChatPluginRelocateParams = z.output<
  typeof ChatPluginRelocateParamsSchema
>;

export const ChatPluginRelocateResultSchema = z.strictObject({
  outcome: z.enum(['moved', 'merged', 'absent', 'skipped', 'failed']),
});
export type ChatPluginRelocateResult = z.output<
  typeof ChatPluginRelocateResultSchema
>;

const ChatPluginErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      CHAT_PLUGIN_ERROR_CODES.invalid,
      CHAT_PLUGIN_ERROR_CODES.writeFailed,
    ])
    .optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

const BASE = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
  idempotency: 'none',
  requiredGrants: [CHAT_PLUGIN_WRITE_GRANT],
  error: ChatPluginErrorSchema,
} as const;

export const CORE_CATALOG_CHAT_PLUGIN_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.chatPlugin.skillDir.materialize': defineCanopyInstruction({
      ...BASE,
      params: ChatPluginSkillDirMaterializeParamsSchema,
      result: ChatPluginSkillDirMaterializeResultSchema,
    }),
    'core.catalog.chatPlugin.project': defineCanopyInstruction({
      ...BASE,
      params: ChatPluginProjectParamsSchema,
      result: ChatPluginProjectResultSchema,
    }),
    'core.catalog.chatPlugin.remove': defineCanopyInstruction({
      ...BASE,
      params: ChatPluginRemoveParamsSchema,
      result: ChatPluginRemoveResultSchema,
    }),
    'core.catalog.chatPlugin.relocate': defineCanopyInstruction({
      ...BASE,
      params: ChatPluginRelocateParamsSchema,
      result: ChatPluginRelocateResultSchema,
    }),
  });
