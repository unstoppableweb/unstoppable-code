'use client';

import {
  createContext,
  useContext,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type { SettingsFailure } from '../errors';

/**
 * Rows about this device that sit among an account page's own rows.
 *
 * Some account settings live on the device, not the account: which account
 * this computer is signed in with, whether it shares its Personal project
 * list, and what it does when a subscription runs out. A host that has them
 * (desktop) mounts a provider with one component per row; the shared pages
 * place each at its row and render nothing there without a provider. A page
 * never asks which host it runs in.
 */

/** The Personal projects switch of this device, on Public profile. */
export interface PersonalProjectsRowSlotProps {
  /** How many projects the web holds now, or `null` while unknown. */
  readonly shownCount: number | null;
  /**
   * Removes the list from the web. The row calls it when its switch turns
   * off; it resolves `false` when the removal failed.
   */
  readonly removeFromWeb: () => Promise<boolean>;
  /**
   * Why the last removal failed, or `null`. The row states it in its own
   * subtitle, with Try again, so the page draws no banner for it.
   */
  readonly removeFailure: SettingsFailure | null;
}

export interface AccountDeviceSlots {
  /**
   * Under the Account page's profile header, below the email: this
   * computer's sign-in, a "Switch account" button with its own flows.
   */
  readonly SwitchAccountRow: ComponentType;
  /**
   * The Personal projects row of Public profile's "Shown on your profile"
   * section. Renders nothing while the device does not offer the list.
   */
  readonly PersonalProjectsRow: ComponentType<PersonalProjectsRowSlotProps>;
  /** "When a usage limit is reached", in Billing's AI Credits section. */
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

/** The host's device rows, or `null` when the host has none. */
export function useAccountDeviceSlots(): AccountDeviceSlots | null {
  return useContext(AccountDeviceSlotsContext);
}
