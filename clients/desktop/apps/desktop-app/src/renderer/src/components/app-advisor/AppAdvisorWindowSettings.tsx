import { useState, type JSX } from 'react';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { AppAdvisorSettingsModal } from '@/components/app-advisor/AppAdvisorSettingsModal';
import { DesktopBotSettingsModal } from '@/components/bots/DesktopBotSettingsModal';
import { useActiveCustomBot } from '@/components/bots/useBotWorkspace';
import { DesktopSlackConnectionSlotProvider } from './DesktopSlackConnectionSlot';

/**
 * The Bot page's settings: those of the Bot a request named (`botId`, which
 * main admitted), or of the Bot this renderer shows when it named none: a
 * custom Bot's own (BOTS-26) or the default Bot's (the Orchestrator's).
 * Opening them never changes the Bot the page shows (CAN-7405). The shown
 * Bot comes from this renderer's own route: the main window's record of the
 * shown Bot never reaches this renderer. Inside the window's Bot registry
 * read, which the custom Bot's settings edit.
 */
export function AppAdvisorWindowSettings({
  botId,
  onClose,
}: {
  readonly botId?: BotId;
  readonly onClose: () => void;
}): JSX.Element {
  const shown = useActiveCustomBot()?.botId ?? null;
  // The Bot shown when the settings opened: deleting it must close its
  // settings, not swap in the default Bot's.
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
          botId={customBotId}
          onClose={onClose}
          onDeleted={onClose}
        />
      )}
    </DesktopSlackConnectionSlotProvider>
  );
}
