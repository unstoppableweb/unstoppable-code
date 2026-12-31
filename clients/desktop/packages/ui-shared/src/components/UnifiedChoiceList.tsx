import {
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { PluginsIcon, SkillIcon } from '../icons';
import { BundleIcon } from '../icons/AppIcons';
import {
  DEFAULT_SELECTION_TABLE_COPY,
  type SelectionTableCopy,
} from '../lib/installed-item-status';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Badge } from '../primitives/Badge';
import { ChoiceField } from '../primitives/Choice';
import { ChoiceList } from '../primitives/ChoiceList';
import { DisplayAvatar } from '../primitives/DisplayAvatar';
import { SearchEmptyState, SearchField } from '../primitives/SearchField';
import { SegmentedControl } from '../primitives/SegmentedControl';
import {
  SettingsSelect,
  type SettingsSelectOption,
} from '../primitives/SettingsSelect';
import { Skeleton } from '../primitives/Skeleton';
import { Divider } from '../primitives/Surface';
import { DelayedLoadingPlaceholder } from './DelayedLoadingPlaceholder';
import type { UnifiedTableKind, UnifiedTableRow } from './UnifiedTable';

export interface UnifiedChoiceListProps {
  rows: UnifiedTableRow[];
  selectedKeys: Set<string>;
  onToggle: (key: string) => void;
  loading?: boolean;
  autoFocusSearch?: boolean;
  renderMcpLogo?: (row: UnifiedTableRow) => ReactNode;
  blockRowsFromReplay?: boolean;
  selectionCopy?: SelectionTableCopy;
}

type SelectionFilter = 'all' | 'selected';

const ROW_HEIGHT_PX = 55;
const LIST_HEIGHT_PX = 384;
const ROW_SELECTOR = 'input[type="checkbox"]';
const LIST_LABEL = 'Plugins, skills and MCP servers';
const LEADING_CLASS =
  'flex w-5 shrink-0 items-center justify-center fg-secondary';

const KIND_LABELS: Readonly<Record<UnifiedTableKind, string>> = {
  skill: 'Skill',
  plugin: 'Plugin',
  collection: 'Collection',
  mcp: 'MCP server',
};

const KIND_ORDER: readonly UnifiedTableKind[] = [
  'plugin',
  'skill',
  'mcp',
  'collection',
];

const KIND_GLYPHS: Readonly<Partial<Record<UnifiedTableKind, JSX.Element>>> = {
  skill: <SkillIcon size="sm" />,
  plugin: <PluginsIcon size="sm" />,
  collection: <BundleIcon size="sm" />,
};

const SAMPLE_ROWS: ReadonlyArray<{
  readonly name: string;
  readonly detail: string;
  readonly kind: UnifiedTableKind;
}> = [
  {
    name: 'Release notes',
    detail: 'Drafts release notes from merged pull requests',
    kind: 'plugin',
  },
  {
    name: 'Code review',
    detail: 'Reviews a change for bugs before it merges',
    kind: 'skill',
  },
  {
    name: 'Issue tracker',
    detail: 'Reads and updates issues in your tracker',
    kind: 'mcp',
  },
];

function kindGlyph(
  row: UnifiedTableRow,
  renderMcpLogo: ((row: UnifiedTableRow) => ReactNode) | undefined,
): ReactNode {
  return (
    KIND_GLYPHS[row.kind] ??
    (row.kind === 'mcp' && renderMcpLogo ? (
      renderMcpLogo(row)
    ) : (
      <DisplayAvatar name={row.name} size="xs" subject="group" />
    ))
  );
}

function rowDisabled(row: UnifiedTableRow, selected: boolean): boolean {
  const toggleMode = row.toggleMode ?? 'normal';
  return (
    toggleMode === 'locked' ||
    toggleMode === 'disabled' ||
    (toggleMode === 'unsupported' && !selected)
  );
}

function rowDetail(row: UnifiedTableRow, disabled: boolean): string {
  if (row.toggleReason && (disabled || row.toggleMode === 'unsupported'))
    return row.toggleReason;
  return row.description || row.source || KIND_LABELS[row.kind];
}

function UnifiedChoiceListSkeleton(): JSX.Element {
  return (
    <DelayedLoadingPlaceholder slowNote="Still loading plugins, skills and MCP servers…">
      <Skeleton
        loading
        label="Loading plugins, skills and MCP servers"
        testId="unified-choice-list-loading"
      >
        <ChoiceList aria-label={LIST_LABEL}>
          {SAMPLE_ROWS.map((sample) => (
            <ChoiceField
              key={sample.name}
              layout="row"
              checked={false}
              readOnly
              leading={
                <span className={LEADING_CLASS}>
                  {KIND_GLYPHS[sample.kind] ?? <PluginsIcon size="sm" />}
                </span>
              }
              end={KIND_LABELS[sample.kind]}
              label={
                <>
                  <span className="block truncate">{sample.name}</span>
                  <span className="block truncate text-xs fg-secondary">
                    {sample.detail}
                  </span>
                </>
              }
            />
          ))}
        </ChoiceList>
      </Skeleton>
    </DelayedLoadingPlaceholder>
  );
}

