import { WEB_BRANDS } from '@canopy/brand/web';
import { backendApiBase } from '@/lib/backend-api/base';

export const CHAT_VISUAL_FRAME_PATH = '/api/v1/chat-visual-frame';

export const SHARED_ARTIFACT_FRAME_PATH = '/api/v1/shared-artifact-frame';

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

function withoutTrailingDots(host: string): string {
  return host.replace(/\.+$/, '');
}

function approximateSite(hostname: string): string {
  const host = withoutTrailingDots(hostname.toLowerCase());
  if (host.includes(':') || /^[\d.]+$/.test(host)) return host;
  return host.split('.').slice(-2).join('.');
}

function canopySites(pageUrl: string): Set<string> {
  const sites = new Set([approximateSite(new URL(pageUrl).hostname)]);
  const apiBase = backendApiBase();
  if (apiBase !== '/api') sites.add(approximateSite(new URL(apiBase).hostname));
  for (const brand of WEB_BRANDS) {
    for (const host of brand.web.hostnames) sites.add(approximateSite(host));
  }
  return sites;
}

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
