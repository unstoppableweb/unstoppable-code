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
import { CanopyJsonValueSchema } from '../../errors';
import { LedgerQueryErrorSchema } from './operations';
import { LedgerErrorReasonSchema } from './schemas';

/*
 * The Agent Ledger store's custody on core-daemon (CAN-9905 LG-2a, boss
 * Ruling 12:23 UK Dec 14). The daemon opens `<data>/ledger/ledger.sqlite` and
 * the Ledger's intent journals and is their only writer. Electron main still
 * runs the Ledger engine; its store client sends each storage call here, and
 * its journals read and write through the journal operations.
 *
 * `core.ledger.store.call` is TRANSITIONAL: LG-3 moves the engine into the
 * daemon and deletes it. It carries one call of the storage contract main's
 * storage worker already used (a method name from a fixed list and that
 * method's positional, typed arguments), never SQL.
 *
 * Every operation here needs `core.ledger.store`, which the daemon grants
 * only to the launching desktop's proven peer: never to a window, the
 * renderer relay, Remote Control or another peer.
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

/** A journal's whole content, at most this long. */
export const LEDGER_JOURNAL_MAX_CHARS = 4 * 1024 * 1024;
const JournalContentSchema = z.string().max(LEDGER_JOURNAL_MAX_CHARS);

/**
 * A storage call's failure. `message` is the store's fixed, content-free
 * text; `details` carries the protocol details of a store error, which for a
 * revision conflict or terminal entry is the current entry.
 */
export const LedgerStoreFailureSchema = z.strictObject({
  reason: z.union([LedgerErrorReasonSchema, z.literal('INTERNAL')]),
  message: z.string().max(512),
  details: CanopyJsonValueSchema.optional(),
});
export type LedgerStoreFailure = z.output<typeof LedgerStoreFailureSchema>;

export const LedgerStoreCallOutcomeSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), result: CanopyJsonValueSchema }),
  z.strictObject({ ok: z.literal(false), error: LedgerStoreFailureSchema }),
]);
export type LedgerStoreCallOutcome = z.output<
  typeof LedgerStoreCallOutcomeSchema
>;

export const LedgerJournalWriteSchema = z.discriminatedUnion('kind', [
  /** Replaces the journal atomically and durably. */
  z.strictObject({
    kind: z.literal('replace'),
    content: JournalContentSchema,
  }),
  /** Saves a damaged journal's content beside it, under `detectedAt`. */
  z.strictObject({
    kind: z.literal('preserveDamaged'),
    content: JournalContentSchema,
    detectedAt: z.string().min(1).max(64),
  }),
]);
export type LedgerJournalWrite = z.output<typeof LedgerJournalWriteSchema>;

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
    'core.ledger.journal.read': defineCanopyQuery({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      // Daemon refusals only (grant, validation, outage): store refusals are results.
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.store'],
      idempotency: 'inherent',
      params: z.strictObject({
        journal: LedgerJournalSchema,
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ content: JournalContentSchema.nullable() }),
    }),
  },
);

export const LEDGER_STORE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    // TRANSITIONAL (Ruling 12:23 UK Dec 14): LG-3 deletes it.
    'core.ledger.store.call': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      // Daemon refusals only (grant, validation, outage): store refusals are results.
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.store'],
      // Keyed writes carry the store's own idempotency key in their input.
      idempotency: 'inherent',
      params: z.strictObject({
        method: LedgerStoreMethodSchema,
        args: z.array(CanopyJsonValueSchema).max(1),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ outcome: LedgerStoreCallOutcomeSchema }),
    }),
    'core.ledger.journal.write': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      // Daemon refusals only (grant, validation, outage): store refusals are results.
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.store'],
      // The journal's own serialized read-modify-write makes a repeat a no-op.
      idempotency: 'inherent',
      params: z.strictObject({
        journal: LedgerJournalSchema,
        write: LedgerJournalWriteSchema,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ written: z.literal(true) }),
    }),
  });
