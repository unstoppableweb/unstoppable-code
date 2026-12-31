'use client';

import {
  createContext,
  useContext,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';

/**
 * Notification settings that live on the device, not the account: on
 * desktop, banners in the app, notifications from the operating system and
 * which kinds of events send them. A host that has them mounts a provider;
 * the shared Notifications page places them among its own rows and, without
 * a provider, shows only the account's rows. The page never asks which host
 * it runs in.
 */

/** Where the device's rows go on the Notifications page. */
export interface NotificationsDeviceParts {
  /** Rows that lead the "Show notifications" box, before "On your phone". */
  readonly showRows: ReactNode;
  /**
   * Whole sections between "Show notifications" and "Email", such as
   * "Notify me about".
   */
  readonly sections: ReactNode;
}

export interface NotificationsDeviceSlotProps {
  /** Lays out the page around the device's parts. */
  readonly children: (parts: NotificationsDeviceParts) => ReactNode;
}

export interface NotificationsDeviceSlots {
  /**
   * Reads the device's notification settings once and hands its rows and
   * sections to the page, which places them.
   */
  readonly DeviceNotifications: ComponentType<NotificationsDeviceSlotProps>;
}

const NotificationsDeviceSlotsContext =
  createContext<NotificationsDeviceSlots | null>(null);

export function NotificationsDeviceSlotsProvider({
  slots,
  children,
}: {
  readonly slots: NotificationsDeviceSlots;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <NotificationsDeviceSlotsContext.Provider value={slots}>
      {children}
    </NotificationsDeviceSlotsContext.Provider>
  );
}

/** The host's device notification settings, or `null` when it has none. */
export function useNotificationsDeviceSlots(): NotificationsDeviceSlots | null {
  return useContext(NotificationsDeviceSlotsContext);
}
