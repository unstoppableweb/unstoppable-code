import { SERVICE_ACCOUNT_EMAIL_DOMAIN } from '@/lib/admin/service-accounts-service';
import { normalizeEmailAddress } from '@/lib/email-validation';
import { GUEST_EMAIL_DOMAIN } from '@/lib/guest-user-constants';

/**
 * Canonical mailbox identity for sign-up, sign-in and throttle keys. `User.email`
 * keeps the address the user typed; this form only selects which stored row an
 * address belongs to.
 *
 * The SQL function `users_canonical_email(text)` in
 * `prisma/migrations/20261106140000_add_users_canonical_email` is this
 * function's twin and fills `users.canonical_email`. Both must change together:
 * a new exempt domain or rule needs a new migration that runs
 * `CREATE OR REPLACE FUNCTION` and a backfill of affected rows.
 */

/** Domains whose local parts are structural (`guest+<uuid>`, `<id>+<login>`). */
export const EMAIL_CANONICAL_EXEMPT_DOMAINS: ReadonlySet<string> = new Set([
  GUEST_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  'users.noreply.github.com',
  'privaterelay.appleid.com',
]);

/** Google treats dots and plus tags in these domains as one mailbox. */
export const EMAIL_GOOGLE_MAILBOX_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
]);

function splitAddress(email: string): { local: string; domain: string } {
  const at = email.indexOf('@');
  return { local: email.slice(0, at), domain: email.slice(at + 1) };
}

/** Returns `null` only when `normalizeEmailAddress` rejects the input. */
export function canonicalizeEmail(raw: unknown): string | null {
  const normalized = normalizeEmailAddress(raw);
  if (!normalized) return null;
  const { local, domain } = splitAddress(normalized);
  if (EMAIL_CANONICAL_EXEMPT_DOMAINS.has(domain)) return normalized;
  // `+tag@x.com` keeps its full local part rather than collapsing to `@x.com`.
  const plus = local.indexOf('+');
  const mailbox = plus > 0 ? local.slice(0, plus) : local;
  if (!EMAIL_GOOGLE_MAILBOX_DOMAINS.has(domain)) return `${mailbox}@${domain}`;
  return `${mailbox.replaceAll('.', '') || mailbox}@gmail.com`;
}

export function isGoogleMailboxDomain(email: string): boolean {
  return EMAIL_GOOGLE_MAILBOX_DOMAINS.has(splitAddress(email).domain);
}
