export const SELECTED_PIN_SEAT_ATTR = 'data-sidebar-selected-pin-seat';
export type SelectedPinSeat = 'chats';

export const SELECTED_ITEM_FLOW_SELECTOR = `[data-sidebar-selected-item]:not([${SELECTED_PIN_SEAT_ATTR}="chats"])`;
export const CHATS_SELECTED_ITEM_FLOW_SELECTOR = `[data-sidebar-selected-item][${SELECTED_PIN_SEAT_ATTR}="chats"]`;
export const CHATS_SELECTED_PIN_SELECTOR = '[data-sidebar-chats-selected-pin]';
export const SELECTED_PIN_TOP_SELECTOR = '[data-sidebar-selected-pin-top]';
export const SELECTED_PIN_BOTTOM_SELECTOR =
  '[data-sidebar-selected-pin-bottom]';
export const SELECTED_PIN_HEADER_PART_SELECTOR =
  '[data-sidebar-selected-pin-part="header"]';
export const SELECTED_PIN_GROUP_HEADER_PART_SELECTOR =
  '[data-sidebar-selected-pin-part="group-header"]';
export const SELECTED_PIN_ROW_PART_SELECTOR =
  '[data-sidebar-selected-pin-part="row"]';

export const SELECTED_PIN_TOP_HEIGHT_VAR = '--sidebar-selected-pin-top-height';
export const SELECTED_PIN_TOP_CLIP_VAR = '--sidebar-selected-pin-top-clip';
export const SELECTED_PIN_BOTTOM_CLIP_VAR =
  '--sidebar-selected-pin-bottom-clip';

export interface StickySelectedItemMetrics {
  readonly rowFlowTop: number;
  readonly rowHeight: number;
  readonly headerFlowTop: number;
  readonly headerHeight: number;
  readonly groupHeaderFlowTop?: number;
  readonly groupHeaderHeight?: number;
}

export type StickySelectedBottomPin =
  | 'none'
  | 'row'
  | 'header-row'
  | 'group-row'
  | 'header-group-row';

export interface StickySelectedPinState {
  readonly top: boolean;
  readonly bottom: StickySelectedBottomPin;
}

export interface StickySelectedPinBand {
  readonly topGroupHeight: number;
  readonly topClipExtension: number;
  readonly bottomClipExtension: number;
}

export const NO_SELECTED_PIN: StickySelectedPinState = {
  top: false,
  bottom: 'none',
};

export function computeStickySelectedPinState(params: {
  scrollTop: number;
  clientHeight: number;
  stickyBandTop: number | null;
  metrics: StickySelectedItemMetrics;
}): StickySelectedPinState {
  const { scrollTop, clientHeight, stickyBandTop, metrics } = params;
  const rowViewportTop = metrics.rowFlowTop - scrollTop;

  if (
    stickyBandTop !== null &&
    rowViewportTop <=
      stickyBandTop + metrics.headerHeight + (metrics.groupHeaderHeight ?? 0)
  ) {
    return { top: true, bottom: 'none' };
  }

  const rowSeatTop = clientHeight - metrics.rowHeight;
  if (rowViewportTop > rowSeatTop) {
    const groupHeight = metrics.groupHeaderHeight ?? 0;
    const groupPinned =
      groupHeight > 0 &&
      (metrics.groupHeaderFlowTop ?? 0) - scrollTop > rowSeatTop - groupHeight;
    const headerSeatTop =
      rowSeatTop - (groupPinned ? groupHeight : 0) - metrics.headerHeight;
    const headerViewportTop = metrics.headerFlowTop - scrollTop;
    return {
      top: false,
      bottom:
        headerViewportTop > headerSeatTop
          ? groupPinned
            ? 'header-group-row'
            : 'header-row'
          : groupPinned
            ? 'group-row'
            : 'row',
    };
  }

  return NO_SELECTED_PIN;
}

export function computeStickySelectedPinBand(
  state: StickySelectedPinState,
  metrics: StickySelectedItemMetrics,
  slotShowsOtherWorkspace: boolean,
): StickySelectedPinBand {
  const topGroupHeight = computeStickySelectedPinTopGroupHeight(state, metrics);
  const topClipExtension = state.top
    ? metrics.rowHeight +
      (metrics.groupHeaderHeight ?? 0) +
      (slotShowsOtherWorkspace ? metrics.headerHeight : 0)
    : 0;
  const bottomClipExtension =
    state.bottom === 'none'
      ? 0
      : metrics.rowHeight +
        (state.bottom === 'group-row' || state.bottom === 'header-group-row'
          ? (metrics.groupHeaderHeight ?? 0)
          : 0) +
        (state.bottom === 'header-row' || state.bottom === 'header-group-row'
          ? metrics.headerHeight
          : 0);
  return { topGroupHeight, topClipExtension, bottomClipExtension };
}

