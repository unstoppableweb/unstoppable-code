import { createHash } from 'node:crypto';
import { closeSync, fstatSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  createRuntimeProfileGraph,
  defineRuntimeModule,
  type CanopyRuntimeIdentity,
} from '@canopy/core-runtime';
import {
  serveCanopyControlStream,
  type CanopyControlStreamSession,
  type CanopyObligationRegistry,
} from '@canopy/core-runtime/node';
import {
  createMigrationAdmission,
  createMigrationEvidenceStore,
  createResumableMigrationModule,
  encodeMigrationFrame,
  parseMigrationLauncherFrame,
  migrationOfferFrame,
  migrationResultFrame,
  migrationRefusedFrame,
  MIGRATION_RELEASE_FLAVORS,
  MIGRATION_SLOTS_AT_PIN,
  createRemoteControlDeviceKeyPorts,
  createRemoteControlDeviceKeySnapshot,
  type DaemonVault,
  type MigrationAdmissionOptions,
  type MigrationBuildOrder,
  type MigrationHostFacts,
  type MigrationLauncherExpectation,
  type MigrationSlotDefinition,
  type MigrationAdmissionPort,
  type MigrationModuleOptions,
  type MigrationWireFrame,
  type ResumableMigrationModule,
} from '@canopy/core-runtime/node/vault';
import {
  launcherRequirement,
  peerCaptureFor,
  type PeerIdentityServices,
  type LauncherChannel,
} from '@canopy/core-platform';
import type { MigrationByteChannel } from '@canopy/core-transport/node/migration-channel';
import {
  migrationChannelVersion,
  openMigrationChannel,
} from '@canopy/core-transport/node/migration-records';
import type { CanopyFramedAuthOptions } from '@canopy/core-transport';
import { CORE_MIGRATION_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';

export const MIGRATION_PRODUCTION_ENABLED = true;
const maxFrames =
  CORE_MIGRATION_INSTRUCTION_DEFINITIONS[
    'core.vaultMigration.exchange'
  ].result.shape.frames.toJSONSchema().maxItems;
export const MIGRATION_MAX_OFFERS = maxFrames === undefined ? 0 : maxFrames - 1;

export interface ServeMigrationChannelOptions {
  readonly channel: LauncherChannel;
  readonly peerIdentity: PeerIdentityServices;
  readonly admission: Omit<
    MigrationAdmissionOptions,
    'evidence' | 'onAmbiguity'
  >;
  readonly migrations: readonly Omit<
    MigrationModuleOptions,
    'admission' | 'os'
  >[];
  readonly identity: CanopyRuntimeIdentity;
  readonly buildVersion: string;
  readonly auth: CanopyFramedAuthOptions;
  readonly obligations: Pick<CanopyObligationRegistry, 'hold'>;
  readonly qualificationHandoff?: (context: {
    channel: object;
    admission: MigrationAdmissionPort;
  }) => {
    exchange(
      raw: unknown,
      signal?: AbortSignal,
    ): Promise<{ frames: MigrationWireFrame[] }>;
    close(): void;
  };
}

export async function serveMigrationChannel(
  options: ServeMigrationChannelOptions,
): Promise<CanopyControlStreamSession> {
  let release: () => void;
  try {
    release = options.obligations.hold('migration admission');
  } catch (error) {
    options.channel.close();
    throw error;
  }
  try {
    return await startMigrationChannel(options);
  } finally {
    release();
  }
}

function composeMigrations(options: ServeMigrationChannelOptions): {
  readonly evidence: ReturnType<typeof createMigrationEvidenceStore>;
  readonly admission: ReturnType<typeof createMigrationAdmission>;
  readonly modules: readonly ResumableMigrationModule[];
  readonly fallback: ResumableMigrationModule;
  readonly bySlot: ReadonlyMap<string, ResumableMigrationModule>;
} {
  const evidence = createMigrationEvidenceStore();
  const admission = createMigrationAdmission({
    ...options.admission,
    evidence,
    onAmbiguity: (reason) => {
      for (const module of modules) module.reportAmbiguity(reason);
    },
  });
  const modules = options.migrations.map((migration) =>
    createResumableMigrationModule({
      ...migration,
      admission: admission.port,
      os: options.admission.os,
    }),
  );
  const [fallback] = modules;
  const bySlot = new Map<string, ResumableMigrationModule>();
  for (const module of modules) {
    if (module.slot === null) continue;
    if (!bySlot.has(module.slot)) bySlot.set(module.slot, module);
    else {
      for (const each of modules) each.close();
      admission.close();
      throw new Error('One composition per migration slot.');
    }
  }
  if (!fallback) throw new Error('No migration composition.');
  if (bySlot.size > MIGRATION_MAX_OFFERS) {
    for (const module of modules) module.close();
    admission.close();
    throw new Error('Too many migration slots for one hello.');
  }
  return { evidence, admission, modules, fallback, bySlot };
}

async function startMigrationChannel(
  options: ServeMigrationChannelOptions,
): Promise<CanopyControlStreamSession> {
  const { channel } = options;
  let transport: MigrationByteChannel = channel;
  let composed: ReturnType<typeof composeMigrations>;
  try {
    composed = composeMigrations(options);
  } catch (error) {
    channel.close();
    throw error;
  }
  const { evidence, admission, modules, fallback, bySlot } = composed;
  const bySession = new Map<string, ResumableMigrationModule>();
  const moduleFor = (sessionId: string): ResumableMigrationModule =>
    bySession.get(sessionId) ?? fallback;
  let handle: object | undefined;
  let control: CanopyControlStreamSession | undefined;
  let qualified:
    | ReturnType<
        NonNullable<ServeMigrationChannelOptions['qualificationHandoff']>
      >
    | undefined;
  let closed = false;
  const stopped = new AbortController();
  const closeChannel = (): void => {
    if (closed) return;
    closed = true;
    stopped.abort();
    qualified?.close();
    if (handle) {
      for (const module of modules) module.endChannel(handle, 'channel-closed');
      admission.retire(handle);
    }
    for (const module of modules) module.close();
    admission.close();
    transport.close();
  };
  let refusal = 'prelude:refused';
  const prelude = AbortSignal.timeout(2000);
  try {
    const expected = options.admission.expected;
    const required = launcherRequirement(
      {
        team: expected.teamId,
        identifier: expected.flavorId,
        buildId: expected.buildId,
      },
      true,
    );
    transport = await openMigrationChannel(
      channel,
      'daemon',
      () => {
        const capture = options.peerIdentity.captureLauncherEvidence(
          channel,
          required,
        );
        if (!capture.ok) {
          refusal = `peer:${capture.reason}`;
          return false;
        }
        handle = evidence.attach(peerCaptureFor(channel));
        return true;
      },
      prelude,
      {
        version: migrationChannelVersion(options.admission.os),
        auth: options.auth,
      },
    );
    refusal = 'peer:evidence';
    if (!handle) throw new Error('Migration evidence unavailable.');
    const channelHandle = handle;
    const admitted = admission.admitMigrationConnection(channelHandle);
    refusal = admitted.admitted ? 'setup' : `admission:${admitted.reason}`;
    if (!admitted.admitted) throw new Error('Migration admission refused.');
    qualified = options.qualificationHandoff?.({
      channel: channelHandle,
      admission: admission.port,
    });
    let greeted = false;
    let busy = false;
    const exchange = async (
      raw: unknown,
      signal?: AbortSignal,
    ): Promise<{ frames: MigrationWireFrame[] }> => {
      if (closed || busy) throw new Error('Migration session unavailable.');
      busy = true;
      try {
        if (qualified) return await qualified.exchange(raw, signal);
        const parsed = parseMigrationLauncherFrame(raw);
        if (!parsed.ok) {
          closeChannel();
          throw new Error('Migration frame refused.');
        }
        const frame = parsed.frame;
        if (frame.type === 'hello') {
          if (greeted) {
            closeChannel();
            throw new Error('Migration hello repeated.');
          }
          greeted = true;
          for (const module of modules) await module.reconcile();
          const frames: MigrationWireFrame[] = [
            encodeMigrationFrame({ type: 'welcome' }),
          ];
          for (const slot of MIGRATION_SLOTS_AT_PIN) {
            const module = bySlot.get(slot.id);
            const issued = await module?.issue(channelHandle, slot.id);
            if (module && issued?.issued) {
              bySession.set(issued.offer.sessionId, module);
              frames.push(
                encodeMigrationFrame(migrationOfferFrame(issued.offer)),
              );
            }
          }
          return { frames };
        }
        if (!greeted) {
          if (frame.type === 'import') frame.value.fill(0);
          closeChannel();
          throw new Error('Migration hello required.');
        }
        const presentation = {
          channel: channelHandle,
          challenge: frame.challenge,
          operation: frame.operation,
          purpose: frame.purpose,
        };
        if (frame.type === 'decline') {
          const result = moduleFor(frame.sessionId).decline(
            frame.sessionId,
            presentation,
            frame.reason,
          );
          return {
            frames: result.accepted
              ? []
              : [
                  encodeMigrationFrame(
                    migrationRefusedFrame(frame.sessionId, result.reason),
                  ),
                ],
          };
        }
        const module = moduleFor(frame.sessionId);
        const result = module.importSlot(
          frame.sessionId,
          presentation,
          frame.value,
        );
        if (!result.accepted)
          return {
            frames: [
              encodeMigrationFrame(
                migrationRefusedFrame(frame.sessionId, result.reason),
              ),
            ],
          };
        const outcome = await result.outcome;
        const answer = encodeMigrationFrame(
          migrationResultFrame(frame.sessionId, outcome),
        );
        if (outcome.state === 'completed') await module.verify();
        return { frames: [answer] };
      } finally {
        busy = false;
      }
    };
    const runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: options.identity,
      modules: [
        defineRuntimeModule({
          name: 'core.vaultMigration',
          plane: 'core',
          definitions: {
            queries: {},
            instructions: CORE_MIGRATION_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: {
            queries: {},
            instructions: {
              'core.vaultMigration.exchange': ({ frame }, context) =>
                exchange(frame, context.signal),
            },
            streams: {},
          },
        }),
      ],
      principalFor: () => 'migration-launcher',
      phaseDeadlineMs: 5000,
      shutdownTimeoutMs: 4000,
    });
    await runtime.start();
    try {
      control = serveCanopyControlStream({
        stream: {
          signal: stopped.signal,
          read: () => transport.read(stopped.signal),
          write: (bytes) => transport.write(bytes, stopped.signal),
          close: () => {
            closeChannel();
            return Promise.resolve();
          },
        },
        auth: options.auth,
        dispatcher: runtime.dispatcher,
        operations: runtime.operations,
        caller: {
          principalId: admitted.caller.principal,
          clientInstanceId: admitted.caller.channelId,
          authorityId: admitted.caller.admittedHost.authorityId,
          interfaceKind: 'daemon',
          grants: ['core.runtime.read', 'core.vaultMigration.import'],
        },
        obligations: options.obligations,
        buildVersion: options.buildVersion,
        maxActiveRequests: 1,
      });
    } catch (error) {
      closeChannel();
      await runtime.shutdown('migration setup failed');
      throw error;
    }
    const serving = control;
    const done = serving.done.then(async () => {
      closeChannel();
      await runtime.shutdown('migration channel ended');
    });
    void done.catch(() => undefined);
    return {
      done,
      close: async (): Promise<void> => {
        closeChannel();
        await serving.close();
        await done;
      },
    };
  } catch (error) {
    try {
      await control?.close();
    } finally {
      closeChannel();
    }
    throw Object.assign(
      error instanceof Error ? error : new Error(String(error)),
      {
        reason:
          Reflect.get(Object(error), 'declined') === true
            ? 'prelude:declined'
            : prelude.aborted && refusal === 'prelude:refused'
              ? 'prelude:timeout'
              : refusal,
      },
    );
  }
}

