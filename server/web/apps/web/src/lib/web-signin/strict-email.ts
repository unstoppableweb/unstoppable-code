const STRICT_LOCAL_PART =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const STRICT_DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Apply the deliberately narrow email syntax accepted for OIDC identity keys.
 * The value must already have passed `normalizeEmailAddress`, so uppercase and
 * surrounding whitespace are invalid here rather than normalized a second time.
 */
export function assertStrictSignInEmail(normalized: string): string {
  if (normalized.length === 0 || normalized.length > 254) {
    throw new Error('OIDC sign-in email has an invalid total length');
  }
  if (
    normalized !== normalized.trim() ||
    normalized !== normalized.toLowerCase()
  ) {
    throw new Error('OIDC sign-in email must already be normalized');
  }

  const separator = normalized.indexOf('@');
  if (separator <= 0 || separator !== normalized.lastIndexOf('@')) {
    throw new Error('OIDC sign-in email must contain one separator');
  }

  const local = normalized.slice(0, separator);
  const domain = normalized.slice(separator + 1);
  if (local.length > 64 || !STRICT_LOCAL_PART.test(local)) {
    throw new Error('OIDC sign-in email has an invalid local part');
  }
  if (domain.length === 0 || domain.length > 253) {
    throw new Error('OIDC sign-in email has an invalid domain length');
  }

  const labels = domain.split('.');
  if (
    labels.length < 2 ||
    labels.some((label) => !STRICT_DOMAIN_LABEL.test(label))
  ) {
    throw new Error('OIDC sign-in email has an invalid domain');
  }

  return normalized;
}
