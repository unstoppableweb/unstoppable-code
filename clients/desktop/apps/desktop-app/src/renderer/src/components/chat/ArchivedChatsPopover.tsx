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
  /** Open the read-only transcript viewer for a chat (row click). */
  onOpenChat: (chatId: string) => void;
  onRestore: (chatId: string) => void;
  restoreDisabled?: boolean;
  restoreError?: ReactNode;
  onSummarize?: (chatId: string) => void;
  /** Open the full modal (also used by the "N more…" row). */
  onOpenModal: () => void;
  summarizingIds: ReadonlySet<string>;
  restoringIds: ReadonlySet<string>;
  /**
   * Which trigger edge the card anchors to: `'right'` (default) aligns its
   * right edge to the icon and opens down-and-left; `'left'` opens
   * down-and-right so a left-edge trigger is not clipped by the window.
   */
  align?: 'left' | 'right';
}

/**
 * Hover popover showing the 5 most recently archived chats for the worktree.
 * When more than 5 are archived, a trailing "N more…" row opens the full modal.
 * Positioned by its parent (anchored below the archive icon, toward `align`).
 */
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

  // Measure after layout, then keep the card inside whatever would clip it.
  // The anchor sits wherever the header cluster lands, so a narrow content
  // region — or a large UI scale, since `w-80` is rem-based and reaches 560px
  // at 175% — pushes a right-anchored card past the region's left edge.
  // Measure from the UNSHIFTED position each time, so re-running is
  // idempotent rather than accumulating shifts.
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
    // Re-measure when the row count changes the card's height/width.
  }, [visible.length, overflow, align]);

  // The native Browser view yields to the design system's dropdown layer.
  const positionClassName = `absolute top-full z-dropdown pt-1 ${align === 'left' ? 'left-0' : 'right-0'}`;
  return (
    // The 4px padding below the archive icon stays part of this
    // element's hover area — the cursor can cross the gap from the icon to the
    // card without leaving the wrapper's pointer region and dismissing the
    // popover.
    <div
      ref={cardRef}
      data-testid="chat-tab-archive-popover"
      // `w-80` is rem-based, so the card grows with the UI scale setting — at
      // 175% it is 560px, wider than a narrow content region on its own. The
      // measured `maxWidth` caps it to the clipping ancestor so shifting is
      // enough to fit; without it, no shift could reveal both edges.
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