export interface DaemonMigrationBuild {
  readonly buildId: string;
  readonly flavor: string;
  readonly launcherIdentifier: string;
  readonly secureMode: string;
}

export function prepareDaemonMigration(options: {
  readonly requested: boolean;
  readonly os: 'darwin' | 'win32' | 'linux';
  readonly peerIdentity: PeerIdentityServices;
  readonly build: DaemonMigrationBuild;
  readonly enabled?: boolean;
}):
  | {
      readonly kind: 'disabled' | 'not_launcher' | 'unavailable';
      readonly reason: string;
    }
  | { readonly kind: 'ready'; readonly channel: LauncherChannel } {
  if (!options.requested) return { kind: 'not_launcher', reason: 'no-channel' };
  if (options.os !== 'darwin')
    return { kind: 'unavailable', reason: 'no-launch-primitive' };
  let claimed: ReturnType<PeerIdentityServices['claimLauncherChannel']>;
  try {
    claimed = options.peerIdentity.claimLauncherChannel();
  } catch {
    return { kind: 'not_launcher', reason: 'claim-unavailable' };
  }
  if (!claimed.ok) return { kind: 'not_launcher', reason: claimed.reason };
  const release =
    options.build.buildId !== '' && options.build.flavor !== 'development';
  const migrates = MIGRATION_RELEASE_FLAVORS.includes(options.build.flavor);
  if (options.enabled === true && release && migrates)
    return { kind: 'ready', channel: claimed.channel };
  claimed.channel.close();
  return {
    kind: 'disabled',
    reason: !release
      ? 'development-build'
      : !migrates
        ? 'flavor-not-enabled'
        : 'release-gate-and-v5-ports',
  };
}

