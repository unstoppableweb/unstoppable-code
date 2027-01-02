import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../../errors';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';

const id = z.string().min(1).max(512);
const hostPath = z.string().min(1).max(4096);
const count = z.number().int().nonnegative();
const stagingId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const CORE_CHAT_BUNDLE_MAX_SCOPES = 10_000;

export const CoreChatBundleExportParamsSchema = z.strictObject({
  workspaceId: id,
  destinationPath: hostPath,
  scopeIds: z.array(id).max(CORE_CHAT_BUNDLE_MAX_SCOPES),
});
export const CoreChatBundleExportResultSchema = z.strictObject({
  scopes: count,
  archivedChats: count,
});

export const CoreChatBundleLayoutSchema = z.enum(['bundle', 'legacy']);

export const CoreChatBundlePrepareParamsSchema = z.strictObject({
  sourcePath: hostPath,
  layout: CoreChatBundleLayoutSchema,
  storageClosure: z.boolean(),
});
export const CoreChatBundlePrepareResultSchema = z.strictObject({
  stagingId,
  scopes: count,
  archivedChats: count,
  homeChats: z
    .array(
      z.strictObject({ chatId: id, createdAt: z.string().min(1).max(256) }),
    )
    .max(CORE_CHAT_BUNDLE_MAX_SCOPES),
});

export const CoreChatBundleConnectorScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('org-project'),
    organizationId: id,
    orgProjectId: id,
  }),
  z.strictObject({
    kind: z.literal('org-workspace'),
    organizationId: id.optional(),
  }),
  z.strictObject({ kind: z.literal('personal') }),
]);

export const CoreChatBundleMcpChoicesSchema = z.strictObject({
  serverKeys: z.array(id).min(1).max(1_000),
  previous: z.strictObject({
    defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
    disabledGlobalPluginSelections:
      CoreWorkspacePluginSelectionsSchema.optional(),
  }),
  next: z.strictObject({
    defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
    connectorScope: CoreChatBundleConnectorScopeSchema,
  }),
  global: CoreWorkspacePluginSelectionsSchema.optional(),
});
export type CoreChatBundleMcpChoices = z.output<
  typeof CoreChatBundleMcpChoicesSchema
>;

export const CoreChatBundleInstallParamsSchema = z.strictObject({
  stagingId,
  workspaceId: id,
  mcpChoices: CoreChatBundleMcpChoicesSchema.optional(),
});
export const CoreChatBundleInstallResultSchema = z.strictObject({
  scopes: count,
  archivedChats: count,
  workEntries: z
    .array(z.strictObject({ id, createdAt: z.string().min(1).max(256) }))
    .max(CORE_CHAT_BUNDLE_MAX_SCOPES),
});

export const CoreChatBundleDiscardParamsSchema = z.strictObject({
  stagingId,
});
export const CoreChatBundleDiscardResultSchema = z.strictObject({
  discarded: z.literal(true),
});

export const CoreChatBundleErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.bundle.invalidArchive',
      'core.chat.bundle.invalidBundle',
      'core.chat.bundle.installFailed',
      'core.chat.bundle.hostNotReady',
      'core.chat.bundle.stagingNotFound',
      'core.chat.bundle.idempotencyKeyReused',
    ])
    .optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const CORE_CHAT_BUNDLE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.bundle.export': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBundleExportParamsSchema,
      result: CoreChatBundleExportResultSchema,
      error: CoreChatBundleErrorSchema,
    }),
    'core.chat.bundle.prepare': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBundlePrepareParamsSchema,
      result: CoreChatBundlePrepareResultSchema,
      error: CoreChatBundleErrorSchema,
    }),
    'core.chat.bundle.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBundleInstallParamsSchema,
      result: CoreChatBundleInstallResultSchema,
      error: CoreChatBundleErrorSchema,
    }),
    'core.chat.bundle.discard': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBundleDiscardParamsSchema,
      result: CoreChatBundleDiscardResultSchema,
      error: CoreChatBundleErrorSchema,
    }),
  });

export type CoreChatBundleExportParams = z.output<
  typeof CoreChatBundleExportParamsSchema
>;
export type CoreChatBundleExportResult = z.output<
  typeof CoreChatBundleExportResultSchema
>;
export type CoreChatBundlePrepareParams = z.output<
  typeof CoreChatBundlePrepareParamsSchema
>;
export type CoreChatBundlePrepareResult = z.output<
  typeof CoreChatBundlePrepareResultSchema
>;
export type CoreChatBundleInstallParams = z.output<
  typeof CoreChatBundleInstallParamsSchema
>;
export type CoreChatBundleInstallResult = z.output<
  typeof CoreChatBundleInstallResultSchema
>;
export type CoreChatBundleDiscardParams = z.output<
  typeof CoreChatBundleDiscardParamsSchema
>;
export type CoreChatBundleDiscardResult = z.output<
  typeof CoreChatBundleDiscardResultSchema
>;
