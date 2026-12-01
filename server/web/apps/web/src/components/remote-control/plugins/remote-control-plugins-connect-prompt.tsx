'use client';

import type { JSX } from 'react';
import Link from 'next/link';
import { Notice, noticeButtonClassName } from '@canopy/ui-shared/components';

/** Where an account without Remote Control goes to change plan. */
export const REMOTE_CONTROL_PLANS_HREF = '/account/billing';

/**
 * Where a desktop is connected: the `/chat` connect dialog's deep link
 * (CAN-2357). Portal pairing codes are retired (CAN-5986).
 */
const CONNECT_DESKTOP_HREF = '/chat?pair=1';

interface RemoteControlPluginsConnectPromptProps {
  /**
   * The account may connect a desktop: link to the connect dialog.
   * Otherwise its plan lacks Remote Control: point at plans instead.
   */
  readonly remoteControlEntitled: boolean;
}

const linkClassName =
  'focus-ring rounded text-s font-medium underline underline-offset-2 transition-colors hover:fg-primary';

/**
 * The Plugins section's in-place "connect your desktop" state (CAN-2989).
 * Flag-on rows stay in the rail for every account; this is what the content
 * area says when there is no paired desktop to browse.
 */
export function RemoteControlPluginsConnectPrompt({
  remoteControlEntitled,
}: RemoteControlPluginsConnectPromptProps): JSX.Element {
  return (
    <div
      className="flex flex-col items-center gap-6 py-10"
      data-testid="remote-control-plugins-connect"
    >
      {remoteControlEntitled ? (
        <>
          <p className="max-w-md text-center text-s fg-secondary">
            The Plugins section browses the plugin inventory of your paired
            desktop. Connect your desktop to get started.
          </p>
          <Link
            href={CONNECT_DESKTOP_HREF}
            className={linkClassName}
            data-testid="remote-control-plugins-pair"
          >
            Connect desktop
          </Link>
        </>
      ) : (
        <>
          <p className="max-w-md text-center text-s fg-secondary">
            The Plugins section browses the plugin inventory of your paired
            desktop. Connecting a desktop needs a plan with Remote control.
          </p>
          <Link
            href={REMOTE_CONTROL_PLANS_HREF}
            className={linkClassName}
            data-testid="remote-control-plugins-upgrade"
          >
            View plans
          </Link>
        </>
      )}
    </div>
  );
}

/**
 * The same state as {@link RemoteControlPluginsConnectPrompt}, demoted to a notice
 * above a Marketplace that lists the account's own MCP servers (REG-3007).
 */
export function RemoteControlPluginsConnectBanner({
  remoteControlEntitled,
}: RemoteControlPluginsConnectPromptProps): JSX.Element {
  if (!remoteControlEntitled)
    return (
      <Notice
        role="none"
        title="Connecting a desktop needs a plan with Remote control."
        data-testid="remote-control-plugins-connect"
        actions={
          <Link
            href={REMOTE_CONTROL_PLANS_HREF}
            className={noticeButtonClassName()}
            data-testid="remote-control-plugins-upgrade"
          >
            View plans
          </Link>
        }
      >
        MCP servers on your account are listed below.
      </Notice>
    );
  return (
    <Notice
      role="none"
      title="Connect your desktop."
      data-testid="remote-control-plugins-connect"
      actions={
        <Link
          href={CONNECT_DESKTOP_HREF}
          className={noticeButtonClassName('primary')}
          data-testid="remote-control-plugins-pair"
        >
          Connect desktop
        </Link>
      }
    >
      Its plugins, skills, and workflows appear here once it is paired.
    </Notice>
  );
}
