import { z } from 'zod';

export const DigestJobEventSchema = z.object({
  schemaVersion: z.literal(1),
  digestExternalId: z.uuid(),
  subjectType: z.enum(['USER', 'ORGANIZATION']),
  cadence: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'ON_DEMAND']),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
});

export type DigestJobEvent = z.infer<typeof DigestJobEventSchema>;

export function serializeDigestJobEvent(event: DigestJobEvent): string {
  return JSON.stringify(DigestJobEventSchema.parse(event));
}

export function deserializeDigestJobEvent(value: string): DigestJobEvent {
  return DigestJobEventSchema.parse(JSON.parse(value));
}
