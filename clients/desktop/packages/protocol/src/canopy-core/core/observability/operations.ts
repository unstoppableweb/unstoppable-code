import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyErrorPayloadSchema,
  canopyJsonObjectSchemaWithin,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import {
  ObservabilityAuditEntrySchema,
  ObservabilityAuditHistoryRequestSchema,
  ObservabilityAuditHistoryResponseSchema,
  ObservabilityAuditTranscriptRequestSchema,
  ObservabilityAuditTranscriptResponseSchema,
  ObservabilityUsageMetricsRequestSchema,
  ObservabilityUsageMetricsResponseSchema,
  ObservabilityUsageMetricsViewRequestSchema,
  ObservabilityUsageMetricsViewResponseSchema,
  ObservabilityUsageTabSummaryRequestSchema,
  ObservabilityUsageTabSummaryResponseSchema,
  ObservabilityUsageTimeseriesRequestSchema,
  ObservabilityUsageTimeseriesResponseSchema,
} from './records';

export const CORE_OBSERVABILITY_GRANTS = {
  read: 'core.observability.read',
  /** The diagnostics log's records and worktree purge (CAN-9905). */
  diagnosticsWrite: 'core.observability.diagnostics.write',
  /** The audit changes the ingest host publishes to its core (CAN-9905). */
  auditPublish: 'core.observability.audit.publish',
} as const;

/** The most top-level fields one diagnostic record carries. */
export const OBSERVABILITY_DIAGNOSTIC_RECORD_MAX_FIELDS = 512;

/** The most records one append carries. */
export const OBSERVABILITY_DIAGNOSTICS_APPEND_MAX_RECORDS = 500;

/**
 * One diagnostic record, already sanitized by its producer. Its string
 * `timestamp` picks the UTC day file; the record is stored as sent, fields in
 * the order sent.
 */
export const ObservabilityDiagnosticRecordSchema = boundedRecord(
  z
    .record(z.string(), z.unknown())
    .refine(
      (record) =>
        typeof record.timestamp === 'string' &&
        record.timestamp.length >= 10 &&
        record.timestamp.length <= 64 &&
        Number.isFinite(Date.parse(record.timestamp)),
      { message: 'A diagnostic record needs its timestamp.' },
    ),
  OBSERVABILITY_DIAGNOSTIC_RECORD_MAX_FIELDS,
);

/** `app` is the global app-events log, `session` the worktree-scoped one. */
export const ObservabilityDiagnosticStreamSchema = z.enum(['app', 'session']);

export const ObservabilityDiagnosticsAppendParamsSchema = z.strictObject({
  records: z
    .array(
      z.strictObject({
        stream: ObservabilityDiagnosticStreamSchema,
        record: ObservabilityDiagnosticRecordSchema,
      }),
    )
    .max(OBSERVABILITY_DIAGNOSTICS_APPEND_MAX_RECORDS),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const ObservabilityDiagnosticsAppendResultSchema = z.strictObject({
  appended: z.number().int().nonnegative(),
});

export const ObservabilityDiagnosticsWorktreePurgeParamsSchema = z.strictObject(
  {
    projectId: z.string().min(1).max(512),
    worktreeId: z.string().min(1).max(512),
    _meta: CanopyRequestMetadataSchema.optional(),
  },
);
export const ObservabilityDiagnosticsWorktreePurgeResultSchema = z.strictObject(
  {
    rewrittenFiles: z.number().int().nonnegative(),
  },
);

const retentionDays = z.number().int().min(0);

export const ObservabilityAuditListParamsSchema =
  ObservabilityAuditHistoryRequestSchema;
export const ObservabilityAuditListResultSchema =
  ObservabilityAuditHistoryResponseSchema;

export const ObservabilityAuditTranscriptGetParamsSchema =
  ObservabilityAuditTranscriptRequestSchema;
export const ObservabilityAuditTranscriptGetResultSchema =
  ObservabilityAuditTranscriptResponseSchema;

/** One usage read: token or tab time series, metrics, or one metric view. */
export const ObservabilityUsageQueryParamsSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('timeseries'),
      request: ObservabilityUsageTimeseriesRequestSchema,
    }),
    z.strictObject({
      kind: z.literal('metrics'),
      request: ObservabilityUsageMetricsRequestSchema,
    }),
    z.strictObject({
      kind: z.literal('view'),
      request: ObservabilityUsageMetricsViewRequestSchema,
    }),
  ],
);
export const ObservabilityUsageQueryResultSchema = z.discriminatedUnion(
  'kind',
  [
    z.object({
      kind: z.literal('timeseries'),
      result: ObservabilityUsageTimeseriesResponseSchema,
    }),
    z.object({
      kind: z.literal('metrics'),
      result: ObservabilityUsageMetricsResponseSchema,
    }),
    z.object({
      kind: z.literal('view'),
      result: ObservabilityUsageMetricsViewResponseSchema,
    }),
  ],
);

