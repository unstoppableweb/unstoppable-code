import { useState, type JSX } from 'react';
import { BotModeHeaderButton, BotModeDialog } from '@canopy/ui-app/bots';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
  type DesktopBotModeState,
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
        <DesktopBotModeDialog
          botId={botId}
          botName={botName}
          state={state}
          onClose={(): void => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/**
 * The Bot mode dialog the chat header's badge opens, also opened by the
 * Mode tile of a Bot's empty chat (CAN-10615).
 */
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
        // CAN-10162 R5: what the chosen mode keeps from running alone.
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
