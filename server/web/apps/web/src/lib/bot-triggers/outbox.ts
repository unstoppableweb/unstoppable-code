// ---------------------------------------------------------------------------
// The Bot trigger outbox (CAN-10229): events a source's webhook recorded for
// one account, waiting for its computer. Delivery (CAN-10230) claims, sends
// and clears them; this module only records and drops.
//
// - `recordBotTriggerEvent` records an event once per account and
//   `dedupeKey` (the unique index decides; a repeat records nothing), with
//   its title, URL and text as one envelope bound to the row's own id and
//   key, so a row's ciphertext can't be read as another row's.
// - `dropQueuedBotTriggerEventsInTx` drops a realm's queued rows inside the
//   caller's transaction: an install disable (CAN-10220 R7).
// ---------------------------------------------------------------------------

import 'server-only';
import { randomUUID } from 'node:crypto';
import type { BotTriggerCloudSource } from '@canopy/protocol/bots/bot-trigger-delivery';
import { z } from 'zod';
import type { Prisma } from '../../../generated/client';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';

/** What an event shows, kept only as ciphertext. */
export interface BotTriggerEnvelope {
  readonly title: string;
  readonly url: string | null;
  /** A comment's text; absent for issue events, whose description is never kept. */
  readonly text?: string;
  /** The labels an issue just gained, by name. */
  readonly labels?: readonly string[];
}

/** One event for one account, before it is recorded. */
export interface BotTriggerOutboxEvent {
  readonly userId: number;
  readonly source: BotTriggerCloudSource;
  readonly realm: string;
  readonly externalUserId: string;
  readonly kind: string;
  readonly dedupeKey: string;
  readonly itemKey: string;
  readonly occurredAt: Date;
  readonly envelope: BotTriggerEnvelope;
}

/** The row as written, the envelope as ciphertext. */
export interface BotTriggerOutboxRecord extends Omit<
  BotTriggerOutboxEvent,
  'envelope'
> {
  readonly externalId: string;
  readonly envelopeEnc: string;
  readonly keyVersion: string;
}

export type BotTriggerDropReason = 'uninstalled';

/** Where queued events are kept; Postgres outside tests. */
export interface BotTriggerOutboxStore {
  /** Inserts the row unless `(userId, dedupeKey)` exists; true when inserted. */
  insertOnce(record: BotTriggerOutboxRecord): Promise<boolean>;
}

function aadOf(externalId: string, dedupeKey: string): string {
  return ['bot-trigger-outbox', externalId, dedupeKey].join(
    AAD_FIELD_SEPARATOR,
  );
}

/** Records the event once; `duplicate` when its key is already recorded. */
export async function recordBotTriggerEvent(
  store: BotTriggerOutboxStore,
  event: BotTriggerOutboxEvent,
): Promise<'recorded' | 'duplicate'> {
  const externalId = randomUUID();
  const { envelope, ...fields } = event;
  const sealed = encryptSecret(
    JSON.stringify(envelope),
    aadOf(externalId, event.dedupeKey),
  );
  const inserted = await store.insertOnce({
    ...fields,
    externalId,
    envelopeEnc: sealed.envelope,
    keyVersion: sealed.keyVersion,
  });
  return inserted ? 'recorded' : 'duplicate';
}

const EnvelopeSchema = z.object({
  title: z.string(),
  url: z.string().nullable(),
  text: z.string().optional(),
  labels: z.array(z.string()).optional(),
});

/** Reads a row's envelope back, in memory only. Throws on another row's. */
export function openBotTriggerEnvelope(
  record: Pick<
    BotTriggerOutboxRecord,
    'externalId' | 'dedupeKey' | 'envelopeEnc' | 'keyVersion'
  >,
): BotTriggerEnvelope {
  return EnvelopeSchema.parse(
    JSON.parse(
      decryptSecret(
        record.envelopeEnc,
        record.keyVersion,
        aadOf(record.externalId, record.dedupeKey),
      ),
    ),
  );
}

/**
 * Drops the realm's queued rows from `source`, clearing their content, in
 * the caller's transaction. Delivered and dropped rows are left alone.
 */
export async function dropQueuedBotTriggerEventsInTx(
  tx: Prisma.TransactionClient,
  target: {
    readonly source: BotTriggerCloudSource;
    readonly realm: string;
    readonly reason: BotTriggerDropReason;
  },
): Promise<void> {
  await tx.botTriggerOutboxEvent.updateMany({
    where: { source: target.source, realm: target.realm, state: 'queued' },
    data: {
      state: 'dropped',
      dropReason: target.reason,
      envelopeEnc: null,
      keyVersion: null,
      leaseUntil: null,
    },
  });
}

export const PRISMA_BOT_TRIGGER_OUTBOX_STORE: BotTriggerOutboxStore = {
  insertOnce: async (record) => {
    const { prisma } = await import('@/lib/prisma');
    const { count } = await prisma.botTriggerOutboxEvent.createMany({
      data: [{ ...record, state: 'queued' }],
      skipDuplicates: true,
    });
    return count === 1;
  },
};
