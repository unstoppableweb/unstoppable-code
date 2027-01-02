export type WorktreeRemovalMode = 'delete' | 'archive';

export const IGNORED_FILES_NOTICE =
  "Files Git ignores, such as .env, won't be kept.";

export interface WorktreeDeleteLabels {
  archiveActionLabel: string;
  standaloneActionLabel: string;
  dialogTitle: string;
  dialogConfirmLabel: string;
  dialogDestructive: boolean;
  dialogSummary: string;
  retentionSummary: string;
  retentionDetail: string;
  localWorkRetentionDetail: string;
}

export function getWorktreeDeleteLabels(
  mode: WorktreeRemovalMode,
  retentionDays: number,
  branchName: string,
  isFolderMissing = false,
): WorktreeDeleteLabels {
  if (mode === 'archive') {
    const retentionSummary = 'Kept until you delete the archive.';
    return {
      archiveActionLabel: `Archive ${branchName}`,
      standaloneActionLabel: `Archive ${branchName}`,
      dialogTitle: 'Archive worktree?',
      dialogConfirmLabel: 'Archive worktree',
      dialogDestructive: false,
      dialogSummary: isFolderMissing
        ? retentionSummary
        : `${retentionSummary} ${IGNORED_FILES_NOTICE}`,
      retentionSummary,
      retentionDetail:
        `Archiving removes the worktree from disk and keeps its chats and ` +
        `eligible workflow history until you delete the archive. When a ` +
        `restorable archive can be created, its Git state is kept too, and ` +
        `restoring recreates that state in a new worktree.`,
      localWorkRetentionDetail:
        `Archiving removes the worktree from disk and keeps its chats and ` +
        `eligible workflow history until you delete the archive. When a ` +
        `restorable archive can be created, its commits and local changes ` +
        `are kept too, and restoring recreates that state in a new worktree.`,
    };
  }

  const retentionWindow =
    retentionDays === 1 ? '1 day' : `${retentionDays} days`;
  const missing = `Its folder is missing, so its files can't be saved. If its disk is not connected, connect it first. Its chats, plans and attachments are kept for ${retentionWindow}.`;
  const missingDetail =
    `Deleting removes the worktree and its chat from the sidebar. Its chats, ` +
    `plans and attachments are kept for ${retentionWindow}. Its files and ` +
    `local changes can't be saved, because its folder is missing. If its ` +
    `disk is not connected, connect it first.`;
  const retentionSummary = isFolderMissing
    ? missing
    : `Restorable for ${retentionWindow} when an archive can be created.`;
  return {
    archiveActionLabel: `Delete ${branchName}`,
    standaloneActionLabel: `Delete ${branchName}`,
    dialogTitle: 'Delete worktree?',
    dialogConfirmLabel: 'Delete worktree',
    dialogDestructive: true,
    dialogSummary: isFolderMissing
      ? retentionSummary
      : `${retentionSummary} ${IGNORED_FILES_NOTICE}`,
    retentionSummary,
    retentionDetail: isFolderMissing
      ? missingDetail
      : `Deleting removes the worktree from disk and its chat from the sidebar. ` +
        `When a restorable archive can be created, its Git state, chats, and ` +
        `eligible workflow history are kept for ${retentionWindow}. Otherwise, ` +
        `deletion is permanent.`,
    localWorkRetentionDetail: isFolderMissing
      ? missingDetail
      : `Deleting removes the worktree from disk and its chat from the ` +
        `sidebar. When a restorable archive can be created, its commits, local ` +
        `changes, chats, and eligible workflow history are kept for ` +
        `${retentionWindow}. Otherwise, deletion is permanent.`,
  };
}
