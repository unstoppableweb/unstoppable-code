import { OAuthClientKind } from '../../../generated/client';
import type { OAuthDb } from '@/lib/oauth-server/contract';

export const DISCORD_FIRST_PARTY_CLIENT_ID = 'canopy:discord';
export const DISCORD_FIRST_PARTY_CLIENT_NAME = 'Discord';

export async function ensureDiscordFirstPartyClient(
  db: OAuthDb,
): Promise<void> {
  await db.oAuthClient.createMany({
    data: [
      {
        clientId: DISCORD_FIRST_PARTY_CLIENT_ID,
        kind: OAuthClientKind.FIRST_PARTY,
        displayName: DISCORD_FIRST_PARTY_CLIENT_NAME,
        redirectUris: [],
      },
    ],
    skipDuplicates: true,
  });
}
