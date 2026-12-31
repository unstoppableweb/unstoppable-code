import { createRemoteJWKSet, type createLocalJWKSet } from 'jose';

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

export function confidentialClientFor(
  clientId: string,
): ConfidentialCimdClient | null {
  if (!URL.canParse(clientId)) return null;
  const origin = new URL(clientId).origin;
  return (
    CONFIDENTIAL_CIMD_CLIENTS.find((client) => client.origin === origin) ?? null
  );
}

export type ClientKeySet = ReturnType<typeof createLocalJWKSet>;

const keySets = new Map<string, ClientKeySet>();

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
