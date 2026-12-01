'use client';

import type { JSX } from 'react';
import type { BotArchiveControls } from '@canopy/app-state/bots';
import {
  BOT_ARCHIVE_ACTIVITY_KINDS,
  type BotArchiveStep,
} from '@canopy/protocol/canopy-core/core';
import {
  ConfirmDialog,
  ProgressChecklist,
  type ProgressChecklistStep,
  type ProgressStepStatus,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  BOT_ARCHIVE_STEP_COPY,
  BOT_ARCHIVE_STEP_LABELS,
  BOTS_COPY,
} from './bots-copy';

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
}: {
  readonly archive: BotArchiveControls;
}): JSX.Element | null {
  const { view } = archive;
  if (view === null) return null;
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
      confirmLabel={BOTS_COPY.archiveConfirm}
      busyLabel={BOTS_COPY.archiveBusy}
      busy={running}
      focusCancel
      onConfirm={archive.confirm}
      onCancel={archive.close}
      dataTestId="bot-archive-dialog"
      confirmTestId="bot-archive-confirm"
      cancelTestId="bot-archive-cancel"
      // Main logs the failed archive; the sentence is the person's answer.
      errorMessage={failure}
      errorRecordingDisabled
    >
      {showSteps ? (
        <div data-testid="bot-archive-progress">
          <ProgressChecklist steps={botArchiveChecklist(view.steps)} />
        </div>
      ) : null}
    </ConfirmDialog>
  );
}
