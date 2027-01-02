import { useEffect } from 'react';
import { useBotIdentityDirectory } from '@canopy/ui-shared';
import { setWindowBotIdentityDirectory } from '@/stores/chat/bot-chat-names';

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
