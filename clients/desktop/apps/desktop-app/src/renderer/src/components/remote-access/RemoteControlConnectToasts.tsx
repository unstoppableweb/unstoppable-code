import { useEffect } from 'react';
import { addToast } from '@/stores/toastStore';
import {
  claimConnectAnnouncement,
  disconnectRemoteController,
  settleConnectAnnouncements,
  useLiveRemoteControllers,
} from './remote-control-status';

export function RemoteControlConnectToasts(): null {
  const live = useLiveRemoteControllers();

  useEffect(() => {
    settleConnectAnnouncements(
      new Set(live.map((controller) => controller.deviceId)),
    );
    for (const controller of live) {
      if (controller.kind === 'hosted') continue;
      if (!claimConnectAnnouncement(controller.deviceId)) continue;
      addToast(
        `${controller.name} can see and change everything here.`,
        'info',
        undefined,
        {
          title: 'A device is controlling this computer',
          blockMessageFromReplay: true,
          category: 'Account',
          forceInApp: true,
          suppressOsNotification: true,
          action: {
            label: 'Disconnect',
            busyLabel: 'Disconnecting…',
            testId: 'remote-control-connected-toast-disconnect',
            onClick: () => disconnectRemoteController(controller),
          },
        },
      );
    }
  }, [live]);

  return null;
}
