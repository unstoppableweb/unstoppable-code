'use client';

import type { JSX } from 'react';
import { CustomizeRowSplitButton } from '@canopy/ui-shared/components';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { customizeRowAction } from '@canopy/ui-app/capability';

export function RemoteControlTileAddAction({
  tile,
  noun,
  add,
}: {
  tile: UnifiedPluginEntry;
  noun: string;
  add?: () => void;
}): JSX.Element {
  const action = customizeRowAction({
    entry: tile,
    installed: false,
    ...(add ? { add } : {}),
    statuses: [],
    pendingKeys: new Set(),
  });
  return (
    <CustomizeRowSplitButton
      entryName={`this ${noun}`}
      idPrefix={`remote-control-detail-add-${tile.id}`}
      action={{ ...action, accessibleName: `Add this ${noun}` }}
      items={[]}
    />
  );
}
