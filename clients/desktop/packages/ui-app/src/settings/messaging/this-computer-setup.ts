import {
  messagingChannel,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import type { MessagingThisComputerSetupFailure } from '@canopy/protocol/messaging-channels/desktop-setup';
import { MESSAGING_THIS_COMPUTER_OPTION_LABEL } from './messaging-apps-copy';
import type { MessagingComputerOption } from './MessagingAppDialogs';
import type { MessagingThisComputerState } from './messaging-apps-host';

export type MessagingThisComputerSetupRefusal =
  MessagingThisComputerSetupFailure;

export type MessagingThisComputerSetupResult =
  | {
      readonly ok: true;
      readonly remoteId: string;
    }
  | {
      readonly ok: false;
      readonly reason: MessagingThisComputerSetupRefusal;
    };

export const THIS_COMPUTER_SETUP_VALUE = 'this-computer';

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
      readonly setUp: boolean;
    }
  | { readonly ok: false; readonly reason: MessagingThisComputerSetupRefusal };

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
