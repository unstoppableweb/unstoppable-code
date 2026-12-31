import { z } from 'zod';

import {
  COLLECTION_SHARE_SCOPES,
  MAX_SHARED_COLLECTION_BYTES,
} from '../../../collections';
import { isSafePortableRelativePath } from '../../../safe-relative-path';
import { MAX_SHARED_SKILL_BYTES } from '../../../skills';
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
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
  type CanopyErrorPayload,
} from '../../errors';
import type { CanopyOperationCode } from '../../names';
import { CATALOG_GRANTS } from './operations';

const IdSchema = z.string().min(1).max(512);
const TimestampSchema = z.iso.datetime({ offset: true });
const KeyedMetaSchema = CanopyRequestMetadataSchema.extend({
  idempotencyKey: IdSchema,
});
const QueryMetaSchema = CanopyQueryRequestMetadataSchema.optional();

export const CatalogCollectionEntryIdSchema = z
  .string()
  .regex(/^collection:[a-f0-9-]{1,128}$/);

export const CORE_CATALOG_ENTRY_IMPORT_CANCEL =
  'core.catalog.entry.import.cancel';

export const CatalogCollectionRevisionSchema = z.string().min(1).max(256);

export const CatalogSharedCollectionIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,128}$/);

export const CatalogSharedCollectionHashSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/);

export const CatalogCollectionPackageRefSchema = z.strictObject({
  version: z.literal(1),
  digest: z.string().regex(/^pp:v1:[A-Za-z0-9_-]{43}$/),
});

const NameSchema = z.string().min(1).max(512).regex(/\S/);
const DescriptionSchema = z.string().max(16_384);
const StoreIdSchema = z.string().regex(/^[a-f0-9-]{1,128}$/);

export const CatalogCollectionSkillRefSchema = z.strictObject({
  sourceId: IdSchema,
  skillName: IdSchema,
});
export const CatalogCollectionPluginRefSchema = z.strictObject({
  marketplaceId: IdSchema,
  pluginName: IdSchema,
});
export const CatalogCollectionMcpServerRefSchema = z.strictObject({
  serverId: StoreIdSchema,
  configId: StoreIdSchema,
});

export const CatalogCollectionMembersSchema = z.strictObject({
  skills: z.array(CatalogCollectionSkillRefSchema).max(1024),
  plugins: z.array(CatalogCollectionPluginRefSchema).max(1024),
  mcpServers: z.array(CatalogCollectionMcpServerRefSchema).max(1024),
});
export type CatalogCollectionMembers = z.output<
  typeof CatalogCollectionMembersSchema
>;

export const CatalogCollectionUnresolvedMemberSchema = z.discriminatedUnion(
  'kind',
  [
    CatalogCollectionSkillRefSchema.extend({ kind: z.literal('skill') }),
    CatalogCollectionPluginRefSchema.extend({ kind: z.literal('plugin') }),
    CatalogCollectionMcpServerRefSchema.extend({
      kind: z.literal('mcp_server'),
    }),
  ],
);

export const CatalogCollectionSharedSourceSchema = z.strictObject({
  remoteId: CatalogSharedCollectionIdSchema,
  contentHash: z.string().min(1).max(128).nullable(),
  fromPublicShare: z.boolean(),
  fetchedAt: TimestampSchema,
});

export const CatalogCollectionShareLinkSchema = z.strictObject({
  remoteId: CatalogSharedCollectionIdSchema,
  contentHash: z.string().min(1).max(128),
  shareScope: z.enum(COLLECTION_SHARE_SCOPES),
  sharedAt: TimestampSchema,
  accountId: IdSchema.optional(),
});

export const CatalogCollectionEntrySchema = z.strictObject({
  kind: z.literal('collection'),
  entryId: CatalogCollectionEntryIdSchema,
  revision: CatalogCollectionRevisionSchema,
  name: NameSchema,
  description: DescriptionSchema,
  members: CatalogCollectionMembersSchema,
  createdAt: TimestampSchema.optional(),
  updatedAt: TimestampSchema,
  sharedSource: CatalogCollectionSharedSourceSchema.nullable(),
  share: CatalogCollectionShareLinkSchema.nullable(),
  unresolvedMembers: z.array(CatalogCollectionUnresolvedMemberSchema).max(3072),
});
export type CatalogCollectionEntry = z.output<
  typeof CatalogCollectionEntrySchema
