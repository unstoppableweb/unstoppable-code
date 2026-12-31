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

/** Execution contexts a definition declares it can run in. */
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

/** One mebibyte, the largest document a definition operation accepts. */
export const PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH = 1_048_576;
export const PIPELINE_DEFINITION_LIST_MAX_LIMIT = 500;
export const PIPELINE_DEFINITION_LIST_DEFAULT_LIMIT = 100;

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });

/** `personal`, or `org:<uuid>`: a serialized workspace context. */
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

/** The most top-level keys a parsed document may hold (CAN-9223). */
export const PIPELINE_DEFINITION_DOCUMENT_MAX_KEYS = 1_000;

const documentJson = canopyJsonValueSchemaWithin(
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
);

/**
 * A YAML or JSON document as text, or its already parsed object. Either is
 * refused past the same length before the handler validates it (CAN-9223).
 */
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
  // Display fields come from stored documents, which bound their size.
  name: z.string(),
  description: z.string(),
  icon: z.string(),
  enabled: z.boolean(),
  readonly: z.boolean(),
  format: PipelineDefinitionFormatSchema,
  revision: z.number().int().min(0),
  /** `null` in a listing whose source did not read the document. */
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
  /**
   * `bounded`: read `project` definitions within the unattended-scan bounds
   * (entries walked, files read, bytes read and parsed), for a caller that
   * reads a checkout nobody opened, such as the Library's count of other
   * worktrees' project pipelines (CAN-965). A checkout a bound cuts short
   * is named in `unavailableSources` and lists no `project` rows. Absent,
   * project discovery reads the whole pipelines directory.
   */
  projectDiscovery: z.enum(['bounded']).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineDefinitionListResultSchema = z.looseObject({
  items: z.array(PipelineDefinitionSummarySchema),
  nextCursor: z.string().max(2_048).nullable(),
  /** Sources that could not be read; their rows are missing from `items`. */
  unavailableSources: z.array(PipelineDefinitionSourceSchema),
});

