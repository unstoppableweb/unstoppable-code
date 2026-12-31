'use client';

import {
  useLayoutEffect,
  useRef,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { TrashIcon } from '../icons/AppIcons';
import { formatRelativeTime } from '../lib/format-relative-time';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Menu } from '../primitives/Menu';
import { ListRow } from '../primitives/ListRow';
import { MenuLabel } from '../primitives/MenuItem';
import { RowActionButton } from '../primitives/RowActions';

export interface PromptStashMenuEntry {
  readonly id: string;
  readonly preview: string;
  readonly savedAt: number;
}

export interface PromptStashMenuProps {
  readonly open: boolean;
  readonly entries: readonly PromptStashMenuEntry[];
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly onRestore: (id: string) => void;
  readonly onDelete: (id: string) => void;
  readonly onDismiss: () => void;
  readonly now?: number;
}

const ROW_SELECTOR = '[data-prompt-stash-entry]';

function detailOf(entry: PromptStashMenuEntry, now: number): string {
  return `Saved ${formatRelativeTime(entry.savedAt, now)}`;
}

export function PromptStashMenu({
  open,
  entries,
  anchorRef,
  returnFocusRef,
  onRestore,
  onDelete,
  onDismiss,
  now,
}: PromptStashMenuProps): JSX.Element {
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusAfterDelete = useRef<number | null>(null);
  const shownAt = now ?? Date.now();

  useLayoutEffect(() => {
    const index = focusAfterDelete.current;
    if (index === null) return;
    focusAfterDelete.current = null;
    const rows =
      listRef.current?.querySelectorAll<HTMLButtonElement>(ROW_SELECTOR);
    if (!rows || rows.length === 0) return;
    rows[Math.min(index, rows.length - 1)]?.focus();
  }, [entries]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter' && event.repeat) {
      event.preventDefault();
      return;
    }
    if (event.key !== 'Backspace' && event.key !== 'Delete') return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    const view = event.currentTarget.ownerDocument.defaultView;
    const target = event.target;
    if (view === null || !(target instanceof view.HTMLElement)) return;
    const id = target.dataset['promptStashEntry'];
    if (id === undefined) return;
    event.preventDefault();
    focusAfterDelete.current = entries.findIndex((entry) => entry.id === id);
    onDelete(id);
  };

  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        if (!next) onDismiss();
      }}
      anchorRef={anchorRef}
      {...(returnFocusRef ? { returnFocusRef } : {})}
      placement="top-left"
      aria-label="Stashed drafts"
      data-testid="prompt-stash-menu"
      data-chat-cancel-shortcut-ignore
      motion="none"
      className="flex w-[var(--floating-menu-anchor-width)] flex-col"
      style={{ borderRadius: 'var(--radius-2xl)' }}
      heightLimit={320}
      onKeyDown={handleKeyDown}
    >
      <div ref={listRef}>
        <MenuLabel>Stashed drafts</MenuLabel>
        {entries.map((entry) => (
          <ListRow
            key={entry.id}
            role="menuitem"
            focusInset
            rowProps={{ 'data-testid': 'prompt-stash-row' }}
            description={detailOf(entry, shownAt)}
            data-prompt-stash-entry={entry.id}
            data-testid="prompt-stash-entry"
            aria-keyshortcuts="Backspace Delete"
            onClick={(): void => onRestore(entry.id)}
            actions={
              <RowActionButton
                label="Delete stashed draft"
                destructive
                testId="prompt-stash-entry-delete"
                onClick={(): void => onDelete(entry.id)}
              >
                <TrashIcon aria-hidden />
              </RowActionButton>
            }
          >
            <span
              className={`truncate ${REPLAY_BLOCK_CLASS}`}
              data-testid="prompt-stash-entry-preview"
            >
              {entry.preview}
            </span>
          </ListRow>
        ))}
      </div>
    </Menu>
  );
}
