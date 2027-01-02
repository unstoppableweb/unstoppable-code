import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  DialogModal,
  ErrorBanner,
  Heading,
  OverlayScrollArea,
  PickerSearchResults,
  SearchEmptyState,
  SearchField,
  SearchPaletteLayout,
  pickerSearchOptionId,
  usePickerSearchKeys,
} from '@canopy/ui-shared/components';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { SearchPaletteItem } from './search-palette-items';
import {
  parseSearchPaletteQuery,
  rankSearchPaletteItems,
  rankSearchPaletteScopeWithoutQuery,
  withSearchPaletteContentSection,
  type SearchPaletteFlatEntry,
} from './search-palette-ranking';
import {
  filterSearchPaletteItemsByScope,
  nextSearchPaletteScope,
  searchPalettePlaceholder,
  searchPaletteScopeSearchesContent,
  searchPaletteScopesFor,
  type SearchPaletteScopeId,
} from './search-palette-scopes';
import { SearchPaletteRowContent } from './SearchPaletteRowContent';

export interface SearchPaletteActivation {
  readonly closePalette: boolean;
  readonly error?: string;
}

export interface SearchPaletteProps<T extends SearchPaletteItem> {
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly scope: SearchPaletteScopeId;
  readonly onScopeChange: (next: SearchPaletteScopeId) => void;
  readonly items: readonly T[];
  readonly buildContentItems?: (
    titleRowIds: ReadonlySet<string>,
  ) => readonly T[];
  readonly onActivate: (
    item: T,
  ) => Promise<SearchPaletteActivation> | SearchPaletteActivation;
  readonly onClose: () => void;
  readonly renderProjectBadge?: (item: T) => ReactNode;
  readonly rowTestId?: (item: T) => string | undefined;
  readonly placeholder?: string;
}

