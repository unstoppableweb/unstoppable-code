'use client';

// The `/chat` states for the computer this browser controls directly
// (CAN-5985 D1–D5), drawn by the shared notice in the sidebar footer where
// the computer's rows would be. The copy is the approved web copy; D5 shows
// only when billing is on (the token route answers `entitlement_denied` only
// then). D5 names no plan: the code means the account may not use Remote
// Control, and there is no plan that adds it (CAN-7493).

import type { JSX } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  RemoteControlComputerNotice,
  type RemoteControlComputerNoticeProps,
} from '@canopy/ui-app/remote-control';
import { useBrandOptional } from '@/components/brand-provider';
import type { DirectNotice } from '@/lib/remote-control-direct/remote-control-mode';

export interface DirectNoticeActions {
  /** D2 and refusals: forget the failure and connect again. */
  readonly onRetry: () => void;
  /** D4: open the connect dialog. */
  readonly onPairAgain: () => void;
  /** A newer deployment took over: reload this page. */
  readonly onReload: () => void;
}

export function directNoticeProps(
  notice: DirectNotice,
  productName: string,
  actions: DirectNoticeActions,
): RemoteControlComputerNoticeProps {
  switch (notice.kind) {
    case 'offline':
      return {
        state: 'offline',
        title: `${notice.computerName} is offline`,
        body: `Open ${productName} on that computer to keep working. This page reconnects on its own.`,
      };
    case 'host_unsupported':
      return {
        state: 'host-unsupported',
        title: `Update ${productName} on ${notice.computerName}`,
        body: "That computer's app is too old to connect from the web. Update it, then try again.",
        action: { label: 'Try again', onSelect: actions.onRetry },
      };
    case 'browser_unsupported':
      return {
        state: 'browser-unsupported',
        title: 'Update your browser',
        body: `${REMOTE_CONTROL_LABEL} needs a newer browser to keep your connection encrypted. Update this browser or try another one.`,
      };
    case 'pair_again':
      return {
        state: 'pair-again',
        title: `Pair ${notice.computerName} again`,
        body: `${REMOTE_CONTROL_LABEL} now uses a faster, end-to-end encrypted connection. Pair once more to keep using it.`,
        action: { label: 'Pair again', onSelect: actions.onPairAgain },
      };
    case 'account_unavailable':
      // A notice title, so no full stop; the same sentence the agent tools
      // and the owner's failure message use.
      return {
        state: 'account-unavailable',
        title: `${REMOTE_CONTROL_LABEL} isn't available for this account`,
      };
    case 'reload':
      // Another tab loaded a newer version of the page, whose connection
      // replaced this one; only a reload joins it.
      return {
        state: 'reload',
        title: 'Reload to keep using this page',
        body: `${REMOTE_CONTROL_LABEL} moved to a newer version of this page in another tab.`,
        action: { label: 'Reload', onSelect: actions.onReload },
      };
    case 'failure':
      switch (notice.code) {
        case 'unauthorized':
          return {
            state: 'unauthorized',
            title: `Sign in again to use ${REMOTE_CONTROL_LABEL}`,
          };
        case 'too_many_devices':
          // The connection owner's existing message for the relay's cap.
          return {
            state: 'too-many-devices',
            title: 'This account has too many devices connected',
          };
        default:
          return {
            state: 'failure',
            title: `${REMOTE_CONTROL_LABEL} couldn't connect`,
            action: { label: 'Try again', onSelect: actions.onRetry },
          };
      }
  }
}

export function DirectRemoteControlNotice({
  notice,
  actions,
}: {
  readonly notice: DirectNotice;
  readonly actions: DirectNoticeActions;
}): JSX.Element {
  const productName = useBrandOptional()?.displayName ?? 'the app';
  return (
    <RemoteControlComputerNotice
      {...directNoticeProps(notice, productName, actions)}
      testId="chat-direct-remote-control-notice"
    />
  );
}
