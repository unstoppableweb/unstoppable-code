import { logMainProcessWarn } from '../lib/main-process-logging';
import { setApprovalTurnPauseReporter } from './prompt-bridge';

type CommitApprovalTurnPause = (pause: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  type: 'PauseOpened' | 'PauseClosed';
  ownerKind: 'approval';
  ownerId: string;
}) => Promise<void>;

export function installApprovalTurnPauses(
  commitTurnPause: CommitApprovalTurnPause,
): void {
  setApprovalTurnPauseReporter(async (scope, type, ownerId) => {
    try {
      await commitTurnPause({ ...scope, type, ownerKind: 'approval', ownerId });
    } catch (error) {
      logMainProcessWarn('[approvals] turn pause not recorded', error);
    }
  });
}