export function UnifiedChoiceList({
  rows,
  selectedKeys,
  onToggle,
  loading = false,
  autoFocusSearch = false,
  renderMcpLogo,
  blockRowsFromReplay = false,
  selectionCopy = DEFAULT_SELECTION_TABLE_COPY,
}: UnifiedChoiceListProps): JSX.Element {
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const query = deferredSearch.trim().toLowerCase();
  const [selectionFilter, setSelectionFilter] =
    useState<SelectionFilter>('all');
  const [kindFilter, setKindFilter] = useState<UnifiedTableKind | 'all'>('all');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<number | null>(null);

  const kindOptions = useMemo((): readonly SettingsSelectOption<
    UnifiedTableKind | 'all'
  >[] => {
    const present = new Set(rows.map((row) => row.kind));
    return [
      { value: 'all', label: 'All kinds' },
      ...KIND_ORDER.filter((kind) => present.has(kind)).map((kind) => ({
        value: kind,
        label: KIND_LABELS[kind],
      })),
    ];
  }, [rows]);
  const shownKind = kindOptions.some((option) => option.value === kindFilter)
    ? kindFilter
    : 'all';

  const selectedCount = useMemo(() => {
    let count = 0;
    for (const row of rows) {
      if (!row.excludeFromSelectionCount && selectedKeys.has(row.key))
        count += 1;
    }
    return count;
  }, [rows, selectedKeys]);

  const sortedEntries = useMemo(() => {
    const entries = rows.map((row) => ({
      row,
      folded: [
        row.name,
        row.description,
        row.source,
        row.sourceSubtitle,
        ...(row.members ?? []).map(
          (member) => `${member.name} ${member.description}`,
        ),
      ]
        .join('\n')
        .toLowerCase(),
    }));
    entries.sort((left, right) => left.row.name.localeCompare(right.row.name));
    return entries;
  }, [rows]);
  const filterKeys = selectionFilter === 'selected' ? selectedKeys : null;
  const filteredRows = useMemo(() => {
    const result: UnifiedTableRow[] = [];
    for (const { row, folded } of sortedEntries) {
      if (filterKeys && row.toggleMode !== 'locked' && !filterKeys.has(row.key))
        continue;
      if (shownKind !== 'all' && row.kind !== shownKind) continue;
      if (query && !folded.includes(query)) continue;
      result.push(row);
    }
    return result;
  }, [filterKeys, query, shownKind, sortedEntries]);

  const virtualizer = useVirtualizer({
    count: filteredRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT_PX,
    getItemKey: (at) => filteredRows[at]?.key ?? at,
    overscan: 10,
    initialRect: { width: 0, height: LIST_HEIGHT_PX },
  });

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [query, selectionFilter, shownKind]);

  useLayoutEffect(() => {
    pendingFocusRef.current = null;
  }, [filteredRows]);

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    const row = scrollRef.current?.querySelector<HTMLElement>(
      `[data-index="${String(pending)}"] ${ROW_SELECTOR}`,
    );
    if (!row) return;
    pendingFocusRef.current = null;
    row.focus();
  });

  const focusRow = (at: number): void => {
    const target = filteredRows[at];
    if (!target) return;
    setActiveKey(target.key);
    pendingFocusRef.current = at;
    virtualizer.scrollToIndex(at);
    const row = scrollRef.current?.querySelector<HTMLElement>(
      `[data-index="${String(at)}"] ${ROW_SELECTOR}`,
    );
    if (row) {
      pendingFocusRef.current = null;
      row.focus();
    }
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const current = Number(
      target.closest('[data-index]')?.getAttribute('data-index') ?? -1,
    );
    const last = filteredRows.length - 1;
    let next: number;
    if (event.key === 'ArrowDown') next = Math.min(current + 1, last);
    else if (event.key === 'ArrowUp') next = Math.max(current - 1, 0);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = last;
    else return;
    event.preventDefault();
    focusRow(next);
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    focusRow(0);
  };

  const filtersActive =
    query !== '' || selectionFilter !== 'all' || shownKind !== 'all';
  const clearFilters = (): void => {
    setSearch('');
    setSelectionFilter('all');
    setKindFilter('all');
    searchRef.current?.focus();
  };

  const activeAt =
    activeKey === null
      ? -1
      : filteredRows.findIndex((row) => row.key === activeKey);
  const preferredStop = activeAt === -1 ? 0 : activeAt;
  const renderedRows = virtualizer.getVirtualItems();
  const tabStop = renderedRows.some((row) => row.index === preferredStop)
    ? preferredStop
    : (renderedRows[0]?.index ?? preferredStop);

  const showLoading = loading && rows.length === 0;
  let status = '';
  if (!showLoading) {
    if (filteredRows.length > 0) {
      status = `${String(filteredRows.length)} item${filteredRows.length === 1 ? '' : 's'}`;
    } else {
      status = filtersActive ? 'No items match.' : 'No items available.';
    }
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-2"
      data-testid="unified-choice-list"
      data-row-count={filteredRows.length}
    >
      <div className="flex shrink-0 items-center gap-2">
        <SegmentedControl<SelectionFilter>
          value={selectionFilter}
          onChange={setSelectionFilter}
          label="Selection filter"
          width="content"
          dataTestId="unified-choice-list-selection-filter"
          options={[
            {
              value: 'all',
              label: 'All',
              dataTestId: 'unified-choice-list-filter-all',
            },
            {
              value: 'selected',
              label: selectionCopy.selectedFilterLabel,
              dataTestId: 'unified-choice-list-filter-selected',
              trailing: (
                <span
                  className="tabular-nums fg-tertiary"
                  data-testid="unified-choice-list-selected-count"
                >
                  {' '}
                  {selectedCount}
                </span>
              ),
            },
          ]}
        />
        <SearchField
          ref={searchRef}
          value={search}
          onValueChange={setSearch}
          placeholder="Search…"
          aria-label="Search plugins, skills and MCP servers"
          data-dialog-initial-focus={autoFocusSearch ? 'true' : undefined}
          clearOnEscape={false}
          onKeyDown={onSearchKeyDown}
          className="min-w-35 flex-1"
        />
        {kindOptions.length > 2 && (
          <SettingsSelect
            value={shownKind}
            options={kindOptions}
            onValueChange={setKindFilter}
            aria-label="Kind filter"
            width="fit"
          />
        )}
      </div>
      <p role="status" className="sr-only">
        {status}
      </p>
      <div className="flex min-h-40 shrink basis-96 flex-col">
        {showLoading ? (
          <UnifiedChoiceListSkeleton />
        ) : filteredRows.length === 0 ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            {filtersActive ? (
              <SearchEmptyState
                title="No items match."
                actionLabel="Clear filters"
                onAction={clearFilters}
                testId="unified-choice-list-filtered-empty"
              />
            ) : (
              <p className="text-s fg-secondary">No items available.</p>
            )}
          </div>
        ) : (
          <ChoiceList
            ref={scrollRef}
            aria-label={LIST_LABEL}
            onKeyDown={onListKeyDown}
            className="min-h-0 flex-1"
          >
            <div
              className={`relative w-full shrink-0${blockRowsFromReplay ? ` ${REPLAY_BLOCK_CLASS}` : ''}`}
              style={{ height: virtualizer.getTotalSize() }}
            >
              {renderedRows.map((virtualRow) => {
                const row = filteredRows[virtualRow.index];
                if (!row) return null;
                const locked = row.toggleMode === 'locked';
                const selected = locked || selectedKeys.has(row.key);
                const disabled = rowDisabled(row, selected);
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    className="absolute left-0 top-0 flex w-full flex-col overflow-hidden"
                    style={{
                      height: virtualRow.size,
                      transform: `translateY(${String(virtualRow.start)}px)`,
                    }}
                  >
                    <Divider
                      aria-hidden
                      className={
                        virtualRow.index === 0 ? 'invisible' : undefined
                      }
                    />
                    <ChoiceField
                      layout="row"
                      focusableWhenDisabled
                      checked={selected}
                      disabled={disabled}
                      tabIndex={virtualRow.index === tabStop ? 0 : -1}
                      data-testid={row.testId}
                      data-row-key={row.key}
                      data-toggle-mode={row.toggleMode ?? 'normal'}
                      onFocus={() => setActiveKey(row.key)}
                      onChange={() => onToggle(row.key)}
                      leading={
                        <span className={LEADING_CLASS}>
                          {kindGlyph(row, renderMcpLogo)}
                        </span>
                      }
                      end={KIND_LABELS[row.kind]}
                      label={
                        <>
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="block min-w-0 truncate">
                              {row.name}
                            </span>
                            {row.badges?.map((badge, index) => (
                              <Badge
                                key={`${badge.label}-${String(index)}`}
                                tone={badge.tone}
                              >
                                {badge.label}
                              </Badge>
                            ))}
                          </span>
                          <span className="block truncate text-xs fg-secondary">
                            {rowDetail(row, disabled)}
                          </span>
                        </>
                      }
                    />
                  </div>
                );
              })}
            </div>
          </ChoiceList>
        )}
      </div>
    </div>
  );
}
