'use client';

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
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
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useDndContext,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type KeyboardCoordinateGetter,
  type Modifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  hasSortableData,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { isKeyboardDragListener } from './SortableSection';
import {
  ActivityCardLayoutContext,
  AlignmentFeedbackContext,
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

// dnd-kit reports the origin as the first target. Only give feedback
// when a pointer actually moves a section to a different position.
export function useSectionAlignment(): {
  onDragStart: (event: DragStartEvent) => void;
  onDragOver: (event: DragOverEvent) => void;
} {
  const onAlign = useContext(AlignmentFeedbackContext);
  const last = useRef<DragStartEvent['active']['id'] | null>(null);
  return {
    onDragStart({ active, activatorEvent }: DragStartEvent): void {
      last.current = activatorEvent.type === 'pointerdown' ? active.id : null;
    },
    onDragOver({ over }: DragOverEvent): void {
      if (!over || last.current === null || over.id === last.current) return;
      last.current = over.id;
      onAlign?.();
    },
  };
}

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
// making room, the card rising under the picked-up section, and the section
// settling into its slot on release.
const DRAG_DURATION_MS = 200;
const DRAG_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const DRAG_TRANSITION = {
  duration: DRAG_DURATION_MS,
  easing: DRAG_EASING,
} as const;

const LIFT_AT_REST: Keyframe = { opacity: 0, transform: 'scale(0.98)' };

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Compare the moving edge with the middle of the next section. A tall
// section can then move down one row without dragging its header all the
// way past its own body.
const sectionCollision: CollisionDetection = (args) => {
  const { active, collisionRect, droppableRects } = args;
  const start = droppableRects.get(active.id);
  if (!start) return closestCenter(args);
  const down = collisionRect.top > start.top;
  let target = active.id;
  let boundary = down ? start.bottom : start.top;
  for (const [id, rect] of droppableRects) {
    const middle = rect.top + rect.height / 2;
    if (
      down
        ? middle > boundary && middle <= collisionRect.bottom
        : middle < boundary && middle >= collisionRect.top
    ) {
      target = id;
      boundary = middle;
    }
  }
  return [{ id: target }];
};

// One arrow press moves one slot, even if several short sections fit
// inside the expanded section. Align the edge facing the destination.
const sectionCoordinates: KeyboardCoordinateGetter = (event, { context }) => {
  if (event.code !== 'ArrowUp' && event.code !== 'ArrowDown') return;
  event.preventDefault();
  const { active, over, droppableRects, collisionRect } = context;
  if (!hasSortableData(active) || !collisionRect) return;
  const { items, index } = active.data.current.sortable;
  const current = hasSortableData(over)
    ? over.data.current.sortable.index
    : index;
  const next = current + (event.code === 'ArrowUp' ? -1 : 1);
  const target = droppableRects.get(items[next]);
  if (!target) return;
  return {
    x: target.left,
    y: next > index ? target.bottom - collisionRect.height : target.top,
  };
};

/** Sections move up and down only. */
const lockToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

/**
 * Sections only move up and down, so a drag scrolls its containers only
 * vertically. A grip at the right edge can otherwise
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

const LiftedContext = createContext(false);

/** The hover chevron: tertiary, 1px to the right while hovered. */
const CHEVRON_CLASS =
  'inline-flex shrink-0 items-center fg-tertiary transition-transform duration-150 ease-out group-hover/activity-header:translate-x-px motion-reduce:transition-none';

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

const REVEAL_HEADER_CONTROL =
  'invisible group-hover/activity-header:visible group-has-[:focus-visible]/activity-header:visible';

/** The right edge is reserved for reordering, even with an open section. */
function HeaderGrip({
  sectionKey,
}: {
  readonly sectionKey: string;
}): JSX.Element | null {
  const handle = useContext(DragHandleContext);
  const lifted = useContext(LiftedContext);
  const grip = <DragHandleIcon size="xs" />;
  if (!handle) return null;
  return (
    <span
      aria-hidden="true"
      data-testid={`activity-card-drag-${sectionKey}`}
      onPointerDown={handle.onPointerDown}
      className={`inline-flex cursor-grab touch-none items-center p-1 fg-tertiary active:cursor-grabbing ${lifted ? '' : REVEAL_HEADER_CONTROL}`}
    >
      {grip}
    </span>
  );
}

function TitleChevron({ open }: { readonly open: boolean }): JSX.Element {
  const lifted = useContext(LiftedContext);
  return (
    <span className={`${CHEVRON_CLASS} ${lifted ? '' : REVEAL_HEADER_CONTROL}`}>
      <SectionChevron open={open} />
    </span>
  );
}

/** Let long values truncate before the section name. */
function HeaderValue({
  row,
}: {
  readonly row: ActivityCardRow;
}): JSX.Element | null {
  const { key: sectionKey, value, pending } = row;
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
  if (value === undefined || value === null || value === '') return null;
  return (
    <span
      className="min-w-0 truncate text-xs tabular-nums fg-tertiary"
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

/** Only the label and its value belong on the disclosure row. */
function SectionHeader({
  row,
  expanded,
  bodyId,
  onActivate,
}: {
  readonly row: ActivityCardRow;
  readonly expanded: boolean;
  readonly bodyId?: string;
  readonly onActivate: () => void;
}): JSX.Element {
  return (
    <div className="group/activity-header relative flex items-center pr-6">
      <ListRow
        hoverFill={false}
        aria-expanded={expanded}
        aria-controls={expanded ? bodyId : undefined}
        data-testid={`activity-card-row-${row.key}`}
        onClick={onActivate}
      >
        <span className="flex min-w-0 items-center gap-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="max-w-full shrink-0 truncate text-xs fg-primary">
              {row.title}
            </span>
            <HeaderValue row={row} />
          </span>
          <TitleChevron open={expanded} />
        </span>
      </ListRow>
      <span className="absolute right-1 inline-flex w-5 justify-center">
        <HeaderGrip sectionKey={row.key} />
      </span>
    </div>
  );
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
  landing,
  onActivate,
}: {
  readonly row: ActivityCardRow;
  readonly expanded: boolean;
  /**
   * Draw the hairline above the section. It sits in the section's top
   * margin, outside the box that drags, so the moving section lines up with
   * its slot and lands on it without a jump.
   */
  readonly divided: boolean;
  /** The section can be dragged to any place in the card. */
  readonly sortable: boolean;
  readonly landing: boolean;
  readonly onActivate: () => void;
}): JSX.Element {
  const bodyId = useId();
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
    node,
    index,
  } = useSortable({
    id: row.key,
    disabled: !sortable,
    transition: DRAG_TRANSITION,
  });
  // Browsers can reset a scrolling element when React moves its parent in
  // the DOM. Restore the offset before the first paint in the new position.
  const viewport = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  useLayoutEffect(() => {
    if (!expanded) scrollTop.current = 0;
    else if (viewport.current) viewport.current.scrollTop = scrollTop.current;
  }, [expanded, index]);

  // Keep the expanded section mounted. Limit its movement to the sortable
  // list (above More) after dnd-kit adds the scroll delta. Otherwise the
  // section extends the scroll range and auto-scroll chases its own overflow.
  const { containerNodeRect: list, droppableRects } = useDndContext();
  const sectionRect = isDragging ? droppableRects.get(row.key) : undefined;
  const position =
    sectionRect && list && transform
      ? {
          ...transform,
          y: Math.max(
            list.top - sectionRect.top,
            Math.min(transform.y, list.bottom - sectionRect.bottom),
          ),
        }
      : transform;

  // Settle from the visible position, even if the pointer left the card.
  const top = sectionRect && position ? sectionRect.top + position.y : null;
  const lastTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (top !== null) lastTop.current = top;
  }, [top]);

  const lifted = isDragging || landing;
  const surface = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const section = node.current;
    const background = surface.current;
    if (!section || !background || prefersReducedMotion()) return;
    if (isDragging) {
      background.animate(
        [LIFT_AT_REST, { opacity: 1, transform: 'scale(1)' }],
        DRAG_TRANSITION,
      );
    } else if (landing && lastTop.current !== null) {
      const distance = lastTop.current - section.getBoundingClientRect().top;
      const settle = section.animate(
        [{ transform: `translateY(${distance}px)` }, { transform: 'none' }],
        DRAG_TRANSITION,
      );
      background.animate([{ opacity: 1, offset: 0.6 }, LIFT_AT_REST], {
        ...DRAG_TRANSITION,
        fill: 'forwards',
        easing: 'linear',
      });
      return (): void => settle.cancel();
    }
  }, [isDragging, landing, node]);
  const style: CSSProperties = {
    transform: CSS.Translate.toString(position),
    transition: landing ? undefined : transition,
  };
  const pointerDown = listeners?.onPointerDown;
  const keyDown = listeners?.onKeyDown;
  const onKeyDown: KeyboardEventHandler<HTMLButtonElement> | undefined =
    isKeyboardDragListener(keyDown)
      ? (event): void => keyDown(event)
      : undefined;
  return (
    <div
      ref={setNodeRef}
      style={style}
      // The divider block: 4px, the hairline, 4px.
      className={`relative ${lifted ? 'isolate z-10' : ''} ${divided ? 'mt-[calc(8px+var(--border-hairline))]' : ''}`}
      data-testid={`activity-card-item-${row.key}`}
    >
      {lifted ? (
        <div
          ref={surface}
          data-drag-lift=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 grid"
        >
          <Surface variant="floating" corner="row" />
        </div>
      ) : null}
      {divided && !lifted ? (
        <div className="absolute inset-x-2 -top-1 -translate-y-full">
          <Divider tone="subtle" />
        </div>
      ) : null}
      {sortable ? (
        <ControlButton
          ref={setActivatorNodeRef}
          presentation="panel-keyboard-drag"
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
        <LiftedContext.Provider value={lifted}>
          <SectionHeader
            row={row}
            expanded={expanded}
            bodyId={bodyId}
            onActivate={onActivate}
          />
        </LiftedContext.Provider>
      </DragHandleContext.Provider>
      {expanded ? (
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
          viewportRef={viewport}
          className="-mb-1"
          viewportClassName={
            row.key === 'actions' ? 'max-h-80' : SECTION_BODY_MAX_HEIGHT_CLASS
          }
          edgeFadeSize={SECTION_BODY_FADE_PX}
          contentClassName="pb-1"
          keyboardScrollLabel={row.label}
          viewportProps={{
            id: bodyId,
            onScroll: (event): void => {
              scrollTop.current = event.currentTarget.scrollTop;
            },
            'data-testid': 'activity-card-detail',
            'data-section': row.key,
          }}
        >
          {row.renderBody()}
          {row.headerAction && (
            <HeaderActionIconStyleContext.Provider value="row">
              {row.headerAction}
            </HeaderActionIconStyleContext.Provider>
          )}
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
        onClick={(): void => {
          if (!open) onOpen?.();
          setOpen(!open);
        }}
      >
        {/* With no hover fill, the label dims to say it's pointed at; only
            More does this, the sections' titles stay put. */}
        <span className="group/activity-header flex min-w-0 items-center gap-1">
          <span className="truncate text-xs fg-primary group-hover/list-row:fg-secondary">
            More
          </span>
          <span className={CHEVRON_CLASS}>
            <SectionChevron open={open} />
          </span>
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
  emptyTitle = 'Nothing has happened here yet.',
  loading = false,
}: ActivityCardViewProps): JSX.Element {
  const alignment = useSectionAlignment();
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: ACTIVITY_POINTER_DRAG_ACTIVATION_CONSTRAINT,
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sectionCoordinates,
    }),
  );
  const [landingKey, setLandingKey] = useState<string | null>(null);
  useEffect(() => {
    if (!landingKey) return;
    const timer = window.setTimeout(
      () => setLandingKey(null),
      DRAG_DURATION_MS,
    );
    return (): void => window.clearTimeout(timer);
  }, [landingKey]);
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
  const settle = ({ active }: DragEndEvent): void => {
    if (!prefersReducedMotion()) setLandingKey(String(active.id));
  };
  const handleDragEnd = (event: DragEndEvent): void => {
    settle(event);
    const { active, over } = event;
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
              collisionDetection={sectionCollision}
              modifiers={[lockToVerticalAxis]}
              autoScroll={VERTICAL_AUTO_SCROLL}
              onDragStart={(event): void => {
                alignment.onDragStart(event);
                setLandingKey(null);
              }}
              onDragOver={alignment.onDragOver}
              onDragEnd={handleDragEnd}
              onDragCancel={settle}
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
                    landing={landingKey === row.key}
                    onActivate={(): void => activate(row)}
                  />
                ))}
              </SortableContext>
            </DndContext>
          </div>
        )}
        {add.length > 0 ? (
          <>
            {/* Match the rows' 8px padding on both sides. */}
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
