import { WEB_BRANDS } from '@canopy/brand/web';
import { backendApiBase } from '@/lib/backend-api/base';

/**
 * Where the web app serves the visual frame's shell document, on the page's
 * own origin. Its route sends the visual's policy and none of the page's.
 */
export const CHAT_VISUAL_FRAME_PATH = '/api/v1/chat-visual-frame';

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
