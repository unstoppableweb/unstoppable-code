import { z } from 'zod';
import {
  createSignedToken,
  verifySignedToken,
  type SignedTokenOptions,
} from '@/lib/email/signed-token';

const PayloadSchema = z.object({
  subjectType: z.enum(['USER', 'ORGANIZATION']),
  subjectExternalId: z.uuid(),
  cadence: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
  exp: z.int().positive(),
});
export type DigestUnsubscribePayload = z.infer<typeof PayloadSchema>;

export type DigestUnsubscribeSubject = Omit<DigestUnsubscribePayload, 'exp'>;

export const DIGEST_UNSUBSCRIBE_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

const SIGNING_CONTEXT = 'digest-unsubscribe:v1';

const TOKEN_OPTIONS: SignedTokenOptions<DigestUnsubscribePayload> = {
  context: SIGNING_CONTEXT,
  schema: PayloadSchema,
  ttlSeconds: DIGEST_UNSUBSCRIBE_TOKEN_TTL_SECONDS,
  purpose: 'digest unsubscribe links',
};

export function createDigestUnsubscribeToken(
  subject: DigestUnsubscribeSubject,
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): string {
  return createSignedToken(TOKEN_OPTIONS, subject, env, now);
}

export function verifyDigestUnsubscribeToken(
  token: string,
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): DigestUnsubscribePayload | null {
  return verifySignedToken(TOKEN_OPTIONS, token, env, now);
}
