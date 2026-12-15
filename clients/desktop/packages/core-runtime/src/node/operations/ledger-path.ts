import { join } from 'node:path';

import type { PlatformOperatingSystem } from '../../platform/platform-services';

/** The ledger under a data root, as Electron main's path helper resolves it. */
export function operationLedgerPath(dataRoot: string): string {
  return join(dataRoot, 'operations', 'operation-ledger.sqlite');
}

/**
 * Where the daemon holds the operation ledger once its row names the daemon
 * (CAN-6986 L5). Every platform: Windows spawns get an owner session
 * (CAN-5771 D19), and a reopened desktop takes over a daemon whose owner died
 * over the named pipe (CAN-6986 PR5), so Electron main reaches the ledger
 * there as it does on macOS and Linux.
 */
export const DAEMON_OPERATION_LEDGER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };
