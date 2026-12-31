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

export function useCompactQueue(): boolean {
  return useContext(CompactQueueContext);
}

export const QUEUED_MESSAGE_TRAY_CLASS =
  'bg-secondary ring-[length:var(--border-hairline)] ring-line-secondary rounded-t-2xl pt-2 pb-6 -mb-4';

const ROW_ICON_STROKE_PX = 1.5;

const DRAG_HANDLE_STROKE_PX = 1;

export interface QueuedMessageReorderProps {
  readonly handleProps: ElementAttributes<HTMLElement>;
  readonly dragging?: boolean;
  readonly unavailableReason?: string;
  readonly onMoveUp?: () => void;
  readonly onMoveDown?: () => void;
  readonly menuActions?: boolean;
}

export interface QueuedMessageAttachment {
  readonly key: string;
  readonly kind: 'image' | 'video' | 'file';
  readonly name: string;
  readonly src?: string | null;
  readonly icon?: ReactNode;
}

export const QUEUED_MESSAGE_SENDING_TOOLTIP =
  'Available once this message is queued';
export const QUEUED_MESSAGE_EDITING_TOOLTIP =
  'Available after you finish editing';
export const QUEUED_MESSAGE_BUSY_TOOLTIP =
  'Available when the current step finishes';

const VISIBLE_ATTACHMENTS = 3;

export interface QueuedMessageRowProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'children'
> {
  readonly text: string;
  readonly watcherFired?: ChatWatcherFiredInfo;
  readonly label?: ReactNode;
  readonly status?: ReactNode;
  readonly attachments?: readonly QueuedMessageAttachment[];
  readonly reorder?: QueuedMessageReorderProps;
  readonly onEdit?: MessageEditHandler;
  readonly editLockAdvisory?: boolean;
  readonly onSteer?: () => void;
  readonly steerUnavailableReason?: string;
  readonly steerBlockedByCapabilityChange?: boolean;
  readonly settingsHeld?: readonly SettingsHeldChange[];
  readonly onInterrupt?: () => void;
  readonly sendBlockedReason?: QueuedMessageRetryBlockedReason;
  readonly forceKind?: QueuedMessageForceKind;
  readonly interruptIcon?: typeof DragHandleIcon;
  readonly interruptUnavailableReason?: string;
  readonly onDelete?: () => void;
  readonly sending?: boolean;
  readonly surface?: 'tray' | 'drawer';
}

const ROW_ACTIONS_CLASS = {
  tray: '',
  drawer: DRAWER_ITEM_ACTIONS_CLASS,
} as const;

const THUMBNAIL_CLASS =
  'relative flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-sm';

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

function watcherLabel(text: string): string {
  const lines = text.split('\n');
  const bannered =
    lines.length > 1 && /watcher fired\.?$/i.test(lines[0].trim());
  return (bannered ? lines.slice(1) : lines)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function QueuedMessageMoreMenu({
  items,
  unavailableReason,
}: {
  readonly items: readonly {
    readonly id: string;
    readonly label: string;
    readonly icon: typeof DragHandleIcon;
    readonly onSelect: () => void;
    readonly afterClose?: boolean;
    readonly sectionStart?: boolean;
    readonly destructive?: boolean;
    readonly disabled?: boolean;
    readonly reason?: string;
  }[];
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
  const watcherWake =
    watcherFired !== undefined && label === undefined
      ? watcherFired
      : undefined;
  const editHandler = watcherWake ? undefined : onEdit;
  const watcherDetail =
    watcherWake && !watcherWake.combinedWatchers?.length
      ? watcherLabel(text)
      : '';
  const gesture = useDoubleClickToEdit(
    editLockAdvisory || sending ? undefined : editHandler,
  );
  const hostMessage = hostMessagePresentation(text, undefined, 'inline');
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
        : forceKind === 'start-now'
          ? 'Start now'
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
        size={surface === 'drawer' ? 'compact' : 'sm'}
        aria-description={
          steerBlockedByCapabilityChange
            ? QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP
            : steerReason
        }
        data-testid="queued-message-steer"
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
  const steerActs =
    steerButton !== null &&
    !steerBlockedByCapabilityChange &&
    steerReason === undefined;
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
        <CombinedWatchersTooltip
          combinedWatchers={watcherWake.combinedWatchers}
        >
          <span
            data-testid="queued-message-preview"
            tabIndex={0}
            data-no-double-click-edit
            className={`${REPLAY_BLOCK_CLASS} min-w-0 flex-1 cursor-help truncate rounded-sm fg-primary focus-ring`}
          >
            {preview}
          </span>
        </CombinedWatchersTooltip>
      ) : watcherDetail ? (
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
