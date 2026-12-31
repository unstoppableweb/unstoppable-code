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

/**
 * The main window's root. The remote connection notice sits beside App, not
 * inside it: in a window that shows another computer, App's startup screens
 * wait on preferences that load over that connection, so a notice inside App
 * could never appear while the connection is down.
 */
export function MainWindowApp(): JSX.Element {
  return (
    <DesktopResourceContextProvider>
      <AgentSentSenderOpenerProvider opener={mainWindowSenderOpener}>
        <ClientBotIdentityDirectoryProvider>
          {/* Names the Bot in Bot chat alerts this window raises while the
              Orchestrator floats or docks here (CAN-8615). */}
          <BotChatNamesSync />
          {/* The window's one Bot registry read for the Bots section, the
              pinned rows and the Bots list (BOTS-08). */}
          <BotsSnapshotProvider>
            <App />
          </BotsSnapshotProvider>
        </ClientBotIdentityDirectoryProvider>
      </AgentSentSenderOpenerProvider>
      <RemoteAccessConnectionNotice />
      {/* A paired computer's preview tabs (CAN-8744), beside App, which gives
          up their width; renders nothing in this computer's own windows. */}
      <RemotePreviewDock />
    </DesktopResourceContextProvider>
  );
}
