import { z } from 'zod';
import {
  createSignedToken,
  verifySignedToken,
  type SignedTokenOptions,
} from '@/lib/email/signed-token';

/**
 * Signed payload. `exp` is required, and that is the point.
 *
 * Without it the token was a function of `(subjectType, subjectExternalId,
 * cadence)` alone — byte-identical in every digest that subject would ever
 * receive, and valid forever. Redemption is an unauthenticated `POST
 * /digests/unsubscribe` that mutates the ORGANIZATION-wide preference with no
 * role check, so a forwarded message, a shared inbox, a mail archive, or an
 * admin who has since been demoted all retained standing authority to disable
 * the org's digests. The only revocation lever was rotating
 * `BETTER_AUTH_SECRET`, which signs out every user in the product.
 *
 * `exp` bounds that authority and makes each email's token distinct.
 */
const PayloadSchema = z.object({
  subjectType: z.enum(['USER', 'ORGANIZATION']),
  subjectExternalId: z.uuid(),
  cadence: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
  /** Expiry, epoch SECONDS. */
  exp: z.int().positive(),
});
export type DigestUnsubscribePayload = z.infer<typeof PayloadSchema>;

/** Input shape at mint time — `exp` is derived, not supplied by the caller. */
export type DigestUnsubscribeSubject = Omit<DigestUnsubscribePayload, 'exp'>;

/**
 * How long a minted token stays redeemable.
 *
 * Long enough that someone acting on an email weeks later is not stranded
 * (the alternative failure is a dead unsubscribe link, which is both a bad
 * experience and, for bulk mail, a compliance problem), short enough that a
 * leaked or stale link is not a permanent capability.
 */
export const DIGEST_UNSUBSCRIBE_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * Domain separation prefix.
 *
 * These tokens are HMAC-SHA256 over base64url with the same key material as the
 * two-factor proof cookie, so without a context prefix the two constructions
 * are byte-identical and only their payload schemas keep them apart. That is an
 * accident away from a cross-protocol confusion: any future payload that
 * satisfies both schemas would be a valid token in both systems. One constant
 * removes the whole class.
 *
 * Bumping the version invalidates outstanding tokens by design.
 */
const SIGNING_CONTEXT = 'digest-unsubscribe:v1';

/**
 * The shared construction (`lib/email/signed-token.ts`) verifies against every
 * `BETTER_AUTH_SECRETS` key, so a 90-day token survives a key rotation.
 */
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

/**
 * A token minted before `exp` existed fails the payload schema and is rejected
 * rather than grandfathered: the feature ships behind a flag that is off in
 * production, so there is no live token to preserve, and failing closed is the
 * correct direction for a credential this durable.
 */
export function verifyDigestUnsubscribeToken(
  token: string,
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): DigestUnsubscribePayload | null {
  return verifySignedToken(TOKEN_OPTIONS, token, env, now);
}
