import {
  messagingChannel,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';

export const MESSAGING_APPS_TITLE = 'Messaging apps';

export const MESSAGING_CONNECTED_LIST_TITLE = 'Connected';
export const MESSAGING_AVAILABLE_LIST_TITLE = 'Available';

export const MESSAGING_PAUSE_LABEL = 'Pause';
export const MESSAGING_RESUME_LABEL = 'Resume';
export const MESSAGING_CHANGE_COMPUTER_LABEL = 'Change computer';
export const MESSAGING_DISCONNECT_LABEL = 'Disconnect';
export const MESSAGING_TURN_ON_LABEL = 'Turn on';

export const MESSAGING_PAUSED_TEXT = "Paused. Messages don't start work.";

export function messagingStartsWorkText(computerName: string | null): string {
  return `Starts work on ${computerName ?? 'this computer'}`;
}

export function messagingNotListeningHereText(
  channel: MessagingChannelId,
): string {
  return `This computer isn't listening for ${messagingChannel(channel).label} messages`;
}

export function messagingNeedsUpdateText(
  channel: MessagingChannelId,
  computerName: string,
  appName: string,
): string {
  return `Update ${appName} on ${computerName} to use ${messagingChannel(channel).label}`;
}

export const MESSAGING_NEEDS_UPDATE_LABEL = 'Needs update';

export function messagingChannelUnavailableText(
  channel: MessagingChannelId,
): string {
  return `${messagingChannel(channel).label} isn't available right now`;
}

export function messagingListenSaveFailedText(
  channel: MessagingChannelId,
): string {
  return `Couldn't change ${messagingChannel(channel).label} on this computer. Try again.`;
}

export const MESSAGING_PAUSE_FAILED_TEXT = "Couldn't pause it. Try again.";
export const MESSAGING_RESUME_FAILED_TEXT = "Couldn't resume it. Try again.";

export function messagingChangeComputerMessage(who: string): string {
  return `Messages from ${who} will start work on the computer you choose.`;
}

export function messagingDisconnectTitle(channel: MessagingChannelId): string {
  return `Disconnect ${messagingChannel(channel).label}?`;
}

export const MESSAGING_COMPUTER_LABEL = 'Computer';
export const MESSAGING_COMPUTER_PLACEHOLDER = 'Choose a computer';
export const MESSAGING_THIS_COMPUTER_OPTION_LABEL = 'This computer';

export const MESSAGING_NO_COMPUTER_TITLE = 'No computer set up for agents yet';

export function messagingNoComputerText(appName: string): string {
  return `Messaging apps send work to a computer running ${appName}`;
}
