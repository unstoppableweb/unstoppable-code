'use client';

import {
  createContext,
  useContext,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';

export interface NotificationsDeviceParts {
  readonly showRows: ReactNode;
  readonly sections: ReactNode;
}

export interface NotificationsDeviceSlotProps {
  readonly children: (parts: NotificationsDeviceParts) => ReactNode;
}

export interface NotificationsDeviceSlots {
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

export function useNotificationsDeviceSlots(): NotificationsDeviceSlots | null {
  return useContext(NotificationsDeviceSlotsContext);
}
