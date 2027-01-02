import type { JSX } from 'react';
import type {
  ApprovalPromptDecision,
  ApprovalPromptRequest,
} from '@canopy/protocol/approvals';
import { DialogModal, ToolApprovalCard } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export interface ReachBackApprovalDialogProps {
  readonly pending: ApprovalPromptRequest;
  readonly onRespond: (
    requestId: string,
    decision: ApprovalPromptDecision,
  ) => Promise<void>;
}

export function ReachBackApprovalDialog({
  pending,
  onRespond,
}: ReachBackApprovalDialogProps): JSX.Element {
  return (
    <DialogModal
      title="A cloud chat is asking"
      variant="confirm"
      maxWidth="lg"
      trapFocus
      initialFocus="dialog"
      dataTestId="reach-back-approval"
      onClose={(): void => {
        void onRespond(pending.requestId, { behavior: 'deny', scope: 'once' });
      }}
    >
      <div className={REPLAY_MASK_CLASS}>
        <ToolApprovalCard
          pending={pending}
          onRespond={onRespond}
          ruleScopes={false}
          denyReason={false}
          denyAndStop={false}
        />
      </div>
    </DialogModal>
  );
}
