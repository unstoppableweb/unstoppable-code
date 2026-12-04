import { join } from 'node:path';

import type { PlatformOperatingSystem } from '../../platform/platform-services';

/** The ledger under a data root, as Electron main's path helper resolves it. */
export function operationLedgerPath(dataRoot: string): string {
  return join(dataRoot, 'operations', 'operation-ledger.sqlite');
}

/**
 * Where the daemon holds the operation ledger once its row names the daemon
 * (CAN-6986 L5). Windows spawns have no owner session yet (CAN-5771 D19), so
 * Electron main keeps the ledger there.
 */
export const DAEMON_OPERATION_LEDGER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: false };
