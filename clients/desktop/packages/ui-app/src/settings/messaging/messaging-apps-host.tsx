'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import type { MessagingThisComputerSetupResult } from './this-computer-setup';

// ---------------------------------------------------------------------------
// Host slots for Settings → Connections → Messaging apps (CAN-9004).
//
// The section is the same on desktop and web. Only a host that runs on a
// computer (the desktop) knows that computer: its relay device id, matched
// against each link's computer, and whether it listens for each channel's
// messages, with a way to turn that on. That is the only listening control
// (the design review, 2026-12-03): a per-channel Turn on in the channel's
// row. It also sets this computer up for a channel before that channel's
// step (`this-computer-setup.ts`). Web reports nothing and says where to
// turn it on instead.
//
// Without a provider the section knows no computer, which is web's view.
// ---------------------------------------------------------------------------

/** The computer a desktop host runs on, as the Messaging apps section needs it. */
export interface MessagingThisComputerState {
  /** This computer's relay device id, or `null` while unknown. */
  readonly deviceId: string | null;
  /**
   * Whether this computer listens for a channel's messages; `null` while
   * unknown or where the channel's flag is off here.
   */
  readonly listening: (channel: MessagingChannelId) => boolean | null;
  /**
   * Turns listening for one channel on or off here. Turning it on also lets
   * other devices control this computer, which every channel's request
   * needs. Rejects when the setting can't be saved. Absent where the host
   * can't change it.
   */
  readonly setListening?: (
    channel: MessagingChannelId,
    listening: boolean,
  ) => Promise<void>;
  /**
   * Sets this computer up for one channel, the same way for every channel
   * (Connect Slack runs it too): turns on listening for that channel and
   * Allow incoming, pairs it for agents with no prompt when it isn't yet (or
   * repairs it), and resolves its agent remote id once it is ready. A
   * channel step that names this computer awaits it first. Resolves a
   * refusal with its reason; rejects only when unanswered. Absent where the
   * host doesn't run on a computer.
   */
  readonly prepare?: (
    channel: MessagingChannelId,
  ) => Promise<MessagingThisComputerSetupResult>;
}

/** Host-supplied pieces of the Messaging apps section. */
export interface MessagingAppsSlots {
  /**
   * A hook reporting the computer the host runs on. Stable for the
   * provider's life, so which hook runs is too.
   */
  readonly useThisComputer?: () => MessagingThisComputerState;
}

const UNKNOWN_LISTENING = (): null => null;

const NO_THIS_COMPUTER: MessagingThisComputerState = {
  deviceId: null,
  listening: UNKNOWN_LISTENING,
};

function useNoThisComputer(): MessagingThisComputerState {
  return NO_THIS_COMPUTER;
}

const NO_SLOTS: MessagingAppsSlots = {};

const MessagingAppsSlotsContext = createContext<MessagingAppsSlots>(NO_SLOTS);

export interface MessagingAppsSlotsProviderProps {
  /** Stable for the provider's life. */
  readonly slots: MessagingAppsSlots;
  readonly children: ReactNode;
}

export function MessagingAppsSlotsProvider({
  slots,
  children,
}: MessagingAppsSlotsProviderProps): JSX.Element {
  return (
    <MessagingAppsSlotsContext.Provider value={slots}>
      {children}
    </MessagingAppsSlotsContext.Provider>
  );
}

/** The host's computer, or nothing known on a host that doesn't run on one. */
export function useMessagingThisComputer(): MessagingThisComputerState {
  const { useThisComputer } = useContext(MessagingAppsSlotsContext);
  const useComputer = useThisComputer ?? useNoThisComputer;
  return useComputer();
}
