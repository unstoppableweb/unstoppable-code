import type {
  PlatformSecureFileServices,
  PlatformServices,
  RuntimeModule,
} from '@canopy/core-runtime';
import type {
  CanopyLeaseRegistry,
  CanopyObligationRegistry,
} from '@canopy/core-runtime/node';
import {
  createRemoteControlHostKey,
  createRemoteControlHostModule,
  createRemoteControlHostState,
  createRemoteControlHostStore,
  remoteControlDesktopKeyPresent,
  remoteControlHostListSupported,
  type RemoteControlHostKeyOptions,
} from '@canopy/core-runtime/node/remote-control-host';

/**
 * Whether a lease is still current. The registry's holder() counts a lease
 * past its expiry as ended on the registry's own clock, even before its
 * eviction timer fires. Until the control plane serves, nothing is bound and
 * no lease is current.
 */
export function remoteControlHostLeaseCurrent(leases: {
  readonly current?: Pick<CanopyLeaseRegistry, 'holder'>;
}): (leaseId: string) => boolean {
  return (leaseId) => (leases.current?.holder(leaseId) ?? null) !== null;
}

/**
 * The daemon's Remote Control setup for a computer without the desktop app
 * (CAN-10761): the `remote_control_host` namespace under this data root and
 * the host key in this daemon's vault (`remote-control-host-key`). Only the
 * CLI reaches it (`core.remoteControl.host.setup`). No relay or session code
 * runs in the daemon: the #10322 (c) guard keeps it relay-free. A pending
 * pairing holds one of `obligations`, bound once the control plane serves.
 * `enable` refuses where the desktop app keeps its own key in this data root.
 */
export function createDaemonRemoteControlHostModule(
  options: {
    readonly dataRoot: string;
    readonly secureFiles: PlatformSecureFileServices;
    readonly os: PlatformServices['os'];
    /** The control plane's lease registry, bound once it serves. */
    readonly leases: {
      readonly current?: Pick<CanopyLeaseRegistry, 'holder'>;
    };
    readonly obligations: {
      readonly current?: Pick<CanopyObligationRegistry, 'hold'>;
    };
  } & RemoteControlHostKeyOptions,
): RuntimeModule {
  const { dataRoot, secureFiles, os, leases, obligations, ...key } = options;
  return createRemoteControlHostModule({
    state: createRemoteControlHostState({
      store: createRemoteControlHostStore({ dataRoot, secureFiles, os }),
      key: createRemoteControlHostKey(key),
      obligations,
    }),
    desktopKeyPresent: () => remoteControlDesktopKeyPresent(dataRoot),
    listSupported: remoteControlHostListSupported(secureFiles),
    leaseCurrent: remoteControlHostLeaseCurrent(leases),
  });
}
