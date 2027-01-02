import { Button, ControlButton } from '../../primitives/Button';
import {
  createContext,
  Fragment,
  memo,
  useContext,
  useId,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type HTMLAttributes,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type NamedExoticComponent,
  type ReactNode,
} from 'react';
import {
  ChatIcon,
  CloseMediumIcon,
  PinIcon,
  QuestionMarkIcon,
} from '../../icons/AppIcons';
import { DragAndDropObserver } from '../../panels/dnd-observer';
import { SIDEBAR_INDICATOR_COLORS } from '../../lib/operational-status-colors';
import { useHorizontalOverflowScroll } from '../../lib/useHorizontalOverflowScroll';
import type { PanelDropEdge, PanelTabModel } from '../../panels/registry-types';
import { AgentStateGlyph } from '../AgentStateGlyph';
import { Dot } from '../../primitives/Badge';
import { HoverCard } from '../../primitives/HoverCard';
import { ThinkingSpinner } from '../../primitives/ThinkingSpinner';
import { Tooltip } from '../../primitives/Tooltip';
import { PanelAddTabButton } from './PanelAddTabButton';
import {
  PanelTabActionButton,
  type PanelTabAction,
} from './PanelTabActionButton';
import { TitlebarIconButton } from '../TitlebarIconButton';
import {
  edgeHintClearance,
  PanelTabEdgeHints,
  useHiddenBusyTabs,
} from './PanelTabEdgeHints';
import { PanelTabListButton } from './PanelTabListButton';
import { usePanelTabStripState } from './usePanelTabStripState';
import {
  clearPanelTabDrag,
  hasActivePanelTabDrag,
  readPanelTabDrag,
  startPanelTabDrag,
} from './panel-dnd';
import { PanelTabLiveReorderContext } from './panel-tab-live-reorder-context';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';

export interface PanelTabBarAddTab {
  label: string;
  onAddTab: (groupId: string) => void;
  addChat?: {
    label: string;
    onAddChat: (groupId: string) => void;
    openMenu?: (groupId: string) => void;
  };
  quickAdd?: { label: string; onQuickAdd: (groupId: string) => void };
  hidePrimary?: boolean;
  addPanel?: {
    label: string;
    onAddPanel: (groupId: string) => void;
    menu?: ReactNode;
  };
  menu?: ReactNode;
}

export type PanelTabStyle = 'classic' | 'fill';

interface PanelTabWidthHold {
  readonly widths: ReadonlyMap<string, number>;
  readonly gap: number;
  readonly crowdedAtStart: boolean;
  readonly stripWrapWidth: number | null;
  readonly quickAddAtStart: boolean;
  readonly freedByClosedTab: ReadonlyMap<
    string,
    {
      readonly px: number;
      readonly side: 'leading' | 'trailing';
      readonly tabsAtClose: readonly PanelTabModel[];
    }
  >;
}

export interface PanelTabBarProps {
  groupId: string;
  tabs: readonly PanelTabModel[];
  activePanelId: string | null;
  draggable?: boolean;
  onSelectTab: (groupId: string, panelId: string) => void;
  onCloseTab: (groupId: string, panelId: string) => void;
  onCloseTabs?: (groupId: string, panelIds: readonly string[]) => void;
  canBatchCloseTab?: ((tab: PanelTabModel) => boolean) | undefined;
  onTabIntent?: (
    groupId: string,
    tab: PanelTabModel,
    phase: 'start' | 'end',
    source: 'pointer' | 'focus',
  ) => void;
  canCloseTab?: (tab: PanelTabModel) => boolean;
  canDragTab?: (tab: PanelTabModel) => boolean;
  onReorderTab?: (groupId: string, panelId: string, toIndex: number) => void;
  onMovePanel?: (
    panelId: string,
    targetGroupId: string,
    edge: PanelDropEdge,
    targetIndex?: number,
  ) => void;
  canMovePanelHere?: (panelId: string, targetGroupId: string) => boolean;
  renderTabIcon?: (tab: PanelTabModel) => ReactNode;
  renderTabLabel?: (tab: PanelTabModel) => ReactNode;
  renderTabTrailing?: (tab: PanelTabModel) => ReactNode;
  getTabAction?: (tab: PanelTabModel) => PanelTabAction | null;
  renderTabAccessibleStatus?: (tab: PanelTabModel) => ReactNode;
  getTabTitle?: (tab: PanelTabModel) => string;
  isTabTitlePrivate?: (tab: PanelTabModel) => boolean;
  renderTabTooltip?: (tab: PanelTabModel) => ReactNode | null;
  renderTabHoverCard?: (tab: PanelTabModel) => ReactNode | null;
  addTab?: PanelTabBarAddTab;
  tabStyle?: PanelTabStyle;
  onTabContextMenu?: (
    groupId: string,
    panelId: string,
    clientX: number,
    clientY: number,
    selectedPanelIds?: readonly string[],
  ) => void;
  hideTabList?: boolean;
}

export const PANEL_TAB_BUSY_ATTRIBUTE = 'data-panel-tab-busy';

const PanelTabStyleContext = createContext<PanelTabStyle>('classic');

export function usePanelTabStyle(): PanelTabStyle {
  return useContext(PanelTabStyleContext);
}

const PanelTabPositionContext = createContext<number | null>(null);

export function usePanelTabPosition(): number | null {
  return useContext(PanelTabPositionContext);
}

export function PanelTabNumber({
  position,
}: {
  readonly position: number;
}): JSX.Element {
  return (
    <span
      className="inline-flex size-4 shrink-0 items-center justify-center leading-none fg-tertiary"
      data-testid="panel-tab-number"
    >
      {position}
    </span>
  );
}

export function PanelChatTabAttentionGlyph({
  label,
  ...props
}: {
  readonly label: string;
} & HTMLAttributes<HTMLSpanElement>): JSX.Element {
  return (
    <span
      className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
      {...props}
      title={label}
    >
      <Dot tone="attention" label={label} />
    </span>
  );
}

