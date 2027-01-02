import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import { getSession } from '@canopy/core-runtime/node/agent/session';

export interface ApprovalModeHandle {
  setApprovalMode(
    mode: ApprovalMode,
    applyGuard?: () => boolean,
  ): Promise<void>;
}

export function approvalModeHandle(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ApprovalModeHandle | undefined {
  if (!getSession(projectId, worktreeId, chatId)) return undefined;
  return {
    setApprovalMode: async (mode, applyGuard): Promise<void> => {
      if (applyGuard && !applyGuard())
        throw new Error(
          'Remote pairing ended before the approval mode change applied',
        );
      await getSession(projectId, worktreeId, chatId)?.setApprovalMode(mode);
    },
  };
}
