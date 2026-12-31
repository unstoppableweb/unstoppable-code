import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { sanitizeCallbackURL } from '@/lib/callback-url';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
} from '@/lib/account/auth-gate-service';
import { getRawRequestHostFromHeaders } from '@/lib/request-origin';
import { resolveWebSignInUiConfig } from '@/lib/web-signin/config';
import {
  buildSsoFailureUrl,
  isAutomaticSsoEntry,
} from '@/lib/web-signin/entry-policy';

const DESKTOP_AUTH_PATH = '/desktop-auth';
const DESKTOP_AUTH_QUERY_PARAMS = [
  'state',
  'code_challenge',
  'code_challenge_method',
  'redirect_uri',
  'client_name',
  'client_device_id',
  'client_version',
  'client_hostname',
  'guest_link_ticket',
] as const;

const DEFAULT_LANDING_PATHS: ReadonlySet<string> = new Set(['/', '/pending']);

function resolveCallbackURL(searchParams: URLSearchParams): string {
  const callbackURL = sanitizeCallbackURL(searchParams.get('callbackURL'));
  const callback = new URL(callbackURL, 'http://localhost');
  if (callback.pathname !== DESKTOP_AUTH_PATH) {
    return callbackURL;
  }

  let recovered = false;
  for (const key of DESKTOP_AUTH_QUERY_PARAMS) {
    if (callback.searchParams.has(key)) {
      continue;
    }
    const value = searchParams.get(key);
    if (value === null) {
      continue;
    }
    callback.searchParams.set(key, value);
    recovered = true;
  }

  return recovered
    ? `${callback.pathname}${callback.search}${callback.hash}`
    : callbackURL;
}

function buildLoginUrl(baseUrl: URL, callbackURL: string): string {
  const loginUrl = new URL('/login', baseUrl);
  loginUrl.searchParams.set('callbackURL', callbackURL);
  return `${loginUrl.pathname}${loginUrl.search}`;
}

export async function resolveAuthCompleteRedirect(
  request: Request,
): Promise<string> {
  const url = new URL(request.url);
  const callbackURL = resolveCallbackURL(url.searchParams);
  const user = await getFreshSessionUser(request);
  const automaticEntry = isAutomaticSsoEntry({
    requestHost: getRawRequestHostFromHeaders(request),
    mode: resolveWebSignInUiConfig().mode,
  });

  if (!user || (automaticEntry && user.isAnonymous)) {
    return automaticEntry
      ? buildSsoFailureUrl(callbackURL)
      : buildLoginUrl(url, callbackURL);
  }

  if (automaticEntry && user.status === 'INACTIVE') {
    return buildLoginUrl(url, callbackURL);
  }

  if (
    user.status === 'ACTIVE' &&
    !hasSatisfiedTwoFactorGate({ requestOrHeaders: request, user })
  ) {
    const twoFactorUrl = new URL('/two-factor', url);
    twoFactorUrl.searchParams.set('callbackURL', callbackURL);
    return `${twoFactorUrl.pathname}${twoFactorUrl.search}`;
  }

  if (user.status === 'ACTIVE' && DEFAULT_LANDING_PATHS.has(callbackURL)) {
    return CHAT_PAGE;
  }

  return callbackURL;
}
