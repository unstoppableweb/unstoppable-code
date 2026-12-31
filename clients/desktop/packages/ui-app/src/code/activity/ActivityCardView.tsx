'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type KeyboardEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from 'react';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MeasuringStrategy,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DropAnimation,
  type DropAnimationSideEffects,
  type Modifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { isKeyboardDragListener } from './SortableSection';
import {
  ActivityCardLayoutContext,
  ControlButton,
  ActivityItemDensityContext,
  DEFAULT_MENU_ROW_STYLE,
  Divider,
  ListRow,
  Surface,
  MenuItem,
  MenuItemIcon,
  MenuRowStyleProvider,
  Menu,
  PanelSectionHeaderActionSlotContext,
  type MenuRowStyle,
  HeaderActionDefaultToneContext,
  HeaderActionIconStyleContext,
  EmptyStateRow,
  OverlayScrollArea,
  DelayedLoadingPlaceholder,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  ChevronRightIcon,
  DragHandleIcon,
  MoreHorizontalIcon,
} from '@canopy/ui-shared/icons/AppIcons';

/**
 * What kind of row a section is. `work` is what happened in this worktree
 * (summary, changes, pull request, runs), `setup` is what the agent works
 * with (servers, scripts, hooks, plugins); both list in the person's order,
 * mixed freely. `add` collects the sections that are empty but still offer
 * an action; those live behind the card's More row instead of taking rows of
 * their own.
 */
export type ActivityCardRowGroup = 'work' | 'setup' | 'add';

/**
 * Pointer activation for reordering Activity sections, in the stacked panel
 * and the card's rows alike. This must stay distance-based: a
 * `delay` constraint makes dnd-kit cancel the drag as soon as the pointer
 * travels past `tolerance` before the delay elapses, so a normal
 * press-and-drag-immediately never activates (the long-press variant shipped
 * in 82ed49a590 broke reordering). The small distance threshold is what keeps
 * plain header and row clicks, and header-action clicks, from starting a drag.
 */
export const ACTIVITY_POINTER_DRAG_ACTIVATION_CONSTRAINT = {
  distance: 4,
} as const;

export interface ActivityCardRow {
  readonly key: string;
  readonly group: ActivityCardRowGroup;
  /** The block the section joins once it has content. */
  readonly block: Exclude<ActivityCardRowGroup, 'add'>;
  /** The section's plain name, for menus and screen readers. */
  readonly label: string;
  /** The row's text: the section name, or an empty section's action. */
  readonly title: ReactNode;
  readonly icon: ReactNode;
  /** Short state after the name (`2`, `9h ago`, `+133 -8`). */
  readonly value?: ReactNode;
  /** The section's own controls (refresh, review), shown while expanded. */
  readonly headerAction?: ReactNode;
  readonly renderBody: () => ReactNode;
  /**
   * Runs the row's action instead of expanding it. Empty sections whose
   * whole body would be one button (Generate summary, Add MCP server) use it.
   */
  readonly onActivate?: () => void;
  /**
   * The empty section's body is only its action, and the host keeps that
   * body mounted, hidden. Picked from More, the card asks it to run
   * (`onRunAction`).
   */
  readonly bodyIsAction?: boolean;
  /**
   * The section had content when this task last showed, and hasn't said yet
   * whether it still does. Its row holds its place, its value loading.
   */
  readonly pending?: boolean;
}

