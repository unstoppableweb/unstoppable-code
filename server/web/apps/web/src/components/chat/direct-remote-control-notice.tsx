'use client';

import type { JSX } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  RemoteControlComputerNotice,
  type RemoteControlComputerNoticeProps,
} from '@canopy/ui-app/remote-control';
import { useBrandOptional } from '@/components/brand-provider';
import type { DirectSidebarNotice } from '@/lib/remote-control-direct/remote-control-mode';

export const DIRECT_CONNECTING_NOTICE_DELAY_MS = 1_500;

export interface DirectNoticeActions {
  readonly onRetry: () => void;
  readonly onPairAgain: () => void;
  readonly onReload: () => void;
  readonly onRetryRows: () => void;
  readonly onReconnect: () => void;
  readonly onCloseComputer: () => void;
  readonly onOpenFiles?: (() => void) | undefined;
}

export function directNoticeProps(
  notice: DirectSidebarNotice,
  productName: string,
  actions: DirectNoticeActions,
  organizationSelected = false,
  sharesChats = false,
): RemoteControlComputerNoticeProps {
  const filesPlace = organizationSelected ? 'under Personal' : 'here';
  switch (notice.kind) {
    case 'pair_computer':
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
    case 'files_only':
      if (actions.onOpenFiles === undefined)
        return {
          state: 'files-only',
          title: sharesChats
            ? `${notice.computerName} shares files and chats`
            : `${notice.computerName} has no files to open yet`,
          body: sharesChats
            ? 'Its projects have no worktrees yet.'
            : "Its projects have no worktrees yet. Chats aren't available from this computer.",
        };
      return {
        state: 'files-only',
        title: `${notice.computerName} shares files ${sharesChats ? 'and chats' : 'only'}`,
        body: sharesChats
          ? `Browse its projects' files and read this browser's chats ${filesPlace}. You can't send messages yet.`
          : `Browse its projects' files ${filesPlace}. Chats aren't available from this computer.`,
        action: {
          label: 'Open files',
          onSelect: actions.onOpenFiles,
          variant: 'secondary',
        },
      };
    case 'files_only_empty':
      return {
        state: 'files-only-empty',
        title: `No projects to browse on ${notice.computerName}`,
      };
    case 'files_unavailable':
      return {
        state: 'files-unavailable',
        title: `Couldn’t load files from ${notice.computerName}`,
        action: { label: 'Try again', onSelect: actions.onRetryRows },
      };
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
        body: `This browser no longer has access to ${notice.computerName}. Pair it again to use it here.`,
        action: { label: 'Pair again', onSelect: actions.onPairAgain },
        onClose: actions.onCloseComputer,
      };
    case 'account_unavailable':
      return {
        state: 'account-unavailable',
        title: `${REMOTE_CONTROL_LABEL} isn't available for this account`,
      };
    case 'reload':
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
  organizationSelected,
  sharesChats,
}: {
  readonly notice: DirectSidebarNotice;
  readonly actions: DirectNoticeActions;
  readonly organizationSelected: boolean;
  readonly sharesChats: boolean;
}): JSX.Element {
  const productName = useBrandOptional()?.displayName ?? 'the app';
  return (
    <RemoteControlComputerNotice
      {...directNoticeProps(
        notice,
        productName,
        actions,
        organizationSelected,
        sharesChats,
      )}
      testId="chat-direct-remote-control-notice"
    />
  );
}
