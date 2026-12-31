'use client';

import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';
import type { WebCoreConnectionSnapshot } from '@/lib/web-core-client/web-core-connection';

export function WebWorkflowsConnectionNotice({
  connection,
}: {
  readonly connection: WebCoreConnectionSnapshot;
}): JSX.Element | null {
  if (connection.state === 'closed') {
    return (
      <Notice intent="attention" data-testid="workflows-connection-closed">
        You&apos;re signed out. Log in again to see your runs.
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
