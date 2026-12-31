'use client';

import { SearchField, type SearchFieldProps } from './SearchField';
import { Skeleton } from './Skeleton';
import { isCoarsePointerNow } from './useMediaQuery';
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  PickerList,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
  PickerSearchHeader,
  PickerSearchInput,
  PickerSampleOptions,
  PickerSection,
  PickerSectionLabel,
  PickerState,
} from './PickerParts';

export interface PickerSearchRowState {
  readonly active: boolean;
  readonly selected: boolean;
  readonly disabled: boolean;
}

export type PickerSearchOptionProps = Readonly<
  Record<`data-${string}`, string | undefined>
>;

interface PickerSearchRowProps<T> {
  readonly items: readonly T[];
  readonly getKey: (item: T) => string;
  readonly getLabel: (item: T) => string;
  readonly renderItem?: (item: T, state: PickerSearchRowState) => ReactNode;
  readonly renderRowEnd?: (item: T, state: PickerSearchRowState) => ReactNode;
  readonly onPick: (item: T) => void;
  readonly onActivate?: (item: T) => void;
  readonly getSection?: (item: T) => string | undefined;
  readonly isItemDisabled?: (item: T) => boolean;
  readonly listLabel: string;
  readonly loading?: boolean;
  readonly loadingLabel?: string;
  readonly emptyLabel: ReactNode;
  readonly selectedKey?: string;
  readonly optionTestId?: (item: T) => string;
  readonly optionProps?: (
    item: T,
    state: PickerSearchRowState,
  ) => PickerSearchOptionProps;
}

export interface PickerSearchListProps<T> extends PickerSearchRowProps<T> {
  readonly searchLabel: string;
  readonly placeholder?: string;
  readonly query?: string;
  readonly onQueryChange?: (query: string) => void;
  readonly filter?: (item: T, query: string) => boolean;
  readonly header?: ReactNode;
  readonly autoFocus?: boolean;
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  readonly onEscape?: () => void;
  readonly 'data-testid'?: string;
  readonly searchTestId?: string;
  readonly preferSelectedForNavigation?: boolean;
  readonly listMaxHeight?: 'md' | 'lg';
}

export interface PickerSearchResultsProps<T> extends PickerSearchRowProps<T> {
  readonly listId: string;
  readonly activeKey: string | null;
  readonly onActiveKeyChange: (key: string) => void;
}

export function pickerSearchOptionId(listId: string, key: string): string {
  return `${listId}-option-${encodeURIComponent(key)}`;
}

export function resolvePickerSearchActiveKey(
  keys: readonly string[],
  movedKey: string | null,
  selectedKey?: string,
): string | null {
  if (movedKey !== null && keys.includes(movedKey)) return movedKey;
  if (selectedKey !== undefined && keys.includes(selectedKey)) {
    return selectedKey;
  }
  return keys[0] ?? null;
}

export interface PickerSearchKeyEvent {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly target?: EventTarget | null;
  readonly isComposing?: boolean;
  readonly nativeEvent?: { readonly isComposing: boolean };
  preventDefault: () => void;
}

export interface UsePickerSearchKeysOptions {
  readonly keys: readonly string[];
  readonly activeKey: string | null;
  readonly onActiveKeyChange: (key: string) => void;
  readonly onPick: (key: string) => void;
  readonly onEscape?: () => void;
  readonly clampEdges?: boolean;
  readonly onEdge?: (direction: 'previous' | 'next') => boolean;
}