export interface ActivityCardViewProps {
  readonly rows: readonly ActivityCardRow[];
  /** Sections the user has expanded. */
  readonly expandedKeys: ReadonlySet<string>;
  readonly onToggleExpanded: (key: string) => void;
  /**
   * Moves `activeKey` to where `overKey` sits, both sections of one block.
   * Absent, the sections don't drag.
   */
  readonly onReorder?: (activeKey: string, overKey: string) => void;
  /** Asks an empty section's hidden body to run its action. */
  readonly onRunAction?: (key: string) => void;
  /** More opened, so the host can load the bodies its actions live in. */
  readonly onMoreOpen?: () => void;
  /**
   * An open section's header action slot appeared or went away. A body the
   * host renders outside the card (a retained body's portal) lifts its header
   * action into this element.
   */
  readonly onHeaderActionSlotChange?: (
    key: string,
    slot: HTMLElement | null,
  ) => void;
  /**
   * What the card says when no section has content, for a scope that shows
   * only some sections. Absent, it says nothing has happened here yet.
   */
  readonly emptyTitle?: string;
  /**
   * The sections are still saying whether they have content, and nothing
   * remembered says which will. The card shows a loading state instead of
   * its empty one, so it appears once rather than row by row.
   */
  readonly loading?: boolean;
}

const ACTIVITY_CARD_ROW_INSET: CSSProperties & Record<'--row-x', string> = {
  '--row-x': '10px',
};

/**
 * The card's rows: the menu's 32px row and 16px icon, with small text and the
 * sidebar rows' corner radius, so they match the rows beside the card. Its
 * icons set their own (tertiary) ink, so the icon tone here never applies.
 */
const CARD_ROW_STYLE: MenuRowStyle = {
  textStyle: 'small',
  iconTone: 'inherit',
  corners: 'row',
};

/**
 * The card's look for what it shows: section bodies draw plain rows at the
 * card's size, and their header controls take its neutral ink. Also wraps a
 * body the card renders elsewhere (a retained body's portal).
 */
export function ActivityCardStyle({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <MenuRowStyleProvider value={CARD_ROW_STYLE}>
      <ActivityItemDensityContext.Provider value="compact">
        <HeaderActionDefaultToneContext.Provider value="neutral">
          <HeaderActionIconStyleContext.Provider value="nested">
            <ActivityCardLayoutContext.Provider value>
              {children}
            </ActivityCardLayoutContext.Provider>
          </HeaderActionIconStyleContext.Provider>
        </HeaderActionDefaultToneContext.Provider>
      </ActivityItemDensityContext.Provider>
    </MenuRowStyleProvider>
  );
}

// One curve and length for everything that moves during a drag: the sections
// making room, the card rising under the picked-up header, and the header
// settling into its slot on release.
const DRAG_DURATION_MS = 200;
const DRAG_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const DRAG_TRANSITION = {
  duration: DRAG_DURATION_MS,
  easing: DRAG_EASING,
} as const;

/**
 * Marks the lifted header's card: a layer behind the header that fades in
 * and grows from 98% to full size, so the card appears to rise under the row
 * while the row itself never scales.
 */
const LIFT_SURFACE_ATTRIBUTE = 'data-drag-lift';

const LIFT_AT_REST: Keyframe = { opacity: 0, transform: 'scale(0.98)' };

/** How far the card has risen right now, so a quick drop lands from there. */
function currentLift(surface: Element): Keyframe {
  const style = getComputedStyle(surface);
  return {
    opacity: style.opacity,
    transform: style.transform === 'none' ? 'scale(1)' : style.transform,
  };
}

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Lifting: the header's card and shadow fade in under it and grow from 98%
 * instead of appearing at once.
 */
function animateLift(surface: HTMLElement | null): void {
  // React can attach the ref twice (Strict Mode). A second run would read
  // the first one's opening frame as the target and hold the card invisible.
  if (!surface || surface.getAnimations().length > 0) return;
  if (prefersReducedMotion()) return;
  surface.animate(
    [LIFT_AT_REST, { opacity: 1, transform: 'scale(1)' }],
    DRAG_TRANSITION,
  );
}

/**
 * Landing: the header keeps its card while it glides into its slot, so it
 * never shows through the sections moving out of its way, and fades the card
 * out only over the last stretch, once it is over its own slot. The section
 * itself stays hidden until the floating copy is gone: dnd-kit marks the drag
 * as over the moment you let go, which would otherwise draw the section in
 * its slot under the copy still on its way there.
 */
