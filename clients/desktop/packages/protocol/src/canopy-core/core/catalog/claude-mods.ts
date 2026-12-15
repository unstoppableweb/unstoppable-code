import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

// ---------------------------------------------------------------------------
// Claude Mod admission controls on core-daemon (CAN-9911).
//
// Core owns preferences (`claudeModAdmissions`, `claudeModsDisabled`) and
// inspects installed Claude plugins, catalog copies, auto-loaded plugins and
// session Mods on disk to compute admission state and commit allow / disallow /
// kill-switch updates atomically.
//
// Only Electron main's proven desktop peer holds these grants; windows, CLI,
// Remote Control bridge and other peers never do. Host paths and environment
// values never cross the wire: an optional `claudeConfigDirHash` carries only
// a SHA-256 hex digest of the caller's canonicalized Claude config directory so
// the daemon refuses fail-closed when its config directory differs.
// ---------------------------------------------------------------------------

/** Peer-only grants for Claude Mod admission reads and writes. */
export const CORE_CATALOG_CLAUDE_MODS_GRANTS = {
  read: 'core.catalog.claudeMods.read',
  write: 'core.catalog.claudeMods.write',
} as const;

/** Operation code returned when the daemon's Claude config dir differs from the caller's. */
export const CORE_CATALOG_CLAUDE_MODS_CONFIG_DIR_MISMATCH_CODE =
  'core.catalog.claudeMods.configDirMismatch' as const;

export const CORE_CATALOG_CLAUDE_MODS_ERROR_CODES = [
  CORE_CATALOG_CLAUDE_MODS_CONFIG_DIR_MISMATCH_CODE,
] as const;

// Matches `packages/protocol/src/claude-mods/index.ts`: catalog marketplace ids
// may contain `/` (`builtin/app`, `curated/cloud`).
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
  /** Host-evaluated value of the desktop Claude Mod admission feature flag. */
  admissionEnabled: z.boolean(),
  pluginId: ClaudeModsPluginIdSchema.optional(),
  context: CatalogClaudeModsChatContextSchema.optional(),
  /**
   * Optional SHA-256 hex digest of the caller's canonical Claude config
   * directory. Never carries a host path; when present, the core verifies its
   * own resolved config directory matches and refuses with
   * `failed_precondition` (`core.catalog.claudeMods.configDirMismatch`) if it
   * differs.
   */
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
  /** Host-evaluated value of the desktop Claude Mod admission feature flag. */
  admissionEnabled: z.boolean(),
  update: CatalogClaudeModsUpdateActionSchema,
  /**
   * Optional SHA-256 hex digest of the caller's canonical Claude config
   * directory. Verified before reading or writing plugin admission state.
   */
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
  });

export const CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    // Each admission write commits atomically into the daemon's preferences
    // repository; a lost reply is never replayed, the caller reads state again.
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

/** Every operation this slice adds, for routing and lease binding. */
export const CORE_CATALOG_CLAUDE_MODS_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS),
];
