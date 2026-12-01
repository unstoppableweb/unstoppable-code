import { BETTER_AUTH_COOKIES, CHAT_PAGE } from '@/lib/account-api-contracts';
import {
  PUBLIC_BLOG_PATTERN,
  PUBLIC_EXACT_PATHS,
  PUBLIC_INVITE_LANDER_PATTERN,
  PUBLIC_SHARE_LANDER_PATTERN,
  PUBLIC_SHARED_ARTIFACT_SITE_PAGE_PATTERN,
  PUBLIC_SMART_LINK_PATTERN,
  PUBLIC_SUPPORT_PATTERN,
  isPublicMarketplacePath,
} from './public-routes';

/** Exactly the proxy's admission policy; downstream services still authorize reads. */
export function classifyProxyRoute(
  pathname: string,
  hasSession: boolean,
  hasTemporaryTwoFactor: boolean,
): { path: string; willPassAuth: boolean; canCaptureWithoutAuth: boolean } {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const publicPage =
    path === '/login' ||
    path === CHAT_PAGE ||
    PUBLIC_EXACT_PATHS.has(path) ||
    PUBLIC_INVITE_LANDER_PATTERN.test(path) ||
    PUBLIC_SHARE_LANDER_PATTERN.test(path) ||
    PUBLIC_SHARED_ARTIFACT_SITE_PAGE_PATTERN.test(path) ||
    PUBLIC_BLOG_PATTERN.test(path) ||
    PUBLIC_SUPPORT_PATTERN.test(path) ||
    PUBLIC_SMART_LINK_PATTERN.test(path) ||
    isPublicMarketplacePath(path) ||
    /^\/profile\/[^/]+(\/opengraph-image|\/badge\.svg|\/artifacts\/[^/]+)?$/.test(
      path,
    );
  return {
    path,
    // Proxy admission cannot validate sessions, guest availability, account
    // status or 2FA. Keep downstream-gated and canonical redirect routes on
    // legacy capture until an authoritative render decision is available.
    canCaptureWithoutAuth:
      publicPage &&
      ![CHAT_PAGE, '/login', '/blog/page/1'].includes(path) &&
      path !== '/portal' &&
      !path.startsWith('/portal/'),
    willPassAuth:
      publicPage ||
      hasSession ||
      path === '/auth-complete' ||
      (path === '/two-factor' && hasTemporaryTwoFactor),
  };
}

export function hasProxySession(cookies: {
  get(name: string): unknown;
}): boolean {
  return Boolean(
    cookies.get(BETTER_AUTH_COOKIES.sessionToken) ||
    cookies.get(BETTER_AUTH_COOKIES.sessionTokenSecure),
  );
}

/** Excludes handlers and metadata even when Accept is absent or claims HTML. */
export function isPageDocumentRequest(
  method: string,
  pathname: string,
  headers: Headers,
): boolean {
  if (
    method !== 'GET' ||
    headers.has('rsc') ||
    headers.has('next-action') ||
    headers.has('next-router-prefetch') ||
    (headers.get('purpose') ?? '').includes('prefetch') ||
    (headers.get('sec-purpose') ?? '').includes('prefetch')
  )
    return false;
  const path = pathname.replace(/\/+$/, '') || '/';
  if (
    /^\/(api|_next|\.well-known|brand|landing|store-badges)(\/|$)/.test(path) ||
    /^\/go(\/|$)/.test(path) ||
    [
      '/auth-complete',
      '/desktop-auth/recovery',
      '/digests/unsubscribe',
      '/installed-updates/unsubscribe',
      '/blog/rss.xml',
    ].includes(path) ||
    /^\/invite\/[^/]+\/accept$/.test(path) ||
    /\/(?:opengraph-image|twitter-image|icon|apple-icon)(?:\.[^/]+)?$/.test(
      path,
    ) ||
    /\.[^/]+$/.test(path)
  )
    return false;
  const destination = headers.get('sec-fetch-dest');
  if (destination && destination !== 'document') return false;
  const accept = headers.get('accept');
  return !accept || accept.includes('text/html') || accept === '*/*';
}
