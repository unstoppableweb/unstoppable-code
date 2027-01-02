import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { CustomizeRowMenuItem } from './CustomizeRowMenu';

export interface AccountRowSlots {
  readonly projects: HTMLElement | null;
  readonly status: HTMLElement | null;
  readonly setCheckFailed: (failed: boolean) => void;
  readonly actions: HTMLElement | null;
  readonly contributeMenuItems: (
    id: string,
    items: readonly CustomizeRowMenuItem[],
  ) => () => void;
}

const AccountRowDetailsContext = createContext<AccountRowSlots | null>(null);

export function AccountRowDetails({
  slots,
  children,
}: {
  readonly slots: AccountRowSlots;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <AccountRowDetailsContext.Provider value={slots}>
      {children}
    </AccountRowDetailsContext.Provider>
  );
}

export function useAccountRowSlots(): AccountRowSlots | null {
  return useContext(AccountRowDetailsContext);
}

export function useInAccountRow(): boolean {
  return useContext(AccountRowDetailsContext) !== null;
}
