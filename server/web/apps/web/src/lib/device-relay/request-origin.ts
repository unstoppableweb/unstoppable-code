import 'server-only';
import { authTrustedOrigins } from '@/lib/auth-origins';
import { appCanonicalOrigin } from '@/lib/seo/site-origin';
import {
  getRequestOriginFromHeaders,
  hasAllowedRequestHost,
} from '@/lib/request-origin';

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