export const PipelineDefinitionGetParamsSchema = z.strictObject({
  definitionId: id,
  scope: CanopyWorkspaceScopeSchema.optional(),
  /**
   * Read the definition as this run owner may use it, instead of through the
   * selected navigation context. Only callers holding
   * `core.pipeline.ownerRead` may send it.
   */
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

/** Writes replay only with their idempotency key. */
export const PipelineDefinitionKeyedRequestMetadataSchema =
  CanopyRequestMetadataSchema.required({ idempotencyKey: true });

/** A replay key or request fingerprint: a 64-hex SHA-256 digest. */
const PipelineDefinitionReplayDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Owner only (CAN-8244 with CAN-7524): the receipt the owner keeps for this
 * keyed write. Core stores this write's replay receipt under `key`, the
 * digest the owner computed with pipelineDefinitionReplayKey for its own
 * caller. When `pinUntilPromoted` is set, the receipt is kept from FIFO
 * eviction until the owner unpins it. Core refuses the field from any other
 * caller.
 */
export const PipelineDefinitionOwnerReceiptSchema = z.strictObject({
  key: PipelineDefinitionReplayDigestSchema,
  pinUntilPromoted: z.literal(true).optional(),
});

/** The only source a definition write reaches today. */
export const PIPELINE_DEFINITION_WRITABLE_SOURCES = ['user'] as const;

export const PipelineDefinitionUpsertParamsSchema = z.strictObject({
  /** `null` creates a definition with a new id. */
  definitionId: id.nullable(),
  /**
   * For a create, the id the new definition takes; an id already in use
   * refuses the write, and nothing is written. Only with a null
   * `definitionId`.
   */
  createId: z.uuid().optional(),
  /**
   * The revision the caller read. A different stored revision refuses the
   * write; `null` writes without a precondition.
   */
  expectedRevision: z.number().int().min(0).nullable(),
  scope: CanopyWorkspaceScopeSchema,
  source: z.enum(PIPELINE_DEFINITION_WRITABLE_SOURCES),
  // As in summaries, the document's size bounds its display fields.
  name: z.string(),
  description: z.string().optional(),
  icon: z.string().optional(),
  /** Omitted keeps a definition's state; a new definition is enabled. */
  enabled: z.boolean().optional(),
  format: PipelineDefinitionFormatSchema,
  document: PipelineDefinitionDocumentSchema,
  /** Owner only (revision 3): see PipelineDefinitionOwnerReceiptSchema. */
  ownerReceipt: PipelineDefinitionOwnerReceiptSchema.optional(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionUpsertResultSchema = z.looseObject({
  definition: PipelineDefinitionSchema,
});

/**
 * Revision 2 (CAN-7524): the install journal's removal of a document that
 * no index lists, sent with a null `expectedRevision`. Core removes it only
 * while its bytes still hash to `contentSha256`, the SHA-256 hex digest of
 * the document text.
 */
export const PipelineDefinitionUnlistedDeleteSchema = z.strictObject({
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const PipelineDefinitionDeleteParamsSchema = z.strictObject({
  definitionId: id,
  /** As in upsert: `null` deletes without a precondition. */
  expectedRevision: z.number().int().min(0).nullable(),
  unlisted: PipelineDefinitionUnlistedDeleteSchema.optional(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionDeleteResultSchema = z.looseObject({
  definitionId: id,
  deleted: z.literal(true),
  /** The revision the deleted definition had; 0 for an unlisted delete. */
  revision: z.number().int().min(0),
  /**
   * An unlisted delete's answer (revision 2): whether a document was there
   * to remove. Only a client that sent the unlisted mode reads it.
   */
  unlistedRemoval: z.strictObject({ removed: z.boolean() }).optional(),
});

/**
 * A copy of any readable definition as a new user definition, under an id
 * core assigns.
 */
export const PipelineDefinitionDuplicateParamsSchema = z.strictObject({
  sourceDefinitionId: id,
  /** Resolves a project source; the copy itself is unscoped. */
  scope: CanopyWorkspaceScopeSchema,
  /** The copy's name; omitted names it after its source with " (Copy)". */
  name: z.string().min(1).optional(),
  /**
   * The source checksum the caller checked; a source that changed since is
   * refused with `revisionConflict` rather than copied.
   */
  expectedChecksum: id.optional(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionDuplicateResultSchema = z.looseObject({
  definition: PipelineDefinitionSchema,
  sourceDefinitionId: id,
});

/** The largest package manifest a prepared import carries, as JSON. */
export const PIPELINE_DEFINITION_IMPORT_MANIFEST_MAX_BYTES = 1_048_576;

/**
 * A remote revision the owner already read for an import (CAN-7524): the
 * daemon owns the definitions but not the remotes, so the app reads the
 * remote, prepares its package and sends what it read. Core validates it as
 * it validates a revision it reads itself.
 */
export const PipelineDefinitionImportPreparedSchema = z.strictObject({
  document: z.strictObject({
    name: z.string(),
    description: z.string(),
    icon: z.string(),
    format: z.enum(PIPELINE_DEFINITION_FORMATS),
    text: z.string().max(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH),
  }),
  /** The remote content hash read, which `expectedRemoteVersion` pins. */
  remoteVersion: z.string().max(256),
  /** The user definition an earlier install of this remote holds, if any. */
  installTarget: id.nullable(),
  /** Revision observed when preparing a replacement, required for every update. */
  expectedRevision: z.number().int().min(0).optional(),
  /**
   * The id the owner chose for a new copy, which the owner's install intent
   * recorded before sending; refused when taken. Absent, core assigns one.
   */
  createId: id.optional(),
  /**
   * A curated install's catalog origin, which the copy keeps; required for
   * a `curated:` remote and refused for any other.
   */
  curatedOrigin: z
    .strictObject({
      key: id,
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
      revision: z.number().int().min(1),
      importedAt: timestamp,
    })
    .optional(),
  /** The package the revision ships with, prepared by the app. */
  packageManifest: canopyJsonValueSchemaWithin(
    PIPELINE_DEFINITION_IMPORT_MANIFEST_MAX_BYTES,
  ).optional(),
});

/**
 * An install of a curated or shared definition as a user definition: a new
 * one under an id core assigns, or a replacement of `definitionId`. Core
 * reads the remote itself, except from the owner: only the owner supplies
 * the document, and only through `prepared`.
 */
export const PipelineDefinitionImportParamsSchema = z.strictObject({
  /** A `curated:`, `shared:`, `public-share:` or `package-pipeline:` remote id. */
  remoteDefinitionId: id,
  /** The scope the install is authorized in; the definition is unscoped. */
  targetScope: CanopyWorkspaceScopeSchema,
  /**
   * The remote content hash the caller reviewed; a remote that changed
   * since is refused with `remoteVersionConflict`. `null` installs the
   * current revision.
   */
  expectedRemoteVersion: z.string().max(256).nullable(),
  /** The installed definition's name; `null` keeps the remote's. */
  nameOverride: z.string().nullable(),
  /** A user definition the install replaces; omitted creates one. */
  definitionId: id.optional(),
  /**
   * The remote revision the owner read (revision 3). Core refuses it from
   * any other caller, and from a host that reads remotes itself.
   */
  prepared: PipelineDefinitionImportPreparedSchema.optional(),
  /** Owner only (revision 2): see PipelineDefinitionOwnerReceiptSchema. */
  ownerReceipt: PipelineDefinitionOwnerReceiptSchema.optional(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionImportResultSchema = z.looseObject({
  /** A prepared install may retire its journal only after durable acknowledgement. */
  receiptStored: z.boolean().optional(),
  definition: PipelineDefinitionSchema,
  remoteDefinitionId: id,
  /** The remote content hash installed. */
  remoteVersion: z.string().max(256),
});

/** The keyed definition writes whose receipts the owner reads and unpins. */
export const PIPELINE_DEFINITION_RECEIPT_OPERATIONS = [
  'core.pipeline.definition.upsert',
  'core.pipeline.definition.delete',
  'core.pipeline.definition.duplicate',
  'core.pipeline.definition.setEnabled',
  'core.pipeline.definition.import',
  'core.pipeline.definition.remote.set',
  'core.pipeline.definition.remote.clear',
] as const;

/** A committed definition write's receipt, as the owner recovers it. */
const PipelineDefinitionReceiptDefinitionSchema = z.strictObject({
  kind: z.literal('definition'),
  definitionId: z.string().min(1).max(512),
  revision: z.number().int().min(0),
  checksum: z.string().min(1).max(512),
  enabled: z.boolean(),
  sourceDefinitionId: z.string().min(1).max(512).optional(),
  remoteVersion: z.string().max(256).optional(),
});

/** Owner only (CAN-8244 with CAN-7524): a keyed write's replay state. */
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
      /** A definition receipt, or another kind as core keeps it. */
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

/** Owner only: lets a pinned receipt age out again once its draft is promoted. */
export const PipelineDefinitionReceiptUnpinParamsSchema = z.strictObject({
  operation: z.enum(PIPELINE_DEFINITION_RECEIPT_OPERATIONS),
  key: PipelineDefinitionReplayDigestSchema,
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionReceiptUnpinResultSchema = z.looseObject({
  /** False when the key has no receipt or its receipt is not pinned. */
  unpinned: z.boolean(),
});

/** Owner only: stores a recovered upsert or import receipt for its key. */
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

/** The most user definitions one metadata read names (CAN-9910). */
export const PIPELINE_DEFINITION_METADATA_READ_MAX_IDS = 5_000;
const metadataJson = canopyJsonValueSchemaWithin(64 * 1024);
const metadataHash = z.string().min(1).max(256);
const metadataApproval = z.strictObject({
  contentHash: metadataHash,
  revision: z.number().int().min(0),
  packageDigest: metadataHash.optional(),
});

/**
 * Owner only (CAN-9910 O3a): the local metadata entries of user definitions,
 * all of them or those named. Unreadable means the file exists but can't be
 * read: callers treat it as they treat an unreadable file.
 */
export const PipelineDefinitionMetadataReadParamsSchema = z.strictObject({
  /** List reads omit unrelated fields such as retained schedule inputs. */
  projection: z.enum(['ids', 'ownership', 'provenance']).optional(),
  definitionIds: z
    .array(id)
    .max(PIPELINE_DEFINITION_METADATA_READ_MAX_IDS)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineDefinitionMetadataReadResultSchema = z.looseObject({
  readable: z.boolean(),
  /** Each entry as the daemon's codec reads it, by definition id. */
  entries: z.record(z.string(), metadataJson),
});

/** One change to a user definition's local metadata entry. */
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
      kind: z.literal('personAuthored'),
      at: timestamp,
      contentHash: metadataHash,
    }),
    z.strictObject({ kind: z.literal('clearPersonAuthored') }),
    /** Kept only while no stamp or agent author was written since. */
    z.strictObject({
      kind: z.literal('restorePersonAuthored'),
      at: timestamp,
      contentHash: metadataHash,
    }),
    /**
     * A person's Approve for schedules: records the approval and the
     * takeover, and drops the agent author, in one write. `migratedAuthor`
     * names a legacy agent author's provenance, which only main resolves.
     */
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

/**
 * Owner only (CAN-9910 O3a): applies `patches` to one user definition's
 * entry in one write under the definitions writer lock. With
 * `expectedRevision`, nothing is written unless the definition is stored at
 * exactly that revision.
 */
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
  /** The entry as read back after the write; absent when unreadable. */
  entry: metadataJson.optional(),
});

/** Records whether a definition of any source, read-only ones included, is enabled. */
export const PipelineDefinitionSetEnabledParamsSchema = z.strictObject({
  definitionId: id,
  enabled: z.boolean(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionSetEnabledResultSchema = z.looseObject({
  definitionId: id,
  enabled: z.boolean(),
});

/**
 * The author-side link from a user definition to its current cloud share,
 * as the definitions store keeps it.
 */
export const PipelineDefinitionRemoteLinkSchema = z.strictObject({
  /** The cloud account that owns the link. */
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

/** Records a user definition's share link, replacing the one it had. */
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

/** Removes the share link from every user definition linked to `remoteId`. */
export const PipelineDefinitionRemoteClearParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  source: z.enum(PIPELINE_DEFINITION_WRITABLE_SOURCES),
  remoteId: id,
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const PipelineDefinitionRemoteClearResultSchema = z.looseObject({
  /** How many definitions lost their link; `0` when none had it. */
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

// The wire link and the store's link stay one shape.
const remoteLinkMatchesStore: [
  PipelineDefinitionRemoteLink extends ShareRemoteMetadata ? true : false,
  ShareRemoteMetadata extends PipelineDefinitionRemoteLink ? true : false,
] = [true, true];
void remoteLinkMatchesStore;
