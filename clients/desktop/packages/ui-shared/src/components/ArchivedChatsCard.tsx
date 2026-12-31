import { ListRow } from '../primitives/ListRow';
import type { CSSProperties, JSX, ReactNode } from 'react';
import { CHAT_UNIT_LABEL } from '@canopy/protocol';
import { SummaryIcon, UnarchiveIcon } from '../icons/AppIcons';
import { OPERATIONAL_STATUS_COLORS } from '../lib/operational-status-colors';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { Dot } from '../primitives/Badge';
import { Button } from '../primitives/Button';
import {
  MenuItem,
  MenuLabel,
  MenuRowStyleProvider,
  MenuSurface,
  QUIET_MENU_ROW_STYLE,
} from '../primitives/MenuItem';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { Tooltip } from '../primitives/Tooltip';

const CARD_ICON_STROKE_PX = 1.5;

export interface ArchivedChatsCardItem {
  readonly id: string;
  readonly title: string;
  readonly meta?: string;
  readonly icon?: ReactNode;
  readonly unread?: boolean;
  readonly restorable: boolean;
  readonly restoring?: boolean;
  readonly summarizing?: boolean;
}

export interface ArchivedChatsCardProps {
  readonly items: readonly ArchivedChatsCardItem[];
  readonly overflowCount: number;
  readonly onOpen: (id: string) => void;
  readonly onRestore: (id: string) => void;
  readonly restoreDisabled?: boolean;
  readonly onSummarize?: (id: string) => void;
  readonly onShowAll: () => void;
  readonly className?: string;
  readonly style?: CSSProperties;
}

function ArchivedChatsCardRow({
  item,
  onOpen,
  onRestore,
  restoreDisabled,
  onSummarize,
}: {
  item: ArchivedChatsCardItem;
  onOpen: () => void;
  onRestore: () => void;
  restoreDisabled: boolean;
  onSummarize?: () => void;
}): JSX.Element {
  const busy = item.restoring === true || item.summarizing === true;
  const restoreLabel = `Restore ${CHAT_UNIT_LABEL.toLowerCase()}`;
  return (
    <ListRow
      rowProps={{
        'data-testid': 'chat-tab-archive-popover-row',
        'data-archived-chat-id': item.id,
      }}
      excludeFromAutocapture
      focusInset
      onClick={onOpen}
      icon={
        <span
          aria-hidden="true"
          data-unread={item.unread === true ? 'true' : undefined}
          className={`inline-flex h-4 w-4 shrink-0 items-center justify-center ${
            item.unread === true
              ? OPERATIONAL_STATUS_COLORS.unread.foreground
              : 'fg-tertiary'
          }`}
        >
          {item.icon ?? (
            <Dot tone={item.unread === true ? 'unread' : 'filter'} />
          )}
        </span>
      }
      description={
        item.meta ? (
          <span className="text-2xs fg-tertiary">{item.meta}</span>
        ) : undefined
      }
      actionsReveal={false}
      actions={
        <>
          {item.restorable ? (
            <Tooltip label={restoreLabel}>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={restoreLabel}
                data-testid="archived-chat-restore"
                aria-disabled={busy || restoreDisabled || undefined}
                onClick={busy || restoreDisabled ? undefined : onRestore}
              >
                {item.restoring === true ? (
                  <LoadingSpinner />
                ) : (
                  <UnarchiveIcon
                    size={14}
                    drawnStrokeWidth={CARD_ICON_STROKE_PX}
                  />
                )}
              </Button>
            </Tooltip>
          ) : null}
          {onSummarize ? (
            <Tooltip label="Summarize">
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label="Summarize"
                data-testid="archived-chat-summarize"
                aria-disabled={busy || undefined}
                onClick={busy ? undefined : onSummarize}
              >
                {item.summarizing === true ? (
                  <LoadingSpinner />
                ) : (
                  <SummaryIcon
                    size={14}
                    drawnStrokeWidth={CARD_ICON_STROKE_PX}
                  />
                )}
              </Button>
            </Tooltip>
          ) : null}
        </>
      }
    >
      <span className={`${REPLAY_MASK_CLASS} text-xs`}>{item.title}</span>
    </ListRow>
  );
}

export function ArchivedChatsCard({
  items,
  overflowCount,
  onOpen,
  onRestore,
  restoreDisabled = false,
  onSummarize,
  onShowAll,
  className = '',
  style,
}: ArchivedChatsCardProps): JSX.Element {
  return (
    <MenuSurface
      role="group"
      aria-label={`Archived ${CHAT_UNIT_LABEL.toLowerCase()}s`}
      className={`w-80 ${className}`}
      style={style}
    >
      <MenuRowStyleProvider value={QUIET_MENU_ROW_STYLE}>
        <MenuLabel>Archived {CHAT_UNIT_LABEL.toLowerCase()}s</MenuLabel>
        <div className="max-h-80 overflow-y-auto overscroll-contain">
          {items.map((item) => (
            <ArchivedChatsCardRow
              key={item.id}
              item={item}
              onOpen={() => onOpen(item.id)}
              onRestore={() => onRestore(item.id)}
              restoreDisabled={restoreDisabled}
              onSummarize={onSummarize ? () => onSummarize(item.id) : undefined}
            />
          ))}
        </div>
        {overflowCount > 0 ? (
          <MenuItem
            asButton
            onClick={onShowAll}
            data-testid="chat-tab-archive-more"
          >
            <span aria-hidden="true" className="h-4 w-4 shrink-0" />
            {overflowCount} more…
          </MenuItem>
        ) : null}
      </MenuRowStyleProvider>
    </MenuSurface>
  );
}
