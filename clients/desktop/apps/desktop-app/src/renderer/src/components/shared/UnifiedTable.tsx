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
  /** @deprecated Compatibility alias retained for older tests/callers. */
  showBundleKind?: boolean;
  loading?: boolean;
  defaultSelectedFilter?: UnifiedTableSelectedFilter;
  hideSelectionSummary?: boolean;
  providerIconScope?: ProviderSupportScope;
  autoFocusSearch?: boolean;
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

/** Desktop compatibility facade over the shared pure display component. */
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
      renderMcpLogo={renderMcpLogo}
      renderAppLogo={renderAppLogo}
      toolbarTrailing={toolbarTrailing}
      selectionCopy={selectionCopy}
      // Session replay records the rows as a same-size placeholder: opening a
      // picker inserts the whole list at once, which the recorder would
      // otherwise serialize and mask in one long task.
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

/**
 * The shared short picker list with the desktop's MCP logos: the same rows
 * as `UnifiedTable`, as a search and a tick list.
 */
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
      // As the table: opening a picker inserts the whole list at once.
      blockRowsFromReplay
    />
  );
}
