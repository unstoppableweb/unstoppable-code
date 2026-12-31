import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { LedgerQueryErrorSchema } from './operations';
import { LedgerErrorReasonSchema } from './schemas';

export const LEDGER_STORE_GRANT = 'core.ledger.store' as const;

export const LEDGER_STORE_METHODS = [
  'getAuthorityId',
  'bindScope',
  'findScope',
  'bindGlobalScope',
  'findGlobalScope',
  'getScope',
  'registerActor',
  'listActors',
  'addEntry',
  'listPendingTitles',
  'recordPendingTitleAttempt',
  'resolvePendingTitle',
  'updateEntry',
  'handBackEntry',
  'publishSummary',
  'listReceiptKeys',
  'getEntry',
  'searchEntries',
  'listChanges',
  'listRollups',
  'getWorkSummary',
  'getStorageCounts',
  'listScopes',
  'findContainerScopes',
  'setScopeLifecycle',
  'rebindScope',
  'purgeScope',
  'listSyncScopes',
  'getScopeSync',
  'readOutbox',
  'acknowledgeOutbox',
  'recordMirrorAudience',
  'setScopeRepair',
  'rebindAccount',
] as const;
export const LedgerStoreMethodSchema = z.enum(LEDGER_STORE_METHODS);
export type LedgerStoreMethod = z.output<typeof LedgerStoreMethodSchema>;

export const LedgerJournalSchema = z.enum([
  'lifecycleIntents',
  'guestRebindIntents',
  'sessionEndIntents',
]);
export type LedgerJournal = z.output<typeof LedgerJournalSchema>;

export const LEDGER_STORE_MAX_BYTES = {
  args: 1024 * 1024,
  details: 1024 * 1024,
  result: 16 * 1024 * 1024,
} as const;

export const LedgerStoreFailureSchema = z.strictObject({
  reason: z.union([LedgerErrorReasonSchema, z.literal('INTERNAL')]),
  message: z.string().max(512),
  details: canopyJsonValueSchemaWithin(
    LEDGER_STORE_MAX_BYTES.details,
  ).optional(),
});
export type LedgerStoreFailure = z.output<typeof LedgerStoreFailureSchema>;

export const LedgerStoreCallOutcomeSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    result: canopyJsonValueSchemaWithin(LEDGER_STORE_MAX_BYTES.result),
  }),
  z.strictObject({ ok: z.literal(false), error: LedgerStoreFailureSchema }),
]);
export type LedgerStoreCallOutcome = z.output<
  typeof LedgerStoreCallOutcomeSchema
>;

export const LEDGER_STORE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.ledger.store.exists': defineCanopyQuery({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.store'],
      idempotency: 'inherent',
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ mayExist: z.boolean() }),
    }),
  },
);
