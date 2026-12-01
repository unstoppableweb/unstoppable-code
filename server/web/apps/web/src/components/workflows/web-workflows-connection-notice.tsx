'use client';

import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';
import type { WebCoreConnectionSnapshot } from '@/lib/web-core-client/web-core-connection';

/**
 * Says why cloud runs can't be read or controlled right now. Connecting says
 * nothing: the list shows it is loading. Offline reconnects on its own;
 * closed means the account signed out, and its runs are no longer shown.
 */
export function WebWorkflowsConnectionNotice({
  connection,
}: {
  readonly connection: WebCoreConnectionSnapshot;
}): JSX.Element | null {
  if (connection.state === 'closed') {
    return (
      <Notice intent="attention" data-testid="workflows-connection-closed">
        You&apos;re signed out. Sign in again to see your runs.
      </Notice>
    );
  }
  if (connection.state !== 'offline') return null;
  return (
    <Notice intent="attention" data-testid="workflows-connection-offline">
      Can&apos;t reach the cloud right now. Runs update again once it&apos;s
      back.
    </Notice>
  );
}
