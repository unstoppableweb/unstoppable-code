import { z } from 'zod';

import {
  CanopyErrorKindSchema,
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
import { CoworkFolderMissingSchema } from './cowork-folder';

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });
export const CoreWorkspaceItemIdSchema = id;
export const CoreWorkspaceItemTimestampSchema = timestamp;

export const CORE_WORKSPACE_ITEM_GRANTS = {
  read: 'core.workspace.read',
  write: 'core.workspace.write',
  peerWrite: 'core.workspace.items.write',
} as const;

export const CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION = 2;

export const CORE_WORKSPACE_ITEM_KINDS = [
  'note',
  'prompt',
  'attachment',
] as const;
export const CoreWorkspaceItemKindSchema = z.enum(CORE_WORKSPACE_ITEM_KINDS);
export type CoreWorkspaceItemKind = z.output<
  typeof CoreWorkspaceItemKindSchema
>;

export const CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT = 500;
export const CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES = 100;
export const CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS = 500;
export const CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL =
  'core.workspace.item.rollbackPromoted.cancel';
export const CORE_WORKSPACE_ITEM_IMPORT_CANCEL =
  'core.workspace.item.import.cancel';
export const CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES = 4 * 1024 * 1024;
export const CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BASE64_LENGTH =
  Math.ceil(CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES / 3) * 4;
export const CORE_WORKSPACE_ITEM_SOURCE_HANDLE_PATTERN = /^h-[0-9a-f]{32}$/;

export const CORE_WORKSPACE_ITEM_READ_ERROR_CODES = [
  'core.workspace.item.invalidScope',
  'core.workspace.item.invalidItemId',
  'core.workspace.item.invalidCursor',
  'core.workspace.item.notFound',
  'core.workspace.item.kindUnavailable',
  'core.workspace.item.scopeUnavailable',
  'core.workspace.item.unsupportedScope',
  'core.workspace.item.coworkFolderMissing',
] as const;

export const CORE_WORKSPACE_ITEM_SOURCE_ERROR_CODES = [
  'core.workspace.item.invalidItemId',
  'core.workspace.item.kindUnavailable',
  'core.workspace.item.sourceNotFound',
  'core.workspace.item.sourceNotFile',
  'core.workspace.item.sourceAccessDenied',
  'core.workspace.item.filenameInvalid',
  'core.workspace.item.writeFailed',
] as const;

export const CORE_WORKSPACE_ITEM_IMPORT_ERROR_CODES = [
  'core.workspace.item.invalidScope',
  'core.workspace.item.readOnlyScope',
  'core.workspace.item.unsupportedScope',
  'core.workspace.item.idempotencyKeyReused',
  'core.workspace.item.coworkFolderMissing',
] as const;

export const CORE_WORKSPACE_ITEM_DELETE_ERROR_CODES = [
  'core.workspace.item.invalidScope',
  'core.workspace.item.invalidItemId',
  'core.workspace.item.notFound',
  'core.workspace.item.kindUnavailable',
  'core.workspace.item.readOnlyScope',
  'core.workspace.item.revisionConflict',
  'core.workspace.item.idempotencyKeyReused',
  'core.workspace.item.unsupportedScope',
  'core.workspace.item.coworkFolderMissing',
] as const;

export const CORE_WORKSPACE_ITEM_ROLLBACK_ERROR_CODES = [
  'core.workspace.item.invalidScope',
  'core.workspace.item.readOnlyScope',
  'core.workspace.item.unsupportedScope',
  'core.workspace.item.coworkFolderMissing',
] as const;

export const CORE_WORKSPACE_ITEM_UPSERT_ERROR_CODES = [
  'core.workspace.item.invalidScope',
  'core.workspace.item.invalidItemId',
  'core.workspace.item.notFound',
  'core.workspace.item.kindUnavailable',
  'core.workspace.item.readOnlyScope',
  'core.workspace.item.unsupportedScope',
  'core.workspace.item.revisionConflict',
  'core.workspace.item.idempotencyKeyReused',
] as const;

export const CORE_WORKSPACE_ITEM_RESOURCE = 'core.workspace.item';

export type CoreWorkspaceItemReadErrorCode =
  (typeof CORE_WORKSPACE_ITEM_READ_ERROR_CODES)[number];
export type CoreWorkspaceItemUpsertErrorCode =
  (typeof CORE_WORKSPACE_ITEM_UPSERT_ERROR_CODES)[number];
export type CoreWorkspaceItemDeleteErrorCode =
  (typeof CORE_WORKSPACE_ITEM_DELETE_ERROR_CODES)[number];
