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

export function CustomizeModeTabs({
  value,
  onChange,
}: Pick<MarketplaceTypeTabsProps, 'value' | 'onChange'>): JSX.Element {
  const { mode, setMode, installedCount } = useCustomizeMode();
  const recommended = useRecommendedConnectorCues(NO_FILTER);
  const recommendedCount =
    recommended === null
      ? undefined
      : recommendedConnectorsOpen(recommended).length;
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
