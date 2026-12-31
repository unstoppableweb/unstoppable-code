'use client';

import type { JSX } from 'react';
import { DetailEntityTypeProvider } from '@canopy/ui-shared/components';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { REMOTE_CONTROL_MARKETPLACE_HEADING } from './marketplace-detail-breadcrumbs';
import { RemoteControlPluginsConnectPrompt } from './remote-control-plugins-connect-prompt';

export function RemoteControlCollectionDetail(): JSX.Element {
  return (
    <main
      className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid="remote-control-collection-detail-page"
    >
      <Heading level={1} variant="page" className="sr-only">
        {REMOTE_CONTROL_MARKETPLACE_HEADING}
      </Heading>
      <DetailEntityTypeProvider kind="collection">
        <div
          className="flex flex-col items-center gap-6 py-10"
          data-testid="remote-control-collection-detail-connect"
        >
          <RemoteControlPluginsConnectPrompt remoteControlEntitled />
        </div>
      </DetailEntityTypeProvider>
    </main>
  );
}
