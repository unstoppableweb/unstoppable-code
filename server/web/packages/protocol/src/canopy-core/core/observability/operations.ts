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
import { CanopyErrorPayloadSchema } from '../../errors';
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
