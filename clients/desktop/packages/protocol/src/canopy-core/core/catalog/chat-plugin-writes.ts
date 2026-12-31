import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';

/*
 * CAN-9911: `<data>/chat-plugins` (storage row `chat_plugins`) is written only
 * by core-daemon. Electron main resolves which skills and plugins a chat
 * launch selects, then asks the daemon to build the chat's generated skill
 * plugin folder, its projected plugin copies, to remove a chat's or a
 * worktree's folders, and to relocate folders during the cowork migrations.
 * The daemon derives every folder from its own data root and the folder
 * names given; no request names a destination path.
 */

/**
 * Held only by the launching desktop's proven peer connection, never by a
 * window or a renderer relay.
 */
export const CHAT_PLUGIN_WRITE_GRANT = 'core.catalog.chatPlugin.write';

export const CHAT_PLUGIN_ERROR_CODES = {
  invalid: 'core.catalog.chatPlugin.invalid',
  writeFailed: 'core.catalog.chatPlugin.writeFailed',
} as const;

/** Most skills one chat launch can link; far above any real selection. */
export const CHAT_PLUGIN_MAX_SKILLS = 2_000;
/** Warnings the daemon returns per request; the rest are dropped. */
export const CHAT_PLUGIN_MAX_WARNINGS = 200;

/**
 * One folder name under `<data>/chat-plugins`. Ids reach here from main's
 * own validated project, worktree and chat ids; the daemon refuses
 * separators, NUL and dot segments again before joining.
 */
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

/** An absolute host path main resolved for an installed skill or plugin. */
const SourcePathSchema = z.string().min(1).max(4096);

const meta = CanopyRequestMetadataSchema.optional();
const WarningsSchema = z
  .array(z.string().max(2048))
  .max(CHAT_PLUGIN_MAX_WARNINGS);

/**
 * A chat's folder: `<data>/chat-plugins/<projectId>/<worktreeKey>/<chatId>`.
 * `worktreeKey` is the worktree's owned-storage key, which main resolves
 * (inside a purge it comes from the captured keys of a row already gone).
 */
const ChatScopeShape = {
  projectId: SegmentSchema,
  worktreeKey: SegmentSchema,
  chatId: SegmentSchema,
};

export const ChatPluginSkillSchema = z.strictObject({
  /** The deduplicated skill folder name inside the generated plugin. */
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
  /** The generated plugin folder, or null when no skill could be linked. */
  pluginDir: SourcePathSchema.nullable(),
  warnings: WarningsSchema,
});
export type ChatPluginSkillDirMaterializeResult = z.output<
  typeof ChatPluginSkillDirMaterializeResultSchema
>;

export const ChatPluginProjectParamsSchema = z.discriminatedUnion('kind', [
  /** Remove only the plugin's MCP server declarations (flag-off shape). */
  z.strictObject({
    kind: z.literal('withoutMcpServers'),
    ...ChatScopeShape,
    sourcePluginPath: SourcePathSchema,
    marketplaceId: z.string().min(1).max(512),
    pluginName: z.string().min(1).max(512),
    _meta: meta,
  }),
  /** The Claude Mod admission projection (modules and/or MCP servers). */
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
    /**
     * The file-system error code behind a failed copy, when there was one.
     * Never a message: messages can name paths.
     */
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
  /** One chat's folder; omitted removes the whole worktree's folder. */
  chatId: SegmentSchema.optional(),
  _meta: meta,
});
export type ChatPluginRemoveParams = z.output<
  typeof ChatPluginRemoveParamsSchema
>;

export const ChatPluginRemoveResultSchema = z.strictObject({
  /** False when removal failed; the folder is generated state, so best-effort. */
  removed: z.boolean(),
  errorCode: z.string().max(64).nullable(),
});
export type ChatPluginRemoveResult = z.output<
  typeof ChatPluginRemoveResultSchema
>;

/** Folder names below `<data>/chat-plugins`, 2 or 3 deep. */
const RelativeFolderSchema = z.array(SegmentSchema).min(2).max(3);

export const ChatPluginRelocateParamsSchema = z.strictObject({
  source: RelativeFolderSchema,
  destination: RelativeFolderSchema,
  /**
   * `merge`: an existing destination keeps its entries and gains the
   * source's missing ones (the standalone-chat migration).
   * `renameIfAbsent`: move only when the destination does not exist (the
   * work-entry migration).
   */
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

/** Served by core-daemon to the launching desktop's peer (CAN-9911). */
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
