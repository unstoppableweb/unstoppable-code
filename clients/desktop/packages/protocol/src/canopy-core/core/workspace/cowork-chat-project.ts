import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyJsonValueSchema,
  canopyJsonObjectSchemaWithin,
  canopyJsonValueSchemaWithin,
  type CanopyJsonValue,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

/*
 * `core.workspace.cowork.instructions.*`,
 * `core.workspace.templateShare.{snapshot.get,pins.resolve,desktop.*}`,
 * `core.workspace.cowork.templateShare.record`,
 * `core.workspace.cowork.provision`, and
 * `core.workspace.cowork.orgDefault.ensure` (CAN-9912):
 *
 * Daemon-served operations for desktop Cowork (chat project) instructions,
 * template sharing (Cloud + reviewed plugin pins + W5 manifest metadata),
 * default Cowork workspace provisioning, and organization default Chats
 * binding. Every operation requires a launching-desktop proven peer grant
 * on macOS, Linux, and Windows.
 */

const WorkspaceIdSchema = z.string().min(1).max(512);
const JsonObjectSchema = z.record(z.string(), CanopyJsonValueSchema);
const SnapshotJsonObjectSchema = z.record(
  z.string(),
  canopyJsonValueSchemaWithin(4 * 1024 * 1024),
);

export const CORE_COWORK_CHAT_PROJECT_GRANTS = {
  instructionsRead: 'core.workspace.cowork.instructions.read',
  instructionsWrite: 'core.workspace.cowork.instructions.write',
  templateShareRead: 'core.workspace.templateShare.desktop.read',
  templateShareWrite: 'core.workspace.templateShare.desktop.write',
  provisionWrite: 'core.workspace.cowork.provision.write',
} as const;

export const CORE_COWORK_CHAT_PROJECT_ERROR_CODES = [
  'core.workspace.cowork.callerRefused',
  'core.workspace.cowork.notFound',
  'core.workspace.cowork.unavailable',
  'core.workspace.cowork.folderMissing',
  'core.workspace.cowork.instructions.changed',
  'core.workspace.cowork.instructions.unsupportedLayout',
  'core.workspace.cowork.provision.refused',
  'core.workspace.templateShare.cloudError',
  'core.workspace.templateShare.unauthenticated',
  'core.workspace.templateShare.unavailable',
  'core.workspace.templateShare.resourceContextDenied',
] as const;

export type CoreCoworkChatProjectErrorCode =
  (typeof CORE_COWORK_CHAT_PROJECT_ERROR_CODES)[number];

const CoworkChatProjectErrorSchema = inherentOperationErrorSchema(
  CORE_COWORK_CHAT_PROJECT_ERROR_CODES,
);

export const CoreCoworkInstructionFileNameSchema = z.enum([
  'AGENTS.md',
  'CLAUDE.md',
]);
export type CoreCoworkInstructionFileName = z.output<
  typeof CoreCoworkInstructionFileNameSchema
>;

export const CoreCoworkInstructionLayoutSchema = z.enum([
  'alias',
  'mirrors',
  'divergent',
  'create-counterpart',
]);
export type CoreCoworkInstructionLayout = z.output<
  typeof CoreCoworkInstructionLayoutSchema
>;

export const CoreCoworkInstructionsLoadParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
});
export type CoreCoworkInstructionsLoadParams = z.output<
  typeof CoreCoworkInstructionsLoadParamsSchema
>;

export const CoreCoworkInstructionsLoadResultSchema = z.strictObject({
  content: z.string(),
  fileName: CoreCoworkInstructionFileNameSchema,
  layout: CoreCoworkInstructionLayoutSchema,
  revision: z.string().min(1),
});
export type CoreCoworkInstructionsLoadResult = z.output<
  typeof CoreCoworkInstructionsLoadResultSchema
>;

export const CoreCoworkInstructionsSaveParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  content: z.string(),
  revision: z.string().min(1).max(256),
});
export type CoreCoworkInstructionsSaveParams = z.output<
  typeof CoreCoworkInstructionsSaveParamsSchema
>;

export const CoreCoworkInstructionsSaveResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('saved'),
    }),
    z.strictObject({
      status: z.literal('conflict'),
      reloadRequired: z.literal(true),
      message: z.string().min(1),
    }),
    z.strictObject({
      status: z.literal('partial-save'),
      reloadRequired: z.literal(true),
      savedFiles: z.array(CoreCoworkInstructionFileNameSchema),
      failedFile: CoreCoworkInstructionFileNameSchema,
      stage: z.enum(['primary', 'mirror', 'counterpart']),
      failedFileMayHaveChanged: z.boolean(),
      message: z.string().min(1),
    }),
  ],
);
export type CoreCoworkInstructionsSaveResult = z.output<
  typeof CoreCoworkInstructionsSaveResultSchema
>;

export const CoreTemplateShareSnapshotGetParamsSchema = z.strictObject({
  externalId: z.string().min(1).max(256),
  expectedContentHash: z.string().min(1).max(128).optional(),
  readPluginPins: z.boolean().optional(),
});
export type CoreTemplateShareSnapshotGetParams = z.output<
  typeof CoreTemplateShareSnapshotGetParamsSchema
>;

export const CoreTemplateShareSnapshotGetResultSchema = z.strictObject({
  snapshot: SnapshotJsonObjectSchema,
});
export type CoreTemplateShareSnapshotGetResult = z.output<
  typeof CoreTemplateShareSnapshotGetResultSchema
>;

const ShareablePluginSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('builtin'),
    id: z.string().min(1).max(256),
  }),
  z.strictObject({
    type: z.literal('github'),
    repo: z.string().min(1).max(512),
  }),
]);

const ShareableCodexSourceSchema = z.strictObject({
  type: z.literal('codex-builtin'),
  id: z.string().min(1).max(256),
});

export const CoreTemplateSharePluginRefSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('skill'),
    source: ShareablePluginSourceSchema,
    skill_name: z.string().min(1).max(256),
  }),
  z.strictObject({
    type: z.literal('plugin'),
    marketplace: ShareablePluginSourceSchema,
    plugin_name: z.string().min(1).max(256),
    revision: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({
    type: z.literal('claude_plugin'),
    marketplace: ShareablePluginSourceSchema,
    plugin_name: z.string().min(1).max(256),
    revision: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({
    type: z.literal('codex_plugin'),
    marketplace: ShareableCodexSourceSchema,
    plugin_name: z.string().min(1).max(256),
  }),
]);
export type CoreTemplateSharePluginRef = z.output<
  typeof CoreTemplateSharePluginRefSchema
>;

const TemplateStartPageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('file'),
    repoId: z.string().min(1).max(256).optional(),
    path: z.string().min(1).max(1024),
  }),
  z.strictObject({
    kind: z.literal('url'),
    url: z.string().min(1).max(2048),
  }),
]);

export const CoreTemplateShareDocumentSchema = z.strictObject({
  version: z.literal(2),
  name: z.string().max(512),
  description: z.string().max(16_384),
  color: z.string().max(64).optional(),
  instructions: z.string(),
  plugins: z.array(CoreTemplateSharePluginRefSchema).max(512),
  customSkills: z
    .array(
      z.strictObject({
        clientKey: z.string().min(1).max(512),
        name: z.string().min(1).max(256),
        rawSkill: z.string(),
      }),
    )
    .max(256),
  starterPrompts: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(256),
        text: z.string().max(8_192),
      }),
    )
    .max(64),
  mcpServerRefs: z
    .array(
      z.strictObject({
        serverId: z.string().min(1).max(256),
        configId: z.string().min(1).max(256),
      }),
    )
    .max(64)
    .optional(),
  startPage: TemplateStartPageSchema.optional(),
});
export type CoreTemplateShareDocument = z.output<
  typeof CoreTemplateShareDocumentSchema
>;

export const CoreTemplateShareDocumentBuildSelectionsSchema = z.strictObject({
  collectionIds: z.array(z.string().max(512)).max(512),
  skillRefs: z
    .array(
      z.strictObject({
        sourceId: z.string().min(1).max(256),
        skillName: z.string().min(1).max(256),
      }),
    )
    .max(512),
  pluginRefs: z
    .array(
      z.strictObject({
        marketplaceId: z.string().min(1).max(256),
        pluginName: z.string().min(1).max(256),
      }),
    )
    .max(512),
  mcpServerRefs: z
    .array(
      z.strictObject({
        serverId: z.string().min(1).max(256),
        configId: z.string().min(1).max(256),
      }),
    )
    .max(512)
    .optional(),
});
export type CoreTemplateShareDocumentBuildSelections = z.output<
  typeof CoreTemplateShareDocumentBuildSelectionsSchema
