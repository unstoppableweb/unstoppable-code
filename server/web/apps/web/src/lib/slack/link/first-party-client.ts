import { OAuthClientKind } from '../../../../generated/client';
import type { OAuthDb } from '@/lib/oauth-server/contract';

export const SLACK_FIRST_PARTY_CLIENT_ID = 'canopy:slack';
export const SLACK_FIRST_PARTY_CLIENT_NAME = 'Slack';

export async function ensureSlackFirstPartyClient(db: OAuthDb): Promise<void> {
  await db.oAuthClient.createMany({
    data: [
      {
        clientId: SLACK_FIRST_PARTY_CLIENT_ID,
        kind: OAuthClientKind.FIRST_PARTY,
        displayName: SLACK_FIRST_PARTY_CLIENT_NAME,
        redirectUris: [],
      },
    ],
    skipDuplicates: true,
  });
}

export function isSlackFirstPartyClient(client: {
  readonly clientId: string;
  readonly kind: OAuthClientKind;
}): boolean {
  return (
    client.kind === OAuthClientKind.FIRST_PARTY &&
    client.clientId === SLACK_FIRST_PARTY_CLIENT_ID
  );
}
