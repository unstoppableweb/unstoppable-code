import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { COPILOT_VAULT_REFUSALS } from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import type { ProviderUsageSummary } from '@canopy/desktop-shared/types';
import type { CopilotServiceRepairOutcome } from '@canopy/desktop-shared/types/copilot-connection';
import type { CanopyRuntimeDescriptor } from '@canopy/protocol/canopy-core';
import {
  CopilotHostSelectionSchema,
  type CopilotHostSelection,
} from '@canopy/protocol/copilot-selection';
import type { CopilotVaultGrant } from '@canopy/core-runtime/node/vault';
import type { FakeSecretProtection } from '@canopy/core-runtime/platform/testing';
import type * as PlatformTestingModule from '@canopy/core-runtime/platform/testing';
import type * as DaemonVaultModule from '../../../../../core-daemon/src/copilot-vault-connection';
import type * as DaemonModule from '../../../../../core-daemon/src/daemon';
import type { RunningCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import type {
  ClaimConnectOptions,
  ElectronDaemonClaimClient,
  ElectronDaemonClient,
  OwnerConnectOptions,
} from '../../canopy-runtime/electron-daemon-host';
import type { ElectronDaemonOwnerClient } from '../../canopy-runtime/electron-daemon-owner';
import type * as CoreClientNodeModule from '@canopy/core-client/node';
import type * as ServiceModule from '../../canopy-runtime/electron-daemon-connection';
import type * as HealthModule from '../../canopy-runtime/electron-daemon-health';
import type * as OwnerModule from '../../canopy-runtime/electron-daemon-owner';
import type * as ProjectionModule from '../../agent-providers/provider-usage-projection';
import type * as LoggingModule from '../../lib/main-process-logging';
import type * as PathsModule from '../../lib/paths';
import type * as ConnectionAccessModule from '../daemon-copilot-connection-access';
import type * as VaultAccessModule from '../daemon-copilot-vault-access';
import type * as CopilotIpcModule from '../../ipc/copilot-connection';
import {
  createCopilotConnectionDaemonRoute,
  type CopilotConnectionDaemonRoute,
} from '../daemon-copilot-connection-route';
import type * as RepairAccessModule from '../service-repair-access';
import {
  createCopilotServiceRepairs,
  type CopilotReadiness,
  type CopilotServiceRepairPorts,
  type CopilotServiceRepairs,
  type PublishedCopilotService,
} from '../service-repair';
import type * as VaultConnectionModule from '../vault-connection';
import type { CopilotVaultConnectionPort } from '../vault-connection';

const RESTART = 'restart-background-service';
const TAKE_OVER = 'take-over-background-service';
const REFUSED = {
  [RESTART]: {
    text: /^CopilotVaultUnavailableError: Restart .+ to connect Copilot\.$/,
    code: 'core.vault.copilot.restartRequired',
  },
  [TAKE_OVER]: {
    text: /^CopilotVaultUnavailableError: Copilot isn't available while the CLI runs the background service\. /,
    code: 'core.vault.copilot.takeoverRequired',
  },
};
const ROOT = join(__dirname, '../../../../../..');

const RELAY = `
const net = require('node:net');
const [own, service] = process.argv.slice(1);
net.createServer((app) => {
  const core = net.connect(service);
  for (const [from, to] of [[app, core], [core, app]]) {
    from.pipe(to);
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
  }
}).listen(own, () => process.stdout.write('ready'));`;

function peerAddon(): string {
  const addon = join(
    ROOT,
    '.cache/native-owned-child',
    `${process.platform}-${process.arch}`,
    'core-owned-child.node',
  );
  if (!existsSync(addon))
    execFileSync(
      process.execPath,
      [join(ROOT, 'scripts/build-owned-child.mjs')],
      { cwd: ROOT, stdio: 'pipe' },
    );
  return addon;
}

function grant(): CopilotVaultGrant {
  const now = Date.now();
  return {
    version: 1,
    clientId: 'client',
    host: 'https://github.com',
    login: 'pilot',
    id: '123',
    accessToken: `gho_${'a'.repeat(24)}`,
    refreshToken: `ghr_${'b'.repeat(24)}`,
    accessTokenExpiresAt: new Date(now + 7_200_000).toISOString(),
    refreshTokenExpiresAt: new Date(now + 30 * 86_400_000).toISOString(),
  };
}

interface Service {
  readonly daemon: RunningCanopyDaemon;
  readonly identity: string;
  readonly secret: Buffer | null;
}

export function registerCopilotServiceRepairGoldenSuite(): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;

  posix('repairing the service behind a Copilot refusal (CAN-11131)', () => {
    let root = '';
    let service: Service | undefined;
    let keys: FakeSecretProtection | undefined;
    let held: { secret: Buffer; identity: string; spawned: boolean } | null =
      null;
    let starts = 0;
    let claims = 0;
    let stops: string[] = [];
    let startsAllowed = true;
    let sealedImport = true;
    let readable = true;
    let afterInspect: (() => void) | undefined;
    let afterOwned: (() => Promise<void>) | undefined;
    let afterStop: (() => Promise<void>) | undefined;
    let settling: Promise<unknown> = Promise.resolve();
    let spawning: Promise<void> | undefined;
    let quit = new AbortController();
    let pool: { dispose(): Promise<void> } | undefined;
    let openPool = (): void => undefined;
    const clients: { close(): Promise<void> }[] = [];
    const children: ChildProcess[] = [];
    let repairs: CopilotServiceRepairs;
    let route: CopilotConnectionDaemonRoute;
    let vaultPort: () => CopilotVaultConnectionPort;
    let health: HealthModule.ElectronDaemonHealth;
    let owner: typeof OwnerModule;
    let connectCanopyClient: typeof CoreClientNodeModule.connectCanopyClient;
    let vaultConnection: typeof VaultConnectionModule;
    let startCanopyDaemon: typeof DaemonModule.startCanopyDaemon;
    let createDaemonCopilotPolicyStore: typeof DaemonVaultModule.createDaemonCopilotPolicyStore;
    let createFakeSecretProtection: typeof PlatformTestingModule.createFakeSecretProtection;

    const handlers = new Map<
      string,
      (event: unknown, request: unknown) => Promise<unknown>
    >();
    let changed = 0;
    let authorized = 0;
    let attachError: (() => Error) | undefined;
    let claimError: (() => Error) | undefined;
    let logged: [level: string, message: string, facts: unknown][] = [];

    async function start(
      options: Partial<Parameters<typeof DaemonModule.startCanopyDaemon>[0]>,
      secret: Buffer | null,
    ): Promise<Service> {
      const kit = (keys ??= createFakeSecretProtection({
        backend: 'macos_keychain',
      }));
      const daemon = await startCanopyDaemon({
        dataRoot: root,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(root, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: process.env,
        secretProtectionFor: () => kit.port,
        socketPeerAddon: peerAddon(),
        copilotSealedImportTestSwitch: { [process.platform]: sealedImport },
        copilotPilotTestProcess: {},
        copilotSealedImport: {
          identity: {
            brand: 'canopy',
            build: 'test',
            sourceFlavor: 'canopy-internal',
            sourceMode: 'development',
          },
          policies: createDaemonCopilotPolicyStore(),
          runtime: {
            capable: () => true,
            classifyProbeFailure: () => 'network',
            refresh: () => Promise.reject(new Error('No refresh is due.')),
            start: () =>
              Promise.resolve({
                identity: { runtimeId: 'provider', pid: 123, started: 1 },
                isClosed: () => false,
                exited: new Promise<void>(() => undefined),
                close: () => Promise.resolve(),
                async execute(purpose, context) {
                  context.admit();
                  await context.token();
                  context.admit();
                  if (purpose !== 'setup-probe')
                    throw new Error(`Unexpected ${purpose}.`);
                  return { kind: 'setup-probe', available: true };
                },
              }),
          },
        },
        ...options,
      });
      starts += 1;
      const started: Service = { daemon, identity: `start-${starts}`, secret };
      service = started;
      void daemon.idle.then((reason) => {
        if (service !== started) return;
        stops.push(reason);
        settling = (async (): Promise<void> => {
          await daemon.stop(reason);
          service = undefined;
          await afterStop?.();
        })();
      });
      return started;
    }

    async function otherAppProcess(): Promise<{
      child: ChildProcess;
      owner: { pid: number; startIdentity: string };
    }> {
      const { hostPlatformServices } = await import('@canopy/core-platform');
      const { createPlatformEndpointServices } =
        await import('@canopy/core-platform/endpoints');
      const child = spawn(
        process.execPath,
        ['-e', 'setInterval(() => undefined, 1000)'],
        { stdio: 'ignore' },
      );
      children.push(child);
      const { pid } = child;
      if (pid === undefined)
        throw new Error("The other app's stand-in did not start.");
      const { supervision } = hostPlatformServices(
        createPlatformEndpointServices(
          process.platform === 'darwin' ? 'darwin' : 'linux',
        ),
      );
      const observed = await supervision.inspectProcess({ pid });
      if (observed.state !== 'running')
        throw new Error("The other app's stand-in is not running.");
      return {
        child,
        owner: { pid, startIdentity: observed.startIdentity },
      };
    }

    async function startFromAnotherApp(): Promise<ChildProcess> {
      const { child, owner } = await otherAppProcess();
      const secret = randomBytes(32);
      const { daemon } = await start(
        { ownerSecret: secret, ownerProcess: owner, idleGraceMs: 600_000 },
        secret,
      );
      await connect(daemon, { peer: secret });
      return child;
    }

    async function startFromCli(): Promise<ElectronDaemonClient> {
      const { daemon } = await start({}, null);
      return connect(daemon);
    }

    async function claimFromAnotherApp(
      daemon: RunningCanopyDaemon,
    ): Promise<void> {
      const { readFile } = await import('node:fs/promises');
      const { createCanopyOwnerProof } = await import('@canopy/core-transport');
      const { ELECTRON_DAEMON_CLAIM_DEFINITIONS } =
        await import('../../canopy-runtime/electron-daemon-host');
      const path = join(root, 'r.sock');
      const relay = spawn(
        process.execPath,
        ['-e', RELAY, path, daemon.descriptor.endpoint.path],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      children.push(relay);
      await once(relay.stdout, 'data');
      const options = {
        endpoint: {
          kind: 'socket' as const,
          path,
          auth: {
            secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
            dataRootHash: dataRootHash(),
          },
        },
        clientName: 'another-app',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_CLAIM_DEFINITIONS,
      };
      const secret = randomBytes(32);
      const until = Date.now() + 25_000;
      for (;;) {
        const claimant = await connectCanopyClient(options);
        clients.push(claimant);
        try {
          await claimant.instruction('core.runtime.claimOwner', {
            secret: secret.toString('hex'),
          });
          break;
        } catch (error) {
          await claimant.close();
          if (Date.now() > until) throw error;
          await delay(250);
        }
      }
      clients.push(
        await connectCanopyClient({
          ...options,
          ownerProof: (connection: string): string =>
            createCanopyOwnerProof(secret, connection, dataRootHash()),
        }),
      );
    }

    async function connect(
      daemon: RunningCanopyDaemon,
      proofs: { peer?: Buffer; server?: Buffer } = {},
    ): Promise<ElectronDaemonClient> {
      const { readFile } = await import('node:fs/promises');
      const transport = await import('@canopy/core-transport');
      const { ELECTRON_DAEMON_DEFINITIONS } =
        await import('../../canopy-runtime/electron-daemon-host');
      const hash = dataRootHash();
      const { peer, server } = proofs;
      const client = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: daemon.descriptor.endpoint.path,
          auth: {
            secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
            dataRootHash: hash,
          },
        },
        ...(peer && {
          desktopPeerProof: (connection: string): string =>
            transport.createCanopyDesktopPeerProof(peer, connection, hash),
        }),
        ...(server && {
          serverIdentity: {
            challenge: (): string => randomBytes(32).toString('base64url'),
            verify: (
              connection: string,
              challenge: string,
              proof: string,
            ): boolean =>
              proof ===
              transport.createCanopyDaemonServerProof(
                server,
                connection,
                hash,
                challenge,
              ),
            seal: async (
              family: string,
              generation: string,
              material: Uint8Array,
            ): Promise<string> =>
              transport.sealVaultFamilySeed({
                key: await transport.deriveVaultSeedKey(server, hash, family),
                family,
                generation,
                material,
              }),
          },
        }),
        clientName: 'copilot-service-repair-golden',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      });
      clients.push(client);
      return client;
    }

    const ownsService = (): boolean =>
      service !== undefined && held?.identity === service.identity;

    async function spawnService(): Promise<void> {
      const secret = randomBytes(32);
      const { identity } = await start({ ownerSecret: secret }, secret);
      held = { secret, identity, spawned: true };
    }

    async function attach(): Promise<ElectronDaemonClient> {
      await settling;
      if (attachError) throw attachError();
      if (!service)
        await (spawning ??= spawnService().finally(() => {
          spawning = undefined;
        }));
      return connectRunning();
    }

    async function connectRunning(): Promise<ElectronDaemonClient> {
      if (!service) throw new Error('The service stopped during the attach.');
      return connect(
        service.daemon,
        ownsService() && held
          ? {
              peer: held.secret,
              ...(held.spawned && { server: held.secret }),
            }
          : {},
      );
    }

    const dataRootHash = (): string =>
      createHash('sha256').update(root).digest('hex');

    function host(authorityId: string): object {
      return {
        authorityId,
        connect: connectRunning,
        launch: {
          dataRootHash: dataRootHash(),
          ports: {
            descriptor: {
              read: (): Promise<unknown> =>
                readable
                  ? Promise.resolve(
                      service
                        ? {
                            ...service.daemon.descriptor,
                            startIdentity: service.identity,
                          }
                        : null,
                    )
                  : Promise.reject(new Error('unreadable')),
              readToken: async (path: string): Promise<string> => {
                const { readFile } = await import('node:fs/promises');
                return readFile(path, 'utf8');
              },
            },
            supervisor: {
              inspectProcess: (): Promise<object | null> => {
                const running = service && { startIdentity: service.identity };
                afterInspect?.();
                return Promise.resolve(running ?? null);
              },
            },
          },
        },
        owner: {
          isSpawnedDaemon: async (): Promise<boolean> => {
            const owns = ownsService();
            await afterOwned?.();
            return owns;
          },
          hasSpawned: (): boolean => held !== null,
          claim: async (
            _signal: AbortSignal,
            send: (secret: string) => Promise<void>,
          ): Promise<void> => {
            claims += 1;
            if (claimError) throw claimError();
            const secret = randomBytes(32);
            const identity = service?.identity ?? '';
            await send(secret.toString('hex'));
            held = { secret, identity, spawned: false };
          },
          connectClaim: async (
            options: ClaimConnectOptions,
          ): Promise<ElectronDaemonClaimClient> => {
            const { ELECTRON_DAEMON_CLAIM_DEFINITIONS } =
              await import('../../canopy-runtime/electron-daemon-host');
            const client = await connectCanopyClient({
              ...options,
              definitions: ELECTRON_DAEMON_CLAIM_DEFINITIONS,
            });
            clients.push(client);
            return client;
          },
          connect: async (
            options: OwnerConnectOptions,
          ): Promise<ElectronDaemonOwnerClient> => {
            const { createCanopyOwnerProof } =
              await import('@canopy/core-transport');
            const secret = held?.secret;
            if (!secret) throw new Error('This app holds no owner secret.');
            const client = await connectCanopyClient({
              ...options,
              ownerProof: (connection: string): string =>
                createCanopyOwnerProof(secret, connection, dataRootHash()),
            });
            clients.push(client);
            return client;
          },
        },
      };
    }

    async function load(): Promise<void> {
      const compiled = { [process.platform]: sealedImport };
      const { deriveLocalAuthorityIdentity, hostLocalAuthorityObservation } =
        await import('@canopy/core-platform');
      const { authorityId } = await deriveLocalAuthorityIdentity(
        { brandId: 'canopy', dataRoot: root },
        hostLocalAuthorityObservation(),
      );
      const trusted = host(authorityId);
      const leaseActive = new Set<() => void>();
      jest.resetModules();
      jest.doMock('@canopy/core-platform/copilot-sealed-import-switch', () => ({
        COPILOT_SEALED_IMPORT_SWITCH: compiled,
      }));
      jest.doMock('../../canopy-runtime/spawn-seed-server-proof', () => ({
        asksSpawnServerProof: (): boolean => true,
        sealsCopilotGrants: (): boolean => true,
      }));
      jest.doMock('../../lib/paths', () => ({
        ...jest.requireActual<typeof PathsModule>('../../lib/paths'),
        getDataDir: (): string => root,
        isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
      }));
      const note =
        (level: string) =>
        (message: string, facts?: unknown): void => {
          if (message.startsWith('[copilot] background service repair'))
            logged.push([level, message, facts]);
        };
      jest.doMock('../../lib/main-process-logging', () => ({
        ...jest.requireActual<typeof LoggingModule>(
          '../../lib/main-process-logging',
        ),
        logMainProcessInfo: note('info'),
        logMainProcessWarn: note('warn'),
      }));
      for (const actual of [
        '../../canopy-runtime/electron-daemon-health',
        '../../canopy-runtime/electron-daemon-owner',
      ])
        jest.doMock(actual, () => jest.requireActual<object>(actual));
      jest.doMock('electron', () => ({
        ...jest.requireActual<object>('electron'),
        BrowserWindow: { fromWebContents: (): object => ({}) },
      }));
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (
          channel: string,
          handler: (event: unknown, request: unknown) => Promise<unknown>,
        ): void => void handlers.set(channel, handler),
      }));
      jest.doMock('../../models/model-registry', () => ({
        broadcastModelRegistryUpdated: (): void => void (changed += 1),
      }));
      jest.doMock(
        '../../remote-projection/agent-catalog-compatibility',
        () => ({
          notifyModelCatalogChanged: (): Promise<void> => Promise.resolve(),
        }),
      );
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        areElectronDaemonStartsAllowed: (): boolean => startsAllowed,
        getElectronDaemonConnections: (): unknown => pool,
        getElectronDaemonFilesContext: (): Promise<object> =>
          Promise.resolve({ authorityId, canonicalDataRoot: root }),
        getElectronDaemonHost: (): Promise<object> => Promise.resolve(trusted),
        peekElectronDaemonHost: (): object => trusted,
        isAdmittedAnotherBuildDaemon: (): boolean => false,
        onElectronDaemonLeaseActive: (listener: () => void): (() => void) => {
          leaseActive.add(listener);
          return () => leaseActive.delete(listener);
        },
        waitForElectronDaemonRelease: async (
          stopping: CanopyRuntimeDescriptor,
        ): Promise<void> => {
          while (service?.identity === stopping.startIdentity) await delay(20);
        },
      }));
      await jest.isolateModulesAsync(async () => {
        const { createElectronDaemonConnectionService }: typeof ServiceModule =
          await import('../../canopy-runtime/electron-daemon-connection');
        const healthModule: typeof HealthModule =
          await import('../../canopy-runtime/electron-daemon-health');
        ({ connectCanopyClient } = await import('@canopy/core-client/node'));
        owner = await import('../../canopy-runtime/electron-daemon-owner');
        health = healthModule.getElectronDaemonHealth();
        openPool = (): void => {
          pool = createElectronDaemonConnectionService<ElectronDaemonClient>({
            enabled: true,
            authorityId,
            attach,
            onLeaseActive: () => {
              for (const listener of Array.from(leaseActive)) listener();
            },
            onReachability: (event) => health.observe(event),
            hold: () => health.getHold(),
            retrySequence: () => health.getRetrySequence(),
          });
        };
        openPool();
        const access: typeof RepairAccessModule =
          await import('../service-repair-access');
        const connection: typeof ConnectionAccessModule =
          await import('../daemon-copilot-connection-access');
        const vault: typeof VaultAccessModule =
          await import('../daemon-copilot-vault-access');
        vaultConnection = await import('../vault-connection');
        repairs = access.getCopilotServiceRepairs(quit.signal);
        const ipc: typeof CopilotIpcModule =
          await import('../../ipc/copilot-connection');
        ipc.registerCopilotConnectionHandlers();
        route = connection.getCopilotConnectionDaemonRoute();
        vaultPort = vault.getCopilotVaultDaemonPort;
      });
    }

    beforeAll(async () => {
      jest.resetModules();
      await jest.isolateModulesAsync(async () => {
        ({ startCanopyDaemon } =
          await import('../../../../../core-daemon/src/daemon'));
        ({ createDaemonCopilotPolicyStore } =
          await import('../../../../../core-daemon/src/copilot-vault-connection'));
        ({ createFakeSecretProtection } =
          await import('@canopy/core-runtime/platform/testing'));
      });
    }, 120_000);

    beforeEach(async () => {
      const { mkdtemp, realpath } = await import('node:fs/promises');
      root = await realpath(await mkdtemp(join(tmpdir(), 'cr-')));
      service = undefined;
      keys = undefined;
      held = null;
      starts = 0;
      claims = 0;
      stops = [];
      startsAllowed = true;
      sealedImport = true;
      readable = true;
      afterInspect = undefined;
      afterOwned = undefined;
      afterStop = undefined;
      changed = 0;
      authorized = 0;
      attachError = undefined;
      claimError = undefined;
      logged = [];
      settling = Promise.resolve();
      quit = new AbortController();
      await load();
    }, 60_000);

    afterEach(async () => {
      const { rm } = await import('node:fs/promises');
      quit.abort();
      afterStop = undefined;
      health.stop();
      await owner.disposeDaemonPipelineOwner().catch(() => undefined);
      await pool?.dispose().catch(() => undefined);
      for (const client of clients.splice(0))
        await client.close().catch(() => undefined);
      const last = service;
      service = undefined;
      await last?.daemon.stop('test').catch(() => undefined);
      await settling.catch(() => undefined);
      for (const child of children.splice(0)) child.kill('SIGKILL');
      await rm(root, { recursive: true, force: true });
    }, 60_000);

    afterAll(() => {
      for (const mocked of [
        '@canopy/core-platform/copilot-sealed-import-switch',
        '../../canopy-runtime/spawn-seed-server-proof',
        '../../lib/main-process-logging',
        '../../lib/paths',
        'electron',
        '../../ipc/register',
        '../../models/model-registry',
        '../../remote-projection/agent-catalog-compatibility',
        '../../canopy-runtime/electron-daemon-health',
        '../../canopy-runtime/electron-daemon-owner',
        '../../canopy-runtime/electron-daemon-access',
      ])
        jest.dontMock(mocked);
    });

    async function savedSelection(): Promise<CopilotHostSelection | null> {
      const { readFile } = await import('node:fs/promises');
      const { z } = await import('zod');
      const text = await readFile(join(root, 'preferences.json'), 'utf8').catch(
        () => '{}',
      );
      return (
        z
          .object({
            preferences: z
              .object({ copilotVaultSelection: CopilotHostSelectionSchema })
              .optional(),
          })
          .safeParse(JSON.parse(text)).data?.preferences
          ?.copilotVaultSelection ?? null
      );
    }

    async function vaultBackend(): Promise<
      ReturnType<typeof vaultConnection.createCopilotVaultConnection>
    > {
      const { DEFAULT_PREFERENCES } =
        await import('@canopy/desktop-shared/node/preferences/defaults');
      return vaultConnection.createCopilotVaultConnection({
        port: vaultPort(),
        installation: () =>
          Promise.resolve({
            supported: true,
            installed: true,
            enabled: false,
            version: '1.0.0',
            phase: 'idle',
            account: null,
          }),
        preferences: async () => ({
          ...DEFAULT_PREFERENCES,
          copilotVaultSelection: await savedSelection(),
        }),
        authorize: () => {
          authorized += 1;
          return Promise.resolve(grant());
        },
      });
    }

    async function signsIn(change: boolean): Promise<void> {
      const backend = await vaultBackend();
      await expect(
        route.run('window:1', change ? 'changeAccount' : 'connect', (signal) =>
          backend.connectCopilot(signal, () => undefined, change),
        ),
      ).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'pilot' },
      });
    }

    const exits = async (child: ChildProcess): Promise<void> => {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    };

    async function endsAndTheCliStartsTheNext(): Promise<void> {
      settling = (async (): Promise<void> => {
        const own = service;
        service = undefined;
        await own?.daemon.stop('ended');
        await startFromCli();
      })();
      await settling;
    }

    function givesUp(): void {
      health.setConsumerEnabled('provider_auth', true);
      health.observe({ kind: 'unreachable', reason: 'start_failed' });
      expect(health.isLatched()).toBe(true);
    }

    function invoke(channel: string, request?: unknown): Promise<unknown> {
      const handler = handlers.get(`copilot-connection:${channel}`);
      if (!handler) throw new Error(`${channel} has no handler.`);
      const frame = {};
      return handler(
        {
          sender: Object.assign(new EventEmitter(), {
            id: 1,
            isDestroyed: (): boolean => false,
            mainFrame: frame,
          }),
          senderFrame: frame,
        },
        request,
      );
    }

    async function reachesWindow(
      channel: string,
      calls: readonly (() => Promise<unknown>)[],
    ): Promise<{ text: string; code?: string; stableCode?: string }[]> {
      const name = `copilot-connection:${channel}`;
      const prefix = `Error invoking remote method '${name}': `;
      const thrown: unknown[] = [];
      for (const call of calls)
        thrown.push(
          await call().then(
            () => new Error(`${name} was not refused.`),
            (error: unknown) => error,
          ),
        );
      const seen: { text: string; code?: string; stableCode?: string }[] = [];
      jest.doMock('../../ipc/app-error-policy', () => ({
        ipcShowsRawErrorDetail: (): boolean => false,
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { toIpcRejection } =
            await import('../../ipc/app-error-rejection');
          const preload = await import('../../../preload/ipc-app-errors');
          const { restoreIpcRejection, safeErrorProperty } =
            await import('@canopy/desktop-shared/ipc/app-error-rejection');
          const caught = (restore: () => never): unknown => {
            try {
              return restore();
            } catch (error) {
              return error;
            }
          };
          const codeOf = (failure: unknown): { code?: string } => {
            const code = safeErrorProperty(failure, 'code');
            return typeof code === 'string' ? { code } : {};
          };
          const arrived = thrown.map((error) => {
            const sent = new Error(
              `${prefix}${String(toIpcRejection(name, error))}`,
            );
            return {
              message: String(
                safeErrorProperty(
                  caught(() => preload.restoreIpcAppError(sent)),
                  'message',
                ),
              ),
              stable: codeOf(
                safeErrorProperty(
                  caught(() => restoreIpcRejection(sent)),
                  'operationFailure',
                ),
              ).code,
            };
          });
          for (const { message, stable } of arrived)
            seen.push({
              text: message.slice(prefix.length),
              ...codeOf(preload.resolveIpcOperationFailure(message)),
              ...(stable === undefined ? {} : { stableCode: stable }),
            });
        });
      } finally {
        jest.dontMock('../../ipc/app-error-policy');
      }
      return seen;
    }

    const refusedWith = (
      repair: typeof RESTART | typeof TAKE_OVER,
    ): { text: unknown; code: string; stableCode: string } => ({
      text: expect.stringMatching(REFUSED[repair].text),
      code: REFUSED[repair].code,
      stableCode: REFUSED[repair].code,
    });

    it.each(['connect', 'change-account', 'models', 'account', 'disconnect'])(
      'tells a window that %s needs a takeover while the CLI runs the service, from setup admission and from the vault alike',
      async (channel) => {
        await startFromCli();
        givesUp();
        await expect(
          reachesWindow(channel, [
            (): Promise<unknown> => invoke(channel),
            (): Promise<unknown> => vaultPort().status(),
          ]),
        ).resolves.toEqual([refusedWith(TAKE_OVER), refusedWith(TAKE_OVER)]);
        expect({ starts, stops, held }).toEqual({
          starts: 1,
          stops: [],
          held: null,
        });
      },
      60_000,
    );

    it('tells an open window that Change account needs a takeover after the CLI replaced the service this app started', async () => {
      await spawnService();
      await signsIn(false);
      await endsAndTheCliStartsTheNext();
      givesUp();
      await expect(
        reachesWindow('change-account', [
          (): Promise<unknown> => invoke('change-account'),
          (): Promise<unknown> => vaultPort().status(),
        ]),
      ).resolves.toEqual([refusedWith(TAKE_OVER), refusedWith(TAKE_OVER)]);
    }, 90_000);

    it.each(['connect', 'changeAccount'] as const)(
      'tells a window that %s needs a restart once this app has taken the service over, before any sign-in starts',
      async (action) => {
        await startFromCli();
        const backend = await vaultBackend();
        const channel = action === 'connect' ? 'connect' : 'change-account';
        await expect(
          reachesWindow(channel, [
            (): Promise<unknown> =>
              route.run('window:1', action, (signal) =>
                backend.connectCopilot(
                  signal,
                  () => undefined,
                  action === 'changeAccount',
                ),
              ),
          ]),
        ).resolves.toEqual([refusedWith(RESTART)]);
        expect(ownsService()).toBe(true);
        expect({ authorized, stops }).toEqual({ authorized: 0, stops: [] });
      },
      90_000,
    );

    it('tells a window that a service another app claimed after this one needs a takeover', async () => {
      await startFromCli();
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
      if (!service) throw new Error('The service is not running.');
      const { daemon } = service;
      const { client } = await owner.getDaemonOwnerSession();
      await owner.withDaemonOwnerLeaseReleased(client.identity, () =>
        claimFromAnotherApp(daemon),
      );
      expect(ownsService()).toBe(true);
      await pool?.dispose();
      openPool();
      await expect(
        reachesWindow('connect', [
          (): Promise<unknown> => invoke('connect'),
          (): Promise<unknown> => vaultPort().status(),
        ]),
      ).resolves.toEqual([refusedWith(TAKE_OVER), refusedWith(TAKE_OVER)]);
      givesUp();
      await delay(2_500);
      await expect(
        reachesWindow('connect', [
          (): Promise<unknown> => invoke('connect'),
          (): Promise<unknown> => vaultPort().status(),
        ]),
      ).resolves.toEqual([refusedWith(TAKE_OVER), refusedWith(TAKE_OVER)]);
    }, 120_000);

    it.each([
      [
        'its own service, which ends during the check',
        async (): Promise<void> => {
          await spawnService();
          const own = service;
          afterInspect = (): void => {
            service = undefined;
          };
          clients.push({
            close: async (): Promise<void> => {
              await own?.daemon.stop('test');
            },
          });
        },
      ],
      ['its own service', spawnService],
      ['no service', (): Promise<void> => Promise.resolve()],
      [
        'a service it cannot read',
        async (): Promise<void> => {
          await startFromCli();
          readable = false;
        },
      ],
    ])(
      'names no repair while the app has given up on %s',
      async (_which, arrange) => {
        await arrange();
        givesUp();
        const seen = await reachesWindow('connect', [
          (): Promise<unknown> => invoke('connect'),
          (): Promise<unknown> => vaultPort().status(),
        ]);
        expect(seen).toHaveLength(2);
        for (const { text, code } of seen) {
          expect(text).toMatch(/^Error: Something went wrong/);
          expect([
            REFUSED[RESTART].code,
            REFUSED[TAKE_OVER].code,
          ]).not.toContain(code);
        }
      },
      60_000,
    );

    it('tells a window that a service another running app owns needs a takeover, before the app gives up on it', async () => {
      await startFromAnotherApp();
      await expect(
        reachesWindow('connect', [
          (): Promise<unknown> => invoke('connect'),
          (): Promise<unknown> => vaultPort().status(),
        ]),
      ).resolves.toEqual([refusedWith(TAKE_OVER), refusedWith(TAKE_OVER)]);
      expect(health.isLatched()).toBe(false);
      expect({ starts, stops, held }).toEqual({
        starts: 1,
        stops: [],
        held: null,
      });
    }, 90_000);

    it('only checks until the repair is confirmed: the service keeps running and keeps its owner', async () => {
      await startFromAnotherApp();
      await expect(repairs.check(RESTART)).resolves.toEqual({
        kind: 'confirm',
      });
      await expect(repairs.check(TAKE_OVER)).resolves.toEqual({
        kind: 'confirm',
      });
      expect({ starts, stops, held }).toEqual({
        starts: 1,
        stops: [],
        held: null,
      });
    }, 60_000);

    const ANOTHER_APP_OWNS = { kind: 'refused', outcome: 'another_app_owns' };

    async function answersWithoutChange(answer: object): Promise<void> {
      const before = { starts, claims, stops: [...stops], held };
      for (const repair of [RESTART, TAKE_OVER] as const)
        await expect(repairs.check(repair)).resolves.toEqual(answer);
      expect({ starts, claims, stops, held }).toEqual(before);
    }

    async function learnsThatAnotherAppOwnsIt(): Promise<void> {
      await expect(owner.getDaemonOwnerSession()).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      expect(claims).toBeGreaterThan(0);
    }

    it.each([
      ['the CLI runs the service', startFromCli, 1],
      ['no service runs', (): Promise<void> => Promise.resolve(), 0],
    ] as const)(
      'lets the user confirm while %s, and neither claims nor starts one to find out',
      async (_which, arrange, running) => {
        await arrange();
        await answersWithoutChange({ kind: 'confirm' });
        expect({ starts, claims }).toEqual({ starts: running, claims: 0 });
      },
      60_000,
    );

    it.each(['still runs', 'has quit'])(
      'does not claim the service back to find out when another app that %s claimed it without this app hearing',
      async (state) => {
        await startFromCli();
        await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
        if (!service) throw new Error('The service is not running.');
        const { daemon } = service;
        const { client } = await owner.getDaemonOwnerSession();
        await owner.withDaemonOwnerLeaseReleased(client.identity, () =>
          claimFromAnotherApp(daemon),
        );
        expect(ownsService()).toBe(true);
        await pool?.dispose();
        openPool();
        if (state === 'has quit') {
          const other = children.at(-1);
          if (!other) throw new Error('The other app is not running.');
          await exits(other);
        }
        await answersWithoutChange({ kind: 'confirm' });
      },
      90_000,
    );

    it.each([RESTART, TAKE_OVER] as const)(
      'starts no service when its own one ends while it checks %s',
      async (repair) => {
        await spawnService();
        const own = service;
        afterOwned = async (): Promise<void> => {
          afterOwned = undefined;
          service = undefined;
          await own?.daemon.stop('ended');
        };
        await expect(repairs.check(repair)).resolves.toEqual({
          kind: 'confirm',
        });
        expect({ starts, claims }).toEqual({ starts: 1, claims: 0 });
      },
      60_000,
    );

    it('refuses before the user confirms once it knows that another running app owns the service, and repairs it after that app is gone', async () => {
      const other = await startFromAnotherApp();
      await learnsThatAnotherAppOwnsIt();
      await answersWithoutChange(ANOTHER_APP_OWNS);
      const asked = performance.now();
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('another_app_owns');
      expect(performance.now() - asked).toBeLessThan(15_000);
      await answersWithoutChange(ANOTHER_APP_OWNS);
      await exits(other);
      await answersWithoutChange({ kind: 'confirm' });
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
      await expect(repairs.check(TAKE_OVER)).resolves.toEqual({
        kind: 'clear',
      });
      expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
    }, 120_000);

    it('lets the user confirm when the running app it knows of owned an earlier service', async () => {
      await startFromAnotherApp();
      await learnsThatAnotherAppOwnsIt();
      await answersWithoutChange(ANOTHER_APP_OWNS);
      await endsAndTheCliStartsTheNext();
      await answersWithoutChange({ kind: 'confirm' });
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
    }, 120_000);

    it('says within seconds that another running app owns the service, and still repairs it when that app then quits', async () => {
      const other = await startFromAnotherApp();
      const asked = performance.now();
      await expect(repairs.repair(RESTART)).resolves.toBe('another_app_owns');
      expect(performance.now() - asked).toBeLessThan(15_000);
      expect({ starts, stops, held }).toEqual({
        starts: 1,
        stops: [],
        held: null,
      });
      const repaired = repairs.repair(RESTART);
      await delay(3_000);
      await exits(other);
      await expect(repaired).resolves.toBe('done');
      expect(starts).toBe(2);
      await signsIn(false);
    }, 120_000);

    it.each(['before', 'during'])(
      'refuses while another app holds the service this app once ran, and takes it back when that app quits %s the repair',
      async (quits) => {
        await startFromCli();
        await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
        if (!service) throw new Error('The service is not running.');
        const { daemon } = service;
        const { client } = await owner.getDaemonOwnerSession();
        await owner.withDaemonOwnerLeaseReleased(client.identity, () =>
          claimFromAnotherApp(daemon),
        );
        const other = children.at(-1);
        if (!other) throw new Error('The other app is not running.');
        await expect(owner.getDaemonOwnerSession()).rejects.toMatchObject({
          payload: { kind: 'unauthenticated' },
        });
        await answersWithoutChange(ANOTHER_APP_OWNS);
        await expect(repairs.repair(TAKE_OVER)).resolves.toBe(
          'another_app_owns',
        );
        if (quits === 'before') {
          await exits(other);
          await answersWithoutChange({ kind: 'confirm' });
        }
        const repaired = repairs.repair(TAKE_OVER);
        if (quits === 'during') {
          await delay(3_000);
          await exits(other);
        }
        await expect(repaired).resolves.toBe('done');
        await expect(repairs.check(TAKE_OVER)).resolves.toEqual({
          kind: 'clear',
        });
        expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
      },
      120_000,
    );

    it('restarts a service another app started, even when that app takes longer than one claim to exit, and then Connect and Change account work', async () => {
      const other = await startFromAnotherApp();
      const repaired = repairs.repair(RESTART);
      await delay(7_000);
      expect(stops).toEqual([]);
      await exits(other);
      await expect(repaired).resolves.toBe('done');
      expect({ starts, stops }).toEqual({
        starts: 2,
        stops: ['requested by the owning app'],
      });
      await signsIn(false);
      await signsIn(true);
      await expect(repairs.check(RESTART)).resolves.toEqual({ kind: 'clear' });
    }, 120_000);

    it('takes the service over once the app that started it has exited, without stopping it', async () => {
      const other = await startFromAnotherApp();
      const repaired = repairs.repair(TAKE_OVER);
      await delay(1_000);
      await exits(other);
      await expect(repaired).resolves.toBe('done');
      expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
      await expect(vaultPort().status()).resolves.toMatchObject({
        kind: 'blocked',
        reason: 'absent',
      });
    }, 90_000);

    it('leaves the service to an app that let go of it but is still closing, and takes it over once that app has exited', async () => {
      const { daemon } = await start({ idleGraceMs: 600_000 }, null);
      await claimFromAnotherApp(daemon);
      const connection = clients.at(-1);
      const other = children.at(-1);
      if (!other) throw new Error('The other app is not running.');
      await learnsThatAnotherAppOwnsIt();
      await connection?.close();
      const asked = performance.now();
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('another_app_owns');
      expect(performance.now() - asked).toBeGreaterThan(10_000);
      expect(held).toBeNull();
      expect(other.exitCode).toBeNull();
      const repaired = repairs.repair(TAKE_OVER);
      await delay(3_000);
      await exits(other);
      await expect(repaired).resolves.toBe('done');
      expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
    }, 120_000);

    it('never stops a service that another running app owns', async () => {
      await startFromAnotherApp();
      await expect(repairs.repair(RESTART)).resolves.toBe('another_app_owns');
      expect({ starts, stops, held }).toEqual({
        starts: 1,
        stops: [],
        held: null,
      });
    }, 120_000);

    it('takes a service the CLI started over while the CLI stays connected', async () => {
      const cli = await startFromCli();
      health.setConsumerEnabled('provider_auth', true);
      health.observe({ kind: 'unreachable', reason: 'start_failed' });
      await expect(vaultPort().status()).rejects.toMatchObject({
        repair: TAKE_OVER,
      });
      await expect(repairs.check(TAKE_OVER)).resolves.toEqual({
        kind: 'confirm',
      });
      expect(held).toBeNull();
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
      expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
      expect(cli.signal.aborted).toBe(false);
      await expect(vaultPort().status()).resolves.toMatchObject({
        kind: 'blocked',
        reason: 'absent',
      });
    }, 90_000);

    it('gives usage the reason and repair, and a paired computer the reason only', async () => {
      await startFromCli();
      health.setConsumerEnabled('provider_auth', true);
      health.observe({ kind: 'unreachable', reason: 'start_failed' });
      const refusal: unknown = await vaultPort()
        .status()
        .catch((error: unknown) => error);
      if (!(refusal instanceof Error)) throw new Error('Not refused.');
      let failure = refusal;
      jest.doMock('../connection', () => ({
        copilotConnectionStatus: (): Promise<never> => Promise.reject(failure),
      }));
      const { readCopilotUsageSummary } = await import('../account-usage');
      const read = (): Promise<ProviderUsageSummary> =>
        readCopilotUsageSummary(new AbortController().signal);
      const refused = await read();
      failure = new Error('Copilot runtime is unavailable.');
      const other = await read();
      jest.dontMock('../connection');
      const message = COPILOT_VAULT_REFUSALS[TAKE_OVER];
      expect(refused.errorInfo).toEqual({
        kind: 'service',
        message,
        copilotRepair: TAKE_OVER,
      });
      expect(other.errorInfo).toEqual({ kind: 'service' });
      await jest.isolateModulesAsync(async () => {
        const { projectRemoteControlProviderUsage }: typeof ProjectionModule =
          await import('../../agent-providers/provider-usage-projection');
        const sent = projectRemoteControlProviderUsage(
          { updatedAt: new Date().toISOString(), providers: [refused] },
          { status: null, aiCreditsChosen: false },
        ).providers.find(({ provider }) => provider === 'copilot');
        expect(sent?.error).toEqual({ kind: 'service', message });
      });
    }, 90_000);

    it('restarts a service the CLI started while the CLI stays connected, and then Connect works', async () => {
      await startFromCli();
      await expect(repairs.repair(RESTART)).resolves.toBe('done');
      expect({ starts, stops }).toEqual({
        starts: 2,
        stops: ['requested by the owning app'],
      });
      await signsIn(false);
    }, 90_000);

    it.each([
      [TAKE_OVER, 3],
      [RESTART, 4],
    ] as const)(
      'repairs with %s after its own service ended and the CLI started the next one',
      async (repair, total) => {
        await startFromCli();
        await expect(repairs.repair(RESTART)).resolves.toBe('done');
        await endsAndTheCliStartsTheNext();
        await expect(repairs.repair(repair)).resolves.toBe('done');
        expect(starts).toBe(total);
      },
      90_000,
    );

    it('never stops a service that another app claimed after this one', async () => {
      await startFromCli();
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
      if (!service) throw new Error('The service is not running.');
      const { daemon } = service;
      const { client } = await owner.getDaemonOwnerSession();
      await owner.withDaemonOwnerLeaseReleased(client.identity, () =>
        claimFromAnotherApp(daemon),
      );
      expect(ownsService()).toBe(true);
      await expect(repairs.repair(RESTART)).resolves.toBe('another_app_owns');
      expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
    }, 120_000);

    it('never stops an installed service, which it can still take over', async () => {
      await start({ lifetime: 'service' }, null);
      await expect(repairs.check(RESTART)).resolves.toEqual({
        kind: 'refused',
        outcome: 'service_managed',
      });
      await expect(repairs.repair(RESTART)).resolves.toBe('service_managed');
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
      expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
    }, 90_000);

    it('repairs while the app has given up on the service', async () => {
      const other = await startFromAnotherApp();
      await exits(other);
      health.setConsumerEnabled('provider_auth', true);
      health.observe({ kind: 'unreachable', reason: 'start_failed' });
      expect(health.isLatched()).toBe(true);
      await expect(repairs.repair(RESTART)).resolves.toBe('done');
      expect(health.isLatched()).toBe(false);
      await signsIn(false);
    }, 90_000);

    it.each([
      ['the CLI', startFromCli],
      ['another app', startFromAnotherApp],
    ])(
      'reports %s starting the next service first, and does not stop that one',
      async (_who, startNext) => {
        await startFromCli();
        afterStop = async (): Promise<void> => {
          afterStop = undefined;
          await startNext();
        };
        await expect(repairs.repair(RESTART)).resolves.toBe('lost_race');
        expect({ starts, stops }).toEqual({
          starts: 2,
          stops: ['requested by the owning app'],
        });
      },
      90_000,
    );

    it('answers a window through its two channels, and refuses an unknown repair', async () => {
      const other = await startFromAnotherApp();
      await exits(other);
      const frame = {};
      const event = {
        sender: { id: 1, isDestroyed: (): boolean => false, mainFrame: frame },
        senderFrame: frame,
      };
      const invoke = (channel: string, repair: unknown): Promise<unknown> => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`${channel} has no handler.`);
        return handler(event, repair);
      };
      for (const channel of [
        'copilot-connection:repair-check',
        'copilot-connection:repair',
      ])
        for (const unknown of [undefined, 'reinstall'])
          await expect(invoke(channel, unknown)).rejects.toThrow(
            'Unknown background service repair.',
          );
      expect({ starts, stops, changed }).toEqual({
        starts: 1,
        stops: [],
        changed: 0,
      });
      await expect(
        invoke('copilot-connection:repair', TAKE_OVER),
      ).resolves.toBe('done');
      expect(changed).toBe(1);
      await expect(
        invoke('copilot-connection:repair-check', TAKE_OVER),
      ).resolves.toEqual({ kind: 'clear' });
    }, 90_000);

    it('refuses while a sign-in runs, and admits no sign-in while it repairs', async () => {
      const other = await startFromAnotherApp();
      await exits(other);
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
      const entered = Promise.withResolvers<void>();
      const leave = Promise.withResolvers<void>();
      const setup = route.run('window:1', 'connect', async () => {
        entered.resolve();
        await leave.promise;
      });
      await entered.promise;
      await expect(repairs.check(RESTART)).resolves.toEqual({
        kind: 'refused',
        outcome: 'setup_running',
      });
      await expect(repairs.repair(RESTART)).resolves.toBe('setup_running');
      expect(stops).toEqual([]);
      leave.resolve();
      await setup;
      const repaired = repairs.repair(RESTART);
      await expect(
        route.run('window:2', 'connect', () => Promise.resolve()),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(repaired).resolves.toBe('done');
      await signsIn(false);
    }, 90_000);

    describe('with the sealed import switched off for this OS', () => {
      beforeEach(async () => {
        health.stop();
        await pool?.dispose();
        sealedImport = false;
        const work = (): Promise<string> => {
          authorized += 1;
          return Promise.resolve('served');
        };
        jest.doMock('../connection', () => ({
          connectCopilot: work,
          disconnectCopilot: work,
          readCopilotAccount: work,
          listCopilotModels: work,
        }));
        await load();
      }, 60_000);

      afterEach(() => {
        jest.dontMock('../connection');
      });

      const connects = (): Promise<unknown> => invoke('connect');

      it.each(['change-account', 'models', 'account', 'disconnect'])(
        'names the takeover for %s while the CLI runs the service, and admits it after one',
        async (channel) => {
          await startFromCli();
          givesUp();
          const uses = (): Promise<unknown> => invoke(channel);
          await expect(reachesWindow(channel, [uses])).resolves.toEqual([
            refusedWith(TAKE_OVER),
          ]);
          expect({ authorized, held }).toEqual({ authorized: 0, held: null });
          await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
          await uses();
          expect(authorized).toBeGreaterThan(0);
          expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
        },
        90_000,
      );

      it('names the takeover for a service the CLI started after this app ran its own, and repairs it without a stop', async () => {
        await spawnService();
        await expect(connects()).resolves.toBe('served');
        await endsAndTheCliStartsTheNext();
        givesUp();
        await expect(reachesWindow('connect', [connects])).resolves.toEqual([
          refusedWith(TAKE_OVER),
        ]);
        await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
        await expect(connects()).resolves.toBe('served');
        expect({ starts, stops }).toEqual({ starts: 2, stops: [] });
      }, 90_000);

      it('takes an installed service over, and refuses to restart it', async () => {
        await start({ lifetime: 'service' }, null);
        givesUp();
        await expect(reachesWindow('connect', [connects])).resolves.toEqual([
          refusedWith(TAKE_OVER),
        ]);
        await expect(repairs.check(RESTART)).resolves.toEqual({
          kind: 'refused',
          outcome: 'service_managed',
        });
        await expect(repairs.repair(RESTART)).resolves.toBe('service_managed');
        expect(held).toBeNull();
        await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
        await expect(connects()).resolves.toBe('served');
        expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
      }, 90_000);

      it.each([TAKE_OVER, RESTART] as const)(
        'names the takeover while the CLI runs the service, and %s makes Connect work without a stop',
        async (repair) => {
          const cli = await startFromCli();
          givesUp();
          await expect(reachesWindow('connect', [connects])).resolves.toEqual([
            refusedWith(TAKE_OVER),
          ]);
          await expect(repairs.check(repair)).resolves.toEqual({
            kind: 'confirm',
          });
          expect({ authorized, starts, stops, held }).toEqual({
            authorized: 0,
            starts: 1,
            stops: [],
            held: null,
          });
          await expect(repairs.repair(repair)).resolves.toBe('done');
          expect(ownsService()).toBe(true);
          await expect(connects()).resolves.toBe('served');
          await expect(repairs.check(repair)).resolves.toEqual({
            kind: 'clear',
          });
          expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
          expect(cli.signal.aborted).toBe(false);
        },
        90_000,
      );

      it('leaves a service another running app owns alone, and says so', async () => {
        await startFromAnotherApp();
        await expect(reachesWindow('connect', [connects])).resolves.toEqual([
          refusedWith(TAKE_OVER),
        ]);
        for (const repair of [TAKE_OVER, RESTART] as const)
          await expect(repairs.repair(repair)).resolves.toBe(
            'another_app_owns',
          );
        expect({ authorized, starts, stops, held }).toEqual({
          authorized: 0,
          starts: 1,
          stops: [],
          held: null,
        });
      }, 120_000);
    });

    const refusal = (): Error =>
      Object.assign(new Error('pilot at /Users/pilot was refused'), {
        name: 'CanopyClientError',
        payload: {
          kind: 'permission_denied',
          code: 'core.runtime.refused',
          message: 'pilot at /Users/pilot was refused',
          details: { login: 'pilot' },
          retry: { kind: 'never' },
        },
      });
    const REFUSAL = {
      error: 'CanopyClientError',
      kind: 'permission_denied',
      code: 'core.runtime.refused',
    };

    it.each([
      [
        'claim_unavailable',
        TAKE_OVER,
        async (): Promise<void> => {
          await startFromCli();
          claimError = refusal;
        },
        REFUSAL,
      ],
      [
        'did_not_stop',
        RESTART,
        async (): Promise<void> => {
          await startFromCli();
          attachError = refusal;
        },
        REFUSAL,
      ],
      [
        'did_not_start',
        TAKE_OVER,
        (): Promise<void> => {
          attachError = refusal;
          return Promise.resolve();
        },
        REFUSAL,
      ],
      [
        'did_not_start',
        RESTART,
        (): Promise<void> => {
          attachError = (): Error =>
            Object.assign(new Error('connect /Users/pilot/r.sock'), {
              code: 'ECONNREFUSED',
            });
          return Promise.resolve();
        },
        { error: 'Error', code: 'ECONNREFUSED' },
      ],
    ] as const)(
      'logs %s after %s with the name, kind and code of what the failed step met, and nothing else of it',
      async (outcome, repair, arrange, facts) => {
        await arrange();
        await expect(repairs.repair(repair)).resolves.toBe(outcome);
        expect(logged).toEqual([
          [
            'warn',
            '[copilot] background service repair failed',
            { repair, outcome, ...facts },
          ],
        ]);
      },
      90_000,
    );

    it('logs what the claim met when the stop was never sent', async () => {
      await startFromCli();
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('done');
      if (!service) throw new Error('The service is not running.');
      const { daemon } = service;
      const { client } = await owner.getDaemonOwnerSession();
      await owner.withDaemonOwnerLeaseReleased(client.identity, () =>
        claimFromAnotherApp(daemon),
      );
      claimError = refusal;
      logged = [];
      await expect(repairs.repair(RESTART)).resolves.toBe('did_not_stop');
      expect(stops).toEqual([]);
      expect(logged).toEqual([
        [
          'warn',
          '[copilot] background service repair failed',
          {
            repair: RESTART,
            outcome: 'did_not_stop',
            error: 'CanopyClientError',
            kind: 'unauthenticated',
          },
        ],
      ]);
    }, 120_000);

    it('logs a check that cannot read the service, and still answers it', async () => {
      await startFromCli();
      readable = false;
      await expect(repairs.check(RESTART)).resolves.toEqual({
        kind: 'confirm',
      });
      expect(logged).toEqual([
        [
          'warn',
          '[copilot] background service repair check failed',
          {
            repair: RESTART,
            error: 'CanopyClientError',
            kind: 'unavailable',
          },
        ],
      ]);
    }, 90_000);

    it('logs no error for a restart that ends well', async () => {
      await startFromCli();
      await expect(repairs.repair(RESTART)).resolves.toBe('done');
      expect(logged).toEqual([
        [
          'info',
          '[copilot] background service repaired',
          { repair: RESTART, outcome: 'done' },
        ],
      ]);
    }, 90_000);

    it('starts no repair while the app may not start a service, and ends one when the app quits', async () => {
      await startFromAnotherApp();
      startsAllowed = false;
      await expect(repairs.check(RESTART)).resolves.toEqual({
        kind: 'refused',
        outcome: 'not_allowed_now',
      });
      await expect(repairs.repair(RESTART)).resolves.toBe('not_allowed_now');
      startsAllowed = true;
      const repaired = repairs.repair(RESTART);
      await delay(500);
      quit.abort();
      await expect(repaired).resolves.toBe('not_allowed_now');
      expect({ starts, stops }).toEqual({ starts: 1, stops: [] });
    }, 90_000);
  });

  describe('why a Copilot service repair failed (CAN-11131)', () => {
    const SERVICE: PublishedCopilotService = { pid: 1, startIdentity: 'one' };
    const answers =
      <T>(value: T): (() => Promise<T>) =>
      () =>
        Promise.resolve(value);

    function repairsWith(
      overrides: Partial<CopilotServiceRepairPorts<PublishedCopilotService>>,
    ): { repairs: CopilotServiceRepairs; calls: string[]; ends: string[] } {
      const calls: string[] = [];
      const ends: string[] = [];
      const repairs = createCopilotServiceRepairs<PublishedCopilotService>(
        {
          allowed: () => true,
          setupRunning: () => false,
          holdSetups: () => ({
            release: (end): Promise<void> => {
              ends.push(end);
              return Promise.resolve();
            },
          }),
          readiness: () => Promise.resolve('unproven'),
          serves: () => Promise.resolve(false),
          needsServiceOfThisApp: () => true,
          published: () => Promise.resolve(SERVICE),
          owned: () => Promise.resolve(true),
          otherOwner: () => 'none',
          claim: () => Promise.resolve('claimed'),
          claims: () => 0,
          requestStop: () => {
            calls.push('stop');
            return Promise.resolve('sent');
          },
          released: () => Promise.resolve(true),
          attach: () => {
            calls.push('attach');
            return Promise.resolve();
          },
          report: () => undefined,
          reportCheck: () => undefined,
          ...overrides,
        },
        new AbortController().signal,
      );
      return { repairs, calls, ends };
    }

    it.each<
      [
        CopilotServiceRepairOutcome,
        string,
        Partial<CopilotServiceRepairPorts<PublishedCopilotService>>,
        string,
      ]
    >([
      [
        'did_not_stop',
        'an older service that offers no stop',
        { requestStop: answers('not_sent') },
        'service_kept',
      ],
      [
        'another_app_owns',
        'a service another app claimed after this one',
        { requestStop: answers('another_app_owns') },
        'service_kept',
      ],
      [
        'did_not_stop',
        'a service that outlives the wait',
        { released: answers(false) },
        'service_kept',
      ],
      [
        'claim_unavailable',
        'a service that takes no claim',
        {
          owned: answers(false),
          claim: answers('claim_unavailable'),
        },
        'service_kept',
      ],
      [
        'did_not_start',
        'a repair that breaks off',
        {
          published: (): Promise<never> =>
            Promise.reject(new Error('unreadable')),
        },
        'service_kept',
      ],
      [
        'did_not_start',
        'a Copilot sign-in that this service never holds',
        { needsServiceOfThisApp: (): boolean => false },
        'service_kept',
      ],
    ])('answers %s for %s', async (outcome, _case, overrides, end) => {
      const { repairs, ends } = repairsWith(overrides);
      await expect(repairs.repair(RESTART)).resolves.toBe(outcome);
      expect(ends).toEqual([end]);
    });

    const STEP = {
      claim: new Error('claim'),
      attach: new Error('attach'),
      read: new Error('read'),
      stop: new Error('stop'),
      release: new Error('release'),
    };
    const failing =
      <T>(
        error: Error,
        value: T,
      ): ((
        service: PublishedCopilotService,
        signal: AbortSignal,
        failed: (error: unknown) => void,
      ) => Promise<T>) =>
      (_service, _signal, failed) => {
        failed(error);
        return Promise.resolve(value);
      };
    const attachFails = (): Promise<never> => Promise.reject(STEP.attach);
    const readFails = (): Promise<never> => Promise.reject(STEP.read);

    it.each<
      [
        CopilotServiceRepairOutcome,
        string,
        Partial<CopilotServiceRepairPorts<PublishedCopilotService>>,
        Error | undefined,
      ]
    >([
      [
        'claim_unavailable',
        'the claim',
        {
          owned: answers(false),
          claim: failing(STEP.claim, 'claim_unavailable'),
        },
        STEP.claim,
      ],
      [
        'did_not_stop',
        'the stop, not the attach before it',
        {
          attach: attachFails,
          requestStop: failing(STEP.stop, 'not_sent'),
        },
        STEP.stop,
      ],
      [
        'did_not_stop',
        'the stop, not the wait after it',
        {
          requestStop: failing(STEP.stop, 'sent'),
          released: failing(STEP.release, false),
        },
        STEP.stop,
      ],
      [
        'did_not_stop',
        'the stop, not the claim after it',
        {
          requestStop: (_service, _signal, failed): Promise<'not_sent'> => {
            failed(STEP.stop);
            failed(STEP.claim);
            return Promise.resolve('not_sent');
          },
        },
        STEP.stop,
      ],
      [
        'did_not_stop',
        'the wait for a service that took the stop',
        {
          released: failing(STEP.release, false),
        },
        STEP.release,
      ],
      [
        'did_not_stop',
        'no step when the service offers no stop',
        {
          attach: attachFails,
          requestStop: answers('not_sent'),
        },
        undefined,
      ],
      [
        'did_not_start',
        'the attach, not the stop before it',
        {
          attach: attachFails,
          requestStop: failing(STEP.stop, 'sent'),
        },
        STEP.attach,
      ],
      [
        'did_not_start',
        'the Copilot connection once the service answers it',
        {
          attach: attachFails,
          readiness: (_repair, failed): Promise<CopilotReadiness> => {
            failed(STEP.read);
            return Promise.resolve('unproven');
          },
        },
        STEP.read,
      ],
      [
        'done',
        'no step when the connection drops on a stop that works',
        {
          requestStop: failing(STEP.stop, 'sent'),
        },
        undefined,
      ],
    ])(
      'reports %s with the error of %s',
      async (outcome, _which, ports, error) => {
        const reported: unknown[][] = [];
        let stopped = false;
        const { released = answers(true) } = ports;
        const { repairs } = repairsWith({
          ...(outcome === 'done' && {
            readiness: (): Promise<CopilotReadiness> =>
              Promise.resolve(stopped ? 'ready' : 'unproven'),
          }),
          ...ports,
          released: (...asked) => {
            stopped = true;
            return released(...asked);
          },
          report: (...entry) => void reported.push(entry),
        });
        await expect(repairs.repair(RESTART)).resolves.toBe(outcome);
        expect(reported).toHaveLength(1);
        expect(reported[0]?.slice(0, 2)).toEqual([RESTART, outcome]);
        expect(reported[0]?.[2]).toBe(error);
      },
    );

    it('starts the next service when the running one exits during the claim', async () => {
      let published: PublishedCopilotService | null = SERVICE;
      const { repairs, calls } = repairsWith({
        readiness: () => Promise.resolve(published ? 'unproven' : 'ready'),
        published: () => Promise.resolve(published),
        owned: () => Promise.resolve(false),
        claim: () => {
          published = null;
          return Promise.resolve('claim_unavailable');
        },
      });
      await expect(repairs.repair(RESTART)).resolves.toBe('done');
      expect(calls).toEqual(['attach']);
    });

    it.each([
      [RESTART, 'done', 'unavailable', ['attach', 'stop', 'attach']],
      [TAKE_OVER, 'done', 'unavailable', ['attach']],
      [TAKE_OVER, 'did_not_start', 'held_elsewhere', ['attach']],
    ] as const)(
      'answers %s with %s while the Copilot connection reads %s after the attach',
      async (repair, outcome, first, expected) => {
        let answers: CopilotReadiness[] =
          repair === RESTART ? ['unproven', 'unproven'] : ['unavailable'];
        const { repairs, calls } = repairsWith({
          readiness: () => Promise.resolve(answers.shift() ?? 'ready'),
          released: () => {
            answers = [first, first];
            return Promise.resolve(true);
          },
          claim: () => {
            answers = [first, first];
            return Promise.resolve('claimed');
          },
          owned: () => Promise.resolve(repair === RESTART),
        });
        await expect(repairs.repair(repair)).resolves.toBe(outcome);
        expect(calls).toEqual(expected);
      },
    );

    it('refuses when the app hears during the check that another running app owns the service', async () => {
      let known: 'none' | 'running' = 'none';
      const { repairs } = repairsWith({
        otherOwner: () => known,
        serves: () => {
          known = 'running';
          return Promise.resolve(false);
        },
      });
      await expect(repairs.check(TAKE_OVER)).resolves.toEqual({
        kind: 'refused',
        outcome: 'another_app_owns',
      });
    });

    it('answers another_app_owns when another app takes the service during a takeover', async () => {
      let known: 'none' | 'running' = 'none';
      const { repairs, calls } = repairsWith({
        otherOwner: () => known,
        readiness: () => Promise.resolve('held_elsewhere'),
        attach: () => {
          known = 'running';
          return Promise.resolve();
        },
      });
      await expect(repairs.repair(TAKE_OVER)).resolves.toBe('another_app_owns');
      expect(calls).toEqual([]);
    });

    it.each<
      [string, Partial<CopilotServiceRepairPorts<PublishedCopilotService>>]
    >([
      ['the running service cannot be read yet', { published: readFails }],
      ['its owner cannot be read', { owned: readFails }],
      ['the probe of the service fails', { serves: readFails }],
    ])(
      'lets the user confirm when %s, and reports why once',
      async (_case, ports) => {
        const reported: unknown[][] = [];
        const { repairs } = repairsWith({
          ...ports,
          reportCheck: (...entry) => void reported.push(entry),
        });
        await expect(repairs.check(RESTART)).resolves.toEqual({
          kind: 'confirm',
        });
        expect(reported).toEqual([[RESTART, STEP.read]]);
      },
    );

    it('reports nothing for a check that every read answers', async () => {
      const reported: unknown[][] = [];
      const { repairs } = repairsWith({
        reportCheck: (...entry) => void reported.push(entry),
      });
      await expect(repairs.check(RESTART)).resolves.toEqual({
        kind: 'confirm',
      });
      expect(reported).toEqual([]);
    });

    it('answers did_not_start when no service comes back, after one stop', async () => {
      let published: PublishedCopilotService | null = SERVICE;
      const { repairs, calls, ends } = repairsWith({
        readiness: () =>
          Promise.resolve(published ? 'unproven' : 'unavailable'),
        published: () => Promise.resolve(published),
        released: () => {
          published = null;
          return Promise.resolve(true);
        },
      });
      await expect(repairs.repair(RESTART)).resolves.toBe('did_not_start');
      expect(calls).toEqual(['attach', 'stop', 'attach', 'attach']);
      expect(ends).toEqual(['service_replaced']);
    });

    it("starts the next service itself when another connection's failed start answered it, after one stop", async () => {
      let published: PublishedCopilotService | null = SERVICE;
      const calls: string[] = [];
      const { repairs, ends } = repairsWith({
        readiness: () =>
          Promise.resolve(
            published === SERVICE
              ? 'unproven'
              : published
                ? 'ready'
                : 'unavailable',
          ),
        published: () => Promise.resolve(published),
        requestStop: () => {
          calls.push('stop');
          published = null;
          return Promise.resolve('sent');
        },
        attach: () => {
          calls.push('attach');
          if (published) return Promise.resolve();
          if (calls.at(-2) === 'stop')
            return Promise.reject(new Error('Core launch failed.'));
          published = { pid: 2, startIdentity: 'two' };
          return Promise.resolve();
        },
      });
      await expect(repairs.repair(RESTART)).resolves.toBe('done');
      expect(calls).toEqual(['attach', 'stop', 'attach', 'attach']);
      expect(ends).toEqual(['service_replaced']);
    });

    it.each([
      ['service_replaced', 0],
      ['service_kept', 1],
    ] as const)(
      'drops the cancel retries of a lost sign-in while it repairs, and after %s sends %i more',
      async (end, sent) => {
        jest.useFakeTimers();
        try {
          let reachable = false;
          let cancels = 0;
          const route = createCopilotConnectionDaemonRoute({
            daemonHeldElsewhere: () => Promise.resolve(false),
            sessions: {
              run: (operation) => {
                if (reachable && operation.endsWith('.cancel')) cancels += 1;
                return Promise.reject(new Error('unreachable'));
              },
            },
          });
          await expect(
            route.run('window:1', 'connect', () => Promise.resolve()),
          ).rejects.toThrow();
          const hold = route.holdSetups();
          expect(route.holdSetups()).toBeNull();
          reachable = true;
          await jest.advanceTimersByTimeAsync(60_000);
          expect(cancels).toBe(0);
          const released = hold?.release(end);
          await jest.advanceTimersByTimeAsync(0);
          await released;
          expect(cancels > 0 ? 1 : 0).toBe(sent);
          await route.abortAll();
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it('runs one repair at a time and shares its outcome with a second request', async () => {
      const { repairs, calls } = repairsWith({
        released: () => Promise.resolve(false),
      });
      await expect(
        Promise.all([repairs.repair(RESTART), repairs.repair(RESTART)]),
      ).resolves.toEqual(['did_not_stop', 'did_not_stop']);
      expect(calls.filter((call) => call === 'stop')).toHaveLength(1);
    });
  });
}