>;

export const CoreTemplateShareDocumentBuildParamsSchema = z.strictObject({
  name: z.string().max(512),
  description: z.string().max(16_384).optional(),
  color: z.string().max(64).optional(),
  startPage: TemplateStartPageSchema.optional(),
  instructions: z.string(),
  defaultPluginSelections:
    CoreTemplateShareDocumentBuildSelectionsSchema.optional(),
});
export type CoreTemplateShareDocumentBuildParams = z.output<
  typeof CoreTemplateShareDocumentBuildParamsSchema
>;

export const CoreTemplateShareDocumentBuildResultSchema = z.strictObject({
  document: CoreTemplateShareDocumentSchema,
  omitted: z.strictObject({
    mcpServers: z.boolean(),
    unresolvedRefs: z.array(z.string()),
  }),
});
export type CoreTemplateShareDocumentBuildResult = z.output<
  typeof CoreTemplateShareDocumentBuildResultSchema
>;

export const CoreTemplateShareCapabilityPackageSchema = z.strictObject({
  version: z.literal(1),
  digest: z.string().min(1).max(256),
});
export type CoreTemplateShareCapabilityPackage = z.output<
  typeof CoreTemplateShareCapabilityPackageSchema
>;

export const CoreTemplateSharePinsResolveParamsSchema = z.strictObject({
  refs: z.array(CoreTemplateSharePluginRefSchema).max(512),
});
export type CoreTemplateSharePinsResolveParams = z.output<
  typeof CoreTemplateSharePinsResolveParamsSchema
>;

export const CoreTemplateSharePinsResolveResultSchema = z.strictObject({
  refs: z.array(CoreTemplateSharePluginRefSchema),
});
export type CoreTemplateSharePinsResolveResult = z.output<
  typeof CoreTemplateSharePinsResolveResultSchema
>;

const TemplateShareAudienceSchema = z.enum(['PUBLIC', 'TEAM', 'ORGANIZATION']);

export const CoreTemplateShareDesktopCreateParamsSchema = z.strictObject({
  document: CoreTemplateShareDocumentSchema,
  clientPublicationKey: z.string().min(1).max(256),
  audience: TemplateShareAudienceSchema.optional(),
  teamId: z.string().min(1).max(256).optional(),
  organizationId: z.string().min(1).max(256).optional(),
  capabilityPackage:
    CoreTemplateShareCapabilityPackageSchema.nullable().optional(),
  committedPackageUploadId: z.string().min(1).max(256).optional(),
});
export type CoreTemplateShareDesktopCreateParams = z.output<
  typeof CoreTemplateShareDesktopCreateParamsSchema
>;

export const CoreTemplateShareDesktopCreateResultSchema = z.strictObject({
  externalId: z.string().min(1),
  sharePath: z.string().min(1),
  pinnedContentHash: z.string().min(1),
});
export type CoreTemplateShareDesktopCreateResult = z.output<
  typeof CoreTemplateShareDesktopCreateResultSchema
>;

export const CoreTemplateShareDesktopRepublishParamsSchema = z.strictObject({
  externalId: z.string().min(1).max(256),
  document: CoreTemplateShareDocumentSchema,
  audience: TemplateShareAudienceSchema.optional(),
  teamId: z.string().min(1).max(256).optional(),
  organizationId: z.string().min(1).max(256).optional(),
  capabilityPackage:
    CoreTemplateShareCapabilityPackageSchema.nullable().optional(),
  committedPackageUploadId: z.string().min(1).max(256).optional(),
});
export type CoreTemplateShareDesktopRepublishParams = z.output<
  typeof CoreTemplateShareDesktopRepublishParamsSchema
>;

export const CoreTemplateShareDesktopRepublishResultSchema = z.strictObject({
  pinnedContentHash: z.string().min(1),
});
export type CoreTemplateShareDesktopRepublishResult = z.output<
  typeof CoreTemplateShareDesktopRepublishResultSchema
>;

export const CoreTemplateShareDesktopRevokeParamsSchema = z.strictObject({
  externalId: z.string().min(1).max(256),
});
export type CoreTemplateShareDesktopRevokeParams = z.output<
  typeof CoreTemplateShareDesktopRevokeParamsSchema
>;

