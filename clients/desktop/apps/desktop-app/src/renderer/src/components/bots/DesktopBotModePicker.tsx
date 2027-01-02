import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { JSX, RefObject } from 'react';
import { BotModePicker } from '@canopy/ui-app/bots';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import {
  checkBotModeSchedules,
  useBotModeScheduleImpactFor,
} from '@/lib/bots/bot-mode-schedule-impact';
import { useBotDisplayName } from '@/lib/bots/useBotDisplayName';

interface DesktopBotModePickerProps {
  readonly projectId: string;
  readonly menuAlignRef: RefObject<HTMLElement | null>;
}

export function DesktopBotModePicker({
  projectId,
  menuAlignRef,
}: DesktopBotModePickerProps): JSX.Element | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const enabled = useDesktopBotModesEnabled();
  const botId = botIdForProjectId(projectId);
  if (
    !botsEnabled ||
    !enabled ||
    botId === null ||
    window.api.remoteControl.getContext().mode !== 'local'
  )
    return null;
  return (
    <DesktopBotModePickerBody
      key={botId}
      botId={botId}
      menuAlignRef={menuAlignRef}
    />
  );
}

function DesktopBotModePickerBody({
  botId,
  menuAlignRef,
}: {
  readonly botId: string;
  readonly menuAlignRef: RefObject<HTMLElement | null>;
}): JSX.Element {
  const state = useDesktopBotMode(botId, true);
  const botName = useBotDisplayName(botId);
  const scheduleImpact = useBotModeScheduleImpactFor(botId);
  return (
    <BotModePicker
      botName={botName}
      view={state.view}
      loadFailed={state.loadFailed}
      saving={state.saving}
      saveFailed={state.saveFailed}
      onRetry={state.retry}
      onChange={state.save}
      onDismissFailure={state.dismissFailure}
      scheduleImpact={scheduleImpact}
      onCheckSchedules={checkBotModeSchedules}
      menuAlignRef={menuAlignRef}
    />
  );
}
