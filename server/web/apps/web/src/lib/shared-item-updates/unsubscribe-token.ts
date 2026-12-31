import { z } from 'zod';
import {
  createSignedToken,
  verifySignedToken,
  type SignedTokenOptions,
} from '@/lib/email/signed-token';

const PayloadSchema = z
  .strictObject({
    userExternalId: z.uuid(),
    scope: z.enum(['item', 'all']),
    subscriptionExternalId: z.uuid().optional(),
    exp: z.int().positive(),
  })
  .refine(
    (payload) =>
      payload.scope === 'all' || payload.subscriptionExternalId !== undefined,
    { message: 'Item tokens name a subscription' },
  );

export type SharedItemUnsubscribePayload = z.infer<typeof PayloadSchema>;

export type SharedItemUnsubscribeScope = SharedItemUnsubscribePayload['scope'];

export type SharedItemUnsubscribeClaims = Omit<
  SharedItemUnsubscribePayload,
  'exp'
>;

export const SHARED_ITEM_UNSUBSCRIBE_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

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
