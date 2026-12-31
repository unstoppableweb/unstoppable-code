'use client';

import type { JSX } from 'react';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type { BotModeNudgeClass } from '@canopy/protocol/bots/bot-mode-nudge';
import { Button } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { AutopilotConfirm, BotModeGlyph } from './BotModeChoices';
import { BOT_MODE_NUDGE_COPY, botModeLabel } from './bot-mode-copy';

export interface BotModeNudgeCardProps {
  readonly botName: string;
  /** The class the streak is of. */
  readonly action: BotModeNudgeClass;
  /** Approvals in the streak; every one counted was an Approve. */
  readonly count: number;
  /** Switch was pressed: the Autopilot confirmation shows. */
  readonly confirming: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly onSwitch: () => void;
  /** The confirmation's Cancel: back to the offer. */
  readonly onCancel: () => void;
  /** The confirmation's button: saves Autopilot. */
  readonly onConfirm: () => void;
  readonly onNotNow: () => void;
  /** Opens the Bot mode dialog over the chat. */
  readonly onSettings: () => void;
}

/**
 * Bot modes S10 (CAN-10160): after a streak of approvals of one kind, offers
 * to let the Bot do it on its own. Switch turns Autopilot on only through
 * the same confirmation as the Bot mode dialog.
 */
export function BotModeNudgeCard({
  botName,
  action,
  count,
  confirming,
  saving,
  saveFailed,
  onSwitch,
  onCancel,
  onConfirm,
  onNotNow,
  onSettings,
}: BotModeNudgeCardProps): JSX.Element {
  const copy = BOT_MODE_NUDGE_COPY[action];
  const autopilot = botModeLabel('autopilot');
  return (
    <Notice
      intent="neutral"
      role="none"
      icon={<BotModeGlyph mode="autopilot" size="sm" />}
      title={
        <>
          You approved {count} of {count} {copy.approved} from{' '}
          <span className={REPLAY_MASK_CLASS}>{botName}</span> this week.
        </>
      }
      titleLayout="stacked"
      actionsPlacement="below"
      announceDetail
      detail={
        saveFailed ? `Couldn’t switch to ${autopilot}. Try again.` : undefined
      }
      data-testid="bot-mode-nudge"
      actions={
        <>
          <Button
            variant="link"
            onClick={onSettings}
            data-testid="bot-mode-nudge-settings"
          >
            Bot mode settings
          </Button>
          <NoticeButton
            variant="secondary"
            onClick={onNotNow}
            data-testid="bot-mode-nudge-not-now"
          >
            Not now
          </NoticeButton>
          {confirming ? null : (
            <NoticeButton
              variant="primary"
              onClick={onSwitch}
              data-testid="bot-mode-nudge-switch"
            >
              Switch to {autopilot}
            </NoticeButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <span>{copy.ask}</span>
        {confirming ? (
          <AutopilotConfirm
            confirm="button"
            onCancel={onCancel}
            onConfirm={saving ? null : onConfirm}
            confirmLabel={`Switch to ${autopilot}`}
            testIdPrefix="bot-mode-nudge"
          />
        ) : null}
      </div>
    </Notice>
  );
}

/**
 * "Mode changed to … by you." (CAN-10204): the row main records in a Bot's
 * Primary chat when the person changes its mode, and what the S10 card
 * leaves in a chat that is not the Primary. `null` is back to the default.
 */
export function BotModeChangedLine({
  mode,
  announce = false,
}: {
  readonly mode: BotMode | null;
  /** Announce it as it appears: the card's own line, not a stored row. */
  readonly announce?: boolean;
}): JSX.Element {
  return (
    <span
      {...(announce ? { role: 'status' } : {})}
      className="flex items-center gap-1.5 text-s fg-secondary"
      data-testid="bot-mode-changed"
    >
      {mode === null ? null : <BotModeGlyph mode={mode} size="sm" />}
      Mode changed to {mode === null ? 'the default' : botModeLabel(mode)} by
      you.
    </span>
  );
}
