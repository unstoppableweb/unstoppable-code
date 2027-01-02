import { standIn } from '@canopy/core-runtime/platform/testing';
import type * as SeedHandoffModule from '../seed-handoff';
import type * as DaemonAccessModule from '../../canopy-runtime/electron-daemon-access';
import type * as DaemonHealthModule from '../../canopy-runtime/electron-daemon-health';
import type * as PreferencesStoreModule from '../../lib/preferences-store';
import type * as CoreClientNodeModule from '@canopy/core-client/node';
import type * as DeviceFlowModule from '@canopy/desktop-shared/node/copilot/device-flow';
import type { copilotSignInForDaemon } from '../../canopy-runtime/daemon-copilot-sign-in';
import type { ElectronDaemonConnectionService } from '../../canopy-runtime/electron-daemon-connection';
import type { beginCopilotMigrationBarrier } from '../grant-authority';
import type { createCopilotVaultConnection } from '../vault-connection';
import type {
  CopilotConnectionBackend,
  createCopilotConnectionProxy,
} from '../connection-proxy';
import type { createCopilotVaultDaemonPort } from '../daemon-copilot-vault-route';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import type { CopilotConnectionStatus } from '@canopy/desktop-shared/types/copilot-connection';
import type { CopilotVaultGrant } from '@canopy/core-runtime/node/vault';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type {
  CopilotCallbackReply,
  CopilotCallbackRequest,
  CopilotRecipientResult,
} from '@canopy/protocol/copilot-recipient';
import type { CopilotLocalExecution } from '@canopy/copilot-recipient/local-host';
import type { FakeSecretProtection } from '@canopy/core-runtime/platform/testing';
import type { RunningCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import type { CopilotNativeFixture } from '../../../../../../packages/copilot-recipient/src/__tests__/helpers/copilot';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { CopilotCredentialRead } from '../credential-store';

const anyOf = (type: unknown): unknown => expect.any(type);

interface Provider {
  readonly purposes: string[];
  readonly approvals: (CopilotCallbackReply | 'rejected')[];
  readonly replies: CopilotCallbackReply[];
  asks: readonly CopilotCallbackRequest[];
  native?: CopilotNativeFixture;
  setupProbe?: () => Promise<void>;
  entered?: () => void;
  hold: boolean;
}

type SeedPort = SeedHandoffModule.CopilotSeedImportPort;
type Vault = Parameters<typeof createCopilotVaultConnection>[0];

interface WorldOptions {
  readonly legacy?: boolean;
  readonly locked?: boolean;
  readonly failedRead?: boolean;
  readonly bound?: boolean;
  readonly proofs?: { peer: boolean; server: boolean };
  readonly sealSecret?: Buffer;
  readonly ownsDaemon?: boolean;
  readonly heldElsewhere?: boolean;
  readonly daemonSecure?: string;
  readonly composed?: boolean;
  readonly staleView?: boolean;
  readonly legacyConnect?: Promise<void>;
  readonly blocked?: () => 'busy' | 'unavailable' | undefined;
  readonly pool?: (
    authorityId: string,
    attach: () => Promise<ElectronDaemonClient>,
  ) => ElectronDaemonConnectionService<ElectronDaemonClient>;
  readonly authorize?: (
    signal: AbortSignal,
    attempt: number,
  ) => Promise<CopilotVaultGrant>;
  readonly importSealed?: (
    real: SeedPort['importSealed'],
    ...args: Parameters<SeedPort['importSealed']>
  ) => ReturnType<SeedPort['importSealed']>;
  readonly recoverImport?: (
    real: SeedPort['recoverImport'],
  ) => ReturnType<SeedPort['recoverImport']>;
}

interface World {
  proxy: ReturnType<typeof createCopilotConnectionProxy>;
  vault: ReturnType<typeof createCopilotVaultConnection>;
  handoff: ReturnType<typeof SeedHandoffModule.createCopilotSeedHandoff>;
  port: ReturnType<typeof createCopilotVaultDaemonPort>;
  count: { authorized: number; settled: number; synced: number };
  answers: unknown[];
  trace: string[];
  predecessors: (string | null)[];
  legacyPath: string;
  imports: () => number;
  connect: (changeAccount?: boolean) => Promise<CopilotConnectionStatus>;
  readLegacy: () => Promise<CopilotCredentialRead>;
  legacy: () => Promise<string>;
  restart: () => Promise<void>;
  reattached: () => Promise<void>;
}

const StoredSelectionSchema = z.object({
  preferences: z.object({ copilotVaultSelection: z.unknown() }).optional(),
});

const INSTALLED: CopilotConnectionStatus = {
  supported: true,
  installed: true,
  enabled: false,
  version: '1.0.0',
  phase: 'idle',
  account: null,
};

function unversionedGrant(): Omit<CopilotVaultGrant, 'version'> {
  const now = Date.now();
  return {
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

const grant = (): CopilotVaultGrant => ({
  version: 1,
  ...unversionedGrant(),
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function registerDaemonCopilotVaultGoldenSuite(): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;
  posix('Copilot sign-in kept by the background service', () => {
    const IMPORT = 'core.vault.copilot.import';
    const MOVING = 'CopilotSignInMovingError';
    const PILOT = { phase: 'connected', account: { login: 'pilot' } };
    const LEGACY = { account: { login: 'legacy' } };
    let root = '';
    let daemon: RunningCanopyDaemon | undefined;
    const clients: { close(): Promise<void> }[] = [];
    const pools: { dispose(): Promise<void> }[] = [];
    let provider: Provider;
    let keys: FakeSecretProtection | undefined;
    const legacyCalls: string[] = [];
    const live = (): AbortSignal => new AbortController().signal;
    const quiet = (): void => undefined;

    beforeEach(async () => {
      const { mkdtemp, realpath } = await import('node:fs/promises');
      root = await realpath(await mkdtemp(join(tmpdir(), 'copilot-vault-')));
      provider = {
        purposes: [],
        approvals: [],
        replies: [],
        asks: [],
        hold: false,
      };
      keys = undefined;
      legacyCalls.length = 0;
    });
    afterEach(async () => {
      const { rm } = await import('node:fs/promises');
      jest.restoreAllMocks();
      try {
        try {
          await Promise.all(pools.splice(0).map((pool) => pool.dispose()));
        } finally {
          await Promise.all(clients.splice(0).map((client) => client.close()));
        }
      } finally {
        try {
          await daemon?.stop('test');
        } finally {
          daemon = undefined;
          await rm(root, { recursive: true, force: true });
        }
      }
    });

    async function startDaemon(
      secret: Buffer,
      secure: string,
      composed: boolean,
      restarted: boolean,
    ): Promise<RunningCanopyDaemon> {
      const { startCanopyDaemon } =
        await import('../../../../../core-daemon/src/daemon');
      const { createDaemonCopilotPolicyStore } =
        await import('../../../../../core-daemon/src/copilot-vault-connection');
      const { createFakeSecretProtection } =
        await import('@canopy/core-runtime/platform/testing');
      const kit = (keys ??= createFakeSecretProtection({
        backend: 'macos_keychain',
      }));
      const policies = createDaemonCopilotPolicyStore();
      const turn = async (
        context: CopilotLocalExecution,
      ): Promise<CopilotRecipientResult> => {
        const ask = (
          request: CopilotCallbackRequest,
        ): Promise<CopilotCallbackReply> => context.callback(request);
        await ask({ kind: 'notice', name: 'session', sessionId: 'session-1' });
        provider.entered?.();
        if (provider.hold)
          await new Promise<never>((_resolve, reject) => {
            context.signal.addEventListener(
              'abort',
              () => reject(new Error('Cancelled.')),
              { once: true },
            );
          });
        for (const request of provider.asks)
          provider.replies.push(await ask(request));
        if (provider.asks.length > 0)
          context.emit({
            kind: 'patch',
            patch: {
              type: 'canopy_assistant_patch',
              provider: 'copilot',
              messageId: 'message-1',
              timestamp: 1,
              revision: 1,
              patches: [{ index: 0, block: { type: 'text', text: 'ran ls' } }],
            },
          });
        const reply = await ask({
          kind: 'approval',
          toolCallId: 'call-1',
          toolName: 'shell',
          argumentsJson: JSON.stringify({ command: 'ls' }),
        }).catch((error: unknown): 'rejected' => {
          expect(error).toMatchObject({
            message: 'Copilot recipient unavailable.',
          });
          return 'rejected';
        });
        provider.approvals.push(reply);
        const allowed =
          reply !== 'rejected' && reply.kind === 'approval' && reply.allow;
        return {
          kind: 'turn',
          sessionId: 'session-1',
          text: allowed ? 'ran ls' : 'denied',
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        };
      };
      const composition: NonNullable<
        Parameters<typeof startCanopyDaemon>[0]['copilotSealedImport']
      > = {
        identity: {
          brand: 'canopy',
          build: 'test',
          sourceFlavor: 'canopy-internal',
          sourceMode: 'development',
        },
        policies,
        runtime: {
          capable: () => true,
          classifyProbeFailure: () => 'network',
          refresh: () => Promise.reject(new Error('No refresh is due.')),
          start: async () => {
            const { native } = provider;
            if (native) {
              const { bindCopilotLocalRuntime } =
                await import('@canopy/copilot-recipient/local-driver');
              return bindCopilotLocalRuntime(
                {
                  identity: { runtimeId: 'provider', pid: 123, started: 1 },
                  exited: native.runtime.exited,
                  isClosed: () => false,
                  close: native.runtime.close,
                  client: {
                    ...native.runtime.client,
                    rpc: {
                      models: { list: jest.fn() },
                      account: { getQuota: jest.fn() },
                    },
                  },
                },
                {
                  workingDirectory: root,
                  configDirectory: root,
                  tools: [{ name: 'app_tool' }],
                },
              );
            }
            return {
              identity: { runtimeId: 'provider', pid: 123, started: 1 },
              isClosed: () => false,
              exited: new Promise<void>(() => undefined),
              close: () => Promise.resolve(),
              async execute(purpose, context) {
                context.admit();
                await context.token();
                context.admit();
                provider.purposes.push(purpose);
                switch (purpose) {
                  case 'setup-probe':
                    await provider.setupProbe?.();
                    return { kind: 'setup-probe', available: true };
                  case 'models':
                    return {
                      kind: 'models',
                      models: [
                        {
                          id: 'gpt-5',
                          name: 'GPT-5',
                          supportsVision: true,
                          reasoningEfforts: ['none'],
                        },
                      ],
                    };
                  case 'quota':
                    return {
                      kind: 'quota',
                      snapshots: [
                        {
                          id: 'premium_interactions',
                          remainingPercentage: 75,
                          unlimited: false,
                        },
                      ],
                    };
                  case 'turn':
                    return turn(context);
                }
              },
            };
          },
        },
      };
      daemon = await startCanopyDaemon({
        dataRoot: root,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: secure,
        coworkManagedDirName: '.canopy',
        environment: process.env,
        ownerSecret: secret,
        secretProtectionFor: () => kit.port,
        copilotSealedImportTestSwitch: { [process.platform]: true },
        ...(composed && { copilotSealedImport: composition }),
        ...(restarted && { copilotPilotTestProcess: {} }),
      });
      return daemon;
    }

    async function connect(
      running: RunningCanopyDaemon,
      secret: Buffer,
      proofs: { peer: boolean; server: boolean } = { peer: true, server: true },
      sealSecret: Buffer,
    ): Promise<ElectronDaemonClient> {
      const { createHash } = await import('node:crypto');
      const { readFile } = await import('node:fs/promises');
      const { connectCanopyClient } = await import('@canopy/core-client/node');
      const { CanopyClientError } = await import('@canopy/core-client');
      const { CANOPY_RUNTIME_QUERY_DEFINITIONS } =
        await import('@canopy/core-runtime');
      const {
        createCanopyDaemonServerProof,
        createCanopyDesktopPeerProof,
        deriveVaultSeedKey,
        sealVaultFamilySeed,
      } = await import('@canopy/core-transport');
      const protocol = await import('@canopy/protocol/canopy-core');
      const hash = createHash('sha256').update(root).digest('hex');
      const client = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: running.descriptor.endpoint.path,
          auth: {
            secret: await readFile(running.descriptor.tokenRef, 'utf8').catch(
              (error: unknown): never => {
                if (Reflect.get(Object(error), 'code') !== 'ENOENT')
                  throw error;
                throw new CanopyClientError({
                  kind: 'unavailable',
                  message: 'The daemon is not running.',
                  retry: { kind: 'same_request' },
                });
              },
            ),
            dataRootHash: hash,
          },
        },
        ...(proofs.peer && {
          desktopPeerProof: (connection: string): string =>
            createCanopyDesktopPeerProof(secret, connection, hash),
        }),
        ...(proofs.server && {
          serverIdentity: {
            challenge: (): string => randomBytes(32).toString('base64url'),
            verify: (
              connection: string,
              challenge: string,
              proof: string,
            ): boolean =>
              proof ===
              createCanopyDaemonServerProof(
                secret,
                connection,
                hash,
                challenge,
              ),
            seal: async (
              family: string,
              generation: string,
              material: Uint8Array,
            ): Promise<string> =>
              sealVaultFamilySeed({
                key: await deriveVaultSeedKey(sealSecret, hash, family),
                family,
                generation,
                material,
              }),
          },
        }),
        clientName: 'electron-main-copilot-vault-golden',
        clientVersion: '0',
        definitions: {
          queries: {
            ...CANOPY_RUNTIME_QUERY_DEFINITIONS,
            ...protocol.CORE_VAULT_COPILOT_CONNECTION_QUERY_DEFINITIONS,
          },
          instructions: {
            ...protocol.CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
            ...protocol.CORE_VAULT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
            ...protocol.CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS,
            ...protocol.CORE_AGENT_COPILOT_RECIPIENT_INSTRUCTION_DEFINITIONS,
          },
          streams: protocol.CORE_AGENT_COPILOT_RECIPIENT_STREAM_DEFINITIONS,
        },
      });
      clients.push(client);
      return client;
    }

    async function selection(): Promise<
      Pick<PreferencesData, 'copilotVaultSelection'>
    > {
      const { readFile } = await import('node:fs/promises');
      const { CopilotHostSelectionSchema } =
        await import('@canopy/protocol/copilot-selection');
      const text = await readFile(join(root, 'preferences.json'), 'utf8').catch(
        (error: unknown): string => {
          if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
          return '{}';
        },
      );
      const value = StoredSelectionSchema.parse(JSON.parse(text)).preferences
        ?.copilotVaultSelection;
      return value === undefined
        ? {}
        : {
            copilotVaultSelection:
              CopilotHostSelectionSchema.safeParse(value).data ?? null,
          };
    }
    const selected = async (): Promise<
      PreferencesData['copilotVaultSelection']
    > => (await selection()).copilotVaultSelection;

    async function world(options: WorldOptions = {}): Promise<World> {
      const route = await import('../daemon-copilot-vault-route');
      const vaultConnection = await import('../vault-connection');
      const { createCopilotConnectionProxy, CopilotVaultUnavailableError } =
        await import('../connection-proxy');
      const { createCopilotSeedHandoff } = await import('../seed-handoff');
      const authority = await import('../grant-authority');
      const { createCopilotCredential } = await import('../credential-store');
      const { getCopilotCredentialFilePath } = await import('../../lib/paths');
      const { createElectronDaemonConnectionService } =
        await import('../../canopy-runtime/electron-daemon-connection');
      authority.beginCopilotMigrationBarrier().release();
      const legacyPath = getCopilotCredentialFilePath();
      if (options.legacy) {
        await createCopilotCredential(unversionedGrant());
      }
      if (options.locked) {
        const { safeStorage } = await import('electron');
        jest.spyOn(safeStorage, 'decryptString').mockImplementation(() => {
          throw new Error('The keyring is locked.');
        });
      }
      let secret = randomBytes(32);
      const start = (restarted = false): Promise<RunningCanopyDaemon> =>
        startDaemon(
          secret,
          options.daemonSecure ?? dirname(legacyPath),
          options.composed ?? true,
          restarted,
        );
      let running = await start();
      const wire: string[] = [];
      let reattach = deferred();
      const open = async (): Promise<ElectronDaemonClient> => {
        const client = await connect(
          running,
          secret,
          options.proofs,
          options.sealSecret ?? secret,
        );
        const real = client.instruction.bind(client);
        jest.spyOn(client, 'instruction').mockImplementation((...args) => {
          wire.push(String(args[0]));
          return real(...args);
        });
        return client;
      };
      let first: ElectronDaemonClient | undefined = await open();
      const authorityId = first.identity.authorityId;
      if (authorityId === null)
        throw new Error('The daemon named no authority.');
      const attach = (): Promise<ElectronDaemonClient> => {
        const ready = first;
        first = undefined;
        return ready ? Promise.resolve(ready) : open();
      };
      const pool =
        options.pool?.(authorityId, attach) ??
        createElectronDaemonConnectionService<ElectronDaemonClient>({
          enabled: true,
          authorityId,
          onLeaseActive: () => reattach.resolve(),
          attach,
        });
      pools.push(pool);
      const port = route.createCopilotVaultDaemonPort({
        ...route.createCopilotVaultRouteSessions({
          selected: () => true,
          connections: () => pool,
          filesContext: () =>
            Promise.resolve({ authorityId, canonicalDataRoot: root }),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => false,
            enableConsumer: quiet,
            noteFallback: quiet,
          },
          onLeaseActive: () => quiet,
          adoptOwner: () => Promise.resolve(undefined),
          isAnotherBuild: () => false,
        }),
        environment: () => ({ PATH: '/usr/bin' }),
        ownsDaemon: () => options.ownsDaemon ?? true,
        daemonHeldElsewhere: () =>
          Promise.resolve(options.heldElsewhere ?? false),
      });
      const count = { authorized: 0, settled: 0, synced: 0 };
      const vault = vaultConnection.createCopilotVaultConnection({
        port,
        installation: () => Promise.resolve(INSTALLED),
        preferences: async () => ({
          ...standIn<PreferencesData>({}),
          ...(await selection()),
        }),
        authorize: ((signal): Promise<CopilotVaultGrant> => {
          count.authorized += 1;
          return (
            options.authorize?.(signal, count.authorized) ??
            Promise.resolve(grant())
          );
        }) satisfies Vault['authorize'],
      });
      const answers: unknown[] = [];
      const predecessors: (string | null)[] = [];
      const realImport: SeedPort['importSealed'] = (...args) =>
        port.importSealed(...args);
      const realRecover: SeedPort['recoverImport'] = () => port.recoverImport();
      const trace: string[] = [];
      const handoff = createCopilotSeedHandoff({
        log: (line) => trace.push(line.replace('copilot.handoff.', '')),
        port: {
          ownsDaemon: () => port.ownsDaemon(),
          admitImport: () =>
            options.blocked?.() === 'unavailable'
              ? Promise.resolve<SeedHandoffModule.CopilotSeedImportAdmission>({
                  kind: 'unavailable',
                })
              : port.admitImport(),
          recoverImport: () =>
            options.recoverImport?.(realRecover) ?? realRecover(),
          async importSealed(...args) {
            predecessors.push(args[1]);
            try {
              const answer = await (options.importSealed?.(
                realImport,
                ...args,
              ) ?? realImport(...args));
              answers.push(answer);
              return answer;
            } catch (error) {
              answers.push('lost');
              throw error;
            }
          },
        },
        readSelection: selection,
        syncPreferences: () => {
          count.synced += 1;
          return Promise.resolve();
        },
        beginBarrier: authority.beginCopilotMigrationBarrier,
        activity: {
          busy: () => options.blocked?.() === 'busy' || proxy.busy(),
        },
      });
      const refuse = (name: string) => (): Promise<never> => {
        legacyCalls.push(name);
        return Promise.reject(new Error(`legacy ${name}`));
      };
      const proxy = createCopilotConnectionProxy({
        legacy: {
          copilotConnectionStatus: () => {
            legacyCalls.push('status');
            return Promise.resolve(INSTALLED);
          },
          connectCopilot: async () => {
            legacyCalls.push('connect');
            await options.legacyConnect;
            const account = { host: 'https://github.com', login: 'legacy' };
            return { ...INSTALLED, phase: 'connected', account };
          },
          disconnectCopilot: () => {
            legacyCalls.push('disconnect');
            return Promise.resolve();
          },
          openManagedCopilotRuntime: refuse('open'),
          listCopilotModels: refuse('models'),
          readCopilotAccountUsage: refuse('usage'),
          revokeCopilotRuntimes: () => Promise.resolve(),
          shutdownCopilotRuntimes: () => Promise.resolve(),
          recoverCopilotAtStartup: refuse('recover'),
        },
        selected: async () => {
          await handoff.paused();
          return !options.staleView && (await selected()) !== undefined;
        },
        vault: () => {
          if (options.bound === false) throw new CopilotVaultUnavailableError();
          return vault;
        },
        firstVaultSetup: {
          admit: () =>
            vaultConnection.admitFirstCopilotVaultSetup({
              port: options.bound === false ? undefined : port,
              legacyCredential: () =>
                options.failedRead
                  ? Promise.reject(new Error('The read failed.'))
                  : authority.readCopilotCredential(),
            }),
          settle: () => {
            count.settled += 1;
            return options.staleView
              ? Promise.reject(new Error('Preferences are unreachable.'))
              : Promise.resolve();
          },
        },
      });
      return {
        proxy,
        vault,
        handoff,
        port,
        count,
        answers,
        trace,
        predecessors,
        legacyPath,
        imports: (): number => wire.filter((name) => name === IMPORT).length,
        connect: (changeAccount?: boolean): Promise<CopilotConnectionStatus> =>
          proxy.connectCopilot(live(), quiet, changeAccount),
        readLegacy: async (): Promise<CopilotCredentialRead> =>
          authority.readCopilotCredential(),
        legacy: async (): Promise<string> => {
          try {
            return (await authority.readCopilotCredential()).status;
          } catch (error) {
            return error instanceof Error ? error.name : 'failed';
          }
        },
        async restart(): Promise<void> {
          reattach = deferred();
          secret = randomBytes(32);
          running = await start(true);
        },
        reattached: (): Promise<void> => reattach.promise,
      };
    }

    function turnRequest(
      authorize: (request: { toolName: string }) => Promise<{
        decision: 'allow' | 'deny';
      }>,
      signal: AbortSignal = new AbortController().signal,
    ): Parameters<
      Awaited<
        ReturnType<CopilotConnectionBackend['openManagedCopilotRuntime']>
      >['runTurn']
    >[0] {
      return {
        turnId: 'turn-1',
        prompt: 'list files',
        model: 'gpt-5',
        workingDirectory: root,
        configDirectory: join(root, 'copilot-config'),
        signal,
        authorize,
        emit: (): void => undefined,
        onSession: (): void => undefined,
      };
    }

    const openRuntime = (
      proxy: CopilotConnectionBackend,
    ): ReturnType<CopilotConnectionBackend['openManagedCopilotRuntime']> =>
      proxy.openManagedCopilotRuntime({
        signal: live(),
        purpose: 'session',
        owner: { kind: 'turn', id: 'turn-1' },
        cwd: root,
      });

    it('signs in on the first Connect, then shows the account, its models and its usage', async () => {
      const { proxy, connect: signIn, count } = await world();
      const generation = proxy.getCopilotAccountGeneration();
      await expect(signIn()).resolves.toMatchObject(PILOT);
      expect(await selected()).toBeDefined();
      expect(() => proxy.assertCopilotConnectionGeneration(generation)).toThrow(
        'Copilot connection was revoked.',
      );
      await expect(proxy.copilotConnectionStatus()).resolves.toMatchObject({
        ...PILOT,
        enabled: true,
      });
      await expect(proxy.listCopilotModels(live())).resolves.toEqual([
        expect.objectContaining({ id: 'copilot:gpt-5', rawModelId: 'gpt-5' }),
      ]);
      await expect(
        proxy.readCopilotAccountUsage(live()),
      ).resolves.toMatchObject({
        account: { login: 'pilot' },
        limits: [
          {
            id: 'premium_interactions',
            label: 'Premium requests',
            usedPercent: 25,
          },
        ],
      });
      expect(new Set(provider.purposes)).toEqual(
        new Set(['setup-probe', 'models', 'quota']),
      );
      await expect(signIn()).resolves.toMatchObject(PILOT);
      expect(count).toMatchObject({ authorized: 1, settled: 1 });
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('runs a command only once it is approved: a failed or abandoned approval denies it', async () => {
      const { proxy, connect: signIn } = await world();
      await signIn();
      const asked: string[] = [];
      await expect(
        (await openRuntime(proxy)).runTurn(
          turnRequest((request) => {
            asked.push(request.toolName);
            return Promise.resolve({ decision: 'allow' });
          }),
        ),
      ).resolves.toMatchObject({ sessionId: 'session-1', text: 'ran ls' });
      expect(asked).toEqual(['shell']);
      for (const answer of [
        (): Promise<never> => Promise.reject(new Error('approval failed')),
        (): Promise<{ decision: 'deny' }> =>
          Promise.resolve({ decision: 'deny' }),
      ])
        await expect(
          (await openRuntime(proxy)).runTurn(turnRequest(answer)),
        ).resolves.toMatchObject({ text: 'denied' });

      const abort = new AbortController();
      const waiting = deferred();
      const run = (await openRuntime(proxy)).runTurn(
        turnRequest(() => {
          waiting.resolve();
          return new Promise<never>(() => undefined);
        }, abort.signal),
      );
      const rejected = expect(run).rejects.toMatchObject({
        name: 'AbortError',
      });
      await waiting.promise;
      abort.abort();
      await rejected;
      const deadline = Date.now() + 5_000;
      while (provider.approvals.length < 4 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(provider.approvals).toEqual([
        expect.objectContaining({ kind: 'approval', allow: true }),
        expect.objectContaining({ kind: 'approval', allow: false }),
        expect.objectContaining({ kind: 'approval', allow: false }),
        'rejected',
      ]);
    }, 60_000);

    it("answers a message's questions, tools and history from the chat that sent it, with two chats at once and in a follow-up", async () => {
      const SAVED = 'an earlier private message';
      const SCOPE = { projectId: 'cowork-default', worktreeId: 'worktree-1' };
      try {
        jest.doMock('../../services/session-chat-scope-reads', () => ({
          readSessionChatScope: (): Promise<unknown> =>
            Promise.resolve({
              tabsFile: {
                version: 1,
                activeTabId: 'chat-a',
                tabs: ['chat-a', 'chat-b'].map((id) => ({
                  id,
                  providerType: 'copilot',
                  messages: [],
                  forkedFrom: { ...SCOPE, chatId: 'parent' },
                })),
              },
            }),
        }));
        jest.doMock(
          '../../canopy-runtime/daemon-chat-hosted-turn-settings',
          () => ({
            readHostedTurnSettings: (): Promise<unknown> =>
              Promise.resolve({
                status: 'read',
                stored: { providerType: 'copilot' },
                answered: [],
                unreadable: [],
              }),
            readHostedTurnMessages: ({
              chatId,
            }: {
              chatId: string;
            }): Promise<unknown> =>
              Promise.resolve([
                {
                  id: `${chatId}-saved`,
                  role: 'user',
                  timestamp: 1,
                  blocks: [{ type: 'text', text: `${SAVED} of ${chatId}` }],
                },
                {
                  id: `${chatId}-current`,
                  role: 'user',
                  timestamp: 2,
                  blocks: [{ type: 'text', text: 'list files' }],
                },
              ]),
          }),
        );
        const reader = await import('../../lib/chat-tabs-reader');
        const { TranscriptForkContext } =
          await import('../../agents/transcript-fork-context');
        const { proxy, connect: signIn } = await world();
        await signIn();
        const chat = new AsyncLocalStorage<string>();
        const own = (): string => `private to ${chat.getStore() ?? 'no chat'}`;
        provider.asks = [
          { kind: 'notice', name: 'before-prompt' },
          { kind: 'history', sessionId: 'session-1' },
          { kind: 'notice', name: 'prompt-accepted', sessionId: 'session-1' },
          {
            kind: 'tool',
            toolCallId: 'call-2',
            toolName: 'app_tool',
            argumentsJson: '{}',
          },
          {
            kind: 'input',
            question: 'Which one?',
            choices: [],
            allowFreeform: true,
          },
        ];
        const seen: string[] = [];
        const note = (): void => {
          seen.push(own());
        };
        const send = (id: string, sessionId?: string): Promise<unknown> => {
          const scope = { ...SCOPE, chatId: id };
          const context = new TranscriptForkContext(scope, 'Copilot');
          const profile = join(root, id);
          const read = async (): Promise<string> => {
            const [saved] = await reader.readTurnChatTranscript(
              SCOPE.projectId,
              SCOPE.worktreeId,
              id,
            );
            if (saved?.id !== id + '-saved')
              throw new Error('Missing hosted transcript');
            return own();
          };
          return reader.withMainHostedChatReads(scope, () =>
            chat.run(id, async (): Promise<unknown> =>
              (await openRuntime(proxy)).runTurn({
                ...turnRequest(async (): Promise<{ decision: 'allow' }> => {
                  await read();
                  note();
                  return { decision: 'allow' };
                }),
                turnId: id,
                sessionId,
                beforePrompt: async (): Promise<void> => {
                  await read();
                  note();
                },
                onSession: async (): Promise<void> => {
                  await read();
                  note();
                },
                preparePrompt: async (session): Promise<string> => {
                  const earlier = await context.prompt(
                    profile,
                    session,
                    `${id}-current`,
                  );
                  return `${earlier}\n${own()}`;
                },
                onPromptAccepted: async (session): Promise<void> => {
                  const { mkdir } = await import('node:fs/promises');
                  await mkdir(profile, { recursive: true });
                  await context.delivered(profile, session);
                  await read();
                },
                emit: async (): Promise<void> => {
                  await read();
                  note();
                },
                tools: [{ name: 'app_tool', handler: read }],
                onUserInputRequest: async (): Promise<{
                  answer: string;
                  wasFreeform: boolean;
                }> => ({ answer: await read(), wasFreeform: true }),
              }),
            ),
          );
        };
        const matchingPrompt = (id: string): unknown =>
          expect.stringContaining(`private to ${id}`);
        const answered = (id: string): unknown[] => [
          { kind: 'history', prompt: matchingPrompt(id) },
          { kind: 'tool', result: `private to ${id}` },
          { kind: 'input', answer: `private to ${id}`, wasFreeform: true },
        ];
        for (const answer of await Promise.all([
          send('chat-a'),
          send('chat-b'),
        ]))
          expect(answer).toMatchObject({ text: 'ran ls' });
        expect(provider.replies).toEqual(
          expect.arrayContaining([
            ...answered('chat-a'),
            ...answered('chat-b'),
          ]),
        );
        const prompts = provider.replies.flatMap((reply) =>
          reply.kind === 'history' ? [reply.prompt] : [],
        );
        expect(prompts).toHaveLength(2);
        for (const id of ['chat-a', 'chat-b']) {
          const ownPrompt = prompts.filter((prompt) =>
            prompt.includes(`${SAVED} of ${id}`),
          );
          expect(ownPrompt).toHaveLength(1);
          expect(ownPrompt[0]).toContain(`private to ${id}`);
        }
        expect(seen.sort()).toEqual([
          ...Array.from({ length: 4 }, () => 'private to chat-a'),
          ...Array.from({ length: 4 }, () => 'private to chat-b'),
        ]);
        provider.replies.length = 0;
        await expect(send('chat-a', 'session-1')).resolves.toMatchObject({
          text: 'ran ls',
        });
        expect(
          provider.replies.filter((reply) => reply.kind !== 'notice'),
        ).toEqual(answered('chat-a'));
        expect(provider.replies[1]).toEqual({
          kind: 'history',
          prompt: '\nprivate to chat-a',
        });
      } finally {
        jest.dontMock('../../services/session-chat-scope-reads');
        jest.dontMock('../../canopy-runtime/daemon-chat-hosted-turn-settings');
      }
    }, 60_000);

    it('keeps a very long answer whole after a tool returned too much, another failed, and reasoning came back empty', async () => {
      const { proxy, connect: signIn } = await world();
      await signIn();
      const { nativeRuntime } =
        await import('../../../../../../packages/copilot-recipient/src/__tests__/helpers/copilot');
      const native = nativeRuntime({
        hold: true,
        sessionId: 'session-1',
        assistantText: 'Working on it.',
      });
      provider.native = native;
      const sent = (await openRuntime(proxy)).runTurn({
        ...turnRequest(() => Promise.resolve({ decision: 'allow' })),
        preparePrompt: () => Promise.resolve('p'.repeat(70_000)),
        tools: [
          {
            name: 'app_tool',
            handler: (args: unknown): Promise<string> =>
              JSON.stringify(args) === '{}'
                ? Promise.resolve('result '.repeat(12_000))
                : Promise.reject(new TypeError('No such file.')),
          },
        ],
      });
      void sent.catch(quiet);
      const deadline = Date.now() + 20_000;
      while (native.sends.length === 0 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(native.sends).toEqual(['p'.repeat(70_000)]);
      const [config] = native.configs;
      const call = (args: object): Promise<unknown> =>
        Promise.resolve(
          config?.tools?.[0]?.handler?.(args, {
            sessionId: 'session-1',
            toolCallId: 'call-1',
            toolName: 'app_tool',
            arguments: args,
          }),
        );
      expect(await call({})).toContain('this result has 84000 characters');
      expect(await call({ fail: true })).toEqual({
        textResultForLlm: 'No such file.',
        resultType: 'failure',
      });
      const long = 'final answer '.repeat(12_000);
      const event = { timestamp: '', parentId: null };
      config?.onEvent?.({
        ...event,
        id: 'reasoning',
        type: 'assistant.reasoning',
        data: { reasoningId: 'r'.repeat(540), content: '' },
      });
      config?.onEvent?.({
        ...event,
        id: 'final',
        type: 'assistant.message',
        data: { messageId: 'final', content: long },
      });
      config?.onEvent?.({
        ...event,
        id: 'idle',
        ephemeral: true,
        type: 'session.idle',
        data: {},
      });
      await expect(sent).resolves.toMatchObject({
        text: `Working on it.${long}`,
      });
    }, 60_000);

    it('logs why a message failed by name and code only, never its words or a secret', async () => {
      const { proxy, connect: signIn } = await world();
      await signIn();
      const { readFile } = await import('node:fs/promises');
      const { default: log } = await import('electron-log/main.js');
      const warned = jest.spyOn(log, 'warn').mockImplementation();
      const words = 'an earlier private message';
      const failure = async (
        fields: object,
        session = false,
      ): Promise<unknown[]> => {
        warned.mockClear();
        await expect(
          (await openRuntime(proxy)).runTurn({
            ...turnRequest(() => Promise.resolve({ decision: 'allow' })),
            secretValues: ['Hunter'],
            ...(session && {
              onSession: (): never => {
                throw Object.assign(new Error(words), fields);
              },
            }),
            preparePrompt: () =>
              Promise.reject(Object.assign(new Error(words), fields)),
          }),
        ).rejects.toMatchObject({
          code: 'unavailable',
          message: 'Copilot runtime is unavailable.',
        });
        return warned.mock.calls.map(([, details]: unknown[]) => details);
      };
      provider.asks = [{ kind: 'history', sessionId: 'session-1' }];
      for (const [fields, name, code] of [
        [{ name: 'SystemError', code: 'EACCES' }, 'SystemError', 'EACCES'],
        [
          {
            name: 'CanopyOperationError',
            payload: { kind: 'capability_unavailable', message: words },
          },
          'CanopyOperationError',
          'capability_unavailable',
        ],
        [{ name: words, code: grant().accessToken }, 'other', 'other'],
        [{ name: 'HunterError', code: words }, 'other', 'other'],
      ] as const)
        expect(await failure(fields)).toEqual([
          { stage: 'history', name, code },
        ]);
      expect(
        await failure({ name: words, code: grant().accessToken }, true),
      ).toEqual([{ stage: 'notice:session', name: 'other', code: 'other' }]);
      provider.asks = [
        { kind: 'notice', name: 'tools-ready', digest: words.repeat(20) },
      ];
      expect(await failure({})).toEqual([
        {
          stage: 'run',
          name: 'CopilotConsumerUnavailableError',
          code: 'limit',
        },
      ]);
      const service = await readFile(
        join(root, 'agent-observability', 'diagnostics', 'copilot-vault.jsonl'),
        'utf8',
      );
      expect(service).toContain(
        '"code":"copilot.turn.rejected.limit","field":"digest"',
      );
      expect(service).not.toContain(words);
    }, 60_000);

    it('ends a turn as unavailable when the service stops, and never falls back to the old sign-in', async () => {
      const { proxy, connect: signIn } = await world();
      await signIn();
      provider.hold = true;
      const entered = deferred();
      provider.entered = entered.resolve;
      const run = (await openRuntime(proxy)).runTurn(
        turnRequest(() => Promise.resolve({ decision: 'allow' })),
      );
      const rejected = expect(run).rejects.toMatchObject({
        code: 'unavailable',
        message: 'Copilot runtime is unavailable.',
      });
      await entered.promise;
      await daemon?.stop('test');
      daemon = undefined;
      await rejected;
      await expect(proxy.copilotConnectionStatus()).rejects.toMatchObject({
        name: 'CopilotVaultUnavailableError',
        code: 'unavailable',
      });
      expect(provider.approvals).toEqual([]);
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    const crossing = async (
      channel: 'change-account' | 'connect' | 'status' | 'models',
      error: unknown,
    ): Promise<unknown> => {
      let text: unknown;
      jest.doMock('../../ipc/app-error-policy', () => ({
        ipcShowsRawErrorDetail: (): boolean => false,
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { toIpcRejection } =
            await import('../../ipc/app-error-rejection');
          const sent = toIpcRejection(`copilot-connection:${channel}`, error);
          text = Reflect.get(JSON.parse(sent.message), 'legacy');
        });
      } finally {
        jest.dontMock('../../ipc/app-error-policy');
      }
      return text;
    };

    it.each<[string, WorldOptions, string | undefined, RegExp, boolean]>([
      [
        'did not prove this app started it',
        { proofs: { peer: true, server: false } },
        'restart-background-service',
        /Restart .+ to connect Copilot\.$/,
        false,
      ],
      [
        'the CLI runs',
        {
          proofs: { peer: false, server: false },
          ownsDaemon: false,
          heldElsewhere: true,
        },
        'take-over-background-service',
        /Copilot isn't available while the CLI runs the background service\. Quit the CLI or restart .+\.$/,
        true,
      ],
      [
        'nobody else runs but refuses this app',
        { proofs: { peer: false, server: false }, ownsDaemon: false },
        undefined,
        /Copilot runtime is unavailable\.$/,
        true,
      ],
    ])(
      'gives no sign-in to a service that %s, says how to fix it, and keeps Connect on the old sign-in',
      async (_name, options, repair, message, readsToo) => {
        const { vault, connect: signIn, count } = await world(options);
        const asks: readonly (readonly [
          Parameters<typeof crossing>[0],
          () => Promise<unknown>,
        ])[] = [
          ['connect', () => vault.connectCopilot(live(), quiet)],
          ['change-account', () => vault.connectCopilot(live(), quiet, true)],
          ...(repair === 'restart-background-service'
            ? [
                [
                  'models',
                  (): Promise<unknown> => vault.listCopilotModels(live()),
                ] as const,
              ]
            : []),
          ...(readsToo
            ? [['status', () => vault.copilotConnectionStatus()] as const]
            : []),
        ];
        for (const [channel, ask] of asks) {
          const refusal: unknown = await ask().catch((error: unknown) => error);
          expect(refusal).toMatchObject({
            name: 'CopilotVaultUnavailableError',
          });
          expect(String(refusal)).toMatch(message);
          expect(Reflect.get(Object(refusal), 'repair')).toBe(repair);
          if (repair) expect(await crossing(channel, refusal)).toMatch(message);
        }
        expect(legacyCalls).toEqual([]);
        await expect(signIn()).resolves.toMatchObject(LEGACY);
        expect(legacyCalls).toEqual(['connect']);
        expect(count).toMatchObject({ authorized: 0, settled: 0 });
        expect(provider.purposes).toEqual([]);
        expect(await selected()).toBeUndefined();
      },
      60_000,
    );

    it('shows only its own fixed wording for a refusal, never the detail inside it', async () => {
      const { CopilotVaultUnavailableError } =
        await import('../connection-proxy');
      const refusal = new CopilotVaultUnavailableError({
        kind: 'take-over-background-service',
        message: 'socket /tmp/daemon.sock refused',
      });
      for (const channel of ['status', 'connect'] as const)
        expect(await crossing(channel, refusal)).not.toContain('daemon.sock');
    });

    it.each<[string, WorldOptions, boolean?]>([
      ['there is an old sign-in', { legacy: true }],
      ['the old sign-in cannot be read', { legacy: true, locked: true }],
      ['reading the old sign-in fails', { legacy: true, failedRead: true }],
      ['the account is being changed', {}, true],
      ['the service is not in use', { bound: false }],
    ])(
      'keeps Connect on the old sign-in, and its saved copy untouched, when %s',
      async (_name, options, changeAccount = false) => {
        const { readFile } = await import('node:fs/promises');
        const {
          connect: signIn,
          count,
          legacy,
          legacyPath,
        } = await world(options);
        const stored = (): Promise<Buffer | null> =>
          readFile(legacyPath).catch((error: unknown): null => {
            if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
            return null;
          });
        const saved = await stored();
        expect(saved !== null).toBe(options.legacy === true);
        await expect(signIn(changeAccount)).resolves.toMatchObject(LEGACY);
        expect(legacyCalls).toEqual(['connect']);
        expect(count).toMatchObject({ authorized: 0, settled: 0 });
        expect(provider.purposes).toEqual([]);
        expect(await selected()).toBeUndefined();
        expect(await stored()).toEqual(saved);
        if (options.failedRead) expect(await legacy()).toBe('present');
      },
      60_000,
    );

    it('never tries the old sign-in after a declined one, even while the app has not noticed the new account', async () => {
      const {
        proxy,
        connect: signIn,
        count,
      } = await world({
        staleView: true,
        authorize: (_signal, attempt) =>
          attempt === 1
            ? Promise.reject(new Error('Device sign-in was declined.'))
            : Promise.resolve(grant()),
      });
      await expect(signIn()).rejects.toThrow('Device sign-in was declined.');
      expect(count.settled).toBe(0);
      await expect(signIn()).resolves.toMatchObject(PILOT);
      expect(count).toMatchObject({ authorized: 2, settled: 1 });
      await expect(proxy.copilotConnectionStatus()).resolves.toMatchObject(
        PILOT,
      );
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('keeps the account and running work when a change of account is refused or cancelled, and replaces both once it is allowed', async () => {
      const { copilotVaultRestartToConnectError } =
        await import('../daemon-copilot-vault-route');
      const {
        proxy,
        connect: signIn,
        count,
        port,
      } = await world({
        authorize: (_signal, attempt) =>
          Promise.resolve(
            attempt === 1 ? grant() : { ...grant(), login: 'next', id: '2' },
          ),
      });
      await signIn();
      const saved = await port.status();
      const asked = deferred();
      const answer = deferred();
      const running = (await openRuntime(proxy)).runTurn(
        turnRequest(async () => {
          asked.resolve();
          await answer.promise;
          return { decision: 'allow' };
        }),
      );
      void running.catch(quiet);
      await asked.promise;
      const generation = proxy.getCopilotAccountGeneration();
      const admission = jest
        .spyOn(port, 'admitSetup')
        .mockRejectedValueOnce(copilotVaultRestartToConnectError());
      await expect(signIn(true)).rejects.toMatchObject({
        repair: 'restart-background-service',
      });
      const cancel = new AbortController();
      admission.mockImplementationOnce(() => {
        cancel.abort();
        return Promise.resolve();
      });
      await expect(
        proxy.connectCopilot(cancel.signal, quiet, true),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(await port.status()).toEqual(saved);
      expect(proxy.getCopilotAccountGeneration()).toBe(generation);
      expect(count.authorized).toBe(1);
      answer.resolve();
      await expect(running).resolves.toMatchObject({ text: 'ran ls' });
      await expect(proxy.copilotConnectionStatus()).resolves.toMatchObject(
        PILOT,
      );

      const askedAgain = deferred();
      const replaced = (await openRuntime(proxy)).runTurn(
        turnRequest(() => {
          askedAgain.resolve();
          return new Promise<never>(quiet);
        }),
      );
      void replaced.catch(quiet);
      await askedAgain.promise;
      await expect(signIn(true)).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'next' },
      });
      await expect(replaced).rejects.toThrow();
      expect(count.authorized).toBe(2);
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('lets a later Disconnect or Connect replace a sign-in still under way', async () => {
      let entered = deferred();
      const releases: (() => void)[] = [];
      const {
        proxy,
        connect: signIn,
        count,
        port,
      } = await world({
        authorize: (signal, attempt) =>
          attempt === 3
            ? Promise.resolve(grant())
            : new Promise((resolve, reject) => {
                signal.addEventListener('abort', () =>
                  reject(new Error('Device sign-in was aborted.')),
                );
                releases.push(() => resolve(grant()));
                entered.resolve();
              }),
      });
      const abandoned = signIn();
      abandoned.catch(quiet);
      await entered.promise;
      await proxy.disconnectCopilot();
      releases[0]?.();
      await expect(abandoned).rejects.toThrow();
      expect(await selected()).toBeUndefined();
      await expect(port.status()).resolves.toMatchObject({ reason: 'absent' });

      entered = deferred();
      const superseded = signIn();
      superseded.catch(quiet);
      await entered.promise;
      await expect(signIn()).resolves.toMatchObject(PILOT);
      await expect(superseded).rejects.toThrow();
      expect(count.authorized).toBe(3);
      expect(legacyCalls).toEqual(['disconnect']);
      expect(await selected()).toBeDefined();
      await expect(proxy.copilotConnectionStatus()).resolves.toMatchObject(
        PILOT,
      );
    }, 60_000);

    describe('moving the old sign-in into the service', () => {
      it('moves it once, holding requests until it is done, and never uses the old one again', async () => {
        const entered = deferred();
        const go = deferred();
        const w = await world({
          legacy: true,
          importSealed: async (real, ...args) => {
            entered.resolve();
            await go.promise;
            return real(...args);
          },
        });
        const moving = w.handoff.run();
        await entered.promise;
        await expect(w.readLegacy()).rejects.toThrow(
          'Copilot is moving its sign-in. Try again in a moment.',
        );
        let answered = false;
        const status = w.proxy.copilotConnectionStatus().finally(() => {
          answered = true;
        });
        for (let turn = 0; turn < 5; turn += 1)
          await new Promise((resolve) => setImmediate(resolve));
        expect(answered).toBe(false);
        go.resolve();
        await moving;
        await expect(status).resolves.toMatchObject(PILOT);
        expect(w.answers).toEqual([{ kind: 'published' }]);
        expect(w.predecessors).toEqual([null]);
        expect(w.trace).toEqual([
          'admitted',
          'captured:present',
          'sent',
          'result:published',
          'detached',
        ]);
        expect(await selected()).toMatchObject({
          state: 'selected',
          identity: { origin: 'import', account: { login: 'pilot' } },
        });
        expect(w.count.synced).toBe(1);
        expect(await w.legacy()).toBe(MOVING);
        await expect(w.proxy.listCopilotModels(live())).resolves.toHaveLength(
          1,
        );
        const sent = w.imports();
        await w.handoff.run();
        expect(w.imports()).toBe(sent);
        expect(legacyCalls).toEqual([]);
      }, 60_000);

      it.each(['refused', 'stale once', 'always stale'])(
        'keeps the old sign-in unless the service takes it, asking again only once: %s',
        async (kind) => {
          const { copyFile, mkdir, writeFile } =
            await import('node:fs/promises');
          const folder = join(root, 'elsewhere');
          await mkdir(folder, { mode: 0o700 });
          const file = join(folder, 'copilot-account.enc');
          await writeFile(file, 'other');
          const w = await world({
            legacy: true,
            ...(kind === 'refused'
              ? { sealSecret: randomBytes(32) }
              : { daemonSecure: folder }),
            importSealed: async (real, ...args) => {
              const answer = await real(...args);
              if (kind === 'stale once') await copyFile(w.legacyPath, file);
              return answer;
            },
          });
          await w.handoff.run();
          const stale = { kind: 'refused', reason: 'stale' };
          expect(w.answers).toEqual(
            kind === 'refused'
              ? [{ kind: 'refused', reason: 'denied' }]
              : [stale, kind === 'stale once' ? { kind: 'published' } : stale],
          );
          const moved = kind === 'stale once';
          expect(w.trace).toContain(
            `result:refused:${kind === 'refused' ? 'denied' : 'stale'}`,
          );
          expect((await selected()) !== undefined).toBe(moved);
          expect(await w.legacy()).toBe(moved ? MOVING : 'present');
        },
        60_000,
      );

      it.each<[string, WorldOptions, string, string]>([
        [
          'to a service that did not prove this app started it',
          { legacy: true, proofs: { peer: true, server: false } },
          'present',
          'skipped:unproven',
        ],
        [
          'to a service this app did not start',
          { legacy: true, ownsDaemon: false },
          'present',
          'skipped:not-owner',
        ],
        [
          'over a connection that may not import',
          { legacy: true, proofs: { peer: false, server: true } },
          'present',
          'skipped:not-composed',
        ],
        [
          'to a service that cannot import',
          { legacy: true, composed: false },
          'present',
          'skipped:not-composed',
        ],
        [
          'while the keyring is locked',
          { legacy: true, locked: true },
          'unreadable',
          'released',
        ],
        ['when there is no old sign-in', {}, 'absent', 'released'],
      ])(
        'sends nothing %s, and leaves the old sign-in in use',
        async (_name, options, legacy, reason) => {
          const w = await world(options);
          await w.handoff.run();
          await w.handoff.run();
          expect(w.imports()).toBe(0);
          expect(w.trace.at(-1)).toBe(reason);
          expect(await selected()).toBeUndefined();
          expect(await w.legacy()).toBe(legacy);
          await w.proxy.copilotConnectionStatus();
          expect(legacyCalls).toEqual(['status']);
        },
        60_000,
      );

      it('waits for a Connect on the old sign-in to end', async () => {
        const finished = deferred();
        const w = await world({
          legacy: true,
          legacyConnect: finished.promise,
        });
        const connecting = w.connect();
        await w.handoff.run();
        expect(w.imports()).toBe(0);
        expect(await w.legacy()).toBe('present');
        finished.resolve();
        await connecting;
        await w.handoff.run();
        expect(w.answers).toEqual([{ kind: 'published' }]);
      }, 60_000);

      it('keeps the old sign-in out of use while an answer is lost, until the service settles it', async () => {
        let inflight: Promise<unknown> | undefined;
        const w = await world({
          legacy: true,
          importSealed: async (real, generation, predecessor, bytes) => {
            let done = false;
            inflight = real(
              generation,
              predecessor,
              Uint8Array.from(bytes),
            ).finally(() => {
              done = true;
            });
            while (!done && (await selected())?.state !== 'prepared')
              await new Promise((resolve) => setImmediate(resolve));
            throw new Error('The request timed out.');
          },
        });
        await w.handoff.run();
        expect(await w.legacy()).toBe(MOVING);
        await expect(inflight).resolves.toEqual({ kind: 'published' });
        await w.handoff.run();
        expect(w.answers).toEqual(['lost']);
        expect(await w.legacy()).toBe(MOVING);
        expect(await selected()).toMatchObject({
          state: 'selected',
          identity: { origin: 'import' },
        });
        await expect(w.proxy.copilotConnectionStatus()).resolves.toMatchObject(
          PILOT,
        );
        expect(legacyCalls).toEqual([]);
      }, 60_000);

      describe('when it could not start', () => {
        let now = 0;
        beforeEach(() => {
          now = performance.now();
          jest.spyOn(performance, 'now').mockImplementation(() => now);
        });

        it.each(['busy', 'unavailable'] as const)(
          'waits longer after each try while Copilot or the service is %s, not for another service, and moves once that ends',
          async (reason) => {
            let blocked = true;
            const w = await world({
              legacy: true,
              blocked: () => (blocked ? reason : undefined),
            });
            const tries = async (
              service: string,
              afterMs: number,
            ): Promise<number> => {
              now += afterMs;
              for (let ask = 0; ask < 3; ask += 1)
                await w.handoff.attached(service);
              return w.trace.length;
            };
            expect([
              await tries('first', 0),
              await tries('first', 5_000),
              await tries('first', 5_000),
              await tries('first', 5_000),
              await tries('second', 0),
              await tries('second', 5_000),
            ]).toEqual([1, 2, 2, 3, 4, 5]);
            expect(new Set(w.trace)).toEqual(new Set([`skipped:${reason}`]));
            blocked = false;
            expect(await tries('second', 0)).toBe(5);
            await tries('second', 10_000);
            expect(w.answers).toEqual([{ kind: 'published' }]);
            expect(await selected()).toMatchObject({ state: 'selected' });
          },
          60_000,
        );

        it('asks again within 5 s when an answer is lost, however long it had been waiting', async () => {
          let blocked = true;
          let lost = true;
          const gone = (): Promise<never> => Promise.reject(new Error('Lost.'));
          const w = await world({
            legacy: true,
            blocked: () => (blocked ? 'busy' : undefined),
            importSealed: (real, ...args) => (lost ? gone() : real(...args)),
            recoverImport: (real) => (lost ? gone() : real()),
          });
          for (let turn = 0; turn < 10; turn += 1) {
            await w.handoff.attached('service');
            now += 300_000;
          }
          blocked = false;
          await w.handoff.attached('service');
          await w.handoff.attached('service');
          expect(w.answers).toEqual(['lost']);
          expect(await w.legacy()).toBe(MOVING);
          now += 5_000;
          await w.handoff.attached('service');
          expect(w.answers).toEqual(['lost', 'lost']);
          lost = false;
          now += 5_000;
          await w.handoff.attached('service');
          expect(w.answers.at(-1)).toEqual({ kind: 'published' });
        }, 60_000);

        async function replaceService(
          scenario: 'normal' | 'unavailable' | 'acquiring' | 'prepared',
        ): Promise<void> {
          const HOST = '../../canopy-runtime/electron-daemon-host';
          const HEALTH = '../../canopy-runtime/electron-daemon-health';
          const FLIP = '../../lib/w5-flip-gate';
          const CLIENT = '@canopy/core-client/node';
          let host: object | undefined;
          jest.doMock(HOST, () => ({
            ELECTRON_DAEMON_DEFINITIONS: {},
            createElectronDaemonHost: (): Promise<unknown> =>
              Promise.resolve(host),
          }));
          jest.doMock(FLIP, () => ({
            isW5DaemonFlipCompiled: (): boolean => false,
          }));
          jest.doMock(CLIENT, () => ({
            ...jest.requireActual<typeof CoreClientNodeModule>(CLIENT),
            isAnotherCanopyBuild: (): boolean => false,
            attachOrStartCanopyDaemon: async (launch: {
              signal: AbortSignal;
              attach(
                endpoint: object,
                setup: { timeoutMs: number; signal: AbortSignal },
              ): Promise<unknown>;
            }): Promise<unknown> => ({
              started: false,
              value: await launch.attach(
                {},
                { timeoutMs: 10_000, signal: launch.signal },
              ),
            }),
          }));
          const owner = new AbortController();
          const oldVault = new AbortController();
          try {
            await jest.isolateModulesAsync(async () => {
              const access = jest.requireActual<typeof DaemonAccessModule>(
                '../../canopy-runtime/electron-daemon-access',
              );
              jest
                .spyOn(
                  jest.requireMock<typeof DaemonHealthModule>(HEALTH),
                  'getElectronDaemonHealth',
                )
                .mockReturnValue(
                  jest
                    .requireActual<typeof DaemonHealthModule>(HEALTH)
                    .getElectronDaemonHealth(),
                );
              const prepared =
                scenario === 'prepared'
                  ? (await interruptImport()).prepared
                  : undefined;
              if (prepared)
                await Promise.all(
                  pools.splice(0).map((pool) => pool.dispose()),
                );
              const lateAnswer =
                scenario === 'acquiring' || scenario === 'prepared';
              const proofs = { peer: true, server: false };
              let authority = '';
              let unavailable = false;
              let holdLease = false;
              const acquiring = Promise.withResolvers<unknown>();
              const w = await world({
                legacy: !prepared,
                proofs,
                blocked: () => {
                  if (!unavailable) return undefined;
                  unavailable = false;
                  return 'unavailable';
                },
                pool: (authorityId, attach) => {
                  authority = authorityId;
                  host = {
                    authorityId,
                    canonicalDataRoot: root,
                    launch: { ports: { supervisor: {} } },
                    owner: { hasSpawned: (): boolean => true },
                    connect: async (): Promise<ElectronDaemonClient> => {
                      const client = await attach();
                      if (!holdLease) return client;
                      holdLease = false;
                      return {
                        ...client,
                        signal: oldVault.signal,
                        instruction: (name, params) => {
                          acquiring.resolve({ name, params });
                          return new Promise<never>((_, reject) => {
                            oldVault.signal.addEventListener(
                              'abort',
                              () => reject(new Error('Old service stopped.')),
                              { once: true },
                            );
                          });
                        },
                      };
                    },
                    dispose: (): Promise<void> => Promise.resolve(),
                  };
                  return access.getElectronDaemonConnections();
                },
              });
              const asked = jest.spyOn(w.handoff, 'attached');
              const seed = await import('../seed-handoff');
              seed.installCopilotSeedHandoff(w.handoff);
              const use = async (): Promise<void> => {
                await access.getElectronDaemonConnections().get(
                  {
                    principalId: 'local-desktop-user',
                    clientInstanceId: 'electron-main:chat-reads',
                    authorityId: authority,
                    interfaceKind: 'desktop',
                    grants: [],
                  },
                  owner.signal,
                );
                await Promise.all(
                  asked.mock.results.map(({ value }): unknown => value),
                );
              };
              for (let turn = 0; turn < 5; turn += 1) {
                await use();
                now += 86_400_000;
              }
              expect(asked.mock.calls.length).toBeGreaterThan(1);
              expect(w.trace).toEqual(['skipped:unproven']);

              if (lateAnswer) {
                holdLease = true;
                access
                  .getElectronDaemonConnections()
                  .reconnect?.((_, id) => id === 'electron-main:copilot-vault');
                await expect(acquiring.promise).resolves.toMatchObject({
                  name: 'core.client.lease.acquire',
                  params: { clientInstanceId: 'electron-main:copilot-vault' },
                });
              }
              proofs.server = true;
              await daemon?.stop('test');
              const beforeRestart = w.trace.length;
              unavailable = scenario === 'unavailable';
              await w.restart();
              for (
                let turn = 0;
                turn < 500 && w.answers.length === 0;
                turn += 1
              ) {
                await use();
                if (lateAnswer && w.trace[beforeRestart] === 'skipped:unproven')
                  oldVault.abort();
                now += 5_000;
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              const trace = w.trace.slice(beforeRestart);
              if (w.answers.length === 0)
                throw new Error(
                  JSON.stringify({
                    answers: w.answers,
                    trace,
                    ...(prepared && { selection: (await selected())?.state }),
                  }),
                );
              if (prepared) {
                expect(w.predecessors).toEqual([prepared.pinGeneration]);
                expect(await selected()).toMatchObject({
                  state: 'selected',
                  identity: prepared.identity,
                });
              }
              expect(w.answers).toEqual([{ kind: 'published' }]);
              if (scenario === 'unavailable')
                expect(trace[0]).toBe('skipped:unavailable');
              if (lateAnswer) expect(trace[0]).toBe('skipped:unproven');
              expect(await selected()).toMatchObject({ state: 'selected' });
            });
          } finally {
            oldVault.abort();
            owner.abort();
            for (const mocked of [HOST, FLIP, CLIENT]) jest.dontMock(mocked);
          }
        }

        it(
          'tries a service that cannot prove itself only once, however often the app uses it, and moves once another one starts',
          () => replaceService('normal'),
          90_000,
        );
        it(
          'moves the sign-in when the replacement service is unavailable on the first try',
          () => replaceService('unavailable'),
          90_000,
        );
        it(
          'moves the sign-in when the old service is still acquiring its vault lease as the replacement attaches',
          () => replaceService('acquiring'),
          90_000,
        );
        it(
          'finishes a prepared import on the replacement after the old service answers late',
          () => replaceService('prepared'),
          90_000,
        );
      });

      it('picks up a move that was given up on earlier', async () => {
        const { writeFile } = await import('node:fs/promises');
        const account = {
          host: 'https://github.com',
          login: 'pilot',
          id: '123',
        };
        await writeFile(
          join(root, 'preferences.json'),
          JSON.stringify({
            version: 1,
            preferences: {
              copilotEnabled: false,
              copilotVaultSelection: {
                version: 1,
                identity: {
                  operationId: randomUUID(),
                  epoch: randomUUID(),
                  account,
                  origin: 'import',
                },
                pinGeneration: 'abandoned-generation',
                pin: null,
                state: 'disabled',
              },
            },
          }),
        );
        const w = await world({ legacy: true });
        await w.handoff.run();
        expect(w.predecessors).toEqual(['abandoned-generation']);
        expect(w.answers).toEqual([{ kind: 'published' }]);
        expect(await selected()).toMatchObject({
          state: 'selected',
          identity: { origin: 'import' },
        });
      }, 60_000);

      async function interruptImport(): Promise<{
        w: World;
        prepared: NonNullable<PreferencesData['copilotVaultSelection']>;
      }> {
        const fsPromises = await import('node:fs/promises');
        const realLstat = fsPromises.lstat;
        const held = deferred();
        const failHeld = deferred();
        const down = deferred();
        let armed = true;
        const w = await world({
          legacy: true,
          recoverImport: async (real) => {
            await down.promise;
            return real();
          },
        });
        jest
          .spyOn(fsPromises, 'lstat')
          .mockImplementation(async (path, options) => {
            if (
              armed &&
              String(path) === w.legacyPath &&
              (await selected())?.state === 'prepared'
            ) {
              armed = false;
              held.resolve();
              await failHeld.promise;
              throw Object.assign(new Error('The read was cut short.'), {
                code: 'EIO',
              });
            }
            return realLstat(path, options);
          });
        const first = w.handoff.run();
        await held.promise;
        const prepared = await selected();
        if (prepared?.state !== 'prepared')
          throw new Error('Expected a prepared receipt.');
        const stopping = daemon?.stop('test');
        await new Promise((resolve) => setImmediate(resolve));
        failHeld.resolve();
        await stopping;
        down.resolve();
        await first;
        expect(await w.legacy()).toBe(MOVING);
        expect(await selected()).toEqual(prepared);

        return { w, prepared };
      }

      async function expectPendingChat(): Promise<void> {
        const { copilotSignInReason } =
          await import('../../../../../core-daemon/src/copilot-turn-availability');
        expect(copilotSignInReason(await selection(), true)).toBe(
          'sign_in_pending',
        );
      }

      it('leaves a prepared sign-in from Connect for setup to finish', async () => {
        const w = await world();
        const probing = deferred();
        const finish = deferred();
        provider.setupProbe = (): Promise<void> => {
          probing.resolve();
          return finish.promise;
        };
        const connecting = w.connect();
        try {
          await Promise.race([probing.promise, connecting]);
          expect(await selected()).toMatchObject({
            state: 'prepared',
            identity: { origin: 'setup' },
          });
          await w.handoff.run();
          expect(w.trace).toEqual(['skipped:setup']);
          await expectPendingChat();
        } finally {
          finish.resolve();
          await connecting;
        }
        expect(await selected()).toMatchObject({ state: 'selected' });
      }, 60_000);

      it('keeps an interrupted import pending until the app can resupply the old sign-in', async () => {
        const { readFile, rename } = await import('node:fs/promises');
        const { COPILOT_VAULT_EVIDENCE_PATH } =
          await import('../../../../../core-daemon/src/copilot-vault-evidence');
        const { w, prepared } = await interruptImport();
        await w.restart();
        await w.reattached();
        w.port.reopen();
        await expect(w.port.recoverImport()).resolves.toBe('resupply');
        expect(
          await readFile(join(root, ...COPILOT_VAULT_EVIDENCE_PATH), 'utf8'),
        ).toContain('copilot.reopen.selfRecover.resupply');
        expect(await selected()).toEqual(prepared);
        const saved = w.legacyPath + '.saved';
        await rename(w.legacyPath, saved);
        const sent = w.imports();
        try {
          await w.handoff.run();
          expect(w.trace).toContain('captured:absent');
          expect(w.imports()).toBe(sent);
          expect(await selected()).toEqual(prepared);
          await expectPendingChat();
        } finally {
          await rename(saved, w.legacyPath);
        }
        await w.handoff.run();
        expect(w.answers.at(-1)).toEqual({ kind: 'published' });
        expect(await selected()).toMatchObject({
          state: 'selected',
          identity: prepared.identity,
        });
      }, 90_000);

      it.each([false, true])(
        'finishes a move the service stopped halfway once it is back (service recovers first: %s)',
        async (reopenFirst) => {
          const { w, prepared } = await interruptImport();
          await w.restart();
          await w.reattached();
          if (reopenFirst) w.port.reopen();
          await w.handoff.run();
          expect(w.predecessors).toEqual([null, prepared.pinGeneration]);
          expect(w.answers.at(-1)).toEqual({ kind: 'published' });
          expect(await selected()).toMatchObject({
            state: 'selected',
            identity: {
              operationId: prepared.identity.operationId,
              origin: 'import',
              account: { login: 'pilot' },
            },
          });
          expect(w.count.synced).toBe(1);
          expect(await w.legacy()).toBe(MOVING);
          await expect(
            w.proxy.copilotConnectionStatus(),
          ).resolves.toMatchObject(PILOT);
          const sent = w.imports();
          await w.handoff.run();
          expect(w.imports()).toBe(sent);
          expect(legacyCalls).toEqual([]);
        },
        120_000,
      );
    });

    describe('lending the sign-in the app keeps to the service', () => {
      const FLOW = '@canopy/desktop-shared/node/copilot/device-flow';
      const PREFERENCES = '../../lib/preferences-store';
      const signedOut = { state: 'unavailable', reason: 'signed_out' };
      const moving = { state: 'unavailable', reason: 'moving' };
      const soon = (work: Promise<unknown>): Promise<unknown> =>
        Promise.race([
          work,
          new Promise((resolve) => setImmediate(() => resolve('pending'))),
        ]);

      async function lending(
        run: (lender: {
          ask: typeof copilotSignInForDaemon;
          signOut: () => Promise<void>;
          beginMove: typeof beginCopilotMigrationBarrier;
          kept: Omit<CopilotVaultGrant, 'version'>;
          renew: jest.Mock;
          preferences: Partial<PreferencesData>;
        }) => Promise<void>,
        expiresInMs = 7_200_000,
      ): Promise<void> {
        const preferences: Partial<PreferencesData> = {
          copilotEnabled: true,
          copilotAccount: { host: 'https://github.com', login: 'pilot' },
        };
        const kept = {
          ...unversionedGrant(),
          accessTokenExpiresAt: new Date(
            Date.now() + expiresInMs,
          ).toISOString(),
        };
        const renew = jest.fn(() =>
          Promise.resolve({
            ...unversionedGrant(),
            accessToken: 'gho_renewed',
            refreshToken: 'ghr_renewed',
          }),
        );
        jest.doMock(PREFERENCES, () => ({
          ...jest.requireActual<typeof PreferencesStoreModule>(PREFERENCES),
          readPreferencesFile: (): Promise<Partial<PreferencesData>> =>
            Promise.resolve({ ...preferences }),
          readPreferencesFileDetailed: (): Promise<object> =>
            Promise.resolve({ authority: 'ok', preferences }),
          updatePreferencesFile: (
            change: (latest: unknown) => Partial<PreferencesData>,
          ): Promise<object> =>
            Promise.resolve(Object.assign(preferences, change(preferences))),
        }));
        jest.doMock(FLOW, () => ({
          ...jest.requireActual<typeof DeviceFlowModule>(FLOW),
          refreshDeviceGrant: renew,
        }));
        try {
          await jest.isolateModulesAsync(async () => {
            const { createCopilotCredential } =
              await import('../credential-store');
            const authority = await import('../grant-authority');
            const { disconnectCopilot } = await import('../connection');
            const signIn =
              await import('../../canopy-runtime/daemon-copilot-sign-in');
            await createCopilotCredential(kept);
            try {
              await run({
                ask: signIn.copilotSignInForDaemon,
                signOut: disconnectCopilot,
                beginMove: authority.beginCopilotMigrationBarrier,
                kept,
                renew,
                preferences,
              });
            } finally {
              await authority.clearCopilotGrant();
            }
          });
        } finally {
          jest.dontMock(PREFERENCES);
          jest.dontMock(FLOW);
        }
      }

      it('gives the access token and names the account, never the refresh token', async () => {
        await lending(async ({ ask, kept, renew }) => {
          expect(await ask({ op: 'check' }, live())).toEqual({
            state: 'ready',
          });
          const lent = await ask({ op: 'lend' }, live());
          expect(lent).toEqual({
            state: 'lent',
            accessToken: kept.accessToken,
            expiresAtMs: Date.parse(kept.accessTokenExpiresAt),
            account: { host: 'https://github.com', id: '123', login: 'pilot' },
            generation: anyOf(String),
          });
          expect(JSON.stringify(lent)).not.toContain('ghr_');
          expect(renew).not.toHaveBeenCalled();
        });
      }, 60_000);

      it('renews the token itself in its last hour, and keeps the new refresh token too', async () => {
        await lending(async ({ ask, kept, renew }) => {
          for (let turn = 0; turn < 2; turn += 1) {
            const lent = await ask({ op: 'lend' }, live());
            expect(lent).toMatchObject({ accessToken: 'gho_renewed' });
            expect(JSON.stringify(lent)).not.toContain('ghr_');
          }
          expect(renew).toHaveBeenCalledTimes(1);
          expect(renew).toHaveBeenCalledWith(
            expect.anything(),
            kept.refreshToken,
            expect.anything(),
          );
        }, 600_000);
      }, 60_000);

      it('lends nothing while the sign-in moves, and again once the move is given up', async () => {
        await lending(async ({ ask, beginMove }) => {
          const move = beginMove();
          expect(await ask({ op: 'lend' }, live())).toEqual(moving);
          expect(await ask({ op: 'check' }, live())).toEqual(moving);
          move.detach();
          expect(await ask({ op: 'lend' }, live())).toEqual(moving);
          move.release();
          expect(await ask({ op: 'lend' }, live())).toMatchObject({
            state: 'lent',
          });
        });
      }, 60_000);

      it('ends the use of the token on sign-out, and lends nothing after it', async () => {
        await lending(async ({ ask, signOut, preferences }) => {
          const lent = await ask({ op: 'lend' }, live());
          if (lent.state !== 'lent') throw new Error('Expected a token.');
          const held = ask({ op: 'hold', generation: lent.generation }, live());
          expect(await soon(held)).toBe('pending');
          await signOut();
          expect(await held).toEqual({ state: 'ended' });
          expect(preferences.copilotEnabled).toBe(false);
          expect(await ask({ op: 'lend' }, live())).toEqual(signedOut);
          expect(await ask({ op: 'check' }, live())).toEqual(signedOut);
        });
      }, 60_000);

      it.each<[string, (proxy: World['proxy']) => Promise<unknown>]>([
        ['signs out', (proxy): Promise<void> => proxy.disconnectCopilot()],
        [
          'changes the account',
          (proxy): Promise<CopilotConnectionStatus> =>
            proxy.connectCopilot(live(), quiet, true),
        ],
        [
          'ends every use',
          (proxy): Promise<void> => proxy.revokeCopilotRuntimes(),
        ],
        ['quits', (proxy): Promise<void> => proxy.shutdownCopilotRuntimes()],
      ])(
        'counts a lent token as use, and ends that use when the app %s',
        async (_name, act) => {
          const { createCopilotConnectionProxy } =
            await import('../connection-proxy');
          let vaultSelected = false;
          let isMoving = true;
          const lend = jest.fn(() =>
            Promise.resolve({
              accessToken: 'gho_lent',
              expiresAt: 4_102_444_800_000,
              account: { host: 'https://github.com', id: '1', login: 'one' },
              refreshToken: 'ghr_never',
            }),
          );
          const unused = (): Promise<never> =>
            Promise.reject(new Error('unused'));
          const backend: CopilotConnectionBackend = {
            copilotConnectionStatus: () => Promise.resolve(INSTALLED),
            openManagedCopilotRuntime: unused,
            connectCopilot: () => Promise.resolve(INSTALLED),
            disconnectCopilot: () => Promise.resolve(),
            listCopilotModels: unused,
            readCopilotAccountUsage: unused,
            revokeCopilotRuntimes: () => Promise.resolve(),
            shutdownCopilotRuntimes: () => Promise.resolve(),
            recoverCopilotAtStartup: () => Promise.resolve(),
          };
          const proxy = createCopilotConnectionProxy({
            legacy: {
              ...backend,
              lendCopilotAccess: lend,
              copilotLendState: () => Promise.resolve('ready'),
            },
            selected: () => Promise.resolve(vaultSelected),
            moving: () => isMoving,
            vault: () => backend,
          });
          expect(await proxy.checkCopilotSignIn()).toBe('moving');
          isMoving = false;
          expect(await proxy.checkCopilotSignIn()).toBe('ready');
          const lent = await proxy.lendCopilotSignIn(live());
          if (lent.state !== 'lent') throw new Error('Expected a token.');
          expect(JSON.stringify(lent)).not.toContain('ghr_never');

          const withdrawn = new AbortController();
          const dropped = proxy.holdCopilotSignIn(
            lent.generation,
            withdrawn.signal,
          );
          expect(proxy.busy()).toBe(true);
          withdrawn.abort();
          await dropped;
          expect(proxy.busy()).toBe(false);
          await proxy.holdCopilotSignIn('another:0', live());

          const held = proxy.holdCopilotSignIn(lent.generation, live());
          expect(await soon(held)).toBe('pending');
          await act(proxy);
          await held;
          await proxy.holdCopilotSignIn(lent.generation, live());

          vaultSelected = true;
          const after = proxy.lendCopilotSignIn(live());
          if (_name === 'quits')
            await expect(after).rejects.toMatchObject({
              name: 'CopilotVaultUnavailableError',
              code: 'unavailable',
            });
          else
            await expect(after).resolves.toEqual({
              state: 'unavailable',
              reason: 'moved',
            });
          expect(lend).toHaveBeenCalledTimes(1);
        },
      );
    });

    it('is on for macOS and Windows and off for Linux, and works only in a build that checks the service is its own', async () => {
      const { COPILOT_SEALED_IMPORT_SWITCH } =
        await import('@canopy/core-platform/copilot-sealed-import-switch');
      expect(COPILOT_SEALED_IMPORT_SWITCH).toEqual({
        darwin: true,
        win32: true,
        linux: false,
      });
      const { vault } = await world();
      const install = async (): Promise<() => void> => {
        let bind = (): void => undefined;
        await jest.isolateModulesAsync(async () => {
          const connection = await import('../connection');
          const seed = await import('../seed-handoff');
          connection.installCopilotVaultConnection();
          bind = (): void => {
            connection.bindCopilotVaultConnection(vault);
            expect(seed.triggerCopilotSeedHandoff('service')).toBeUndefined();
          };
        });
        return bind;
      };
      const switches = { [process.platform]: false };
      jest.doMock('@canopy/core-platform/copilot-sealed-import-switch', () => ({
        COPILOT_SEALED_IMPORT_SWITCH: switches,
      }));
      let asksProof = true;
      jest.doMock('../../canopy-runtime/spawn-seed-server-proof', () => ({
        asksSpawnServerProof: (): boolean => asksProof,
        sealsCopilotGrants: (): boolean => asksProof,
      }));
      try {
        expect(await install()).not.toThrow();
        switches[process.platform] = true;
        asksProof = false;
        expect(await install()).not.toThrow();
        asksProof = true;
        expect(await install()).toThrow(
          'Copilot authority is already composed.',
        );
      } finally {
        jest.dontMock('@canopy/core-platform/copilot-sealed-import-switch');
        jest.dontMock('../../canopy-runtime/spawn-seed-server-proof');
      }
    }, 60_000);
  });
}