export type CoreWorkspaceItemSourceErrorCode =
  (typeof CORE_WORKSPACE_ITEM_SOURCE_ERROR_CODES)[number];
export type CoreWorkspaceItemImportErrorCode =
  (typeof CORE_WORKSPACE_ITEM_IMPORT_ERROR_CODES)[number];
export type CoreWorkspaceItemRollbackErrorCode =
  (typeof CORE_WORKSPACE_ITEM_ROLLBACK_ERROR_CODES)[number];

export const CoreWorkspaceItemSchema = z.strictObject({
  itemId: id,
  workspaceId: id,
  worktreeId: id.nullable(),
  kind: CoreWorkspaceItemKindSchema,
  title: z.string().min(1).max(512),
  content: z.string().max(2_000_000).nullable(),
  artifactId: id.nullable(),
  mediaType: z.string().max(255).nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  origin: z.strictObject({
    worktreeId: id.optional(),
    branchName: z.string().max(512).optional(),
    worktreeExists: z.boolean().optional(),
  }),
  revision: z.number().int().nonnegative(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type CoreWorkspaceItem = z.output<typeof CoreWorkspaceItemSchema>;

export const CoreWorkspaceItemGetParamsSchema = z.strictObject({
  itemId: id,
});

export const CoreWorkspaceItemListParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id.nullable(),
  kinds: z
    .array(CoreWorkspaceItemKindSchema)
    .max(CORE_WORKSPACE_ITEM_KINDS.length),
  cursor: id.nullable(),
  limit: z.number().int().min(1).max(CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT),
});

export const CoreWorkspaceItemListResultSchema = z.strictObject({
  items: z.array(CoreWorkspaceItemSchema),
  nextCursor: id.nullable(),
});

export const CoreWorkspaceItemImportSourceSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('host'),
      handle: z.string().regex(CORE_WORKSPACE_ITEM_SOURCE_HANDLE_PATTERN),
    }),
    z.strictObject({ kind: z.literal('item'), itemId: id }),
    z.strictObject({
      kind: z.literal('inline'),
      filename: z.string().min(1).max(512),
      dataBase64: z
        .string()
        .max(CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BASE64_LENGTH),
    }),
  ],
);
export type CoreWorkspaceItemImportSource = z.output<
  typeof CoreWorkspaceItemImportSourceSchema
>;

export const CoreWorkspaceItemImportParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id.nullable(),
  kind: z.literal('attachment'),
  sources: z
    .array(CoreWorkspaceItemImportSourceSchema)
    .min(1)
    .max(CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES),
});

export const CoreWorkspaceItemSourceErrorSchema = z.strictObject({
  kind: CanopyErrorKindSchema,
  code: z.enum(CORE_WORKSPACE_ITEM_SOURCE_ERROR_CODES),
  message: z.string().min(1).max(2_048),
  details: CoworkFolderMissingSchema.optional(),
});
export type CoreWorkspaceItemSourceError = z.output<
  typeof CoreWorkspaceItemSourceErrorSchema
>;

export const CoreWorkspaceItemImportOutcomeSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('imported'),
      item: CoreWorkspaceItemSchema,
    }),
    z.strictObject({
      status: z.literal('failed'),
      error: CoreWorkspaceItemSourceErrorSchema,
    }),
    z.strictObject({ status: z.literal('notAttempted') }),
  ],
);
export type CoreWorkspaceItemImportOutcome = z.output<
  typeof CoreWorkspaceItemImportOutcomeSchema
>;

export const CoreWorkspaceItemImportResultSchema = z.strictObject({
  outcomes: z
    .array(CoreWorkspaceItemImportOutcomeSchema)
    .max(CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES),
});

export const CoreWorkspaceItemUpsertParamsSchema = z.strictObject({
  itemId: id.nullable(),
  workspaceId: id,
  worktreeId: id.nullable(),
  kind: CoreWorkspaceItemKindSchema,
  title: CoreWorkspaceItemSchema.shape.title,
  content: CoreWorkspaceItemSchema.shape.content,
  artifactId: id.nullable(),
  expectedRevision: z.number().int().nonnegative().nullable(),
  originWorktreeId: id.nullable(),
});

export const CoreWorkspaceItemDeleteParamsSchema = z.strictObject({
  itemId: id,
  expectedRevision: z.number().int().nonnegative(),
});

export const CoreWorkspaceItemDeleteResultSchema = z.strictObject({
  deleted: z.literal(true),
});

export const CoreWorkspaceAttachmentReceiptSchema = z.strictObject({
  filename: z.string().min(1).max(255),
  sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  createdAt: timestamp,
});
export type CoreWorkspaceAttachmentReceipt = z.output<
  typeof CoreWorkspaceAttachmentReceiptSchema
