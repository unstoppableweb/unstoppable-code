import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { LedgerQueryErrorSchema } from './operations';
import { LedgerErrorReasonSchema } from './schemas';

/*
 * The Agent Ledger store's custody on core-daemon (CAN-9905 LG-2a, boss
 * Ruling 12:23 UK Dec 14). The daemon opens `<data>/ledger/ledger.sqlite` and
 * the Ledger's intent journals and is their only writer; since LG-3b2 the
 * whole Ledger engine runs there, over its own typed store client (the
 * storage contract below: a method name from a fixed list and that method's
 * positional, typed arguments, never SQL). The transitional store call and
 * journal operations are gone. Main keeps only the database probe.
 *
 * The probe needs `core.ledger.store`, which the daemon grants only to the
 * launching desktop's proven peer: never to a window, the renderer relay,
 * Remote Control or another peer.
 */

export const LEDGER_STORE_GRANT = 'core.ledger.store' as const;

/**
 * The storage contract's methods: each runs the Ledger repository method of
 * the same name. core-runtime's storage contract checks it keeps this list.
 */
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

/** The Ledger's intent journals beside the database. */
export const LedgerJournalSchema = z.enum([
  'lifecycleIntents',
  'guestRebindIntents',
  'sessionEndIntents',
]);
export type LedgerJournal = z.output<typeof LedgerJournalSchema>;

/**
 * UTF-8 JSON budgets for one store call. A 128 KiB entry request travels
 * with host attribution. A receipt lookup can carry 100 keys of 1,024 code
 * points each, so allow 1 MiB for one argument or a conflict's current entry.
 * A search page can carry 100 entries with their origins. Allow 128 KiB per
 * entry plus 32 KiB for its projection and origin, rounded up to 16 MiB.
 * The transport splits larger messages across 8 MiB frames. Revisit these
 * budgets if LEDGER_LIMITS.requestMaxBytes or searchPageMax grows.
 */
export const LEDGER_STORE_MAX_BYTES = {
  args: 1024 * 1024,
  details: 1024 * 1024,
  result: 16 * 1024 * 1024,
} as const;

/**
 * A storage call's failure. `message` is the store's fixed, content-free
 * text; `details` carries the protocol details of a store error, which for a
 * revision conflict or terminal entry is the current entry.
 */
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
      // Daemon refusals only (grant, validation, outage): store refusals are results.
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
