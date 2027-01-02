import { useMemo, type JSX, type ReactNode } from 'react';
import {
  UnifiedChoiceList as SharedUnifiedChoiceList,
  UnifiedTable as SharedUnifiedTable,
  type ProviderSupportScope,
  type SelectionTableCopy,
  type UnifiedTableSelectedFilter,
  type UnifiedTableRow as SharedUnifiedTableRow,
} from '@canopy/ui-shared';
import type {
  SourceOption,
  UnifiedTableRow,
} from '../../hooks/useUnifiedTableData';
import { BrandLogo } from '../BrandLogo';
import { McpServerLogo } from './McpServerLogo';

export interface UnifiedTableProps {
  rows: UnifiedTableRow[];
  sourceOptions: SourceOption[];
  selectedKeys: Set<string>;
  onToggle: (key: string) => void;
  onView: (row: UnifiedTableRow) => void;
  showCollectionKind?: boolean;
  showBundleKind?: boolean;
  loading?: boolean;
  defaultSelectedFilter?: UnifiedTableSelectedFilter;
  hideSelectionSummary?: boolean;
  providerIconScope?: ProviderSupportScope;
  autoFocusSearch?: boolean;
  actionsWidth?: string;
  toolbarTrailing?: ReactNode;
  selectionCopy?: SelectionTableCopy;
}

function renderMcpLogo(row: SharedUnifiedTableRow): JSX.Element {
  return (
    <McpServerLogo
      curatedKey={row.curatedKey}
      logoUrl={row.logoUrl}
      size={16}
      fallback="monogram"
      name={row.name}
      imgTestId="unified-table-mcp-logo"
    />
  );
}

function renderAppLogo(): JSX.Element {
  return <BrandLogo className="shrink-0 fg-secondary" width={12} height={12} />;
}

export function UnifiedTable({
  rows,
  sourceOptions,
  selectedKeys,
  onToggle,
  onView,
  showCollectionKind,
  showBundleKind,
  loading,
  defaultSelectedFilter,
  hideSelectionSummary,
  providerIconScope,
  autoFocusSearch,
  actionsWidth,
  toolbarTrailing,
  selectionCopy,
}: UnifiedTableProps): JSX.Element {
  const rowsByKey = useMemo(
    () => new Map(rows.map((row) => [row.key, row])),
    [rows],
  );
  return (
    <SharedUnifiedTable
      rows={rows}
      sourceOptions={sourceOptions}
      selectedKeys={selectedKeys}
      onToggle={onToggle}
      onView={(row): void => {
        const desktopRow = rowsByKey.get(row.key);
        if (desktopRow) onView(desktopRow);
      }}
      showCollectionKind={showCollectionKind ?? showBundleKind ?? false}
      loading={loading}
      defaultSelectedFilter={defaultSelectedFilter}
      hideSelectionSummary={hideSelectionSummary}
      providerIconScope={providerIconScope}
      autoFocusSearch={autoFocusSearch}
      actionsWidth={actionsWidth}
      renderMcpLogo={renderMcpLogo}
      renderAppLogo={renderAppLogo}
      toolbarTrailing={toolbarTrailing}
      selectionCopy={selectionCopy}
      blockRowsFromReplay
    />
  );
}

export interface UnifiedChoiceListProps {
  rows: UnifiedTableRow[];
  selectedKeys: Set<string>;
  onToggle: (key: string) => void;
  loading?: boolean;
  autoFocusSearch?: boolean;
  selectionCopy?: SelectionTableCopy;
}

export function UnifiedChoiceList({
  rows,
  selectedKeys,
  onToggle,
  loading,
  autoFocusSearch,
  selectionCopy,
}: UnifiedChoiceListProps): JSX.Element {
  return (
    <SharedUnifiedChoiceList
      rows={rows}
      selectedKeys={selectedKeys}
      onToggle={onToggle}
      loading={loading}
      autoFocusSearch={autoFocusSearch}
      renderMcpLogo={renderMcpLogo}
      selectionCopy={selectionCopy}
      blockRowsFromReplay
    />
  );
}
