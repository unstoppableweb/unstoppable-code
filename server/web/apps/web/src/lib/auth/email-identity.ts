import {
  canonicalizeEmail,
  isGoogleMailboxDomain,
} from '@/lib/email-canonical';
import { normalizeEmailAddress } from '@/lib/email-validation';

/**
 * `sign-up` and `sign-in` cover the credential and email-OTP paths; `link`
 * covers OAuth first registration, where a provider's say-so grants access, so
 * canonical matching applies only to Google-hosted mailboxes.
 */
export type EmailResolutionMode = 'sign-up' | 'sign-in' | 'link';

export interface EmailIdentityRow {
  id: number;
  email: string;
}

const identitySelect = { id: true, email: true } as const;

/** Structural so callers can pass the Prisma client or a transaction client. */
export interface EmailIdentityClient {
  user: {
    findUnique(args: {
      where: { email: string };
      select: typeof identitySelect;
    }): PromiseLike<EmailIdentityRow | null>;
    findMany(args: {
      where: {
        canonicalEmail: string;
        isAnonymous: false;
        isServiceAccount: false;
      };
      orderBy: { id: 'asc' };
      select: typeof identitySelect;
      take: number;
    }): PromiseLike<EmailIdentityRow[]>;
  };
}

export interface ResolvedAuthEmail {
  /** Address to use downstream: the matched row's stored email, or the typed one. */
  email: string;
  /** Throttle and lock key shared by every alias of one mailbox. */
  canonical: string;
  /** Row selected by exact or canonical match. */
  matched: EmailIdentityRow | null;
}

/**
 * Exact match first, so legacy alias accounts keep signing in; then a canonical
 * match against `users.canonical_email`. Rows are never rewritten or merged.
 * Idempotent: a returned stored email exact-matches itself, and every returned
 * email shares the typed input's canonical value.
 */
export async function resolveAuthEmail(
  client: EmailIdentityClient,
  raw: unknown,
  options: { mode: EmailResolutionMode },
): Promise<ResolvedAuthEmail | null> {
  const typed = normalizeEmailAddress(raw);
  const canonical = canonicalizeEmail(raw);
  if (!typed || !canonical) return null;
  const exact = await client.user.findUnique({
    where: { email: typed },
    select: identitySelect,
  });
  if (exact) return { email: exact.email, canonical, matched: exact };
  const unmatched = { email: typed, canonical, matched: null };
  if (options.mode === 'link' && !isGoogleMailboxDomain(typed))
    return unmatched;
  // Rows whose canonical_email is still NULL (pre-backfill) never match here.
  const rows = await client.user.findMany({
    where: {
      canonicalEmail: canonical,
      isAnonymous: false,
      isServiceAccount: false,
    },
    orderBy: { id: 'asc' },
    select: identitySelect,
    take: 2,
  });
  // Sign-up only yields the masked response and a notice to the stored
  // address, so the lowest id is safe even when legacy rows collide.
  const match =
    options.mode === 'sign-up' ? rows[0] : rows.length === 1 ? rows[0] : null;
  return match ? { email: match.email, canonical, matched: match } : unmatched;
}

/**
 * OAuth first registration and linking: a Google-hosted alias of an existing
 * account resolves to its stored address so Better Auth links by exact email;
 * every other provider value passes through unchanged.
 */
export async function resolveOAuthLinkEmail(
  client: EmailIdentityClient,
  email: string,
): Promise<string> {
  return (
    (await resolveAuthEmail(client, email, { mode: 'link' }))?.email ?? email
  );
}
