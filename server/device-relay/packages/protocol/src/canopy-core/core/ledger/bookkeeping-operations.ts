import { z } from 'zod';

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
  LedgerCommandErrorSchema,
  LedgerPublishSummaryParamsSchema,
  LedgerQueryErrorSchema,
  LedgerSummaryPublishResultSchema,
} from './operations';
import {
  LedgerAuthorDetailsSchema,
  LedgerContainerSchema,
  LedgerContentSchema,
  LedgerGlobalOwnerSchema,
  LedgerRequestKeySchema,
  LedgerTitleSchema,
  LedgerUuidSchema,
} from './schemas';

const InstantSchema = z.string().min(1).max(64);

export const LedgerBoundScopeSchema = z.strictObject({
  ledgerId: LedgerUuidSchema,
  authorityId: z.string().min(1).max(256),
  container: LedgerContainerSchema,
  containerCreatedAt: InstantSchema,
  accountId: z.string().min(1).max(256).nullable(),
});
export type LedgerBoundScopeValue = z.output<typeof LedgerBoundScopeSchema>;

const PendingTitleRecordSchema = z.strictObject({
  entryId: LedgerUuidSchema,
  ledgerId: LedgerUuidSchema,
  createdAt: InstantSchema,
  attempts: z.number().int().nonnegative(),
  lastAttemptAt: InstantSchema.nullable(),
});

const QueryMetaSchema = CanopyQueryRequestMetadataSchema.optional();
const KeyedMetaSchema = CanopyRequestMetadataSchema.required({
  idempotencyKey: true,
});

export const LEDGER_BOOKKEEPING_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.ledger.scope.get': defineCanopyQuery({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'inherent',
      params: z.strictObject({
        lookup: z.discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('ledger'),
            ledgerId: LedgerUuidSchema,
          }),
          z.strictObject({
            kind: z.literal('global'),
            owner: LedgerGlobalOwnerSchema,
          }),
          z.strictObject({
            kind: z.literal('archived'),
            container: LedgerContainerSchema,
          }),
        ]),
        _meta: QueryMetaSchema,
      }),
      result: z.strictObject({ scope: LedgerBoundScopeSchema.nullable() }),
    }),
    'core.ledger.pendingTitle.list': defineCanopyQuery({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'inherent',
      params: z.strictObject({ _meta: QueryMetaSchema }),
      result: z.strictObject({
        records: z.array(PendingTitleRecordSchema).max(10_000),
      }),
    }),
    'core.ledger.pendingTitle.read': defineCanopyQuery({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'inherent',
      params: z.strictObject({
        ledgerId: LedgerUuidSchema,
        entryId: LedgerUuidSchema,
        _meta: QueryMetaSchema,
      }),
      result: z.strictObject({
        entry: z
          .strictObject({
            container: LedgerContainerSchema,
            entryId: LedgerUuidSchema,
            content: LedgerContentSchema,
          })
          .nullable(),
      }),
    }),
    'core.ledger.summary.publishedKeys': defineCanopyQuery({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'inherent',
      params: z.strictObject({
        ledgerId: LedgerUuidSchema,
        idempotencyKeys: z.array(LedgerRequestKeySchema).max(1_000),
        _meta: QueryMetaSchema,
      }),
      result: z.strictObject({
        keys: z.array(LedgerRequestKeySchema).max(1_000),
      }),
    }),
  },
);

export const LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.ledger.scope.resolve': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'inherent',
      params: z.strictObject({
        target: z.discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('incarnation'),
            container: LedgerContainerSchema,
            containerCreatedAt: InstantSchema,
          }),
          z.strictObject({
            kind: z.literal('global'),
            owner: LedgerGlobalOwnerSchema,
          }),
        ]),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ scope: LedgerBoundScopeSchema }),
    }),
    'core.ledger.pendingTitle.attempt': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({
        entryId: LedgerUuidSchema,
        _meta: KeyedMetaSchema,
      }),
      result: z.strictObject({ record: PendingTitleRecordSchema.nullable() }),
    }),
    'core.ledger.pendingTitle.resolve': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({
        entryId: LedgerUuidSchema,
        title: LedgerTitleSchema.nullable(),
        _meta: KeyedMetaSchema,
      }),
      result: z.strictObject({
        resolved: z.boolean(),
        entry: z
          .strictObject({
            entryId: LedgerUuidSchema,
            revision: z.number().int().nonnegative(),
            container: LedgerContainerSchema,
          })
          .nullable(),
      }),
    }),
    'core.ledger.summary.publishSnapshot': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerCommandErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({
        container: LedgerContainerSchema,
        containerCreatedAt: InstantSchema,
        author: LedgerAuthorDetailsSchema,
        summary: LedgerPublishSummaryParamsSchema,
        _meta: KeyedMetaSchema,
      }),
      result: LedgerSummaryPublishResultSchema,
    }),
  });
