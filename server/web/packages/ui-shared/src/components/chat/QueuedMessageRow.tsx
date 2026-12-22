import { ListRowFrame } from '../../primitives/ListRow';
import {
  createContext,
  forwardRef,
  Fragment,
  useContext,
  useId,
  useRef,
  useState,
  type HTMLAttributes,
  type HTMLAttributes as ElementAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  ChatWatcherFiredInfo,
  QueuedMessageRetryBlockedReason,
  SettingsHeldChange,
} from '@canopy/protocol/remote-control/shell';
import type { QueuedMessageForceKind } from '../../lib/queued-message-force';
import {
  AppAdvisorWatcherIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  DragHandleIcon,
  ArrowUpIcon,
  CopyIcon,
  FileIcon,
  MoreHorizontalIcon,
  PencilIcon,
  TrashIcon,
} from '../../icons/AppIcons';
import { DRAWER_ITEM_ACTIONS_CLASS } from '../../lib/drawer-reveal';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Button } from '../../primitives/Button';
import { copyTextToClipboard } from '../../primitives/copy-to-clipboard';
import {
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuRowStyleProvider,
  QUIET_MENU_ROW_STYLE,
} from '../../primitives/MenuItem';
import { MENU_GAP, Menu } from '../../primitives/Menu';
import { Tooltip } from '../../primitives/Tooltip';
import {
  useDoubleClickToEdit,
  type MessageEditHandler,
} from './MessageEditEntry';
import { ATTACHMENT_TILE_EDGE_CLASS } from './MessageImageAttachments';
import { hostMessagePresentation } from './SteeringRequestTitle';
import { CombinedWatchersTooltip } from './WatcherFiredTitle';
import { watcherWakeSummary } from '../WakeTurnBoundary';
import { QueuedMessageSettingsHeldWarning } from './QueuedMessageSettingsHeldWarning';
import {
  QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP,
  QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP_TITLE,
  QUEUED_MESSAGE_RETRY_BLOCKED_TOOLTIPS,
} from './QueuedMessageBubble';

/**
 * Whether queued messages draw as the compact list above the composer (the
 * compact presentation variant) instead of a bubble each at the end of the
 * transcript. Off is the default and unconfigured component consumers.
 * Hosts choose it once at their root.
 */
const CompactQueueContext = createContext(false);

export function CompactQueueProvider({
  value,
  children,
}: {
  readonly value: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <CompactQueueContext.Provider value={value}>
      {children}
    </CompactQueueContext.Provider>
  );
}

/** Whether the surrounding presentation uses compact queue rows. */
export function useCompactQueue(): boolean {
  return useContext(CompactQueueContext);
}

/**
 * The compact queue's surface: a card that sits behind the composer and
 * tucks under its top edge, like a tab.
 *
 * - It takes `bg-secondary`, the surface step between the page and the
 *   composer box (`bg-tertiary`), so the composer reads as the raised surface
 *   on top of it, with the shared hairline edge.
 * - It is inset from the composer by the composer's own 20px corner radius on
 *   each side (the host inset), so its sides rise from the composer's straight top
 *   edge, clear of the composer's corner curve, and its top corners take the
 *   same 20px (`rounded-t-2xl`).
 * - Every corner button sits 12px from the edges: `pt-2` plus a row's 4px
 *   around its 28px buttons at the top, the rows' 12px side inset, and at the
 *   bottom `pb-6`, which is the same 8px plus the 16px that tucks under the
 *   composer (`-mb-4`). Hosts render the card through `ComposerTray`, which
 *   lands it directly on the composer box, below every notice above it.
 */
export const QUEUED_MESSAGE_TRAY_CLASS =
  'bg-secondary ring-[length:var(--border-hairline)] ring-line-secondary rounded-t-2xl pt-2 pb-6 -mb-4';

/** How far the card runs under the composer's top edge, in px. */
export const QUEUED_MESSAGE_TRAY_TUCK_PX = 16;

/** Drawn stroke for the row's 14px icons, as on the app's other cards. */
const ROW_ICON_STROKE_PX = 1.5;

/** The drag handle's dots draw finer, so the grip stays quiet beside text. */
const DRAG_HANDLE_STROKE_PX = 1;

