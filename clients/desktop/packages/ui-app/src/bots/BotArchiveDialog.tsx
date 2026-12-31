'use client';

import type { JSX } from 'react';
import type { BotArchiveControls } from '@canopy/app-state/bots';
import {
  BOT_ARCHIVE_ACTIVITY_KINDS,
  type BotArchiveStep,
} from '@canopy/protocol/canopy-core/core';
import {
  ChoiceField,
  ConfirmDialog,
  ProgressChecklist,
  type ProgressChecklistStep,
  type ProgressStepStatus,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  BOT_ARCHIVE_STEP_COPY,
  BOT_ARCHIVE_STEP_LABELS,
  BOT_SHARE_COPY,
  BOTS_COPY,
} from './bots-copy';

export interface BotArchiveStopSharing {
  readonly botId: string;
  readonly reading: boolean;
  readonly offer: 'shared' | 'unknown' | null;
  readonly checked: boolean;
  readonly onCheckedChange: (next: boolean) => void;
  readonly forgetOffered?: boolean;
}

const STATUS: Readonly<Record<BotArchiveStep['status'], ProgressStepStatus>> = {
  pending: 'pending',
  stopping: 'active',
  stopped: 'completed',
  failed: 'error',
};

function stepDetail(step: BotArchiveStep): string | undefined {
  switch (step.status) {
    case 'pending':
      return undefined;
    case 'stopping':
      return BOT_ARCHIVE_STEP_COPY.stopping(step.remaining, step.found);
    case 'stopped':
      return BOT_ARCHIVE_STEP_COPY.stopped(step.found);
    case 'failed':
      return step.reason ?? BOT_ARCHIVE_STEP_COPY.failed(step.remaining);
  }
}

export function botArchiveChecklist(
  steps: readonly BotArchiveStep[] | null,
): ProgressChecklistStep[] {
  return BOT_ARCHIVE_ACTIVITY_KINDS.map((kind) => {
    const step = steps?.find((row) => row.kind === kind);
    const detail = step === undefined ? undefined : stepDetail(step);
    return {
      key: kind,
      label: BOT_ARCHIVE_STEP_LABELS[kind],
      status: step === undefined ? 'pending' : STATUS[step.status],
      ...(detail === undefined ? {} : { detail }),
      testId: `bot-archive-step-${kind}`,
      dataAttributes: { 'data-status': step?.status ?? 'pending' },
    };
  });
}

export function BotArchiveDialog({
  archive,
  stopSharing,
}: {
  readonly archive: BotArchiveControls;
  readonly stopSharing?: BotArchiveStopSharing;
}): JSX.Element | null {
  const { view } = archive;
  if (view === null) return null;
  const sharing =
    stopSharing !== undefined &&
    stopSharing.botId === view.bot.botId &&
    view.phase !== 'running'
      ? stopSharing
      : undefined;
  const running = view.phase === 'running';
  const showSteps =
    view.phase === 'running' ||
    (view.phase === 'failed' && view.steps !== null);
  const failure =
    view.phase === 'failed'
      ? (view.message ?? BOTS_COPY.archiveFailedFallback)
      : null;
  return (
    <ConfirmDialog
      title={
        <>
          Archive <span className={REPLAY_MASK_CLASS}>{view.bot.name}</span>?
        </>
      }
      message={BOTS_COPY.archiveMessage}
      confirmLabel={
        sharing?.forgetOffered === true
          ? BOT_SHARE_COPY.archiveAnyway
          : BOTS_COPY.archiveConfirm
      }
      busyLabel={BOTS_COPY.archiveBusy}
      busy={running}
      confirmDisabled={sharing?.reading === true}
      focusCancel
      onConfirm={(): void => archive.confirm()}
      onCancel={archive.close}
      dataTestId="bot-archive-dialog"
      confirmTestId="bot-archive-confirm"
      cancelTestId="bot-archive-cancel"
      errorMessage={failure}
      errorRecordingDisabled
    >
      {sharing?.offer != null && (
        <div className="text-s" data-testid="bot-archive-stop-sharing">
          <ChoiceField
            checked={sharing.checked}
            onChange={(event): void =>
              sharing.onCheckedChange(event.currentTarget.checked)
            }
            data-testid="bot-archive-stop-sharing-checkbox"
            label={
              sharing.offer === 'shared'
                ? BOT_SHARE_COPY.archiveStopSharing
                : BOT_SHARE_COPY.archiveStopSharingUnknown
            }
          />
        </div>
      )}
      {sharing?.forgetOffered === true && (
        <p className="text-s" data-testid="bot-archive-forget-share">
          {BOT_SHARE_COPY.archiveAnywayKeepsShare}
        </p>
      )}
      {showSteps ? (
        <div data-testid="bot-archive-progress">
          <ProgressChecklist steps={botArchiveChecklist(view.steps)} />
        </div>
      ) : null}
    </ConfirmDialog>
  );
}
