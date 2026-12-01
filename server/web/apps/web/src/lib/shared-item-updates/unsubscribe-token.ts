import { z } from 'zod';
import {
  createSignedToken,
  verifySignedToken,
  type SignedTokenOptions,
} from '@/lib/email/signed-token';

/**
 * Unsubscribe capability carried by every shared item update email.
 *
 * Minted per recipient, so the token names exactly one user. An `item` token
 * also names one of that user's subscriptions. Both ids sit inside the signed
 * body, and redemption mutes only a subscription whose owner matches
 * `userExternalId`, so a token can never mute another user's subscription.
 *
 * `exp` bounds the window in which a forwarded or archived email can still
 * change the recipient's preferences.
 */
const PayloadSchema = z
  .strictObject({
    userExternalId: z.uuid(),
    scope: z.enum(['item', 'all']),
    subscriptionExternalId: z.uuid().optional(),
    /** Expiry, epoch SECONDS. */
    exp: z.int().positive(),
  })
  .refine(
    (payload) =>
      payload.scope === 'all' || payload.subscriptionExternalId !== undefined,
    { message: 'Item tokens name a subscription' },
  );

export type SharedItemUnsubscribePayload = z.infer<typeof PayloadSchema>;

export type SharedItemUnsubscribeScope = SharedItemUnsubscribePayload['scope'];

/** Input at mint time. `exp` is derived, never supplied by the caller. */
export type SharedItemUnsubscribeClaims = Omit<
  SharedItemUnsubscribePayload,
  'exp'
>;

/** Same window as digest unsubscribe links. */
export const SHARED_ITEM_UNSUBSCRIBE_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Domain separation from digest tokens and the two-factor proof cookie. */
const SIGNING_CONTEXT = 'shared-item-update-unsubscribe:v1';

const TOKEN_OPTIONS: SignedTokenOptions<SharedItemUnsubscribePayload> = {
  context: SIGNING_CONTEXT,
  schema: PayloadSchema,
  ttlSeconds: SHARED_ITEM_UNSUBSCRIBE_TOKEN_TTL_SECONDS,
  purpose: 'update email unsubscribe links',
};

export function createSharedItemUnsubscribeToken(
  claims: SharedItemUnsubscribeClaims,
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): string {
  return createSignedToken(TOKEN_OPTIONS, claims, env, now);
}

export function verifySharedItemUnsubscribeToken(
  token: string,
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): SharedItemUnsubscribePayload | null {
  return verifySignedToken(TOKEN_OPTIONS, token, env, now);
}