export function usePickerSearchKeys({
  keys,
  activeKey,
  onActiveKeyChange,
  onPick,
  onEscape,
  onEdge,
  clampEdges = false,
}: UsePickerSearchKeysOptions): (event: PickerSearchKeyEvent) => boolean {
  return useCallback(
    (event: PickerSearchKeyEvent): boolean => {
      if (
        (event.nativeEvent?.isComposing ?? event.isComposing) ||
        event.key === 'Process'
      )
        return false;
      if (event.key === 'Escape' && onEscape) {
        event.preventDefault();
        onEscape();
        return true;
      }
      if (keys.length === 0) return false;
      const active = activeKey === null ? -1 : keys.indexOf(activeKey);
      const last = keys.length - 1;
      if (event.key === 'Enter') {
        if (activeKey === null || active < 0) return false;
        event.preventDefault();
        onPick(activeKey);
        return true;
      }
      if (
        (event.key === 'Home' || event.key === 'End') &&
        event.target &&
        'nodeName' in event.target &&
        (event.target.nodeName === 'INPUT' ||
          event.target.nodeName === 'TEXTAREA')
      ) {
        return false;
      }
      let next: number | null = null;
      if (event.key === 'ArrowDown') {
        if (active >= last && onEdge?.('next')) {
          event.preventDefault();
          return true;
        }
        next = active >= last ? (clampEdges ? last : 0) : active + 1;
      } else if (event.key === 'ArrowUp') {
        if (active === 0 && onEdge?.('previous')) {
          event.preventDefault();
          return true;
        }
        next = active <= 0 ? (clampEdges ? 0 : last) : active - 1;
      } else if (event.key === 'Home' && !event.shiftKey) next = 0;
      else if (event.key === 'End' && !event.shiftKey) next = last;
      const nextKey = next === null ? undefined : keys[next];
      if (nextKey === undefined) return false;
      event.preventDefault();
      onActiveKeyChange(nextKey);
      return true;
    },
    [activeKey, keys, onActiveKeyChange, clampEdges, onEdge, onEscape, onPick],
  );
}

interface PickerSearchComboboxProps extends Omit<
  ComponentPropsWithoutRef<typeof PickerSearchInput>,
  'onKeyDown' | 'role' | 'aria-controls' | 'aria-activedescendant'
> {
  readonly listId: string;
  readonly activeDescendant?: string;
  readonly keyboard: UsePickerSearchKeysOptions;
}

export const PickerSearchCombobox = forwardRef<
  HTMLInputElement,
  PickerSearchComboboxProps
>(function PickerSearchCombobox(
  { listId, activeDescendant, keyboard, ...props },
  ref,
): JSX.Element {
  const handleKeys = usePickerSearchKeys(keyboard);
  return (
    <PickerSearchInput
      {...props}
      ref={ref}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded
      aria-controls={listId}
      aria-activedescendant={activeDescendant}
      onKeyDown={(event) => {
        if (handleKeys(event)) event.stopPropagation();
      }}
    />
  );
});

interface PickerSearchFieldProps extends SearchFieldProps {
  readonly keyboard: UsePickerSearchKeysOptions;
  readonly listId?: string;
  readonly activeDescendant?: string;
}

export const PickerSearchField = forwardRef<
  HTMLInputElement,
  PickerSearchFieldProps
>(function PickerSearchField(
  { keyboard, listId, activeDescendant, ...props },
  ref,
): JSX.Element {
  const handleKeys = usePickerSearchKeys(keyboard);
  return (
    <SearchField
      {...props}
      ref={ref}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={listId !== undefined}
      aria-controls={listId}
      aria-activedescendant={activeDescendant}
      onKeyDown={(event) => {
        if (handleKeys(event)) event.stopPropagation();
      }}
    />
  );
});

function sectionRuns<T>(
  items: readonly T[],
  getSection: (item: T) => string | undefined,
): readonly { readonly section: string | undefined; readonly rows: T[] }[] {
  const runs: { section: string | undefined; rows: T[] }[] = [];
  for (const item of items) {
    const section = getSection(item);
    const run = runs.at(-1);
    if (run && section !== undefined && run.section === section) {
      run.rows.push(item);
    } else {
      runs.push({ section, rows: [item] });
    }
  }
  return runs;
}

