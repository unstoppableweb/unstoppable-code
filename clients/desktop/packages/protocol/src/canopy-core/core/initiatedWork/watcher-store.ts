import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

export const WATCHER_STORE_GRANT = 'core.initiatedWork.watcher.store';

export const WATCHER_STORE_MAX_FILE_BYTES = 16 * 1024 * 1024;

export const WATCHER_STORE_ERROR_CODES = {
  unreadable: 'core.initiatedWork.watcher.unreadable',
  revisionChanged: 'core.initiatedWork.watcher.revisionChanged',
  botFenceMismatch: 'core.initiatedWork.watcher.botFenceMismatch',
  admissionUnavailable: 'core.initiatedWork.watcher.admissionUnavailable',
} as const;

export const WATCHER_STORE_READ_OPERATION =
  'core.initiatedWork.watcher.store.read';
export const WATCHER_STORE_READ_KNOWN_REVISION = 2;
export const WATCHER_STORE_COMMIT_OPERATION =
  'core.initiatedWork.watcher.store.commit';
export const WATCHER_STORE_COMMIT_ROW_CHANGES_REVISION = 2;
export const WATCHER_STORE_SCHEMA_REVISIONS: Readonly<Record<string, number>> =
  {
    [WATCHER_STORE_READ_OPERATION]: WATCHER_STORE_READ_KNOWN_REVISION,
    [WATCHER_STORE_COMMIT_OPERATION]: WATCHER_STORE_COMMIT_ROW_CHANGES_REVISION,
  };

const contentRevision = z.string().regex(/^[a-f0-9]{64}$/);
const revision = contentRevision.nullable();

const rowJson = canopyJsonValueSchemaWithin(12 * 1024 * 1024);
const meta = CanopyRequestMetadataSchema.optional();
const queryMeta = CanopyQueryRequestMetadataSchema.optional();
const empty = z.strictObject({});

export const WatcherStoreBotFenceSchema = z.strictObject({
  rowId: z.string().min(1).max(256).optional(),
  botId: z.string().min(1).max(256),
  primary: z
    .strictObject({
      chatId: z.string().min(1).max(256).nullable(),
      revision: z.number().int().min(0),
    })
    .optional(),
});
export type WatcherStoreBotFence = z.output<typeof WatcherStoreBotFenceSchema>;

export const WatcherStoreReadScopeSchema = z.enum([
  'both',
  'legacy',
  'canonical',
]);
export type WatcherStoreReadScope = z.output<
  typeof WatcherStoreReadScopeSchema
>;

export const WatcherStoreReadParamsSchema = z.strictObject({
  scope: WatcherStoreReadScopeSchema.optional(),
  known: z
    .strictObject({
      legacy: contentRevision.optional(),
      canonical: contentRevision.optional(),
    })
    .optional(),
  _meta: queryMeta,
});
export type WatcherStoreReadParams = z.output<
  typeof WatcherStoreReadParamsSchema
>;

export const WatcherStoreReadResultSchema = z.strictObject({
  legacy: z
    .strictObject({
      revision,
      raw: z.string().max(WATCHER_STORE_MAX_FILE_BYTES).nullable(),
    })
    .optional(),
  canonical: z
    .strictObject({
      revision,
      rows: z.array(rowJson).max(50_000),
    })
    .optional(),
  unchanged: z
    .array(z.enum(['legacy', 'canonical']))
    .max(2)
    .optional(),
});
export type WatcherStoreReadResult = z.output<
  typeof WatcherStoreReadResultSchema
>;

export const WatcherStoreLegacyEnvelopeSchema = z.strictObject({
  version: z.literal(1),
  updatedAt: z.string().min(1).max(128),
  watchers: z.array(rowJson).max(50_000),
});
export type WatcherStoreLegacyEnvelope = z.output<
  typeof WatcherStoreLegacyEnvelopeSchema
>;

const MAX_ROWS = 50_000;
const rowIndex = z.number().int().min(0).max(MAX_ROWS);
export const WatcherStoreRowChangesSchema = z
  .array(
    z.union([
      z.strictObject({ keepFrom: rowIndex, count: rowIndex.min(1) }),
      z.strictObject({ row: rowJson }),
    ]),
  )
  .max(MAX_ROWS)
  .refine(
    (changes) =>
      changes.reduce(
        (rows, change) => rows + ('row' in change ? 1 : change.count),
        0,
      ) <= MAX_ROWS,
    'Too many rows.',
  );
export type WatcherStoreRowChanges = z.output<
  typeof WatcherStoreRowChangesSchema
>;

