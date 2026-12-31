import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../../common';
import { canopyJsonValueSchemaWithin } from '../../errors';
import {
  PIPELINE_DEFINITION_SOURCES,
  PipelineRunOwnerSchema,
} from '../../pipeline-values';
import { boundedRecord } from '../../bounded-record';
import type { ShareRemoteMetadata } from '../../../sharing';
import { WORKFLOW_PROVENANCE_VIAS } from '../../../pipelines/workflow-provenance';

export { PIPELINE_DEFINITION_SOURCES, PipelineRunOwnerSchema };

export const PIPELINE_DEFINITION_FORMATS = ['yaml', 'json'] as const;

export const PIPELINE_DEFINITION_EXECUTION_SCOPES = [
  'global',
  'directory',
  'worktree',
] as const;

export const PIPELINE_DEFINITION_TRIGGER_TYPES = [
  'dispatch',
  'plan_ready',
  'task_ready',
  'workflow',
] as const;

export const PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH = 1_048_576;
export const PIPELINE_DEFINITION_LIST_MAX_LIMIT = 500;
export const PIPELINE_DEFINITION_LIST_DEFAULT_LIMIT = 100;

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });

export const PipelineDefinitionOwnerSchema = z
  .string()
  .regex(
    /^(personal|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  );

export const PipelineDefinitionSourceSchema = z.enum(
  PIPELINE_DEFINITION_SOURCES,
);
export const PipelineDefinitionFormatSchema = z.enum(
  PIPELINE_DEFINITION_FORMATS,
);

export const PIPELINE_DEFINITION_DOCUMENT_MAX_KEYS = 1_000;

const documentJson = canopyJsonValueSchemaWithin(
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
);

export const PipelineDefinitionDocumentSchema = z.union([
  z.string().max(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH),
  boundedRecord(
    z
      .record(z.string(), z.unknown())
      .refine(
        (document) => documentJson.safeParse(document).success,
        'The document is not JSON-safe or is too long.',
      ),
    PIPELINE_DEFINITION_DOCUMENT_MAX_KEYS,
  ),
]);

export const PipelineDefinitionDiagnosticSchema = z.looseObject({
  severity: z.enum(['error', 'warning', 'info']),
  code: id,
  message: z.string().max(8_192),
  path: z.string().max(2_048).optional(),
  line: z.number().int().min(1).optional(),
  column: z.number().int().min(1).optional(),
});

export const PipelineDefinitionSummarySchema = z.looseObject({
  definitionId: id,
  scope: CanopyWorkspaceScopeSchema,
  source: PipelineDefinitionSourceSchema,
  owner: PipelineDefinitionOwnerSchema.nullable(),
  name: z.string(),
  description: z.string(),
  icon: z.string(),
  enabled: z.boolean(),
  readonly: z.boolean(),
  format: PipelineDefinitionFormatSchema,
  revision: z.number().int().min(0),
  checksum: id.nullable(),
  triggerTypes: z.array(z.enum(PIPELINE_DEFINITION_TRIGGER_TYPES)),
  executionScopes: z.array(z.enum(PIPELINE_DEFINITION_EXECUTION_SCOPES)),
  createdAt: timestamp.nullable(),
  updatedAt: timestamp.nullable(),
});

export const PipelineDefinitionSchema = PipelineDefinitionSummarySchema.extend({
  checksum: id,
  document: z.string().max(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH),
  normalized: z.record(z.string(), z.unknown()).nullable(),
  diagnostics: z.array(PipelineDefinitionDiagnosticSchema),
});

export const PipelineDefinitionListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  query: z.string().max(1_024).optional(),
  cursor: z.string().max(2_048).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(PIPELINE_DEFINITION_LIST_MAX_LIMIT)
    .optional(),
  sources: z
    .array(PipelineDefinitionSourceSchema)
    .max(PIPELINE_DEFINITION_SOURCES.length)
    .optional(),
  enabled: z.boolean().optional(),
  projectDiscovery: z.enum(['bounded']).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineDefinitionListResultSchema = z.looseObject({
  items: z.array(PipelineDefinitionSummarySchema),
  nextCursor: z.string().max(2_048).nullable(),
  unavailableSources: z.array(PipelineDefinitionSourceSchema),
});

export const PipelineDefinitionGetParamsSchema = z.strictObject({
  definitionId: id,
  scope: CanopyWorkspaceScopeSchema.optional(),
  owner: PipelineRunOwnerSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineDefinitionGetResultSchema = z.looseObject({
  definition: PipelineDefinitionSchema,
});

export const PipelineDefinitionValidateParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  targetId: id.nullable(),
  format: PipelineDefinitionFormatSchema,
  document: PipelineDefinitionDocumentSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineDefinitionValidateResultSchema = z.looseObject({
  valid: z.boolean(),
  normalized: z.record(z.string(), z.unknown()).nullable(),
  diagnostics: z.array(PipelineDefinitionDiagnosticSchema),
});

export const PipelineDefinitionKeyedRequestMetadataSchema =
  CanopyRequestMetadataSchema.required({ idempotencyKey: true });

const PipelineDefinitionReplayDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const PipelineDefinitionOwnerReceiptSchema = z.strictObject({
  key: PipelineDefinitionReplayDigestSchema,
  pinUntilPromoted: z.literal(true).optional(),
});

export const PIPELINE_DEFINITION_WRITABLE_SOURCES = ['user'] as const;

export const PipelineDefinitionUpsertParamsSchema = z.strictObject({
  definitionId: id.nullable(),
  createId: z.uuid().optional(),
  expectedRevision: z.number().int().min(0).nullable(),
  scope: CanopyWorkspaceScopeSchema,
  source: z.enum(PIPELINE_DEFINITION_WRITABLE_SOURCES),
  name: z.string(),
  description: z.string().optional(),
  icon: z.string().optional(),
  enabled: z.boolean().optional(),
  format: PipelineDefinitionFormatSchema,
  document: PipelineDefinitionDocumentSchema,
  ownerReceipt: PipelineDefinitionOwnerReceiptSchema.optional(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionUpsertResultSchema = z.looseObject({
  definition: PipelineDefinitionSchema,
});

export const PipelineDefinitionUnlistedDeleteSchema = z.strictObject({
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const PipelineDefinitionDeleteParamsSchema = z.strictObject({
  definitionId: id,
  expectedRevision: z.number().int().min(0).nullable(),
  unlisted: PipelineDefinitionUnlistedDeleteSchema.optional(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionDeleteResultSchema = z.looseObject({
  definitionId: id,
  deleted: z.literal(true),
  revision: z.number().int().min(0),
  unlistedRemoval: z.strictObject({ removed: z.boolean() }).optional(),
});

export const PipelineDefinitionDuplicateParamsSchema = z.strictObject({
  sourceDefinitionId: id,
  scope: CanopyWorkspaceScopeSchema,
  name: z.string().min(1).optional(),
  expectedChecksum: id.optional(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionDuplicateResultSchema = z.looseObject({
  definition: PipelineDefinitionSchema,
  sourceDefinitionId: id,
});

export const PIPELINE_DEFINITION_IMPORT_MANIFEST_MAX_BYTES = 1_048_576;

export const PipelineDefinitionImportPreparedSchema = z.strictObject({
  document: z.strictObject({
    name: z.string(),
    description: z.string(),
    icon: z.string(),
    format: z.enum(PIPELINE_DEFINITION_FORMATS),
    text: z.string().max(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH),
  }),
  remoteVersion: z.string().max(256),
  installTarget: id.nullable(),
  expectedRevision: z.number().int().min(0).optional(),
  createId: id.optional(),
  curatedOrigin: z
    .strictObject({
      key: id,
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
      revision: z.number().int().min(1),
      importedAt: timestamp,
    })
    .optional(),
  packageManifest: canopyJsonValueSchemaWithin(
    PIPELINE_DEFINITION_IMPORT_MANIFEST_MAX_BYTES,
  ).optional(),
});

export const PipelineDefinitionImportParamsSchema = z.strictObject({
  remoteDefinitionId: id,
  targetScope: CanopyWorkspaceScopeSchema,
  expectedRemoteVersion: z.string().max(256).nullable(),
  nameOverride: z.string().nullable(),
  definitionId: id.optional(),
  prepared: PipelineDefinitionImportPreparedSchema.optional(),
  ownerReceipt: PipelineDefinitionOwnerReceiptSchema.optional(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionImportResultSchema = z.looseObject({
  receiptStored: z.boolean().optional(),
  definition: PipelineDefinitionSchema,
  remoteDefinitionId: id,
  remoteVersion: z.string().max(256),
});

export const PIPELINE_DEFINITION_RECEIPT_OPERATIONS = [
  'core.pipeline.definition.upsert',
  'core.pipeline.definition.delete',
  'core.pipeline.definition.duplicate',
  'core.pipeline.definition.setEnabled',
  'core.pipeline.definition.import',
  'core.pipeline.definition.remote.set',
  'core.pipeline.definition.remote.clear',
] as const;

const PipelineDefinitionReceiptDefinitionSchema = z.strictObject({
  kind: z.literal('definition'),
  definitionId: z.string().min(1).max(512),
  revision: z.number().int().min(0),
  checksum: z.string().min(1).max(512),
  enabled: z.boolean(),
  sourceDefinitionId: z.string().min(1).max(512).optional(),
  remoteVersion: z.string().max(256).optional(),
});

export const PipelineDefinitionReceiptGetParamsSchema = z.strictObject({
  operation: z.enum(PIPELINE_DEFINITION_RECEIPT_OPERATIONS),
  key: PipelineDefinitionReplayDigestSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineDefinitionReceiptGetResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('found'),
      fingerprint: PipelineDefinitionReplayDigestSchema,
      receipt: z.looseObject({
        kind: z.enum(['definition', 'enablement', 'result', 'superseded']),
      }),
    }),
    z.strictObject({
      status: z.literal('in_flight'),
      fingerprint: PipelineDefinitionReplayDigestSchema,
    }),
    z.strictObject({ status: z.literal('expired') }),
    z.strictObject({ status: z.literal('missing') }),
  ],
);

export const PipelineDefinitionReceiptUnpinParamsSchema = z.strictObject({
  operation: z.enum(PIPELINE_DEFINITION_RECEIPT_OPERATIONS),
  key: PipelineDefinitionReplayDigestSchema,
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionReceiptUnpinResultSchema = z.looseObject({
  unpinned: z.boolean(),
});

export const PipelineDefinitionReceiptRecordRecoveredParamsSchema =
  z.strictObject({
    operation: z.enum([
      'core.pipeline.definition.upsert',
      'core.pipeline.definition.import',
    ]),
    key: PipelineDefinitionReplayDigestSchema,
    fingerprint: PipelineDefinitionReplayDigestSchema,
    receipt: PipelineDefinitionReceiptDefinitionSchema,
    pinnedUntilPromoted: z.literal(true).optional(),
    _meta: PipelineDefinitionKeyedRequestMetadataSchema,
  });

export const PipelineDefinitionReceiptRecordRecoveredResultSchema =
  z.looseObject({});

export const PIPELINE_DEFINITION_METADATA_READ_MAX_IDS = 5_000;
const metadataJson = canopyJsonValueSchemaWithin(64 * 1024);
const metadataHash = z.string().min(1).max(256);
const metadataApproval = z.strictObject({
  contentHash: metadataHash,
  revision: z.number().int().min(0),
  packageDigest: metadataHash.optional(),
});

export const PipelineDefinitionMetadataReadParamsSchema = z.strictObject({
  projection: z.enum(['ids', 'ownership', 'provenance']).optional(),
  definitionIds: z
    .array(id)
    .max(PIPELINE_DEFINITION_METADATA_READ_MAX_IDS)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineDefinitionMetadataReadResultSchema = z.looseObject({
  readable: z.boolean(),
  entries: z.record(z.string(), metadataJson),
});

export const PipelineDefinitionMetadataPatchSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('owner'), owner: z.string().min(1) }),
    z.strictObject({
      kind: z.literal('ownerAutomation'),
      automationId: z.string().min(1).nullable(),
    }),
    z.strictObject({
      kind: z.literal('releaseOwnerAutomation'),
      agentHidden: z.boolean(),
      lastScheduleValues: metadataJson.optional(),
    }),
    z.strictObject({ kind: z.literal('workflowPage') }),
    z.strictObject({ kind: z.literal('agentHidden') }),
    z.strictObject({ kind: z.literal('installedCopy') }),
    z.strictObject({
      kind: z.literal('nativeGrant'),
      grant: metadataJson.nullable(),
    }),
    z.strictObject({
      kind: z.literal('chatPluginDefaults'),
      defaults: z.array(metadataJson).max(256).nullable(),
    }),
    z.strictObject({
      kind: z.literal('personApproval'),
      approval: metadataApproval.nullable(),
    }),
    z.strictObject({
      kind: z.literal('browserStepApproval'),
      approval: metadataApproval,
    }),
    z.strictObject({
      kind: z.literal('personAuthored'),
      at: timestamp,
      contentHash: metadataHash,
    }),
    z.strictObject({ kind: z.literal('clearPersonAuthored') }),
    z.strictObject({
      kind: z.literal('restorePersonAuthored'),
      at: timestamp,
      contentHash: metadataHash,
    }),
    z.strictObject({
      kind: z.literal('approvalTakeover'),
      at: timestamp,
      approval: metadataApproval,
      via: z.enum(WORKFLOW_PROVENANCE_VIAS),
      migratedAuthor: metadataJson.optional(),
    }),
    z.strictObject({
      kind: z.literal('bindOwnerIfAbsent'),
      owner: PipelineDefinitionOwnerSchema,
    }),
  ],
);

export const PipelineDefinitionMetadataUpdateParamsSchema = z.strictObject({
  definitionId: id,
  expectedRevision: z.number().int().min(1).optional(),
  patches: z.array(PipelineDefinitionMetadataPatchSchema).min(1).max(16),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionMetadataUpdateResultSchema = z.looseObject({
  outcome: z.enum([
    'written',
    'unchanged',
    'newer_revision',
    'unreadable',
    'write_failed',
  ]),
  entry: metadataJson.optional(),
});

export const PipelineDefinitionSetEnabledParamsSchema = z.strictObject({
  definitionId: id,
  enabled: z.boolean(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionSetEnabledResultSchema = z.looseObject({
  definitionId: id,
  enabled: z.boolean(),
});

export const PipelineDefinitionRemoteLinkSchema = z.strictObject({
  accountId: id.optional(),
  remoteId: id,
  contentHash: z.string().min(1).max(512),
  shareScope: z.enum(['private', 'team', 'organization']),
  sharedAt: z
    .string()
    .max(64)
    .refine((value) => Number.isFinite(Date.parse(value))),
  publicLink: z.string().max(2048).optional(),
  ownerName: z.string().max(512).optional(),
});

export const PipelineDefinitionRemoteSetParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  source: z.enum(PIPELINE_DEFINITION_WRITABLE_SOURCES),
  definitionId: id,
  remote: PipelineDefinitionRemoteLinkSchema,
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionRemoteSetResultSchema = z.looseObject({
  definition: PipelineDefinitionSchema,
});

export const PipelineDefinitionRemoteClearParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  source: z.enum(PIPELINE_DEFINITION_WRITABLE_SOURCES),
  remoteId: id,
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionRemoteClearResultSchema = z.looseObject({
  cleared: z.number().int().min(0),
});

export type PipelineDefinitionSource = z.output<
  typeof PipelineDefinitionSourceSchema
>;
export type PipelineDefinitionFormat = z.output<
  typeof PipelineDefinitionFormatSchema
>;
export type PipelineDefinitionDocument = z.output<
  typeof PipelineDefinitionDocumentSchema
>;
export type PipelineDefinitionDiagnostic = z.output<
  typeof PipelineDefinitionDiagnosticSchema
>;
export type PipelineDefinitionSummary = z.output<
  typeof PipelineDefinitionSummarySchema
>;
export type PipelineDefinition = z.output<typeof PipelineDefinitionSchema>;
export type PipelineDefinitionListParams = z.output<
  typeof PipelineDefinitionListParamsSchema
>;
export type PipelineDefinitionListResult = z.output<
  typeof PipelineDefinitionListResultSchema
>;
export type PipelineDefinitionGetParams = z.output<
  typeof PipelineDefinitionGetParamsSchema
>;
export type PipelineDefinitionGetResult = z.output<
  typeof PipelineDefinitionGetResultSchema
>;
export type PipelineDefinitionValidateParams = z.output<
  typeof PipelineDefinitionValidateParamsSchema
>;
export type PipelineDefinitionValidateResult = z.output<
  typeof PipelineDefinitionValidateResultSchema
>;
export type PipelineDefinitionUpsertParams = z.output<
  typeof PipelineDefinitionUpsertParamsSchema
>;
export type PipelineDefinitionUpsertResult = z.output<
  typeof PipelineDefinitionUpsertResultSchema
>;
export type PipelineDefinitionDeleteParams = z.output<
  typeof PipelineDefinitionDeleteParamsSchema
>;
export type PipelineDefinitionDeleteResult = z.output<
  typeof PipelineDefinitionDeleteResultSchema
>;
export type PipelineDefinitionDuplicateParams = z.output<
  typeof PipelineDefinitionDuplicateParamsSchema
>;
export type PipelineDefinitionDuplicateResult = z.output<
  typeof PipelineDefinitionDuplicateResultSchema
>;
export type PipelineDefinitionImportParams = z.output<
  typeof PipelineDefinitionImportParamsSchema
>;
export type PipelineDefinitionImportPrepared = z.output<
  typeof PipelineDefinitionImportPreparedSchema
>;
export type PipelineDefinitionImportResult = z.output<
  typeof PipelineDefinitionImportResultSchema
>;
export type PipelineDefinitionOwnerReceipt = z.output<
  typeof PipelineDefinitionOwnerReceiptSchema
>;
export type PipelineDefinitionReceiptGetParams = z.output<
  typeof PipelineDefinitionReceiptGetParamsSchema
>;
export type PipelineDefinitionReceiptGetResult = z.output<
  typeof PipelineDefinitionReceiptGetResultSchema
>;
export type PipelineDefinitionReceiptUnpinParams = z.output<
  typeof PipelineDefinitionReceiptUnpinParamsSchema
>;
export type PipelineDefinitionReceiptUnpinResult = z.output<
  typeof PipelineDefinitionReceiptUnpinResultSchema
>;
export type PipelineDefinitionReceiptRecordRecoveredParams = z.output<
  typeof PipelineDefinitionReceiptRecordRecoveredParamsSchema
>;
export type PipelineDefinitionReceiptRecordRecoveredResult = z.output<
  typeof PipelineDefinitionReceiptRecordRecoveredResultSchema
>;
export type PipelineDefinitionMetadataReadParams = z.output<
  typeof PipelineDefinitionMetadataReadParamsSchema
>;
export type PipelineDefinitionMetadataReadResult = z.output<
  typeof PipelineDefinitionMetadataReadResultSchema
>;
export type PipelineDefinitionMetadataPatch = z.output<
  typeof PipelineDefinitionMetadataPatchSchema
>;
export type PipelineDefinitionMetadataUpdateParams = z.output<
  typeof PipelineDefinitionMetadataUpdateParamsSchema
>;
export type PipelineDefinitionMetadataUpdateResult = z.output<
  typeof PipelineDefinitionMetadataUpdateResultSchema
>;
export type PipelineDefinitionSetEnabledParams = z.output<
  typeof PipelineDefinitionSetEnabledParamsSchema
>;
export type PipelineDefinitionSetEnabledResult = z.output<
  typeof PipelineDefinitionSetEnabledResultSchema
>;
export type PipelineDefinitionRemoteLink = z.output<
  typeof PipelineDefinitionRemoteLinkSchema
>;
export type PipelineDefinitionRemoteSetParams = z.output<
  typeof PipelineDefinitionRemoteSetParamsSchema
>;
export type PipelineDefinitionRemoteSetResult = z.output<
  typeof PipelineDefinitionRemoteSetResultSchema
>;
export type PipelineDefinitionRemoteClearParams = z.output<
  typeof PipelineDefinitionRemoteClearParamsSchema
>;
export type PipelineDefinitionRemoteClearResult = z.output<
  typeof PipelineDefinitionRemoteClearResultSchema
>;

const remoteLinkMatchesStore: [
  PipelineDefinitionRemoteLink extends ShareRemoteMetadata ? true : false,
  ShareRemoteMetadata extends PipelineDefinitionRemoteLink ? true : false,
] = [true, true];
void remoteLinkMatchesStore;
