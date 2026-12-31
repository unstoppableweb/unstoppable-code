import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  LEDGER_FEED_AUDIENCES,
  LEDGER_FEED_PERIODS,
  LEDGER_VIEW_UNAVAILABLE_REASONS,
} from '../../../ledger-view';
import { LedgerScopeKindSchema } from '../../../ledger-sync';
import { LEDGER_LIMITS } from './limits';
import {
  LedgerEntryGetResultSchema,
  LedgerQueryErrorSchema,
} from './operations';
import {
  LEDGER_ENTRY_TYPES,
  LEDGER_STATUSES,
  LedgerActorLabelSchema,
  LedgerEntrySearchItemSchema,
  LedgerEntryTypeSchema,
  LedgerErrorReasonSchema,
  LedgerGlobalOwnerSchema,
  LedgerRollupItemSchema,
  LedgerSourceAvailabilitySchema,
  LedgerStatusSchema,
  LedgerUuidSchema,
} from './schemas';

/*
 * The Agent Ledger Feed on core-daemon (CAN-9905 LG-4, folded into LG-3b2 by
 * boss Rulings 20:27 and 21:29 UK Dec 14). The daemon merges this device's
 * scopes, read from its own store as the local user, with the cloud mirror's
 * rows of the person's other devices and teammates, read through its own
 * account custody. Main's IPC keeps the renderer's request gate and forwards.
 *
 * The rows include other devices' and teammates' work, so a plain
 * `core.ledger.read` holder must gain none of it (backend-surface RC-9):
 * each operation needs `core.ledger.read` and `core.ledger.host` together,
 * which only the launching desktop's proven peer holds. A view error is the
 * result's value, as the renderer reads it; only an outage throws.
 */

const IdSchema = z.string().min(1).max(256);
const TextSchema = z.string().max(4_096);

/** A work scope: a task's project and worktree, or one global Ledger. */
const ViewScopeSchema = z.union([
  z.strictObject({ projectId: IdSchema, worktreeId: IdSchema }),
  z.strictObject({
    kind: z.literal('global'),
    owner: LedgerGlobalOwnerSchema,
    ledgerId: LedgerUuidSchema,
  }),
]);

const ViewUnavailableSchema = z.strictObject({
  status: z.literal('unavailable'),
  reason: z.enum(LEDGER_VIEW_UNAVAILABLE_REASONS),
});
const ViewErrorSchema = z.strictObject({
  status: z.literal('error'),
  reason: z.union([LedgerErrorReasonSchema, z.literal('UNKNOWN')]),
  message: TextSchema,
});

function viewResult<Value extends z.ZodType>(
  value: Value,
): z.ZodDiscriminatedUnion<
  [
    z.ZodObject<{ status: z.ZodLiteral<'ok'>; value: Value }, z.core.$strict>,
    typeof ViewUnavailableSchema,
    typeof ViewErrorSchema,
  ],
  'status'
> {
  return z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ok'), value }),
    ViewUnavailableSchema,
    ViewErrorSchema,
  ]);
}

const ActorFilterSchema = z.enum(['anyone', 'you']);
const ActorLabelsSchema = z.array(LedgerActorLabelSchema).max(10_000);
const ClientInstanceSchema = { clientInstanceId: IdSchema };

const FeedRowSchema = z.strictObject({
  entry: LedgerEntrySearchItemSchema,
  ledgerId: LedgerUuidSchema,
  scopeKind: LedgerScopeKindSchema,
  scopeArchived: z.boolean(),
  origin: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('this_device'), scope: ViewScopeSchema }),
    z.strictObject({
      kind: z.literal('other_device'),
      deviceLabel: TextSchema,
    }),
    z.strictObject({
      kind: z.literal('teammate'),
      teammateName: TextSchema,
      organizationName: TextSchema,
    }),
  ]),
  global: z
    .strictObject({
      owner: LedgerGlobalOwnerSchema,
      organizationName: TextSchema.optional(),
    })
    .optional(),
});

const ActorHostSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('chat'),
    projectId: IdSchema,
    worktreeId: IdSchema,
    chatId: IdSchema,
  }),
  z.strictObject({
    kind: z.literal('delegation'),
    projectId: IdSchema,
    worktreeId: IdSchema,
    delegationId: IdSchema,
    rootChatId: IdSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('pipeline'),
    projectId: IdSchema,
    worktreeId: IdSchema,
    executionId: IdSchema,
  }),
]);

