/** Upper bound shared by the email-binding and member-lookup call sites. */
export const MAX_EMAIL_LENGTH = 256;

/**
 * Normalize and validate an email used as an identity / binding key (invite
 * binding, existing-member lookup). This is intentionally not a full RFC 5322
 * parser — it trims, lowercases, bounds the length, and requires a single `@`
 * with a non-empty local part and a non-empty domain. Returns `null` when the
 * value is not a usable address so callers can map it onto their own domain
 * error.
 *
 * Lowercasing on the way in keeps the stored value consistent with the
 * case-insensitive comparison performed at invite redemption.
 */
export function normalizeEmailAddress(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > MAX_EMAIL_LENGTH) {
    return null;
  }
  const at = trimmed.indexOf('@');
  // Exactly one '@', a non-empty local part, and a non-empty domain.
  if (at <= 0 || at !== trimmed.lastIndexOf('@') || at === trimmed.length - 1) {
    return null;
  }
  return trimmed;
}