>;

export const CoreWorkspaceItemRollbackPromotedParamsSchema = z.strictObject({
  workspaceId: id,
  receipts: z
    .array(CoreWorkspaceAttachmentReceiptSchema)
    .max(CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS),
  reconcileOnly: z.literal(true).optional(),
});
export type CoreWorkspaceItemRollbackPromotedParams = z.output<
  typeof CoreWorkspaceItemRollbackPromotedParamsSchema
>;

export const CoreWorkspaceItemRollbackPromotedResultSchema = z.strictObject({
  removed: z
    .array(z.string().min(1).max(255))
    .max(CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS),
  kept: z
    .array(z.string().min(1).max(255))
    .max(CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS),
  verified: z
    .array(z.string().min(1).max(255))
    .max(CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS)
    .optional(),
});
export type CoreWorkspaceItemRollbackPromotedResult = z.output<
  typeof CoreWorkspaceItemRollbackPromotedResultSchema
>;

export const CoreWorkspaceItemRollbackPromotedErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKSPACE_ITEM_ROLLBACK_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CoreWorkspaceItemUpsertErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKSPACE_ITEM_UPSERT_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const CoreWorkspaceItemDeleteErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKSPACE_ITEM_DELETE_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export type CoreWorkspaceItemUpsertParams = z.output<
  typeof CoreWorkspaceItemUpsertParamsSchema
>;
export type CoreWorkspaceItemDeleteParams = z.output<
  typeof CoreWorkspaceItemDeleteParamsSchema
>;
export type CoreWorkspaceItemDeleteResult = z.output<
  typeof CoreWorkspaceItemDeleteResultSchema
>;

export const CoreWorkspaceItemReadErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(CORE_WORKSPACE_ITEM_READ_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  },
);

export const CoreWorkspaceItemImportErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKSPACE_ITEM_IMPORT_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export type CoreWorkspaceItemGetParams = z.output<
  typeof CoreWorkspaceItemGetParamsSchema
>;
export type CoreWorkspaceItemListParams = z.output<
  typeof CoreWorkspaceItemListParamsSchema
>;
export type CoreWorkspaceItemListResult = z.output<
  typeof CoreWorkspaceItemListResultSchema
>;
export type CoreWorkspaceItemImportParams = z.output<
  typeof CoreWorkspaceItemImportParamsSchema
>;
export type CoreWorkspaceItemImportResult = z.output<
  typeof CoreWorkspaceItemImportResultSchema
>;

export const CORE_WORKSPACE_ITEM_QUERIES = defineCanopyQueryRegistry('core', {
  'core.workspace.item.get': defineCanopyQuery({
    plane: 'core',
    domain: 'workspace',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_WORKSPACE_ITEM_GRANTS.read],
    params: CoreWorkspaceItemGetParamsSchema,
    result: CoreWorkspaceItemSchema,
    error: CoreWorkspaceItemReadErrorSchema,
  }),
  'core.workspace.item.list': defineCanopyQuery({
    plane: 'core',
    domain: 'workspace',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_WORKSPACE_ITEM_GRANTS.read],
    params: CoreWorkspaceItemListParamsSchema,
    result: CoreWorkspaceItemListResultSchema,
    error: CoreWorkspaceItemReadErrorSchema,
  }),
});

export const CORE_WORKSPACE_ITEM_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.workspace.item.import': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_ITEM_GRANTS.write],
      params: CoreWorkspaceItemImportParamsSchema,
      result: CoreWorkspaceItemImportResultSchema,
      error: CoreWorkspaceItemImportErrorSchema,
    }),
    'core.workspace.item.upsert': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_ITEM_GRANTS.write],
      params: CoreWorkspaceItemUpsertParamsSchema,
      result: CoreWorkspaceItemSchema,
      error: CoreWorkspaceItemUpsertErrorSchema,
    }),
    'core.workspace.item.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_WORKSPACE_ITEM_GRANTS.write],
      params: CoreWorkspaceItemDeleteParamsSchema,
      result: CoreWorkspaceItemDeleteResultSchema,
      error: CoreWorkspaceItemDeleteErrorSchema,
    }),
  },
);

export const CORE_WORKSPACE_ITEM_ROLLBACK_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.item.rollbackPromoted': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        CORE_WORKSPACE_ITEM_GRANTS.write,
        CORE_WORKSPACE_ITEM_GRANTS.peerWrite,
      ],
      params: CoreWorkspaceItemRollbackPromotedParamsSchema,
      result: CoreWorkspaceItemRollbackPromotedResultSchema,
      error: CoreWorkspaceItemRollbackPromotedErrorSchema,
    }),
  });