export const WatcherStoreCommitParamsSchema = z
  .strictObject({
    expectedCanonicalRevision: revision.optional(),
    expectedLegacyRevision: revision.optional(),
    canonicalRows: z.array(rowJson).max(50_000).optional(),
    canonicalRowChanges: WatcherStoreRowChangesSchema.optional(),
    legacy: WatcherStoreLegacyEnvelopeSchema.optional(),
    legacyRowChanges: z
      .strictObject({
        updatedAt: WatcherStoreLegacyEnvelopeSchema.shape.updatedAt,
        rows: WatcherStoreRowChangesSchema,
      })
      .optional(),
    promotedCanonicalRows: z.array(rowJson).max(50_000).optional(),
    canonicalBotFences: z.array(WatcherStoreBotFenceSchema).max(500).optional(),
    legacyBotFences: z.array(WatcherStoreBotFenceSchema).max(500).optional(),
    admissionToken: z.string().min(1).max(256).optional(),
    _meta: meta,
  })
  .superRefine((value, ctx) => {
    const sendsCanonical =
      value.canonicalRows !== undefined ||
      value.canonicalRowChanges !== undefined;
    const sendsLegacy =
      value.legacy !== undefined || value.legacyRowChanges !== undefined;
    if (!sendsCanonical && !sendsLegacy) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one of canonicalRows or legacy must be provided.',
      });
    }
    if (
      (value.canonicalRows && value.canonicalRowChanges) ||
      (value.legacy && value.legacyRowChanges)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'A file is sent as its rows or as its row changes, not both.',
      });
    }
    if (sendsCanonical && value.expectedCanonicalRevision === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedCanonicalRevision'],
        message:
          'expectedCanonicalRevision is required when canonicalRows is provided.',
      });
    }
    if (sendsLegacy && value.expectedLegacyRevision === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedLegacyRevision'],
        message: 'expectedLegacyRevision is required when legacy is provided.',
      });
    }
    if (
      value.promotedCanonicalRows !== undefined &&
      (value.canonicalRows === undefined || value.legacy === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['promotedCanonicalRows'],
        message:
          'promotedCanonicalRows requires both canonicalRows and legacy.',
      });
    }
    if (
      ((value.canonicalBotFences && value.canonicalBotFences.length > 0) ||
        (value.legacyBotFences && value.legacyBotFences.length > 0)) &&
      value.admissionToken === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['admissionToken'],
        message:
          'admissionToken is required whenever Bot fences guard a commit.',
      });
    }
  });
export type WatcherStoreCommitParams = z.output<
  typeof WatcherStoreCommitParamsSchema
>;

export const WatcherStoreCommitResultSchema = z.strictObject({
  legacyRevision: revision,
  canonicalRevision: revision,
  legacyRaw: z.string().max(WATCHER_STORE_MAX_FILE_BYTES).nullable(),
});
export type WatcherStoreCommitResult = z.output<
  typeof WatcherStoreCommitResultSchema
>;

export const WatcherStoreAdmissionRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(256),
  admissionToken: z.string().min(1).max(256),
  stage: z.enum(['canonical', 'legacy']),
});
export type WatcherStoreAdmissionRequest = z.output<
  typeof WatcherStoreAdmissionRequestSchema
>;

export const WatcherStoreAdmissionRespondParamsSchema = z.strictObject({
  requestId: z.string().min(1).max(256),
  outcome: z.enum(['admitted', 'refused', 'unavailable']),
  rowIds: z.array(z.string().min(1).max(256)).max(500).optional(),
  botIds: z.array(z.string().min(1).max(256)).max(500).optional(),
  _meta: meta,
});
export type WatcherStoreAdmissionRespondParams = z.output<
  typeof WatcherStoreAdmissionRespondParamsSchema
>;

const BASE = {
  plane: 'core',
  domain: 'initiatedWork',
  version: 1,
  placement: 'core-only',
  requiredGrants: [WATCHER_STORE_GRANT],
} as const;

export const CORE_WATCHER_STORE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.initiatedWork.watcher.store.read': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      params: WatcherStoreReadParamsSchema,
      result: WatcherStoreReadResultSchema,
      error: inherentOperationErrorSchema([
        WATCHER_STORE_ERROR_CODES.unreadable,
      ]),
    }),
  },
);

export const WatcherStoreAdmissionRequestsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(256),
  acceptedCursor: z.null(),
});

export const CORE_WATCHER_STORE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.initiatedWork.watcher.store.commit': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      params: WatcherStoreCommitParamsSchema,
      result: WatcherStoreCommitResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z
          .enum([
            WATCHER_STORE_ERROR_CODES.unreadable,
            WATCHER_STORE_ERROR_CODES.revisionChanged,
            WATCHER_STORE_ERROR_CODES.botFenceMismatch,
            WATCHER_STORE_ERROR_CODES.admissionUnavailable,
          ])
          .optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
    }),
    'core.initiatedWork.watcher.store.admission.respond':
      defineCanopyInstruction({
        ...BASE,
        idempotency: 'none',
        params: WatcherStoreAdmissionRespondParamsSchema,
        result: empty,
        error: inherentOperationErrorSchema([
          WATCHER_STORE_ERROR_CODES.admissionUnavailable,
        ]),
      }),
  });

const WatcherStoreStreamErrorSchema = inherentOperationErrorSchema([
  WATCHER_STORE_ERROR_CODES.admissionUnavailable,
]);

export const CORE_WATCHER_STORE_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.initiatedWork.watcher.store.admissionRequests': defineCanopyStream({
      ...BASE,
      idempotency: 'inherent',
      params: z.strictObject({
        cursor: z.null().optional(),
        _meta: queryMeta,
      }),
      openResult: WatcherStoreAdmissionRequestsOpenResultSchema,
      item: WatcherStoreAdmissionRequestSchema,
      end: CanopyStreamEndSchema.extend({
        error: WatcherStoreStreamErrorSchema.nullable(),
      }),
      error: WatcherStoreStreamErrorSchema,
    }),
  },
);
