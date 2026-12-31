import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { CustomizeRowMenuItem } from './CustomizeRowMenu';

/**
 * What an account's row lends the content drawn inside it (CAN-8552): the row
 * already names the account and says whether it is connected, so its facts
 * drop their label column. They put the account's projects beside its name,
 * add to its status, put a button before its menu and items in that menu,
 * instead of rows of their own.
 */
export interface AccountRowSlots {
  /** Beside the row's name: where the account is used. */
  readonly projects: HTMLElement | null;
  /** After the row's status ("Connected"), on the same line. */
  readonly status: HTMLElement | null;
  /** The account's last test failed: the status says so, with a red dot. */
  readonly setCheckFailed: (failed: boolean) => void;
  /** After the row's status, before its ⋯ menu. */
  readonly actions: HTMLElement | null;
  /** Adds items to the row's ⋯ menu under `id` until the returned call. */
  readonly contributeMenuItems: (
    id: string,
    items: readonly CustomizeRowMenuItem[],
  ) => () => void;
}

const AccountRowDetailsContext = createContext<AccountRowSlots | null>(null);

/** Marks content drawn inside one account's row of an accounts list. */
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

/** The account row this content is drawn in, if any. */
export function useAccountRowSlots(): AccountRowSlots | null {
  return useContext(AccountRowDetailsContext);
}

/** Whether this content is drawn inside an account's row. */
export function useInAccountRow(): boolean {
  return useContext(AccountRowDetailsContext) !== null;
}
