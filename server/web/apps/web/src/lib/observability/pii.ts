// ---------------------------------------------------------------------------
// PII masking helpers for log breadcrumbs (generic; reusable).
//
// Emails are the only PII the billing surface ever needs to correlate on, and
// only in masked form. `maskEmail` preserves the first character of the local
// part and the full domain (`ada@example.com` → `a***@example.com`) so an
// operator can eyeball-match a report without the address ever being logged in
// full. Everything else correlates on uuids (see the plan's PII section).
// ---------------------------------------------------------------------------

/**
 * Mask an email for logging: keep the first local-part character and the domain,
 * replace the rest of the local part with `***` (`ada@example.com` →
 * `a***@example.com`). A value without a single `@` (not a real address) is
 * fully masked to `***`; an empty local part keeps the leading `***`.
 */
export function maskEmail(email: string): string {
  const atIndex = email.indexOf('@');
  if (atIndex < 0) {
    return '***';
  }
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex);
  const firstChar = local.slice(0, 1);
  return `${firstChar}***${domain}`;
}
