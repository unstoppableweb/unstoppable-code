import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import {
  createPeerIdentityServices,
  daemonRequirement,
  hostPlatformOperatingSystem,
  PEER_IDENTITY_FILE,
  peerCaptureFor,
  type OwnedChildLaunch,
  type OwnedChildServices,
  type PeerIdentityServices,
} from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  authenticateMigrationDestination,
  encodeMigrationFrame,
  parseMigrationCoreFrame,
  MIGRATION_RELEASE_FLAVORS,
  REMOTE_CONTROL_DEVICE_KEY_SLOT,
  type MigrationDaemonExpectation,
  type MigrationWireFrame,
} from '@canopy/core-runtime/node/vault';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';
import { getBundledBinDir } from '@canopy/desktop-shared/pipelines/config-paths';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import {
  migrationChannelDuplex,
  type MigrationByteChannel,
} from '@canopy/core-transport/node/migration-channel';
import {
  migrationChannelVersion,
  openMigrationChannel,
} from '@canopy/core-transport/node/migration-records';
import { createCanopyClient } from '@canopy/core-client';
import type {
  CanopyDaemonMigrationLaunch,
  CanopyOwnedDaemonChild,
} from '@canopy/core-client/node';
import { CORE_MIGRATION_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { daemonName } from '@canopy/protocol/brand';

declare const __CANOPY_SIGNING_TEAM_ID__: string | undefined;

export const ELECTRON_MIGRATION_ROLE = Object.freeze({
  enabled: false,
  reason: 'device-key-copy-paused',
} as const);

function compiledFlavor(): string {
  try {
    return compiledBuildIdentity(BRAND.id).build;
  } catch {
    return '';
  }
}

const SEAL_READ_TIMEOUT_MS = 10_000;

function readSealedOffThread(
  nativePath: string,
  bundle: string,
  requirement: { readonly team: string; readonly identifier: string },
): Promise<unknown> {
  return new Promise((resolve) => {
    const worker = new Worker(join(__dirname, 'daemon-seal-worker.js'), {
      workerData: { nativePath, bundle, ...requirement },
    });
    const timer = setTimeout(() => {
      resolve(undefined);
      void worker.terminate().catch(() => undefined);
    }, SEAL_READ_TIMEOUT_MS);
    const settle = (answer: unknown): void => {
      clearTimeout(timer);
      resolve(answer);
    };
    worker.once('message', settle);
    worker.once('error', () => settle(undefined));
    worker.once('exit', () => settle(undefined));
  });
}

async function realPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

export type PackagedDaemonMigrationOutcome =
  | {
      readonly outcome:
        | 'role-off'
        | 'flavor'
        | 'platform'
        | 'unpackaged'
        | 'no-team'
        | 'bundle-layout'
        | 'bin-override'
        | 'seal-no-answer'
        | 'ready';
    }
  | {
      readonly outcome: 'seal-refused';
      readonly reason: 'seal' | 'requirement' | 'unavailable' | 'unknown';
      readonly status?: number;
    };

const SEAL_REFUSALS = ['seal', 'requirement', 'unavailable'] as const;

function sealRefusal(
  read: object,
): Extract<PackagedDaemonMigrationOutcome, { outcome: 'seal-refused' }> {
  const reason: unknown = 'reason' in read ? read.reason : undefined;
  const status: unknown = 'status' in read ? read.status : undefined;
  return {
    outcome: 'seal-refused',
    reason: SEAL_REFUSALS.find((each) => each === reason) ?? 'unknown',
    ...(typeof status === 'number' &&
      Number.isSafeInteger(status) &&
      status !== 0 && { status }),
  };
}

export interface ElectronMigrationDaemonFacts {
  readonly peerIdentity: PeerIdentityServices;
  readonly expected: MigrationDaemonExpectation;
}

export async function packagedDaemonMigration({
  role = ELECTRON_MIGRATION_ROLE,
  probe = false,
  teamId = typeof __CANOPY_SIGNING_TEAM_ID__ === 'string'
    ? __CANOPY_SIGNING_TEAM_ID__
    : '',
  flavor = compiledFlavor(),
  readSealed = readSealedOffThread,
  report,
}: {
  readonly role?: { readonly enabled: boolean };
  readonly probe?: boolean;
  readonly teamId?: string;
  readonly flavor?: string;
  readonly readSealed?: typeof readSealedOffThread;
  readonly report?: (outcome: PackagedDaemonMigrationOutcome) => void;
} = {}): Promise<ElectronMigrationDaemonFacts | undefined> {
  const none = (outcome: PackagedDaemonMigrationOutcome): undefined => {
    report?.(outcome);
    return undefined;
  };
  if (!role.enabled && !probe) return none({ outcome: 'role-off' });
  if (!MIGRATION_RELEASE_FLAVORS.includes(flavor))
    return none({ outcome: 'flavor' });
  if (hostPlatformOperatingSystem() !== 'darwin')
    return none({ outcome: 'platform' });
  if (!app.isPackaged) return none({ outcome: 'unpackaged' });
  if (teamId === '') return none({ outcome: 'no-team' });
  const resources = process.resourcesPath;
  const bundle = dirname(dirname(resources));
  if (
    !bundle.endsWith('.app') ||
    join(bundle, 'Contents', 'Resources') !== resources
  )
    return none({ outcome: 'bundle-layout' });
  const bin = await realPath(join(resources, 'bin'));
  if (bin === undefined || (await realPath(getBundledBinDir())) !== bin)
    return none({ outcome: 'bin-override' });
  const identifier = daemonName(BRAND);
  const nativePath = join(resources, 'bin', PEER_IDENTITY_FILE);
  let read: unknown;
  try {
    read = await readSealed(nativePath, bundle, { team: teamId, identifier });
  } catch {
    return none({ outcome: 'seal-no-answer' });
  }
  if (typeof read !== 'object' || read === null)
    return none({ outcome: 'seal-no-answer' });
  if (
    !('ok' in read) ||
    read.ok !== true ||
    !('cdhash' in read) ||
    typeof read.cdhash !== 'string'
  )
    return none(sealRefusal(read));
  if (probe) return none({ outcome: 'ready' });
  report?.({ outcome: 'ready' });
  return {
    peerIdentity: createPeerIdentityServices({ os: 'darwin', nativePath }),
    expected: {
      teamId,
      identifier,
      binding: { kind: 'cdhash', cdhash: read.cdhash },
    },
  };
}

export type MigrationProbeReport = PackagedDaemonMigrationOutcome & {
  readonly flavor: string;
  readonly appVersion: string;
};

export async function probeRoleOffMigration({
  appVersion,
  probed,
  recordProbed,
  report,
  role = ELECTRON_MIGRATION_ROLE,
  flavor = compiledFlavor(),
  facts = packagedDaemonMigration,
}: {
  readonly appVersion: string;
  readonly probed: (appVersion: string) => Promise<boolean>;
  readonly recordProbed: (appVersion: string) => Promise<void>;
  readonly report: (
    found: MigrationProbeReport | { readonly failed: 'probe' },
  ) => Promise<boolean>;
  readonly role?: { readonly enabled: boolean };
  readonly flavor?: string;
  readonly facts?: typeof packagedDaemonMigration;
}): Promise<void> {
  try {
    if (role.enabled || !MIGRATION_RELEASE_FLAVORS.includes(flavor)) return;
    if (await probed(appVersion)) return;
    let found: PackagedDaemonMigrationOutcome | undefined;
    await facts({
      probe: true,
      flavor,
      report: (outcome) => {
        found = outcome;
      },
    });
    if (found === undefined) return;
    const written = await report({ ...found, flavor, appVersion });
    if (written && found.outcome !== 'seal-no-answer')
      await recordProbed(appVersion);
  } catch {
    await report({ failed: 'probe' }).catch(() => false);
  }
}

export interface ElectronMigrationDeviceKey {
  read(): Promise<Uint8Array | null>;
}

async function importDeviceKey(
  exchange: (frame: MigrationWireFrame) => Promise<readonly unknown[]>,
  deviceKey: ElectronMigrationDeviceKey,
  signal: AbortSignal,
): Promise<boolean> {
  let value: Uint8Array | null = null;
  let reading: Promise<Uint8Array | null> | undefined;
  try {
    reading = deviceKey.read();
    value = await Promise.race([
      reading,
      new Promise<never>((_, reject) => {
        signal.throwIfAborted();
        signal.addEventListener(
          'abort',
          () => reject(new Error('The device key read timed out.')),
          { once: true },
        );
      }),
    ]);
    const frames = await exchange(encodeMigrationFrame({ type: 'hello' }));
    if (!value) return false;
    const [offer] = frames.flatMap((raw) => {
      const parsed = parseMigrationCoreFrame(raw);
      return parsed.ok &&
        parsed.frame.type === 'offer' &&
        parsed.frame.slot === REMOTE_CONTROL_DEVICE_KEY_SLOT.id
        ? [parsed.frame]
        : [];
    });
    if (!offer) return false;
    const [answer] = await exchange(
      encodeMigrationFrame({
        type: 'import',
        sessionId: offer.sessionId,
        challenge: offer.challenge,
        operation: offer.operation,
        purpose: offer.purpose,
        value,
      }),
    );
    const result = parseMigrationCoreFrame(answer);
    return (
      result.ok &&
      result.frame.type === 'result' &&
      (result.frame.outcome === 'imported' || result.frame.outcome === 'exists')
    );
  } catch {
    return false;
  } finally {
    value?.fill(0);
    if (!value)
      void reading?.then(
        (late) => late?.fill(0),
        () => undefined,
      );
  }
}

export type ElectronMigrationLaunchOutcome =
  | { readonly stage: 'declined' | 'done'; readonly ms: number }
  | {
      readonly stage:
        | 'prelude'
        | 'peer'
        | 'authenticate'
        | 'handshake'
        | 'client'
        | 'aborted';
      readonly reason: string;
      readonly ms: number;
    };

export function createElectronMigrationLaunch(
  options:
    | { readonly enabled: false }
    | {
        readonly enabled: true;
        readonly children: OwnedChildServices;
        readonly diagnose?: (
          services: Pick<OwnedChildServices, 'spawn'>,
        ) => Pick<OwnedChildServices, 'spawn'>;
        readonly peerIdentity: PeerIdentityServices;
        readonly expected: MigrationDaemonExpectation;
        readonly deviceKey?: ElectronMigrationDeviceKey;
        readonly report?: (outcome: ElectronMigrationLaunchOutcome) => void;
        readonly os?: PlatformOperatingSystem;
      },
): CanopyDaemonMigrationLaunch | undefined {
  if (!options.enabled) return undefined;
  const required = daemonRequirement(
    {
      team: options.expected.teamId,
      identifier: options.expected.identifier,
      build: options.expected.binding,
    },
    true,
  );
  const { children, diagnose } = options;
  const version = migrationChannelVersion(
    options.os ?? hostPlatformOperatingSystem(),
  );
  const spawnWithChannel = async (
    request: Parameters<OwnedChildServices['spawn']>[0],
  ): Promise<OwnedChildLaunch> => {
    if (!diagnose) return children.spawnWithChannel(request);
    const held: { launch?: OwnedChildLaunch } = {};
    const child = await diagnose({
      spawn: async (diagnosed) => {
        held.launch = await children.spawnWithChannel(diagnosed);
        return held.launch.child;
      },
    }).spawn(request);
    if (!held.launch) throw new Error('Launcher channel missing.');
    return { child, channel: held.launch.channel };
  };
  let deviceKey = options.deviceKey;
  return {
    async spawn(request, auth, signal): Promise<CanopyOwnedDaemonChild> {
      signal.throwIfAborted();
      const { child, channel } = await spawnWithChannel(request);
      const started = performance.now();
      const ms = (): number => Math.round(performance.now() - started);
      let stage: Exclude<
        ElectronMigrationLaunchOutcome['stage'],
        'declined' | 'done' | 'aborted'
      > = 'prelude';
      let reason = 'error';
      let transport: MigrationByteChannel = channel;
      const close = (): void => transport.close();
      signal.addEventListener('abort', close, { once: true });
      try {
        signal.throwIfAborted();
        transport = await openMigrationChannel(
          channel,
          'launcher',
          () => {
            stage = 'peer';
            const captured = options.peerIdentity.captureDaemonEvidence(
              channel,
              required,
            );
            if (!captured.ok) {
              reason = captured.reason;
              return false;
            }
            stage = 'authenticate';
            const authenticated = authenticateMigrationDestination(
              peerCaptureFor(channel),
              { os: 'darwin', expected: options.expected },
            );
            if (!authenticated.authenticated) reason = authenticated.reason;
            return authenticated.authenticated;
          },
          signal,
          { version, auth },
        );
        stage = 'handshake';
        const duplex = migrationChannelDuplex(transport);
        const connection = await createCanopyFramedConnection(duplex, {
          role: 'client',
          auth,
          handshakeTimeoutMs: 2000,
        });
        stage = 'client';
        const client = await createCanopyClient({
          connection,
          definitions: {
            queries: {},
            instructions: CORE_MIGRATION_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          clientName: 'migration-launcher',
          clientVersion: '1',
        });
        if (deviceKey) {
          const exchangeSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(5000),
          ]);
          const held = await importDeviceKey(
            async (frame) =>
              (
                await client.instruction(
                  'core.vaultMigration.exchange',
                  { frame },
                  { signal: exchangeSignal },
                )
              ).frames,
            deviceKey,
            exchangeSignal,
          );
          if (held) deviceKey = undefined;
        }
        options.report?.({ stage: 'done', ms: ms() });
        void child.exited
          .then(
            () => client.close(),
            () => client.close(),
          )
          .catch(() => undefined);
        return {
          pid: child.pid,
          exited: child.exited,
          commit: (commitSignal): void => {
            child.commit(commitSignal);
            signal.removeEventListener('abort', close);
          },
          terminate: async (stopSignal): Promise<void> => {
            try {
              await client.close();
            } finally {
              close();
              await child.terminate(stopSignal);
              signal.removeEventListener('abort', close);
            }
          },
        };
      } catch (error) {
        close();
        signal.removeEventListener('abort', close);
        const declined =
          Reflect.get(Object(error), 'declined') === true && !signal.aborted;
        options.report?.(
          declined
            ? { stage: 'declined', ms: ms() }
            : signal.aborted
              ? { stage: 'aborted', reason: stage, ms: ms() }
              : { stage, reason, ms: ms() },
        );
        if (!signal.aborted)
          return {
            pid: child.pid,
            exited: child.exited,
            commit: (commitSignal): void => child.commit(commitSignal),
            terminate: (stopSignal): Promise<void> =>
              child.terminate(stopSignal),
          };
        await child.terminate(AbortSignal.timeout(2000)).catch(() => {
          throw Object.assign(new Error('Migration child cleanup failed.'), {
            code: 'unavailable',
          });
        });
        throw error;
      }
    },
  };
}
