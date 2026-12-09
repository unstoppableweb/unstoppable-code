'use client';

// The `/chat` states for the computer this browser controls directly
// (CAN-5985 D1–D5), drawn by the shared notice in the sidebar footer where
// the computer's rows would be. The copy is the approved web copy; D5 shows
// only when billing is on (the token route answers `entitlement_denied` only
// then). D5 names no plan: the code means the account may not use Remote
// Control, and there is no plan that adds it (CAN-7493). The sidebar also
// says when an online computer waits to be paired or connected, while the
// computer is connecting, and when its rows could not be read, so the
// Projects list is never silently empty (`resolveDirectSidebarNotice`).

import type { JSX } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  RemoteControlComputerNotice,
  type RemoteControlComputerNoticeProps,
} from '@canopy/ui-app/remote-control';
import { useBrandOptional } from '@/components/brand-provider';
import type { DirectSidebarNotice } from '@/lib/remote-control-direct/remote-control-mode';

/**
 * How long a computer may take to connect before the rail says so. Under it,
 * a quick connection shows its rows without a notice flashing first.
 */
export const DIRECT_CONNECTING_NOTICE_DELAY_MS = 1_500;

export interface DirectNoticeActions {
  /** D2 and refusals: forget the failure and connect again. */
  readonly onRetry: () => void;
  /** D4: open the connect dialog. */
  readonly onPairAgain: () => void;
  /** A newer deployment took over: reload this page. */
  readonly onReload: () => void;
  /** The computer's rows failed to read: read them again. */
  readonly onRetryRows: () => void;
  /** Connecting is taking too long: open the session and read again. */
  readonly onReconnect: () => void;
}

export function directNoticeProps(
  notice: DirectSidebarNotice,
  productName: string,
  actions: DirectNoticeActions,
): RemoteControlComputerNoticeProps {
  switch (notice.kind) {
    case 'pair_computer':
      // The account's computer is online, but this browser controls none:
      // the connect dialog pairs it, or connects to it when already paired.
      if (notice.computerName === null)
        return {
          state: 'pair-computer',
          title: 'Connect a computer to this browser',
          body: 'Its projects show here once it’s connected.',
          action: { label: 'Connect', onSelect: actions.onPairAgain },
        };
      return notice.paired
        ? {
            state: 'pair-computer',
            title: `Connect to ${notice.computerName}`,
            body: 'Its projects show here once it’s connected.',
            action: { label: 'Connect', onSelect: actions.onPairAgain },
          }
        : {
            state: 'pair-computer',
            title: `Pair ${notice.computerName} with this browser`,
            body: 'Its projects show here once it’s paired.',
            action: { label: 'Pair', onSelect: actions.onPairAgain },
          };
    case 'connecting': {
      // No action at first: the connection retries on its own, and another
      // read would only add work to a computer that is already slow to
      // answer. Once it has taken longer than a slow load, Try again.
      const title = notice.reconnecting
        ? `Reconnecting to ${notice.computerName}…`
        : `Connecting to ${notice.computerName}…`;
      const state = notice.reconnecting ? 'reconnecting' : 'connecting';
      return notice.stalled === true
        ? {
            state,
            title,
            body: 'This is taking longer than usual.',
            action: { label: 'Try again', onSelect: actions.onReconnect },
          }
        : { state, title };
    }
    case 'rows_unavailable':
      return {
        state: 'rows-unavailable',
        title: `Couldn’t load projects from ${notice.computerName}`,
        action: { label: 'Try again', onSelect: actions.onRetryRows },
      };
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
            title: `Log in again to use ${REMOTE_CONTROL_LABEL}`,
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
  readonly notice: DirectSidebarNotice;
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
