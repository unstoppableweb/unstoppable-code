import type { JSX } from 'react';
import { BotsSnapshotProvider } from '@canopy/app-state/bots';
import { ClientBotIdentityDirectoryProvider } from '@canopy/ui-app/bot-identity';
import { AgentSentSenderOpenerProvider } from '@canopy/ui-shared';
import App from './App';
import { BotChatNamesSync } from './components/bots/BotChatNamesSync';
import { DesktopResourceContextProvider } from './components/DesktopResourceContextProvider';
import { RemoteAccessConnectionNotice } from './components/remote-access/RemoteAccessConnectionNotice';
import { RemotePreviewDock } from './components/remote-control/RemotePreviewDock';
import { mainWindowSenderOpener } from './lib/agent-sent-sender-opener';

export function MainWindowApp(): JSX.Element {
  return (
    <DesktopResourceContextProvider>
      <AgentSentSenderOpenerProvider opener={mainWindowSenderOpener}>
        <ClientBotIdentityDirectoryProvider>
          <BotChatNamesSync />
          <BotsSnapshotProvider>
            <App />
          </BotsSnapshotProvider>
        </ClientBotIdentityDirectoryProvider>
      </AgentSentSenderOpenerProvider>
      <RemoteAccessConnectionNotice />
      <RemotePreviewDock />
    </DesktopResourceContextProvider>
  );
}
