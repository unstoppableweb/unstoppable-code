import {
  CHAT_UNIT_LABEL,
  CHAT_UNIT_LABEL_PLURAL,
} from '@canopy/protocol/ui-labels';
import type { SidebarBatchUnitLabel } from '@canopy/ui-shared/components';

export type WorkEntryRemovalMode = 'archive' | 'delete';

const CHAT = CHAT_UNIT_LABEL.toLowerCase();
const CHATS = CHAT_UNIT_LABEL_PLURAL.toLowerCase();

export const WORK_ENTRY_BATCH_UNIT: SidebarBatchUnitLabel = {
  singular: CHAT,
  plural: CHATS,
};

export const ARCHIVE_TOOLTIP = 'Kept until you delete it';

function dayCount(days: number): string {
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

export function deleteRetentionTooltip(days: number): string {
  return `Kept for ${dayCount(days)}, then removed`;
}

export interface WorkEntryRemovalLabels {
  readonly dialogConfirmLabel: string;
  readonly dialogBody: string;
  readonly dialogDestructive: boolean;
  readonly retentionSummary: string;
  readonly retentionDetail: string;
}

export function getWorkEntryRemovalLabels(
  mode: WorkEntryRemovalMode,
  retentionDays: number,
): WorkEntryRemovalLabels {
  if (mode === 'archive') {
    return {
      dialogConfirmLabel: `Archive ${CHAT}`,
      dialogBody:
        'It leaves the sidebar with its messages and is kept until you delete it.',
      dialogDestructive: false,
      retentionSummary: `Archived ${CHATS} are kept until you delete them.`,
      retentionDetail: `Archiving removes each ${CHAT} from the sidebar and keeps its messages until you delete the archive. Restore it from its project's More page.`,
    };
  }
  const kept = dayCount(retentionDays);
  return {
    dialogConfirmLabel: `Delete ${CHAT}`,
    dialogBody: `It leaves the sidebar with its messages and is removed after ${kept}.`,
    dialogDestructive: true,
    retentionSummary: `Deleted ${CHATS} are kept for ${kept}, then removed.`,
    retentionDetail: `Deleting removes each ${CHAT} from the sidebar. Its messages are kept for ${kept} on its project's More page, then removed.`,
  };
}

export function getWorkEntryBatchCopy(
  mode: WorkEntryRemovalMode,
  retentionDaysByWorkspace: readonly number[],
): { retentionSummary: string; retentionDetail: string } {
  const windows = new Set(retentionDaysByWorkspace);
  if (mode === 'delete' && windows.size > 1) {
    return {
      retentionSummary: "Restorable for each project's retention window.",
      retentionDetail: `Deleting removes each ${CHAT} from the sidebar. Its messages are kept on its project's More page for the project's retention window, then removed.`,
    };
  }
  const [onlyDays] = windows;
  const { retentionSummary, retentionDetail } = getWorkEntryRemovalLabels(
    mode,
    onlyDays ?? 0,
  );
  return { retentionSummary, retentionDetail };
}
