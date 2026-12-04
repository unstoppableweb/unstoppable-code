import { useEffect } from 'react';
import { addToast } from '@/stores/toastStore';
import {
  claimConnectAnnouncement,
  disconnectRemoteController,
  settleConnectAnnouncements,
  useLiveRemoteControllers,
} from './remote-control-status';

/**
 * Announces each personal device (computer, phone or browser) that controls
 * this computer, once per window load, with a toast that offers Disconnect; a
 * device that returns after a Disconnect is announced again, and a failed
 * Disconnect opens the connected-devices dialog with the error.
 * Afterwards the account menu's Remote Control item carries the connected
 * dot and opens that dialog.
 *
 * A hosted agents root is never announced. It opens a short-lived session
 * for each piece of work, such as a Slack mention, so a toast would fire
 * for each one; the person approved it when pairing, it can't use
 * terminals, answer approvals or delete work, and the chats it starts show
 * what it did. The account menu's connected dot still shows it.
 *
 * A device already connected when this window opens is announced too: the
 * person at this window has not been told yet. Renders nothing.
 */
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
          // The device's name, often a person's, is in the message, which
          // replay can block; a toast title is always recorded.
          title: 'A device is controlling this computer',
          blockMessageFromReplay: true,
          category: 'Account',
          // A deliberate exception to `forceInApp` being for transactional
          // outcomes: another device controlling this computer must be
          // seen even with in-app notifications off. No OS banner: it leaves
          // as quietly as any update.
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
