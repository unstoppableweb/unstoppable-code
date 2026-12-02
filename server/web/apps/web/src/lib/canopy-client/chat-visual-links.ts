import { WEB_BRANDS } from '@canopy/brand/web';
import { backendApiBase } from '@/lib/backend-api/base';

/**
 * Where the web app serves the visual frame's shell document, on the page's
 * own origin. Its route sends the visual's policy and none of the page's.
 */
export const CHAT_VISUAL_FRAME_PATH = '/api/v1/chat-visual-frame';

/**
 * The same shell for the shared artifact viewer, served with the `web`
 * network access the viewer builds its documents with.
 */
export const SHARED_ARTIFACT_FRAME_PATH = '/api/v1/shared-artifact-frame';

/**
 * Whether a visual may open `url` in a new tab: http(s) only, never this
 * origin, the backend API's origin, a brand's own host or a URL carrying
 * credentials.
 */
export function isAllowedChatVisualLink(url: string, pageUrl: string): boolean {
  try {
    const target = new URL(url);
    const page = new URL(pageUrl);
    if (target.protocol !== 'http:' && target.protocol !== 'https:')
      return false;
    if (target.origin === page.origin || target.username || target.password)
      return false;
    const apiBase = backendApiBase();
    if (apiBase !== '/api' && target.origin === new URL(apiBase).origin)
      return false;
    return !WEB_BRANDS.some((brand) =>
      brand.web.hostnames.some(
        (host) => host.toLowerCase() === target.hostname.toLowerCase(),
      ),
    );
  } catch {
    return false;
  }
}

/** `example.com.` names the same host as `example.com`. */
function withoutTrailingDots(host: string): string {
  return host.replace(/\.+$/, '');
}

/**
 * A page's site, approximated as the last two labels of its host. A suffix
 * with more labels (`co.uk`) makes it broader, so the check below refuses
 * more, never less. An IP address or a single label is its own site.
 */
function approximateSite(hostname: string): string {
  const host = withoutTrailingDots(hostname.toLowerCase());
  if (host.includes(':') || /^[\d.]+$/.test(host)) return host;
  return host.split('.').slice(-2).join('.');
}

/** The hosts a markdown image may not be on, as sites: this page's, the API's and each brand's. */
function canopySites(pageUrl: string): Set<string> {
  const sites = new Set([approximateSite(new URL(pageUrl).hostname)]);
  const apiBase = backendApiBase();
  if (apiBase !== '/api') sites.add(approximateSite(new URL(apiBase).hostname));
  for (const brand of WEB_BRANDS) {
    for (const host of brand.web.hostnames) sites.add(approximateSite(host));
  }
  return sites;
}

/**
 * Whether a markdown artifact may load `url` as an image. It loads in this
 * page, not a sandbox, so a request to any Canopy host would carry the
 * viewer's cookies: `SameSite=Lax` sends them on a same-site subresource,
 * and the API gateway's session cookie covers the parent domain. So https
 * only, no credentials, and no host on this page's site, the API's site or
 * a brand's site. It checks only the written URL; a redirect back to Canopy
 * is an accepted gap until markdown renders in the sandbox (CAN-8432).
 */
export function isAllowedArtifactImage(url: string, pageUrl: string): boolean {
  if (!isAllowedChatVisualLink(url, pageUrl)) return false;
  try {
    const target = new URL(url);
    if (target.protocol !== 'https:') return false;
    const host = withoutTrailingDots(target.hostname.toLowerCase());
    for (const site of canopySites(pageUrl)) {
      if (host === site || host.endsWith(`.${site}`)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
