import type {
  TelegramLinkAttentionReason,
  TelegramLinkStartRefusal,
} from '@canopy/protocol/settings/account-telegram-link';

// Telegram's own copy in Settings → Connections → Messaging apps (CAN-9005),
// as the CAN-9002 mockups approved it (A1, A2, B1, D1–D4, E1–E3). The copy
// shared by every channel's rows is in `../messaging/messaging-apps-copy.ts`.

export const TELEGRAM_CARD_TITLE = 'Telegram';

/** What a linked account's row is called: "@aquirk · Telegram". */
export function telegramLinkTitle(accountName: string): string {
  return `${accountName} · Telegram`;
}

/** The title when Telegram didn't say the account's name. */
export const TELEGRAM_UNNAMED_ACCOUNT = 'Your account';
/** The same, inside a sentence. */
export const TELEGRAM_UNNAMED_ACCOUNT_PHRASE = 'your Telegram account';

/** The Not connected row: on desktop, `this computer`; on web, yours. */
export function telegramConnectRowText(
  appName: string,
  onThisComputer: boolean,
): string {
  return `Message the ${appName} bot to start work on ${onThisComputer ? 'this computer' : 'your computer'}`;
}

export const TELEGRAM_CONNECT_LABEL = 'Connect';
export const TELEGRAM_CONNECT_DIALOG_TITLE = 'Connect Telegram';
export const TELEGRAM_OPEN_LABEL = 'Open Telegram';

/** B1 step 1: what connecting does. */
export function telegramConsentText(appName: string): string {
  return `Messages you send the ${appName} bot start work on the computer you choose. Only your own messages reach it.`;
}

/** The picker's entry for the computer a desktop runs on, with its name. */
export function telegramThisComputerOption(name: string): string {
  return `This computer (${name})`;
}

export const TELEGRAM_FINISH_TITLE = 'Finish in Telegram';

/** B1 step 2. `bot` is the bot's username, without the `@`. */
export function telegramFinishText(bot: string): string {
  return `In the chat with @${bot}, tap Start. This link works once and expires in 10 minutes.`;
}

export const TELEGRAM_DIDNT_OPEN = "Didn't open?";

/** The link the dialog shows, its token hidden: `t.me/bot?start=…`. */
export function telegramShortLink(bot: string): string {
  return `t.me/${bot}?start=…`;
}

export const TELEGRAM_LINK_EXPIRED_TEXT =
  'This link expired before Telegram connected. Start again to get a new one.';
export const TELEGRAM_START_AGAIN_LABEL = 'Start again';

export const TELEGRAM_CONNECTED_ANNOUNCEMENT = 'Telegram is connected.';

/** Why Connect didn't make a link. */
export function telegramStartRefusalText(
  reason: TelegramLinkStartRefusal | 'failed',
): string {
  switch (reason) {
    case 'computer_not_paired':
      return "That computer isn't set up for agents anymore. Choose another one.";
    case 'too_many_attempts':
      return 'Too many connects are waiting. Finish one in Telegram, or try again in 10 minutes.';
    case 'failed':
      return "Couldn't start connecting Telegram. Try again.";
  }
}

/** Desktop, with no computer set up for agents yet: nowhere to send to. */
export const TELEGRAM_NO_COMPUTER_TEXT =
  'No computer is set up for agents yet, so Telegram has nowhere to send messages.';

/** D2: Change computer's subject. */
export function telegramChangeComputerWho(accountName: string): string {
  return `${accountName} on Telegram`;
}

/** The linked computer is offline (A2). */
export function telegramOfflineText(computerName: string): string {
  return `${computerName} is offline, so messages wait until it's back`;
}

export const TELEGRAM_CONNECT_AGAIN_LABEL = 'Connect again';

/** Why an active link needs attention. */
export function telegramAttentionText(
  reason: TelegramLinkAttentionReason | null,
  computerName: string,
): string {
  switch (reason) {
    case 'desktop_unpaired':
      return `${computerName} isn't set up for agents anymore`;
    case 'account_inactive':
      return "This account can't take Telegram messages";
    case 'connection_invalid':
    case null:
      return 'This connection stopped working';
    case 'not_enabled':
    case 'client_disabled':
      return "Telegram isn't available right now";
  }
}

export const TELEGRAM_MOVE_FAILED_TEXT =
  "Couldn't move it to that computer. Try again.";
export const TELEGRAM_MOVE_UNPAIRED_TEXT =
  "That computer isn't set up for agents anymore. Choose another one.";