>;

export const CatalogCollectionSharedRevisionSchema = z.strictObject({
  remoteId: CatalogSharedCollectionIdSchema,
  contentHash: CatalogSharedCollectionHashSchema,
  fromPublicShare: z.boolean(),
});

const upsertFields = {
  kind: z.literal('collection'),
  name: NameSchema,
  description: DescriptionSchema,
  members: CatalogCollectionMembersSchema,
  sharedRevision: CatalogCollectionSharedRevisionSchema.nullable(),
  _meta: KeyedMetaSchema,
};

export const CatalogCollectionUpsertParamsSchema = z.union([
  z.strictObject({
    ...upsertFields,
    entryId: z.null(),
    expectedRevision: z.null(),
  }),
  z.strictObject({
    ...upsertFields,
    entryId: CatalogCollectionEntryIdSchema,
    expectedRevision: CatalogCollectionRevisionSchema,
  }),
]);

export const CatalogCollectionUpsertResultSchema = z.strictObject({
  entry: CatalogCollectionEntrySchema,
});

export const CatalogCollectionStoredBytesHashSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/);

const deleteFields = {
  kind: z.literal('collection'),
  entryId: CatalogCollectionEntryIdSchema,
  _meta: KeyedMetaSchema,
};

export const CatalogCollectionDeleteParamsSchema = z.union([
  z.strictObject({
    ...deleteFields,
    expectedRevision: CatalogCollectionRevisionSchema,
  }),
  z.strictObject({
    ...deleteFields,
    expectedStoredBytesHash: CatalogCollectionStoredBytesHashSchema,
  }),
]);

export const CatalogCollectionDeleteResultSchema = z.strictObject({
  kind: z.literal('collection'),
  entryId: CatalogCollectionEntryIdSchema,
  deleted: z.literal(true),
});

export const CATALOG_COLLECTION_REQUIREMENT_KINDS = [
  'connector',
  'mcp',
  'model',
  'command',
  'runtime',
] as const;

export const CatalogCollectionRequirementSchema = z.strictObject({
  id: IdSchema,
  kind: z.enum(CATALOG_COLLECTION_REQUIREMENT_KINDS),
  displayName: z.string().min(1).max(512),
  required: z.boolean(),
  setupHint: z.string().max(4096),
});

export const CatalogCollectionImportReadinessSchema = z.strictObject({
  remoteId: CatalogSharedCollectionIdSchema,
  contentHash: CatalogSharedCollectionHashSchema,
  package: CatalogCollectionPackageRefSchema.nullable(),
  requirements: z.array(
    CatalogCollectionRequirementSchema.extend({
      displayName: z.string().min(1),
      setupHint: z.string(),
      status: z.enum(['available', 'missing', 'unknown']),
    }),
  ),
});

export const CatalogCollectionGetParamsSchema = z.discriminatedUnion('read', [
  z.strictObject({
    kind: z.literal('collection'),
    read: z.literal('entry'),
    entryId: CatalogCollectionEntryIdSchema,
    _meta: QueryMetaSchema,
  }),
  z.strictObject({
    kind: z.literal('collection'),
    read: z.literal('importReadiness'),
    remoteId: CatalogSharedCollectionIdSchema,
    fromPublicShare: z.boolean(),
    _meta: QueryMetaSchema,
  }),
  z.strictObject({
    kind: z.literal('collection'),
    read: z.literal('management'),
    entryId: CatalogCollectionEntryIdSchema,
    _meta: QueryMetaSchema,
  }),
]);

export const CatalogCollectionGetResultSchema = z.union([
  z.strictObject({
    read: z.literal('entry'),
    entry: CatalogCollectionEntrySchema,
  }),
  z.strictObject({
    read: z.literal('importReadiness'),
    readiness: CatalogCollectionImportReadinessSchema,
  }),
  z.strictObject({
    read: z.literal('management'),
    entryId: CatalogCollectionEntryIdSchema,
    revision: CatalogCollectionRevisionSchema,
  }),
  z.strictObject({
    read: z.literal('management'),
    entryId: CatalogCollectionEntryIdSchema,
    storedBytesHash: CatalogCollectionStoredBytesHashSchema,
  }),
]);

const PackageRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(isSafePortableRelativePath, 'Expected a package-relative path.');

