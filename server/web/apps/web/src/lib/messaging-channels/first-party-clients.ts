// ---------------------------------------------------------------------------
// The first-party OAuth client rows messaging channel connections hang off
// (CAN-7606 for Slack, CAN-9005 for the channel-table channels).
//
// Each channel's link owns one agent connection whose client is the
// channel's own FIRST_PARTY row (`canopy:slack`, `canopy:telegram`). No one
// can ever get a token for it: `resolveOAuthClient` never returns a
// FIRST_PARTY client, `resolveMcpBearer` refuses one, and no registry may
// claim a `canopy:` id. The row's `isEnabled` is the channel's global kill
// switch for links, which only an operator changes: the insert below ignores
// a conflict and never touches it.
//
// Slack keeps its own module (`lib/slack/link/first-party-client.ts`); this
// registry names it too, so External agents can tell every channel's
// connection apart from a third-party agent's.
// ---------------------------------------------------------------------------

import type { HostedFirstPartyClient } from '@canopy/protocol/remote-control';
import { OAuthClientKind } from '../../../generated/client';
import type { OAuthDb } from '@/lib/oauth-server/contract';

/** Each messaging channel's first-party OAuth client id and display name. */
export const MESSAGING_FIRST_PARTY_CLIENTS = {
  slack: { clientId: 'canopy:slack', name: 'Slack' },
  telegram: { clientId: 'canopy:telegram', name: 'Telegram' },
} as const satisfies Partial<
  Record<HostedFirstPartyClient, { clientId: string; name: string }>
>;

export type MessagingFirstPartyChannel =
  keyof typeof MESSAGING_FIRST_PARTY_CLIENTS;

function isFirstPartyChannel(
  value: string,
): value is MessagingFirstPartyChannel {
  return Object.hasOwn(MESSAGING_FIRST_PARTY_CLIENTS, value);
}

/** The channel whose first-party client this row is, or null. */
export function messagingFirstPartyChannelOf(client: {
  readonly clientId: string;
  readonly kind: OAuthClientKind;
}): MessagingFirstPartyChannel | null {
  if (client.kind !== OAuthClientKind.FIRST_PARTY) return null;
  for (const [channel, entry] of Object.entries(
    MESSAGING_FIRST_PARTY_CLIENTS,
  )) {
    if (entry.clientId === client.clientId && isFirstPartyChannel(channel))
      return channel;
  }
  return null;
}

/**
 * Makes sure the channel's client row exists. Runs outside a link
 * transaction: an insert that ignores a conflict, so two first-ever links
 * can't collide and an operator's `isEnabled = false` is never undone.
 */
export async function ensureMessagingFirstPartyClient(
  db: OAuthDb,
  channel: MessagingFirstPartyChannel,
): Promise<void> {
  const entry = MESSAGING_FIRST_PARTY_CLIENTS[channel];
  await db.oAuthClient.createMany({
    data: [
      {
        clientId: entry.clientId,
        kind: OAuthClientKind.FIRST_PARTY,
        displayName: entry.name,
        redirectUris: [],
      },
    ],
    skipDuplicates: true,
  });
}
