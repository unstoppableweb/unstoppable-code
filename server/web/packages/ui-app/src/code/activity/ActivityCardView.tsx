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

export type ActivityCardRowGroup = 'work' | 'setup' | 'add';

export const ACTIVITY_POINTER_DRAG_ACTIVATION_CONSTRAINT = {
  distance: 4,
} as const;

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
  readonly block: Exclude<ActivityCardRowGroup, 'add'>;
  readonly label: string;
  readonly title: ReactNode;
  readonly icon: ReactNode;
  readonly value?: ReactNode;
  readonly headerAction?: ReactNode;
  readonly expandRequest?: number | undefined;
  readonly renderBody: () => ReactNode;
  readonly onActivate?: () => void;
  readonly bodyIsAction?: boolean;
  readonly pending?: boolean;
}

export interface ActivityCardViewProps {
  readonly header?: ReactNode;
  readonly rows: readonly ActivityCardRow[];
  readonly expandedKeys: ReadonlySet<string>;
  readonly onToggleExpanded: (key: string) => void;
  readonly onReorder?: (activeKey: string, overKey: string) => void;
  readonly onRunAction?: (key: string) => void;
  readonly onMoreOpen?: () => void;
  readonly emptyTitle?: string;
  readonly loading?: boolean;
}

const ACTIVITY_CARD_ROW_INSET: CSSProperties & Record<'--row-x', string> = {
  '--row-x': '10px',
};

const CARD_ROW_STYLE: MenuRowStyle = {
  textStyle: 'small',
  iconTone: 'inherit',
  corners: 'row',
};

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

const lockToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

export const VERTICAL_AUTO_SCROLL = { threshold: { x: 0, y: 0.2 } };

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

const CHEVRON_CLASS =
  'inline-flex shrink-0 items-center fg-tertiary transition-transform duration-150 ease-out group-hover/activity-header:translate-x-px motion-reduce:transition-none';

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

function HeaderValue({
  row,
}: {
  readonly row: ActivityCardRow;
}): JSX.Element | null {
  const { key: sectionKey, value, pending } = row;
  if ((value === undefined || value === null) && pending) {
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

const SAMPLE_ROWS: readonly ActivityCardRow[] = [
  'Section',
  'Another',
  'More',
].map((title, index): ActivityCardRow => ({
  key: `sample-${index}`,
  group: 'setup',
  block: 'setup',
  label: title,
  title,
  icon: null,
  renderBody: (): ReactNode => null,
}));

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
  readonly divided: boolean;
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
  const viewport = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  const lastExpandRequest = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (
      row.expandRequest === undefined ||
      lastExpandRequest.current === row.expandRequest
    )
      return;
    if (!expanded) {
      onActivate();
      return;
    }
    lastExpandRequest.current = row.expandRequest;
    node.current?.scrollIntoView({ block: 'nearest' });
  }, [row.expandRequest, expanded, onActivate, node]);
  useLayoutEffect(() => {
    if (!expanded) scrollTop.current = 0;
    else if (viewport.current) viewport.current.scrollTop = scrollTop.current;
  }, [expanded, index]);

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

const SECTION_BODY_MAX_HEIGHT_CLASS = 'max-h-60';

const SECTION_BODY_FADE_PX = 16;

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

export function ActivityCardView({
  header,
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
  const add = rows.filter(
    (row) =>
      row.group === 'add' &&
      (row.onActivate !== undefined || row.bodyIsAction === true),
  );
  const activate = (row: ActivityCardRow): void => {
    if (row.onActivate) {
      row.onActivate();
      return;
    }
    onToggleExpanded(row.key);
  };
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
    <ActivityCardStyle>
      <div
        style={ACTIVITY_CARD_ROW_INSET}
        className="flex min-w-0 flex-col [&_.rounded-row:not([data-drag-lift],:has(.rounded-row))]:px-[var(--row-x)]"
        data-testid="activity-card-content"
      >
        {header}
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
                    divided={index > 0 || header != null}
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
