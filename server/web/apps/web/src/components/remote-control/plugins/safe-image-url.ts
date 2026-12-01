/**
 * Client-side display policy for portal-supplied image URLs (PR 7 of
 * docs/planning/2026-08-27-portal-plugins-section/design.md).
 *
 * The desktop sanitizer strips credentials/query/fragment from catalog URLs
 * but does not constrain scheme or host, so a stored `logoUrl` could point
 * the portal user's browser at http://, loopback, or private-network
 * endpoints (with ambient cookies) the moment a list renders. Every
 * portal-supplied URL that is browser-loaded as an image must pass this
 * predicate at the render boundary; failures fall back to the generic icon.
 * Plain `<a>` links (user-initiated navigation) are out of scope.
 */

/** Private/reserved IPv4 check over a dotted-quad hostname. */
function isBlockedIpv4(hostname: string): boolean {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return false;
  const octets = hostname.split('.').map(Number);
  const [a, b] = octets as [number, number, number, number];
  if (octets.some((octet) => octet > 255)) return true; // malformed → reject
  if (a === 0) return true; // 0.0.0.0/8 ("this network", incl. 0.0.0.0)
  if (a === 127) return true; // loopback
  if (a === 10) return true; // RFC 1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 169 && b === 254) return true; // link-local
  return false;
}

/**
 * True when `value` is safe to load as an image from the portal user's
 * browser: parses as a URL, is `https:`, and does not target loopback,
 * private, or link-local space. IPv6 literals are rejected wholesale (a
 * strict superset of the ::1 / fc00::/7 / fe80::/10 reject list — public
 * catalogs do not serve logos off bare IPv6 literals, and rejecting them all
 * closes the IPv4-mapped/transition-address corner cases). Single-label
 * hostnames (`localhost`, intranet names without a dot) are rejected too.
 */
export function isSafeExternalImageUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;

  // WHATWG URL lowercases the hostname and normalizes numeric hosts
  // (0x7f000001 → 127.0.0.1); strip one trailing dot so `localhost.` and
  // friends cannot dodge the label checks.
  const hostname = url.hostname.replace(/\.$/, '');
  if (hostname.length === 0) return false;
  if (hostname.startsWith('[')) return false; // IPv6 literal
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return false;
  }
  if (!hostname.includes('.')) return false; // bare/intranet single label
  if (isBlockedIpv4(hostname)) return false;
  return true;
}
