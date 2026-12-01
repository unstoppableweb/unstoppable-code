'use client';

import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/primitives/Notice';

/**
 * Portal mirror of the desktop's one-time tool-approvals notice. The portal
 * intentionally omits the desktop-only "Open Settings" CTA because Approvals
 * settings are not exposed remotely; dismissal still persists through the
 * paired desktop's global preference.
 */
export function RemoteControlApprovalsUpgradeNotice({
  onDismiss,
}: {
  readonly onDismiss: () => void;
}): JSX.Element {
  return (
    <div className="pb-1.5">
      <Notice
        intent="neutral"
        title="Chats now ask before running tools"
        data-testid="remote-control-approvals-upgrade-notice"
        onDismiss={onDismiss}
        dismissLabel="Dismiss approvals upgrade notice"
        dismissTestId="remote-control-approvals-upgrade-notice-dismiss"
      >
        Configure defaults in Settings → Approvals.
      </Notice>
    </div>
  );
}
