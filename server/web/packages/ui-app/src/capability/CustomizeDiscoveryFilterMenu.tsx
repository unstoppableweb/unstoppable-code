'use client';
import type { InstalledItemStatus } from '@canopy/protocol/installed-items';

import { useEffect, type JSX } from 'react';
import {
  FilterMenuButton,
  MenuItem,
  MenuItemIcon,
  pageFilter,
  pipelineFilterDimensions,
  withPipelineFilterValue,
} from '@canopy/ui-shared/components';
import {
  CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS,
  customizeSourceOptions,
  DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
  INSTALLED_ITEM_STATUS_COPY,
  NO_CUSTOMIZE_PICKS,
  toggledPick,
  INSTALLED_ITEM_STATUS_ORDER,
  type CustomizeDiscoveryFilters,
  type CustomizeDiscoveryHarness,
  type CustomizeSourceKind,
  type InstalledStatusFilterValue,
  type MarketplaceTypeTab,
  type MarketplaceTypeTabId,
} from '@canopy/ui-shared/lib';
import {
  DEFAULT_PIPELINE_FILTERS,
  type PipelineFilterValues,
} from '@canopy/ui-shared/lib/pipeline-filter-values';
import type { PipelineSourceBadgeKey } from '@canopy/ui-shared/lib/pipeline-source-badges';
import {
  useCustomizeDiscoveryFilters,
  useCustomizeDiscoverySourceOptions,
  useCustomizeMode,
} from './CustomizeDiscoveryProvider';
import { customizeTabHasInstalledStatuses } from './customizeSections';

export interface CustomizeDiscoveryFilterMenuProps {
  readonly appName?: string;
  readonly onFiltersChanged?: () => void;
  readonly onAddHarness?: () => void;
  readonly onManageMarketplaces?: () => void;
  readonly workflowFilters?: CustomizeWorkflowFilters;
  readonly tab?: MarketplaceTypeTabId;
  readonly tabs?: readonly MarketplaceTypeTab[];
  readonly onTabChange?: (tab: MarketplaceTypeTabId) => void;
  readonly installedStatusFilter?: InstalledStatusFilterValue | null;
  readonly onInstalledStatusFilterChange?: (
    value: InstalledStatusFilterValue | null,
  ) => void;
}

export interface CustomizeWorkflowFilters {
  readonly values: PipelineFilterValues;
  readonly onChange: (values: PipelineFilterValues) => void;
  readonly sources?: readonly PipelineSourceBadgeKey[];
}

const TEST_ID = 'customize-discovery-filter';
const NOT_A_TYPE = new Set(['all', 'workflow', 'sources']);
const STATUS_OPTIONS = INSTALLED_ITEM_STATUS_ORDER.map((status) => ({
  value: status,
  label: INSTALLED_ITEM_STATUS_COPY[status].label,
}));

