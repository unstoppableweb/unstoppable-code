'use client';

import {
  createContext,
  useContext,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type { SettingsFailure } from '../errors';

export interface PersonalProjectsRowSlotProps {
  readonly shownCount: number | null;
  readonly removeFromWeb: () => Promise<boolean>;
  readonly removeFailure: SettingsFailure | null;
}

export interface AccountDeviceSlots {
  readonly SwitchAccountRow: ComponentType;
  readonly PersonalProjectsRow: ComponentType<PersonalProjectsRowSlotProps>;
  readonly UsageLimitRow: ComponentType;
}

const AccountDeviceSlotsContext = createContext<AccountDeviceSlots | null>(
  null,
);

export function AccountDeviceSlotsProvider({
  slots,
  children,
}: {
  readonly slots: AccountDeviceSlots;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <AccountDeviceSlotsContext.Provider value={slots}>
      {children}
    </AccountDeviceSlotsContext.Provider>
  );
}

export function useAccountDeviceSlots(): AccountDeviceSlots | null {
  return useContext(AccountDeviceSlotsContext);
}
