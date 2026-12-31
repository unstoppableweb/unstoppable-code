import type { JSX } from 'react';
import { TabBar } from '../primitives/TabBar';
import {
  marketplaceTypeTabs,
  type MarketplaceTypeTab,
  type MarketplaceTypeTabId,
} from '../lib/marketplace-type-tabs';

const DEFAULT_TABS = marketplaceTypeTabs();

export interface MarketplaceTypeTabsProps {
  readonly value: MarketplaceTypeTabId;
  readonly onChange: (tab: MarketplaceTypeTabId) => void;
  readonly tabs?: readonly MarketplaceTypeTab[];
  readonly className?: string;
}

export function MarketplaceTypeTabs({
  value,
  onChange,
  tabs = DEFAULT_TABS,
  className,
}: MarketplaceTypeTabsProps): JSX.Element {
  return (
    <TabBar
      items={tabs.map((tab) => ({
        id: tab.id,
        label: tab.label,
        dataTestId: `plugins-type-tab-${tab.id}`,
      }))}
      value={value}
      onChange={(next): void => onChange(next)}
      label="Capability type"
      scrollable
      dataTestId="plugins-type-tabs"
      className={className}
    />
  );
}
