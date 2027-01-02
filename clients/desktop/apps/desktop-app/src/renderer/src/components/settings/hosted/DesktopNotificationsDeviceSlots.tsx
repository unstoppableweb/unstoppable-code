import { useLayoutEffect, type JSX, type ReactNode } from 'react';
import { create } from 'zustand';
import {
  NotificationsDeviceSlotsProvider,
  type NotificationsDeviceSlotProps,
  type NotificationsDeviceSlots,
} from '@canopy/ui-app/settings/account';
import {
  NotifyAboutSection,
  PromotionalNotificationsSection,
  ShowNotificationsDeviceRows,
} from '../NotificationDeviceSections';
import { useNotificationSettings } from '../notification-settings';

interface NotificationRowsPlacementState {
  readonly holders: number;
}

const useNotificationRowsPlacementStore =
  create<NotificationRowsPlacementState>(() => ({ holders: 0 }));

function addHolder(change: 1 | -1): void {
  useNotificationRowsPlacementStore.setState((state) => ({
    holders: state.holders + change,
  }));
}

// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with the rows it places
export function useNotificationRowsInHostedPage(): boolean {
  return useNotificationRowsPlacementStore((state) => state.holders > 0);
}

function DesktopDeviceNotifications({
  children,
}: NotificationsDeviceSlotProps): JSX.Element {
  const settings = useNotificationSettings();
  useLayoutEffect(() => {
    addHolder(1);
    return (): void => {
      addHolder(-1);
    };
  }, []);
  return (
    <>
      {children({
        showRows: <ShowNotificationsDeviceRows settings={settings} />,
        sections: (
          <section
            aria-label="On this computer"
            className="flex flex-col gap-10"
            data-testid="account-device-settings-notifications"
          >
            <NotifyAboutSection settings={settings} />
            <PromotionalNotificationsSection settings={settings} />
          </section>
        ),
      })}
    </>
  );
}

const DESKTOP_NOTIFICATIONS_DEVICE_SLOTS: NotificationsDeviceSlots = {
  DeviceNotifications: DesktopDeviceNotifications,
};

export function DesktopNotificationsDeviceSlotsProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <NotificationsDeviceSlotsProvider
      slots={DESKTOP_NOTIFICATIONS_DEVICE_SLOTS}
    >
      {children}
    </NotificationsDeviceSlotsProvider>
  );
}
