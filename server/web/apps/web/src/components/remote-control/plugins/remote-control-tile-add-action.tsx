'use client';

import type { JSX } from 'react';
import { CustomizeRowSplitButton } from '@canopy/ui-shared/components';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { customizeRowAction } from '@canopy/ui-app/capability';

/**
 * A Portal detail page's primary: the tile's Add split control. `add` opens
 * the desktop app; without it (no handoff from this browser) Add reads the
 * tile's own reason, so the page never offers a different primary.
 */
export function RemoteControlTileAddAction({
  tile,
  noun,
  add,
}: {
  tile: UnifiedPluginEntry;
  /** `agent`, `automation`: its labels keep the item's name out of replay. */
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
      // The page's title names it.
      entryName={`this ${noun}`}
      idPrefix={`remote-control-detail-add-${tile.id}`}
      action={{ ...action, accessibleName: `Add this ${noun}` }}
      items={[]}
    />
  );
}