export const CatalogCollectionInvocationDismissalSchema = z.strictObject({
  provider: z.enum(['claude', 'codex']),
  token: z.string().min(1).max(512),
});
export type CatalogCollectionInvocationDismissal = z.output<
  typeof CatalogCollectionInvocationDismissalSchema
>;

export const CatalogCollectionShareDocumentSchema = z.strictObject({
  rawCollection: z.string().min(1).max(MAX_SHARED_COLLECTION_BYTES),
  customSkills: z
    .array(
      z.strictObject({
        clientKey: IdSchema,
        name: IdSchema,
        rawSkill: z.string().min(1).max(MAX_SHARED_SKILL_BYTES),
      }),
    )
    .max(1024)
    .optional(),
});
export type CatalogCollectionShareDocument = z.output<
  typeof CatalogCollectionShareDocumentSchema
>;

const importFields = {
  kind: z.literal('collection'),
  _meta: KeyedMetaSchema,
};

export const CatalogCollectionImportParamsSchema = z.discriminatedUnion(
  'mode',
  [
    z.strictObject({
      ...importFields,
      mode: z.literal('analyze'),
      entryId: CatalogCollectionEntryIdSchema,
      expectedRevision: CatalogCollectionRevisionSchema,
      document: CatalogCollectionShareDocumentSchema,
      dismissedInvocations: z
        .array(CatalogCollectionInvocationDismissalSchema)
        .max(256)
        .optional(),
    }),
    z.strictObject({
      ...importFields,
      mode: z.literal('commit'),
      entryId: CatalogCollectionEntryIdSchema,
      expectedRevision: CatalogCollectionRevisionSchema,
      analysisId: IdSchema,
      selectedOptionalResourceIds: z.array(IdSchema).max(256),
    }),
    z.strictObject({
      ...importFields,
      mode: z.literal('install'),
      remoteId: CatalogSharedCollectionIdSchema,
      fromPublicShare: z.boolean(),
      expectedContentHash: CatalogSharedCollectionHashSchema,
      package: CatalogCollectionPackageRefSchema,
      target: z.union([
        z.strictObject({
          create: z.strictObject({
            name: NameSchema,
            description: DescriptionSchema,
          }),
        }),
        z.strictObject({
          entryId: CatalogCollectionEntryIdSchema,
          expectedRevision: CatalogCollectionRevisionSchema,
        }),
      ]),
    }),
  ],
);

export const CatalogCollectionAnalysisSchema = z.strictObject({
  analysisId: IdSchema,
  state: z.enum(['ready', 'blocked']),
  blockers: z
    .array(
      z.strictObject({
        code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
        subject: z.string().max(512).nullable(),
        message: z.string().min(1).max(4096),
        dismissal: CatalogCollectionInvocationDismissalSchema.optional(),
      }),
    )
    .max(1024),
  resources: z
    .array(
      z.strictObject({
        resourceId: IdSchema,
        displayName: z.string().max(512),
        fileCount: z.number().int().min(0),
        totalBytes: z.number().int().min(0),
      }),
    )
    .max(1024),
  requirements: z.array(CatalogCollectionRequirementSchema).max(1024),
  unpackageableMemberLabels: z.array(z.string().max(512)).max(1024),
  dismissedInvocations: z
    .array(CatalogCollectionInvocationDismissalSchema)
    .max(256),
  expiresAt: TimestampSchema,
});
export type CatalogCollectionAnalysis = z.output<
  typeof CatalogCollectionAnalysisSchema
>;

export const CatalogCollectionImportResultSchema = z.discriminatedUnion(
  'mode',
  [
    z.strictObject({
      kind: z.literal('collection'),
      mode: z.literal('analyze'),
      analysis: CatalogCollectionAnalysisSchema,
    }),
    z.strictObject({
      kind: z.literal('collection'),
      mode: z.literal('commit'),
      package: CatalogCollectionPackageRefSchema,
      committedPackageUploadId: IdSchema,
    }),
    z.strictObject({
      kind: z.literal('collection'),
      mode: z.literal('install'),
      entry: CatalogCollectionEntrySchema,
      installedSkills: z
        .array(z.strictObject({ name: IdSchema, localName: IdSchema }))
        .max(1024),
      unmetRequirements: z.array(CatalogCollectionRequirementSchema).max(1024),
      uninstalledResourceLabels: z.array(z.string().max(512)).max(1024),
      keptLocalFiles: z.array(PackageRelativePathSchema).max(4096),
    }),
  ],
);

