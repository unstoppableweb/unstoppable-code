'use client';

import { Button } from '../primitives/Button';
import { useState, type JSX, type ReactNode } from 'react';
import { InfoIcon } from '../icons/AppIcons';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { ConfirmDialog } from '../primitives/ConfirmDialog';
import { HoverCard } from '../primitives/HoverCard';
import {
  KeepLocalBranchToggle,
  DEFAULT_KEEP_LOCAL_BRANCH,
} from './KeepLocalBranchToggle';

export interface WorktreeRemovalDialogIdentity {
  readonly workspaceName: string;
  readonly worktreeName: string;
  readonly worktreeId: string;
  readonly branchName: string;
}

export interface WorktreeRemovalDialogProps {
  readonly confirmLabel: string;
  readonly destructive: boolean;
  readonly confirmActionLabel?: string;
  readonly focusCancel?: boolean;
  readonly warning?: ReactNode;
  readonly identity: WorktreeRemovalDialogIdentity;
  readonly localChanges?: {
    readonly insertions?: number;
    readonly deletions?: number;
  };
  readonly retentionSummary: string;
  readonly retentionDetail: string;
  readonly branchChoiceHint?: string | null;
  readonly requestedDeleteBranch?: boolean;
  readonly disabled: boolean;
  readonly testIdSuffix?: string;
  readonly onCancel: () => void;
  readonly onConfirm: (deleteBranch: boolean) => void;
}

export function WorktreeRemovalDialog({
  confirmLabel,
  destructive,
  confirmActionLabel,
  focusCancel,
  warning,
  identity,
  localChanges,
  retentionSummary,
  retentionDetail,
  branchChoiceHint,
  requestedDeleteBranch,
  disabled,
  testIdSuffix = '',
  onCancel,
  onConfirm,
}: WorktreeRemovalDialogProps): JSX.Element {
  const [keepBranch, setKeepBranch] = useState(
    requestedDeleteBranch === undefined
      ? DEFAULT_KEEP_LOCAL_BRANCH
      : !requestedDeleteBranch,
  );
  const requestKey = `${identity.worktreeId}|${String(destructive)}|${String(requestedDeleteBranch)}`;
  const [presetFor, setPresetFor] = useState(requestKey);
  if (presetFor !== requestKey) {
    setPresetFor(requestKey);
    setKeepBranch(
      requestedDeleteBranch === undefined
        ? DEFAULT_KEEP_LOCAL_BRANCH
        : !requestedDeleteBranch,
    );
  }
  const automationId = (base: string): string => `${base}${testIdSuffix}`;
  const hasLineStats =
    localChanges !== undefined &&
    (localChanges.insertions ?? 0) + (localChanges.deletions ?? 0) > 0;
  return (
    <div className="contents" onClick={(event) => event.stopPropagation()}>
      <ConfirmDialog
        title={
          <>
            {confirmLabel} “
            <span className={REPLAY_MASK_CLASS}>{identity.worktreeName}</span>”?
          </>
        }
        message={
          <p data-testid={automationId('worktree-removal-summary')}>
            {localChanges && (
              <>
                Its local changes
                {hasLineStats && (
                  <>
                    {' ('}
                    <span className="tabular-nums">
                      <span className="fg-success">
                        +{localChanges.insertions ?? 0}
                      </span>{' '}
                      <span className="fg-destructive">
                        −{localChanges.deletions ?? 0}
                      </span>
                    </span>
                    {')'}
                  </>
                )}{' '}
                go with it.{' '}
              </>
            )}
            {retentionSummary}
            <span className="inline-flex pl-1 align-middle">
              <HoverCard
                content={
                  <span className="block text-xs leading-snug fg-primary">
                    {retentionDetail}
                  </span>
                }
                surfaceClassName="w-72"
                showOnPress
                dataTestId={automationId('worktree-removal-retention-detail')}
                triggerWrapperClassName="inline-flex h-5 items-center align-middle"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label="About restoring this worktree"
                  data-testid={automationId('worktree-removal-retention-info')}
                >
                  <InfoIcon size={14} aria-hidden="true" />
                </Button>
              </HoverCard>
            </span>
          </p>
        }
        confirmLabel={confirmActionLabel ?? confirmLabel}
        destructive={destructive}
        focusCancel={focusCancel}
        onConfirm={(): void => {
          if (disabled) return;
          onConfirm(!keepBranch);
        }}
        onCancel={onCancel}
        dataTestId={automationId('worktree-removal-dialog')}
        cancelTestId={automationId('worktree-removal-cancel')}
        confirmTestId={automationId(
          keepBranch
            ? 'worktree-removal-preserve-branch'
            : 'worktree-removal-delete-branch',
        )}
        confirmDisabled={disabled}
      >
        {warning}
        <KeepLocalBranchToggle
          checked={keepBranch}
          onChange={setKeepBranch}
          dataTestId={automationId('worktree-removal-keep-branch')}
          noteTestId={automationId('worktree-removal-target-identity')}
        >
          {identity.branchName}
          {keepBranch ? ' stays in ' : ' is deleted from '}
          <span className={REPLAY_MASK_CLASS}>{identity.workspaceName}</span>.
          {branchChoiceHint ? ` ${branchChoiceHint}` : ''}
        </KeepLocalBranchToggle>
      </ConfirmDialog>
    </div>
  );
}
