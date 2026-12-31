import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  ACCOUNT_PROXY_DESKTOP_GRANT,
  type ACCOUNT_PROXY_DESKTOP_QUERY_DEFINITIONS,
  type ACCOUNT_PROXY_DESKTOP_INSTRUCTION_DEFINITIONS,
  type CanopySchemaOutput,
  type AccountProxyDesktopPinView,
  type AccountProxyPinState,
  type AccountProxyDesktopPinChange,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { AccountProxyRoutingStrategy } from '@canopy/protocol/preferences';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_ACCOUNT_PROXY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};
const owner = new AbortController();

async function run<T>(
  send: (client: ElectronDaemonClient, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (
    !DAEMON_ACCOUNT_PROXY_PLATFORMS[hostPlatformOperatingSystem()] ||
    getElectronDaemonHealth().isLatched()
  )
    throw new Error('Account proxy settings are unavailable.');
  const signal = AbortSignal.timeout(10000);
  const request = async (): Promise<T> => {
    const context = await getElectronDaemonFilesContext();
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
      throw new Error('core-daemon serves another data root.');
    signal.throwIfAborted();
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:account-proxy',
      authorityId: context.authorityId,
      interfaceKind: 'desktop',
      grants: [ACCOUNT_PROXY_DESKTOP_GRANT],
    };
    const { client } = await getElectronDaemonConnections().get(
      caller,
      owner.signal,
    );
    signal.throwIfAborted();
    return send(client, signal);
  };
  return new Promise<T>((resolve, reject) => {
    const abort = (): void =>
      reject(new Error('Account proxy settings timed out.'));
    signal.addEventListener('abort', abort, { once: true });
    void request()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
interface AccountFacts {
  authIndex: string;
  source: 'sign-in' | 'api-key' | null;
  hasFile: boolean;
}

// Project every argument explicitly. In particular a connection request from
// IPC includes a key, while this transport only knows whether one was supplied.
type Operations = typeof ACCOUNT_PROXY_DESKTOP_QUERY_DEFINITIONS &
  typeof ACCOUNT_PROXY_DESKTOP_INSTRUCTION_DEFINITIONS;
type Reply<N extends string> = Promise<
  CanopySchemaOutput<
    Operations[Extract<
      keyof Operations,
      `core.integration.accountProxy.desktop.${N}`
    >]['result']
  >
>;
export const daemonAccountProxy = {
  status: (refresh: boolean, refreshUsage: boolean): Reply<'status'> =>
    run((client, signal) =>
      client.query(
        'core.integration.accountProxy.desktop.status',
        { refresh, refreshUsage },
        { signal },
      ),
    ),
  connect: (url: string, hasKey: boolean): Reply<'connect'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.connect',
        { url, hasKey },
        { signal },
      ),
    ),
  disconnect: (rejected: boolean, fenced: boolean): Reply<'disconnect'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.disconnect',
        { rejected, fenced },
        { signal },
      ),
    ),
  setUpLocal: (supported: boolean): Reply<'setUpLocal'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.setUpLocal',
        { supported },
        { signal },
      ),
    ),
  controlLocal: (action: 'start' | 'stop' | 'restart'): Reply<'controlLocal'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.controlLocal',
        { action },
        { signal },
      ),
    ),
  removeAccount: (facts: AccountFacts): Reply<'removeAccount'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.removeAccount',
        facts,
        { signal },
      ),
    ),
  setAccountDisabled: (
    facts: AccountFacts,
    disabled: boolean,
  ): Reply<'setAccountDisabled'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.setAccountDisabled',
        { ...facts, disabled },
        { signal },
      ),
    ),
  setRoutingStrategy: (
    strategy: AccountProxyRoutingStrategy,
  ): Reply<'setRoutingStrategy'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.setRoutingStrategy',
        { strategy },
        { signal },
      ),
    ),
  loadPins: (): Reply<'pins.load'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.pins.load',
        {},
        { signal },
      ),
    ),
  savePins: (
    revision: string | null,
    state: AccountProxyPinState,
  ): Reply<'pins.save'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.pins.save',
        { revision, state },
        { signal },
      ),
    ),
  chatPin: (params: AccountProxyDesktopPinView): Reply<'chatPin'> =>
    run((client, signal) =>
      client.query('core.integration.accountProxy.desktop.chatPin', params, {
        signal,
      }),
    ),
  setChatPin: (params: AccountProxyDesktopPinChange): Reply<'setChatPin'> =>
    run((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.desktop.setChatPin',
        params,
        { signal },
      ),
    ),
};
