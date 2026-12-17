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
  /** The row owns the field's placement. */
  readonly search: Omit<MarketplaceSearchFieldProps, 'className'>;
  /** `null` or omitted is Any status. */
  readonly installedStatusFilter?: InstalledStatusFilterValue | null;
  /** The item types the Filter menu's Type offers; omit to hide Type. */
  readonly tabs?: readonly MarketplaceTypeTab[];
  readonly onTabChange?: (tab: MarketplaceTypeTabId) => void;
  /** Omit where the host cannot filter by item status. */
  readonly onInstalledStatusFilterChange?: (
    value: InstalledStatusFilterValue | null,
  ) => void;
  /** The host's links for Customize's filter menu (CAN-6809). */
  readonly discovery?: CustomizeDiscoveryFilterMenuProps;
  /**
   * New Customize: the Workflows tab's Source, Scope and Trigger, which the
   * filter menu shows on that tab alone.
   */
  readonly workflowFilters?: CustomizeWorkflowFilters;
  readonly className?: string;
}

/** The Customize search and its one Filter menu, shared by desktop and web. */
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
  // Recommended is a short list that neither the search nor a filter
  // narrows. Hidden, not unmounted: the menu still takes a host's filters.
  const unused = mode === 'recommended' && tab !== 'workflow';
  return (
    <PageSearchRow
      testId="customize-search-row"
      className={unused ? `hidden ${className ?? ''}` : className}
    >
      {/* The plain field, as every other list page's search. */}
      <div className="min-w-48 flex-1">
        <SearchField
          ref={search.inputRef}
          value={search.value}
          onValueChange={search.onChange}
          onEscapeEmpty={search.onEscapeEmpty}
          aria-label={search.ariaLabel}
          // "Search {things}" (docs/design/search.md), not the page's name.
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
