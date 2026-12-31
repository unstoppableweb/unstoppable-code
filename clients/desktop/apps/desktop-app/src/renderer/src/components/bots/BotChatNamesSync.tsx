import { useEffect } from 'react';
import { useBotIdentityDirectory } from '@canopy/ui-shared';
import { setWindowBotIdentityDirectory } from '@/stores/chat/bot-chat-names';

/**
 * Lets this window's Bot chat alerts name the Bot (CAN-8615). Mount once per
 * window inside its Bot identity directory provider; the main window needs
 * it too, because it raises the alerts while the Orchestrator floats or
 * docks there.
 */
export function BotChatNamesSync(): null {
  const directory = useBotIdentityDirectory();
  useEffect(() => {
    setWindowBotIdentityDirectory(directory);
    return (): void => {
      setWindowBotIdentityDirectory(null);
    };
  }, [directory]);
  return null;
}
