import { useCallback, useEffect, type JSX } from 'react';
import type { WorkEntryRemovalMode } from '@canopy/ui-app/sidebar';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { CoworkEarlierChat } from '@/stores/coworkEarlierChatsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useWorkEntryRemovalConfirmation } from '@/components/sidebar/useWorkEntryRemovalConfirmation';
import { WorkEntryRemovalConfirmDialog } from '@/components/standalone-chat/WorkEntryRemovalConfirmDialog';

export interface EarlierChatRemovalDialogProps {
  readonly workspaceId: string;
  readonly chat: CoworkEarlierChat;
  readonly mode: WorkEntryRemovalMode;
  readonly retentionDays: number;
  readonly testIdPrefix: string;
  readonly onClose: () => void;
}

export function EarlierChatRemovalDialog({
  workspaceId,
  chat,
  mode,
  retentionDays,
  testIdPrefix,
  onClose,
}: EarlierChatRemovalDialogProps): JSX.Element | null {
  const deleteWorkEntry = useStandaloneChatStore((s) => s.deleteWorkEntry);
  const onDelete = useCallback(
    (entryId: string, options: { mode: WorkEntryRemovalMode }): Promise<void> =>
      deleteWorkEntry(entryId, workspaceId, {
        lockAfterArchive: options.mode === 'archive',
      }).catch((error: unknown): void => {
        reportClientAppError(error);
      }),
    [deleteWorkEntry, workspaceId],
  );
  const removal = useWorkEntryRemovalConfirmation({
    workspaceId,
    entryId: chat.id,
    onDelete,
    initialMode: mode,
  });
  const { confirmingRemoval } = removal;
  useEffect(() => {
    if (confirmingRemoval === null) onClose();
  }, [confirmingRemoval, onClose]);
  if (confirmingRemoval === null) return null;
  return (
    <WorkEntryRemovalConfirmDialog
      projectId={workspaceId}
      entryId={chat.id}
      mode={confirmingRemoval}
      entryTitle={chat.title}
      retentionDays={retentionDays}
      rowTestId={`${testIdPrefix}-earlier-${chat.id}`}
      busy={removal.busy}
      blockedReason={removal.blockedReason}
      confirmDisabled={removal.confirmDisabled}
      onCancel={removal.cancel}
      onConfirm={(): void => void removal.confirm()}
    />
  );
}
