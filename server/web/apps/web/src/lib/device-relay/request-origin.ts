import 'server-only';
import { authTrustedOrigins } from '@/lib/auth-origins';
import { appCanonicalOrigin } from '@/lib/seo/site-origin';
import {
  getRequestOriginFromHeaders,
  hasAllowedRequestHost,
} from '@/lib/request-origin';

/** Use the existing allowlisted deployment resolver, rejecting canonical fallback. */
export function isRemoteControlRequestOriginTrusted(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin || origin === 'null') return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  const headers = new Headers(request.headers);
  // Synthetic in-process Requests need the URL's host; real HTTP requests
  // already have Host. Forwarded values still pass the established allowlist.
  if (!headers.has('host')) headers.set('host', new URL(request.url).host);
  const deploymentRequest = { headers };
  if (!hasAllowedRequestHost(deploymentRequest)) return false;
  if (origin !== getRequestOriginFromHeaders(deploymentRequest).origin)
    return false;
  if (origin === appCanonicalOrigin() || authTrustedOrigins().includes(origin))
    return true;
  return (
    process.env.NODE_ENV !== 'production' &&
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  );
}
