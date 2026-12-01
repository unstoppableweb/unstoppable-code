import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type { AccountMcpOAuthClientCredentials } from '@canopy/protocol/mcp-servers';

/**
 * Whether a start may pin `endpointUrl` for a curated entry: exactly one of
 * its endpoint options, or, for an entry with none, exactly its fixed URL.
 * A desktop pins the URL its consent dialog showed, so a catalog that has
 * since gained options refuses its pinned base URL rather than storing the
 * secret for an endpoint the person never saw (CAN-6176).
 */
/**
 * Whether a start may name `tokenEndpoint` as the client secret's recipient:
 * exactly the token URL the curated entry pins. A desktop names the one its
 * consent dialog showed, so a catalog that has since pinned another refuses
 * the start rather than sending the secret somewhere the person never saw.
 */
export function acceptsPinnedTokenEndpoint(
  entry: Pick<CuratedMcpServerEntry, 'oauthHints'> | undefined,
  tokenEndpoint: string,
): boolean {
  return (
    entry?.oauthHints?.tokenUrl !== undefined &&
    entry.oauthHints.tokenUrl === tokenEndpoint
  );
}

/**
 * The client a start registers or uses: its id and secret only. The token
 * endpoint a desktop names is checked against the catalog's pin and goes no
 * further, so it is never stored or logged with the client.
 */
export function clientForRegistration(
  client: AccountMcpOAuthClientCredentials | undefined,
):
  | Pick<AccountMcpOAuthClientCredentials, 'clientId' | 'clientSecret'>
  | undefined {
  return client === undefined
    ? undefined
    : {
        clientId: client.clientId,
        ...(client.clientSecret === undefined
          ? {}
          : { clientSecret: client.clientSecret }),
      };
}

export function acceptsPinnedEndpoint(
  entry: Pick<CuratedMcpServerEntry, 'url' | 'urlOptions'> | undefined,
  endpointUrl: string,
): boolean {
  if (entry === undefined) return false;
  const options = entry.urlOptions ?? [];
  return options.length > 0
    ? options.some((option) => option.url === endpointUrl)
    : entry.url === endpointUrl;
}