/**
 * How a sortable host lets a row be reordered: the props it spreads on the
 * row's leading drag handle, which drags with the pointer and, focused, with
 * Space and the arrow keys.
 */
export interface QueuedMessageReorderProps {
  readonly handleProps: ElementAttributes<HTMLElement>;
  /** This row is being dragged. */
  readonly dragging?: boolean;
  /** Why this row can't move now; its handle stays, disabled, saying so. */
  readonly unavailableReason?: string;
  /** Moves this row one slot earlier; omitted when already first or busy. */
  readonly onMoveUp?: () => void;
  /** Moves this row one slot later; omitted when already last or busy. */
  readonly onMoveDown?: () => void;
  /** Include Move up / Move down items in the row's More actions menu. */
  readonly menuActions?: boolean;
}

/**
 * One file sent with a queued message. Images and videos show as a plain
 * 24px square thumbnail: an image's picture, a video's first frame (an empty
 * tile until, or where, the host has one). Any other file shows its icon and
 * name.
 */
export interface QueuedMessageAttachment {
  /** Stable React key (e.g. the attachment's path). */
  readonly key: string;
  readonly kind: 'image' | 'video' | 'file';
  /** The file name, shown for a file and as every thumbnail's name. */
  readonly name: string;
  /** An image's URL; `null` or absent while it loads or when it cannot show. */
  readonly src?: string | null;
  /** A file's type icon; the app's file glyph when absent. */
  readonly icon?: ReactNode;
}

/**
 * Why a row's actions wait: the message is still on its way into the queue,
 * so there is no queued entry yet to send, edit or delete. It usually lasts
 * a moment; a new task's first message waits like this while its worktree
 * is prepared.
 */
export const QUEUED_MESSAGE_SENDING_TOOLTIP =
  'Available once this message is queued';
/** Another queued message is open in the editor; the queue holds still. */
export const QUEUED_MESSAGE_EDITING_TOOLTIP =
  'Available after you finish editing';
/** The agent is between steps (handing over a message, recovering). */
export const QUEUED_MESSAGE_BUSY_TOOLTIP =
  'Available when the current step finishes';

/** How many attachments a row shows before it counts the rest. */
const VISIBLE_ATTACHMENTS = 3;

export interface QueuedMessageRowProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'children'
> {
  /** The queued text. Whitespace collapses to one line, which truncates. */
  readonly text: string;
  /** A fired watcher's label, leading the row. */
  readonly watcherFired?: ChatWatcherFiredInfo;
  /**
   * A leading label the host supplies instead (an agent sender). It is a
   * title, so it is never replay-blocked: it masks its own text.
   */
  readonly label?: ReactNode;
  /** Why the message is waiting, after the text in the tertiary ink. */
  readonly status?: ReactNode;
  /** The files sent with the message, shown before its text. */
  readonly attachments?: readonly QueuedMessageAttachment[];
  /** Present only while the list can be reordered. */
  readonly reorder?: QueuedMessageReorderProps;
  /** Opens the editor from the menu's Edit message or a double-click. */
  readonly onEdit?: MessageEditHandler;
  /** The host cannot hold the row while editing, so double-click stays off. */
  readonly editLockAdvisory?: boolean;
  readonly onSteer?: () => void;
  /**
   * Why Steer can't run now, on a chat that can steer: it shows disabled
   * with this reason. Omit (with no `onSteer`) where the chat can't steer.
   */
  readonly steerUnavailableReason?: string;
  /** Steering is supported but this message changes agent capabilities. */
  readonly steerBlockedByCapabilityChange?: boolean;
  /** See `QueuedMessageActionsProps.settingsHeld`. */
  readonly settingsHeld?: readonly SettingsHeldChange[];
  readonly onInterrupt?: () => void;
  /**
   * The host holds this row until something outside the queue changes (for
   * example the account has no AI credits). Send now renders disabled with
   * the reason's explanation, even without `onInterrupt`, and Steer is
   * withheld.
   */
  readonly sendBlockedReason?: QueuedMessageRetryBlockedReason;
  /** Preserve the host's force action when the row is idle or held. */
  readonly forceKind?: QueuedMessageForceKind;
  /** Draws Interrupt as an icon button with this glyph (14px), label in its tooltip. */
  readonly interruptIcon?: typeof DragHandleIcon;
  /** Why Send now can't run now: it shows disabled with this reason. */
  readonly interruptUnavailableReason?: string;
  readonly onDelete?: () => void;
  /** The message is being handed to the agent; it can no longer change. */
  readonly sending?: boolean;
  /**
   * `tray` (default): the compact queue card's row. `drawer`: a row in the
   * composer drawer, nested in its 4px inset: 16px corners, the list-row
   * hover fill, the drag handle's circle 4px from the start (11px inset) and
   * the last button 4px from the end; lifted while dragged, on the muted fill.
   */
  readonly surface?: 'tray' | 'drawer';
}