export const CoreTemplateShareDesktopRevokeResultSchema = z.strictObject({
  ok: z.literal(true),
});
export type CoreTemplateShareDesktopRevokeResult = z.output<
  typeof CoreTemplateShareDesktopRevokeResultSchema
>;

export const CoreCoworkTemplateShareRecordParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  change: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('publication'),
      publicationKey: z.string().min(1).max(256),
    }),
    z.strictObject({
      kind: z.literal('share'),
      metadata: z
        .strictObject({
          externalId: z.string().min(1).max(256),
          pinnedContentHash: z.string().min(1).max(256),
        })
        .nullable(),
    }),
  ]),
});
export type CoreCoworkTemplateShareRecordParams = z.output<
  typeof CoreCoworkTemplateShareRecordParamsSchema
>;

export const CoreCoworkTemplateShareRecordResultSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
});
export type CoreCoworkTemplateShareRecordResult = z.output<
  typeof CoreCoworkTemplateShareRecordResultSchema
>;

export const CoreCoworkOrganizationOwnerSchema = z.strictObject({
  type: z.literal('organization'),
  organizationId: z.string().min(1).max(256),
  projectId: z.string().min(1).max(256),
  instanceId: z.string().min(1).max(256),
  bindingGeneration: z.number().int().min(0),
});
export type CoreCoworkOrganizationOwner = z.output<
  typeof CoreCoworkOrganizationOwnerSchema
>;

export const CoreCoworkProvisionParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  owner: CoreCoworkOrganizationOwnerSchema.optional(),
  publishToIndex: z.boolean().optional(),
  name: z.string().min(1).max(256),
  createdAt: z.string().min(1).max(128),
});
export type CoreCoworkProvisionParams = z.output<
  typeof CoreCoworkProvisionParamsSchema
>;

export const CoreCoworkProvisionResultSchema = z.strictObject({
  item: JsonObjectSchema,
  scaffold: z.boolean(),
  notify: z.boolean(),
});
export type CoreCoworkProvisionResult = z.output<
  typeof CoreCoworkProvisionResultSchema
>;

/**
 * CAN-9908 (`chat-project:create-from-template`): seeds a Cowork workspace
 * that `core.workspace.create` just made from a shared template or a curated
 * Blueprint, or completes a template install once its packaged capabilities
 * are in. One W5 commit (index color + manifest), then, for a seed, the
 * project's CLAUDE.md / AGENTS.md pair through the instructions store.
 */
const TemplateInstallIdSchema = z.string().min(1).max(256);
/**
 * One template-install JSON value's bound, as the snapshot's: a seeded
 * `cowork` settings value holds what the seed admits (64 starter prompts of
 * 8,192 characters, a 16,384-character description, a start page), past
 * {@link JsonObjectSchema}'s per-value cap even before JSON escaping; a
 * default plugin selections list can be as long.
 */
const TEMPLATE_INSTALL_JSON_MAX_BYTES = 4 * 1024 * 1024;
const TemplateInstallJsonObjectSchema = z.record(
  z.string(),
  canopyJsonValueSchemaWithin(TEMPLATE_INSTALL_JSON_MAX_BYTES),
);
const TemplateInstallHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const CoreCoworkTemplateInstallSeedSchema = z.strictObject({
  description: z.string().max(16_384),
  color: z.string().max(64).optional(),
  instructions: z.string(),
  starterPrompts: CoreTemplateShareDocumentSchema.shape.starterPrompts,
  startPage: TemplateStartPageSchema.optional(),
});
export type CoreCoworkTemplateInstallSeed = z.output<
  typeof CoreCoworkTemplateInstallSeedSchema
>;

export const CoreCoworkTemplateInstallApplyParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  /** The project's default plugin selections, written as given. */
  defaultPluginSelections: canopyJsonObjectSchemaWithin<
    Record<string, CanopyJsonValue>
  >(TEMPLATE_INSTALL_JSON_MAX_BYTES),
  change: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('seed'),
      origin: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('template'),
          externalId: TemplateInstallIdSchema,
          contentHash: TemplateInstallHashSchema,
          /** False while packaged capabilities still have to install. */
          complete: z.boolean(),
        }),
        z.strictObject({
          kind: z.literal('blueprint'),
          externalId: TemplateInstallIdSchema,
        }),
      ]),
      seed: CoreCoworkTemplateInstallSeedSchema,
    }),
    z.strictObject({
      kind: z.literal('complete'),
      externalId: TemplateInstallIdSchema,
      contentHash: TemplateInstallHashSchema,
    }),
  ]),
});
export type CoreCoworkTemplateInstallApplyParams = z.output<
  typeof CoreCoworkTemplateInstallApplyParamsSchema
