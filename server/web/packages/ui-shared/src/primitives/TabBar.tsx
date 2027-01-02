import {
  useEffect,
  useLayoutEffect,
  useRef,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { Count } from './Badge';
import { Tooltip } from './Tooltip';

export interface TabBarItem<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly count?: number;
  readonly countLoading?: boolean;
  readonly tone?: 'default' | 'destructive';
  readonly dataTestId?: string;
  readonly countTestId?: string;
  readonly disabledReason?: string;
  readonly tabId?: string;
  readonly panelId?: string;
  readonly replay?: 'mask';
}

export type TabBarChangeSource = 'pointer' | 'keyboard';

export type TabBarOrientation = 'horizontal' | 'vertical';

export type TabBarDensity = 'default' | 'compact' | 'field';

export type TabBarInset = 'none' | 'dialog';

export interface TabBarProps<T extends string> {
  readonly items: readonly TabBarItem<T>[];
  readonly value: T;
  readonly onChange: (next: T, source: TabBarChangeSource) => void;
  readonly label: string;
  readonly labelledBy?: string;
  readonly orientation?: TabBarOrientation;
  readonly density?: TabBarDensity;
  readonly panelId?: string;
  readonly focusSelectedOnMount?: boolean;
  readonly scrollable?: boolean;
  readonly inset?: TabBarInset;
  readonly dataTestId?: string;
  readonly className?: string;
}

const NEXT_KEY: Readonly<Record<TabBarOrientation, string>> = {
  horizontal: 'ArrowRight',
  vertical: 'ArrowDown',
};

const PREVIOUS_KEY: Readonly<Record<TabBarOrientation, string>> = {
  horizontal: 'ArrowLeft',
  vertical: 'ArrowUp',
};

export function tabNavigationIndex(
  key: string,
  index: number,
  count: number,
  orientation: TabBarOrientation = 'horizontal',
): number | undefined {
  switch (key) {
    case NEXT_KEY[orientation]:
      return (index + 1) % count;
    case PREVIOUS_KEY[orientation]:
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return undefined;
  }
}

const LABEL_CLASS_NAME: Readonly<Record<TabBarDensity, string>> = {
  default: 'text-s',
  compact: 'text-xs font-medium',
  field: 'text-s font-medium',
};

const INSET_CLASS_NAME: Readonly<Record<TabBarInset, string>> = {
  none: '',
  dialog: ' px-6',
};

function listClassName(
  orientation: TabBarOrientation,
  scrollable: boolean,
  inset: TabBarInset,
  className: string | undefined,
): string {
  const layout =
    orientation === 'vertical'
      ? `flex flex-col gap-0.5${INSET_CLASS_NAME[inset]}`
      : `canopy-tab-list flex shrink-0${scrollable ? ' min-w-0 overflow-x-auto overflow-y-hidden' : ''}${INSET_CLASS_NAME[inset]}`;
  return className ? `${layout} ${className}` : layout;
}

const EDGE_TOLERANCE_PX = 1;

function useTabListEdgeFade(
  listRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  tabCount: number,
): void {
  useLayoutEffect((): (() => void) | undefined => {
    const list = listRef.current;
    if (!enabled || !list) return undefined;
    const update = (): void => {
      const hiddenEnd = list.scrollWidth - list.clientWidth - list.scrollLeft;
      list.toggleAttribute(
        'data-fade-start',
        list.scrollLeft > EDGE_TOLERANCE_PX,
      );
      list.toggleAttribute('data-fade-end', hiddenEnd > EDGE_TOLERANCE_PX);
    };
    update();
    list.addEventListener('scroll', update, { passive: true });
    const view = list.ownerDocument.defaultView;
    const resizeObserver =
      view && typeof view.ResizeObserver === 'function'
        ? new view.ResizeObserver(update)
        : null;
    resizeObserver?.observe(list);
    for (const tab of list.children) resizeObserver?.observe(tab);
    return (): void => {
      list.removeEventListener('scroll', update);
      resizeObserver?.disconnect();
      list.removeAttribute('data-fade-start');
      list.removeAttribute('data-fade-end');
    };
  }, [enabled, listRef, tabCount]);
}

