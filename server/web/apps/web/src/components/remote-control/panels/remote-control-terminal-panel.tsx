'use client';
import dynamic from 'next/dynamic';
import type { RemoteControlTerminalPanelProps } from './remote-control-terminal-panel-client';
const RemoteControlTerminalPanel = dynamic<RemoteControlTerminalPanelProps>(
  () =>
    import('./remote-control-terminal-panel-client').then(
      (module) => module.RemoteControlTerminalPanelClient,
    ),
  { ssr: false },
);
export { RemoteControlTerminalPanel };
