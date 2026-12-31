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
  createRemoteControlComputerName,
  createRemoteControlComputerNameStore,
  createRemoteControlHostKey,
  createRemoteControlHostModule,
  createRemoteControlHostState,
  createRemoteControlHostStore,
  remoteControlDesktopKeyPresent,
  remoteControlHostListSupported,
  remoteDeviceProjects,
  type RemoteControlComputerName,
  type RemoteControlHostKey,
  type RemoteControlHostKeyOptions,
  type RemoteControlHostState,
  type RemoteControlHostStore,
  type RemoteControlRelayStatus,
} from '@canopy/core-runtime/node/remote-control-host';
import type {
  RemoteControlRelayChecks,
  RemoteControlRelayHost,
  RelayCloudAccountSource,
} from '@canopy/core-runtime/node/remote-control-host/relay-session';
import type { DaemonEgressPolicy } from './egress-policy';
import { brandEnvPrefixesFor } from './hook-runs';
import {
  REMOTE_DEVICE_INSTRUCTIONS,
  REMOTE_DEVICE_READS,
  REMOTE_DEVICE_STREAMS,
  createDaemonRemoteDevices,
  type DaemonRemoteDevices,
} from './remote-device-admission';
import type { RemoteDeviceFileReadSource } from './remote-device-file-read';

export function remoteControlHostLeaseCurrent(leases: {
  readonly current?: Pick<CanopyLeaseRegistry, 'holder'>;
}): (leaseId: string) => boolean {
  return (leaseId) => (leases.current?.holder(leaseId) ?? null) !== null;
}

export { remoteDeviceProjects };

export interface DaemonRemoteControlHost {
  readonly module: RuntimeModule;
  readonly remoteDevices: DaemonRemoteDevices;
  readonly state: RemoteControlHostState;
  readonly relay: RemoteControlRelayHost | null;
}

export function composeRemoteControlHost(options: {
  readonly store: RemoteControlHostStore;
  readonly key: RemoteControlHostKey;
  readonly computerName: RemoteControlComputerName;
  readonly obligations: {
    readonly current?: Pick<CanopyObligationRegistry, 'hold'>;
  };
  readonly desktopKeyPresent: () => Promise<boolean>;
  readonly listSupported: boolean;
  readonly leaseCurrent: (leaseId: string) => boolean;
  readonly fileRead: RemoteDeviceFileReadSource;
  readonly relayStatus?: () => RemoteControlRelayStatus;
}): Omit<DaemonRemoteControlHost, 'relay'> {
  const { store, key, obligations, fileRead, ...module } = options;
  const state = createRemoteControlHostState({ store, key, obligations });
  return {
    module: createRemoteControlHostModule({ state, ...module }),
    remoteDevices: createDaemonRemoteDevices({ state, fileRead }),
    state,
  };
}

export function remoteControlRelayEnabled(daemon: {
  readonly brandId: string;
  readonly lifetime?: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): boolean {
  const [prefix] = brandEnvPrefixesFor(daemon.brandId);
  return (
    daemon.lifetime === 'service' &&
    daemon.environment[`${prefix}_REMOTE_CONTROL_RELAY`] === 'on'
  );
}

const logRelayWarning =
  (message: string) =>
  (outcome: string): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', message: `[remote-control] ${message}`, outcome })}\n`,
    );
  };

const logRelayProblem = logRelayWarning('The relay connection has a problem');
const logRevocationFailed = logRelayWarning(
  "Couldn't revoke an unpaired device's relay access",
);

export async function createDaemonRemoteControlHost(
  options: {
    readonly dataRoot: string;
    readonly secureFiles: PlatformSecureFileServices;
    readonly os: PlatformServices['os'];
    readonly leases: {
      readonly current?: Pick<CanopyLeaseRegistry, 'holder'>;
    };
    readonly obligations: {
      readonly current?: Pick<CanopyObligationRegistry, 'hold'>;
    };
    readonly fileRead: RemoteDeviceFileReadSource;
    readonly egress: DaemonEgressPolicy;
    readonly appVersion: string;
    readonly relayEnabled: boolean;
    readonly relayChecks?: RemoteControlRelayChecks;
    readonly cloudAccount?: RelayCloudAccountSource;
  } & RemoteControlHostKeyOptions,
): Promise<DaemonRemoteControlHost> {
  const {
    dataRoot,
    secureFiles,
    os,
    leases,
    obligations,
    fileRead,
    egress,
    appVersion,
    relayEnabled,
    relayChecks,
    cloudAccount,
    ...key
  } = options;
  const relayAccount =
    relayEnabled && egress.profile === 'default' ? cloudAccount : undefined;
  if (relayEnabled && !relayAccount) logRelayProblem("It can't use Cloud.");
  const desktopKeyPresent = (): Promise<boolean> =>
    remoteControlDesktopKeyPresent(dataRoot);
  let relay: RemoteControlRelayHost | null = null;
  const files = { dataRoot, secureFiles, os };
  const computerName = createRemoteControlComputerName(
    createRemoteControlComputerNameStore(files),
  );
  const host = composeRemoteControlHost({
    store: createRemoteControlHostStore(files),
    computerName,
    key: createRemoteControlHostKey(key),
    obligations,
    desktopKeyPresent,
    listSupported: remoteControlHostListSupported(secureFiles),
    leaseCurrent: remoteControlHostLeaseCurrent(leases),
    fileRead,
    ...(relayAccount && {
      relayStatus: (): RemoteControlRelayStatus =>
        relay?.status() ?? 'unavailable',
    }),
  });
  if (relayAccount) {
    await computerName.read();
    const session =
      await import('@canopy/core-runtime/node/remote-control-host/relay-session');
    relay = session.createRemoteControlRelayHost({
      state: host.state,
      remoteDevices: host.remoteDevices,
      served: REMOTE_DEVICE_READS,
      instructions: REMOTE_DEVICE_INSTRUCTIONS,
      streams: REMOTE_DEVICE_STREAMS,
      connector: session.webSocketRelayConnector,
      accountBinding: session.createRelayCloudAccount({
        ...relayAccount,
        onRevocationFailed: logRevocationFailed,
      }),
      onRevocationFailed: logRevocationFailed,
      desktopHostPresent: desktopKeyPresent,
      ...(relayChecks && { checks: relayChecks }),
      onRelayProblem: logRelayProblem,
      hostInfo: {
        get name(): string {
          return computerName.shown();
        },
        platform: os,
        appVersion,
      },
      onHostInfoChanged: computerName.onChange,
      projects: (workspaceIds) =>
        session.readFilesOnlyProjects(dataRoot, workspaceIds),
      obligations,
    });
  }
  return { ...host, relay };
}
