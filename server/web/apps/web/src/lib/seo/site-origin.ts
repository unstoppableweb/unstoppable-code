const LOCAL_DEV_ORIGIN = 'http://localhost:3000';

function originOf(configured: string | undefined): string | null {
  if (!configured) {
    return null;
  }
  try {
    const url = new URL(configured);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    return url.origin === 'null' ? null : url.origin;
  } catch {
    return null;
  }
}

export function siteCanonicalOrigin(): string {
  return (
    originOf(process.env.CANOPY_WEB_BLOG_CANONICAL_ORIGIN) ??
    originOf(process.env.BETTER_AUTH_URL) ??
    LOCAL_DEV_ORIGIN
  );
}

export type CanonicalScope = 'marketing' | 'app';

export function appCanonicalOrigin(): string {
  return originOf(process.env.BETTER_AUTH_URL) ?? LOCAL_DEV_ORIGIN;
}

function canonicalUrl(path: string, origin: string): string {
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    /[\\\u0000-\u0020]/.test(path)
  ) {
    throw new Error('Expected a site-relative canonical path');
  }
  const url = new URL(path, origin);
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}

export function siteCanonicalUrl(path: string): string {
  return canonicalUrl(path, siteCanonicalOrigin());
}

export function appCanonicalUrl(path: string, origin?: URL): string {
  return canonicalUrl(path, origin?.origin ?? appCanonicalOrigin());
}
