import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react';
import type { ArchivedChatSummary } from '@canopy/desktop-shared/types';
import { ArchivedChatsCard } from '@canopy/ui-shared/components';
import { useMinuteClock } from '@canopy/ui-shared/lib';
import {
  ANCHORED_POPOVER_PADDING,
  computePopoverViewportShift,
  findPopoverBoundary,
} from '@/lib/anchoredPopoverPosition';
import { toCardItem } from './archivedChatItems';

const POPOVER_LIMIT = 5;

export interface ArchivedChatsPopoverProps {
  summaries: ArchivedChatSummary[];
  onOpenChat: (chatId: string) => void;
  onRestore: (chatId: string) => void;
  restoreDisabled?: boolean;
  restoreError?: ReactNode;
  onSummarize?: (chatId: string) => void;
  onOpenModal: () => void;
  summarizingIds: ReadonlySet<string>;
  restoringIds: ReadonlySet<string>;
  align?: 'left' | 'right';
}

export function ArchivedChatsPopover({
  summaries,
  onOpenChat,
  onRestore,
  restoreDisabled = false,
  restoreError,
  onSummarize,
  onOpenModal,
  summarizingIds,
  restoringIds,
  align = 'right',
}: ArchivedChatsPopoverProps): JSX.Element {
  const visible = summaries.slice(0, POPOVER_LIMIT);
  const overflow = summaries.length - visible.length;
  const now = useMinuteClock();
  const cardRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (card === null) return undefined;
    const view = card.ownerDocument.defaultView;
    if (view === null) return undefined;

    const apply = (): void => {
      const boundary = findPopoverBoundary(card);
      const available =
        boundary.right - boundary.left - ANCHORED_POPOVER_PADDING * 2;
      card.style.maxWidth = available > 0 ? `${available}px` : '';
      card.style.transform = '';
      const { left, right } = card.getBoundingClientRect();
      const shift = computePopoverViewportShift({ left, right, boundary });
      if (shift !== 0) card.style.transform = `translateX(${shift}px)`;
    };

    apply();
    view.addEventListener('resize', apply);
    return (): void => {
      view.removeEventListener('resize', apply);
    };
  }, [visible.length, overflow, align]);

  const positionClassName = `absolute top-full z-dropdown pt-1 ${align === 'left' ? 'left-0' : 'right-0'}`;
  return (
    <div
      ref={cardRef}
      data-testid="chat-tab-archive-popover"
      className={`electron-no-drag ${positionClassName} w-80`}
    >
      {restoreError}
      <ArchivedChatsCard
        items={visible.map((summary) =>
          toCardItem(summary, summarizingIds, restoringIds, now),
        )}
        overflowCount={overflow}
        onOpen={onOpenChat}
        onRestore={onRestore}
        restoreDisabled={restoreDisabled}
        onSummarize={onSummarize}
        onShowAll={onOpenModal}
        className="w-full"
      />
    </div>
  );
}
