import {
  isRemoteControlProviderUsageRefreshProvider,
  type RemoteControlProviderUsageProjection,
  type RemoteControlProviderUsageRefreshProvider,
} from '@canopy/protocol/remote-control/shell';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { selectDaemonProviderUsage } from '../agent-providers/daemon-provider-usage-route';
import {
  getProviderUsageDaemonRoute,
  getProviderUsageReader,
} from '../agent-providers/provider-usage-refresh';
import { registerIpcHandler } from './register';

/**
 * The curated provider quota projection for Remote Control controllers
 * (CAN-7433). `provider-usage:load` reads core-daemon's snapshot of it on
 * darwin, linux and win32 (CAN-9909); `provider-usage:refresh` stays an
 * Electron handler, since its provider reads need main's credentials. `observability:*` stays off the
 * browser list; these answer no audit rows, credentials or raw provider
 * responses.
 */

function hasOnlyKey(
  value: unknown,
  key: string,
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === key;
}

/** Exactly one `{ provider }` argument naming a refreshable provider. */
export function parseProviderUsageRefreshRequest(
  args: readonly unknown[],
): RemoteControlProviderUsageRefreshProvider {
  const [request] = args;
  if (
    args.length !== 1 ||
    !hasOnlyKey(request, 'provider') ||
    !isRemoteControlProviderUsageRefreshProvider(request.provider)
  )
    throw new Error('Invalid provider usage refresh request');
  return request.provider;
}

export function registerProviderUsageHandlers(): void {
  registerIpcHandler<unknown[], RemoteControlProviderUsageProjection>(
    IPC_CHANNELS.providerUsageLoad,
    async (_event, ...args) => {
      if (args.length !== 0)
        throw new Error('Provider usage load takes no arguments');
      // CAN-9909: answered by core-daemon from main's published snapshot,
      // refused typed when the daemon or a current snapshot is missing.
      return selectDaemonProviderUsage()
        ? getProviderUsageDaemonRoute().load()
        : getProviderUsageReader().load();
    },
  );
  registerIpcHandler<unknown[], RemoteControlProviderUsageProjection>(
    IPC_CHANNELS.providerUsageRefresh,
    async (_event, ...args) =>
      getProviderUsageReader().refresh(parseProviderUsageRefreshRequest(args)),
  );
}