export function CustomizeDiscoveryFilterMenu({
  appName,
  onFiltersChanged,
  onAddHarness,
  onManageMarketplaces,
  workflowFilters,
  tab,
  tabs,
  onTabChange,
  installedStatusFilter,
  onInstalledStatusFilterChange,
}: CustomizeDiscoveryFilterMenuProps): JSX.Element {
  const { filters, setFilters } = useCustomizeDiscoveryFilters();
  const sourceOptions = useCustomizeDiscoverySourceOptions();
  const { mode, picks, setPicks } = useCustomizeMode();
  const pick = (next: typeof picks): void => {
    setPicks(next);
    onFiltersChanged?.();
  };
  const change = (next: CustomizeDiscoveryFilters): void => {
    setFilters(next);
    onFiltersChanged?.();
  };
  const modal = tab !== 'workflow';
  const types = modal ? (tabs ?? []).filter((t) => !NOT_A_TYPE.has(t.id)) : [];
  const hostType = types.find((t) => t.id === tab)?.id;
  const statusShown =
    modal &&
    mode === 'installed' &&
    tab !== undefined &&
    customizeTabHasInstalledStatuses(tab);
  const sources = [
    ...sourceOptions,
    ...picks.sources.filter((source) => !sourceOptions.includes(source)),
  ];
  const hostStatus =
    installedStatusFilter == null ||
    installedStatusFilter === 'update-available'
      ? undefined
      : installedStatusFilter;
  useEffect(() => {
    if (hostType === undefined && installedStatusFilter == null) return;
    onInstalledStatusFilterChange?.(null);
    if (hostType !== undefined) onTabChange?.('all');
    setPicks({
      ...picks,
      ...(hostType === undefined ? {} : { types: [hostType] }),
      ...(hostStatus === undefined || picks.statuses.includes(hostStatus)
        ? {}
        : { statuses: [...picks.statuses, hostStatus] }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostType, installedStatusFilter]);
  const groups = [
    ...(types.length > 0
      ? [
          pageFilter<MarketplaceTypeTabId>({
            key: 'type',
            groupIcon: null,
            title: 'Type',
            anyLabel: 'Any type',
            multiple: true,
            options: types.map((t) => ({ value: t.id, label: t.label })),
            selected: picks.types,
            onToggle: (value): void =>
              pick({ ...picks, types: toggledPick(picks.types, value) }),
            onClear: (): void => pick({ ...picks, types: [] }),
            testId: `${TEST_ID}-type`,
          }),
        ]
      : []),
    ...(modal
      ? [
          pageFilter<CustomizeSourceKind>({
            key: 'from',
            groupIcon: null,
            title: 'From',
            anyLabel: 'Anyone',
            multiple: true,
            options: customizeSourceOptions(mode, appName),
            selected: picks.from,
            onToggle: (value): void =>
              pick({ ...picks, from: toggledPick(picks.from, value) }),
            onClear: (): void => pick({ ...picks, from: [] }),
            testId: `${TEST_ID}-from`,
          }),
        ]
      : []),
    pageFilter<CustomizeDiscoveryHarness>({
      key: 'harness',
      groupIcon: null,
      title: 'Harness',
      anyLabel: 'Any harness',
      multiple: true,
      options: CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS,
      selected: filters.harnesses,
      onToggle: (value): void =>
        change({
          ...filters,
          harnesses: filters.harnesses.includes(value)
            ? filters.harnesses.filter((harness) => harness !== value)
            : [...filters.harnesses, value],
        }),
      onClear: (): void => change({ ...filters, harnesses: [] }),
      testId: `${TEST_ID}-harness`,
    }),
    ...(statusShown
      ? [
          pageFilter<InstalledItemStatus>({
            key: 'status',
            groupIcon: null,
            title: 'Status',
            anyLabel: 'Any status',
            multiple: true,
            options: STATUS_OPTIONS,
            selected: picks.statuses,
            onToggle: (value): void =>
              pick({
                ...picks,
                statuses: toggledPick(picks.statuses, value),
              }),
            onClear: (): void => pick({ ...picks, statuses: [] }),
            testId: `${TEST_ID}-status`,
          }),
        ]
      : []),
    ...(modal && sources.length > 0
      ? [
          pageFilter<string>({
            key: 'marketplace',
            groupIcon: null,
            title: 'Marketplace',
            anyLabel: 'Any marketplace',
            multiple: true,
            options: sources.map((source) => ({
              value: source,
              label: source,
            })),
            selected: picks.sources,
            onToggle: (value): void =>
              pick({ ...picks, sources: toggledPick(picks.sources, value) }),
            onClear: (): void => pick({ ...picks, sources: [] }),
            testId: `${TEST_ID}-source`,
          }),
        ]
      : []),
    ...(workflowFilters
      ? pipelineFilterDimensions(workflowFilters.sources).map((dimension) => {
          const picked = workflowFilters.values[dimension.key];
          const set = (value: string): void => {
            workflowFilters.onChange(
              withPipelineFilterValue(
                workflowFilters.values,
                dimension.key,
                value,
              ),
            );
            onFiltersChanged?.();
          };
          return pageFilter<string>({
            key: dimension.key,
            groupIcon: null,
            title: dimension.title,
            anyLabel: dimension.anyLabel,
            options: dimension.options,
            selected: picked === 'all' ? [] : [picked],
            onToggle: (value): void => set(value === picked ? 'all' : value),
            onClear: (): void => set('all'),
            testId: `${TEST_ID}-workflow-${dimension.key}`,
          });
        })
      : []),
  ];
  return (
    <FilterMenuButton
      testId={TEST_ID}
      groups={groups.map((filter) => filter.group)}
      onClearAll={(): void => {
        setPicks(NO_CUSTOMIZE_PICKS);
        setFilters(DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS);
        if (workflowFilters) workflowFilters.onChange(DEFAULT_PIPELINE_FILTERS);
        onFiltersChanged?.();
      }}
      footer={
        onManageMarketplaces || onAddHarness ? (
          <>
            {onManageMarketplaces && (
              <MenuItem
                data-testid={`${TEST_ID}-manage-marketplaces`}
                onClick={onManageMarketplaces}
              >
                <MenuItemIcon />
                <span className="truncate">Manage marketplaces</span>
              </MenuItem>
            )}
            {onAddHarness && (
              <MenuItem
                data-testid={`${TEST_ID}-add-harness`}
                onClick={onAddHarness}
              >
                <MenuItemIcon />
                <span className="truncate">Connect a harness</span>
              </MenuItem>
            )}
          </>
        ) : undefined
      }
    />
  );
}