const settleIntoSlot: DropAnimationSideEffects = ({ active, dragOverlay }) => {
  const timing = { ...DRAG_TRANSITION, fill: 'forwards' } as const;
  const surface = dragOverlay.node.querySelector(`[${LIFT_SURFACE_ATTRIBUTE}]`);
  if (surface) {
    const from = currentLift(surface);
    for (const lift of surface.getAnimations()) lift.cancel();
    // Held at rest until the overlay is removed, so the card never returns.
    surface.animate(
      [
        { ...from, offset: 0 },
        { ...from, offset: 0.6 },
        { ...LIFT_AT_REST, offset: 1 },
      ],
      { ...timing, easing: 'linear' },
    );
  }
  // An animation outranks the inline style React writes when the drag ends.
  const hidden = active.node.animate(
    [{ opacity: '0' }, { opacity: '0' }],
    timing,
  );
  return (): void => {
    // The overlay goes away now; show the section in its slot in the same
    // frame so nothing blinks.
    active.node.style.opacity = '1';
    hidden.cancel();
  };
};

const DROP_ANIMATION: DropAnimation = {
  ...DRAG_TRANSITION,
  sideEffects: settleIntoSlot,
};

/**
 * The section the pointer is over, by the sections' resting places; between
 * sections (on a divider) the nearest one. Centre-only matching picks the
 * wrong slot when an open section is much taller than its neighbours.
 */
const pointerFirst: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length > 0 ? hits : closestCenter(args);
};

/** Sections move up and down only. */
const lockToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

/**
 * Sections only move up and down, so a drag scrolls its containers only
 * vertically. The grip sits at the left edge, where the default would
 * scroll sideways.
 */
export const VERTICAL_AUTO_SCROLL = { threshold: { x: 0, y: 0.2 } };

/** What a section's drag handle needs from its sortable wrapper. */
interface DragHandle {
  readonly onPointerDown?: PointerEventHandler<HTMLSpanElement>;
}

const DragHandleContext = createContext<DragHandle | null>(null);

function isSpanPointerHandler(
  listener: unknown,
): listener is PointerEventHandler<HTMLSpanElement> {
  return typeof listener === 'function';
}

/**
 * True inside the header that floats under the cursor while dragging, and
 * inside the section just dropped until the mouse moves again. The browser
 * does not count the dropped section as hovered until the mouse moves, so
 * without this it would flash its resting look (value, no handle) and then
 * its hover look the moment you nudge the mouse.
 */
type Lifted = false | 'overlay' | 'held';
const LiftedContext = createContext<Lifted>(false);

/** The hover chevron: tertiary, 1px to the right while hovered. */
const CHEVRON_CLASS =
  'shrink-0 fg-tertiary transition-transform duration-150 ease-out group-hover/list-row:translate-x-px motion-reduce:transition-none';

/**
 * One right-pointing chevron that turns down as its section opens, on the
 * same length as the rest of the card's motion.
 */
