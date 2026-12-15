/**
 * Lane 7 slice 1 (CAN-9913): registers the terminal domain in the Lane 7
 * seam. The gate is DAEMON_TERMINAL_PLATFORMS — the same map the terminal
 * service used inline before this seam existed. Importing this module
 * activates the registration as a side-effect.
 *
 * Keep this file's scope narrow: selection gate + gateway construction only.
 */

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
