import { Buffer } from 'node:buffer';
import type { CoreRemoteControlHostDevice } from '@canopy/protocol/canopy-core';
import type { DeviceRelayTokenResponse } from '@canopy/protocol/device-relay';
import type {
  RemoteFilesOnlyFeature,
  RemoteSessionEndReason,
} from '@canopy/protocol/remote-control';
import {
  RemoteSessionManager,
  type DeviceIdentity,
  type RpcPeer,
  type SecureSession,
} from '@canopy/remote-session';
import type { CanopyObligationRegistry } from '../../daemon/leases';
import type { RemoteControlRelayStatus } from '../module';
import type { HostClocks } from '../session-clock';
import type { RemoteControlHostState } from '../state';
import { admitRelayHandshake } from './authorize';
import { relayAccountLost } from './cloud-account';
import { RelayControlSession, type RelayDevices } from './control-session';
import type { RelayHostInfo } from './hello';
import {
  openRelayHostKey,
  type RelayHostKey,
  type RelayHostSigner,
} from './identity';
import { serveRelayPairing } from './pairing-session';
import {
  RelayTokenRefusedError,
  type RemoteControlRelayAccountBinding,
  type RemoteControlRelayConnection,
  type RemoteControlRelayConnector,
} from './relay-port';

const TOKEN_CHECK_MS = 5 * 60_000;
const APP_CHECK_MS = 10_000;

export {
  createRelayCloudAccount,
  type RelayCloudAccountSource,
} from './cloud-account';
export { webSocketRelayConnector } from './connector';
export { readFilesOnlyProjects } from './files-only';
export {
  openRelayHostKey,
  type RelayHostKey,
  type RelayHostSigner,
} from './identity';
export type { RelayHostInfo } from './hello';
export type {
  RemoteControlRelayAccount,
  RemoteControlRelayAccountBinding,
  RemoteControlRelayConnection,
  RemoteControlRelayConnector,
  RemoteControlRelayDevice,
} from './relay-port';

export interface RemoteControlRelayHost {
  start(): Promise<void>;
  close(): void;
  status(): RemoteControlRelayStatus;
  obligationsBound(): void;
}

export interface RemoteControlRelayChecks {
  readonly tokenCheckMs?: number;
  readonly appCheckMs?: number;
}

interface SessionHold {
  release: (() => void) | null;
  closed: boolean;
}

export interface RemoteControlRelayHostOptions<
  Read extends string,
  Instruction extends string = never,
  Stream extends string = never,
> {
  readonly state: RemoteControlHostState;
  readonly remoteDevices: RelayDevices<Read, Instruction, Stream>;
  readonly served: readonly Read[];
  readonly instructions?: readonly Instruction[];
  readonly streams?: readonly Stream[];
  readonly connector: RemoteControlRelayConnector;
  readonly accountBinding: RemoteControlRelayAccountBinding;
  readonly onRevocationFailed?: (outcome: string) => void;
  readonly desktopHostPresent: () => Promise<boolean>;
  readonly checks?: RemoteControlRelayChecks;
  readonly onRelayProblem: (reason: string) => void;
  readonly hostInfo: RelayHostInfo;
  readonly onHostInfoChanged?: (listener: () => void) => () => void;
  readonly projects: (
    workspaceIds: readonly string[],
  ) => Promise<RemoteFilesOnlyFeature['projects']>;
  readonly clocks?: HostClocks;
  readonly signer?: RelayHostSigner;
  readonly obligations?: {
    readonly current?: Pick<CanopyObligationRegistry, 'hold'>;
  };
}

interface Run<
  Read extends string,
  Instruction extends string = never,
  Stream extends string = never,
> {
  readonly hostPublicKey: string;
  readonly accountId: string;
  readonly key: RelayHostKey;
  readonly connection: RemoteControlRelayConnection;
  readonly mintToken: () => Promise<DeviceRelayTokenResponse>;
  readonly manager: RemoteSessionManager;
  readonly controls: Set<RelayControlSession<Read, Instruction, Stream>>;
  readonly pairings: Set<RpcPeer>;
  stopped: Promise<void> | null;
  finish: (() => void) | null;
}

