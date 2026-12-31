import 'server-only';
import { z } from 'zod';
import { SharedConnectionWriteListSchema } from '@canopy/protocol/canopy-core';
import {
  createSignedToken,
  verifySignedToken,
  type SignedTokenOptions,
} from '@/lib/email/signed-token';

export const SHARED_CONNECTION_CLAIM_TTL_SECONDS = 7 * 24 * 60 * 60;

const ClaimSchema = z
  .strictObject({
    v: z.literal(1),
    sub: z.number().int().positive(),
    key: z.number().int().positive(),
    org: z.string().min(1).max(128),
    prj: z.string().min(1).max(128),
    chat: z.string().min(1).max(256),
    run: z.enum(['attended', 'scheduled']),
    w: SharedConnectionWriteListSchema.optional(),
    exp: z.number().int(),
  })
  .refine((claim) => claim.run === 'scheduled' || claim.w === undefined, {
    message: 'Only a scheduled run carries a write list.',
  });
export type SharedConnectionClaim = z.output<typeof ClaimSchema>;

const OPTIONS: SignedTokenOptions<SharedConnectionClaim> = {
  context: 'canopy-shared-connection-claim:v1',
  schema: ClaimSchema,
  ttlSeconds: SHARED_CONNECTION_CLAIM_TTL_SECONDS,
  purpose: 'shared connection claims',
};

type Env = Record<string, string | undefined>;

export function signSharedConnectionClaim(
  claim: Omit<SharedConnectionClaim, 'v' | 'exp'>,
  env: Env = process.env,
  now: Date = new Date(),
): { readonly token: string; readonly expiresAt: Date } {
  const token = createSignedToken(OPTIONS, { ...claim, v: 1 }, env, now);
  return {
    token,
    expiresAt: new Date(
      now.getTime() + SHARED_CONNECTION_CLAIM_TTL_SECONDS * 1000,
    ),
  };
}

export function verifySharedConnectionClaim(
  token: string,
  env: Env = process.env,
  now: Date = new Date(),
): SharedConnectionClaim | null {
  if (token.length === 0 || token.length > 4096) return null;
  return verifySignedToken(OPTIONS, token, env, now);
}
