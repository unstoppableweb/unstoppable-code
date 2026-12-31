import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelLinkFlow,
} from '@/lib/messaging-channels/core/contract';
import { createDiscordCopy, type DiscordCopyContext } from './copy';
import { createDiscordEgress, type DiscordCredential } from './egress';
import type { DiscordFetch } from './rest';
import { DISCORD_MESSAGE_MAX, prepareDiscordText } from './text';

export const DISCORD_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  threads: 'native',
  groups: true,
  historyRead: true,
  editMessages: true,
  maxMessageChars: DISCORD_MESSAGE_MAX,
  workingIndicator: 'typing',
};

export const DISCORD_CHANNEL_LINK_FLOW: ChannelLinkFlow = 'oauth';

export const DISCORD_BOT_PERMISSIONS = [
  { name: 'Add Reactions', bit: 6 },
  { name: 'Send Messages', bit: 11 },
  { name: 'Read Message History', bit: 16 },
  { name: 'Create Public Threads', bit: 35 },
  { name: 'Send Messages in Threads', bit: 38 },
] as const;

export function discordBotPermissions(): string {
  return DISCORD_BOT_PERMISSIONS.reduce(
    (bits, permission) => bits | (BigInt(1) << BigInt(permission.bit)),
    BigInt(0),
  ).toString();
}

const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';

export function discordInstallUrl(applicationId: string): string {
  const url = new URL(DISCORD_AUTHORIZE_URL);
  url.searchParams.set('client_id', applicationId);
  url.searchParams.set('scope', 'bot applications.commands');
  url.searchParams.set('permissions', discordBotPermissions());
  url.searchParams.set('integration_type', '0');
  return url.toString();
}

export const DISCORD_LINK_SCOPE = 'identify';

export function discordSignInUrl(input: {
  readonly applicationId: string;
  readonly redirectUri: string;
  readonly state: string;
}): string {
  const url = new URL(DISCORD_AUTHORIZE_URL);
  url.searchParams.set('client_id', input.applicationId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', DISCORD_LINK_SCOPE);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

export interface DiscordAdapterOptions {
  readonly fetch: DiscordFetch;
  readonly copy: DiscordCopyContext;
}

export function createDiscordAdapter(
  options: DiscordAdapterOptions,
): ChannelAdapter<DiscordCredential> {
  const egress = createDiscordEgress({
    fetch: options.fetch,
    threadName: `${options.copy.product} conversation`,
  });
  return {
    id: 'discord',
    capabilities: DISCORD_CHANNEL_CAPABILITIES,
    linking: DISCORD_CHANNEL_LINK_FLOW,
    prepareText: (raw, credential) =>
      prepareDiscordText(raw, credential.botUserId),
    copy: createDiscordCopy(options.copy),
    dispatch: egress.dispatch,
    reply: egress.reply,
  };
}
