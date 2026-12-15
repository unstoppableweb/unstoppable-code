'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { AutopilotConfirm, BotModeGlyph } from './BotModeChoices';
import { botModeLabel } from './bot-mode-copy';

export interface BotModeIntroCardProps {
  /** Switch was pressed: the typed AUTOPILOT confirmation shows. */
  readonly confirming: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  /** Shows the typed confirmation. */
  readonly onSwitch: () => void;
  /** The confirmation's button: saves Autopilot. */
  readonly onConfirm: () => void;
  readonly onNotNow: () => void;
  /** Opens the Bot mode dialog. */
  readonly onSettings: () => void;
}

/**
 * Bot modes release (CAN-10161): shown once in the chat of a Bot whose
 * instructions already let it merge on its own. Switch turns Autopilot on
 * only through the same typed confirmation as the Bot mode dialog.
 */
export function BotModeIntroCard({
  confirming,
  saving,
  saveFailed,
  onSwitch,
  onConfirm,
  onNotNow,
  onSettings,
}: BotModeIntroCardProps): JSX.Element {
  return (
    <Notice
      intent="neutral"
      role="none"
      icon={<BotModeGlyph mode="autopilot" size="sm" />}
      title="Bot modes are here."
      titleLayout="stacked"
      actionsPlacement="below"
      announceDetail
      detail={
        saveFailed ? "Couldn't switch to Autopilot. Try again." : undefined
      }
      data-testid="bot-mode-intro"
      actions={
        <>
          <NoticeButton
            variant="secondary"
            onClick={onSettings}
            data-testid="bot-mode-intro-settings"
          >
            Settings
          </NoticeButton>
          <NoticeButton
            variant="secondary"
            onClick={onNotNow}
            data-testid="bot-mode-intro-not-now"
          >
            Not now
          </NoticeButton>
          {confirming ? null : (
            <NoticeButton
              variant="primary"
              onClick={onSwitch}
              data-testid="bot-mode-intro-switch"
            >
              Switch
            </NoticeButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <span>
          This Bot is on {botModeLabel('decides-small-things')}. Its
          instructions already let it merge on its own: switch to Autopilot?
        </span>
        {confirming ? (
          <AutopilotConfirm
            onConfirm={saving ? null : onConfirm}
            testIdPrefix="bot-mode-intro"
          />
        ) : null}
      </div>
    </Notice>
  );
}