export function PickerSearchResults<T>({
  items,
  getKey,
  getLabel,
  renderItem,
  renderRowEnd,
  onPick,
  onActivate,
  getSection,
  isItemDisabled,
  listId,
  listLabel,
  activeKey,
  onActiveKeyChange,
  loading = false,
  loadingLabel = 'Loading',
  emptyLabel,
  selectedKey,
  optionTestId,
  optionProps,
}: PickerSearchResultsProps<T>): JSX.Element {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (activeKey === null) return;
    listRef.current?.ownerDocument
      .getElementById(pickerSearchOptionId(listId, activeKey))
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [activeKey, items, listId, loading]);

  const renderRow = (item: T): JSX.Element => {
    const key = getKey(item);
    const state: PickerSearchRowState = {
      active: key === activeKey,
      selected: selectedKey === key,
      disabled: isItemDisabled?.(item) ?? false,
    };
    const rowEnd = renderRowEnd?.(item, state);
    const option = (
      <PickerOption
        {...optionProps?.(item, state)}
        key={key}
        id={pickerSearchOptionId(listId, key)}
        role="option"
        tabIndex={-1}
        aria-selected={state.selected}
        aria-disabled={state.disabled || undefined}
        disabled={state.disabled}
        active={state.active}
        {...(renderRowEnd
          ? { trailingSlots: 'one', rowHoverSurface: true }
          : {})}
        {...(optionTestId ? { 'data-testid': optionTestId(item) } : {})}
        onMouseDown={(event): void => event.preventDefault()}
        onMouseMove={(): void => {
          if (!state.active && !state.disabled) onActiveKeyChange(key);
        }}
        onClick={(): void => onPick(item)}
        {...(onActivate ? { onDoubleClick: (): void => onActivate(item) } : {})}
      >
        {renderItem ? (
          renderItem(item, state)
        ) : (
          <>
            <PickerOptionContent>
              <PickerOptionLabel>{getLabel(item)}</PickerOptionLabel>
            </PickerOptionContent>
            <PickerOptionCheck selected={state.selected} />
          </>
        )}
      </PickerOption>
    );
    if (!renderRowEnd) return option;
    return (
      <div key={key} className="group/model-row relative w-full rounded-md">
        {option}
        <span className="absolute inset-y-0 right-1 flex items-center">
          {rowEnd}
        </span>
      </div>
    );
  };

  return (
    <PickerList
      ref={listRef}
      id={listId}
      aria-label={listLabel}
      aria-busy={loading || undefined}
    >
      {loading ? (
        <Skeleton loading label={loadingLabel}>
          <PickerSampleOptions rows={4} leading={false} />
        </Skeleton>
      ) : items.length === 0 && emptyLabel !== null ? (
        <PickerState role="status">{emptyLabel}</PickerState>
      ) : getSection ? (
        sectionRuns(items, getSection).map((run, index) => {
          if (run.section === undefined) return run.rows.map(renderRow);
          const Group = index === 0 ? 'div' : PickerSection;
          return (
            <Group
              key={`${run.section}-${index}`}
              role="group"
              aria-labelledby={`${listId}-section-${index}`}
            >
              <PickerSectionLabel id={`${listId}-section-${index}`}>
                {run.section}
              </PickerSectionLabel>
              {run.rows.map(renderRow)}
            </Group>
          );
        })
      ) : (
        items.map(renderRow)
      )}
    </PickerList>
  );
}

function labelMatches(label: string, query: string): boolean {
  return label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}

