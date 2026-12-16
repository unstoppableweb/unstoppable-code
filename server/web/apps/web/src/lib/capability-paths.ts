// The one list of routes whose path carries a secret that opens a share or an
// invite. Client telemetry reads it through `sensitive-url.ts`, and the hosted
// server's trace redaction (docker/trace-redaction.hosted.mjs) reads it too.
//
// IMPORTANT: the server image copies this file and plain Node loads it, so it
// must import nothing and use only syntax Node can strip.

const SECRET = '{secret}';
const ANY = '{any}';
const REDACTED_CAPABILITY = '[redacted]';

const CAPABILITY_ROUTES: readonly (readonly string[])[] = [
  `share/digests/${SECRET}`,
  `share/view/${SECRET}`,
  `api/v1/shared-container-links/${SECRET}`,
  `invite/${SECRET}`,
  // A public Bot's link id is its whole link (CAN-9780), a member's link is the
  // Bot's id (CAN-9526), and its API routes carry those ids.
  // Bot pages moved in CAN-10095; old links still arrive before the redirect.
  `portal/bots/${SECRET}`,
  `portal/plugins/bots/${SECRET}`,
  `api/v1/${ANY}/public-shares/bots/${SECRET}`,
  `api/v1/bots/${SECRET}`,
  `api/account/bots/shared/${SECRET}`,
  // So is an "Anyone with the link" artifact's.
  `share/artifacts/${SECRET}`,
  `api/v1/shared-artifacts/${SECRET}/content`,
  `api/v1/shared-artifacts/${SECRET}/poster`,
  // A Bot's webhook URL carries its token (CAN-10218).
  `api/v1/webhook/bots/${SECRET}`,
].map((route) => route.split('/'));

/** Fixed route names that sit where a secret does: `/api/v1/bots/keyed`. */
const FIXED_NAMES: ReadonlySet<string> = new Set(['keyed']);

/**
 * The index of the secret segment of a capability route whose first segment is
 * `segments[start]`, or null. More segments may follow the route.
 */
export function capabilitySegmentIndex(
  segments: readonly string[],
  start: number,
): number | null {
  for (const route of CAPABILITY_ROUTES) {
    const matches = route.every((name, offset) => {
      const segment = segments[start + offset];
      if (!segment) return false;
      if (name === SECRET) return !FIXED_NAMES.has(segment);
      return name === ANY || name === segment;
    });
    if (matches) return start + route.indexOf(SECRET);
  }
  return null;
}

/**
 * Replace known bearer credentials embedded in path segments.
 *
 * GTM remains resident on these routes under the accepted organization policy,
 * but Canopy does not actively copy a redeemable credential into its own
 * `canopy_page_path` field. Keep the list narrow: ordinary public share ids and
 * authenticated resource ids are useful path dimensions, not capabilities. An
 * id belongs on it when the id is the whole link, so whoever holds it can open
 * the share.
 */
export function redactCapabilityPathname(pathname: string): string {
  const segments = pathname.split('/');
  const index = capabilitySegmentIndex(segments, 1);
  if (index === null) return pathname;
  segments[index] = REDACTED_CAPABILITY;
  return segments.join('/');
}

/** True when the pathname is one of the capability routes above. */
export function isCapabilityPathname(pathname: string): boolean {
  return capabilitySegmentIndex(pathname.split('/'), 1) !== null;
}
