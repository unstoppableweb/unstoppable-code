import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type { AccountMcpOAuthClientCredentials } from '@canopy/protocol/mcp-servers';

export function acceptsPinnedTokenEndpoint(
  entry: Pick<CuratedMcpServerEntry, 'oauthHints'> | undefined,
  tokenEndpoint: string,
): boolean {
  return (
    entry?.oauthHints?.tokenUrl !== undefined &&
    entry.oauthHints.tokenUrl === tokenEndpoint
  );
}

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
