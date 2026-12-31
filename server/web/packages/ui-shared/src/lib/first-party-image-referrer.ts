export type ImageReferrerPolicy = 'origin' | 'no-referrer';

const CATALOG_PLUGIN_LOGO_PATH =
  /^\/(?:api|agent)\/v1\/marketplace\/plugins\/[^/]+\/[^/]+\/logo$/;

const RELATIVE_BASE = 'http://relative.invalid';

export function imageReferrerPolicyFor(
  src: string | undefined,
): ImageReferrerPolicy {
  if (!src) return 'no-referrer';
  let url: URL;
  try {
    url = new URL(src, RELATIVE_BASE);
  } catch {
    return 'no-referrer';
  }
  if (url.origin === RELATIVE_BASE) return 'origin';
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'no-referrer';
  }
  return CATALOG_PLUGIN_LOGO_PATH.test(url.pathname) ? 'origin' : 'no-referrer';
}
