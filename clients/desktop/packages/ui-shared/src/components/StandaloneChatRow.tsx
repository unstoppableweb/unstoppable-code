import { CompositeListRow } from '../primitives/ListRow';
import { useRef, useState, type JSX, type KeyboardEvent } from 'react';
import type { ModelCatalogProvider } from '@canopy/protocol/models';
import { ArchiveIcon, MoreHorizontalIcon } from '../icons/AppIcons';
import { ModelProviderIcon } from '../icons/ModelProviderIcon';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { RailIconButton } from './RailIconButton';
import { Menu } from '../primitives/Menu';
import { ActionMenuRowStyle } from '../primitives/ActionMenuItems';
import { WorkEntryRowMenuItems } from './WorkEntryRow';

export type StandaloneChatProviderType = ModelCatalogProvider;

export interface StandaloneChatRowProps {
  title: string;
  modelLabel?: string;
  providerType?: StandaloneChatProviderType;
  archived?: boolean;
  archivingInFlight?: boolean;
  selected?: boolean;
  onSelect?: () => void;
  onArchive?: () => void;
  dataTestId?: string;
  dataChatId?: string;
  touchTarget?: boolean;
}

export function StandaloneChatRow({
  title,
  modelLabel,
  providerType,
  archived = false,
  archivingInFlight = false,
  selected = false,
  onSelect,
  onArchive,
  dataTestId,
  dataChatId,
  touchTarget = false,
}: StandaloneChatRowProps): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuAnchor = useRef<HTMLButtonElement>(null);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (archivingInFlight || event.target !== event.currentTarget) return;
    if (
      onArchive &&
      !archived &&
      (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
    ) {
      event.preventDefault();
      setMenuOpen(true);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect?.();
    }
  };

  return (
    <CompositeListRow
      data-testid={dataTestId}
      data-standalone-chat-id={dataChatId}
      data-archived={archived ? 'true' : 'false'}
      aria-disabled={archivingInFlight || undefined}
      aria-busy={archivingInFlight || undefined}
      onClick={() => {
        if (!archivingInFlight) onSelect?.();
      }}
      onKeyDown={handleKeyDown}
      onContextMenu={
        onArchive && !archived
          ? (event): void => {
              event.preventDefault();
              event.stopPropagation();
              if (!archivingInFlight) setMenuOpen(true);
            }
          : undefined
      }
      presentation="standalone-chat"
      appearance={{
        height: touchTarget
          ? 'touch'
          : modelLabel
            ? 'two-lines'
            : 'single-line',
        state: selected ? 'selected' : archived ? 'archived' : 'active',
        archiving: archivingInFlight,
        menuMarked: menuOpen,
      }}
    >
      {providerType ? (
        <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center fg-tertiary">
          <ModelProviderIcon provider={providerType} central size={16} />
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <p
          className={`${REPLAY_MASK_CLASS} min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-s font-normal leading-snug`}
          title={title}
        >
          {title}
        </p>
        {modelLabel && (
          <p className="truncate text-3xs fg-secondary">{modelLabel}</p>
        )}
      </div>
      {onArchive && !archived && (
        <span
          className="flex shrink-0 items-center"
          onClick={(event): void => event.stopPropagation()}
          onKeyDown={(event): void => event.stopPropagation()}
        >
          <RailIconButton
            icon={ArchiveIcon}
            iconSize={14}
            disabled={archivingInFlight}
            onClick={onArchive}
            revealOnItemHover
            coarsePointerTarget
            aria-label="Archive chat"
            tooltipLabel="Archive this entry and all of its chats"
            data-testid="standalone-chat-row-archive"
          />
          <RailIconButton
            ref={menuAnchor}
            icon={MoreHorizontalIcon}
            disabled={archivingInFlight}
            coarsePointerTarget
            touchTarget={touchTarget}
            onClick={(): void => setMenuOpen((open) => !open)}
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-testid="standalone-chat-row-menu"
          />
          <Menu
            open={menuOpen}
            onOpenChange={setMenuOpen}
            anchorRef={menuAnchor}
            placement="bottom-right"
            interaction="menu"
          >
            <ActionMenuRowStyle>
              <WorkEntryRowMenuItems
                menu={{
                  close: (): void => setMenuOpen(false),
                  testIdFor: (suffix): string =>
                    `standalone-chat-row-menu${suffix}`,
                }}
                archiveTitle="Archive this entry and all of its chats"
                removalDisabledReason={
                  archivingInFlight ? 'Archiving…' : undefined
                }
                onArchive={onArchive}
              />
            </ActionMenuRowStyle>
          </Menu>
        </span>
      )}
    </CompositeListRow>
  );
}
