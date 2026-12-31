export const SIDEBAR_ITEM_IDLE_CLASSNAME = 'fg-primary hover:bg-subtle';

export const SIDEBAR_ITEM_SELECTED_CLASSNAME = 'bg-muted fg-primary';

export const SIDEBAR_LIST_ITEM_CLASSNAME =
  'focus-ring flex h-8 w-full items-center gap-2 overflow-hidden whitespace-nowrap rounded-row px-2 py-0 text-s font-normal';

export const SIDEBAR_LIST_ICON_CLASSNAME =
  'inline-flex h-4 w-4 shrink-0 items-center justify-center';

export const SIDEBAR_ROW_TRAILING_CELL_CLASSNAME =
  'ml-auto inline-flex h-5 w-7 shrink-0 items-center justify-end whitespace-nowrap pr-0.75 text-2xs tabular-nums fg-quaternary';

export const SIDEBAR_NAV_ROW_TRAILING_INSET_CLASSNAME = 'pr-0.5';

export const SIDEBAR_ROW_GRID_CLASSNAME = 'gap-1.5 pl-1.5';

export const SIDEBAR_ROW_LEADING_SLOT_CLASSNAME =
  'inline-flex h-5 w-5 shrink-0 items-center justify-center';

export const SIDEBAR_ROW_TEXT_INSET_CLASSNAME = 'pl-8';

export const SIDEBAR_NAV_ITEM_CLASSNAME = SIDEBAR_LIST_ITEM_CLASSNAME;
export const SIDEBAR_NAV_ICON_CLASSNAME = `${SIDEBAR_LIST_ICON_CLASSNAME} fg-secondary`;

export function sidebarNavIconClassName(selected: boolean): string {
  return `${SIDEBAR_LIST_ICON_CLASSNAME} ${selected ? 'fg-primary' : 'fg-secondary'}`;
}

export const SIDEBAR_NAV_ITEM_IDLE_CLASSNAME = 'fg-secondary hover:bg-subtle';

export function sidebarNavItemClassName(
  selected: boolean,
  touchTarget = false,
): string {
  return `${SIDEBAR_NAV_ITEM_CLASSNAME} ${
    selected ? SIDEBAR_ITEM_SELECTED_CLASSNAME : SIDEBAR_NAV_ITEM_IDLE_CLASSNAME
  }${touchTarget ? ' min-h-11' : ''}`;
}

const SIDEBAR_ROW_HEIGHT_CLASSNAME = {
  row: 'h-8',
  tall: 'h-10',
  'two-line': 'min-h-11 py-1',
} as const;

export function sidebarRowClassName({
  selected = false,
  grid = 'nav',
  height = 'row',
  touchTarget = false,
}: {
  selected?: boolean;
  grid?: 'nav' | 'list';
  height?: keyof typeof SIDEBAR_ROW_HEIGHT_CLASSNAME;
  touchTarget?: boolean;
}): string {
  return `focus-ring flex w-full min-w-0 items-center overflow-hidden whitespace-nowrap rounded-row text-left text-s font-normal ${SIDEBAR_ROW_HEIGHT_CLASSNAME[height]} ${touchTarget ? 'min-h-11' : 'pointer-coarse:min-h-11'} ${grid === 'nav' ? 'gap-2 px-2' : `${SIDEBAR_ROW_GRID_CLASSNAME} pr-1.5`} ${
    selected ? SIDEBAR_ITEM_SELECTED_CLASSNAME : SIDEBAR_NAV_ITEM_IDLE_CLASSNAME
  } aria-[haspopup]:aria-expanded:bg-subtle aria-[current=page]:bg-muted disabled:cursor-not-allowed disabled:opacity-40`;
}

export function sidebarNavIconItemClassName(selected: boolean): string {
  return `focus-ring inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-row ${
    selected ? SIDEBAR_ITEM_SELECTED_CLASSNAME : SIDEBAR_ITEM_IDLE_CLASSNAME
  }`;
}
