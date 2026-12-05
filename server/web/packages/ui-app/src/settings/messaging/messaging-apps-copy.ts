import {
  messagingChannel,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';

// Copy shared by every channel's rows in Settings → Connections → Messaging
// apps (CAN-9004), as the design review approved it on 2026-12-03. A
// channel's own copy (Slack's workspaces, a Telegram handle) stays with the
// channel.

export const MESSAGING_APPS_TITLE = 'Messaging apps';

/** The section's headings: one list alone is just the section's name. */
export function messagingAppsListTitle(
  list: 'connected' | 'not_connected',
  both: boolean,
): string {
  if (!both && list === 'not_connected') return MESSAGING_APPS_TITLE;
  return list === 'connected'
    ? `${MESSAGING_APPS_TITLE} · Connected`
    : `${MESSAGING_APPS_TITLE} · Not connected`;
}

export const MESSAGING_PAUSE_LABEL = 'Pause';
export const MESSAGING_RESUME_LABEL = 'Resume';
export const MESSAGING_CHANGE_COMPUTER_LABEL = 'Change computer';
export const MESSAGING_DISCONNECT_LABEL = 'Disconnect';
export const MESSAGING_TURN_ON_LABEL = 'Turn on';

export const MESSAGING_PAUSED_TEXT = "Paused. Messages don't start work.";

/** Where an active link's messages go: `null` is this computer. */
export function messagingStartsWorkText(computerName: string | null): string {
  return `Starts work on ${computerName ?? 'this computer'}`;
}

/** Desktop: this computer is the linked one and isn't listening. */
export function messagingNotListeningHereText(
  channel: MessagingChannelId,
): string {
  return `This computer isn't listening for ${messagingChannel(channel).label} messages`;
}

/** The linked computer runs an app too old for the channel. */
export function messagingNeedsUpdateText(
  channel: MessagingChannelId,
  computerName: string,
  appName: string,
): string {
  return `Update ${appName} on ${computerName} to use ${messagingChannel(channel).label}`;
}

export const MESSAGING_NEEDS_UPDATE_LABEL = 'Needs update';

/** A linked identity whose channel is off for this account or deployment. */
export function messagingChannelUnavailableText(
  channel: MessagingChannelId,
): string {
  return `${messagingChannel(channel).label} isn't available right now`;
}

/** Turning listening on or off on this desktop didn't save. */
export function messagingListenSaveFailedText(
  channel: MessagingChannelId,
): string {
  return `Couldn't change ${messagingChannel(channel).label} on this computer. Try again.`;
}

export const MESSAGING_PAUSE_FAILED_TEXT = "Couldn't pause it. Try again.";
export const MESSAGING_RESUME_FAILED_TEXT = "Couldn't resume it. Try again.";

/** Change computer's dialog. `who` names the identity: "Acme on Slack". */
export function messagingChangeComputerMessage(who: string): string {
  return `Messages from ${who} will start work on the computer you choose.`;
}

/** Disconnect's confirmation title. */
export function messagingDisconnectTitle(channel: MessagingChannelId): string {
  return `Disconnect ${messagingChannel(channel).label}?`;
}

/** The computer picker in Connect and Change computer. */
export const MESSAGING_COMPUTER_LABEL = 'Computer';
export const MESSAGING_COMPUTER_PLACEHOLDER = 'Choose a computer';
/** The picker's entry for the computer a desktop runs on. */
export const MESSAGING_THIS_COMPUTER_OPTION_LABEL = 'This computer';

/** Web, no computer paired for agents yet. */
export const MESSAGING_NO_COMPUTER_TITLE = 'No computer set up for agents yet';

export function messagingNoComputerText(appName: string): string {
  return `Messaging apps send work to a computer running ${appName}`;
}
