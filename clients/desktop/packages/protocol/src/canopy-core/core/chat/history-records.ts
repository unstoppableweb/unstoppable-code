import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { ChatHistoryMetaSchema } from './archive-lists';

const id = z
  .string()
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const scope = z.strictObject({ workspaceId: id, worktreeId: id });
const params = z
  .strictObject({
    scope,
    view: z.enum(['ids', 'metadata', 'index', 'listing', 'fingerprint']),
    chatId: id.optional(),
    after: id.optional(),
  })
  .refine((value) => !value.chatId || !value.after);
const listing = z.strictObject({
  title: z.string(),
  archivedAt: z.string(),
  createdAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  providerType: ChatHistoryMetaSchema.shape.providerType,
});
export const HistoryRecordMetadataSchema = ChatHistoryMetaSchema.extend({
  version: z.literal(1),
});
const record = z.strictObject({
  chatId: id,
  metadata: HistoryRecordMetadataSchema.optional(),
  fingerprint: z
    .strictObject({
      mtimeMs: z.number().int(),
      sizeBytes: z.number().int().nonnegative(),
    })
    .optional(),
  newerFormat: z.literal(true).optional(),
  unreadable: z.literal(true).optional(),
  listing: listing.optional(),
  index: listing
    .extend({
      chatId: id,
      hasConversationSnapshot: z.boolean(),
      legacySummaryOnly: z.boolean(),
      summaryPreview: z.string().optional(),
    })
    .optional(),
});
const result = z.strictObject({
  records: z.array(record).max(64),
  next: id.optional(),
});

export type ChatHistoryRecordsParams = z.output<typeof params>;
export type ChatHistoryRecordsResult = z.output<typeof result>;
export type ChatHistoryRecord = z.output<typeof record>;

const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const offset = z.number().int().nonnegative();
const member = z
  .string()
  .max(255)
  .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/);
const zipParams = z.strictObject({
  scope,
  chatId: id,
  source: z.enum([
    'metadata',
    'summary',
    'conversation',
    'manifest',
    'storage',
  ]),
  members: z.array(member).max(32),
  cursor: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('entries'), after: member.optional() }),
      z.strictObject({
        kind: z.literal('bytes'),
        offset,
        revision: fingerprint,
      }),
    ])
    .optional(),
});
const zipResult = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('directory'),
    entries: z.array(member).max(64),
    next: member.optional(),
  }),
  z.strictObject({
    kind: z.literal('file'),
    size: z
      .number()
      .int()
      .nonnegative()
      .max(25 * 1024 * 1024),
    revision: fingerprint,
  }),
  z.strictObject({
    kind: z.literal('bytes'),
    data: z.string().max(349528),
  }),
  z.strictObject({
    kind: z.literal('skip'),
    reason: z.enum([
      'missing',
      'inaccessible',
      'symlink',
      'policy-excluded',
      'too-large',
    ]),
  }),
]);
export type ChatHistoryZipParams = z.output<typeof zipParams>;
export type ChatHistoryZipResult = z.output<typeof zipResult>;
export const ChatHistoryZipMemberSchema = member;

const read = {
  plane: 'core',
  domain: 'chat',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: ['core.chat.read'],
  error: CanopyErrorPayloadSchema.extend({
    code: z.enum(['core.chat.history.readFailed']).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  }),
} as const;

export const CORE_CHAT_HISTORY_RECORD_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.history.records.page': defineCanopyQuery({
      ...read,
      params,
      result,
    }),
    'core.chat.history.zip.page': defineCanopyQuery({
      ...read,
      params: zipParams,
      result: zipResult,
    }),
    'core.chat.history.sharedRun.check': defineCanopyQuery({
      ...read,
      params: z.strictObject({ scope }),
      result: z.strictObject({ mayHoldSharedRun: z.boolean() }),
    }),
  });
