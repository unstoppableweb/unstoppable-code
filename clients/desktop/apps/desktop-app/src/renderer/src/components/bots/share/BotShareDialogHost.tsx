import { type JSX, useCallback, useEffect } from 'react';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { useBotShareDialogStore } from '@/stores/botShareDialogStore';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';
import { ShareBotDialog } from './ShareBotDialog';

/**
 * Renders the Share dialog for the Bot `useBotShareDialogStore` names
 * (CAN-9525). Mounted with the Bots sidebar section, so only while Bots is
 * on in Labs. The default Bot, or a Bot no longer listed, never opens it.
 */
export function BotShareDialogHost(): JSX.Element | null {
  const botId = useBotShareDialogStore((state) => state.botId);
  const close = useBotShareDialogStore((state) => state.close);
  const snapshot = useSharedBotsSnapshot();
  useEffect(() => useBotShareDialogStore.getState().registerHost(), []);
  const onOpenAccountSettings = useCallback((): void => {
    close();
    openCloudAccountSettings();
  }, [close]);
  if (botId === null || botId === APP_ADVISOR_BOT_ID) return null;
  const bot =
    snapshot.status === 'ready'
      ? snapshot.bots.find(
          (row) =>
            row.botId === botId &&
            row.kind === 'custom' &&
            row.archive === undefined,
        )
      : undefined;
  if (bot === undefined) return null;
  return (
    <ShareBotDialog
      key={bot.botId}
      botId={bot.botId}
      botName={bot.name}
      onClose={close}
      onOpenAccountSettings={onOpenAccountSettings}
    />
  );
}
