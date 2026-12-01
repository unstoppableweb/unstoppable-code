import { validateLoopbackRedirectUri } from '@/lib/desktop-loopback-redirect';

/**
 * Validated desktop OAuth authorization parameters, normalized into the
 * camelCase shape the `desktop-auth/authorize` endpoint expects as its JSON
 * body (Transport plan §1.2).
 */
export interface DesktopAuthParams {
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  redirectUri: string;
  clientName: string;
  clientDeviceId?: string;
  clientVersion?: string;
  clientHostname?: string;
  guestLinkTicket?: string;
}

export type RawDesktopAuthParams = Record<string, string | undefined>;

function readNonEmpty(
  params: RawDesktopAuthParams,
  key: string,
): string | undefined {
  const value = params[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parse and validate the `/desktop-auth` query string (Transport plan §2).
 * Returns `null` when any required parameter is missing or invalid.
 */
export function parseDesktopAuthParams(
  params: RawDesktopAuthParams,
): DesktopAuthParams | null {
  const state = readNonEmpty(params, 'state');
  const codeChallenge = readNonEmpty(params, 'code_challenge');
  const codeChallengeMethod = readNonEmpty(params, 'code_challenge_method');
  const redirectUri = readNonEmpty(params, 'redirect_uri');
  const clientName = readNonEmpty(params, 'client_name');

  if (
    !state ||
    !codeChallenge ||
    codeChallengeMethod !== 'S256' ||
    !redirectUri ||
    !validateLoopbackRedirectUri(redirectUri) ||
    !clientName
  ) {
    return null;
  }

  return {
    state,
    codeChallenge,
    codeChallengeMethod,
    redirectUri,
    clientName,
    clientDeviceId: readNonEmpty(params, 'client_device_id'),
    clientVersion: readNonEmpty(params, 'client_version'),
    clientHostname: readNonEmpty(params, 'client_hostname'),
    guestLinkTicket: readNonEmpty(params, 'guest_link_ticket'),
  };
}
