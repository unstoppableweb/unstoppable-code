'use client';

import { Surface } from '@canopy/ui-shared/primitives/Surface';

import { Heading } from '@canopy/ui-shared/primitives/Heading';
import {
  useCallback,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  DialogModal,
  Notice,
  SearchField,
  SegmentedControl,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import {
  McpConnectFailureText,
  type McpConnectFailure,
} from '../chat/AccountMcpConnection';
import {
  COWORK_MCP_MANAGE_FILTER_EMPTY_LABELS,
  COWORK_MCP_MANAGE_FILTER_LABELS,
  COWORK_MCP_MANAGE_GROUP_LABELS,
  coworkMcpManageCounts,
  coworkMcpManageFilters,
  coworkMcpManageLayout,
  coworkMcpManageLayoutWith,
  coworkMcpManageRows,
  coworkMcpManageView,
  type CoworkMcpManageFilter,
  type CoworkMcpManageLayout,
  type CoworkMcpManageRow,
  type CoworkMcpManageSection,
} from './cowork-mcp-manage-rows';
import {
  CoworkMcpManageServerRow,
  type CoworkMcpManageMenuAction,
  type CoworkMcpManageServerRowProps,
} from './CoworkMcpManageServerRow';
import type {
  CoworkMcpServerItem,
  CoworkMcpServersModel,
} from './use-cowork-mcp-servers';
import { useCoworkMcpSignInSteps } from './use-cowork-mcp-sign-in-steps';

export const COWORK_MCP_MANAGE_RENDER_LIMIT = 100;

export const COWORK_MCP_MANAGE_TITLE = 'MCP servers';
export const COWORK_MCP_MANAGE_SUBTITLE =
  'Turn on the servers your chats can use. Some need you to log in first. You choose which ones a chat uses in Plugins.';
export const COWORK_MCP_MANAGE_EMPTY_LABEL =
  'No MCP servers are available for your account.';
export const COWORK_MCP_MANAGE_FOOTER_NOTE =
  'Turning a server off keeps your login.';
const COWORK_MCP_MANAGE_LOADING_LABEL = 'Checking MCP servers…';
const SEARCH_LABEL = 'Search MCP servers';

export function coworkMcpManageNoMatchLabel(query: string): string {
  return `No servers match “${query}”.`;
}

export function coworkMcpManageTruncatedLabel(
  shown: number,
  total: number,
): string {
  return `Showing ${String(shown)} of ${String(total)} servers. Narrow the search to see the rest.`;
}

export interface CoworkMcpServerSearchEntry {
  readonly item: CoworkMcpServerItem;
  readonly text: string;
}

export function filterCoworkMcpServers(
  entries: readonly CoworkMcpServerSearchEntry[],
  query: string,
): readonly CoworkMcpServerItem[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return entries.map((entry) => entry.item);
  return entries
    .filter((entry) => words.every((word) => entry.text.includes(word)))
    .map((entry) => entry.item);
}

export function coworkMcpServerSearchEntries(
  servers: readonly CoworkMcpServerItem[],
): readonly CoworkMcpServerSearchEntry[] {
  return servers.map((item) => ({
    item,
    text: [
      item.displayName,
      item.description,
      item.configName ?? '',
      item.target.serverKey,
    ]
      .join('\n')
      .toLowerCase(),
  }));
}

export function coworkMcpManageEmptyLabel(
  query: string,
  filter: CoworkMcpManageFilter,
): string {
  if (query !== '') return coworkMcpManageNoMatchLabel(query);
  return filter === 'all'
    ? COWORK_MCP_MANAGE_EMPTY_LABEL
    : COWORK_MCP_MANAGE_FILTER_EMPTY_LABELS[filter];
}

export interface CoworkManageMcpServersDialogProps {
  readonly model: CoworkMcpServersModel;
  readonly onClose: () => void;
}

export function CoworkManageMcpServersDialog({
  model,
  onClose,
}: CoworkManageMcpServersDialogProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CoworkMcpManageFilter>('all');
  const steps = useCoworkMcpSignInSteps(model);
  const deferredQuery = useDeferredValue(query);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const allRows = useMemo(
    () => coworkMcpManageRows(model.servers),
    [model.servers],
  );
  const entries = useMemo(
    () => coworkMcpServerSearchEntries(model.servers),
    [model.servers],
  );
  const rows = useMemo(() => {
    const matched = new Set(
      filterCoworkMcpServers(entries, deferredQuery).map((item) => item.key),
    );
    return allRows.filter((row) => matched.has(row.item.key));
  }, [allRows, deferredQuery, entries]);
  const counts = useMemo(() => coworkMcpManageCounts(rows), [rows]);
  const filters = coworkMcpManageFilters(counts);
  if (!filters.includes(filter)) setFilter('all');
  const activeFilter = filters.includes(filter) ? filter : 'all';
  const trimmedQuery = deferredQuery.trim();
  const layoutId = `${trimmedQuery}\u0000${activeFilter}`;
  const [layout, setLayout] = useState<CoworkMcpManageLayout>(() =>
    coworkMcpManageLayout(layoutId, rows),
  );
  if (layout.id !== layoutId) setLayout(coworkMcpManageLayout(layoutId, rows));
  else {
    const grown = coworkMcpManageLayoutWith(layout, rows);
    if (grown !== layout) setLayout(grown);
  }
  const view = useMemo(
    () =>
      coworkMcpManageView(
        rows,
        layout,
        activeFilter,
        COWORK_MCP_MANAGE_RENDER_LIMIT,
      ),
    [activeFilter, layout, rows],
  );
  const shownCount = Math.min(view.total, COWORK_MCP_MANAGE_RENDER_LIMIT);

  const handleToggle = useCallback(
    (row: CoworkMcpManageRow, on: boolean): void => {
      if (!on) model.turnOff(row.item);
      else steps.begin(row.item, 'turn_on');
    },
    [model, steps],
  );
  const handleReconnect = useCallback(
    (row: CoworkMcpManageRow): void => steps.begin(row.item, 'reconnect'),
    [steps],
  );
  const handleMenuAction = useCallback(
    (row: CoworkMcpManageRow, action: CoworkMcpManageMenuAction): void => {
      if (action === 'sign_out') model.disconnect(row.item);
      else steps.open(row.item, action);
    },
    [model, steps],
  );

  return (
    <>
      <DialogModal
        inset="flush"
        onClose={onClose}
        title={COWORK_MCP_MANAGE_TITLE}
        titleId="cowork-mcp-manage-dialog-title"
        subtitle={COWORK_MCP_MANAGE_SUBTITLE}
        maxWidth="2xl"
        scrollableBody={false}
        minHeight="min(32rem, 85dvh)"
        dataTestId="cowork-mcp-manage-dialog"
        trapFocus
        initialFocusRef={searchRef}
      >
        <div className="flex min-h-0 flex-1 flex-col gap-3 px-6 pt-4">
          <SearchField
            ref={searchRef}
            className="shrink-0"
            value={query}
            onValueChange={setQuery}
            placeholder={SEARCH_LABEL}
            aria-label={SEARCH_LABEL}
            data-testid="cowork-mcp-manage-search"
          />
          <SegmentedControl
            value={activeFilter}
            semantics="toggle"
            label="Show servers"
            onChange={setFilter}
            dataTestId="cowork-mcp-manage-filters"
            options={filters.map((value) => ({
              value,
              label: `${COWORK_MCP_MANAGE_FILTER_LABELS[value]} ${String(counts[value])}`,
              dataTestId: `cowork-mcp-manage-filter-${value}`,
            }))}
          />
          <div
            className="-mx-2.5 min-h-0 flex-1 overflow-y-auto"
            data-testid="cowork-mcp-manage-list"
            data-match-count={view.total}
          >
            {model.callbackError !== null && (
              <div className="px-2.5 pb-2">
                <Notice
                  errorSource="mcp-servers-card-callback-error-cowork-manage-dialog"
                  intent="destructive"
                  role="status"
                  data-testid="mcp-servers-card-callback-error"
                >
                  <McpConnectFailureText failure={model.callbackError} />
                </Notice>
              </div>
            )}
            {model.loading && model.servers.length === 0 ? (
              <p className="px-2.5 text-xs fg-secondary">
                {COWORK_MCP_MANAGE_LOADING_LABEL}
              </p>
            ) : model.error !== null ? (
              <div className="px-2.5 empty:hidden">
                <ErrorBanner
                  errorSource="cowork-manage-mcp-servers-dialog-model"
                  className=""
                  error={model.error}
                />
              </div>
            ) : view.sections.length === 0 ? (
              <p
                className="px-2.5 text-xs fg-secondary"
                data-testid="cowork-mcp-manage-empty"
              >
                {coworkMcpManageEmptyLabel(trimmedQuery, activeFilter)}
              </p>
            ) : (
              view.sections.map((section): JSX.Element => (
                <ManageSection
                  key={section.group}
                  section={section}
                  model={model}
                  onToggle={handleToggle}
                  onReconnect={handleReconnect}
                  onMenuAction={handleMenuAction}
                />
              ))
            )}
            {shownCount < view.total && (
              <p
                className="px-2.5 pb-2 text-xs fg-secondary"
                data-testid="cowork-mcp-manage-truncated"
              >
                {coworkMcpManageTruncatedLabel(shownCount, view.total)}
              </p>
            )}
          </div>
        </div>
        <Surface
          variant="section"
          boundary="top"
          padding="dialog-footer"
          className="shrink-0"
          data-testid="cowork-mcp-manage-footer"
        >
          <p className="text-2xs fg-tertiary">
            {COWORK_MCP_MANAGE_FOOTER_NOTE}
          </p>
        </Surface>
      </DialogModal>
      {steps.element}
    </>
  );
}

interface ManageSectionProps {
  readonly section: CoworkMcpManageSection;
  readonly model: CoworkMcpServersModel;
  readonly onToggle: CoworkMcpManageServerRowProps['onToggle'];
  readonly onReconnect: CoworkMcpManageServerRowProps['onReconnect'];
  readonly onMenuAction: CoworkMcpManageServerRowProps['onMenuAction'];
}

function ManageSection({
  section,
  model,
  onToggle,
  onReconnect,
  onMenuAction,
}: ManageSectionProps): JSX.Element {
  const headingId = `cowork-mcp-manage-${section.group}`;
  return (
    <section
      aria-labelledby={headingId}
      className="pb-2"
      data-testid={`cowork-mcp-manage-section-${section.group}`}
    >
      <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2">
        <Heading
          level={3}
          variant="label"
          tone={section.group === 'attention' ? 'warning' : undefined}
          id={headingId}
        >
          {COWORK_MCP_MANAGE_GROUP_LABELS[section.group]}
        </Heading>
        <span className="text-xs fg-tertiary">{section.rows.length}</span>
      </div>
      <ul>
        {section.rows.map((row): JSX.Element => (
          <CoworkMcpManageServerRow
            key={row.item.key}
            row={row}
            error={model.rowError(row.item) ?? rowStartError(model, row.item)}
            onToggle={onToggle}
            onReconnect={onReconnect}
            onCancelSignIn={(target): void =>
              model.cancelAuthorization(target.item.key)
            }
            onMenuAction={onMenuAction}
          />
        ))}
      </ul>
    </section>
  );
}

function rowStartError(
  model: CoworkMcpServersModel,
  item: CoworkMcpServerItem,
): McpConnectFailure | null {
  const row = model.rowState(item);
  return row === undefined || row.error === null
    ? null
    : { message: row.error, code: row.errorCode };
}
