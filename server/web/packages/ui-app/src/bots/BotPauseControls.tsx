'use client';

import { useState, type JSX } from 'react';
import {
  Button,
  ChoiceField,
  ChoiceList,
  DialogModal,
  Notice,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_PAUSE_COPY } from './bots-copy';

export interface HideBotDialogProps {
  readonly botName: string;
  /** `pause`: Hide and pause (the default); otherwise Hide only. */
  readonly onConfirm: (pause: boolean) => void;
  readonly onClose: () => void;
  /** While the choice is being carried out. */
  readonly busy?: boolean;
  /** Why the last try didn't go through, shown above the buttons. */
  readonly error?: string | null;
}

/**
 * CAN-10682: Hide from sidebar asks what happens to the Bot's work. Hidden,
 * its routines and triggers keep running unless the person pauses them too
 * (the default). A pause is undone with Resume in the Bot's settings.
 */
export function HideBotDialog({
  botName,
  onConfirm,
  onClose,
  busy = false,
  error = null,
}: HideBotDialogProps): JSX.Element {
  const [pause, setPause] = useState(true);
  return (
    <DialogModal
      title={
        <>
          {BOT_PAUSE_COPY.hideTitlePrefix}{' '}
          <span className={REPLAY_MASK_CLASS}>{botName}</span>
        </>
      }
      onClose={onClose}
      maxWidth="md"
      dataTestId="hide-bot-dialog"
      trapFocus
    >
      <div className="flex flex-col gap-4.5 pt-3">
        <ChoiceList aria-label={BOT_PAUSE_COPY.hideChoices} kind="radio">
          <ChoiceField
            kind="radio"
            layout="row"
            label={BOT_PAUSE_COPY.hideAndPause}
            description={BOT_PAUSE_COPY.hideAndPauseDetail}
            checked={pause}
            onChange={(): void => setPause(true)}
            disabled={busy}
            data-testid="hide-bot-pause"
          />
          <ChoiceField
            kind="radio"
            layout="row"
            label={BOT_PAUSE_COPY.hideOnly}
            description={BOT_PAUSE_COPY.hideOnlyDetail}
            checked={!pause}
            onChange={(): void => setPause(false)}
            disabled={busy}
            data-testid="hide-bot-only"
          />
        </ChoiceList>
        {error === null ? null : (
          <Notice intent="attention" data-testid="hide-bot-error">
            {error}
          </Notice>
        )}
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="secondary"
            size="compact"
            onClick={onClose}
            disabled={busy}
            data-testid="hide-bot-cancel"
          >
            {BOT_PAUSE_COPY.cancel}
          </Button>
          <Button
            variant="primary"
            size="compact"
            disabled={busy}
            onClick={(): void => onConfirm(pause)}
            data-testid="hide-bot-confirm"
          >
            {BOT_PAUSE_COPY.hide}
          </Button>
        </div>
      </div>
    </DialogModal>
  );
}

export interface BotPausedNoticeProps {
  /** `false` while a pause hasn't finished turning schedules off. */
  readonly complete: boolean;
  readonly onResume: () => void;
  /** Try again for an unfinished pause. */
  readonly onPauseAgain: () => void;
  readonly busy?: boolean;
  readonly error?: string | null;
}

/** CAN-10682: a paused Bot's settings say so and offer Resume. */
export function BotPausedNotice({
  complete,
  onResume,
  onPauseAgain,
  busy = false,
  error = null,
}: BotPausedNoticeProps): JSX.Element {
  return (
    <Notice
      intent="attention"
      title={BOT_PAUSE_COPY.pausedTitle}
      data-testid="bot-paused-notice"
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <span data-testid="bot-paused-detail">
            {complete
              ? BOT_PAUSE_COPY.pausedDetail
              : BOT_PAUSE_COPY.pauseUnfinishedDetail}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            {complete ? null : (
              <Button
                variant="secondary"
                size="compact"
                onClick={onPauseAgain}
                disabled={busy}
                data-testid="bot-pause-again"
              >
                {BOT_PAUSE_COPY.pauseAgain}
              </Button>
            )}
            <Button
              variant="secondary"
              size="compact"
              onClick={onResume}
              disabled={busy}
              data-testid="bot-resume"
            >
              {BOT_PAUSE_COPY.resume}
            </Button>
          </div>
        </div>
        {error === null ? null : (
          <span className="text-s fg-secondary" data-testid="bot-pause-error">
            {error}
          </span>
        )}
      </div>
    </Notice>
  );
}