const LAUNCHER_CHANNEL_FD = 3;

export function releaseUnclaimedLauncherChannel(
  io: {
    readonly fstatSync: (fd: number) => { isSocket(): boolean };
    readonly closeSync: (fd: number) => void;
  } = { fstatSync, closeSync },
): void {
  try {
    if (io.fstatSync(LAUNCHER_CHANNEL_FD).isSocket())
      io.closeSync(LAUNCHER_CHANNEL_FD);
  } catch {}
}

export interface DaemonMigrationFacts {
  readonly expected: MigrationLauncherExpectation;
  readonly host: (identity: CanopyRuntimeIdentity) => MigrationHostFacts;
  readonly missingPrerequisites: () => readonly string[];
  readonly epoch: () => number;
  readonly buildOrder: MigrationBuildOrder;
}

export const DEVICE_KEY_MIGRATION_PREREQUISITES: readonly string[] =
  Object.freeze([]);

export function migrationBuildOrder(
  buildNumber: string,
): MigrationBuildOrder | undefined {
  const number = /^[1-9]\d*$/.test(buildNumber) ? Number(buildNumber) : NaN;
  return Number.isSafeInteger(number) ? { version: '0', number } : undefined;
}

export function daemonMigrationFacts(build: {
  readonly buildId: string;
  readonly flavorId: string;
  readonly secureMode: string;
  readonly teamId: string;
  readonly buildVersion: string;
  readonly buildNumber: string;
  readonly executablePath: string;
  readonly peerIdentity: PeerIdentityServices;
}): DaemonMigrationFacts | undefined {
  const buildOrder = migrationBuildOrder(build.buildNumber);
  if (
    !build.buildId ||
    !build.flavorId ||
    !build.secureMode ||
    !build.teamId ||
    !buildOrder
  )
    return undefined;
  let digest: string | undefined;
  const coreDigest = (): string =>
    (digest ??=
      staticCdhash(build) ??
      createHash('sha256')
        .update(readFileSync(build.executablePath))
        .digest('hex'));
  return {
    expected: {
      teamId: build.teamId,
      flavorId: build.flavorId,
      buildId: build.buildId,
      secureMode: build.secureMode,
    },
    host: ({ authorityId, runtimeId }) => {
      if (!authorityId) throw new Error('Migration host unavailable.');
      return {
        authorityId,
        coreAuthority: authorityId,
        coreIncarnation: runtimeId,
        coreDigest: coreDigest(),
        buildId: build.buildId,
        packageDigest: coreDigest(),
        updateEpoch: build.buildVersion,
      };
    },
    missingPrerequisites: () => DEVICE_KEY_MIGRATION_PREREQUISITES,
    epoch: () => 1,
    buildOrder,
  };
}

