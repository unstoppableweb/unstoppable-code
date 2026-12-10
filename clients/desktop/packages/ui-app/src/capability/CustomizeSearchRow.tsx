import type { JSX } from 'react';
import {
  MarketplaceSearchField,
  PageSearchRow,
  type MarketplaceSearchFieldProps,
} from '@canopy/ui-shared/components';
import type {
  InstalledStatusFilterValue,
  MarketplaceTypeTabId,
} from '@canopy/ui-shared/lib';
import {
  CustomizeDiscoveryFilterMenu,
  type CustomizeDiscoveryFilterMenuProps,
  type CustomizeWorkflowFilters,
} from './CustomizeDiscoveryFilterMenu';
import { CustomizeFilterPills } from './CustomizeFilterPills';

export interface CustomizeSearchRowProps {
  readonly tab: MarketplaceTypeTabId;
  /** The row owns the field's placement. */
  readonly search: Omit<MarketplaceSearchFieldProps, 'className'>;
  /** `null` or omitted is Any status. */
  readonly installedStatusFilter?: InstalledStatusFilterValue | null;
  /** Omit to render the search alone. */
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

/**
 * The Customize search with its Installed status filter beside it, shared by
 * desktop and web (CAN-4838). The filter shows only on tabs whose Installed
 * rows carry a status.
 */
export function CustomizeSearchRow({
  tab,
  search,
  installedStatusFilter,
  onInstalledStatusFilterChange,
  discovery,
  workflowFilters,
  className,
}: CustomizeSearchRowProps): JSX.Element {
  return (
    <PageSearchRow testId="customize-search-row" className={className}>
      {/* The search takes the row; the status filter follows it. */}
      <MarketplaceSearchField {...search} />
      <CustomizeFilterPills
        tab={tab}
        installedStatusFilter={installedStatusFilter ?? null}
        onInstalledStatusFilterChange={onInstalledStatusFilterChange}
      />
      <CustomizeDiscoveryFilterMenu
        {...discovery}
        tab={tab}
        {...(tab === 'workflow' && workflowFilters ? { workflowFilters } : {})}
      />
    </PageSearchRow>
  );
}
