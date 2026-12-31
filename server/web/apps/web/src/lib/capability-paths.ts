const SECRET = '{secret}';
const ANY = '{any}';
const REDACTED_CAPABILITY = '[redacted]';

const CAPABILITY_ROUTES: readonly (readonly string[])[] = [
  `share/digests/${SECRET}`,
  `share/view/${SECRET}`,
  `api/v1/shared-container-links/${SECRET}`,
  `invite/${SECRET}`,
  `portal/bots/${SECRET}`,
  `portal/plugins/bots/${SECRET}`,
  `api/v1/${ANY}/public-shares/bots/${SECRET}`,
  `api/v1/bots/${SECRET}`,
  `api/account/bots/shared/${SECRET}`,
  `share/artifacts/${SECRET}`,
  `api/v1/shared-artifacts/${SECRET}/content`,
  `api/v1/shared-artifacts/${SECRET}/poster`,
  `api/v1/mobile-artifacts/${SECRET}`,
  `api/v1/webhook/bots/${SECRET}`,
].map((route) => route.split('/'));

const FIXED_NAMES: ReadonlySet<string> = new Set(['availability', 'keyed']);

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

export function redactCapabilityPathname(pathname: string): string {
  const segments = pathname.split('/');
  const index = capabilitySegmentIndex(segments, 1);
  if (index === null) return pathname;
  segments[index] = REDACTED_CAPABILITY;
  return segments.join('/');
}

export function isCapabilityPathname(pathname: string): boolean {
  return capabilitySegmentIndex(pathname.split('/'), 1) !== null;
}
