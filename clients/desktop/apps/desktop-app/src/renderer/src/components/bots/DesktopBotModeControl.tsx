import type { JSX } from 'react';
import { BotModeDialog } from '@canopy/ui-app/bots';
import type { DesktopBotModeState } from '@/lib/bots/desktop-bot-mode';
import { openBotModeImpactSchedule } from '@/lib/bots/bot-mode-schedule-impact';
import { DesktopBotModeImpact } from './DesktopBotModeReviewHost';

export function DesktopBotModeDialog({
  botId,
  botName,
  state,
  onClose,
}: {
  readonly botId: string;
  readonly botName: string;
  readonly state: DesktopBotModeState;
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <BotModeDialog
      botName={botName}
      view={state.view}
      loadFailed={state.loadFailed}
      saving={state.saving}
      saveFailed={state.saveFailed}
      onRetry={state.retry}
      onChange={state.save}
      onClose={onClose}
      context={
        <DesktopBotModeImpact
          botId={botId}
          mode={state.view?.effective.mode ?? null}
          onOpenSchedule={(id): void => {
            onClose();
            openBotModeImpactSchedule(id);
          }}
        />
      }
    />
  );
}
