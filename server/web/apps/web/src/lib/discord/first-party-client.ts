// ---------------------------------------------------------------------------
// The first-party `canopy:discord` OAuth client row (CAN-9007), as Slack's
// `canopy:slack`: the Discord connection hangs off it, and no one can ever
// get a token for it (FIRST_PARTY is never resolvable and the bearer check
// refuses it). The insert ignores a conflict and never touches `isEnabled`,
// the global kill switch for Discord links.
// ---------------------------------------------------------------------------

import { OAuthClientKind } from '../../../generated/client';
import type { OAuthDb } from '@/lib/oauth-server/contract';

export const DISCORD_FIRST_PARTY_CLIENT_ID = 'canopy:discord';
export const DISCORD_FIRST_PARTY_CLIENT_NAME = 'Discord';

/** Makes sure the `canopy:discord` row exists, outside any transaction. */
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