function staticCdhash(build: {
  readonly teamId: string;
  readonly executablePath: string;
  readonly peerIdentity: PeerIdentityServices;
}): string | undefined {
  try {
    const read = build.peerIdentity.readStaticCdhash(build.executablePath, {
      team: build.teamId,
      identifier: basename(build.executablePath),
    });
    return read.ok ? read.cdhash : undefined;
  } catch {
    return undefined;
  }
}

export interface DaemonMigrationContext {
  readonly obligations: CanopyObligationRegistry;
  readonly migrationSlot: DaemonVault['migrationSlot'];
  readonly identity: CanopyRuntimeIdentity;
}

export type DaemonMigrationHook = (
  context: DaemonMigrationContext,
) => Promise<CanopyControlStreamSession>;

export type DaemonMigrationLog = (
  level: 'info' | 'warn',
  message: string,
  details: Readonly<Record<string, string>>,
) => void;

export const DAEMON_MIGRATION_LOG: DaemonMigrationLog = (
  level,
  message,
  details,
) => {
  process.stderr.write(`${JSON.stringify({ level, message, details })}\n`);
};

export function logPreparedMigration(
  requested: boolean,
  prepared: ReturnType<typeof prepareDaemonMigration>,
  log: DaemonMigrationLog = DAEMON_MIGRATION_LOG,
): void {
  if (!requested || prepared.kind === 'ready') return;
  const reason = `${prepared.kind}:${prepared.reason}`;
  if (prepared.kind === 'disabled')
    log('info', 'Migration channel declined.', { reason });
  else log('warn', 'Migration channel unavailable.', { reason });
}

