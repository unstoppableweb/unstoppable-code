import type { HostedFirstPartyClient } from '@canopy/protocol/remote-control';
import { OAuthClientKind } from '../../../generated/client';
import type { OAuthDb } from '@/lib/oauth-server/contract';

export const CHANNEL_LINK_FIRST_PARTY_CLIENTS = {
  slack: { clientId: 'canopy:slack', name: 'Slack' },
  telegram: { clientId: 'canopy:telegram', name: 'Telegram' },
  linear: { clientId: 'canopy:linear', name: 'Linear' },
} as const satisfies Partial<
  Record<HostedFirstPartyClient, { clientId: string; name: string }>
>;

export type ChannelLinkFirstPartyChannel =
  keyof typeof CHANNEL_LINK_FIRST_PARTY_CLIENTS;

function isFirstPartyChannel(
  value: string,
): value is ChannelLinkFirstPartyChannel {
  return Object.hasOwn(CHANNEL_LINK_FIRST_PARTY_CLIENTS, value);
}

export function channelLinkFirstPartyChannelOf(client: {
  readonly clientId: string;
  readonly kind: OAuthClientKind;
}): ChannelLinkFirstPartyChannel | null {
  if (client.kind !== OAuthClientKind.FIRST_PARTY) return null;
  for (const [channel, entry] of Object.entries(
    CHANNEL_LINK_FIRST_PARTY_CLIENTS,
  )) {
    if (entry.clientId === client.clientId && isFirstPartyChannel(channel))
      return channel;
  }
  return null;
}

export async function ensureChannelLinkFirstPartyClient(
  db: OAuthDb,
  channel: ChannelLinkFirstPartyChannel,
): Promise<void> {
  const entry = CHANNEL_LINK_FIRST_PARTY_CLIENTS[channel];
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
