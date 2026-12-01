import 'server-only';
import { z } from 'zod';
import { SharedConnectionWriteListSchema } from '@canopy/protocol/canopy-core';
import {
  createSignedToken,
  verifySignedToken,
  type SignedTokenOptions,
} from '@/lib/email/signed-token';

// ---------------------------------------------------------------------------
// The claim a chat sends with every call to a shared connection (CAN-6243;
// spec NFR-2). The web core signs it after checking that the person may use
// the project's shared connections; the proxy verifies it and re-checks
// everything else live. It proves who asked, with which key, for which
// organization project and chat. It never widens what is allowed: bindings,
// grants and tool limits are read from the database on every call, so a
// change applies at once without short lifetimes. A scheduled run's claim
// (CAN-6252) also carries the writes its automation was allowed, which only
// narrows it further: no one is present to answer for any other write.
//
// Signed with the web's rotating signing secrets under its own context, so a
// token minted for another purpose never passes as a claim.
// ---------------------------------------------------------------------------

/** Long enough for a long chat; every revocation is checked live anyway. */
export const SHARED_CONNECTION_CLAIM_TTL_SECONDS = 7 * 24 * 60 * 60;

const ClaimSchema = z
  .strictObject({
    v: z.literal(1),
    /** The person's internal user id. */
    sub: z.number().int().positive(),
    /** The API key the claim was issued to; only it may present the claim. */
    key: z.number().int().positive(),
    /** The organization's external id. */
    org: z.string().min(1).max(128),
    /** The organization project (`TrackedWorkspace`) external id. */
    prj: z.string().min(1).max(128),
    /** The chat it was issued for. */
    chat: z.string().min(1).max(256),
    /**
     * Who is present: a person in an attended chat, or no one in a scheduled
     * run, which may only call read-only tools and the writes in `w`.
     */
    run: z.enum(['attended', 'scheduled']),
    /** A scheduled run's allowed writes; absent for an attended chat. */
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

/** The claim, or null for a forged, malformed or expired one. */
export function verifySharedConnectionClaim(
  token: string,
  env: Env = process.env,
  now: Date = new Date(),
): SharedConnectionClaim | null {
  if (token.length === 0 || token.length > 4096) return null;
  return verifySignedToken(OPTIONS, token, env, now);
}