>;

export const CoreCoworkTemplateInstallApplyResultSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  /** The Cowork sidebar item as committed. */
  item: TemplateInstallJsonObjectSchema,
});
export type CoreCoworkTemplateInstallApplyResult = z.output<
  typeof CoreCoworkTemplateInstallApplyResultSchema
>;

export const CoreCoworkOrgDefaultEnsureParamsSchema = z.strictObject({
  organizationId: z.string().min(1).max(256),
  deviceId: z.string().min(1).max(256),
  installationGeneration: z.number().int().min(0).max(2_147_483_647),
  name: z.string().min(1).max(256),
  createdAt: z.string().min(1).max(128),
});
export type CoreCoworkOrgDefaultEnsureParams = z.output<
  typeof CoreCoworkOrgDefaultEnsureParamsSchema
>;

export const CoreCoworkOrgDefaultEnsureResultSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  instanceId: z.string().min(1),
  scaffold: z.boolean(),
  notify: z.boolean(),
});
export type CoreCoworkOrgDefaultEnsureResult = z.output<
  typeof CoreCoworkOrgDefaultEnsureResultSchema
>;

export const CORE_COWORK_CHAT_PROJECT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.cowork.instructions.load': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.instructionsRead],
      params: CoreCoworkInstructionsLoadParamsSchema,
      result: CoreCoworkInstructionsLoadResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.templateShare.snapshot.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead],
      params: CoreTemplateShareSnapshotGetParamsSchema,
      result: CoreTemplateShareSnapshotGetResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.templateShare.pins.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead],
      params: CoreTemplateSharePinsResolveParamsSchema,
      result: CoreTemplateSharePinsResolveResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.templateShare.document.build': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead],
      params: CoreTemplateShareDocumentBuildParamsSchema,
      result: CoreTemplateShareDocumentBuildResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
  });

export const CORE_COWORK_CHAT_PROJECT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.cowork.instructions.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.instructionsWrite],
      params: CoreCoworkInstructionsSaveParamsSchema,
      result: CoreCoworkInstructionsSaveResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.templateShare.desktop.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite],
      params: CoreTemplateShareDesktopCreateParamsSchema,
      result: CoreTemplateShareDesktopCreateResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.templateShare.desktop.republish': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite],
      params: CoreTemplateShareDesktopRepublishParamsSchema,
      result: CoreTemplateShareDesktopRepublishResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.templateShare.desktop.revoke': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite],
      params: CoreTemplateShareDesktopRevokeParamsSchema,
      result: CoreTemplateShareDesktopRevokeResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.cowork.templateShare.record': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite],
      params: CoreCoworkTemplateShareRecordParamsSchema,
      result: CoreCoworkTemplateShareRecordResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.cowork.provision': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite],
      params: CoreCoworkProvisionParamsSchema,
      result: CoreCoworkProvisionResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.cowork.templateInstall.apply': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite],
      params: CoreCoworkTemplateInstallApplyParamsSchema,
      result: CoreCoworkTemplateInstallApplyResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
    'core.workspace.cowork.orgDefault.ensure': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite],
      params: CoreCoworkOrgDefaultEnsureParamsSchema,
      result: CoreCoworkOrgDefaultEnsureResultSchema,
      error: CoworkChatProjectErrorSchema,
    }),
  });

export const CORE_COWORK_CHAT_PROJECT_OPERATIONS = Object.freeze([
  'core.workspace.cowork.instructions.load',
  'core.workspace.cowork.instructions.save',
  'core.workspace.templateShare.snapshot.get',
  'core.workspace.templateShare.pins.resolve',
  'core.workspace.templateShare.document.build',
  'core.workspace.templateShare.desktop.create',
  'core.workspace.templateShare.desktop.republish',
  'core.workspace.templateShare.desktop.revoke',
  'core.workspace.cowork.templateShare.record',
  'core.workspace.cowork.provision',
  'core.workspace.cowork.templateInstall.apply',
  'core.workspace.cowork.orgDefault.ensure',
] as const);
