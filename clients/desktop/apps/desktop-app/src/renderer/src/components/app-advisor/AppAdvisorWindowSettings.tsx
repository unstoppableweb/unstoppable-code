import { useState, type JSX } from 'react';
import type { BotSettingsFocus } from '@canopy/desktop-shared/types';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { AppAdvisorSettingsModal } from '@/components/app-advisor/AppAdvisorSettingsModal';
import { DesktopBotSettingsModal } from '@/components/bots/DesktopBotSettingsModal';
import { useActiveCustomBot } from '@/components/bots/useBotWorkspace';
import { DesktopSlackConnectionSlotProvider } from './DesktopSlackConnectionSlot';

export interface BotSettingsFocusRequest {
  readonly control: BotSettingsFocus;
  readonly request: number;
}

export function AppAdvisorWindowSettings({
  botId,
  focus,
  onClose,
}: {
  readonly botId?: BotId;
  readonly focus?: BotSettingsFocusRequest;
  readonly onClose: () => void;
}): JSX.Element {
  const shown = useActiveCustomBot()?.botId ?? null;
  const [shownWhenOpened] = useState(shown);
  const customBotId =
    botId === undefined
      ? shownWhenOpened
      : botId === APP_ADVISOR_BOT_ID
        ? null
        : botId;
  return (
    <DesktopSlackConnectionSlotProvider>
      {customBotId === null ? (
        <AppAdvisorSettingsModal onClose={onClose} />
      ) : (
        <DesktopBotSettingsModal
          key={customBotId}
          botId={customBotId}
          onClose={onClose}
          onDeleted={onClose}
          {...(focus === undefined ? {} : { focus })}
        />
      )}
    </DesktopSlackConnectionSlotProvider>
  );
}