function SectionChevron({ open }: { readonly open: boolean }): JSX.Element {
  return (
    <span
      className={`inline-flex transition-transform duration-200 ease-out motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
    >
      <ChevronRightIcon aria-hidden="true" />
    </span>
  );
}

/**
 * The header's leading slot. At rest it shows the section's icon; hovered or
 * focused, a sortable section shows its drag grip there (the chevron moves
 * after the title), so header actions sit at the right edge with no room
 * kept for a handle. Lifted for a drag, the grip stays under the cursor.
 */
function HeaderLeading({
  sectionKey,
  icon,
  open,
}: {
  readonly sectionKey: string;
  readonly icon: ReactNode;
  readonly open: boolean;
}): JSX.Element {
  const handle = useContext(DragHandleContext);
  const lifted = useContext(LiftedContext);
  const grip = <DragHandleIcon size="xs" />;
  if (lifted !== false) {
    return <span className="inline-flex fg-tertiary">{grip}</span>;
  }
  const hoverSwap =
    'group-hover/list-row:hidden group-focus-visible/list-row:hidden';
  const hoverShow =
    'hidden group-hover/list-row:inline-flex group-focus-visible/list-row:inline-flex';
  return (
    <>
      <span className={`inline-flex fg-tertiary ${hoverSwap}`}>{icon}</span>
      {handle ? (
        <span
          aria-hidden="true"
          data-testid={`activity-card-drag-${sectionKey}`}
          onPointerDown={handle.onPointerDown}
          // The 4px padding (offset by the negative margin) widens what you
          // can grab without moving the grip off the icon's spot.
          className={`relative z-10 -m-1 cursor-grab touch-none items-center p-1 fg-tertiary active:cursor-grabbing ${hoverShow}`}
        >
          {grip}
        </span>
      ) : (
        <span className={`${hoverShow} ${CHEVRON_CLASS}`}>
          <SectionChevron open={open} />
        </span>
      )}
    </>
  );
}

/**
 * The open/close chevron beside the title of a sortable section while it is
 * hovered: its leading slot holds the drag grip then.
 */
function TitleChevron({
  open,
}: {
  readonly open: boolean;
}): JSX.Element | null {
  const handle = useContext(DragHandleContext);
  const lifted = useContext(LiftedContext);
  if (!handle && lifted === false) return null;
  return (
    <span
      className={`shrink-0 items-center ${
        lifted === false
          ? `hidden group-hover/list-row:inline-flex group-focus-visible/list-row:inline-flex ${CHEVRON_CLASS}`
          : 'inline-flex fg-tertiary'
      }`}
    >
      <SectionChevron open={open} />
    </span>
  );
}

/**
 * The header's value at the right end. An open section with header actions
 * shows the actions in its place, as the mock does, so the title keeps its
 * room.
 */
function HeaderTrailing({
  sectionKey,
  value,
  besideActions,
  pending = false,
}: {
  readonly sectionKey: string;
  readonly value: ReactNode;
  readonly besideActions: boolean;
  readonly pending?: boolean;
}): JSX.Element | null {
  if (besideActions) return null;
  if ((value === undefined || value === null) && pending) {
    // Only a slow answer shows the bar; a quick one never flashes it.
    return (
      <span
        className="inline-flex"
        data-testid={`activity-card-value-pending-${sectionKey}`}
      >
        <DelayedLoadingPlaceholder className="min-h-0">
          <Skeleton loading>
            <span className="text-xs">00 items</span>
          </Skeleton>
        </DelayedLoadingPlaceholder>
      </span>
    );
  }
  if (value === undefined || value === null) return null;
  return (
    <span
      className="inline-flex min-w-0 items-center truncate text-right tabular-nums fg-tertiary"
      data-testid={`activity-card-value-${sectionKey}`}
    >
      {value}
    </span>
  );
}

/** Plain sample sections for the loading state, of the loaded shape. */
const SAMPLE_ROWS: readonly ActivityCardRow[] = [
  'Section',
  'Another',
  'More',
].map(
  (title, index): ActivityCardRow => ({
    key: `sample-${index}`,
    group: 'setup',
    block: 'setup',
    label: title,
    title,
    icon: null,
    renderBody: (): ReactNode => null,
  }),
);

/**
 * The card while its sections first report, as sample headers measured into
 * bars. Only a slow first answer shows it; a quick one never flashes it.
 */
function CardLoading(): JSX.Element {
  return (
    <div data-testid="activity-card-loading">
      <DelayedLoadingPlaceholder className="min-h-0">
        <Skeleton loading label="Loading activity">
          {SAMPLE_ROWS.map((row) => (
            <SectionHeader
              key={row.key}
              row={row}
              expanded={false}
              onActivate={(): void => undefined}
            />
          ))}
        </Skeleton>
      </DelayedLoadingPlaceholder>
    </div>
  );
}

/**
 * A section's title row. It opens and closes the section below it. It draws
 * no hover fill, so it never reads as one of the rows it holds: hovering
 * swaps the icon for the drag grip (or a chevron); the title keeps its ink.
 */
function SectionHeader({
  row,
  expanded,
  bodyId,
  onActivate,
  actionSlotRef,
}: {
  readonly row: ActivityCardRow;
  readonly expanded: boolean;
  readonly bodyId?: string;
  readonly onActivate: () => void;
  /**
   * Where a section body lifts its own header control (Add attachments, Add
   * plugins): a body that owns that control's dialog portals it here, beside
   * the header's own action.
   */
  readonly actionSlotRef?: (element: HTMLElement | null) => void;
}): JSX.Element {
  const lifted = useContext(LiftedContext);
  const showActions = expanded && !lifted;
  const [slotFilled, setSlotFilled] = useState(false);
  const slotRef = useCallback(
    (element: HTMLElement | null): void => {
      actionSlotRef?.(element);
    },
    [actionSlotRef],
  );
  const hasOwnAction =
    row.headerAction !== undefined && row.headerAction !== null;
  const hasActions = showActions && (hasOwnAction || slotFilled);
  const slot = <SlotWatcher slotRef={slotRef} onFilledChange={setSlotFilled} />;
  return (
    // A header with no action of its own keeps the body's slot out of the
    // row, so an empty slot takes no room and the value stays put as the
    // section opens; a filled slot hides the value it would cover.
    <div className="relative">
      <ListRow
        hoverFill={false}
        aria-expanded={expanded}
        aria-controls={expanded ? bodyId : undefined}
        data-testid={`activity-card-row-${row.key}`}
        onClick={onActivate}
        icon={
          <HeaderLeading sectionKey={row.key} icon={row.icon} open={expanded} />
        }
        trailing={
          <HeaderTrailing
            sectionKey={row.key}
            value={row.value}
            besideActions={hasActions}
            pending={row.pending === true}
          />
        }
        actions={
          showActions && hasOwnAction ? (
            <>
              {row.headerAction}
              {slot}
            </>
          ) : undefined
        }
        actionsReveal={false}
      >
        {/* 12px from the icon: the row's 8px gap plus the slot's spare 3px and
            this 1px. */}
        <span className="ml-px flex min-w-0 items-center gap-1">
          <span className="block truncate text-xs fg-primary">{row.title}</span>
          <TitleChevron open={expanded} />
        </span>
      </ListRow>
      {showActions && !hasOwnAction ? (
        <span className="pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center gap-0.5 pr-1 [&>*]:pointer-events-auto">
          {slot}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The slot a section body portals its header control into. It reports
 * whether something is in it, so the header leaves the handle its room.
 */
function SlotWatcher({
  slotRef,
  onFilledChange,
}: {
  readonly slotRef: (element: HTMLElement | null) => void;
  readonly onFilledChange: (filled: boolean) => void;
}): JSX.Element {
  const [element, setElement] = useState<HTMLElement | null>(null);
  useEffect(() => {
    slotRef(element);
    return (): void => slotRef(null);
  }, [element, slotRef]);
  useEffect(() => {
    if (!element) {
      onFilledChange(false);
      return undefined;
    }
    const update = (): void => onFilledChange(element.childElementCount > 0);
    update();
    const observer = new MutationObserver(update);
    observer.observe(element, { childList: true });
    return (): void => {
      observer.disconnect();
      onFilledChange(false);
    };
  }, [element, onFilledChange]);
  return <span ref={setElement} className="inline-flex empty:hidden" />;
}

/**
 * One section of the card: its header, and its rows in place below it while
 * open. A hairline sits above every section but the first. Only the header's
 * handle starts a drag, after the same 4px the stacked panel waits for, so a
 * click on the title still opens and closes the section.
 */
function CardSection({
  row,
  expanded,
  divided,
  sortable,
  held,
  dragging,
  onActivate,
  onHeaderActionSlotChange,
}: {
  readonly row: ActivityCardRow;
  readonly expanded: boolean;
  /**
   * Draw the hairline above the section. It sits in the section's top
   * margin, outside the box that drags, so the floating header lines up with
   * its slot and lands on it without a jump.
   */
  readonly divided: boolean;
  /** The section can be dragged to any place in the card. */
  readonly sortable: boolean;
  /** Keep the dragging look: this section was just dropped. */
  readonly held: boolean;
  /** This section is the one being dragged, so its body folds away. */
  readonly dragging: boolean;
  readonly onActivate: () => void;
  readonly onHeaderActionSlotChange?: ActivityCardViewProps['onHeaderActionSlotChange'];
}): JSX.Element {
  const bodyId = useId();
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  const rowKey = row.key;
  useEffect(() => {
    onHeaderActionSlotChange?.(rowKey, actionSlot);
  }, [onHeaderActionSlotChange, rowKey, actionSlot]);
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: row.key,
    disabled: !sortable,
    transition: DRAG_TRANSITION,
  });
  // While dragging, the section's slot stays open but empty: the only copy
  // you see is the one under the cursor.
  const style: CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition,
    opacity: isDragging ? 0 : 1,
  };
  const pointerDown = listeners?.onPointerDown;
  const keyDown = listeners?.onKeyDown;
  const onKeyDown: KeyboardEventHandler<HTMLButtonElement> | undefined =
    isKeyboardDragListener(keyDown)
      ? (event): void => keyDown(event)
      : undefined;
  const open = expanded && !dragging;
  return (
    <div
      ref={setNodeRef}
      style={style}
      // The divider block: 4px, the hairline, 4px.
      className={`relative ${divided ? 'mt-[calc(8px+var(--border-hairline))]' : ''}`}
      data-testid={`activity-card-item-${row.key}`}
    >
      {divided ? (
        <div className="absolute inset-x-2 -top-1 -translate-y-full">
          <Divider tone="subtle" />
        </div>
      ) : null}
      {sortable ? (
        <ControlButton
          ref={setActivatorNodeRef}
          presentation="section-keyboard-reorder"
          {...attributes}
          aria-label={`Reorder ${row.label}`}
          onKeyDown={onKeyDown}
        >
          {`Reorder ${row.label}`}
        </ControlButton>
      ) : null}
      <DragHandleContext.Provider
        value={
          sortable
            ? {
                onPointerDown: isSpanPointerHandler(pointerDown)
                  ? (event): void => pointerDown(event)
                  : undefined,
              }
            : null
        }
      >
        <LiftedContext.Provider value={held ? 'held' : false}>
          <SectionHeader
            row={row}
            expanded={open}
            bodyId={bodyId}
            onActivate={onActivate}
            actionSlotRef={setActionSlot}
          />
        </LiftedContext.Provider>
      </DragHandleContext.Provider>
      {open ? (
        // Full width: the section's rows line up with its header, so they
        // read as its content by placement, without an indent or a box. A
        // long section scrolls under its header instead of growing past
        // SECTION_BODY_MAX_HEIGHT_CLASS; rows fade out at each cut (only
        // while more is past it): under the header, and down to the divider
        // below. The body
        // reaches 4px into the divider's spacing (-mb-1) and gives it back as
        // padding (pb-1): a last row sits 4px above the line, like the 4px
        // below it, and a cut body runs into the line with no empty band.
        <OverlayScrollArea
          className="-mb-1"
          viewportClassName={SECTION_BODY_MAX_HEIGHT_CLASS}
          edgeFadeSize={SECTION_BODY_FADE_PX}
          contentClassName="pb-1"
          keyboardScrollLabel={row.label}
          viewportProps={{
            id: bodyId,
            'data-testid': 'activity-card-detail',
            'data-section': row.key,
          }}
        >
          <PanelSectionHeaderActionSlotContext.Provider value={actionSlot}>
            {row.renderBody()}
          </PanelSectionHeaderActionSlotContext.Provider>
        </OverlayScrollArea>
      ) : null}
    </div>
  );
}

/** About seven and a half 32px rows: past it an open section scrolls. */
const SECTION_BODY_MAX_HEIGHT_CLASS = 'max-h-60';

/** A short fade at a scrolling section's cuts: half a row. */
const SECTION_BODY_FADE_PX = 16;

/**
 * The card's last row, below a divider: everything the empty sections offer,
 * in one menu.
 */
function MoreMenu({
  add,
  onChoose,
  onOpen,
}: {
  readonly add: readonly ActivityCardRow[];
  readonly onChoose: (row: ActivityCardRow) => void;
  readonly onOpen?: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  return (
    <>
      <ListRow
        ref={triggerRef}
        hoverFill={false}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid="activity-card-more"
        icon={
          <span className="inline-flex fg-tertiary">
            <MoreHorizontalIcon aria-hidden="true" />
          </span>
        }
        onClick={(): void => {
          if (!open) onOpen?.();
          setOpen(!open);
        }}
      >
        {/* With no hover fill, the label dims to say it's pointed at; only
            More does this, the sections' titles stay put. */}
        <span className="ml-px block truncate text-xs fg-primary group-hover/list-row:fg-secondary">
          More
        </span>
      </ListRow>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-left"
        data-testid="activity-card-more-menu"
        aria-label="More"
        className="w-56"
      >
        {/* The card's row style reaches through the portal; reset it. */}
        <MenuRowStyleProvider value={DEFAULT_MENU_ROW_STYLE}>
          {add.map((row) => (
            <MenuItem
              key={row.key}
              data-testid={`activity-card-row-${row.key}`}
              onClick={(): void => {
                setOpen(false);
                onChoose(row);
              }}
            >
              <MenuItemIcon tone="tertiary">{row.icon}</MenuItemIcon>
              <span className="min-w-0 flex-1 truncate">{row.title}</span>
            </MenuItem>
          ))}
        </MenuRowStyleProvider>
      </Menu>
    </>
  );
}

/**
 * The section just dropped keeps its dragging look until the mouse moves.
 * Moves during the landing are ignored: the floating copy is still over the
 * section then, so the browser could not hover it yet.
 */
function useHeldAfterDrop(): readonly [
  string | null,
  (key: string | null) => void,
] {
  const [held, setHeld] = useState<string | null>(null);
  useEffect(() => {
    if (held === null) return undefined;
    const release = (): void => setHeld(null);
    const timer = window.setTimeout(() => {
      window.addEventListener('pointermove', release, { once: true });
    }, DRAG_DURATION_MS);
    return (): void => {
      window.clearTimeout(timer);
      window.removeEventListener('pointermove', release);
    };
  }, [held]);
  return [held, setHeld];
}

/**
 * The Activity card's content: one list of sections, what happened in this
 * worktree (summary, changes, pull request, runs) and then what the agent
 * works with (servers, scripts, hooks, plugins), a hairline between each. A
 * section's title opens its rows in place below it. Below the last divider,
 * More offers what can still be added. The host owns the surface around it
 * and its toggle.
 */
export function ActivityCardView({
  rows,
  expandedKeys,
  onToggleExpanded,
  onReorder,
  onRunAction,
  onMoreOpen,
  onHeaderActionSlotChange,
  emptyTitle = 'Nothing has happened here yet.',
  loading = false,
}: ActivityCardViewProps): JSX.Element {
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: ACTIVITY_POINTER_DRAG_ACTIVATION_CONSTRAINT,
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const [dragging, setDragging] = useState<string | null>(null);
  const [held, setHeld] = useHeldAfterDrop();
  // More offers what an empty section can do, and choosing one only runs it:
  // the section joins the card once it has content. An empty section with no
  // action has nothing to offer there.
  const add = rows.filter(
    (row) =>
      row.group === 'add' &&
      (row.onActivate !== undefined || row.bodyIsAction === true),
  );
  // A section runs its one-step action, else opens in place.
  const activate = (row: ActivityCardRow): void => {
    if (row.onActivate) {
      row.onActivate();
      return;
    }
    onToggleExpanded(row.key);
  };
  // Sections with something to show, in the person's order: any section can
  // move anywhere, so the card shows exactly the order they set.
  const listed = rows.filter((row) => row.group !== 'add');
  const dragged = listed.find((row) => row.key === dragging);
  const handleDragEnd = ({ active, over }: DragEndEvent): void => {
    setDragging(null);
    setHeld(String(active.id));
    if (!over || !onReorder) return;
    const activeKey = String(active.id);
    const overKey = String(over.id);
    if (activeKey === overKey) return;
    onReorder(activeKey, overKey);
  };
  return (
    // Sections opened here draw plain rows at the card's size, and their
    // header controls take the card's neutral ink.
    <ActivityCardStyle>
      <div
        // Every row in the card, headers and items, keeps its text 10px in
        // from the row's edge; labels and notes use the same inset. A lifted
        // header's card and a row that holds rows keep their own.
        style={ACTIVITY_CARD_ROW_INSET}
        className="flex min-w-0 flex-col [&_.rounded-row:not([data-drag-lift],:has(.rounded-row))]:px-[var(--row-x)]"
        data-testid="activity-card-content"
      >
        {listed.length === 0 && loading ? (
          <CardLoading />
        ) : listed.length === 0 ? (
          <div className="px-2">
            <EmptyStateRow testId="activity-card-empty" title={emptyTitle} />
          </div>
        ) : (
          <div className="flex flex-col" data-testid="activity-card-overview">
            <DndContext
              sensors={sensors}
              collisionDetection={pointerFirst}
              // Folding the dragged section's body changes every rect below
              // it.
              measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
              modifiers={[lockToVerticalAxis]}
              autoScroll={VERTICAL_AUTO_SCROLL}
              onDragStart={({ active }): void => setDragging(String(active.id))}
              onDragEnd={handleDragEnd}
              onDragCancel={({ active }): void => {
                setDragging(null);
                setHeld(String(active.id));
              }}
            >
              <SortableContext
                items={listed.map((row) => row.key)}
                strategy={verticalListSortingStrategy}
              >
                {listed.map((row, index) => (
                  <CardSection
                    key={row.key}
                    row={row}
                    expanded={expandedKeys.has(row.key)}
                    divided={index > 0}
                    sortable={onReorder !== undefined}
                    held={held === row.key}
                    dragging={dragging === row.key}
                    onActivate={(): void => activate(row)}
                    onHeaderActionSlotChange={onHeaderActionSlotChange}
                  />
                ))}
              </SortableContext>
              {/* The header under the cursor. On release it glides into the
                  slot the placeholder holds instead of jumping there. */}
              <DragOverlay dropAnimation={DROP_ANIMATION}>
                {dragged ? (
                  <div className="relative cursor-grabbing">
                    <div
                      ref={animateLift}
                      {...{ [LIFT_SURFACE_ATTRIBUTE]: '' }}
                      aria-hidden="true"
                      className="absolute inset-0 grid"
                    >
                      <Surface variant="floating" corner="row" />
                    </div>
                    <div className="relative">
                      <LiftedContext.Provider value="overlay">
                        <SectionHeader
                          row={dragged}
                          expanded={expandedKeys.has(dragged.key)}
                          onActivate={(): void => undefined}
                        />
                      </LiftedContext.Provider>
                    </div>
                  </div>
                ) : null}
              </DragOverlay>
            </DndContext>
          </div>
        )}
        {add.length > 0 ? (
          <>
            {/* Inset to the rows' 8px padding, so it starts at their icons
                and ends with their labels; 4px of space above and below. */}
            <div className="px-2 py-1">
              <Divider tone="subtle" />
            </div>
            <MoreMenu
              add={add}
              onOpen={onMoreOpen}
              onChoose={(row): void => {
                if (row.onActivate) row.onActivate();
                else onRunAction?.(row.key);
              }}
            />
          </>
        ) : null}
      </div>
    </ActivityCardStyle>
  );
}
