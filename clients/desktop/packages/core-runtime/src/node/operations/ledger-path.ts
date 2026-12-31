import { join } from 'node:path';

import type { PlatformOperatingSystem } from '../../platform/platform-services';

export function operationLedgerPath(dataRoot: string): string {
  return join(dataRoot, 'operations', 'operation-ledger.sqlite');
}

export const DAEMON_OPERATION_LEDGER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };
