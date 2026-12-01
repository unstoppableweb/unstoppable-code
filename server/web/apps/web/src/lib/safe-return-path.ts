/**
 * The one same-origin return-path rule.
 *
 * Every place that sends a visitor back to a path it received from a URL or a
 * stored flow uses this: the sign-in `callbackURL` (`callback-url.ts`), the
 * account MCP OAuth `returnTo` (`mcp-connections/service.ts`), and the desktop
 * sign-in continuation (`desktop-auth-stash.ts`). Each caller keeps its own
 * fallback; the rule itself lives only here, so the three cannot drift apart
 * again the way the hand-mirrored copies did.
 *
 * Isomorphic on purpose — pure string logic plus the WHATWG `URL` parser, which
 * the proxy, route handlers, and client components all have.
 */

const PARSE_BASE = 'https://return.invalid';

/**
 * C0 controls, DEL, and C1 controls. Browsers silently strip tab, CR, and LF
 * from a URL before following it, so `/\t/evil.example` is navigated as the
 * scheme-relative `//evil.example`; the rest have no business in a path.
 */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Whether `value` is a same-origin path that is safe to redirect to:
 *
 * - exactly one leading `/` (never `//`, which is scheme-relative);
 * - no `\` anywhere, since browsers treat it as `/` in special-scheme URLs;
 * - no control characters;
 * - it parses to the same origin, and so does its normalized form. The second
 *   parse catches dot segments such as `/a/..//evil.example`, which normalize
 *   to the scheme-relative `//evil.example` for any consumer that
 *   re-serializes the pathname.
 */
export function isSafeReturnPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  if (value.includes('\\')) return false;
  if (CONTROL_CHARACTERS.test(value)) return false;
  let parsed: URL;
  try {
    // URL accepts malformed percent escapes; auth callbacks must be decodable.
    decodeURIComponent(value);
    parsed = new URL(value, PARSE_BASE);
  } catch {
    return false;
  }
  if (parsed.origin !== PARSE_BASE) return false;
  const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (normalized.startsWith('//')) return false;
  return new URL(normalized, PARSE_BASE).origin === PARSE_BASE;
}

/**
 * `value` itself when it is a safe return path, otherwise `fallback`.
 *
 * A safe value is returned byte for byte, never normalized: callers compare
 * the result with their input to tell whether it was rewritten.
 */
export function safeReturnPath(
  value: string | null | undefined,
  fallback: string,
): string {
  return isSafeReturnPath(value) ? value : fallback;
}
