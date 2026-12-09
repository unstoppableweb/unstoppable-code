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

/**
 * CAN-9525: whether the Bot being archived is shared. A shared Bot, or one
 * whose share state couldn't be read, offers "stop sharing too", ticked by
 * default, and the host stops the share before it archives. Archive waits
 * while the state is read and while a stop runs.
 */
export interface BotArchiveStopSharing {
  readonly botId: string;
  /** The share state is still being read: Archive waits. */
  readonly reading: boolean;
  /** Offer "stop sharing too": `shared`, or `unknown` when the read failed. */
  readonly offer: 'shared' | 'unknown' | null;
  readonly checked: boolean;
  readonly onCheckedChange: (next: boolean) => void;
  /** The share is being stopped: Archive and Cancel wait. */
  readonly stopping: boolean;
  /** Why stopping the share failed; the Bot was not archived. */
  readonly error: string | null;
  /**
   * The share couldn't be read or confirmed gone, so nothing was stopped:
   * Archive anyway forgets the share on this computer and archives.
   */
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

/** The five steps in order; all pending until the first progress read. */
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

/**
 * Archive a Bot (BOTS-56): a confirmation, then the steps as main stops the
 * Bot's activity, in order. The dialog cannot be dismissed while it runs.
 * On failure it stays open with main's sentence (what could not be stopped
 * and that the Bot was not archived) and the steps as last read; the
 * action can be retried or the dialog closed. On success it closes.
 */
export function BotArchiveDialog({
  archive,
  stopSharing,
}: {
  readonly archive: BotArchiveControls;
  readonly stopSharing?: BotArchiveStopSharing;
}): JSX.Element | null {
  const { view } = archive;
  if (view === null) return null;
  // The stop-sharing choice shows at the confirm and again after a failed
  // archive: its retry stops the share first too, unless unticked.
  const sharing =
    stopSharing !== undefined &&
    stopSharing.botId === view.bot.botId &&
    view.phase !== 'running'
      ? stopSharing
      : undefined;
  const running = view.phase === 'running';
  const showSteps = view.phase !== 'confirm';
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
      busy={running || sharing?.stopping === true}
      confirmDisabled={sharing?.reading === true}
      focusCancel
      onConfirm={archive.confirm}
      onCancel={archive.close}
      dataTestId="bot-archive-dialog"
      confirmTestId="bot-archive-confirm"
      cancelTestId="bot-archive-cancel"
      // Main logs the failed archive; the sentence is the person's answer.
      // A retry whose stop failed shows that, not the earlier archive's.
      errorMessage={sharing?.error ?? failure ?? null}
      errorRecordingDisabled
    >
      {sharing?.offer != null && (
        <div className="text-s" data-testid="bot-archive-stop-sharing">
          <ChoiceField
            checked={sharing.checked}
            disabled={sharing.stopping}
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
          {BOT_SHARE_COPY.archiveAnywayForgets}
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