const canonical = (publicKey: string): string =>
  Buffer.from(publicKey, 'base64url').toString('base64url');

export function createRemoteControlRelayHost<
  Read extends string,
  Instruction extends string = never,
  Stream extends string = never,
>(
  options: RemoteControlRelayHostOptions<Read, Instruction, Stream>,
): RemoteControlRelayHost {
  const { state, connector, accountBinding } = options;
  const signer = options.signer ?? openRelayHostKey;
  let current: Run<Read, Instruction, Stream> | null = null;
  let stopping: Promise<void> = Promise.resolve();
  let wanted = false;
  let yielded = false;
  let started = false;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  let changes = 0;
  let lastAccountId: string | null = null;
  const unsubscribe: (() => void)[] = [];
  const retiring = new Set<Run<Read, Instruction, Stream>>();
  const holds = new Set<SessionHold>();
  const problems = new Set<string>();
  const onProblem = (reason: string | null, run = current): void => {
    if (reason === null) problems.clear();
    else if (!closed && run === current && !problems.has(reason)) {
      problems.add(reason);
      options.onRelayProblem(reason);
    }
  };
  const holdObligation = (): (() => void) | null =>
    options.obligations?.current?.hold('remote control session') ?? null;
  const endHold = (hold: SessionHold): void => {
    hold.closed = true;
    holds.delete(hold);
    hold.release?.();
    hold.release = null;
  };

  const live = (run: Run<Read, Instruction, Stream>): boolean =>
    !closed && run.stopped === null;
  const holdsAccount = async (
    run: Run<Read, Instruction, Stream>,
  ): Promise<boolean> =>
    live(run) &&
    (await accountBinding.confirm())?.accountId === run.accountId &&
    live(run);

  const revokeAtRelay = async (
    removed: readonly string[],
    accountId: string | undefined,
  ): Promise<void> => {
    const file = await state.store.read().catch(() => null);
    for (const deviceId of removed) {
      if (file?.devices.some((device) => device.deviceId === deviceId))
        continue;
      if (accountId === undefined) options.onRevocationFailed?.('no_account');
      else await accountBinding.revokeDevice({ deviceId, accountId });
    }
  };

  const pairedDevice = async (
    deviceId: string,
    publicKey: string,
  ): Promise<CoreRemoteControlHostDevice | undefined> => {
    const file = await state.store.read().catch(() => null);
    return file?.enabled
      ? file.devices.find(
          (device) =>
            device.deviceId === deviceId &&
            canonical(device.publicKey) === canonical(publicKey),
        )
      : undefined;
  };

  const retire = (
    run: Run<Read, Instruction, Stream>,
    reason: RemoteSessionEndReason | null,
  ): Promise<void> => {
    if (run.stopped !== null) return run.stopped;
    if (current === run) current = null;
    const endings = Array.from(run.controls, (control) => control.end(reason));
    for (const pairing of Array.from(run.pairings)) pairing.close('closed');
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      retiring.delete(run);
      run.manager.dispose();
      run.connection.stop();
      run.key.drop();
    };
    run.finish = finish;
    if (reason === null) {
      finish();
      run.stopped = Promise.resolve();
    } else {
      retiring.add(run);
      run.stopped = Promise.all(endings).then(finish);
    }
    stopping = run.stopped;
    return run.stopped;
  };

  const accept = (
    run: Run<Read, Instruction, Stream>,
    session: SecureSession,
  ): void => {
    if (run.stopped !== null) {
      session.close('closed');
      return;
    }
    if (session.purpose === 'pair') {
      const pairing = serveRelayPairing(session, {
        state,
        hostInfo: options.hostInfo,
        hostPublicKey: run.hostPublicKey,
        serving: () => live(run) && accountBinding.settled(),
        regranted: (deviceId) => {
          for (const control of Array.from(run.controls))
            if (control.deviceId === deviceId) void control.end(null);
        },
        hold: () => {
          const hold: SessionHold = {
            release: holdObligation(),
            closed: false,
          };
          holds.add(hold);
          return (): void => endHold(hold);
        },
      });
      run.pairings.add(pairing);
      pairing.onClose(() => run.pairings.delete(pairing));
      return;
    }
    const hold: SessionHold = { release: holdObligation(), closed: false };
    const control: RelayControlSession<Read, Instruction, Stream> =
      new RelayControlSession(
        session,
        {
          devices: options.remoteDevices,
          served: options.served,
          ...(options.instructions && { instructions: options.instructions }),
          ...(options.streams && { streams: options.streams }),
          hostInfo: options.hostInfo,
          projects: async (device) =>
            options.projects(
              (await pairedDevice(device.deviceId, device.publicKey))
                ?.workspaceIds ?? [],
            ),
          unpaired: async (device) => {
            const file = await state.store.read().catch(() => null);
            return (
              file !== null &&
              !file.devices.some(
                (row) =>
                  row.deviceId === device.deviceId &&
                  canonical(row.publicKey) === canonical(device.publicKey),
              )
            );
          },
          serving: () => holdsAccount(run),
          ...(options.clocks && { clocks: options.clocks }),
        },
        () => {
          run.controls.delete(control);
          endHold(hold);
        },
      );
    if (!hold.closed) holds.add(hold);
    run.controls.add(control);
  };

  const connect = (
    host: { readonly deviceId: string; readonly publicKey: string },
    accountId: string,
    key: RelayHostKey,
    connection: RemoteControlRelayConnection,
    mintToken: () => Promise<DeviceRelayTokenResponse>,
  ): Run<Read, Instruction, Stream> => {
    const manager = new RemoteSessionManager({
      transport: connection.transport,
      identity: (): DeviceIdentity => key.identity(),
      authorize: async (request): Promise<boolean> =>
        (await holdsAccount(run)) &&
        admitRelayHandshake(request, {
          serving: () => live(run),
          peerKind: (deviceId) => connection.getPeer(deviceId)?.kind ?? null,
          pairingPending: () => state.livePairing() !== null,
          paired: async (deviceId, publicKey) =>
            (await pairedDevice(deviceId, publicKey)) !== undefined,
        }),
      onIncomingSession: (session): void => accept(run, session),
    });
    const run: Run<Read, Instruction, Stream> = {
      hostPublicKey: host.publicKey,
      accountId,
      key,
      connection,
      mintToken,
      manager,
      controls: new Set(),
      pairings: new Set(),
      stopped: null,
      finish: null,
    };
    return run;
  };

  const step = async (): Promise<void> => {
    if (closed) return;
    const seen = changes;
    const file = await state.store.read().catch(() => null);
    const appPresent = await options.desktopHostPresent();
    if (closed) return;
    if (!file && !appPresent) onProblem("The device list can't be read.");
    const host = file?.enabled ? file.host : null;
    const account = accountBinding.current();
    wanted = file === null || host !== null;
    yielded = appPresent;
    const run = current;
    if (
      run !== null &&
      (appPresent ||
        host?.publicKey !== run.hostPublicKey ||
        account?.accountId !== run.accountId)
    )
      await retire(run, 'disconnected');
    await stopping;
    if (!account && host && !appPresent) onProblem(accountBinding.problem());
    if (closed || current !== null || host === null || account === null) return;
    if (appPresent) return;
    let key: RelayHostKey;
    try {
      key = await signer(state.key, host);
    } catch {
      if (changes === seen) onProblem("This computer's key can't be opened.");
      return;
    }
    if (closed || changes !== seen) {
      key.drop();
      return;
    }
    let opened: Run<Read, Instruction, Stream> | null = null;
    const { accountId } = account;
    const mintToken = async (): Promise<DeviceRelayTokenResponse> => {
      if (opened === null || !live(opened)) throw relayAccountLost();
      if (await options.desktopHostPresent()) {
        void retire(opened, 'disconnected');
        reconcile();
        throw new Error('The desktop app serves this computer.');
      }
      try {
        const token = await accountBinding.mintToken({
          deviceId: host.deviceId,
          accountId,
        });
        if (!live(opened)) throw relayAccountLost();
        return token;
      } catch (error) {
        if (error instanceof RelayTokenRefusedError && live(opened)) {
          onProblem(error.message);
          void retire(opened, 'disconnected');
        }
        throw error;
      }
    };
    const connection = connector.connect({
      host: { deviceId: host.deviceId, publicKey: host.publicKey },
      hostInfo: options.hostInfo,
      account: { accountId },
      mintToken,
      onProblem: (reason): void => onProblem(reason, opened),
    });
    opened = connect(host, accountId, key, connection, mintToken);
    current = opened;
    connection.start();
  };

  const reconcile = (): void => {
    chain = chain.then(step).catch(() => onProblem('Opening it failed.'));
  };

  const checkApp = async (): Promise<void> => {
    if (wanted && (await options.desktopHostPresent()) !== yielded) reconcile();
  };
  const checkToken = async (): Promise<void> => {
    const run = current;
    if (run === null && wanted && !yielded) reconcile();
    if (run === null) return;
    if (!run.connection.connected()) {
      run.connection.start();
      return;
    }
    try {
      await run.mintToken().then(() => onProblem(null));
    } catch (error) {
      onProblem(error instanceof Error ? error.message : 'failed', run);
    }
  };
  const every = (ms: number, check: () => Promise<void>): (() => void) => {
    const timer = setInterval(() => void check(), ms);
    timer.unref();
    return () => clearInterval(timer);
  };

  return {
    start: () => {
      if (started || closed) return chain;
      started = true;
      lastAccountId = accountBinding.current()?.accountId ?? null;
      unsubscribe.push(
        every(options.checks?.appCheckMs ?? APP_CHECK_MS, checkApp),
        every(options.checks?.tokenCheckMs ?? TOKEN_CHECK_MS, checkToken),
        state.onDevicesChanged(({ removed, disabled }) => {
          for (const control of Array.from(current?.controls ?? [])) {
            if (removed.includes(control.deviceId)) void control.end('revoked');
            else if (disabled) void control.end(null);
          }
          if (removed.length > 0)
            void revokeAtRelay(removed, accountBinding.current()?.accountId);
        }),
        state.onHostChanged(({ enabled, hostPublicKey }) => {
          changes += 1;
          const run = current;
          if (run !== null && (!enabled || hostPublicKey !== run.hostPublicKey))
            void retire(run, 'disconnected');
          reconcile();
        }),
        ...(options.onHostInfoChanged
          ? [options.onHostInfoChanged(() => current?.connection.announce?.())]
          : []),
        accountBinding.onChange(() => {
          changes += 1;
          const accountId = accountBinding.current()?.accountId ?? null;
          if (accountId !== lastAccountId) {
            const previous = lastAccountId;
            lastAccountId = accountId;
            if (previous !== null) state.endPairing();
          }
          const run = current;
          if (
            run !== null &&
            accountBinding.current()?.accountId !== run.accountId
          )
            void retire(run, 'disconnected');
          reconcile();
        }),
      );
      reconcile();
      return chain;
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const stop of unsubscribe.splice(0)) stop();
      if (current !== null) void retire(current, null);
      for (const run of Array.from(retiring)) run.finish?.();
    },
    obligationsBound: () => {
      if (closed) return;
      for (const hold of Array.from(holds))
        if (hold.release === null && !hold.closed)
          hold.release = holdObligation();
    },
    status: () => {
      if (closed || !wanted) return 'off';
      if (yielded) return 'desktop_app';
      return current?.connection.connected() ? 'connected' : 'unavailable';
    },
  };
}