const FeedWorkRowSchema = z.strictObject({
  ledgerId: LedgerUuidSchema,
  scope: ViewScopeSchema,
  scopeKind: LedgerScopeKindSchema,
  scopeArchived: z.boolean(),
  projectName: TextSchema.nullable(),
  taskName: TextSchema.nullable(),
  item: LedgerRollupItemSchema,
  chatId: IdSchema.nullable(),
  older: z.literal(true).optional(),
});

export const LEDGER_FEED_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.ledger.feed.search': defineCanopyQuery({
    plane: 'core',
    domain: 'ledger',
    version: 1,
    placement: 'core-only',
    error: LedgerQueryErrorSchema,
    requiredGrants: ['core.ledger.read', 'core.ledger.host'],
    idempotency: 'inherent',
    params: z.strictObject({
      request: z.strictObject({
        scope: ViewScopeSchema.optional(),
        audience: z.enum(LEDGER_FEED_AUDIENCES),
        query: z.string().max(4 * LEDGER_LIMITS.searchQueryMaxCodePoints),
        filters: z.strictObject({
          types: z.array(LedgerEntryTypeSchema).max(LEDGER_ENTRY_TYPES.length),
          statuses: z.array(LedgerStatusSchema).max(LEDGER_STATUSES.length),
          owner: ActorFilterSchema,
          author: ActorFilterSchema,
          period: z.enum(LEDGER_FEED_PERIODS),
          includeArchived: z.boolean(),
        }),
        cursor: z.string().min(1).max(128).optional(),
        refresh: z.boolean().optional(),
        peek: z.boolean().optional(),
        ledgerIds: z.array(LedgerUuidSchema).max(10_000).optional(),
      }),
      ...ClientInstanceSchema,
      _meta: CanopyQueryRequestMetadataSchema.optional(),
    }),
    result: z.strictObject({
      result: viewResult(
        z.strictObject({
          rows: z.array(FeedRowSchema).max(1_000),
          actors: ActorLabelsSchema,
          nextCursor: z.string().max(128).nullable(),
          hasMore: z.boolean(),
          notice: z.enum(['signed_out', 'remote_unavailable']).nullable(),
        }),
      ),
    }),
  }),
  // Its own operation (Ruling 20:27 Q3): it shares the Feed's account,
  // cache and actor view.
  'core.ledger.feed.work': defineCanopyQuery({
    plane: 'core',
    domain: 'ledger',
    version: 1,
    placement: 'core-only',
    error: LedgerQueryErrorSchema,
    requiredGrants: ['core.ledger.read', 'core.ledger.host'],
    idempotency: 'inherent',
    params: z.strictObject({
      request: z.strictObject({
        scope: ViewScopeSchema.optional(),
        includeOlder: z.boolean(),
        refresh: z.boolean().optional(),
      }),
      ...ClientInstanceSchema,
      _meta: CanopyQueryRequestMetadataSchema.optional(),
    }),
    result: z.strictObject({
      result: viewResult(
        z.strictObject({
          rows: z.array(FeedWorkRowSchema).max(10_000),
          actors: ActorLabelsSchema,
          actorHosts: z.record(IdSchema, ActorHostSchema),
          olderCount: z.number().int().nonnegative(),
          truncated: z.boolean(),
        }),
      ),
    }),
  }),
  // A row of another device or a teammate, from the mirror.
  'core.ledger.feed.entry.get': defineCanopyQuery({
    plane: 'core',
    domain: 'ledger',
    version: 1,
    placement: 'core-only',
    error: LedgerQueryErrorSchema,
    requiredGrants: ['core.ledger.read', 'core.ledger.host'],
    idempotency: 'inherent',
    params: z.strictObject({
      entryId: LedgerUuidSchema,
      historyCursor: z.string().min(1).max(16).optional(),
      _meta: CanopyQueryRequestMetadataSchema.optional(),
    }),
    result: z.strictObject({
      result: viewResult(
        z.strictObject({
          entry: LedgerEntryGetResultSchema,
          // Another device's or a teammate's source never opens here.
          source: z
            .strictObject({
              availability: LedgerSourceAvailabilitySchema,
              target: z.null(),
            })
            .nullable(),
        }),
      ),
    }),
  }),
});
