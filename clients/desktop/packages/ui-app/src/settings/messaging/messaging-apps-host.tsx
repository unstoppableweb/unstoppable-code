'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import type { MessagingThisComputerSetupResult } from './this-computer-setup';

export interface MessagingThisComputerState {
  readonly deviceId: string | null;
  readonly listening: (channel: MessagingChannelId) => boolean | null;
  readonly setListening?: (
    channel: MessagingChannelId,
    listening: boolean,
  ) => Promise<void>;
  readonly prepare?: (
    channel: MessagingChannelId,
  ) => Promise<MessagingThisComputerSetupResult>;
}

export interface MessagingAppsSlots {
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

export function useMessagingThisComputer(): MessagingThisComputerState {
  const { useThisComputer } = useContext(MessagingAppsSlotsContext);
  const useComputer = useThisComputer ?? useNoThisComputer;
  return useComputer();
}