function inkClassName(selected: boolean, destructive: boolean): string {
  if (destructive) return 'fg-destructive';
  return selected ? 'fg-primary' : 'fg-secondary hover:fg-primary';
}

function tabClassName(
  orientation: TabBarOrientation,
  density: TabBarDensity,
  scrollable: boolean,
  selected: boolean,
  destructive: boolean,
): string {
  if (orientation === 'vertical') {
    const surface = selected ? 'bg-muted' : 'hover:bg-subtle';
    return `focus-ring focus-ring-inset flex h-8 w-full items-center gap-2 rounded-row px-2 text-left ${LABEL_CLASS_NAME[density]} transition-colors ${surface} ${inkClassName(selected, destructive)}`;
  }
  return `canopy-tab-trigger focus-ring${scrollable ? ' focus-ring-inset' : ''} inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-2 pointer-coarse:min-h-11 ${LABEL_CLASS_NAME[density]} transition-colors ${inkClassName(selected, destructive)}`;
}

export function TabBar<T extends string>({
  items,
  value,
  onChange,
  label,
  labelledBy,
  orientation = 'horizontal',
  density = 'default',
  panelId,
  focusSelectedOnMount = false,
  scrollable = false,
  inset = 'none',
  dataTestId,
  className,
}: TabBarProps<T>): JSX.Element {
  const tabRefs = useRef(new Map<T, HTMLButtonElement>());
  const listRef = useRef<HTMLDivElement>(null);
  const initial = useRef({ value, focusSelectedOnMount });
  useTabListEdgeFade(
    listRef,
    scrollable && orientation === 'horizontal',
    items.length,
  );

  useEffect(() => {
    if (initial.current.focusSelectedOnMount) {
      tabRefs.current.get(initial.current.value)?.focus();
    }
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const index = items.findIndex(
      (item) => tabRefs.current.get(item.id) === event.currentTarget,
    );
    const nextIndex = tabNavigationIndex(
      event.key,
      index,
      items.length,
      orientation,
    );
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = items[nextIndex];
    if (next === undefined) return;
    tabRefs.current.get(next.id)?.focus();
    if (!next.disabledReason) onChange(next.id, 'keyboard');
  };

  const tabbableId = items.some((item) => item.id === value)
    ? value
    : items[0]?.id;

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={labelledBy === undefined ? label : undefined}
      aria-labelledby={labelledBy}
      aria-orientation={orientation === 'vertical' ? 'vertical' : undefined}
      data-testid={dataTestId}
      data-density={density}
      className={listClassName(orientation, scrollable, inset, className)}
    >
      {items.map((item) => {
        const selected = item.id === value;
        const count = item.count;
        const button = (
          <button
            key={item.id}
            ref={(element): void => {
              if (element) tabRefs.current.set(item.id, element);
              else tabRefs.current.delete(item.id);
            }}
            type="button"
            role="tab"
            aria-disabled={item.disabledReason ? true : undefined}
            aria-description={item.disabledReason}
            id={item.tabId}
            data-testid={item.dataTestId}
            aria-selected={selected}
            aria-controls={item.panelId ?? panelId}
            tabIndex={item.id === tabbableId ? 0 : -1}
            onClick={(): void => {
              if (!item.disabledReason) onChange(item.id, 'pointer');
            }}
            onKeyDown={onKeyDown}
            className={`aria-disabled:cursor-not-allowed aria-disabled:opacity-55 ${tabClassName(
              orientation,
              density,
              scrollable,
              selected,
              item.tone === 'destructive',
            )}${item.replay === 'mask' ? ` ${REPLAY_MASK_CLASS}` : ''}`}
          >
            {item.icon}
            <span>{item.label}</span>
            {count !== undefined && count > 0 ? (
              <Count value={count} data-testid={item.countTestId} />
            ) : item.countLoading ? (
              <Count value={88} aria-hidden className="invisible" />
            ) : null}
          </button>
        );
        return item.disabledReason ? (
          <Tooltip key={item.id} label={item.disabledReason} showOnTouch>
            {button}
          </Tooltip>
        ) : (
          button
        );
      })}
    </div>
  );
}