/**
 * The audit overview (retention and the recent entries, newest first) or one
 * usage tab's summary cards. Provider account usage is not part of it.
 */
export const ObservabilitySummaryGetParamsSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('overview') }),
    z.strictObject({
      kind: z.literal('tab'),
      request: ObservabilityUsageTabSummaryRequestSchema,
    }),
  ],
);
export const ObservabilityAuditOverviewSchema = z.object({
  version: z.literal(1),
  historicalMode: z.literal('forward-only'),
  retentionDays,
  recentEntries: z.array(ObservabilityAuditEntrySchema),
});
export const ObservabilitySummaryGetResultSchema = z.discriminatedUnion(
  'kind',
  [
    z.object({
      kind: z.literal('overview'),
      overview: ObservabilityAuditOverviewSchema,
    }),
    z.object({
      kind: z.literal('tab'),
      result: ObservabilityUsageTabSummaryResponseSchema,
    }),
  ],
);

/**
 * Opening without a cursor sends the overview first. A cursor from this
 * stream resumes after it: each audit entry changed since then is sent once,
 * in its latest state, before live items.
 */
export const ObservabilityAuditEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const ObservabilityAuditEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const ObservabilityAuditEventsItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('overview'),
    overview: ObservabilityAuditOverviewSchema,
  }),
  z.object({
    kind: z.literal('entries'),
    entries: z.array(ObservabilityAuditEntrySchema),
  }),
  z.object({ kind: z.literal('retention'), retentionDays }),
]);

export const ObservabilityErrorSchema = inherentOperationErrorSchema([
  'core.observability.unavailable',
  'core.observability.snapshotRequired',
]);
export const ObservabilityAuditEventsEndSchema = CanopyStreamEndSchema.extend({
  error: ObservabilityErrorSchema.nullable(),
});

export type ObservabilityDiagnosticStream = z.output<
  typeof ObservabilityDiagnosticStreamSchema
>;
export type ObservabilityDiagnosticsAppendParams = z.input<
  typeof ObservabilityDiagnosticsAppendParamsSchema
>;
export type ObservabilityDiagnosticsWorktreePurgeParams = z.input<
  typeof ObservabilityDiagnosticsWorktreePurgeParamsSchema
>;
export type ObservabilityUsageQueryParams = z.output<
  typeof ObservabilityUsageQueryParamsSchema
>;
export type ObservabilityUsageQueryResult = z.output<
  typeof ObservabilityUsageQueryResultSchema
>;
export type ObservabilitySummaryGetParams = z.output<
  typeof ObservabilitySummaryGetParamsSchema
>;
export type ObservabilitySummaryGetResult = z.output<
  typeof ObservabilitySummaryGetResultSchema
>;
export type ObservabilityAuditOverview = z.output<
  typeof ObservabilityAuditOverviewSchema
>;
export type ObservabilityAuditEventsItem = z.output<
  typeof ObservabilityAuditEventsItemSchema
>;

export const CORE_OBSERVABILITY_QUERIES = defineCanopyQueryRegistry('core', {
  'core.observability.audit.list': defineCanopyQuery({
    plane: 'core',
    domain: 'observability',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_OBSERVABILITY_GRANTS.read],
    error: ObservabilityErrorSchema,
    params: ObservabilityAuditListParamsSchema,
    result: ObservabilityAuditListResultSchema,
  }),
  'core.observability.audit.transcript.get': defineCanopyQuery({
    plane: 'core',
    domain: 'observability',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_OBSERVABILITY_GRANTS.read],
    error: ObservabilityErrorSchema,
    params: ObservabilityAuditTranscriptGetParamsSchema,
    result: ObservabilityAuditTranscriptGetResultSchema,
  }),
  'core.observability.usage.query': defineCanopyQuery({
    plane: 'core',
    domain: 'observability',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_OBSERVABILITY_GRANTS.read],
    error: ObservabilityErrorSchema,
    params: ObservabilityUsageQueryParamsSchema,
    result: ObservabilityUsageQueryResultSchema,
  }),
  'core.observability.summary.get': defineCanopyQuery({
    plane: 'core',
    domain: 'observability',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_OBSERVABILITY_GRANTS.read],
    error: ObservabilityErrorSchema,
    params: ObservabilitySummaryGetParamsSchema,
    result: ObservabilitySummaryGetResultSchema,
  }),
});

// An append is never replayed: a record the core may have written is not sent twice.
const ObservabilityDiagnosticsAppendErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(['core.observability.unavailable']).optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  });