export function PickerSearchList<T>({
  items,
  getKey,
  getLabel,
  renderItem,
  renderRowEnd,
  onPick,
  onActivate,
  getSection,
  isItemDisabled,
  searchLabel,
  placeholder,
  listLabel,
  query: controlledQuery,
  onQueryChange,
  filter,
  header,
  loading = false,
  loadingLabel = 'Loading',
  emptyLabel,
  selectedKey,
  autoFocus = true,
  inputRef: providedInputRef,
  onEscape,
  'data-testid': dataTestId,
  searchTestId,
  preferSelectedForNavigation = true,
  optionTestId,
  optionProps,
  listMaxHeight,
}: PickerSearchListProps<T>): JSX.Element {
  const baseId = useId();
  const listId = `${baseId}-list`;
  const localInputRef = useRef<HTMLInputElement>(null);
  const inputRef = providedInputRef ?? localInputRef;
  const [localQuery, setLocalQuery] = useState('');
  const query = controlledQuery ?? localQuery;
  const setQuery = (next: string): void => {
    if (controlledQuery === undefined) setLocalQuery(next);
    onQueryChange?.(next);
  };

  const visible = useMemo((): readonly T[] => {
    if (controlledQuery !== undefined && filter === undefined) return items;
    if (query.trim() === '') return items;
    const matches =
      filter ??
      ((item: T, q: string): boolean => labelMatches(getLabel(item), q));
    return items.filter((item) => matches(item, query));
  }, [controlledQuery, filter, getLabel, items, query]);

  const keys = useMemo(
    (): readonly string[] =>
      loading
        ? []
        : (isItemDisabled
            ? visible.filter((item) => !isItemDisabled(item))
            : visible
          ).map(getKey),
    [getKey, isItemDisabled, loading, visible],
  );

  const [moved, setMoved] = useState<{
    readonly key: string | null;
    readonly query: string;
  }>({ key: null, query });
  if (moved.query !== query) {
    setMoved({ key: null, query });
  }
  const activeKey = resolvePickerSearchActiveKey(
    keys,
    moved.query === query ? moved.key : null,
    preferSelectedForNavigation ? selectedKey : undefined,
  );
  const moveActive = (key: string): void => setMoved({ key, query });

  useEffect(() => {
    if (autoFocus && !isCoarsePointerNow())
      inputRef.current?.focus({ preventScroll: true });
  }, [autoFocus, inputRef]);

  const handleKeys = usePickerSearchKeys({
    keys,
    activeKey,
    onActiveKeyChange: moveActive,
    onPick: (key): void => {
      const item = visible.find((candidate) => getKey(candidate) === key);
      if (item !== undefined) (onActivate ?? onPick)(item);
    },
    ...(onEscape ? { onEscape } : {}),
  });

  return (
    <div
      data-testid={dataTestId}
      className={
        listMaxHeight === 'lg'
          ? 'flex max-h-96 min-h-0 flex-col'
          : listMaxHeight === 'md'
            ? 'flex max-h-64 min-h-0 flex-col'
            : 'flex min-h-0 flex-col'
      }
    >
      <PickerSearchHeader>
        <PickerSearchInput
          ref={inputRef}
          role="combobox"
          aria-label={searchLabel}
          aria-expanded={!loading && visible.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            activeKey === null
              ? undefined
              : pickerSearchOptionId(listId, activeKey)
          }
          placeholder={placeholder ?? searchLabel}
          value={query}
          data-testid={searchTestId}
          onChange={(event): void => setQuery(event.target.value)}
          onKeyDown={handleKeys}
          onClear={query ? (): void => setQuery('') : undefined}
        />
      </PickerSearchHeader>
      {header}
      <PickerSearchResults
        items={visible}
        getKey={getKey}
        getLabel={getLabel}
        onPick={onPick}
        listId={listId}
        listLabel={listLabel}
        activeKey={activeKey}
        onActiveKeyChange={moveActive}
        emptyLabel={emptyLabel}
        loading={loading}
        loadingLabel={loadingLabel}
        {...(renderItem ? { renderItem } : {})}
        {...(renderRowEnd ? { renderRowEnd } : {})}
        {...(onActivate ? { onActivate } : {})}
        {...(getSection ? { getSection } : {})}
        {...(isItemDisabled ? { isItemDisabled } : {})}
        {...(selectedKey === undefined ? {} : { selectedKey })}
        {...(optionTestId ? { optionTestId } : {})}
        {...(optionProps ? { optionProps } : {})}
      />
    </div>
  );
}
