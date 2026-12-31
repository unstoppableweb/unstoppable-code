'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { AutopilotConfirm, BotModeGlyph } from './BotModeChoices';
import { botModeLabel } from './bot-mode-copy';

export interface BotModeIntroCardProps {
  /** Switch was pressed: the Autopilot confirmation shows. */
  readonly confirming: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  /** Shows the confirmation. */
  readonly onSwitch: () => void;
  /** The confirmation's Cancel: back to the offer. */
  readonly onCancel: () => void;
  /** The confirmation's button: saves Autopilot. */
  readonly onConfirm: () => void;
  readonly onNotNow: () => void;
  /** The × in the corner: ends the card like Not now. */
  readonly onDismiss: () => void;
  /** Opens the Bot mode dialog. */
  readonly onSettings: () => void;
}

/**
 * Bot modes release (CAN-10161): shown once in the chat of a Bot whose
 * instructions already let it merge on its own. Switch turns Autopilot on
 * only through the same confirmation as the Bot mode dialog.
 * CAN-10414: a one-off tip among the chat's messages, not a pinned alert,
 * so it carries the accent glyph and a × that ends it.
 */
export function BotModeIntroCard({
  confirming,
  saving,
  saveFailed,
  onSwitch,
  onCancel,
  onConfirm,
  onNotNow,
  onDismiss,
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
      onDismiss={onDismiss}
      dismissTestId="bot-mode-intro-dismiss"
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
            confirm="button"
            onCancel={onCancel}
            onConfirm={saving ? null : onConfirm}
            testIdPrefix="bot-mode-intro"
          />
        ) : null}
      </div>
    </Notice>
  );
}
