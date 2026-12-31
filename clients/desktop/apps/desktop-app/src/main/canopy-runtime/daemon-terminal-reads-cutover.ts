import {
  createTerminalDaemonRoute,
  type TerminalDaemonRoute,
} from '../terminal/daemon-terminal-route';
import {
  registerDaemonDomainCutover,
  DAEMON_DOMAIN_IDS,
} from './electron-daemon-runtime-client';

registerDaemonDomainCutover<TerminalDaemonRoute>(
  DAEMON_DOMAIN_IDS.terminal,
  createTerminalDaemonRoute,
);

export type { TerminalDaemonRoute };
