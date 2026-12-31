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

// CAN-9055 B3: off again while internal build 642's boot failures are
// diagnosed. With the role off no launch passes the channel, so the daemon's
// copy never runs.
export const ELECTRON_MIGRATION_ROLE = Object.freeze({
  enabled: false,
  reason: 'device-key-copy-paused',
} as const);

/** This build's compiled product flavor; none when it can't be read. */
function compiledFlavor(): string {
  try {
    return compiledBuildIdentity(BRAND.id).build;
  } catch {
    return '';
  }
}

/** The strict check takes about a second; a read still running after this is none. */
const SEAL_READ_TIMEOUT_MS = 10_000;

/** The bundled worker beside main's index.js (electron.vite.config.ts). */
function readSealedOffThread(
  nativePath: string,
  bundle: string,
  requirement: { readonly team: string; readonly identifier: string },
  timeoutMs = SEAL_READ_TIMEOUT_MS,
): Promise<unknown> {
  return new Promise((resolve) => {
    const worker = new Worker(join(__dirname, 'daemon-seal-worker.js'), {
      workerData: { nativePath, bundle, ...requirement },
    });
    // A stalled native read never holds the launch: it goes on without migration.
    const timer = setTimeout(() => {
      resolve(undefined);
      void worker.terminate().catch(() => undefined);
    }, timeoutMs);
    // The first settles it; an error or a silent exit is no read.
    const settle = (answer: unknown): void => {
      clearTimeout(timer);
      resolve(answer);
    };
    worker.once('message', settle);
    worker.once('error', () => settle(undefined));
    worker.once('exit', () => settle(undefined));
  });
}

/** The real path of `path`, or none when it can't be resolved. */
async function realPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/**
 * Why packagedDaemonMigration answered as it did, closed codes only
 * (CAN-9055, after internal build 642's launches failed unexplained).
 */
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
      /** The failing Security call's OSStatus, when one failed (CAN-10397). */
      readonly status?: number;
    };

const SEAL_REFUSALS = ['seal', 'requirement', 'unavailable'] as const;

/** A refused sealed read's closed reason. */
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
 * Only an enabled role in a MIGRATION_RELEASE_FLAVORS build reads (CAN-9055
 * B3: internal until B4), and on a worker thread: the strict check hashes the
 * whole app, about a second that main's thread must not wait on. A `probe`
 * (CAN-10397) runs every step with the role off and reports what the launch
 * would have had, but never returns facts, so no launch migrates by it.
 */
export async function packagedDaemonMigration({
  role = ELECTRON_MIGRATION_ROLE,
  probe = false,
  teamId = typeof __CANOPY_SIGNING_TEAM_ID__ === 'string'
    ? __CANOPY_SIGNING_TEAM_ID__
    : '',
  flavor = compiledFlavor(),
  readSealed = readSealedOffThread,
  sealReadTimeoutMs = SEAL_READ_TIMEOUT_MS,
  report,
}: {
  readonly role?: { readonly enabled: boolean };
  /** Report every step with the role off, and return no facts (CAN-10397). */
  readonly probe?: boolean;
  readonly teamId?: string;
  readonly flavor?: string;
  /** The addon's readSealedDaemonCdhash result, read off main's thread. */
  readonly readSealed?: typeof readSealedOffThread;
  readonly sealReadTimeoutMs?: number;
  /** Told why the answer is what it is, once per read. */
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
  // Only an app's own Contents/Resources: its seal covers nothing else.
  if (
    !bundle.endsWith('.app') ||
    join(bundle, 'Contents', 'Resources') !== resources
  )
    return none({ outcome: 'bundle-layout' });
  // The host launches getBundledBinDir()'s daemon: an override picks one this
  // seal doesn't cover, which launches the ordinary way. Either side unresolved
  // is no facts.
  const bin = await realPath(join(resources, 'bin'));
  if (bin === undefined || (await realPath(getBundledBinDir())) !== bin)
    return none({ outcome: 'bin-override' });
  const identifier = daemonName(BRAND);
  const nativePath = join(resources, 'bin', PEER_IDENTITY_FILE);
  let read: unknown;
  try {
    read = await readSealed(
      nativePath,
      bundle,
      { team: teamId, identifier },
      sealReadTimeoutMs,
    );
  } catch {
    return none({ outcome: 'seal-no-answer' });
  }
  // Across the thread boundary: only a satisfied read with its cdhash counts.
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

/** What one role-off probe found (CAN-10397): closed codes and versions only. */
export type MigrationProbeReport = PackagedDaemonMigrationOutcome & {
  readonly flavor: string;
  readonly appVersion: string;
};

/**
 * CAN-10397: while the launch role is off, find out once per app version
 * whether a migration launch would be declined on this computer, and why,
 * without migrating: every facts step runs, the sealed read included, on its
 * worker thread, and no facts are returned, so no channel is spawned and no
 * key is read. Only a MIGRATION_RELEASE_FLAVORS build probes. The host runs
 * it after startup goes interaction-idle. A probe is recorded only once its
 * report was written, and one whose sealed read got no answer is tried again
 * on a later launch. Never throws: a failure is reported, as a closed code,
 * and swallowed.
 */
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
  /** Whether this app version was already probed; false when unknown. */
  readonly probed: (appVersion: string) => Promise<boolean>;
  readonly recordProbed: (appVersion: string) => Promise<void>;
  /** Whether the report was durably written. */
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

/**
 * How one migration launch ended, closed codes only (CAN-9055, after
 * internal build 642's launches failed unexplained). `stage` is the step
 * that ended it; `reason` names a peer or authentication refusal.
 */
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

/** Electron main only. The native channel and authenticated client never leave this closure. */
export function createElectronMigrationLaunch(
  options:
    | { readonly enabled: false }
    | {
        readonly enabled: true;
        readonly children: OwnedChildServices;
        /** The start diagnostics' wrap, so the channel spawn is recorded as spawn is. */
        readonly diagnose?: (
          services: Pick<OwnedChildServices, 'spawn'>,
        ) => Pick<OwnedChildServices, 'spawn'>;
        readonly peerIdentity: PeerIdentityServices;
        readonly expected: MigrationDaemonExpectation;
        readonly deviceKey?: ElectronMigrationDeviceKey;
        /** Told how each launch's migration ended. */
        readonly report?: (outcome: ElectronMigrationLaunchOutcome) => void;
        /** The host's in production; picks the channel version (CAN-5865 Unit B). */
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
  // CAN-5865 Unit B: v2 records on Windows only; Darwin stays on v1.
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
  // One-shot (CAN-9055 Q8): dropped once the daemon holds the key, so a re-spawn sends nothing.
  let deviceKey = options.deviceKey;
  return {
    async spawn(request, auth, signal): Promise<CanopyOwnedDaemonChild> {
      signal.throwIfAborted();
      const { child, channel } = await spawnWithChannel(request);
      const started = performance.now();
      const ms = (): number => Math.round(performance.now() - started);
      // The step in flight, and a refusal's closed reason, for the report.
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
        // One clock: the launch deadline bounds the prelude, as every startup step.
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
        // CAN-9055 B3-pre: a declined copy is an owned launch with no migration.
        // B3 (reversed Dec 16 with Val's sign-off, after internal 642): so is
        // a channel that fails its prelude, peer check, handshake or client.
        // No key was sent, and the daemon declines its side too. Only the
        // launch's own deadline or cancellation still ends it.
        if (!signal.aborted)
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
