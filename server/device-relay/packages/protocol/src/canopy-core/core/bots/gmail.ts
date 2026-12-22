import { z } from 'zod';
import {
  GmailTriggerOutcomeSchema,
  GmailTriggerStatusSchema,
} from '../../../bots/gmail-trigger-status';
import { BotTriggerEventSchema } from '../../../bots/bot-triggers';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { BotIdSchema } from './record';

// Durable v1 poll state is separate from the peer exchange.
const SearchStateSchema = z.strictObject({
  cursor: z.iso.datetime().nullable(),
  lastGoodPollAt: z.iso.datetime(),
});
export type BotGmailSearchState = z.infer<typeof SearchStateSchema>;
export const BotGmailCursorFileSchema = z.strictObject({
  version: z.literal(1),
  searches: z.record(z.string().min(1).max(100), SearchStateSchema),
});

/**
 * The status file as `runPoll` writes it. A thrown poll's status has no
 * `skipped`, `labelsOverLimit` or `searchFailed`: they read as false.
 */
export const BotGmailStatusFileSchema = z.strictObject({
  version: z.literal(1),
  outcome: GmailTriggerOutcomeSchema,
  checkedAt: z.iso.datetime(),
  failures: z.number().int().nonnegative(),
  skipped: z.boolean().optional(),
  labelsOverLimit: z.boolean().optional(),
  searchFailed: z.boolean().optional(),
});

const token = z.string().max(4096).nullable();
const tools = z.array(z.string().max(1024)).max(500);
const key = z.string().min(1).max(512);
// The reader limits a page to 50 threads, each with multiple messages.
// Its 2,000,000-character input cap and at least 64 characters of required
// JSON fields per valid message bound the page. A poll reads up to 3 pages.
const messagesPerPage = Math.floor(2_000_000 / 64);
const messagesPerSearch = 3 * messagesPerPage;
const keys = z.array(key).max(messagesPerSearch);
const record = z.strictObject({
  messageId: key,
  threadId: key,
  subject: z.string().max(500),
  senderAddress: z.string().max(512),
  senderName: z.string().max(512).nullable(),
  receivedAt: z.iso.datetime(),
  snippet: z.string().max(600),
  url: z.url().max(2048).nullable(),
});
const page = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('ok'),
    messages: z.array(record).max(messagesPerPage),
    nextPageToken: token,
    skipped: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal('not_connected'),
    reason: z.enum(['own_sign_in', 'api_key', 'gmail_not_linked']),
  }),
  z.strictObject({ kind: z.literal('no_gmail_tool') }),
  z.strictObject({ kind: z.literal('usage_limit') }),
  z.strictObject({
    kind: z.literal('error'),
    reason: z.enum([
      'model_blocked',
      'failed',
      'unverified',
      'unreadable',
      'cancelled',
    ]),
  }),
]);
const event = BotTriggerEventSchema.refine(
  (e) => e.source === 'gmail' && e.kind === 'new_mail',
);
const task = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('read'),
    search: z.strictObject({
      afterEpochSeconds: z.number().int().nonnegative(),
      label: z.string().max(100).nullable(),
      pageToken: token,
    }),
    observedAt: z.iso.datetime(),
    disallowedTools: tools,
  }),
  z.strictObject({ kind: z.literal('lookup'), botId: BotIdSchema, keys }),
  z.strictObject({
    kind: z.literal('deliver'),
    events: z.array(event).max(10),
    over: z.array(event).max(messagesPerSearch),
    caughtUp: z.boolean(),
  }),
]);
const answer = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('read'), page, disallowedTools: tools }),
  z.strictObject({ kind: z.literal('lookup'), keys: keys.nullable() }),
  z.strictObject({ kind: z.literal('deliver'), settled: z.boolean() }),
  z.strictObject({ kind: z.literal('failed') }),
]);
const command = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('check') }),
  z.strictObject({ kind: z.literal('tick') }),
  z.strictObject({ kind: z.literal('answer'), id: z.uuid(), answer }),
]);
export const BotGmailCheckParamsSchema = z.strictObject({
  command,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const BotGmailCheckResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('host'), id: z.uuid(), task }),
  z.strictObject({
    kind: z.literal('done'),
    status: GmailTriggerStatusSchema,
    intervalMs: z.number().int().positive().optional(),
  }),
]);
export type BotGmailCommand = z.output<typeof command>;
export type BotGmailResult = z.output<typeof BotGmailCheckResultSchema>;
export type BotGmailTask = z.output<typeof task>;
export type BotGmailAnswer = z.output<typeof answer>;
export type BotGmailPage = z.output<typeof page>;
export const BOT_GMAIL_GRANT = 'core.bots.gmail' as const;
const error = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
export const BOT_GMAIL_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.bots.gmail.status': defineCanopyQuery({
    plane: 'core',
    domain: 'bots',
    placement: 'core-only',
    version: 1,
    idempotency: 'inherent',
    requiredGrants: [BOT_GMAIL_GRANT],
    params: z.strictObject({}),
    result: GmailTriggerStatusSchema,
    error,
  }),
});
export const BOT_GMAIL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.bots.gmail.check': defineCanopyInstruction({
      plane: 'core',
      domain: 'bots',
      placement: 'core-only',
      version: 1,
      idempotency: 'none',
      requiredGrants: [BOT_GMAIL_GRANT],
      params: BotGmailCheckParamsSchema,
      result: BotGmailCheckResultSchema,
      error,
    }),
  });
