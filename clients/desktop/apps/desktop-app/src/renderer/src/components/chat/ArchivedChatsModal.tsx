import { useMemo, type JSX, type ReactNode } from 'react';
import type { ArchivedChatSummary } from '@canopy/desktop-shared/types';
import { CHAT_UNIT_LABEL, CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import { ArchivedChatsList, DialogModal } from '@canopy/ui-shared/components';
import { useArchivedChatsSortStore } from '@/stores/archivedChatsSortStore';
import { toArchivedChatsListItem } from './archivedChatItems';

export interface ArchivedChatsModalProps {
  summaries: ArchivedChatSummary[];
  onOpenChat: (chatId: string) => void;
  onRestore: (chatId: string) => void;
  restoreDisabled?: boolean;
  restoreError?: ReactNode;
  onSummarize?: (chatId: string) => void;
  onMarkAllRead: () => void;
  onClose: () => void;
  summarizingIds: ReadonlySet<string>;
  restoringIds: ReadonlySet<string>;
}

function archivedChatsSubtitle(total: number, unread: number): string {
  const unit = (
    total === 1 ? CHAT_UNIT_LABEL : CHAT_UNIT_LABEL_PLURAL
  ).toLowerCase();
  const count = `${String(total)} archived ${unit}`;
  return unread > 0 ? `${count} · ${String(unread)} unread` : count;
}

export function ArchivedChatsModal({
  summaries,
  onOpenChat,
  onRestore,
  restoreDisabled = false,
  restoreError,
  onSummarize,
  onMarkAllRead,
  onClose,
  summarizingIds,
  restoringIds,
}: ArchivedChatsModalProps): JSX.Element {
  const sort = useArchivedChatsSortStore((state) => state.sort);
  const setSort = useArchivedChatsSortStore((state) => state.setSort);
  const items = useMemo(
    () =>
      summaries.map((summary) =>
        toArchivedChatsListItem(summary, summarizingIds, restoringIds),
      ),
    [summaries, summarizingIds, restoringIds],
  );
  const unread = useMemo(
    () => summaries.filter((summary) => summary.unread).length,
    [summaries],
  );
  return (
    <DialogModal
      inset="flush"
      scrollableBody={false}
      headerBorder={false}
      minHeight="min(28rem, 80vh, 85dvh)"
      onClose={onClose}
      title={`Archived ${CHAT_UNIT_LABEL_PLURAL.toLowerCase()}`}
      subtitle={archivedChatsSubtitle(summaries.length, unread)}
      maxWidth="lg"
      dataTestId="archived-chats-modal"
    >
      {restoreError}
      <ArchivedChatsList
        items={items}
        sort={sort}
        onSortChange={setSort}
        onOpen={onOpenChat}
        onRestore={onRestore}
        restoreDisabled={restoreDisabled}
        onSummarize={onSummarize}
        onMarkAllRead={onMarkAllRead}
      />
    </DialogModal>
  );
}