/**
 * In the drawer, Steer and the menu show on hover, focus or touch, flush
 * like every drawer row's ghost controls: their padding is their space.
 */
const ROW_ACTIONS_CLASS = {
  tray: '',
  drawer: DRAWER_ITEM_ACTIONS_CLASS,
} as const;

/** A 24px square with a compact 4px corner for queued media. */
const THUMBNAIL_CLASS =
  'relative flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-sm';

/** The files before the row's text: thumbnails, then file names. */
export function QueuedMessageAttachments({
  attachments,
}: {
  readonly attachments: readonly QueuedMessageAttachment[];
}): JSX.Element {
  const shown = attachments.slice(0, VISIBLE_ATTACHMENTS);
  const hidden = attachments.length - shown.length;
  return (
    <span
      data-testid="queued-message-attachments"
      className={`${REPLAY_BLOCK_CLASS} flex min-w-0 max-w-1/2 shrink-0 items-center gap-1.5`}
    >
      {shown.map((attachment) =>
        attachment.kind === 'file' ? (
          <span
            key={attachment.key}
            title={attachment.name}
            data-testid="queued-message-attachment"
            data-kind="file"
            className="flex min-w-0 items-center gap-1 fg-secondary"
          >
            <span className="flex shrink-0 fg-tertiary">
              {attachment.icon ?? (
                <FileIcon
                  size="sm"
                  drawnStrokeWidth={ROW_ICON_STROKE_PX}
                  aria-hidden="true"
                />
              )}
            </span>
            <span className="max-w-32 truncate">{attachment.name}</span>
          </span>
        ) : (
          <span
            key={attachment.key}
            title={attachment.name}
            role="img"
            aria-label={
              attachment.kind === 'video'
                ? `Video ${attachment.name}`
                : attachment.name
            }
            data-testid="queued-message-attachment"
            data-kind={attachment.kind}
            className={`${THUMBNAIL_CLASS} bg-muted`}
          >
            {attachment.src ? (
              <img
                src={attachment.src}
                alt=""
                draggable={false}
                className="h-full w-full object-cover"
              />
            ) : null}
            <span
              aria-hidden
              className={`pointer-events-none absolute inset-0 rounded-sm ${ATTACHMENT_TILE_EDGE_CLASS}`}
            />
          </span>
        ),
      )}
      {hidden > 0 ? (
        <span
          className={`${THUMBNAIL_CLASS} ${ATTACHMENT_TILE_EDGE_CLASS} text-s fg-tertiary`}
        >
          +{hidden}
        </span>
      ) : null}
    </span>
  );
}

