import {
  isValidRegisteredRedirectUri,
  type ResolvedOAuthClient,
} from './client-resolution-contract';

type RawLoopbackUri = { hostname: string; port: string | null; rest: string };

/** Parse only the literal callback spelling allowed by the CIMD exception. */
function rawLoopbackUri(value: string): RawLoopbackUri | null {
  const match =
    /^http:\/\/(127\.0\.0\.1|localhost)(?::([0-9]{1,5}))?((?:[/?][^#]*)?)$/.exec(
      value,
    );
  if (match === null || match[0].length !== value.length) return null;
  const port = match[2] ?? null;
  if (
    port !== null &&
    (port.startsWith('0') || Number(port) < 1 || Number(port) > 65_535)
  ) {
    return null;
  }
  return { hostname: match[1], port, rest: match[3] };
}

/**
 * The approved redirect URI for this request, or null. Matching is exact,
 * except that a CIMD client's registered `http://127.0.0.1/...` or
 * `http://localhost/...` callback also accepts any port with the same scheme,
 * host, path and query (native apps pick a free port). Pre-registered
 * clients, Cursor included, are always exact.
 */
export function matchRedirectUri(
  client: Pick<ResolvedOAuthClient, 'kind' | 'redirectUris'>,
  requested: string,
): string | null {
  if (!isValidRegisteredRedirectUri(requested)) return null;
  if (client.redirectUris.includes(requested)) return requested;
  if (client.kind !== 'cimd') return null;
  const asked = rawLoopbackUri(requested);
  if (asked === null) return null;
  // Native apps pick a free port, so the port is ignored on both sides.
  const matches = client.redirectUris.some((registered) => {
    const known = rawLoopbackUri(registered);
    return (
      known !== null &&
      known.hostname === asked.hostname &&
      known.rest === asked.rest
    );
  });
  return matches ? requested : null;
}

export type AuthorizationTrust = {
  verified: boolean;
  redirectUri: string;
  metadataDocumentHost: string | null;
  recognizedClient: boolean;
};

/**
 * The per-authorization trust snapshot. Verified only for a recognized client
 * ending on one of its own HTTPS callbacks: a pre-registered client's
 * configured ones, or one listed in a reviewed-origin CIMD document. Every
 * loopback flow and every unrecognized CIMD flow is unverified. This is
 * disclosure for the person, never a limit on what they may grant.
 */
export function authorizationTrust(
  client: ResolvedOAuthClient,
  redirectUri: string,
): AuthorizationTrust {
  const ownsCallback =
    client.kind === 'pre_registered'
      ? client.ownedHttpsRedirectUris.includes(redirectUri)
      : client.redirectUris.includes(redirectUri) &&
        redirectUri.startsWith('https://');
  return {
    verified: client.recognizedClient && ownsCallback,
    redirectUri,
    metadataDocumentHost: client.metadataDocumentHost,
    recognizedClient: client.recognizedClient,
  };
}
