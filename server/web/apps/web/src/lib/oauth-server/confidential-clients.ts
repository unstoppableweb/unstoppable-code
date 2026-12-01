import { createRemoteJWKSet, type createLocalJWKSet } from 'jose';

/**
 * Reviewed CIMD clients that may authenticate at the token and revocation
 * endpoints with `private_key_jwt` (contract: accept it only if a reviewed
 * CIMD client requires it). Entries match by metadata document origin, so a
 * client's per-callback documents share one entry. The key set location is
 * pinned here and never taken from a fetched document.
 */
export type ConfidentialCimdClient = {
  origin: string;
  jwksUri: string;
  algorithms: readonly string[];
};

export const CONFIDENTIAL_CIMD_CLIENTS: readonly ConfidentialCimdClient[] = [
  {
    origin: 'https://chatgpt.com',
    jwksUri: 'https://chatgpt.com/oauth/jwks.json',
    algorithms: ['RS256'],
  },
];

/** The reviewed entry for a CIMD client ID, or null when it has none. */
export function confidentialClientFor(
  clientId: string,
): ConfidentialCimdClient | null {
  if (!URL.canParse(clientId)) return null;
  const origin = new URL(clientId).origin;
  return (
    CONFIDENTIAL_CIMD_CLIENTS.find((client) => client.origin === origin) ?? null
  );
}

/** Resolves the verification key for one JWS, as jose's key-set functions do. */
export type ClientKeySet = ReturnType<typeof createLocalJWKSet>;

const keySets = new Map<string, ClientKeySet>();

/**
 * The entry's remote key set. jose fetches it with `redirect: 'manual'` (any
 * non-200 fails), a 5-second timeout, a 10-minute cache and a 30-second
 * refetch cooldown on an unknown `kid`. The URL is a reviewed constant, so the
 * CIMD public-address fetch path is not needed; any failure rejects the
 * assertion.
 */
export function confidentialClientKeySet(
  client: ConfidentialCimdClient,
): ClientKeySet {
  let keySet = keySets.get(client.jwksUri);
  if (keySet === undefined) {
    keySet = createRemoteJWKSet(new URL(client.jwksUri));
    keySets.set(client.jwksUri, keySet);
  }
  return keySet;
}
