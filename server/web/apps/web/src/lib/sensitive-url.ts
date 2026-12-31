import { REMOTE_CONTROL_PAIRING_PATH } from '@canopy/protocol/remote-control/pairing-link';
import { CALLBACK_URL_PARAM } from './callback-url';
import { isCapabilityPathname } from './capability-paths';

export { redactCapabilityPathname } from './capability-paths';

const DESKTOP_AUTH_PATH = '/desktop-auth';

const SECRET_QUERY_PARAMS: ReadonlyMap<string, readonly string[]> = new Map([
  ['/digests/unsubscribe', ['token']],
  ['/installed-updates/unsubscribe', ['token']],
  ['/account/external-agents/consent', ['state', 'code_challenge']],
  ['/slack/connect', ['intent']],
  ['/account/integrations', ['intent']],
  ['/login', ['state']],
]);

const API_SECRET_QUERY_PARAMS: readonly string[] = [
  'code',
  'state',
  'code_challenge',
  'token',
];

const SIGNED_URL_QUERY_PARAMS: readonly string[] = [
  'x-amz-signature',
  'x-goog-signature',
];

const MAX_CALLBACK_HOPS = 5;

function hasQueryParam(url: URL, names: readonly string[]): boolean {
  return [...url.searchParams.keys()].some((key) =>
    names.includes(key.toLowerCase()),
  );
}

function hasOwnSecret(url: URL): boolean {
  const pathname = url.pathname.replace(/\/+$/, '');
  return (
    pathname === DESKTOP_AUTH_PATH ||
    (pathname === REMOTE_CONTROL_PAIRING_PATH && url.hash !== '') ||
    hasQueryParam(url, SIGNED_URL_QUERY_PARAMS) ||
    hasQueryParam(
      url,
      pathname.startsWith('/api/')
        ? API_SECRET_QUERY_PARAMS
        : (SECRET_QUERY_PARAMS.get(pathname) ?? []),
    )
  );
}

export function isSensitiveUrl(url: URL): boolean {
  if (hasOwnSecret(url)) return true;
  let current = url;
  for (let hop = 0; hop < MAX_CALLBACK_HOPS; hop += 1) {
    const callback = current.searchParams.get(CALLBACK_URL_PARAM);
    if (!callback) return false;
    try {
      current = new URL(callback, url.origin);
    } catch {
      return true;
    }
    if (isCapabilityPathname(current.pathname) || hasOwnSecret(current)) {
      return true;
    }
  }
  return true;
}

export function isSecretUrl(url: URL): boolean {
  return isCapabilityPathname(url.pathname) || isSensitiveUrl(url);
}
