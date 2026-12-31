'use client';

import { useState, type JSX } from 'react';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  AGENT_GRANT_ENDS,
  ConfirmDialog,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';

export type WorkflowAgentTakeoverScope = 'workflow' | 'schedule';

const TITLES: Readonly<Record<WorkflowAgentTakeoverScope, string>> = {
  workflow: 'An agent wrote or changed this workflow.',
  schedule: 'An agent created a schedule of this workflow.',
};

export const WORKFLOW_AGENT_TAKEOVER_MESSAGE =
  "Its runs keep the agent's restrictions until you make it yours.";

export interface WorkflowAgentTakeoverNoticeProps {
  readonly scope: WorkflowAgentTakeoverScope;
  readonly workflowName: string;
  readonly endsAgentGrant?: boolean;
  readonly onMakeYours?: () => Promise<string | null>;
  readonly blockedReason?: string;
  readonly onDuplicate?: () => void;
}

export function WorkflowAgentTakeoverNotice({
  scope,
  workflowName,
  endsAgentGrant = false,
  onMakeYours,
  blockedReason,
  onDuplicate,
}: WorkflowAgentTakeoverNoticeProps): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async (): Promise<void> => {
    if (!onMakeYours) return;
    setBusy(true);
    setError(null);
    const refusal = await onMakeYours().catch((thrown: unknown) =>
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
        data-testid="workflow-agent-takeover"
        title={TITLES[scope]}
        actions={
          onDuplicate || onMakeYours ? (
            <>
              {onDuplicate ? (
                <NoticeButton
                  onClick={onDuplicate}
                  data-testid="workflow-agent-takeover-duplicate"
                >
                  Duplicate
                </NoticeButton>
              ) : null}
              {onMakeYours ? (
                <NoticeButton
                  variant="primary"
                  onClick={(): void => {
                    setError(null);
                    setConfirming(true);
                  }}
                  data-testid="workflow-agent-takeover-make-yours"
                >
                  Make yours
                </NoticeButton>
              ) : null}
            </>
          ) : undefined
        }
      >
        {blockedReason ?? WORKFLOW_AGENT_TAKEOVER_MESSAGE}
      </Notice>
      {confirming ? (
        <ConfirmDialog
          title={
            <>
              Make “<span className={REPLAY_MASK_CLASS}>{workflowName}</span>”
              yours?
            </>
          }
          focusCancel
          confirmDisabled={onMakeYours === undefined}
          message={
            onMakeYours === undefined && blockedReason !== undefined
              ? blockedReason
              : `You approve its saved steps as they are now. It and the schedules an agent created for it then run with your access instead of the agent's.${endsAgentGrant ? ` ${AGENT_GRANT_ENDS}` : ''} This can't be undone.`
          }
          confirmLabel="Make yours"
          busyLabel="Making yours…"
          busy={busy}
          errorMessage={error}
          errorSource="workflow-agent-takeover"
          onConfirm={(): void => {
            void confirm();
          }}
          onCancel={(): void => setConfirming(false)}
          dataTestId="workflow-agent-takeover-confirm"
        />
      ) : null}
    </>
  );
}

export interface WorkflowTakeoverResultNoticeProps {
  readonly text: string;
  readonly onDismiss: () => void;
}

export function WorkflowTakeoverResultNotice({
  text,
  onDismiss,
}: WorkflowTakeoverResultNoticeProps): JSX.Element {
  return (
    <Notice
      intent="attention"
      onDismiss={onDismiss}
      data-testid="workflow-agent-takeover-result"
    >
      {text}
    </Notice>
  );
}
