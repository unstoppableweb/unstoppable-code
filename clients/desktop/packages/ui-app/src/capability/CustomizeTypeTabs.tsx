'use client';

import type { JSX } from 'react';
import {
  TabBar,
  type MarketplaceTypeTabsProps,
} from '@canopy/ui-shared/components';
import type { CustomizeMode } from '@canopy/ui-shared/lib';
import { useCustomizeMode } from './CustomizeDiscoveryProvider';
import {
  recommendedConnectorsOpen,
  useRecommendedConnectorCues,
} from './recommended-connector-cues';

const NO_FILTER = {};

/**
 * Customize's tabs, shared by desktop and web: what you have, what was
 * suggested to you, and what you can add. The item type is a filter in the
 * search row's menu. Workflows have their own page (CAN-7691).
 */
export function CustomizeModeTabs({
  value,
  onChange,
}: Pick<MarketplaceTypeTabsProps, 'value' | 'onChange'>): JSX.Element {
  const { mode, setMode, installedCount } = useCustomizeMode();
  // The same read the Recommended tab lists, so the count matches its cards.
  const recommended = useRecommendedConnectorCues(NO_FILTER);
  const recommendedCount =
    recommended === null
      ? undefined
      : recommendedConnectorsOpen(recommended).length;
  // Workflows and Marketplaces are views of their own, outside the tabs.
  const outside = value === 'workflow' || value === 'sources';
  return (
    <div
      className="flex min-w-0 items-stretch"
      data-testid="customize-mode-tabs"
    >
      <div className="min-w-0 flex-1">
        <TabBar<CustomizeMode>
          label="Customize"
          value={mode}
          onChange={(next): void => {
            setMode(next);
            if (outside) onChange('all');
          }}
          items={[
            {
              id: 'installed',
              label: 'Installed',
              count: installedCount,
              countLoading: installedCount === undefined,
            },
            {
              id: 'recommended',
              label: 'Recommended',
              count: recommendedCount,
              countLoading: recommended === null,
            },
            { id: 'available', label: 'Available' },
          ]}
        />
      </div>
    </div>
  );
}