export function computeStickySelectedPinTopGroupHeight(
  state: StickySelectedPinState,
  metrics: StickySelectedItemMetrics,
): number {
  return state.top
    ? metrics.headerHeight +
        (metrics.groupHeaderHeight ?? 0) +
        metrics.rowHeight
    : 0;
}

export interface SelectedPinHosts {
  readonly topHeader: HTMLElement;
  readonly topRow: HTMLElement;
  readonly bottomHeader: HTMLElement;
  readonly bottomRow: HTMLElement;
  readonly topGroupHeader: HTMLElement | null;
  readonly bottomGroupHeader: HTMLElement | null;
}

export function findSelectedPinHosts(
  origin: HTMLElement | null,
): SelectedPinHosts | null {
  const sidebarRoot = origin?.closest<HTMLElement>(
    '[data-testid="app-sidebar"]',
  );
  if (!sidebarRoot) return null;
  const topGroup = sidebarRoot.querySelector<HTMLElement>(
    SELECTED_PIN_TOP_SELECTOR,
  );
  const bottomGroup = sidebarRoot.querySelector<HTMLElement>(
    SELECTED_PIN_BOTTOM_SELECTOR,
  );
  const topHeader = topGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_HEADER_PART_SELECTOR,
  );
  const topRow = topGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_ROW_PART_SELECTOR,
  );
  const bottomHeader = bottomGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_HEADER_PART_SELECTOR,
  );
  const bottomRow = bottomGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_ROW_PART_SELECTOR,
  );
  if (!topHeader || !topRow || !bottomHeader || !bottomRow) return null;
  return {
    topHeader,
    topRow,
    bottomHeader,
    bottomRow,
    topGroupHeader:
      topGroup?.querySelector<HTMLElement>(
        SELECTED_PIN_GROUP_HEADER_PART_SELECTOR,
      ) ?? null,
    bottomGroupHeader:
      bottomGroup?.querySelector<HTMLElement>(
        SELECTED_PIN_GROUP_HEADER_PART_SELECTOR,
      ) ?? null,
  };
}

export function sameSelectedPinHosts(
  a: SelectedPinHosts | null,
  b: SelectedPinHosts | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.topHeader === b.topHeader &&
    a.topRow === b.topRow &&
    a.bottomHeader === b.bottomHeader &&
    a.bottomRow === b.bottomRow &&
    a.topGroupHeader === b.topGroupHeader &&
    a.bottomGroupHeader === b.bottomGroupHeader
  );
}

export function computeChatsSelectedPinState(params: {
  scrollTop: number;
  clientHeight: number;
  headerSeatBottom: number;
  rowFlowTop: number;
  rowHeight: number;
}): StickySelectedPinState {
  const { scrollTop, clientHeight, headerSeatBottom, rowFlowTop, rowHeight } =
    params;
  const rowViewportTop = rowFlowTop - scrollTop;
  if (scrollTop > 0 && rowViewportTop < headerSeatBottom) {
    return { top: true, bottom: 'none' };
  }
  if (rowViewportTop > clientHeight - rowHeight) {
    return { top: false, bottom: 'row' };
  }
  return NO_SELECTED_PIN;
}

export function computeChatsSelectedPinBand(
  state: StickySelectedPinState,
  rowHeight: number,
): StickySelectedPinBand {
  return {
    topGroupHeight: 0,
    topClipExtension: 0,
    bottomClipExtension: state.bottom === 'none' ? 0 : rowHeight,
  };
}

export interface ChatsSelectedPinHosts {
  readonly top: HTMLElement;
  readonly bottomRow: HTMLElement;
}

export function findChatsSelectedPinHosts(
  origin: HTMLElement | null,
): ChatsSelectedPinHosts | null {
  const sidebarRoot = origin?.closest<HTMLElement>(
    '[data-testid="app-sidebar"]',
  );
  if (!sidebarRoot) return null;
  const top = sidebarRoot
    .querySelector<HTMLElement>(CHATS_SELECTED_PIN_SELECTOR)
    ?.querySelector<HTMLElement>(SELECTED_PIN_ROW_PART_SELECTOR);
  const bottomRow = sidebarRoot
    .querySelector<HTMLElement>(SELECTED_PIN_BOTTOM_SELECTOR)
    ?.querySelector<HTMLElement>(SELECTED_PIN_ROW_PART_SELECTOR);
  if (!top || !bottomRow) return null;
  return { top, bottomRow };
}
