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

/**
 * This computer's notification rows on the hosted Notifications page.
 *
 * The shared page places them among the account's rows (the places first in
 * "Show notifications", then "Notify me about" and the promotional section
 * before "Email") through this slot. While the shared page is not showing
 * (signed out, loading, failed), the page's "On this computer" region shows
 * the same rows on their own instead; {@link useNotificationRowsInHostedPage}
 * tells it which.
 */

interface NotificationRowsPlacementState {
  /** How many mounted hosted pages hold this computer's rows. */
  readonly holders: number;
}

const useNotificationRowsPlacementStore =
  create<NotificationRowsPlacementState>(() => ({ holders: 0 }));

function addHolder(change: 1 | -1): void {
  useNotificationRowsPlacementStore.setState((state) => ({
    holders: state.holders + change,
  }));
}

/**
 * True while the shared Notifications page shows this computer's rows, so
 * the "On this computer" region does not show them a second time.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with the rows it places
export function useNotificationRowsInHostedPage(): boolean {
  return useNotificationRowsPlacementStore((state) => state.holders > 0);
}

function DesktopDeviceNotifications({
  children,
}: NotificationsDeviceSlotProps): JSX.Element {
  const settings = useNotificationSettings();
  // Before paint, so the region's own copy never shows beside this one.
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

/**
 * Supplies this computer's notification rows to the hosted Notifications
 * page. Mount it around the hosted account pages (in the hosted content
 * chunk, so the rows load with hosted pages rather than with the overlay).
 */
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