export function SearchPalette<T extends SearchPaletteItem>({
  query,
  onQueryChange,
  scope,
  onScopeChange,
  items,
  buildContentItems,
  onActivate,
  onClose,
  renderProjectBadge,
  rowTestId,
  placeholder,
}: SearchPaletteProps<T>): JSX.Element {
  const { commandsOnly, query: parsedQuery } = parseSearchPaletteQuery(query);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [expandedSections, setExpandedSections] = useState<Set<string>>(
    () => new Set(),
  );
  const capabilities = useOptionalCanopyClient()?.capabilities;
  const scopes = useMemo(
    () => searchPaletteScopesFor(capabilities),
    [capabilities],
  );
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const selectedItemIdRef = useRef<string | null>(null);
  const pendingExpandedSelectionRef = useRef<{
    sectionId: string;
    visibleItemCount: number;
  } | null>(null);
  const userNavigatedRef = useRef(false);

  const scopedItems = useMemo(
    () =>
      commandsOnly ? items : filterSearchPaletteItemsByScope(items, scope),
    [items, scope, commandsOnly],
  );

  const baseRanking = useMemo(
    () =>
      scope !== 'all' && !commandsOnly && parsedQuery.length === 0
        ? rankSearchPaletteScopeWithoutQuery(scopedItems, expandedSections)
        : rankSearchPaletteItems(
            scopedItems,
            query,
            undefined,
            expandedSections,
          ),
    [scopedItems, scope, commandsOnly, parsedQuery, query, expandedSections],
  );

  const titleRowIds = useMemo(
    () =>
      new Set(
        baseRanking.sections
          .flatMap((section) => section.items)
          .filter(
            ({ item }) =>
              item.kind === 'chat' ||
              item.kind === 'plan' ||
              item.kind === 'archive',
          )
          .map(({ item }) => item.id),
      ),
    [baseRanking],
  );

  const contentItems = useMemo(
    () =>
      buildContentItems && searchPaletteScopeSearchesContent(scope)
        ? buildContentItems(titleRowIds)
        : [],
    [buildContentItems, scope, titleRowIds],
  );

  const ranking = useMemo(
    () => withSearchPaletteContentSection(baseRanking, contentItems),
    [baseRanking, contentItems],
  );

  const flatItems = ranking.flat;

  useEffect(() => {
    userNavigatedRef.current = false;
    setExpandedSections(new Set());
  }, [query, scope]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const pending = pendingExpandedSelectionRef.current;
    if (pending) {
      const sectionIndex = ranking.sections.findIndex(
        (section) => section.id === pending.sectionId,
      );
      const item =
        ranking.sections[sectionIndex]?.items[pending.visibleItemCount];
      const expandedIndex = item
        ? flatItems.findIndex((entry) => entry.id === item.item.id)
        : -1;
      pendingExpandedSelectionRef.current = null;
      if (expandedIndex >= 0) {
        userNavigatedRef.current = true;
        selectedItemIdRef.current = item?.item.id ?? null;
        setSelectedIndex(expandedIndex);
        inputRef.current?.focus();
        return;
      }
    }
    if (flatItems.length === 0) {
      setSelectedIndex(-1);
      return;
    }
    setSelectedIndex((currentIndex) => {
      if (!userNavigatedRef.current) {
        let bestIndex = 0;
        for (let index = 1; index < flatItems.length; index += 1) {
          const entry = flatItems[index];
          const bestEntry = flatItems[bestIndex];
          if (
            entry?.type === 'item' &&
            (bestEntry?.type !== 'item' ||
              entry.ranked.score > bestEntry.ranked.score)
          ) {
            bestIndex = index;
          }
        }
        selectedItemIdRef.current = flatItems[bestIndex]?.id ?? null;
        return bestIndex;
      }
      const selectedId = selectedItemIdRef.current;
      if (selectedId !== null) {
        const refreshedIndex = flatItems.findIndex(
          (entry) => entry.id === selectedId,
        );
        if (refreshedIndex >= 0) {
          return refreshedIndex;
        }
      }
      if (currentIndex < 0) {
        selectedItemIdRef.current = flatItems[0]?.id ?? null;
        return 0;
      }
      if (currentIndex >= flatItems.length) {
        const clampedIndex = flatItems.length - 1;
        selectedItemIdRef.current = flatItems[clampedIndex]?.id ?? null;
        return clampedIndex;
      }
      selectedItemIdRef.current = flatItems[currentIndex]?.id ?? null;
      return currentIndex;
    });
  }, [flatItems, ranking.sections]);

  const activeKey =
    selectedIndex >= 0 ? (flatItems[selectedIndex]?.id ?? null) : null;

  const activateItem = useCallback(
    async (item: T): Promise<void> => {
      setErrorMessage(null);
      try {
        const result = await onActivate(item);
        if (result.error) {
          setErrorMessage(result.error);
        }
        if (result.closePalette) {
          onClose();
        }
      } catch (error) {
        setErrorMessage(
          error instanceof Error ? error.message : 'Command failed',
        );
      }
    },
    [onActivate, onClose],
  );

  const activateEntry = useCallback(
    (entry: SearchPaletteFlatEntry<T> | undefined): void => {
      if (!entry) {
        return;
      }
      if (entry.type === 'show-more') {
        const { sectionId, visibleItemCount } = entry;
        pendingExpandedSelectionRef.current = {
          sectionId,
          visibleItemCount,
        };
        setExpandedSections((current) => {
          const next = new Set(current);
          next.add(sectionId);
          return next;
        });
        inputRef.current?.focus();
        return;
      }
      void activateItem(entry.ranked.item);
    },
    [activateItem],
  );

  const handleActiveKeyChange = useCallback(
    (key: string): void => {
      const index = flatItems.findIndex((entry) => entry.id === key);
      if (index < 0) return;
      userNavigatedRef.current = true;
      selectedItemIdRef.current = key;
      setSelectedIndex(index);
    },
    [flatItems],
  );

  const handlePickKey = useCallback(
    (key: string): void => {
      activateEntry(flatItems.find((entry) => entry.id === key));
    },
    [activateEntry, flatItems],
  );

  const listKeys = useMemo(
    () => flatItems.map((entry) => entry.id),
    [flatItems],
  );
  const handleListKeys = usePickerSearchKeys({
    keys: listKeys,
    activeKey,
    onActiveKeyChange: handleActiveKeyChange,
    onPick: handlePickKey,
  });

  const sectionLabelByEntryId = useMemo(() => {
    const labels = new Map<string, string>();
    for (const section of ranking.sections) {
      for (const ranked of section.items) {
        labels.set(ranked.item.id, section.label);
      }
      labels.set(`show-more:${section.id}`, section.label);
    }
    return labels;
  }, [ranking]);

  function resetSelection(): void {
    setErrorMessage(null);
    selectedItemIdRef.current = null;
    setSelectedIndex(0);
  }

  function changeScope(next: SearchPaletteScopeId): void {
    onScopeChange(next);
    resetSelection();
    inputRef.current?.focus();
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      changeScope(nextSearchPaletteScope(scopes, scope, event.shiftKey));
      return;
    }
  }

  return (
    <DialogModal
      motion="none"
      onClose={onClose}
      header="content"
      titleId="command-palette-title"
      placement="center"
      maxWidth="xl"
      inset="flush"
      scrollableBody={false}
      dataTestId="command-palette"
    >
      <Heading
        level={2}
        variant="title"
        id="command-palette-title"
        className="sr-only"
      >
        Search
      </Heading>
      <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleKeyDown}>
        <SearchPaletteLayout
          scopes={scopes}
          scope={scope}
          onScopeChange={changeScope}
          scopeLabel="Search in"
          scopesTestId="command-palette-scopes"
          resultsTestId="command-palette-results"
          field={
            <SearchField
              ref={inputRef}
              size="lg"
              value={query}
              onValueChange={(next): void => {
                onQueryChange(next);
                resetSelection();
              }}
              clearOnEscape={false}
              onKeyDown={handleListKeys}
              aria-label="Search"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={flatItems.length > 0}
              aria-controls={listId}
              aria-activedescendant={
                activeKey === null
                  ? undefined
                  : pickerSearchOptionId(listId, activeKey)
              }
              placeholder={
                placeholder ?? searchPalettePlaceholder(scopes, scope)
              }
              data-testid="command-palette-input"
              clearTestId="command-palette-clear"
            />
          }
        >
          {errorMessage && (
            <div className="shrink-0 px-3 pt-3">
              <ErrorBanner
                errorSource="search-palette"
                error={errorMessage}
                className=""
              />
            </div>
          )}
          {flatItems.length === 0 ? (
            <OverlayScrollArea
              className="min-h-0 flex-1"
              viewportClassName="overscroll-contain"
              contentClassName="flex min-h-full flex-col"
            >
              <SearchEmptyState
                testId="command-palette-empty"
                title={
                  scope === 'content' && parsedQuery.length === 0
                    ? 'Type to search the text of your chats and plans.'
                    : 'Nothing matches your search.'
                }
                actionLabel={query === '' ? undefined : 'Clear search'}
                onAction={(): void => {
                  onQueryChange('');
                  resetSelection();
                  inputRef.current?.focus();
                }}
                actionTestId="command-palette-empty-clear"
              />
            </OverlayScrollArea>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col px-2 py-1">
              <PickerSearchResults
                items={flatItems}
                getKey={(entry): string => entry.id}
                getLabel={(entry): string =>
                  entry.type === 'item'
                    ? entry.ranked.item.title
                    : `Show ${entry.count} more`
                }
                getSection={(entry): string | undefined =>
                  sectionLabelByEntryId.get(entry.id)
                }
                renderItem={(entry): ReactNode =>
                  entry.type === 'item' ? (
                    <SearchPaletteRowContent
                      item={entry.ranked.item}
                      titleIndices={entry.ranked.titleIndices}
                      projectBadge={
                        entry.ranked.item.project
                          ? renderProjectBadge?.(entry.ranked.item)
                          : undefined
                      }
                    />
                  ) : (
                    <span className="min-w-0 truncate">
                      Show {entry.count} more
                    </span>
                  )
                }
                onPick={activateEntry}
                listId={listId}
                listLabel="Results"
                activeKey={activeKey}
                onActiveKeyChange={handleActiveKeyChange}
                emptyLabel="Nothing matches your search."
                optionTestId={(entry): string =>
                  entry.type === 'show-more'
                    ? 'command-palette-show-more'
                    : (rowTestId?.(entry.ranked.item) ??
                      'command-palette-result')
                }
                optionProps={(entry) => ({
                  'data-palette-kind':
                    entry.type === 'item' ? entry.ranked.item.kind : undefined,
                })}
              />
            </div>
          )}
        </SearchPaletteLayout>
      </div>
    </DialogModal>
  );
}
