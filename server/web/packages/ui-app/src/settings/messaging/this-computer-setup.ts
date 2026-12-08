import {
  messagingChannel,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import type { MessagingThisComputerSetupFailure } from '@canopy/protocol/messaging-channels/desktop-setup';
import { MESSAGING_THIS_COMPUTER_OPTION_LABEL } from './messaging-apps-copy';
import type { MessagingComputerOption } from './MessagingAppDialogs';
import type { MessagingThisComputerState } from './messaging-apps-host';

// ---------------------------------------------------------------------------
// Setting this computer up for a channel (CAN-7606, for every channel).
//
// A channel's own step (Telegram's link, a webhook token, Slack's connect
// intent) names a computer set up for agents. On a desktop, the computer it
// runs on is always offered, set up or not: choosing it runs the host's one
// setup first (listening for that channel, Allow incoming, and a prompt-free
// pairing for agents, or a repair), awaits it, and continues with the
// computer it answers. Slack's Connect runs the same setup in desktop main
// before its browser step.
//
// A host that doesn't run on a computer (web) has no setup: it offers only
// computers already set up for agents, and can't configure a desktop it
// can't reach.
// ---------------------------------------------------------------------------

/** Why setting this computer up didn't finish, as the desktop reports it. */
export type MessagingThisComputerSetupRefusal =
  MessagingThisComputerSetupFailure;

export type MessagingThisComputerSetupResult =
  | {
      readonly ok: true;
      /** This computer's agent remote id, set up for agents. */
      readonly remoteId: string;
    }
  | {
      readonly ok: false;
      readonly reason: MessagingThisComputerSetupRefusal;
    };

/**
 * The picker value for this computer while it isn't set up for agents yet.
 * Never a remote id (those are UUIDs).
 */
export const THIS_COMPUTER_SETUP_VALUE = 'this-computer';

/**
 * The picker's options with this computer first when the host can set it up
 * and it isn't listed yet (it isn't set up for agents). `listed` is whether
 * any option already is this computer.
 */
export function withThisComputerOption(
  options: readonly MessagingComputerOption[],
  thisComputer: MessagingThisComputerState,
  listed: boolean,
): readonly MessagingComputerOption[] {
  if (thisComputer.prepare === undefined || listed) return options;
  return [
    {
      value: THIS_COMPUTER_SETUP_VALUE,
      label: MESSAGING_THIS_COMPUTER_OPTION_LABEL,
      online: true,
    },
    ...options,
  ];
}

export type ChannelComputerResolution =
  | {
      readonly ok: true;
      readonly remoteId: string;
      /** This computer was set up (and listens for the channel) just now. */
      readonly setUp: boolean;
    }
  | { readonly ok: false; readonly reason: MessagingThisComputerSetupRefusal };

/**
 * The computer a channel step names. Choosing this computer (`here`, or the
 * not-yet-set-up entry) on a host that can set it up runs the setup and
 * waits for it; any other choice is used as it is. Never rejects: a host
 * that doesn't answer resolves `failed`.
 */
export async function resolveChannelComputer(
  channel: MessagingChannelId,
  value: string,
  here: boolean,
  thisComputer: MessagingThisComputerState,
): Promise<ChannelComputerResolution> {
  const { prepare } = thisComputer;
  const isThisComputer = here || value === THIS_COMPUTER_SETUP_VALUE;
  if (!isThisComputer || prepare === undefined) {
    if (value === THIS_COMPUTER_SETUP_VALUE)
      return { ok: false, reason: 'failed' };
    return { ok: true, remoteId: value, setUp: false };
  }
  try {
    const result = await prepare(channel);
    return result.ok
      ? { ok: true, remoteId: result.remoteId, setUp: true }
      : result;
  } catch {
    return { ok: false, reason: 'failed' };
  }
}

/** Why setting this computer up for `channel` didn't finish. */
export function messagingThisComputerSetupFailedText(
  reason: MessagingThisComputerSetupRefusal,
  channel: MessagingChannelId,
  appName: string,
): string {
  const { label } = messagingChannel(channel);
  switch (reason) {
    case 'not_enabled':
      return `${label} isn't available for this account yet.`;
    case 'signed_out':
      return `Log in to ${appName} to connect ${label}.`;
    case 'personal_account_required':
      return 'Pairing a computer for agents needs a personal account.';
    case 'entitlement_denied':
    case 'feature_disabled':
    case 'device_relay_not_configured':
      return "Your account can't pair computers for agents.";
    case 'entitlement_unavailable':
      return "Couldn't check your account. Try again.";
    case 'hosted_pairing_busy':
      return 'Another pairing is in progress. Try again in a moment.';
    case 'hosted_capacity':
      return 'Pairing is busy right now. Try again in a few minutes.';
    case 'forbidden':
      return "This computer isn't signed in to this account. Log in again, then try again.";
    case 'denied':
      return 'Pairing was declined on this computer.';
    case 'offline':
      return "This computer couldn't be reached for pairing. Check your connection and try again.";
    case 'host_unsupported':
      return `Update ${appName} to connect ${label}.`;
    case 'timeout':
      return 'Pairing took too long. Try again.';
    case 'failed':
    case 'link_failed':
      return "Couldn't pair this computer. Try again.";
    case 'rate_limited':
      return "Couldn't check this computer's login right now. Wait a minute and try again.";
  }
}