function refusalReason(error: unknown): string {
  const reason: unknown = Reflect.get(Object(error), 'reason');
  return typeof reason === 'string' ? reason : 'unknown';
}

export function daemonDeviceKeyMigration(options: {
  readonly prepared: ReturnType<typeof prepareDaemonMigration>;
  readonly migrationAuth: CanopyFramedAuthOptions | undefined;
  readonly facts: DaemonMigrationFacts | undefined;
  readonly peerIdentity: PeerIdentityServices;
  readonly dataRoot: string;
  readonly brand: string;
  readonly buildVersion: string;
  readonly slots?: readonly MigrationSlotDefinition[];
  readonly log?: DaemonMigrationLog;
}): DaemonMigrationHook | undefined {
  const { prepared, migrationAuth, facts } = options;
  const log = options.log ?? DAEMON_MIGRATION_LOG;
  if (prepared.kind !== 'ready') return undefined;
  const { channel } = prepared;
  if (!facts) {
    channel.close();
    log('info', 'Migration channel declined.', { reason: 'no-facts' });
    return undefined;
  }
  if (!migrationAuth) {
    channel.close();
    log('warn', 'Migration channel declined.', { reason: 'no-auth' });
    return undefined;
  }
  return async ({ obligations, migrationSlot, identity }) => {
    log('info', 'Migration channel: waiting for the launcher.', {});
    let slot: Awaited<ReturnType<DaemonVault['migrationSlot']>>;
    try {
      slot = await migrationSlot('remote-control-device-key');
    } catch {
      channel.close();
      log('warn', 'Migration channel declined.', {
        reason: 'slot-unavailable',
      });
      return declined();
    }
    const serving = serveMigrationChannel({
      channel,
      peerIdentity: options.peerIdentity,
      admission: {
        os: 'darwin',
        expected: facts.expected,
        host: () => facts.host(identity),
        missingPrerequisites: facts.missingPrerequisites,
      },
      migrations: [
        {
          storage: slot.storage,
          brand: options.brand,
          build: facts.expected.buildId,
          source: {
            flavorId: facts.expected.flavorId,
            secureMode: facts.expected.secureMode,
          },
          epoch: facts.epoch,
          buildOrder: facts.buildOrder,
          families: [
            createRemoteControlDeviceKeyPorts({
              writer: slot.writer,
              repository: slot.repository,
              snapshot: createRemoteControlDeviceKeySnapshot({
                dataRoot: options.dataRoot,
              }),
            }),
          ],
          ...(options.slots && { slots: options.slots }),
        },
      ],
      identity,
      buildVersion: options.buildVersion,
      auth: migrationAuth,
      obligations,
    });
    return serving.then(
      (session) => {
        log('info', 'Migration channel admitted.', {});
        return session;
      },
      (error: unknown) => {
        log('warn', 'Migration channel declined.', {
          reason: refusalReason(error),
        });
        return declined();
      },
    );
  };
}

function declined(): CanopyControlStreamSession {
  return { done: Promise.resolve(), close: () => Promise.resolve() };
}
