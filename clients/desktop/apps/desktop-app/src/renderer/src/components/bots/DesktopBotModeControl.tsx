import { useState, type JSX } from 'react';
import { BotModeHeaderButton, BotModeDialog } from '@canopy/ui-app/bots';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import { openBotModeImpactSchedule } from '@/lib/bots/bot-mode-schedule-impact';
import { DesktopBotModeImpact } from './DesktopBotModeReviewHost';

/**
 * A Bot's mode beside its name in the chat header (CAN-10158): the badge,
 * and the Bot mode dialog it opens over the chat. Nothing shows while Bot
 * modes are off, or until the mode has been read.
 */
export function DesktopBotModeControl({
  botId,
  botName,
}: {
  readonly botId: string;
  readonly botName: string;
}): JSX.Element | null {
  const enabled = useDesktopBotModesEnabled();
  if (!enabled) return null;
  return <DesktopBotModeControlBody botId={botId} botName={botName} />;
}

function DesktopBotModeControlBody({
  botId,
  botName,
}: {
  readonly botId: string;
  readonly botName: string;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const state = useDesktopBotMode(botId, true);
  return (
    <>
      {state.view === null ? null : (
        <BotModeHeaderButton
          mode={state.view.effective.mode}
          onOpen={(): void => {
            // Opening reads again: another window may have changed it.
            state.retry();
            setOpen(true);
          }}
        />
      )}
      {open ? (
        <BotModeDialog
          botName={botName}
          view={state.view}
          loadFailed={state.loadFailed}
          saving={state.saving}
          saveFailed={state.saveFailed}
          onRetry={state.retry}
          onChange={state.save}
          onClose={(): void => setOpen(false)}
          context={
            // CAN-10162 R5: what the chosen mode keeps from running alone.
            <DesktopBotModeImpact
              botId={botId}
              mode={state.view?.effective.mode ?? null}
              onOpenSchedule={(id): void => {
                setOpen(false);
                openBotModeImpactSchedule(id);
              }}
            />
          }
        />
      ) : null}
    </>
  );
}