export function PanelFillChatTabGlyph({
  busy,
  unread = false,
  ...props
}: {
  readonly busy: boolean;
  readonly unread?: boolean;
} & HTMLAttributes<HTMLSpanElement>): JSX.Element {
  const position = usePanelTabPosition();
  if (busy) {
    return (
      <span
        className="inline-flex shrink-0 items-center"
        {...{ [PANEL_TAB_BUSY_ATTRIBUTE]: 'true' }}
        {...props}
      >
        <ThinkingSpinner sizePx={10} tone="accent" className="shrink-0" />
      </span>
    );
  }
  if (unread) {
    return (
      <span
        className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
        {...props}
      >
        <Dot tone="unread" />
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center" {...props}>
      {position === null ? (
        <ChatIcon size="sm" className="shrink-0" />
      ) : (
        <PanelTabNumber position={position} />
      )}
    </span>
  );
}

export function PanelChatTabBackgroundGlyph({
  backgroundTasks,
  fill,
  unread = false,
  blocksClose = false,
  ...props
}: {
  readonly backgroundTasks: number;
  readonly fill: boolean;
  readonly unread?: boolean;
  readonly blocksClose?: boolean;
} & HTMLAttributes<HTMLSpanElement>): JSX.Element {
  return (
    <span
      className="inline-flex shrink-0 items-center"
      {...(blocksClose ? { [PANEL_TAB_BUSY_ATTRIBUTE]: 'true' } : {})}
      {...props}
    >
      <AgentStateGlyph
        state="background"
        backgroundTasks={backgroundTasks}
        sizePx={fill ? 10 : 12}
        unread={unread}
      />
    </span>
  );
}

export function PanelChatTabQuestionMarker({
  chatId,
}: {
  readonly chatId: string;
}): JSX.Element {
  return (
    <span
      role="img"
      aria-label="Question waiting"
      data-testid={`panel-tab-question-${chatId}`}
      className={`inline-flex shrink-0 items-center justify-center ${SIDEBAR_INDICATOR_COLORS.warning}`}
    >
      <QuestionMarkIcon size={14} aria-hidden="true" />
    </span>
  );
}

export function PanelTabStyleProvider({
  value,
  children,
}: {
  value: PanelTabStyle;
  children: ReactNode;
}): JSX.Element {
  return (
    <PanelTabStyleContext.Provider value={value}>
      {children}
    </PanelTabStyleContext.Provider>
  );
}

function CloseGlyph(): JSX.Element {
  return <CloseMediumIcon size="sm" />;
}

function PinGlyph(): JSX.Element {
  return <PinIcon size="sm" />;
}

function scrollTabIntoView(
  container: HTMLDivElement,
  tab: HTMLDivElement,
): void {
  const containerRect = container.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  const tabLeft = tabRect.left - containerRect.left + container.scrollLeft;
  const tabRight = tabLeft + tabRect.width;
  const startInset = edgeHintClearance(container, 'start');
  const endInset = edgeHintClearance(container, 'end');
  const visibleLeft = container.scrollLeft + startInset;
  const visibleRight = container.scrollLeft + container.clientWidth - endInset;

  if (tabLeft < visibleLeft) {
    container.scrollLeft = tabLeft - startInset;
  } else if (tabRight > visibleRight) {
    container.scrollLeft = tabRight - container.clientWidth + endInset;
  }
}

interface TabStripDndSnapshot {
  groupId: string;
  tabs: readonly PanelTabModel[];
  onReorderTab?: (groupId: string, panelId: string, toIndex: number) => void;
  onMovePanel?: (
    panelId: string,
    targetGroupId: string,
    edge: PanelDropEdge,
    targetIndex?: number,
  ) => void;
  canMovePanelHere?: (panelId: string, targetGroupId: string) => boolean;
}

const TAB_HOVER_CARD_GAP_PX = 8;

function tabInsideTrigger(trigger: HTMLElement): Element | null {
  return trigger.querySelector('[role="tab"]');
}

function PanelTabWithHoverCard({
  panelId,
  card,
  children,
}: {
  panelId: string;
  card: ReactNode;
  children: JSX.Element;
}): JSX.Element {
  return (
    <HoverCard
      content={card}
      suppressed={card === null}
      dataTestId={`panel-tab-hover-card-${panelId}`}
      deferUntilInteraction
      handoffMotion="jump"
      elevation="menu"
      surfacePadding="compact"
      surfaceClassName="w-70"
      triggerDisplay="contents"
      placement="below-start"
      placementGap={TAB_HOVER_CARD_GAP_PX}
      getPlacementAnchor={tabInsideTrigger}
      aboveBrowser
    >
      {children}
    </HoverCard>
  );
}

function PanelTabBarComponent({
  groupId,
  tabs,
  activePanelId,
  draggable = true,
  onSelectTab,
  onCloseTab,
  onCloseTabs,
  canBatchCloseTab,
  onTabIntent,
  canCloseTab,
  canDragTab,
  onReorderTab,
  onMovePanel,
  canMovePanelHere,
  renderTabIcon,
  renderTabLabel,
  renderTabTrailing,
  getTabAction,
  renderTabAccessibleStatus,
  getTabTitle,
  isTabTitlePrivate,
  renderTabTooltip,
  renderTabHoverCard,
  addTab,
  tabStyle = 'classic',
  onTabContextMenu,
  hideTabList = false,
}: PanelTabBarProps): JSX.Element {
  const statusIdPrefix = useId();
  const titleMask = (tab: PanelTabModel): string =>
    isTabTitlePrivate?.(tab) === true ? ` ${REPLAY_MASK_CLASS}` : '';
  const closeLabelId = (tab: PanelTabModel): string =>
    `${statusIdPrefix}-${tab.panelId}-close`;
  const closeLabelProps = (
    tab: PanelTabModel,
    title: string,
  ): { 'aria-label': string } | { 'aria-labelledby': string } =>
    isTabTitlePrivate?.(tab) === true
      ? { 'aria-labelledby': closeLabelId(tab) }
      : { 'aria-label': `Close ${title}` };
  const closeLabel = (tab: PanelTabModel, title: string): ReactNode =>
    isTabTitlePrivate?.(tab) === true ? (
      <span className="sr-only" id={closeLabelId(tab)}>
        Close {title}
      </span>
    ) : null;
  const fill = tabStyle === 'fill';
  const [focusedPanelId, setFocusedPanelId] = useState<string | null>(null);
  const [selection, setSelection] = useState<{
    readonly ids: readonly string[];
    readonly anchor: string;
  } | null>(null);
  const tabElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const pinnedScroll = useHorizontalOverflowScroll<HTMLDivElement>();
  const unpinnedScroll = useHorizontalOverflowScroll<HTMLDivElement>();
  const pinnedStripRef = pinnedScroll.ref;
  const unpinnedStripRef = unpinnedScroll.ref;
  const hiddenRunning = useHiddenBusyTabs(
    unpinnedScroll.ref,
    unpinnedScroll.hasOverflow,
    PANEL_TAB_BUSY_ATTRIBUTE,
  );
  const hiddenPinnedRunning = useHiddenBusyTabs(
    pinnedScroll.ref,
    pinnedScroll.hasOverflow,
    PANEL_TAB_BUSY_ATTRIBUTE,
  );
  const hintEdges = fill
    ? '0000'
    : [
        hiddenPinnedRunning.start,
        hiddenPinnedRunning.end,
        hiddenRunning.start,
        hiddenRunning.end,
      ]
        .map((list) => (list.length > 0 ? '1' : '0'))
        .join('');
  const listRootRef = useRef<HTMLDivElement>(null);
  const stripState = usePanelTabStripState(
    unpinnedScroll.ref,
    pinnedScroll.ref,
    listRootRef,
    fill,
    tabs.some((tab) => tab.pinned === true),
  );
  const userScrolledRef = useRef(false);
  const anyPinned = tabs.some((tab) => tab.pinned === true);
  const lastActivePanelIdRef = useRef(activePanelId);
  useEffect(() => {
    const wraps = [pinnedScroll.ref, unpinnedScroll.ref]
      .map((ref) => ref.current?.parentElement)
      .filter((wrap): wrap is HTMLElement => wrap != null);
    const mark = (): void => {
      userScrolledRef.current = true;
    };
    const events = ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const;
    for (const wrap of wraps) {
      for (const name of events) {
        wrap.addEventListener(name, mark, { passive: true, capture: true });
      }
    }
    return (): void => {
      for (const wrap of wraps) {
        for (const name of events) {
          wrap.removeEventListener(name, mark, { capture: true });
        }
      }
    };
  }, [pinnedScroll.ref, unpinnedScroll.ref, anyPinned]);
  useLayoutEffect(() => {
    if (lastActivePanelIdRef.current !== activePanelId) {
      lastActivePanelIdRef.current = activePanelId;
      userScrolledRef.current = false;
    }
    if (!hintEdges.includes('1')) return;
    if (userScrolledRef.current) return;
    const tab =
      activePanelId === null
        ? undefined
        : tabElementsRef.current.get(activePanelId);
    const strip = tab?.closest<HTMLDivElement>('.canopy-panel-tab-strip');
    if (!strip || !tab) return;
    const box = strip.getBoundingClientRect();
    const rect = tab.getBoundingClientRect();
    if (rect.right <= box.left || rect.left >= box.right) return;
    scrollTabIntoView(strip, tab);
  }, [hintEdges, activePanelId]);

  const pinnedTabs = tabs.filter((tab) => tab.pinned === true);
  const unpinnedTabs = tabs.filter((tab) => tab.pinned !== true);
  const hasPinnedStrip = pinnedTabs.length > 0;
  const pinnedCount = pinnedTabs.length;

  const [widthHold, setWidthHold] = useState<PanelTabWidthHold | null>(null);
  const stripHold =
    fill &&
    widthHold !== null &&
    (unpinnedTabs.length > 1 ||
      (unpinnedTabs.length === 1 && widthHold.crowdedAtStart)) &&
    unpinnedTabs.every((tab) => widthHold.widths.has(tab.panelId))
      ? widthHold
      : null;
  const activeWidthHold = unpinnedTabs.length > 1 ? stripHold : null;
  useEffect(() => {
    if (widthHold === null) return;
    if (stripHold === null) {
      setWidthHold(null);
      return;
    }
    const refused = [...widthHold.freedByClosedTab].filter(
      ([panelId, freed]) =>
        tabs !== freed.tabsAtClose &&
        tabs.some((tab) => tab.panelId === panelId),
    );
    if (refused.length === 0) return;
    const freedByClosedTab = new Map(widthHold.freedByClosedTab);
    for (const [panelId] of refused) freedByClosedTab.delete(panelId);
    setWidthHold({ ...widthHold, freedByClosedTab });
  }, [tabs, widthHold, stripHold]);
  const widthHoldActiveRef = useRef(false);
  widthHoldActiveRef.current = activeWidthHold !== null;
  let heldLeadingPx = 0;
  let heldTrailingPx = 0;
  if (activeWidthHold !== null) {
    for (const [panelId, freed] of activeWidthHold.freedByClosedTab) {
      if (unpinnedTabs.some((tab) => tab.panelId === panelId)) continue;
      if (freed.side === 'leading') heldLeadingPx += freed.px;
      else heldTrailingPx += freed.px;
    }
  }
  const heldSpacerWidth = (freedPx: number): number =>
    activeWidthHold !== null && freedPx > 0
      ? Math.max(0, freedPx - activeWidthHold.gap)
      : 0;
  const heldLeadingSpacerPx = heldSpacerWidth(heldLeadingPx);
  const heldTrailingSpacerPx = heldSpacerWidth(heldTrailingPx);
  const activeAtHoldStartRef = useRef<string | null>(null);
  const closePointerTypeRef = useRef<string | null>(null);

  const holdWidthsForPointerClose = (panelId: string): void => {
    if (!fill || unpinnedTabs.length < 2) return;
    if (unpinnedTabs.length === 2 && !stripState.crowded) return;
    if (closePointerTypeRef.current !== 'mouse') return;
    const index = unpinnedTabs.findIndex((tab) => tab.panelId === panelId);
    if (index === -1) return;
    const strip = unpinnedScroll.ref.current;
    const view = strip?.ownerDocument.defaultView;
    const gap =
      strip && view
        ? Number.parseFloat(view.getComputedStyle(strip).columnGap) || 0
        : 0;
    const widths = new Map<string, number>();
    for (const tab of unpinnedTabs) {
      const element = tabElementsRef.current.get(tab.panelId);
      if (element) {
        widths.set(tab.panelId, element.getBoundingClientRect().width);
      }
    }
    if (activeWidthHold === null) activeAtHoldStartRef.current = activePanelId;
    const freedByClosedTab = new Map(activeWidthHold?.freedByClosedTab ?? []);
    freedByClosedTab.set(panelId, {
      px: (widths.get(panelId) ?? 0) + gap,
      side: index < unpinnedTabs.length - 1 ? 'trailing' : 'leading',
      tabsAtClose: tabs,
    });
    setWidthHold({
      widths,
      gap,
      freedByClosedTab,
      crowdedAtStart: activeWidthHold?.crowdedAtStart ?? stripState.crowded,
      stripWrapWidth:
        activeWidthHold?.stripWrapWidth ??
        strip?.parentElement?.getBoundingClientRect().width ??
        null,
      quickAddAtStart:
        activeWidthHold?.quickAddAtStart ?? addTab?.quickAdd !== undefined,
    });
  };

  const tabSelectable = (tab: PanelTabModel): boolean =>
    tab.pinned !== true &&
    (canCloseTab ? canCloseTab(tab) : true) &&
    (canBatchCloseTab ? canBatchCloseTab(tab) : true);
  if (selection !== null) {
    const present = selection.ids.filter((id) =>
      tabs.some((tab) => tab.panelId === id),
    );
    if (
      present.length === 0 ||
      !tabs.some((tab) => tab.panelId === selection.anchor)
    ) {
      setSelection(null);
    } else if (present.length !== selection.ids.length) {
      setSelection({ anchor: selection.anchor, ids: present });
    }
  }
  const selectedIds =
    selection === null
      ? []
      : tabs
          .filter(
            (tab) => selection.ids.includes(tab.panelId) && tabSelectable(tab),
          )
          .map((tab) => tab.panelId);
  const bulkSelected = selectedIds.length >= 2 ? selectedIds : [];

  const tabClosableByGesture = (tab: PanelTabModel): boolean => {
    if (tab.pinned === true) return false;
    if (canCloseTab && !canCloseTab(tab)) return false;
    const element = tabElementsRef.current.get(tab.panelId);
    return (
      element?.querySelector(`[${PANEL_TAB_BUSY_ATTRIBUTE}]`) == null &&
      element?.hasAttribute(PANEL_TAB_BUSY_ATTRIBUTE) !== true
    );
  };

  const barRef = useRef<HTMLDivElement>(null);

  const [draggingPanelId, setDraggingPanelId] = useState<string | null>(null);
  const [dropIndicatorIndex, setDropIndicatorIndex] = useState<number | null>(
    null,
  );

  const dndSnapshotRef = useRef<TabStripDndSnapshot>({
    groupId,
    tabs,
    onReorderTab,
    onMovePanel,
    canMovePanelHere,
  });
  dndSnapshotRef.current = {
    groupId,
    tabs,
    onReorderTab,
    onMovePanel,
    canMovePanelHere,
  };

  useEffect(() => {
    const strips = [pinnedStripRef.current, unpinnedStripRef.current].filter(
      (element): element is HTMLDivElement => element !== null,
    );

    if (strips.length === 0) {
      return undefined;
    }

    const insertionIndexAt = (clientX: number): number => {
      const { tabs: currentTabs } = dndSnapshotRef.current;

      for (let index = 0; index < currentTabs.length; index++) {
        const element = tabElementsRef.current.get(currentTabs[index].panelId);

        if (!element) {
          continue;
        }

        const rect = element.getBoundingClientRect();

        if (clientX <= rect.left + rect.width / 2) {
          return index;
        }
      }

      return currentTabs.length;
    };

    const observers = strips.map(
      (strip) =>
        new DragAndDropObserver(strip, {
          onDragOver: (event): void => {
            if (!hasActivePanelTabDrag()) {
              return;
            }

            const {
              groupId: stripGroupId,
              onMovePanel: move,
              canMovePanelHere: canMove,
            } = dndSnapshotRef.current;
            const dragged = readPanelTabDrag();

            if (
              dragged?.sourceGroupId !== stripGroupId &&
              (move === undefined ||
                (dragged !== null &&
                  canMove?.(dragged.panelId, stripGroupId) === false))
            ) {
              setDropIndicatorIndex(null);
              return;
            }

            setDropIndicatorIndex(insertionIndexAt(event.clientX));
          },
          onDragLeave: (): void => {
            setDropIndicatorIndex(null);
          },
          onDragEnd: (): void => {
            setDropIndicatorIndex(null);
          },
          onDrop: (event): void => {
            setDropIndicatorIndex(null);

            const dragged = readPanelTabDrag();

            if (!dragged) {
              return;
            }

            clearPanelTabDrag();

            const {
              groupId: targetGroupId,
              tabs: currentTabs,
              onReorderTab: reorder,
              onMovePanel: move,
              canMovePanelHere: canMove,
            } = dndSnapshotRef.current;

            const insertionIndex = insertionIndexAt(event.clientX);

            if (dragged.sourceGroupId !== targetGroupId) {
              if (canMove?.(dragged.panelId, targetGroupId) === false) {
                return;
              }
              move?.(dragged.panelId, targetGroupId, 'center', insertionIndex);
              return;
            }

            const fromIndex = currentTabs.findIndex(
              (tab) => tab.panelId === dragged.panelId,
            );

            if (fromIndex === -1) {
              return;
            }

            const toIndex =
              insertionIndex > fromIndex ? insertionIndex - 1 : insertionIndex;

            if (toIndex !== fromIndex) {
              reorder?.(targetGroupId, dragged.panelId, toIndex);
            }
          },
        }),
    );

    return (): void => {
      for (const observer of observers) {
        observer.dispose();
      }
    };
  }, [hasPinnedStrip, pinnedStripRef, unpinnedStripRef]);

  const liveReorder = useContext(PanelTabLiveReorderContext)({
    fill,
    draggingPanelId,
    tabs,
    barRef,
    tabElementsRef,
    stripRef: dndSnapshotRef,
    setDropIndicatorIndex,
    getTabTitle,
    isTabTitlePrivate,
  });

  const revealActiveTab = (): boolean => {
    if (activePanelId === null) {
      return true;
    }

    const isActivePinned = pinnedTabs.some(
      (tab) => tab.panelId === activePanelId,
    );

    if (widthHoldActiveRef.current && !isActivePinned) {
      return true;
    }
    const activeStripTabs = isActivePinned ? pinnedTabs : unpinnedTabs;

    if (activeStripTabs.length <= 1) {
      return true;
    }

    const activeScroll = isActivePinned ? pinnedScroll : unpinnedScroll;
    const strip = activeScroll.ref.current;

    if (
      activeStripTabs[0]?.panelId === activePanelId &&
      strip?.scrollLeft === 0
    ) {
      return true;
    }

    const hasCurrentOverflow =
      strip !== null && strip.scrollWidth - strip.clientWidth > 1;
    if (!activeScroll.hasOverflow && !hasCurrentOverflow) {
      return true;
    }

    const activeTab = tabElementsRef.current.get(activePanelId);
    if (!activeTab) {
      return false;
    }

    if (!strip || strip.clientWidth === 0) {
      return false;
    }

    scrollTabIntoView(strip, activeTab);
    return true;
  };

  const layoutRevealSettledRef = useRef(false);

  const activeIsPinned = tabs.some(
    (tab) => tab.panelId === activePanelId && tab.pinned === true,
  );
  useLayoutEffect(() => {
    layoutRevealSettledRef.current = revealActiveTab();
  }, [
    activePanelId,
    activeIsPinned,
    tabs.length,
    fill,
    pinnedScroll.hasOverflow,
    pinnedScroll.ref,
    unpinnedScroll.hasOverflow,
    unpinnedScroll.ref,
  ]);

  const unpinnedWidth = hiddenRunning.width;
  const pinnedWidth = hiddenPinnedRunning.width;
  useLayoutEffect(() => {
    if (userScrolledRef.current) return;
    revealActiveTab();
  }, [unpinnedWidth, pinnedWidth]);

  const revealFocusedStripTab = (): void => {
    const focused = barRef.current?.ownerDocument.activeElement;
    if (!focused) return;
    const tab = [...tabElementsRef.current.values()].find(
      (element) => element === focused,
    );
    const strip = tab?.closest<HTMLDivElement>('.canopy-panel-tab-strip');
    if (!tab || !strip) return;
    if (widthHoldActiveRef.current && strip === unpinnedStripRef.current) {
      return;
    }
    scrollTabIntoView(strip, tab);
  };
  useLayoutEffect(() => {
    revealFocusedStripTab();
  }, [tabs.length]);

  const widthHoldActive = activeWidthHold !== null;
  useLayoutEffect(() => {
    if (widthHoldActive) return;
    const startedOn = activeAtHoldStartRef.current;
    activeAtHoldStartRef.current = null;
    if (startedOn !== null && startedOn !== activePanelId) revealActiveTab();
    revealFocusedStripTab();
  }, [widthHoldActive]);

  useEffect(() => {
    if (!layoutRevealSettledRef.current) {
      layoutRevealSettledRef.current = revealActiveTab();
    }
  }, [
    activePanelId,
    activeIsPinned,
    tabs.length,
    fill,
    pinnedScroll.hasOverflow,
    pinnedScroll.ref,
    unpinnedScroll.hasOverflow,
    unpinnedScroll.ref,
  ]);

  const handleTabDragStart = (
    event: ReactDragEvent<HTMLDivElement>,
    panelId: string,
  ): void => {
    startPanelTabDrag({ panelId, sourceGroupId: groupId });
    setDraggingPanelId(panelId);

    const dataTransfer: DataTransfer | null = event.dataTransfer;

    if (dataTransfer) {
      dataTransfer.effectAllowed = 'move';
    }

    liveReorder.dragStart(event, panelId);
  };

  const handleTabDragEnd = (): void => {
    clearPanelTabDrag();
    setDraggingPanelId(null);
    setDropIndicatorIndex(null);
    liveReorder.dragEnd();
  };

  const rovingPanelId =
    focusedPanelId !== null &&
    tabs.some((tab) => tab.panelId === focusedPanelId)
      ? focusedPanelId
      : (activePanelId ?? tabs[0]?.panelId ?? null);

  const focusTabAt = (index: number): void => {
    const tab = tabs[index];

    if (!tab) {
      return;
    }

    setFocusedPanelId(tab.panelId);
    tabElementsRef.current.get(tab.panelId)?.focus();
  };

  const selectFromClick = (
    event: ReactMouseEvent<HTMLDivElement>,
    tab: PanelTabModel,
  ): boolean => {
    const toggle = event.metaKey || event.ctrlKey;
    if (!toggle && !event.shiftKey) return false;
    event.preventDefault();
    const usable = (candidate: PanelTabModel): boolean =>
      tabSelectable(candidate) && tabClosableByGesture(candidate);
    if (event.shiftKey) {
      const anchor =
        selection?.anchor ?? activePanelId ?? tabs[0]?.panelId ?? tab.panelId;
      const from = tabs.findIndex((candidate) => candidate.panelId === anchor);
      const to = tabs.findIndex(
        (candidate) => candidate.panelId === tab.panelId,
      );
      if (from === -1 || to === -1) return true;
      const [start, end] = from <= to ? [from, to] : [to, from];
      setSelection({
        anchor,
        ids: tabs
          .slice(start, end + 1)
          .filter(usable)
          .map((candidate) => candidate.panelId),
      });
      return true;
    }
    const base =
      selection?.ids ??
      tabs
        .filter(
          (candidate) =>
            candidate.panelId === activePanelId && usable(candidate),
        )
        .map((candidate) => candidate.panelId);
    const ids = base.includes(tab.panelId)
      ? base.filter((id) => id !== tab.panelId)
      : usable(tab)
        ? [...base, tab.panelId]
        : base;
    setSelection({ anchor: tab.panelId, ids });
    return true;
  };

  const closeSelection = (): void => {
    const ids = bulkSelected;
    if (ids.length === 0) return;
    if (onCloseTabs) {
      onCloseTabs(groupId, ids);
      return;
    }
    for (const panelId of ids) onCloseTab(groupId, panelId);
  };

  const refocusAfterCloseRef = useRef(false);
  const focusStripTab = (exclude: readonly string[]): void => {
    const target =
      tabs.find(
        (tab) =>
          tab.panelId === activePanelId && !exclude.includes(tab.panelId),
      ) ?? tabs.find((tab) => !exclude.includes(tab.panelId));
    const element =
      target === undefined
        ? undefined
        : tabElementsRef.current.get(target.panelId);
    if (!target || !element) {
      refocusAfterCloseRef.current = true;
      return;
    }
    setFocusedPanelId(target.panelId);
    element.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!refocusAfterCloseRef.current || activePanelId === null) return;
    const element = tabElementsRef.current.get(activePanelId);
    if (!element) return;
    refocusAfterCloseRef.current = false;
    const focused = element.ownerDocument.activeElement;
    if (focused !== null && focused !== element.ownerDocument.body) return;
    setFocusedPanelId(activePanelId);
    element.focus({ preventScroll: true });
  }, [activePanelId, tabs]);

  const clearSelectionOnEscape = (
    event: ReactKeyboardEvent<HTMLElement>,
  ): boolean => {
    if (
      event.key !== 'Escape' ||
      selection === null ||
      event.currentTarget.ownerDocument.querySelector(
        '.canopy-floating-menu',
      ) !== null
    ) {
      return false;
    }
    event.preventDefault();
    setSelection(null);
    return true;
  };

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    index: number,
  ): void => {
    if (clearSelectionOnEscape(event)) return;
    if (
      (event.key === 'Delete' || event.key === 'Backspace') &&
      !event.repeat &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      bulkSelected.includes(tabs[index].panelId) &&
      tabs.some((candidate) => !bulkSelected.includes(candidate.panelId))
    ) {
      event.preventDefault();
      const stays = (candidate: PanelTabModel | undefined): boolean =>
        candidate !== undefined && !bulkSelected.includes(candidate.panelId);
      let next: PanelTabModel | undefined;
      for (let step = 1; step < tabs.length && next === undefined; step += 1) {
        const right = tabs[index + step];
        const left = tabs[index - step];
        if (stays(right)) next = right;
        else if (stays(left)) next = left;
      }
      const nextElement =
        next === undefined
          ? undefined
          : tabElementsRef.current.get(next.panelId);
      if (next && nextElement) {
        setFocusedPanelId(next.panelId);
        nextElement.focus();
      }
      closeSelection();
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const delta = event.key === 'ArrowLeft' ? -1 : 1;
      focusTabAt((index + delta + tabs.length) % tabs.length);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusTabAt(event.key === 'Home' ? 0 : tabs.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectTab(groupId, tabs[index].panelId);
    } else if (
      (event.key === 'Delete' || event.key === 'Backspace') &&
      !event.repeat &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      const target = tabs[index];
      const successor = tabs[index + 1] ?? tabs[index - 1];
      if (successor === undefined || !tabClosableByGesture(target)) return;
      event.preventDefault();
      if (widthHold !== null) {
        activeAtHoldStartRef.current = null;
        setWidthHold(null);
      }
      const successorElement = tabElementsRef.current.get(successor.panelId);
      if (successorElement) {
        setFocusedPanelId(successor.panelId);
        successorElement.focus();
        const strip = successorElement.closest<HTMLDivElement>(
          '.canopy-panel-tab-strip',
        );
        if (strip) scrollTabIntoView(strip, successorElement);
      }
      onCloseTab(groupId, target.panelId);
    }
  };

  const draggedTab =
    draggingPanelId === null
      ? undefined
      : tabs.find((tab) => tab.panelId === draggingPanelId);
  const draggedSectionPinned = draggedTab ? draggedTab.pinned === true : null;
  useLayoutEffect(() => {
    if (draggedSectionPinned === null) return;
    const grid = barRef.current?.closest('[data-workspace-grid]');
    if (!grid) return;
    grid.setAttribute('data-panel-tab-dragging', '');
    return (): void => grid.removeAttribute('data-panel-tab-dragging');
  }, [draggedSectionPinned]);

  const displayDropIndex =
    dropIndicatorIndex === null
      ? null
      : draggedSectionPinned === true
        ? Math.min(dropIndicatorIndex, pinnedCount)
        : draggedSectionPinned === false
          ? Math.max(dropIndicatorIndex, pinnedCount)
          : dropIndicatorIndex;

  const renderFillTabContent = (
    tab: PanelTabModel,
    {
      icon,
      title,
      customTooltip,
      hoverCard,
      tabIsPinned,
      position,
    }: {
      icon: ReactNode;
      title: string;
      customTooltip: ReactNode;
      hoverCard: ReactNode;
      tabIsPinned: boolean;
      position: number;
    },
  ): JSX.Element => {
    const trailing = renderTabTrailing ? (
      <span className="canopy-panel-tab-trailing">
        {renderTabTrailing(tab)}
      </span>
    ) : null;

    if (tabIsPinned) {
      return (
        <>
          <span className="canopy-panel-tab-main">
            <span className="canopy-panel-tab-icon" aria-hidden="true">
              <PanelTabPositionContext.Provider value={position}>
                {icon ?? <PinGlyph />}
              </PanelTabPositionContext.Provider>
            </span>
          </span>
          {trailing}
        </>
      );
    }

    const closeControl =
      canCloseTab && !canCloseTab(tab) ? null : (
        <span className="canopy-panel-tab-close-probe">
          <span
            className={`canopy-panel-tab-close-slot inline-flex${titleMask(tab)}`}
          >
            <ControlButton
              type="button"
              presentation="panel-tab-close"
              data-testid={`panel-tab-close-${tab.panelId}`}
              {...closeLabelProps(tab, title)}
              tabIndex={-1}
              onPointerDown={(event): void => {
                closePointerTypeRef.current = event.pointerType;
              }}
              onClick={(event: ReactMouseEvent<HTMLButtonElement>): void => {
                event.stopPropagation();
                if (event.detail > 0) holdWidthsForPointerClose(tab.panelId);
                onCloseTab(groupId, tab.panelId);
              }}
            >
              <CloseGlyph />
            </ControlButton>
            {closeLabel(tab, title)}
          </span>
        </span>
      );

    return (
      <span className="canopy-panel-tab-main">
        {icon ? (
          <span className="canopy-panel-tab-icon" aria-hidden="true">
            <PanelTabPositionContext.Provider value={position}>
              {icon}
            </PanelTabPositionContext.Provider>
          </span>
        ) : null}
        <span className="canopy-panel-tab-label">
          {hoverCard !== null ? (
            <span className="canopy-panel-tab-title">
              {renderTabLabel ? renderTabLabel(tab) : tab.title}
            </span>
          ) : customTooltip !== null ? (
            <Tooltip
              placement="top"
              label={customTooltip}
              suppressed={draggingPanelId !== null}
              allowShrink
              className="flex-auto"
            >
              <span className="canopy-panel-tab-title">
                {renderTabLabel ? renderTabLabel(tab) : tab.title}
              </span>
            </Tooltip>
          ) : (
            <span className="canopy-panel-tab-title" title={title}>
              {renderTabLabel ? renderTabLabel(tab) : tab.title}
            </span>
          )}
          {trailing}
          {closeControl}
        </span>
      </span>
    );
  };

  const renderTab = (tab: PanelTabModel): JSX.Element => {
    const fullIndex = tabs.findIndex((t) => t.panelId === tab.panelId);
    const isActive = tab.panelId === activePanelId;
    const tabIsPinned = tab.pinned === true;
    const tabDraggable = draggable && (canDragTab?.(tab) ?? true);
    const icon = renderTabIcon?.(tab);
    const title = getTabTitle?.(tab) ?? tab.title;
    const privateTitle = isTabTitlePrivate?.(tab) === true;
    const titleId = `${statusIdPrefix}-${tab.panelId}-title`;
    const customTooltip =
      renderTabTooltip?.(tab) ??
      ((renderTabHoverCard || privateTitle) && !tabIsPinned ? (
        <span
          className={`block max-w-80 break-words whitespace-normal${titleMask(tab)}`}
        >
          {renderTabLabel?.(tab) ?? title}
        </span>
      ) : null);
    const action = getTabAction?.(tab) ?? null;
    const hoverCard =
      isActive || tabIsPinned ? null : (renderTabHoverCard?.(tab) ?? null);

    const heldWidth = tabIsPinned
      ? undefined
      : activeWidthHold?.widths.get(tab.panelId);

    const classNames = ['canopy-panel-tab'];
    if (privateTitle) classNames.push(AUTOCAPTURE_IGNORE_CLASS);

    if (tabIsPinned) {
      classNames.push('canopy-panel-tab-pinned');
    }

    if (action !== null && !tabIsPinned)
      classNames.push('canopy-panel-tab-with-action');

    if (tab.panelId === draggingPanelId) {
      classNames.push('canopy-panel-tab-dragging');
    }

    const sameSection =
      draggedSectionPinned === null || draggedSectionPinned === tabIsPinned;
    if (sameSection && displayDropIndex !== null) {
      const sectionEndIndex =
        draggedSectionPinned === true ? pinnedCount : tabs.length;
      const sectionLastFullIndex = sectionEndIndex - 1;
      if (displayDropIndex === fullIndex) {
        classNames.push('canopy-panel-tab-drop-before');
      } else if (
        displayDropIndex === sectionEndIndex &&
        fullIndex === sectionLastFullIndex
      ) {
        classNames.push('canopy-panel-tab-drop-after');
      }
    }

    const openContextMenu = onTabContextMenu
      ? (event: ReactMouseEvent<HTMLElement>): void => {
          event.preventDefault();
          onTabContextMenu(
            groupId,
            tab.panelId,
            event.clientX,
            event.clientY,
            ...(bulkSelected.includes(tab.panelId) ? [bulkSelected] : []),
          );
        }
      : undefined;
    const withAction = (element: JSX.Element): JSX.Element =>
      action === null ? (
        element
      ) : (
        <Fragment key={tab.panelId}>
          {element}
          <PanelTabActionButton
            action={action}
            concealed={draggingPanelId !== null}
            pinned={tabIsPinned}
            onContextMenu={openContextMenu}
          />
        </Fragment>
      );

    const tabElement = (
      <div
        key={tab.panelId}
        role="tab"
        className={classNames.join(' ')}
        data-testid={`panel-tab-${tab.panelId}`}
        data-panel-kind={tab.kind}
        data-active={isActive ? 'true' : 'false'}
        data-pinned={tabIsPinned ? 'true' : 'false'}
        data-group-id={groupId}
        aria-selected={isActive}
        aria-label={tabIsPinned && !privateTitle ? title : undefined}
        aria-labelledby={tabIsPinned && privateTitle ? titleId : undefined}
        aria-describedby={
          tabIsPinned && renderTabAccessibleStatus
            ? `${statusIdPrefix}-${tab.panelId}`
            : undefined
        }
        tabIndex={tab.panelId === rovingPanelId ? 0 : -1}
        draggable={tabDraggable}
        ref={(element): void => {
          if (element) {
            tabElementsRef.current.set(tab.panelId, element);
          } else {
            tabElementsRef.current.delete(tab.panelId);
          }
        }}
        style={
          heldWidth === undefined
            ? undefined
            : {
                flexGrow: 0,
                flexShrink: 0,
                flexBasis: heldWidth,
                width: heldWidth,
                minWidth: heldWidth,
                maxWidth: heldWidth,
              }
        }
        data-bulk-selected={
          selectedIds.includes(tab.panelId) ? 'true' : undefined
        }
        onClick={(event): void => {
          setFocusedPanelId(tab.panelId);
          if (selectFromClick(event, tab)) return;
          setSelection(null);
          onSelectTab(groupId, tab.panelId);
        }}
        onMouseDown={(event): void => {
          if (event.button === 1) event.preventDefault();
        }}
        onAuxClick={(event): void => {
          if (event.button !== 1 || !tabClosableByGesture(tab)) return;
          event.preventDefault();
          closePointerTypeRef.current = 'mouse';
          holdWidthsForPointerClose(tab.panelId);
          onCloseTab(groupId, tab.panelId);
        }}
        onKeyDown={(event): void => {
          handleTabKeyDown(event, fullIndex);
        }}
        onContextMenu={openContextMenu}
        onPointerEnter={
          tabDraggable || onTabIntent
            ? (event): void => {
                if (tabDraggable) liveReorder.prepare?.(event);
                onTabIntent?.(groupId, tab, 'start', 'pointer');
              }
            : undefined
        }
        onPointerLeave={
          onTabIntent
            ? (): void => onTabIntent(groupId, tab, 'end', 'pointer')
            : undefined
        }
        onFocus={
          onTabIntent
            ? (event): void => {
                if (event.target === event.currentTarget)
                  onTabIntent(groupId, tab, 'start', 'focus');
              }
            : undefined
        }
        onBlur={
          onTabIntent
            ? (event): void => {
                if (event.target === event.currentTarget)
                  onTabIntent(groupId, tab, 'end', 'focus');
              }
            : undefined
        }
        onPointerDown={tabDraggable ? liveReorder.prepare : undefined}
        onDragStart={(event): void => {
          if (!tabDraggable) return;
          handleTabDragStart(event, tab.panelId);
        }}
        onDragEnd={(): void => {
          if (!tabDraggable) return;
          handleTabDragEnd();
        }}
      >
        {tabIsPinned && privateTitle ? (
          <span className={`sr-only ${REPLAY_MASK_CLASS}`} id={titleId}>
            {title}
          </span>
        ) : null}
        {tabIsPinned && renderTabAccessibleStatus ? (
          <span className="sr-only" id={`${statusIdPrefix}-${tab.panelId}`}>
            {renderTabAccessibleStatus(tab)}
          </span>
        ) : null}
        {fill ? (
          renderFillTabContent(tab, {
            icon,
            title,
            customTooltip,
            hoverCard,
            tabIsPinned,
            position: fullIndex + 1,
          })
        ) : tabIsPinned ? (
          <span className="canopy-panel-tab-main">
            <span className="canopy-panel-tab-icon" aria-hidden="true">
              {icon ?? <PinGlyph />}
            </span>
          </span>
        ) : (
          <>
            <span className="canopy-panel-tab-main">
              {icon ? (
                <span className="canopy-panel-tab-icon" aria-hidden="true">
                  {icon}
                </span>
              ) : null}
              {hoverCard !== null ? (
                <span className="canopy-panel-tab-title">
                  <span className="relative inline-flex w-full min-w-0">
                    <span className="truncate">
                      {renderTabLabel ? renderTabLabel(tab) : tab.title}
                    </span>
                  </span>
                </span>
              ) : customTooltip !== null ? (
                <Tooltip
                  placement="top"
                  label={customTooltip}
                  suppressed={draggingPanelId !== null}
                >
                  <span className="canopy-panel-tab-title">
                    {renderTabLabel ? renderTabLabel(tab) : tab.title}
                  </span>
                </Tooltip>
              ) : (
                <span className="canopy-panel-tab-title" title={title}>
                  {renderTabLabel ? renderTabLabel(tab) : tab.title}
                </span>
              )}
            </span>
            {renderTabTrailing ? renderTabTrailing(tab) : null}
            {canCloseTab && !canCloseTab(tab) ? null : (
              <span
                className={`canopy-panel-tab-close-slot inline-flex${titleMask(tab)}`}
              >
                <Tooltip
                  label={
                    privateTitle ? (
                      <>
                        Close <span className={REPLAY_MASK_CLASS}>{title}</span>
                      </>
                    ) : (
                      `Close ${title}`
                    )
                  }
                  disabled={hoverCard !== null}
                >
                  <ControlButton
                    type="button"
                    presentation="panel-tab-close"
                    data-testid={`panel-tab-close-${tab.panelId}`}
                    {...closeLabelProps(tab, title)}
                    tabIndex={-1}
                    onClick={(
                      event: ReactMouseEvent<HTMLButtonElement>,
                    ): void => {
                      event.stopPropagation();
                      onCloseTab(groupId, tab.panelId);
                    }}
                  >
                    <CloseGlyph />
                  </ControlButton>
                </Tooltip>
                {closeLabel(tab, title)}
              </span>
            )}
          </>
        )}
      </div>
    );

    if (!tabIsPinned && renderTabHoverCard) {
      return withAction(
        <PanelTabWithHoverCard
          key={tab.panelId}
          panelId={tab.panelId}
          card={hoverCard}
        >
          {tabElement}
        </PanelTabWithHoverCard>,
      );
    }

    if (!tabIsPinned) {
      return withAction(tabElement);
    }

    return withAction(
      <Tooltip
        key={tab.panelId}
        placement="top"
        {...(fill
          ? { allowShrink: true, className: 'canopy-panel-tab-pinned-trigger' }
          : {})}
        label={
          customTooltip ?? (
            <span className="canopy-panel-tab-pinned-tooltip">
              {renderTabIcon?.(tab) ? (
                <span className="canopy-panel-tab-icon" aria-hidden="true">
                  {renderTabIcon(tab)}
                </span>
              ) : null}
              <span className={privateTitle ? REPLAY_MASK_CLASS : undefined}>
                {renderTabLabel ? renderTabLabel(tab) : title}
              </span>
            </span>
          )
        }
      >
        {tabElement}
      </Tooltip>,
    );
  };

  return (
    <PanelTabStyleProvider value={tabStyle}>
      <div
        ref={barRef}
        className="canopy-panel-tab-bar"
        data-tab-style={tabStyle}
      >
        {hasPinnedStrip ? (
          <div className="canopy-panel-tab-strip-wrap canopy-panel-tab-strip-wrap-pinned">
            {
              <>
                <div
                  className="canopy-scroll-fade canopy-scroll-fade-start"
                  data-visible={pinnedScroll.showStartFade}
                  aria-hidden="true"
                />
                <div
                  className="canopy-scroll-fade canopy-scroll-fade-end"
                  data-visible={pinnedScroll.showEndFade}
                  aria-hidden="true"
                />
                <div
                  ref={pinnedScroll.thumbRef}
                  className="canopy-scroll-thumb"
                  data-overflow={pinnedScroll.hasOverflow}
                  data-revealed={pinnedScroll.isScrollbarRevealed}
                  aria-hidden="true"
                />
              </>
            }
            <div
              ref={pinnedStripRef}
              className="canopy-panel-tab-strip"
              data-panel-tab-dragging={
                draggedSectionPinned === true ? '' : undefined
              }
              role="tablist"
              aria-orientation="horizontal"
              aria-label="Pinned tabs"
              data-testid={`panel-tab-strip-pinned-${groupId}`}
            >
              {pinnedTabs.map((tab) => renderTab(tab))}
            </div>
            {fill ? null : (
              <PanelTabEdgeHints
                hidden={hiddenPinnedRunning}
                minTabWidth={28}
                testIdPrefix="panel-tab-edge-hint-pinned"
              />
            )}
          </div>
        ) : null}
        {hasPinnedStrip && unpinnedTabs.length > 0 ? (
          <div className="canopy-panel-tab-pinned-divider" aria-hidden="true" />
        ) : null}
        <div
          className="canopy-panel-tab-strip-wrap canopy-panel-tab-strip-wrap-unpinned"
          style={
            stripHold?.stripWrapWidth == null
              ? undefined
              : {
                  flexGrow: 0,
                  flexBasis: stripHold.stripWrapWidth,
                  maxWidth: stripHold.stripWrapWidth,
                }
          }
          onPointerLeave={
            fill && widthHold !== null
              ? (): void => setWidthHold(null)
              : undefined
          }
        >
          {
            <>
              <div
                className="canopy-scroll-fade canopy-scroll-fade-start"
                data-visible={unpinnedScroll.showStartFade}
                aria-hidden="true"
              />
              <div
                className="canopy-scroll-fade canopy-scroll-fade-end"
                data-visible={unpinnedScroll.showEndFade}
                aria-hidden="true"
              />
              <div
                ref={unpinnedScroll.thumbRef}
                className="canopy-scroll-thumb"
                data-overflow={unpinnedScroll.hasOverflow}
                data-revealed={unpinnedScroll.isScrollbarRevealed}
                data-active={unpinnedScroll.isScrollbarActive}
                aria-hidden="true"
              />
              {fill ? (
                <div
                  ref={unpinnedScroll.trackRef}
                  className="canopy-scroll-track"
                  data-overflow={unpinnedScroll.hasOverflow}
                  data-testid={`panel-tab-scroll-track-${groupId}`}
                  aria-hidden="true"
                />
              ) : null}
            </>
          }
          <div
            ref={unpinnedStripRef}
            className="canopy-panel-tab-strip"
            data-panel-tab-dragging={
              draggedSectionPinned === false ? '' : undefined
            }
            role="tablist"
            aria-label="Tabs"
            aria-orientation="horizontal"
            data-testid={`panel-tab-strip-${groupId}`}
          >
            {heldLeadingSpacerPx > 0 ? (
              <div
                aria-hidden="true"
                className="shrink-0"
                data-testid={`panel-tab-hold-spacer-leading-${groupId}`}
                style={{
                  flexBasis: heldLeadingSpacerPx,
                  width: heldLeadingSpacerPx,
                }}
              />
            ) : null}
            {unpinnedTabs.map((tab) => renderTab(tab))}
            {heldTrailingSpacerPx > 0 ? (
              <div
                aria-hidden="true"
                className="shrink-0"
                data-testid={`panel-tab-hold-spacer-${groupId}`}
                style={{
                  flexBasis: heldTrailingSpacerPx,
                  width: heldTrailingSpacerPx,
                }}
              />
            ) : null}
          </div>
          {fill ? null : (
            <PanelTabEdgeHints hidden={hiddenRunning} minTabWidth={96} />
          )}
        </div>
        {bulkSelected.length > 0 ? (
          <div
            role="group"
            aria-label="Selected tab actions"
            onKeyDown={(event): void => {
              if (clearSelectionOnEscape(event)) focusStripTab([]);
            }}
            className="flex shrink-0 items-center gap-1 pr-1"
            data-testid={`panel-tab-selection-bar-${groupId}`}
          >
            <span
              className="px-1.5 text-xs tabular-nums fg-secondary"
              data-testid={`panel-tab-selection-count-${groupId}`}
            >
              {bulkSelected.length} selected
            </span>
            <Button
              variant="secondary"
              size="compact"
              data-testid={`panel-tab-selection-close-${groupId}`}
              onClick={(): void => {
                focusStripTab(bulkSelected);
                closeSelection();
              }}
            >
              Close {bulkSelected.length}
            </Button>
            <TitlebarIconButton
              surface="panelTabStrip"
              icon={CloseMediumIcon}
              aria-label="Cancel selection"
              title="Cancel selection"
              data-testid={`panel-tab-selection-clear-${groupId}`}
              onClick={(): void => {
                focusStripTab([]);
                setSelection(null);
              }}
            />
          </div>
        ) : addTab ? (
          <PanelAddTabButton
            groupId={groupId}
            addTab={
              stripHold !== null &&
              !stripHold.quickAddAtStart &&
              addTab.quickAdd !== undefined
                ? { ...addTab, quickAdd: undefined }
                : addTab
            }
          />
        ) : null}
        {tabs.length > 0 ? (
          <PanelTabListButton
            rootRef={listRootRef}
            hidden={
              hideTabList ||
              (fill && !(stripHold?.crowdedAtStart ?? stripState.crowded))
            }
            unreadOutOfView={fill && stripState.unreadOutOfView}
            groupId={groupId}
            tabs={tabs}
            activePanelId={activePanelId}
            onSelectTab={(listGroupId, panelId): void => {
              onSelectTab(listGroupId, panelId);
              userScrolledRef.current = false;
              const tab = tabElementsRef.current.get(panelId);
              const tabStrip = tab?.closest<HTMLDivElement>(
                '.canopy-panel-tab-strip',
              );
              if (tab && tabStrip) scrollTabIntoView(tabStrip, tab);
              if (fill && !stripState.crowded) {
                tab?.focus({ preventScroll: true });
              }
            }}
            onCloseTab={onCloseTab}
            {...(onCloseTabs ? { onCloseTabs } : {})}
            {...(canBatchCloseTab ? { canBatchCloseTab } : {})}
            {...(canCloseTab ? { canCloseTab } : {})}
            renderIcon={(tab, position): ReactNode => (
              <PanelTabStyleProvider value={tabStyle}>
                <PanelTabPositionContext.Provider value={position}>
                  {renderTabIcon?.(tab) ?? null}
                </PanelTabPositionContext.Provider>
              </PanelTabStyleProvider>
            )}
            renderLabel={(tab): ReactNode =>
              renderTabLabel ? renderTabLabel(tab) : tab.title
            }
            renderTrailing={(tab): ReactNode => renderTabTrailing?.(tab)}
            getTitle={(tab): string => getTabTitle?.(tab) ?? tab.title}
            {...(isTabTitlePrivate
              ? { isTitlePrivate: isTabTitlePrivate }
              : {})}
          />
        ) : null}
      </div>
    </PanelTabStyleProvider>
  );
}

export const PanelTabBar: NamedExoticComponent<PanelTabBarProps> =
  memo(PanelTabBarComponent);
