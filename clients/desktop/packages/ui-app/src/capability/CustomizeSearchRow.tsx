import type { JSX } from 'react';
import {
  PageSearchRow,
  type MarketplaceSearchFieldProps,
} from '@canopy/ui-shared/components';
import { SearchField } from '@canopy/ui-shared/primitives/SearchField';
import type {
  InstalledStatusFilterValue,
  MarketplaceTypeTab,
  MarketplaceTypeTabId,
} from '@canopy/ui-shared/lib';
import {
  CustomizeDiscoveryFilterMenu,
  type CustomizeDiscoveryFilterMenuProps,
  type CustomizeWorkflowFilters,
} from './CustomizeDiscoveryFilterMenu';
import { useCustomizeMode } from './CustomizeDiscoveryProvider';

export interface CustomizeSearchRowProps {
  readonly tab: MarketplaceTypeTabId;
  readonly search: Omit<MarketplaceSearchFieldProps, 'className'>;
  readonly installedStatusFilter?: InstalledStatusFilterValue | null;
  readonly tabs?: readonly MarketplaceTypeTab[];
  readonly onTabChange?: (tab: MarketplaceTypeTabId) => void;
  readonly onInstalledStatusFilterChange?: (
    value: InstalledStatusFilterValue | null,
  ) => void;
  readonly discovery?: CustomizeDiscoveryFilterMenuProps;
  readonly workflowFilters?: CustomizeWorkflowFilters;
  readonly className?: string;
}

export function CustomizeSearchRow({
  tab,
  tabs,
  onTabChange,
  search,
  installedStatusFilter,
  onInstalledStatusFilterChange,
  discovery,
  workflowFilters,
  className,
}: CustomizeSearchRowProps): JSX.Element {
  const { mode } = useCustomizeMode();
  const unused = mode === 'recommended' && tab !== 'workflow';
  return (
    <PageSearchRow
      testId="customize-search-row"
      className={unused ? `hidden ${className ?? ''}` : className}
    >
      <div className="min-w-48 flex-1">
        <SearchField
          ref={search.inputRef}
          value={search.value}
          onValueChange={search.onChange}
          onEscapeEmpty={search.onEscapeEmpty}
          aria-label={search.ariaLabel}
          placeholder="Search skills, plugins and MCP servers"
          clearLabel={search.clearAriaLabel}
          data-testid={search.testId}
          clearTestId={search.clearTestId}
        />
      </div>
      <CustomizeDiscoveryFilterMenu
        {...discovery}
        tab={tab}
        tabs={tabs}
        onTabChange={onTabChange}
        installedStatusFilter={installedStatusFilter ?? null}
        onInstalledStatusFilterChange={onInstalledStatusFilterChange}
        {...(tab === 'workflow' && workflowFilters ? { workflowFilters } : {})}
      />
    </PageSearchRow>
  );
}
