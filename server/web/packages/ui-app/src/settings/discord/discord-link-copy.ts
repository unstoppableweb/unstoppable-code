import type {
  DiscordLinkAttentionReason,
  DiscordLinkOutcome,
  DiscordLinkStartRefusal,
} from '@canopy/protocol/settings/account-discord-link';

export const DISCORD_CARD_TITLE = 'Discord';

export const DISCORD_CONNECT_ROW_TEXT =
  'Mention the bot or use /ask in a server or DM';

export function discordLinkTitle(username: string): string {
  return `${username} · ${DISCORD_CARD_TITLE}`;
}

export const DISCORD_UNNAMED_ACCOUNT_LABEL = 'Your Discord account';
export const DISCORD_UNNAMED_ACCOUNT_PHRASE = 'your Discord account';

export const DISCORD_CONNECT_DIALOG_TITLE = 'Connect Discord';
export const DISCORD_CONNECT_DIALOG_TEXT =
  'Mentions, DMs and /ask from your Discord account start work on the computer you choose.';
export const DISCORD_ADD_TO_SERVER_TEXT =
  'To use it in a server, the bot has to be in that server.';
export const DISCORD_ADD_TO_DISCORD_LABEL = 'Add to Discord';
export const DISCORD_LOG_IN_LABEL = 'Log in with Discord';

export const DISCORD_NO_COMPUTER_TEXT =
  'Connect a computer for agents in Settings → External agents first';

export const DISCORD_CONTINUE_IN_BROWSER_TEXT =
  'Finish logging in with Discord in your browser.';

export const DISCORD_CONNECTED_ANNOUNCEMENT = 'Discord connected.';

export function discordOfflineText(computerName: string): string {
  return `${computerName} is offline, so messages can't start work until it's back`;
}

export function discordAttentionText(
  reason: DiscordLinkAttentionReason | null,
): string {
  switch (reason) {
    case 'desktop_unpaired':
      return 'This computer is no longer set up for agents. Change computer or connect again.';
    case 'not_enabled':
    case 'client_disabled':
      return "Discord isn't available right now";
    case 'account_inactive':
      return "This account can't use Discord right now";
    case 'connection_invalid':
    case null:
      return 'Discord needs to be connected again';
  }
}

export function discordChangeComputerText(username: string): string {
  return `Messages from ${username} on Discord will start work on the computer you choose.`;
}

export function discordStartRefusalText(
  reason: DiscordLinkStartRefusal | 'failed',
): string {
  switch (reason) {
    case 'computer_not_paired':
      return "That computer isn't set up for agents anymore. Choose another one.";
    case 'too_many_attempts':
      return 'Too many unfinished connects. Wait a few minutes, then try again.';
    case 'failed':
      return "Couldn't start connecting Discord. Try again.";
  }
}

export function discordMoveRefusalText(
  reason: 'computer_not_paired' | 'failed',
): string {
  return reason === 'computer_not_paired'
    ? "That computer isn't set up for agents anymore. Choose another one."
    : "Couldn't change computer. Try again.";
}

export function discordCallbackOutcomeText(
  outcome: Exclude<DiscordLinkOutcome, 'linked'>,
): string {
  switch (outcome) {
    case 'cancelled':
      return 'Discord login was cancelled.';
    case 'expired':
      return 'That Discord login expired. Connect again.';
    case 'unavailable':
      return "Discord isn't available for your account right now.";
    case 'wrong_account':
      return "You're logged in to a different account than the one that started connecting Discord. Log in to that account, then connect again.";
    case 'failed':
      return "Couldn't connect Discord. Try again.";
  }
}
