import {
  canonicalizeEmail,
  isGoogleMailboxDomain,
} from '@/lib/email-canonical';
import { normalizeEmailAddress } from '@/lib/email-validation';

export type EmailResolutionMode = 'sign-up' | 'sign-in' | 'link';

export interface EmailIdentityRow {
  id: number;
  email: string;
}

const identitySelect = { id: true, email: true } as const;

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
  email: string;
  canonical: string;
  matched: EmailIdentityRow | null;
}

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
  const match =
    options.mode === 'sign-up' ? rows[0] : rows.length === 1 ? rows[0] : null;
  return match ? { email: match.email, canonical, matched: match } : unmatched;
}

export async function resolveOAuthLinkEmail(
  client: EmailIdentityClient,
  email: string,
): Promise<string> {
  return (
    (await resolveAuthEmail(client, email, { mode: 'link' }))?.email ?? email
  );
}