export const CORE_OBSERVABILITY_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    // The diagnostics log's one writer appends each record to its UTC day
    // file, in order, and prunes days past the audit retention.
    'core.observability.diagnostics.append': defineCanopyInstruction({
      plane: 'core',
      domain: 'observability',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_OBSERVABILITY_GRANTS.diagnosticsWrite],
      error: ObservabilityDiagnosticsAppendErrorSchema,
      params: ObservabilityDiagnosticsAppendParamsSchema,
      result: ObservabilityDiagnosticsAppendResultSchema,
    }),
    // Removes one worktree's session diagnostics (records saved under its
    // older ids included); app events carry no worktree and are kept.
    'core.observability.diagnostics.worktree.purge': defineCanopyInstruction({
      plane: 'core',
      domain: 'observability',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_OBSERVABILITY_GRANTS.diagnosticsWrite],
      error: ObservabilityErrorSchema,
      params: ObservabilityDiagnosticsWorktreePurgeParamsSchema,
      result: ObservabilityDiagnosticsWorktreePurgeResultSchema,
    }),
  },
);

/** The most audit changes one publish carries. */
export const OBSERVABILITY_AUDIT_PUBLISH_MAX_EVENTS = 500;
/** The most entries one published overview or change carries. */
export const OBSERVABILITY_AUDIT_PUBLISH_MAX_ENTRIES = 200;

/** The most bytes one published audit entry takes as JSON. */
export const OBSERVABILITY_AUDIT_PUBLISH_ENTRY_MAX_BYTES = 1024 * 1024;

/**
 * One audit entry as the ingest host holds it: a bounded JSON object the core
 * checks against the audit entry schema before it applies a batch (the entry
 * schema's own lists are open, so its size is bounded here in bytes).
 */
const publishedEntries = z
  .array(
    canopyJsonObjectSchemaWithin<
      z.output<typeof ObservabilityAuditEntrySchema>
    >(OBSERVABILITY_AUDIT_PUBLISH_ENTRY_MAX_BYTES),
  )
  .max(OBSERVABILITY_AUDIT_PUBLISH_MAX_ENTRIES);

/**
 * One audit change as the ingest host applied it: a full overview (on start,
 * a purge, a retention change or a resync), changed entries in their latest
 * state, or a retention change.
 */
export const ObservabilityAuditPublishEventSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('overview'),
      overview: z.strictObject({
        version: z.literal(1),
        historicalMode: z.literal('forward-only'),
        retentionDays,
        recentEntries: publishedEntries,
      }),
    }),
    z.strictObject({
      kind: z.literal('entries'),
      entries: publishedEntries.min(1),
    }),
    z.strictObject({ kind: z.literal('retention'), retentionDays }),
  ],
);

/**
 * Batches from one publisher are applied in `sequence` order, starting at 1.
 * A batch that opens with an overview starts the publisher over, whatever its
 * sequence; any other batch must follow the last one the core applied.
 */
export const ObservabilityAuditPublishParamsSchema = z.strictObject({
  publisher: z.string().min(1).max(128),
  sequence: z.number().int().positive(),
  events: z
    .array(ObservabilityAuditPublishEventSchema)
    .min(1)
    .max(OBSERVABILITY_AUDIT_PUBLISH_MAX_EVENTS),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const ObservabilityAuditPublishResultSchema = z.strictObject({
  applied: z.number().int().nonnegative(),
});

/** Code of the refusal that asks the publisher to send an overview first. */
export const OBSERVABILITY_AUDIT_RESYNC_REQUIRED =
  'core.observability.auditResyncRequired';

// Never replayed: a publisher that lost the reply starts over with an overview.
const ObservabilityAuditPublishErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.observability.unavailable',
      OBSERVABILITY_AUDIT_RESYNC_REQUIRED,
    ])
    .optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export type ObservabilityAuditPublishEvent = z.output<
  typeof ObservabilityAuditPublishEventSchema
>;
export type ObservabilityAuditPublishParams = z.input<
  typeof ObservabilityAuditPublishParamsSchema
>;

/**
 * Served by core-daemon only, to the launching desktop's proven peer: the
 * ingest host (Electron main) writes the audit store and publishes each
 * change here, and the core journals them and serves the audit events stream.
 */
export const CORE_OBSERVABILITY_AUDIT_FEED_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.observability.audit.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'observability',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_OBSERVABILITY_GRANTS.auditPublish],
      error: ObservabilityAuditPublishErrorSchema,
      params: ObservabilityAuditPublishParamsSchema,
      result: ObservabilityAuditPublishResultSchema,
    }),
  });

export const CORE_OBSERVABILITY_STREAMS = defineCanopyStreamRegistry('core', {
  'core.observability.audit.events': defineCanopyStream({
    plane: 'core',
    domain: 'observability',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_OBSERVABILITY_GRANTS.read],
    error: ObservabilityErrorSchema,
    params: ObservabilityAuditEventsParamsSchema,
    openResult: ObservabilityAuditEventsOpenResultSchema,
    item: ObservabilityAuditEventsItemSchema,
    end: ObservabilityAuditEventsEndSchema,
  }),
});
