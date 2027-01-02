'use client';

import { useState, type JSX } from 'react';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  ConfirmDialog,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';

export interface WorkflowBrowserApprovalNoticeProps {
  readonly workflowName: string;
  readonly sites: readonly string[];
  readonly onApprove?: () => Promise<string | null>;
  readonly blockedReason?: string;
}

export function WorkflowBrowserApprovalNotice({
  workflowName,
  sites,
  onApprove,
  blockedReason,
}: WorkflowBrowserApprovalNoticeProps): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async (): Promise<void> => {
    if (!onApprove) return;
    setBusy(true);
    setError(null);
    const refusal = await onApprove().catch((thrown: unknown) =>
      thrown instanceof Error ? thrown.message : String(thrown),
    );
    setBusy(false);
    if (refusal === null) setConfirming(false);
    else setError(refusal);
  };

  return (
    <>
      <Notice
        intent="attention"
        data-testid="workflow-browser-approval"
        title="Its browser steps need your approval."
        actions={
          onApprove ? (
            <NoticeButton
              variant="primary"
              onClick={(): void => {
                setError(null);
                setConfirming(true);
              }}
              data-testid="workflow-browser-approval-approve"
            >
              Approve browser steps
            </NoticeButton>
          ) : undefined
        }
      >
        {blockedReason ??
          'You installed this workflow. Its browser steps fail until you approve this version.'}
      </Notice>
      {confirming ? (
        <ConfirmDialog
          title={
            <>
              Approve browser steps in “
              <span className={REPLAY_MASK_CLASS}>{workflowName}</span>”?
            </>
          }
          focusCancel
          confirmDisabled={onApprove === undefined}
          message={
            onApprove === undefined && blockedReason !== undefined ? (
              blockedReason
            ) : (
              <>
                Its runs can then click, type and upload on{' '}
                <span className={REPLAY_MASK_CLASS}>
                  {sites.length > 0 ? sites.join(', ') : 'the sites it lists'}
                </span>
                , signed in as you are there. Uploads need your approval or a
                rule that allows them. Any change to this workflow needs a new
                approval.
              </>
            )
          }
          confirmLabel="Approve browser steps"
          busyLabel="Approving…"
          busy={busy}
          errorMessage={error}
          errorSource="workflow-browser-approval"
          onConfirm={(): void => {
            void confirm();
          }}
          onCancel={(): void => setConfirming(false)}
          dataTestId="workflow-browser-approval-confirm"
        />
      ) : null}
    </>
  );
}
