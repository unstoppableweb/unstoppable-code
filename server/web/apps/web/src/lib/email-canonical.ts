import { SERVICE_ACCOUNT_EMAIL_DOMAIN } from '@/lib/admin/service-accounts-service';
import { normalizeEmailAddress } from '@/lib/email-validation';
import { GUEST_EMAIL_DOMAIN } from '@/lib/guest-user-constants';

export const EMAIL_CANONICAL_EXEMPT_DOMAINS: ReadonlySet<string> = new Set([
  GUEST_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  'users.noreply.github.com',
  'privaterelay.appleid.com',
]);

export const EMAIL_GOOGLE_MAILBOX_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
]);

function splitAddress(email: string): { local: string; domain: string } {
  const at = email.indexOf('@');
  return { local: email.slice(0, at), domain: email.slice(at + 1) };
}

export function canonicalizeEmail(raw: unknown): string | null {
  const normalized = normalizeEmailAddress(raw);
  if (!normalized) return null;
  const { local, domain } = splitAddress(normalized);
  if (EMAIL_CANONICAL_EXEMPT_DOMAINS.has(domain)) return normalized;
  const plus = local.indexOf('+');
  const mailbox = plus > 0 ? local.slice(0, plus) : local;
  if (!EMAIL_GOOGLE_MAILBOX_DOMAINS.has(domain)) return `${mailbox}@${domain}`;
  return `${mailbox.replaceAll('.', '') || mailbox}@gmail.com`;
}

export function isGoogleMailboxDomain(email: string): boolean {
  return EMAIL_GOOGLE_MAILBOX_DOMAINS.has(splitAddress(email).domain);
}
