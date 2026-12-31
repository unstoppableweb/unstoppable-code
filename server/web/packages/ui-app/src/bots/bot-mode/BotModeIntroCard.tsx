'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { AutopilotConfirm, BotModeGlyph } from './BotModeChoices';
import { botModeLabel } from './bot-mode-copy';

export interface BotModeIntroCardProps {
  readonly confirming: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly onSwitch: () => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly onNotNow: () => void;
  readonly onDismiss: () => void;
  readonly onSettings: () => void;
}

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
