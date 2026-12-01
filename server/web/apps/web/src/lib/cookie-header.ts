/**
 * Raw values of every cookie named `name` in a `Cookie` header, in header
 * order. A browser sends one entry per copy when a host-only and a
 * parent-domain cookie share a name. Callers that must accept any valid copy,
 * such as the 2FA proof gate, read through this helper.
 *
 * Values are not URI-decoded: 2FA proofs bind to the raw cookie value.
 */
export function readAllCookieValues(
  cookieHeader: string | null | undefined,
  name: string,
): string[] {
  const values: string[] = [];
  if (!cookieHeader) return values;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf('=');
    if (separator > 0 && trimmed.slice(0, separator) === name) {
      values.push(trimmed.slice(separator + 1));
    }
  }
  return values;
}

/**
 * Raw value of the first cookie named `name` in a `Cookie` header.
 *
 * A browser sends two cookies under one name when a host-only and a
 * parent-domain copy both exist, ordered by path length and then creation
 * time. Better Auth (better-call's `parseCookies`) keeps the first occurrence,
 * while a last-wins map and Next's `request.cookies` keep the last. Code that
 * must pick the same copy Better Auth authenticates with, such as the 2FA gate
 * binding its proof to the session cookie, reads through this helper.
 *
 * The value is not URI-decoded: 2FA proofs bind to the raw cookie value.
 */
export function readFirstCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | undefined {
  return readAllCookieValues(cookieHeader, name)[0];
}