export const CATALOG_COLLECTION_ERROR_CODES = {
  entryNotFound: 'core.catalog.entryNotFound',
  entryUnreadable: 'core.catalog.entryUnreadable',
  entryInvalid: 'core.catalog.entryInvalid',
  revisionConflict: 'core.catalog.revisionConflict',
  sharedSourceMismatch: 'core.catalog.sharedSourceMismatch',
  remoteNotFound: 'core.catalog.remoteNotFound',
  remoteAccessDenied: 'core.catalog.remoteAccessDenied',
  remoteVersionConflict: 'core.catalog.remoteVersionConflict',
  remoteUnavailable: 'core.catalog.remoteUnavailable',
  analysisNotFound: 'core.catalog.analysisNotFound',
  packageBlocked: 'core.catalog.packageBlocked',
  packageStale: 'core.catalog.packageStale',
  packageInvalid: 'core.catalog.packageInvalid',
  installRollbackIncomplete: 'core.catalog.installRollbackIncomplete',
} as const;

const codes = CATALOG_COLLECTION_ERROR_CODES;

export const CATALOG_COLLECTION_OPERATION_CODES = {
  get: [
    codes.entryNotFound,
    codes.entryUnreadable,
    codes.remoteNotFound,
    codes.remoteAccessDenied,
    codes.remoteUnavailable,
  ],
  upsert: [
    codes.entryNotFound,
    codes.entryUnreadable,
    codes.entryInvalid,
    codes.revisionConflict,
    codes.sharedSourceMismatch,
    codes.remoteAccessDenied,
    codes.remoteVersionConflict,
    codes.remoteUnavailable,
  ],
  delete: [codes.entryNotFound, codes.entryUnreadable, codes.revisionConflict],
  import: [
    codes.entryNotFound,
    codes.entryUnreadable,
    codes.entryInvalid,
    codes.revisionConflict,
    codes.remoteNotFound,
    codes.remoteAccessDenied,
    codes.remoteVersionConflict,
    codes.remoteUnavailable,
    codes.analysisNotFound,
    codes.packageBlocked,
    codes.packageStale,
    codes.packageInvalid,
    codes.installRollbackIncomplete,
  ],
} as const;

export const CatalogCollectionErrorDetailsSchema = z.strictObject({
  currentRevision: CatalogCollectionRevisionSchema.optional(),
});

type OperationCodes = readonly [CanopyOperationCode, ...CanopyOperationCode[]];

const queryError = <const Codes extends OperationCodes>(
  operationCodes: Codes,
): z.ZodType<CanopyErrorPayload> =>
  CanopyErrorPayloadSchema.extend({
    code: z.enum(operationCodes).optional(),
    details: CatalogCollectionErrorDetailsSchema.optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

const instructionError = <const Codes extends OperationCodes>(
  operationCodes: Codes,
): z.ZodType<CanopyErrorPayload> =>
  CanopyErrorPayloadSchema.extend({
    code: z.enum(operationCodes).optional(),
    details: CatalogCollectionErrorDetailsSchema.optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

const catalog = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.entry.get': defineCanopyQuery({
      ...catalog,
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogCollectionGetParamsSchema,
      result: CatalogCollectionGetResultSchema,
      error: queryError(CATALOG_COLLECTION_OPERATION_CODES.get),
    }),
  });

export const CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.entry.upsert': defineCanopyInstruction({
      ...catalog,
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogCollectionUpsertParamsSchema,
      result: CatalogCollectionUpsertResultSchema,
      error: instructionError(CATALOG_COLLECTION_OPERATION_CODES.upsert),
    }),
    'core.catalog.entry.delete': defineCanopyInstruction({
      ...catalog,
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogCollectionDeleteParamsSchema,
      result: CatalogCollectionDeleteResultSchema,
      error: instructionError(CATALOG_COLLECTION_OPERATION_CODES.delete),
    }),
    'core.catalog.entry.import': defineCanopyInstruction({
      ...catalog,
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogCollectionImportParamsSchema,
      result: CatalogCollectionImportResultSchema,
      error: instructionError(CATALOG_COLLECTION_OPERATION_CODES.import),
    }),
  });
