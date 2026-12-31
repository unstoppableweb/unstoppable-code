import type { InAppNotificationPlacement } from '@canopy/desktop-shared/types';
import { DEFAULT_IN_APP_NOTIFICATION_PLACEMENT } from '@canopy/ui-shared';
import { useSyncExternalStore } from 'react';
import {
  getInAppNotificationPlacement,
  subscribeToInAppNotificationPrefs,
} from './osNotifications';

export function defaultInAppNotificationPlacement(): InAppNotificationPlacement {
  return DEFAULT_IN_APP_NOTIFICATION_PLACEMENT;
}

export function useInAppNotificationPlacement(): InAppNotificationPlacement {
  const chosen = useSyncExternalStore(
    subscribeToInAppNotificationPrefs,
    getInAppNotificationPlacement,
    getInAppNotificationPlacement,
  );
  return chosen ?? defaultInAppNotificationPlacement();
}
