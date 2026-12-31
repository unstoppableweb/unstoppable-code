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

export interface BotTriggerEnvelope {
  readonly title: string;
  readonly url: string | null;
  readonly text?: string;
  readonly labels?: readonly string[];
}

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

export interface BotTriggerOutboxRecord extends Omit<
  BotTriggerOutboxEvent,
  'envelope'
> {
  readonly externalId: string;
  readonly envelopeEnc: string;
  readonly keyVersion: string;
}

export type BotTriggerDropReason = 'uninstalled';

export interface BotTriggerOutboxStore {
  insertOnce(record: BotTriggerOutboxRecord): Promise<boolean>;
}

function aadOf(externalId: string, dedupeKey: string): string {
  return ['bot-trigger-outbox', externalId, dedupeKey].join(
    AAD_FIELD_SEPARATOR,
  );
}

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
