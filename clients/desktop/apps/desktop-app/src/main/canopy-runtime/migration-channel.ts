import { dirname, join } from 'node:path';
import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import {
  createPeerIdentityServices,
  daemonRequirement,
  hostPlatformOperatingSystem,
  PEER_IDENTITY_FILE,
  peerCaptureFor,
  type OwnedChildServices,
  type PeerIdentityServices,
} from '@canopy/core-platform';
import {
  authenticateMigrationDestination,
  encodeMigrationFrame,
  parseMigrationCoreFrame,
  REMOTE_CONTROL_DEVICE_KEY_SLOT,
  type MigrationDaemonExpectation,
  type MigrationWireFrame,
} from '@canopy/core-runtime/node/vault';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import {
  migrationChannelDuplex,
  migrationFirstFrame,
  type MigrationByteChannel,
} from '@canopy/core-transport/node/migration-channel';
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
  reason: 'release-gate-and-v5-ports',
} as const);

/** What a migration launch authenticates the daemon by (CAN-9055). */
export interface ElectronMigrationDaemonFacts {
  readonly peerIdentity: PeerIdentityServices;
  readonly expected: MigrationDaemonExpectation;
}

/**
 * CAN-9055 B1, CAN-9921: the packaged macOS daemon's facts, read only from
 * the app bundle's fixed `Contents/Resources/bin/` (never env, settings or
 * getBundledBinDir()). The app's seal must vouch for the daemon: the whole
 * app strictly validates under the compiled team, its seal records the
 * daemon's content, and the daemon validates under the team and its own
 * name. Anything else, or no compiled team, yields none, so no migration.
 * Inert: only an enabled role reads, since the strict check hashes the app.
 */
export function packagedDaemonMigration({
  role = ELECTRON_MIGRATION_ROLE,
  teamId = typeof __CANOPY_SIGNING_TEAM_ID__ === 'string'
    ? __CANOPY_SIGNING_TEAM_ID__
    : '',
}: {
  readonly role?: { readonly enabled: boolean };
  readonly teamId?: string;
} = {}): ElectronMigrationDaemonFacts | undefined {
  if (
    !role.enabled ||
    hostPlatformOperatingSystem() !== 'darwin' ||
    !app.isPackaged ||
    teamId === ''
  )
    return undefined;
  const resources = process.resourcesPath;
  const bundle = dirname(dirname(resources));
  // Only an app's own Contents/Resources: its seal covers nothing else.
  if (
    !bundle.endsWith('.app') ||
    join(bundle, 'Contents', 'Resources') !== resources
  )
    return undefined;
  const identifier = daemonName(BRAND);
  const peerIdentity = createPeerIdentityServices({
    os: 'darwin',
    nativePath: join(resources, 'bin', PEER_IDENTITY_FILE),
  });
  let read: ReturnType<PeerIdentityServices['readSealedDaemonCdhash']>;
  try {
    read = peerIdentity.readSealedDaemonCdhash(bundle, {
      team: teamId,
      identifier,
    });
  } catch {
    return undefined;
  }
  if (!read.ok) return undefined;
  return {
    peerIdentity,
    expected: {
      teamId,
      identifier,
      binding: { kind: 'cdhash', cdhash: read.cdhash },
    },
  };
}

/**
 * The Remote Control device key as the launcher sends it to the daemon's copy
 * slot (CAN-8407). Compiled off with the launch role.
 */
export interface ElectronMigrationDeviceKey {
  /**
   * The saved key's PKCS#8 with its public record refreshed first, or null
   * without a saved key. Never creates a key. The caller zeroes the bytes.
   */
  read(): Promise<Uint8Array | null>;
}

/**
 * Hello, then the device key for its own offer only; other offers get no
 * frame. Never fails the launch: the next launch offers again. True only
 * when the daemon answers that it holds the key (imported or exists).
 */
async function importDeviceKey(
  exchange: (frame: MigrationWireFrame) => Promise<readonly unknown[]>,
  deviceKey: ElectronMigrationDeviceKey,
  signal: AbortSignal,
): Promise<boolean> {
  let value: Uint8Array | null = null;
  let reading: Promise<Uint8Array | null> | undefined;
  try {
    // Read first: the record must be current when hello makes the offer.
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
    // Migration is best effort; the launch goes on.
    return false;
  } finally {
    value?.fill(0);
    // A key that lands after the budget is zeroed and never sent.
    if (!value)
      void reading?.then(
        (late) => late?.fill(0),
        () => undefined,
      );
  }
}

/** Electron main only. The native channel and authenticated client never leave this closure. */
export function createElectronMigrationLaunch(
  options:
    | { readonly enabled: false }
    | {
        readonly enabled: true;
        readonly children: OwnedChildServices;
        readonly peerIdentity: PeerIdentityServices;
        readonly expected: MigrationDaemonExpectation;
        readonly deviceKey?: ElectronMigrationDeviceKey;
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
  // One-shot (CAN-9055 Q8): dropped once the daemon holds the key, so a re-spawn sends nothing.
  let deviceKey = options.deviceKey;
  return {
    async spawn(request, auth, signal): Promise<CanopyOwnedDaemonChild> {
      signal.throwIfAborted();
      const { child, channel } =
        await options.children.spawnWithChannel(request);
      let transport: MigrationByteChannel = channel;
      const close = (): void => transport.close();
      signal.addEventListener('abort', close, { once: true });
      try {
        signal.throwIfAborted();
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
        transport = await migrationFirstFrame(
          channel,
          'launcher',
          () => {
            if (
              !options.peerIdentity.captureDaemonEvidence(channel, required).ok
            )
              return false;
            return authenticateMigrationDestination(peerCaptureFor(channel), {
              os: 'darwin',
              expected: options.expected,
            }).authenticated;
          },
          bounded,
        );
        const duplex = migrationChannelDuplex(transport);
        const connection = await createCanopyFramedConnection(duplex, {
          role: 'client',
          auth,
          handshakeTimeoutMs: 2000,
        });
        // The removable channel listener owns startup cancellation, not the client.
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
        // V5 owns deletion; the device key is the only source read here.
        if (deviceKey) {
          // One budget for the key read and both exchanges; the daemon
          // recovers and verifies before it answers.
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
        // CAN-9055 B3-pre: a declined copy is an owned launch with no migration.
        if (Reflect.get(Object(error), 'declined') === true && !signal.aborted)
          return {
            pid: child.pid,
            exited: child.exited,
            commit: (commitSignal): void => child.commit(commitSignal),
            terminate: (stopSignal): Promise<void> =>
              child.terminate(stopSignal),
          };
        // Retain startup ownership if the launched child cannot be proved stopped.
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
