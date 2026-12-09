'use client';

import {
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
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  isKeyboardDragListener,
  isPointerDragListener,
} from './SortableSection';
import {
  ControlButton,
  ActivityItemDensityContext,
  DEFAULT_MENU_ROW_STYLE,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuItemTrailing,
  MenuLabel,
  MenuRowStyleProvider,
  Menu,
  type MenuRowStyle,
  HeaderActionDefaultToneContext,
  EmptyStateRow,
  TabContextMenu,
} from '@canopy/ui-shared/components';
import {
  EyeOffIcon,
  MoreHorizontalIcon,
  SidebarHiddenRightWideIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { Divider } from '@canopy/ui-shared/components';

/**
 * Which block of the card a row joins. `work` is what happened in this
 * worktree (summary, changes, pull request, runs), `setup` is what the agent
 * works with (servers, scripts, hooks, plugins), and `add` collects the
 * sections that are empty but still offer an action; those live behind the
 * card's More row instead of taking rows of their own.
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
}

export interface ActivityCardViewProps {
  readonly rows: readonly ActivityCardRow[];
  /** Sections the user has expanded. */
  readonly expandedKeys: ReadonlySet<string>;
  readonly onToggleExpanded: (key: string) => void;
  /**
   * Opens a section in its own panel instead of expanding it here (desktop:
   * a Side Panel tab). Returns `false` when the section has no panel, and the
   * row then expands in place as before.
   */
  readonly onOpenSection?: (key: string) => boolean;
  /**
   * Moves `activeKey` to where `overKey` sits, both rows of one block. Absent,
   * the rows don't drag.
   */
  readonly onReorder?: (activeKey: string, overKey: string) => void;
  /** Sections the person hid; More lists them under Hidden. */
  readonly hiddenKeys?: ReadonlySet<string>;
  /** Hides or shows a section. Absent, rows offer no Hide. */
  readonly onHiddenChange?: (key: string, hidden: boolean) => void;
  /** Asks an empty section's hidden body to run its action. */
  readonly onRunAction?: (key: string) => void;
  /** More opened, so the host can load the bodies its actions live in. */
  readonly onMoreOpen?: () => void;
  /**
   * Moves Activity out of the chat into the host's side panel. Absent, More
   * offers no move.
   */
  readonly onMoveToSidePanel?: () => void;
  /**
   * What the card says when no section has content, for a scope that shows
   * only some sections. Absent, it says nothing has happened here yet.
   */
  readonly emptyTitle?: string;
}

const NO_KEYS: ReadonlySet<string> = new Set();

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
          {children}
        </HeaderActionDefaultToneContext.Provider>
      </ActivityItemDensityContext.Provider>
    </MenuRowStyleProvider>
  );
}

/**
 * A section row that expands its content in place, below itself. The open
 * row wears the selected surface, so the row and the list under it read as
 * one item.
 */
function SectionRow({
  row,
  expanded,
  opensInPanel,
  sortable,
  onActivate,
  onHide,
}: {
  readonly row: ActivityCardRow;
  readonly expanded: boolean;
  /** The row opens its section elsewhere, so it has no expanded state. */
  readonly opensInPanel: boolean;
  /** The row can be dragged within its block. */
  readonly sortable: boolean;
  readonly onActivate: () => void;
  /** Hides the row from the card, from its right-click menu. */
  readonly onHide?: () => void;
}): JSX.Element {
  const bodyId = useId();
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: row.key, disabled: !sortable });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };
  // Pointer dragging starts on the row (after the activation distance, so a
  // click still opens it). Keyboard reordering uses a separate
  // focus-revealed handle, so the row button keeps plain Space/Enter.
  const sortablePointerDown = listeners?.onPointerDown;
  const onPointerDown: PointerEventHandler<HTMLDivElement> | undefined =
    sortable && isPointerDragListener(sortablePointerDown)
      ? (event): void => sortablePointerDown(event)
      : undefined;
  const sortableKeyDown = listeners?.onKeyDown;
  const onKeyDown: KeyboardEventHandler<HTMLButtonElement> | undefined =
    isKeyboardDragListener(sortableKeyDown)
      ? (event): void => sortableKeyDown(event)
      : undefined;
  return (
    <div
      ref={setNodeRef}
      style={style}
      className="relative"
      data-testid={`activity-card-item-${row.key}`}
    >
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
      {/* Only the row itself drags: an expanded body below it keeps its own
          pointer gestures (text selection, file drags). */}
      <div
        className="flex items-center gap-0.5"
        onPointerDown={onPointerDown}
        onContextMenu={
          onHide
            ? (event): void => {
                event.preventDefault();
                // The context-menu key and Shift+F10 report no pointer
                // position; open at the row instead.
                const rect = event.currentTarget.getBoundingClientRect();
                const fromKeyboard = event.clientX === 0 && event.clientY === 0;
                setMenuAt(
                  fromKeyboard
                    ? { x: rect.left, y: rect.bottom }
                    : { x: event.clientX, y: event.clientY },
                );
              }
            : undefined
        }
      >
        <MenuItem
          asButton
          selected={expanded}
          aria-expanded={opensInPanel ? undefined : expanded}
          aria-controls={expanded ? bodyId : undefined}
          data-testid={`activity-card-row-${row.key}`}
          onClick={onActivate}
          className="min-w-0 flex-1"
        >
          <MenuItemIcon tone="tertiary">{row.icon}</MenuItemIcon>
          {/* The state (`2`, `9h ago`) sits at the row's right end. */}
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate">{row.title}</span>
            {row.value ? (
              <span
                className="min-w-0 shrink-2 truncate text-right tabular-nums fg-tertiary"
                data-testid={`activity-card-value-${row.key}`}
              >
                {row.value}
              </span>
            ) : null}
          </span>
        </MenuItem>
        {expanded && row.headerAction ? (
          <div className="flex shrink-0 items-center">{row.headerAction}</div>
        ) : null}
        {onHide && menuAt ? (
          <TabContextMenu
            x={menuAt.x}
            y={menuAt.y}
            focusOnOpen
            dataTestId={`activity-card-menu-${row.key}`}
            onClose={(): void => setMenuAt(null)}
            items={[
              {
                key: 'hide',
                label: 'Hide from card',
                icon: <EyeOffIcon aria-hidden="true" />,
                testId: `activity-card-hide-${row.key}`,
                onSelect: onHide,
              },
            ]}
          />
        ) : null}
      </div>
      {expanded ? (
        <div
          id={bodyId}
          // Indented so its rows start under the section name (the 16px icon
          // and 8px gap): the list reads as belonging to its row by
          // placement, without a box.
          className="pt-0.5 pb-1 pl-6"
          data-testid="activity-card-detail"
          data-section={row.key}
        >
          {row.renderBody()}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The card's last row, below a divider: everything the empty sections offer,
 * then the sections the person hid, each with Show, in one menu.
 */
function MoreMenu({
  add,
  hidden,
  onChoose,
  onShow,
  onOpen,
  onMoveToSidePanel,
}: {
  readonly add: readonly ActivityCardRow[];
  readonly hidden: readonly ActivityCardRow[];
  readonly onChoose: (row: ActivityCardRow) => void;
  readonly onShow: (row: ActivityCardRow) => void;
  readonly onOpen?: () => void;
  readonly onMoveToSidePanel?: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  return (
    <>
      <MenuItem
        ref={triggerRef}
        asButton
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid="activity-card-more"
        onClick={(): void => {
          if (!open) onOpen?.();
          setOpen(!open);
        }}
      >
        <MenuItemIcon tone="tertiary">
          <MoreHorizontalIcon aria-hidden="true" />
        </MenuItemIcon>
        <span className="min-w-0 flex-1 truncate">More</span>
      </MenuItem>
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
          {hidden.length > 0 ? (
            <>
              {add.length > 0 ? <MenuDivider /> : null}
              <MenuLabel>Hidden</MenuLabel>
              {hidden.map((row) => (
                <MenuItem
                  key={row.key}
                  aria-label={`Show ${row.label}`}
                  data-testid={`activity-card-show-${row.key}`}
                  // Show keeps More open, so several sections can come back
                  // in one visit. Focus moves to a neighbouring row first,
                  // since this one leaves the list.
                  onClick={(event): void => {
                    event.preventDefault();
                    const item = event.currentTarget;
                    const neighbour = [
                      item.nextElementSibling,
                      item.previousElementSibling,
                    ].find(
                      (element): element is HTMLElement =>
                        element instanceof HTMLElement &&
                        element.getAttribute('role') === 'menuitem',
                    );
                    neighbour?.focus();
                    onShow(row);
                  }}
                >
                  <MenuItemIcon tone="tertiary">{row.icon}</MenuItemIcon>
                  <span className="min-w-0 flex-1 truncate">{row.label}</span>
                  <MenuItemTrailing>Show</MenuItemTrailing>
                </MenuItem>
              ))}
            </>
          ) : null}
          {onMoveToSidePanel ? (
            <>
              {add.length > 0 || hidden.length > 0 ? <MenuDivider /> : null}
              <MenuItem
                data-testid="activity-card-move-to-side-panel"
                onClick={(): void => {
                  setOpen(false);
                  onMoveToSidePanel();
                }}
              >
                <MenuItemIcon tone="tertiary">
                  <SidebarHiddenRightWideIcon aria-hidden="true" />
                </MenuItemIcon>
                <span className="min-w-0 flex-1 truncate">
                  Move to side panel
                </span>
              </MenuItem>
            </>
          ) : null}
        </MenuRowStyleProvider>
      </Menu>
    </>
  );
}

/**
 * The Activity card's content: one list of rows, what happened in this
 * worktree (summary, changes, pull request, runs) and then what the agent
 * works with (servers, scripts, hooks, plugins), with no headings. Below a
 * divider, More offers what can still be added and the sections the person
 * hid. A row opens its section in a
 * panel when the host can (`onOpenSection`), else expands it in place. The
 * host owns the surface around it and its toggle.
 */
export function ActivityCardView({
  rows,
  expandedKeys,
  onToggleExpanded,
  onOpenSection,
  onReorder,
  hiddenKeys = NO_KEYS,
  onHiddenChange,
  onRunAction,
  onMoreOpen,
  onMoveToSidePanel,
  emptyTitle = 'Nothing has happened here yet.',
}: ActivityCardViewProps): JSX.Element {
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: ACTIVITY_POINTER_DRAG_ACTIVATION_CONSTRAINT,
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const shownRows = rows.filter((row) => !hiddenKeys.has(row.key));
  const hiddenRows = onHiddenChange
    ? rows.filter((row) => hiddenKeys.has(row.key))
    : [];
  // More offers what an empty section can do, and choosing one only runs it:
  // the section joins the card once it has content. An empty section with no
  // action has nothing to offer there.
  const add = shownRows.filter(
    (row) =>
      row.group === 'add' &&
      (row.onActivate !== undefined || row.bodyIsAction === true),
  );
  const inBlock = (block: 'work' | 'setup'): ActivityCardRow[] =>
    shownRows.filter((row) => row.group === block);
  // A row runs its one-step action, else opens its section in a panel, else
  // expands it here.
  const activate = (row: ActivityCardRow): void => {
    if (row.onActivate) {
      row.onActivate();
      return;
    }
    if (onOpenSection?.(row.key) === true) return;
    onToggleExpanded(row.key);
  };
  const work = inBlock('work');
  const setup = inBlock('setup');
  const listed = [...work, ...setup];
  // A row moves only within its block: the block follows from the section.
  const handleDragEnd = ({ active, over }: DragEndEvent): void => {
    if (!over || !onReorder) return;
    const activeKey = String(active.id);
    const overKey = String(over.id);
    const blockOf = (key: string): string | undefined =>
      shownRows.find((row) => row.key === key)?.block;
    if (activeKey === overKey || blockOf(activeKey) !== blockOf(overKey)) {
      return;
    }
    onReorder(activeKey, overKey);
  };
  const renderBlock = (blockRows: readonly ActivityCardRow[]): JSX.Element => (
    <SortableContext
      items={blockRows.map((row) => row.key)}
      strategy={verticalListSortingStrategy}
    >
      {blockRows.map((row) => (
        <SectionRow
          key={row.key}
          row={row}
          expanded={expandedKeys.has(row.key)}
          opensInPanel={onOpenSection !== undefined}
          sortable={onReorder !== undefined}
          onActivate={(): void => activate(row)}
          onHide={
            onHiddenChange
              ? (): void => onHiddenChange(row.key, true)
              : undefined
          }
        />
      ))}
    </SortableContext>
  );
  return (
    // Sections opened here draw plain rows at the card's size, and their
    // header controls take the card's neutral ink.
    <ActivityCardStyle>
      <div
        className="flex min-w-0 flex-col"
        data-testid="activity-card-content"
      >
        {listed.length === 0 ? (
          <div className="px-2">
            <EmptyStateRow
              testId="activity-card-empty"
              // Rows with content the person hid don't count as nothing.
              title={
                hiddenRows.some((row) => row.group !== 'add')
                  ? 'Every section with content is hidden.'
                  : emptyTitle
              }
            />
          </div>
        ) : (
          <div className="flex flex-col" data-testid="activity-card-overview">
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
            >
              {renderBlock(work)}
              {renderBlock(setup)}
            </DndContext>
          </div>
        )}
        {add.length > 0 ||
        hiddenRows.length > 0 ||
        onMoveToSidePanel !== undefined ? (
          <>
            {/* Inset to the rows' 8px padding, so it starts at their icons
                  and ends with their labels; 4px of space above and below. */}
            <div className="px-2 py-1">
              <Divider />
            </div>
            <MoreMenu
              add={add}
              hidden={hiddenRows}
              onOpen={onMoreOpen}
              {...(onMoveToSidePanel === undefined
                ? {}
                : { onMoveToSidePanel })}
              onShow={(row): void => onHiddenChange?.(row.key, false)}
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
