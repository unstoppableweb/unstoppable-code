import type { RuntimeModule } from '@canopy/core-runtime';
import { createAccountProxyDesktopModule } from '@canopy/core-runtime/node/account-proxy/desktop';
import type { DaemonConfigReadService } from './config-reads';

export { ACCOUNT_PROXY_DESKTOP_GRANT } from '@canopy/protocol/canopy-core';

/** Bind to this graph's canonical authority, including the split-worker graph. */
export function createDaemonAccountProxyDesktop(
  config: DaemonConfigReadService,
  root: string,
  platform: string,
): RuntimeModule {
  return createAccountProxyDesktopModule(
    async () => {
      const read = await config.readTyped();
      return read.authority === 'unreadable' ? undefined : read.preferences;
    },
    { root, platform },
  );
}