/** A watcher message's readable label: its lines after the generated banner. */
function watcherLabel(text: string): string {
  const lines = text.split('\n');
  const bannered =
    lines.length > 1 && /watcher fired\.?$/i.test(lines[0].trim());
  return (bannered ? lines.slice(1) : lines)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The row's ••• menu: the less common actions, after the ChatGPT queue. */
function QueuedMessageMoreMenu({
  items,
  unavailableReason,
}: {
  readonly items: readonly {
    readonly id: string;
    readonly label: string;
    readonly icon: typeof DragHandleIcon;
    readonly onSelect: () => void;
    /**
     * Run after the menu has closed and handed focus back to •••, so an
     * editor the pick opens keeps the focus it takes. Other picks act at once.
     */
    readonly afterClose?: boolean;
    /** Starts a new menu section with a divider above it when not first. */
    readonly sectionStart?: boolean;
    /** A removal row: last, below a divider, in the destructive ink. */
    readonly destructive?: boolean;
    readonly disabled?: boolean;
    readonly reason?: string;
  }[];
  /** Why every item waits, shown above them; the menu itself still opens. */
  readonly unavailableReason?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  return (
    <>
      <Tooltip label="More actions" suppressed={open} delay="long">
        <Button
          ref={triggerRef}
          variant="ghost"
          size="sm"
          iconOnly
          aria-label="More actions"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          data-testid="queued-message-more"
          onClick={(): void => setOpen((value) => !value)}
        >
          {/* The sidebar's More glyph (RailIconButton's 16, its own stroke),
              so every ••• in the app reads the same. */}
          <MoreHorizontalIcon size={16} aria-hidden="true" />
        </Button>
      </Tooltip>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label="More actions"
        data-testid="queued-message-more-menu"
        className="w-max min-w-44"
      >
        <MenuRowStyleProvider value={QUIET_MENU_ROW_STYLE}>
          {unavailableReason ? (
            <p
              data-testid="queued-message-more-unavailable"
              className="px-2 py-1.5 text-s fg-tertiary"
            >
              {unavailableReason}
            </p>
          ) : null}
          {items.map((item, index) => {
            const ItemIcon = item.icon;
            return (
              <Fragment key={item.id}>
                {(item.destructive || item.sectionStart) && index > 0 ? (
                  <MenuDivider />
                ) : null}
                <MenuItem
                  data-testid={`queued-message-${item.id}`}
                  tone={item.destructive ? 'destructive' : 'default'}
                  disabled={unavailableReason !== undefined || item.disabled}
                  aria-description={item.reason}
                  onClick={(): void => {
                    setOpen(false);
                    if (item.afterClose) setTimeout(item.onSelect, 0);
                    else item.onSelect();
                  }}
                >
                  <MenuItemIcon>
                    <ItemIcon
                      size="sm"
                      drawnStrokeWidth={ROW_ICON_STROKE_PX}
                      aria-hidden="true"
                    />
                  </MenuItemIcon>
                  {item.label}
                </MenuItem>
              </Fragment>
            );
          })}
        </MenuRowStyleProvider>
      </Menu>
    </>
  );
}

/**
 * One queued message in the compact list, after the ChatGPT and Codex queue:
 * a quiet drag handle while the list can be reordered, the text on one
 * truncated line after any attachments in the primary ink, then Steer and
 * Send now as quiet text buttons in the secondary grey (no icon, no fill;
 * hover lifts them to the primary ink with the quiet hover), and a •••
 * menu with the less common actions (Edit message, then Delete below a
 * divider). All are the shared capsule ghost buttons, always visible; a row
 * that cannot steer shows Send now alone.
 */
export const QueuedMessageRow = forwardRef<
  HTMLDivElement,
  QueuedMessageRowProps
>(function QueuedMessageRow(
  {
    text,
    watcherFired,
    label,
    status,
    attachments = [],
    reorder,
    onEdit,
    editLockAdvisory = false,
    onSteer,
    steerUnavailableReason,
    steerBlockedByCapabilityChange = false,
    settingsHeld,
    onInterrupt,
    sendBlockedReason,
    forceKind = 'interrupt',
    interruptIcon: InterruptIcon,
    interruptUnavailableReason,
    onDelete,
    sending = false,
    surface = 'tray',
    className = '',
    ...props
  },
  ref,
): JSX.Element {
  const interruptReasonId = useId();
  // A fired watcher waiting here reads as the wake row it becomes
  // (chat-blocks.md, Watchers): its glyph and “Will wake: …”, with no Edit or
  // Copy, since its text is generated. A sender's label keeps the old row.
  const watcherWake =
    watcherFired !== undefined && label === undefined
      ? watcherFired
      : undefined;
  const editHandler = watcherWake ? undefined : onEdit;
  // A single watcher's own label tells rows of one kind apart (two scheduled
  // wakeups, two runs of one workflow): its message without the generated
  // “<app> watcher fired.” first line, when it has one. A one-line update (a
  // workflow's outcome) is its own label. A batch names its watchers in its
  // details.
  const watcherDetail =
    watcherWake && !watcherWake.combinedWatchers?.length
      ? watcherLabel(text)
      : '';
  const gesture = useDoubleClickToEdit(
    editLockAdvisory || sending ? undefined : editHandler,
  );
  // A delegate's steering request or a fired watcher that reached the queue
  // as its own text shows its readable part after its label.
  const hostMessage = hostMessagePresentation(text, undefined, 'inline');
  // The label tells rows of one kind apart (a workflow's outcome, a pull
  // request's event), so it gets the room first: the summary takes only
  // what the whole label leaves, down to a few words, and the label then
  // truncates at its end in reading order. Its full text opens in a tooltip.
  const preview = watcherWake ? (
    <span className="flex min-w-0">
      <span className="min-w-24 max-w-max shrink grow basis-0 truncate">
        Will wake: {watcherWakeSummary(watcherWake)}
      </span>
      {watcherDetail ? (
        <>
          <span aria-hidden="true" className="shrink-0 fg-tertiary">
            {'\u00a0·\u00a0'}
          </span>
          <span
            data-testid="queued-message-watcher-label"
            className="min-w-0 truncate fg-tertiary"
          >
            {watcherDetail}
          </span>
        </>
      ) : null}
    </span>
  ) : (
    (hostMessage?.text ?? text).replace(/\s+/g, ' ').trim() || 'Attached files'
  );
  const leading =
    label ??
    (watcherWake ? (
      <AppAdvisorWatcherIcon
        size="sm"
        className="shrink-0 fg-secondary"
        aria-hidden="true"
      />
    ) : (
      hostMessage?.title
    ));
  const sendBlock =
    sendBlockedReason === undefined
      ? undefined
      : QUEUED_MESSAGE_RETRY_BLOCKED_TOOLTIPS[sendBlockedReason];
  const drawerInterruptReason =
    sendBlock?.description ??
    interruptUnavailableReason ??
    (sending ? QUEUED_MESSAGE_SENDING_TOOLTIP : undefined);
  const forceLabel =
    sendBlock || forceKind === 'retry'
      ? 'Try again'
      : forceKind === 'run-now'
        ? 'Run now'
        : 'Interrupt';
  const showReorderMenu =
    reorder !== undefined &&
    (reorder.menuActions === true ||
      reorder.onMoveUp !== undefined ||
      reorder.onMoveDown !== undefined);
  const menuItems = [
    ...(surface === 'drawer' &&
    (sendBlock || onInterrupt || interruptUnavailableReason)
      ? [
          {
            id: forceKind,
            label: forceLabel,
            icon: ArrowUpIcon,
            onSelect: (): void => {
              if (!sendBlock) onInterrupt?.();
            },
            disabled: drawerInterruptReason !== undefined,
            reason: drawerInterruptReason,
          },
        ]
      : []),
    ...(showReorderMenu
      ? [
          {
            id: 'move-up',
            label: 'Move up',
            icon: ChevronUpIcon,
            onSelect: (): void => reorder.onMoveUp?.(),
            sectionStart: true,
            disabled:
              reorder.unavailableReason !== undefined ||
              reorder.onMoveUp === undefined,
            reason: reorder.unavailableReason,
          },
          {
            id: 'move-down',
            label: 'Move down',
            icon: ChevronDownIcon,
            onSelect: (): void => reorder.onMoveDown?.(),
            disabled:
              reorder.unavailableReason !== undefined ||
              reorder.onMoveDown === undefined,
            reason: reorder.unavailableReason,
          },
        ]
      : []),
    ...(editHandler
      ? [
          {
            id: 'edit',
            label: surface === 'drawer' ? 'Edit' : 'Edit message',
            icon: PencilIcon,
            onSelect: (): void => void editHandler(),
            afterClose: true,
            sectionStart: showReorderMenu,
          },
        ]
      : []),
    ...(surface === 'drawer' && !watcherWake
      ? [
          {
            id: 'copy',
            label: 'Copy',
            icon: CopyIcon,
            onSelect: (): void => {
              void copyTextToClipboard(text);
            },
            sectionStart: showReorderMenu && !editHandler,
          },
        ]
      : []),
    ...(onDelete
      ? [
          {
            id: 'cancel',
            label: 'Delete',
            icon: TrashIcon,
            onSelect: onDelete,
            destructive: true,
          },
        ]
      : []),
  ];
  // Steer and Send now keep their place whenever the row offers them; one
  // that can't run now is disabled and says why. Until the message is
  // queued, both wait for that.
  const steerReason = steerBlockedByCapabilityChange
    ? undefined
    : (steerUnavailableReason ??
      (sending && onSteer ? QUEUED_MESSAGE_SENDING_TOOLTIP : undefined));
  const interruptReason =
    interruptUnavailableReason ??
    (sending && onInterrupt ? QUEUED_MESSAGE_SENDING_TOOLTIP : undefined);
  const steerButton =
    !sendBlock && (onSteer || steerReason || steerBlockedByCapabilityChange) ? (
      <Button
        variant="ghost"
        // In the drawer, the compact size of every drawer row action.
        size={surface === 'drawer' ? 'compact' : 'sm'}
        aria-description={
          steerBlockedByCapabilityChange
            ? QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP
            : steerReason
        }
        data-testid="queued-message-steer"
        // aria-disabled keeps the reason reachable by keyboard and tap.
        aria-disabled={
          steerBlockedByCapabilityChange ||
          steerReason !== undefined ||
          undefined
        }
        onClick={onSteer}
      >
        Steer
      </Button>
    ) : null;
  const sendNowButton =
    onInterrupt || interruptReason ? (
      <Button
        variant="ghost"
        size="sm"
        {...(InterruptIcon
          ? { iconOnly: true, 'aria-label': forceLabel }
          : { iconOnly: false })}
        // The reason can name a computer (a held remote row, CAN-7947), and
        // replay records attributes verbatim: it is read from a blocked
        // element instead.
        aria-describedby={interruptReason ? interruptReasonId : undefined}
        data-testid={`queued-message-${forceKind}`}
        aria-disabled={interruptReason !== undefined || undefined}
        onClick={onInterrupt}
      >
        {InterruptIcon ? (
          <InterruptIcon
            size="sm"
            drawnStrokeWidth={ROW_ICON_STROKE_PX}
            aria-hidden="true"
          />
        ) : (
          forceLabel
        )}
      </Button>
    ) : null;
  // Only actions that would act now: a disabled Steer or Send now does nothing.
  const steerActs =
    steerButton !== null &&
    !steerBlockedByCapabilityChange &&
    steerReason === undefined;
  // The drawer offers Interrupt in its More actions menu instead.
  const interruptActs =
    !sendBlock &&
    forceKind === 'interrupt' &&
    onInterrupt !== undefined &&
    interruptReason === undefined;
  const settingsHeldWarning =
    settingsHeld && (steerActs || interruptActs) ? (
      <QueuedMessageSettingsHeldWarning
        changes={settingsHeld}
        steer={steerActs}
        interrupt={interruptActs}
      />
    ) : null;
  return (
    <ListRowFrame
      layout={
        surface === 'drawer' ? 'queued-message-drawer' : 'queued-message-tray'
      }
      {...props}
      {...gesture}
      ref={ref}
      role="listitem"
      data-dragging={reorder?.dragging ? '' : undefined}
      className={className}
    >
      {reorder ? (
        // The drag handle: the row's leading slot, the shared quiet icon
        // button (round, so its hover nests in any corner) with a grab cursor. Its 28px circle reaches 7px past the 14px
        // glyph on each side; the negative margin keeps the text in place.
        // A row that can't move now keeps its handle, disabled, with why.
        <Tooltip
          label={reorder.unavailableReason ?? 'Drag to reorder'}
          suppressed={reorder.dragging === true}
          delay="long"
        >
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-label="Reorder queued message"
            {...(reorder.unavailableReason === undefined
              ? reorder.handleProps
              : {})}
            aria-description={reorder.unavailableReason}
            aria-disabled={reorder.unavailableReason !== undefined || undefined}
            data-testid="queued-message-drag-handle"
            data-no-double-click-edit
            className={`-mx-1.75 touch-none ${
              reorder.unavailableReason === undefined ? 'cursor-default' : ''
            }`}
          >
            <DragHandleIcon
              size="sm"
              drawnStrokeWidth={DRAG_HANDLE_STROKE_PX}
              aria-hidden="true"
            />
          </Button>
        </Tooltip>
      ) : null}
      {surface === 'drawer' ? settingsHeldWarning : null}
      {leading ? (
        <span className="flex min-w-0 max-w-1/2 shrink-0">{leading}</span>
      ) : null}
      {attachments.length > 0 ? (
        <QueuedMessageAttachments attachments={attachments} />
      ) : null}
      {watcherWake?.combinedWatchers?.length ? (
        // A batch of watchers keeps its details: each one's kind and report
        // open from the summary on hover or focus.
        <CombinedWatchersTooltip
          combinedWatchers={watcherWake.combinedWatchers}
        >
          <span
            data-testid="queued-message-preview"
            // Focusable so the details open from the keyboard too; it opens a
            // tooltip, not an action, so it is not a button.
            tabIndex={0}
            data-no-double-click-edit
            className={`${REPLAY_BLOCK_CLASS} min-w-0 flex-1 cursor-help truncate rounded-sm fg-primary focus-ring`}
          >
            {preview}
          </span>
        </CombinedWatchersTooltip>
      ) : watcherDetail ? (
        // A long label can still truncate in a narrow drawer: the whole of
        // it opens from the row on hover or focus.
        <Tooltip
          label={<span className={REPLAY_BLOCK_CLASS}>{watcherDetail}</span>}
          allowShrink
          className="min-w-0 flex-1"
          delay="long"
        >
          <span
            data-testid="queued-message-preview"
            tabIndex={0}
            data-no-double-click-edit
            className={`${REPLAY_BLOCK_CLASS} min-w-0 flex-1 truncate rounded-sm fg-primary focus-ring`}
          >
            {preview}
          </span>
        </Tooltip>
      ) : (
        <span
          data-testid="queued-message-preview"
          className={`${REPLAY_BLOCK_CLASS} min-w-0 flex-1 truncate fg-primary`}
        >
          {preview}
        </span>
      )}
      {status ? (
        // A flex slot centers a rich status (an inline reason's tooltip
        // trigger) on the row's axis. Plain text truncates in its own span.
        <span
          data-testid="queued-message-status"
          className="flex min-w-0 max-w-1/2 shrink items-center fg-tertiary"
        >
          {typeof status === 'string' ? (
            <span className="min-w-0 truncate">{status}</span>
          ) : (
            status
          )}
        </span>
      ) : null}
      <span
        className={`flex shrink-0 items-center ${ROW_ACTIONS_CLASS[surface]}`}
      >
        {surface === 'drawer' ? null : settingsHeldWarning}
        {steerButton ? (
          steerBlockedByCapabilityChange ? (
            <Tooltip
              label={QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP_TITLE}
              description={QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP}
            >
              {steerButton}
            </Tooltip>
          ) : steerReason ? (
            <Tooltip label={steerReason}>{steerButton}</Tooltip>
          ) : (
            steerButton
          )
        ) : null}
        {surface === 'drawer' ? null : sendBlock ? (
          <Tooltip label={sendBlock.title} description={sendBlock.description}>
            {/* `aria-disabled` keeps the explanation reachable by keyboard. */}
            <Button
              variant="ghost"
              size="sm"
              data-testid={`queued-message-${forceKind}`}
              aria-disabled="true"
              aria-description={sendBlock.description}
              disabled={sending}
            >
              Try again
            </Button>
          </Tooltip>
        ) : sendNowButton && (interruptReason || InterruptIcon) ? (
          <Tooltip
            label={interruptReason ?? forceLabel}
            delay="long"
            replayBlock={interruptReason !== undefined}
            showOnTouch={interruptReason !== undefined}
          >
            {sendNowButton}
          </Tooltip>
        ) : (
          sendNowButton
        )}
        {surface !== 'drawer' &&
        !sendBlock &&
        sendNowButton &&
        interruptReason ? (
          <span
            id={interruptReasonId}
            className={`sr-only ${REPLAY_BLOCK_CLASS}`}
          >
            {interruptReason}
          </span>
        ) : null}
        {menuItems.length > 0 ? (
          <QueuedMessageMoreMenu
            items={menuItems}
            unavailableReason={
              sending ? QUEUED_MESSAGE_SENDING_TOOLTIP : undefined
            }
          />
        ) : null}
      </span>
    </ListRowFrame>
  );
});
