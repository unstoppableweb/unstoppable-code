import type * as RouteModule from '../daemon-copilot-vault-route';
import type * as VaultConnectionModule from '../vault-connection';
import type * as ConnectionModule from '../connection';
import type * as SeedHandoffModule from '../seed-handoff';
import type * as GrantAuthorityModule from '../grant-authority';
import type * as CredentialStoreModule from '../credential-store';
import type * as ConnectionProxyModule from '../connection-proxy';
import type * as LegacyConnectionModule from '../legacy-connection';
import type * as DaemonCopilotSignInModule from '../../canopy-runtime/daemon-copilot-sign-in';
import type * as PreferencesStoreModule from '../../lib/preferences-store';
import type * as DeviceFlowModule from '@canopy/desktop-shared/node/copilot/device-flow';
import type * as PathsModule from '../../lib/paths';
import type * as ChatTabsReaderModule from '../../lib/chat-tabs-reader';
import type * as TranscriptForkContextModule from '../../agents/transcript-fork-context';
import type { CopilotConnectionBackend } from '../connection-proxy';
import type * as DaemonAccessModule from '../../canopy-runtime/electron-daemon-access';
import type * as DaemonHealthModule from '../../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonConnectionService } from '../../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import type * as CoreClientNodeModule from '@canopy/core-client/node';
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
import type * as NodeFsPromises from 'node:fs/promises';
import type { RunningCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import type { MainLogger } from 'electron-log';
import type { CopilotNativeFixture } from '../../../../../../packages/copilot-recipient/src/__tests__/helpers/copilot';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

interface Provider {
  readonly purposes: string[];
  readonly approvals: (CopilotCallbackReply | 'rejected')[];
  readonly replies: CopilotCallbackReply[];
  asks: readonly CopilotCallbackRequest[];
  native?: CopilotNativeFixture;
  entered?: () => void;
  hold: boolean;
}

const INSTALLED: CopilotConnectionStatus = {
  supported: true,
  installed: true,
  enabled: false,
  version: '1.0.0',
  phase: 'idle',
  account: null,
};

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

type DaemonPool = (
  authorityId: string,
  attach: () => Promise<ElectronDaemonClient>,
) => ElectronDaemonConnectionService<ElectronDaemonClient>;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function registerDaemonCopilotVaultGoldenSuite(): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;
  posix('main Copilot vault port on core-daemon (CAN-10638 P9-C2c)', () => {
    let root = '';
    let daemon: RunningCanopyDaemon | undefined;
    const clients: { close(): Promise<void> }[] = [];
    const pools: { dispose(): Promise<void> }[] = [];
    let provider: Provider;
    let keys: FakeSecretProtection | undefined;
    const legacyCalls: string[] = [];
    let route: typeof RouteModule;
    let vaultConnection: typeof VaultConnectionModule;
    let connectionProxy: typeof ConnectionProxyModule;
    let mainLog: MainLogger;

    const mockLegacy = (): void => {
      jest.doMock('../legacy-connection', () => {
        const record = (name: string) => (): Promise<never> => {
          legacyCalls.push(name);
          return Promise.reject(new Error(`legacy ${name}`));
        };
        return {
          COPILOT_SETUP_TIMEOUT_MS: 30 * 60_000,
          COPILOT_INSTALL_TIMEOUT_MS: 10 * 60_000,
          authorizeCopilotDevice: record('authorize'),
          copilotInstallationStatus: record('installation'),
          copilotConnectionStatus: record('status'),
          openManagedCopilotRuntime: record('open'),
          connectCopilot: record('connect'),
          disconnectCopilot: record('disconnect'),
          listCopilotModels: record('models'),
          readCopilotAccountUsage: record('usage'),
          revokeCopilotRuntimes: record('revoke'),
          shutdownCopilotRuntimes: record('shutdown'),
          recoverCopilotAtStartup: record('recover'),
          resetCopilotShutdownForTests: (): void => undefined,
        };
      });
    };

    beforeAll(async () => {
      mockLegacy();
      await jest.isolateModulesAsync(async () => {
        route = await import('../daemon-copilot-vault-route');
        vaultConnection = await import('../vault-connection');
        connectionProxy = await import('../connection-proxy');
        mainLog = (await import('electron-log/main.js')).default;
      });
    });
    afterAll(() => {
      jest.dontMock('../legacy-connection');
    });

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
      for (const pool of pools.splice(0))
        await pool.dispose().catch(() => undefined);
      for (const client of clients.splice(0))
        await client.close().catch(() => undefined);
      await daemon?.stop('test').catch(() => undefined);
      daemon = undefined;
      await rm(root, { recursive: true, force: true });
    });

    async function startDaemon(
      secret: Buffer,
      secure: string = join(root, 'secure'),
      composed = true,
      restarted = false,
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
        }).catch(() => 'rejected' as const);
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
      sealSecret: Buffer = secret,
    ): Promise<ElectronDaemonClient> {
      const { createHash, randomBytes } = await import('node:crypto');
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
              () => {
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
        () => null,
      );
      if (text === null) return {};
      const document: unknown = JSON.parse(text);
      const stored: unknown =
        typeof document === 'object' && document !== null
          ? Reflect.get(document, 'preferences')
          : undefined;
      const value: unknown =
        typeof stored === 'object' && stored !== null
          ? Reflect.get(stored, 'copilotVaultSelection')
          : undefined;
      if (value === undefined) return {};
      return {
        copilotVaultSelection:
          CopilotHostSelectionSchema.safeParse(value).data ?? null,
      };
    }

    async function backend(
      open: () => Promise<ElectronDaemonClient>,
      options: {
        ownsDaemon?: boolean;
        heldElsewhere?: boolean;
        authorize?: Parameters<
          typeof VaultConnectionModule.createCopilotVaultConnection
        >[0]['authorize'];
        onLeaseActive?: () => void;
        pool?: DaemonPool;
      } = {},
    ): Promise<{
      backend: CopilotConnectionBackend;
      authorized: () => number;
      port: ReturnType<typeof RouteModule.createCopilotVaultDaemonPort>;
    }> {
      const { createElectronDaemonConnectionService } =
        await import('../../canopy-runtime/electron-daemon-connection');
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
          ...(options.onLeaseActive && {
            onLeaseActive: options.onLeaseActive,
          }),
          attach,
        });
      pools.push(pool);
      const routeSessions = route.createCopilotVaultRouteSessions({
        selected: () => true,
        connections: () => pool,
        filesContext: () =>
          Promise.resolve({ authorityId, canonicalDataRoot: root }),
        sameDataRoot: () => Promise.resolve(true),
        health: {
          isLatched: () => false,
          enableConsumer: () => undefined,
          noteFallback: () => undefined,
        },
        onLeaseActive: () => (): void => undefined,
        adoptOwner: () => Promise.resolve(undefined),
        isAnotherBuild: () => false,
      });
      let authorized = 0;
      const port = route.createCopilotVaultDaemonPort({
        ...routeSessions,
        environment: () => ({ PATH: '/usr/bin' }),
        ownsDaemon: () => options.ownsDaemon ?? true,
        daemonHeldElsewhere: () =>
          Promise.resolve(
            options.heldElsewhere ?? options.ownsDaemon === false,
          ),
      });
      return {
        backend: vaultConnection.createCopilotVaultConnection({
          port,
          installation: () => Promise.resolve(INSTALLED),
          preferences: async () => ({
            ...({} as PreferencesData),
            ...(await selection()),
          }),
          authorize: (signal, progress) => {
            authorized += 1;
            return (options.authorize ?? (() => Promise.resolve(grant())))(
              signal,
              progress,
            );
          },
        }),
        authorized: () => authorized,
        port,
      };
    }

    async function crossing(
      channel: 'change-account' | 'connect' | 'models' | 'status',
      error: unknown,
    ): Promise<string> {
      let text = '';
      jest.doMock('../../ipc/app-error-policy', () => ({
        ipcShowsRawErrorDetail: (): boolean => false,
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { toIpcRejection } =
            await import('../../ipc/app-error-rejection');
          const { message } = toIpcRejection(
            `copilot-connection:${channel}`,
            error,
          );
          text = String(Reflect.get(JSON.parse(message), 'legacy'));
        });
      } finally {
        jest.dontMock('../../ipc/app-error-policy');
      }
      return text;
    }

    async function connected(
      secret: Buffer,
    ): Promise<{ vault: CopilotConnectionBackend }> {
      const running = await startDaemon(secret);
      const { backend: vault } = await backend(() => connect(running, secret));
      await expect(
        vault.connectCopilot(new AbortController().signal, () => undefined),
      ).resolves.toMatchObject({
        phase: 'connected',
        account: { host: 'https://github.com', login: 'pilot' },
      });
      return { vault };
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

    it('connects through a sealed setup, then reads status, models and quota over the daemon', async () => {
      const { randomBytes } = await import('node:crypto');
      const { vault } = await connected(randomBytes(32));
      expect(provider.purposes).toContain('setup-probe');
      await expect(vault.copilotConnectionStatus()).resolves.toMatchObject({
        enabled: true,
        phase: 'connected',
        account: { login: 'pilot' },
      });
      await expect(
        vault.listCopilotModels(new AbortController().signal),
      ).resolves.toEqual([
        expect.objectContaining({ id: 'copilot:gpt-5', rawModelId: 'gpt-5' }),
      ]);
      await expect(
        vault.readCopilotAccountUsage(new AbortController().signal),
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
      expect(provider.purposes).toEqual(
        expect.arrayContaining(['models', 'quota']),
      );
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('carries an approval round trip; a failed or missing approval denies', async () => {
      const { randomBytes } = await import('node:crypto');
      const { vault } = await connected(randomBytes(32));
      const open = (): ReturnType<
        CopilotConnectionBackend['openManagedCopilotRuntime']
      > =>
        vault.openManagedCopilotRuntime({
          signal: new AbortController().signal,
          purpose: 'session',
          owner: { kind: 'turn', id: 'turn-1' },
          cwd: root,
        });

      const asked: string[] = [];
      await expect(
        (await open()).runTurn(
          turnRequest((request) => {
            asked.push(request.toolName);
            return Promise.resolve({ decision: 'allow' });
          }),
        ),
      ).resolves.toMatchObject({ sessionId: 'session-1', text: 'ran ls' });
      expect(asked).toEqual(['shell']);
      expect(provider.approvals).toEqual([
        expect.objectContaining({ kind: 'approval', allow: true }),
      ]);

      await expect(
        (await open()).runTurn(
          turnRequest(() => Promise.reject(new Error('approval failed'))),
        ),
      ).resolves.toMatchObject({ text: 'denied' });
      expect(provider.approvals[1]).toEqual(
        expect.objectContaining({ kind: 'approval', allow: false }),
      );

      const abort = new AbortController();
      const waiting = deferred();
      const run = (await open()).runTurn(
        turnRequest(() => {
          waiting.resolve();
          return new Promise<never>(() => undefined);
        }, abort.signal),
      );
      void run.catch(() => undefined);
      await waiting.promise;
      abort.abort();
      await expect(run).rejects.toThrow();
      const deadline = Date.now() + 5_000;
      while (provider.approvals.length < 3 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(provider.approvals[2]).toBe('rejected');
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    describe('a turn that reads its own chat while the daemon owns chat storage (CAN-11145)', () => {
      const SAVED = 'an earlier private message';
      const SCOPE = { projectId: 'cowork-default', worktreeId: 'worktree-1' };
      type TurnRequest = ReturnType<typeof turnRequest>;
      let vault: CopilotConnectionBackend;
      let reader: typeof ChatTabsReaderModule;
      let fork: typeof TranscriptForkContextModule;

      beforeEach(async () => {
        const { randomBytes } = await import('node:crypto');
        jest.doMock('../../services/session-chat-scope-reads', () => ({
          readSessionChatScope: (
            _projectId: string,
            _worktreeId: string,
            { chatIds = [] }: { chatIds?: readonly string[] },
          ): Promise<unknown> =>
            Promise.resolve({
              tabsFile: {
                version: 1,
                activeTabId: chatIds[0],
                tabs: chatIds.map((id) => ({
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
        reader = await import('../../lib/chat-tabs-reader');
        fork = await import('../../agents/transcript-fork-context');
        ({ vault } = await connected(randomBytes(32)));
        await vault.listCopilotModels(new AbortController().signal);
      }, 60_000);
      afterEach(() => {
        jest.restoreAllMocks();
        jest.dontMock('../../services/session-chat-scope-reads');
        jest.dontMock('../../canopy-runtime/daemon-chat-hosted-turn-settings');
      });

      async function send(
        chatId: string,
        request: Partial<TurnRequest>,
      ): ReturnType<
        Awaited<
          ReturnType<CopilotConnectionBackend['openManagedCopilotRuntime']>
        >['runTurn']
      > {
        const runtime = await vault.openManagedCopilotRuntime({
          signal: new AbortController().signal,
          purpose: 'session',
          owner: { kind: 'turn', id: chatId },
          cwd: root,
        });
        return runtime.runTurn({
          ...turnRequest(() => Promise.resolve({ decision: 'allow' })),
          turnId: chatId,
          ...request,
        });
      }

      function chat(chatId: string): {
        readonly read: string[];
        readonly request: Partial<TurnRequest>;
      } {
        const read: string[] = [];
        const own = async (callback: string): Promise<void> => {
          const [saved] = await reader.readTurnChatTranscript(
            SCOPE.projectId,
            SCOPE.worktreeId,
            chatId,
          );
          if (saved?.id === `${chatId}-saved`) read.push(callback);
        };
        const context = new fork.TranscriptForkContext(
          { ...SCOPE, chatId },
          'Copilot',
        );
        const profile = join(root, chatId);
        return {
          read,
          request: {
            authorize: async () => {
              await own('approval');
              return { decision: 'allow' };
            },
            tools: [
              {
                name: 'app_tool',
                handler: async () => {
                  await own('tool');
                  return `tool of ${chatId}`;
                },
              },
            ],
            onUserInputRequest: async () => {
              await own('input');
              return { answer: `answer of ${chatId}`, wasFreeform: true };
            },
            preparePrompt: async (id) => {
              const earlier = await context.prompt(
                profile,
                id,
                `${chatId}-current`,
              );
              read.push('history');
              return `${earlier}\nlist files`;
            },
            beforePrompt: () => own('before-prompt'),
            onSession: () => own('session'),
            onPromptAccepted: async (id) => {
              const { mkdir } = await import('node:fs/promises');
              await mkdir(profile, { recursive: true });
              await context.delivered(profile, id);
              await own('prompt-accepted');
            },
            emit: () => own('emit'),
          },
        };
      }

      const ASKS: readonly CopilotCallbackRequest[] = [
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

      it('answers in new sessions of two chats at once and in a follow-up, with approvals, tools and questions', async () => {
        provider.asks = ASKS;
        const warned = jest.spyOn(mainLog, 'warn').mockImplementation();
        const chats = ['chat-a', 'chat-b'].map((id) => ({ id, ...chat(id) }));
        const turn = (
          { id, request }: (typeof chats)[number],
          sessionId?: string,
        ): ReturnType<typeof send> =>
          reader.withMainHostedChatReads({ ...SCOPE, chatId: id }, () =>
            send(id, { ...request, sessionId }),
          );
        const prompts = (): string[] =>
          provider.replies.flatMap((reply) =>
            reply.kind === 'history' ? [reply.prompt] : [],
          );

        for (const answer of await Promise.all(chats.map((each) => turn(each))))
          expect(answer).toMatchObject({ text: 'ran ls' });
        for (const { id, read } of chats) {
          expect([...read].sort()).toEqual([
            'approval',
            'before-prompt',
            'emit',
            'history',
            'input',
            'prompt-accepted',
            'session',
            'tool',
          ]);
          expect(
            prompts().filter((prompt) => prompt.includes(`${SAVED} of ${id}`)),
          ).toHaveLength(1);
          expect(provider.replies).toContainEqual({
            kind: 'input',
            answer: `answer of ${id}`,
            wasFreeform: true,
          });
          expect(provider.replies).toContainEqual({
            kind: 'tool',
            result: `tool of ${id}`,
          });
        }

        provider.replies.length = 0;
        await expect(turn(chats[0], 'session-1')).resolves.toMatchObject({
          text: 'ran ls',
        });
        expect(prompts()).toEqual(['\nlist files']);
        expect(warned).not.toHaveBeenCalled();
      }, 60_000);

      it('keeps the whole answer of a first message and a follow-up that end with long empty reasoning, after one app tool returned more than fits and another failed', async () => {
        const { nativeRuntime } =
          await import('../../../../../../packages/copilot-recipient/src/__tests__/helpers/copilot');
        const warned = jest.spyOn(mainLog, 'warn').mockImplementation();
        const long = 'final answer '.repeat(12_000);
        for (const sessionId of [undefined, 'session-1']) {
          const native = nativeRuntime({
            hold: true,
            sessionId: 'session-1',
            assistantText: 'Working on it.',
          });
          provider.native = native;
          const emitted: Record<string, unknown>[] = [];
          const sent = send('chat-a', {
            sessionId,
            preparePrompt: () => Promise.resolve('p'.repeat(70_000)),
            tools: [
              {
                name: 'app_tool',
                handler: (args: unknown): Promise<string> =>
                  JSON.stringify(args) === '{}'
                    ? Promise.resolve('result '.repeat(12_000))
                    : Promise.reject(new TypeError(SAVED)),
              },
            ],
            emit: (event) => {
              emitted.push(event);
            },
          });
          void sent.catch(() => undefined);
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
          await expect(call({})).resolves.toContain(
            'this result has 84000 characters',
          );
          await expect(call({ fail: true })).resolves.toEqual({
            textResultForLlm: SAVED,
            resultType: 'failure',
          });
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
          expect(JSON.stringify(emitted)).toContain(
            '"block":{"type":"thinking","text":""}',
          );
        }
        expect(warned.mock.calls).toEqual(
          Array(2).fill([
            expect.any(String),
            { stage: 'tool', name: 'TypeError' },
          ]),
        );
      }, 60_000);

      it('logs which limit refused a message, in the app and in the background service', async () => {
        provider.asks = [
          { kind: 'notice', name: 'tools-ready', digest: SAVED.repeat(20) },
        ];
        const warned = jest.spyOn(mainLog, 'warn').mockImplementation();
        await expect(send('chat-a', {})).rejects.toMatchObject({
          code: 'unavailable',
        });
        expect(warned.mock.calls).toEqual([
          [
            expect.any(String),
            {
              stage: 'run',
              name: 'CopilotConsumerUnavailableError',
              code: 'limit',
            },
          ],
        ]);
        const { readFile } = await import('node:fs/promises');
        const service = await readFile(
          join(
            root,
            'agent-observability',
            'diagnostics',
            'copilot-vault.jsonl',
          ),
          'utf8',
        );
        expect(service).toContain(
          '"code":"copilot.turn.rejected.limit","field":"digest"',
        );
        expect(service).not.toContain(SAVED);
      }, 60_000);

      it("logs a failed message by its error's name and code only", async () => {
        provider.asks = [{ kind: 'history', sessionId: 'session-1' }];
        const warned = jest.spyOn(mainLog, 'warn').mockImplementation();
        const { request } = chat('chat-a');
        const failure = async (
          overrides: Partial<TurnRequest>,
        ): Promise<unknown[]> => {
          warned.mockClear();
          await expect(
            send('chat-a', {
              ...request,
              onSession: () => undefined,
              ...overrides,
            }),
          ).rejects.toMatchObject({
            code: 'unavailable',
            message: 'Copilot runtime is unavailable.',
          });
          return warned.mock.calls.map(([, details]: unknown[]) => details);
        };
        const throwing =
          (fields: object): (() => Promise<never>) =>
          () =>
            Promise.reject(Object.assign(new Error(SAVED), fields));

        expect(await failure({})).toEqual([
          {
            stage: 'history',
            name: 'StorageWriteRefusedError',
            code: 'daemon_owned',
          },
        ]);
        for (const [fields, code] of [
          [
            { payload: { kind: 'capability_unavailable', message: SAVED } },
            'capability_unavailable',
          ],
          [
            {
              payload: {
                kind: 'unavailable',
                code: 'core.chat.turn.launch.refused',
                message: SAVED,
              },
            },
            'core.chat.turn.launch.refused',
          ],
          [
            { code: 'external.background_service_unavailable' },
            'external.background_service_unavailable',
          ],
          [{ reason: SAVED }, 'other'],
        ] as const)
          expect(
            await failure({
              preparePrompt: throwing({
                name: 'CanopyOperationError',
                ...fields,
              }),
            }),
          ).toEqual([{ stage: 'history', name: 'CanopyOperationError', code }]);
        expect(
          await failure({
            preparePrompt: throwing({ name: 'SystemError', code: 'EACCES' }),
          }),
        ).toEqual([{ stage: 'history', name: 'SystemError', code: 'EACCES' }]);
        expect(
          await failure({
            onSession: throwing({ name: SAVED, code: grant().accessToken }),
          }),
        ).toEqual([{ stage: 'notice:session', name: 'other', code: 'other' }]);
        expect(
          await failure({
            secretValues: ['Hunter'],
            preparePrompt: throwing({ name: 'HunterError', code: SAVED }),
          }),
        ).toEqual([{ stage: 'history', name: 'other', code: 'other' }]);

        warned.mockClear();
        await expect(
          send('chat-a', {
            preparePrompt: () => Promise.resolve('list files'),
            authorize: throwing({}),
          }),
        ).resolves.toMatchObject({ text: 'denied' });
        expect(warned.mock.calls).toEqual([
          [expect.any(String), { stage: 'approval', name: 'Error' }],
        ]);

        provider.asks = [
          { kind: 'notice', name: 'session', sessionId: 'another-session' },
        ];
        expect(await failure({})).toEqual([
          {
            stage: 'run',
            name: 'CopilotConsumerUnavailableError',
            code: 'channel',
          },
        ]);
      }, 60_000);
    });

    it('fails a turn typed when the daemon is lost mid-turn, and never reaches legacy', async () => {
      const { randomBytes } = await import('node:crypto');
      const { vault } = await connected(randomBytes(32));
      provider.hold = true;
      const entered = deferred();
      provider.entered = entered.resolve;
      const runtime = await vault.openManagedCopilotRuntime({
        signal: new AbortController().signal,
        purpose: 'session',
        owner: { kind: 'turn', id: 'turn-1' },
        cwd: root,
      });
      const run = runtime.runTurn(
        turnRequest(() => Promise.resolve({ decision: 'allow' })),
      );
      void run.catch(() => undefined);
      await entered.promise;
      await daemon?.stop('test');
      daemon = undefined;
      await expect(run).rejects.toMatchObject({
        code: 'unavailable',
        message: 'Copilot runtime is unavailable.',
      });
      await expect(vault.copilotConnectionStatus()).rejects.toMatchObject({
        name: 'CopilotVaultUnavailableError',
        code: 'unavailable',
      });
      expect(provider.approvals).toEqual([]);
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('refuses setup before the device flow on a daemon that proved no spawn secret', async () => {
      const { randomBytes } = await import('node:crypto');
      const secret = randomBytes(32);
      const running = await startDaemon(secret);
      const { backend: vault, authorized } = await backend(() =>
        connect(running, secret, { peer: true, server: false }),
      );
      const refusal = vault.connectCopilot(
        new AbortController().signal,
        () => undefined,
      );
      await expect(refusal).rejects.toMatchObject({
        name: 'CopilotVaultUnavailableError',
        repair: 'restart-background-service',
      });
      await expect(refusal).rejects.toThrow(
        /^Restart .+ to connect Copilot\.$/,
      );
      const changed = vault.connectCopilot(
        new AbortController().signal,
        () => undefined,
        true,
      );
      for (const crossed of [
        refusal.catch((error: unknown) => crossing('connect', error)),
        changed.catch((error: unknown) => crossing('change-account', error)),
      ])
        await expect(crossed).resolves.toMatch(
          /^CopilotVaultUnavailableError: Restart .+ to connect Copilot\.$/,
        );
      const listed = vault.listCopilotModels(new AbortController().signal);
      await expect(listed).rejects.toMatchObject({
        repair: 'restart-background-service',
      });
      await expect(
        listed.catch((error: unknown) => crossing('models', error)),
      ).resolves.toMatch(
        /^CopilotVaultUnavailableError: Restart .+ to connect Copilot\.$/,
      );
      expect(authorized()).toBe(0);
      expect(provider.purposes).toEqual([]);
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('refuses vault reads with the takeover step where main holds no peer proof', async () => {
      const { randomBytes } = await import('node:crypto');
      const secret = randomBytes(32);
      const running = await startDaemon(secret);
      const stranger = randomBytes(32);
      const { backend: vault, authorized } = await backend(
        () => connect(running, stranger, { peer: false, server: false }),
        { ownsDaemon: false },
      );
      for (const read of [
        (): Promise<unknown> => vault.copilotConnectionStatus(),
        (): Promise<unknown> =>
          vault.connectCopilot(new AbortController().signal, () => undefined),
      ]) {
        const refusal = read();
        await expect(refusal).rejects.toMatchObject({
          name: 'CopilotVaultUnavailableError',
          repair: 'take-over-background-service',
        });
        await expect(refusal).rejects.toThrow('Quit the CLI or restart');
      }
      const status = vault.copilotConnectionStatus();
      await expect(
        status.catch((error: unknown) => crossing('status', error)),
      ).resolves.toMatch(
        /^CopilotVaultUnavailableError: Copilot isn't available while the CLI runs the background service\. Quit the CLI or restart .+\.$/,
      );
      for (const channel of ['status', 'connect'] as const)
        await expect(
          crossing(
            channel,
            new connectionProxy.CopilotVaultUnavailableError({
              kind: 'take-over-background-service',
              message: 'socket /tmp/daemon.sock refused',
            }),
          ),
        ).resolves.not.toContain('daemon.sock');
      const { backend: unheld } = await backend(
        () => connect(running, stranger, { peer: false, server: false }),
        { ownsDaemon: false, heldElsewhere: false },
      );
      await expect(unheld.copilotConnectionStatus()).rejects.toThrow(
        /^Copilot runtime is unavailable\.$/,
      );
      expect(authorized()).toBe(0);
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    describe("main's Copilot seed handoff (CAN-10639 S2c)", () => {
      const IMPORT = 'core.vault.copilot.import';
      interface Custody {
        readonly seed: typeof SeedHandoffModule;
        readonly authority: typeof GrantAuthorityModule;
        readonly store: typeof CredentialStoreModule;
        readonly proxy: typeof ConnectionProxyModule;
        readonly paths: typeof PathsModule;
      }
      async function custody(): Promise<Custody> {
        const modules: Custody = {
          seed: await import('../seed-handoff'),
          authority: await import('../grant-authority'),
          store: await import('../credential-store'),
          proxy: await import('../connection-proxy'),
          paths: await import('../../lib/paths'),
        };
        modules.authority.beginCopilotMigrationBarrier().release();
        return modules;
      }

      function settledNow<T>(work: Promise<T>): Promise<T | 'pending'> {
        return Promise.race([
          work,
          new Promise<'pending'>((resolve) =>
            setImmediate(() => resolve('pending')),
          ),
        ]);
      }

      type SeedPort = SeedHandoffModule.CopilotSeedImportPort;
      interface Rig {
        readonly modules: Custody;
        readonly handoff: SeedHandoffModule.CopilotSeedHandoff;
        readonly proxy: ConnectionProxyModule.CopilotConnectionProxy;
        wire(): string[];
        readonly answers: unknown[];
        readonly predecessors: (string | null)[];
        readonly recovers: unknown[];
        readonly logs: string[];
        synced(): number;
        legacy(): Promise<string>;
        daemon(): RunningCanopyDaemon;
        restart(): Promise<void>;
        reopen(): void;
        reattached(): Promise<void>;
      }
      async function rig(
        options: {
          legacy?: boolean;
          proofs?: { peer: boolean; server: boolean };
          sealSecret?: Buffer;
          ownsDaemon?: boolean;
          daemonSecure?: string;
          importSealed?: (
            real: SeedPort['importSealed'],
            ...args: Parameters<SeedPort['importSealed']>
          ) => ReturnType<SeedPort['importSealed']>;
          recoverImport?: (
            real: SeedPort['recoverImport'],
          ) => ReturnType<SeedPort['recoverImport']>;
          unavailable?: () => boolean;
          busy?: () => boolean;
          before?: (modules: Custody) => Promise<void>;
          composed?: boolean;
          pool?: DaemonPool;
        } = {},
      ): Promise<Rig> {
        const { randomBytes } = await import('node:crypto');
        const modules = await custody();
        const mainSecure = dirname(
          modules.paths.getCopilotCredentialFilePath(),
        );
        if (options.legacy !== false) {
          const value = grant();
          await modules.store.createCopilotCredential({
            clientId: value.clientId,
            host: value.host,
            login: value.login,
            id: value.id,
            accessToken: value.accessToken,
            accessTokenExpiresAt: value.accessTokenExpiresAt,
            refreshToken: value.refreshToken,
            refreshTokenExpiresAt: value.refreshTokenExpiresAt,
          });
        }
        await options.before?.(modules);
        let secret = randomBytes(32);
        let running = await startDaemon(
          secret,
          options.daemonSecure ?? mainSecure,
          options.composed ?? true,
        );
        const spies: jest.SpyInstance[] = [];
        let reattach = deferred();
        const { backend: vault, port } = await backend(
          async () => {
            const client = await connect(
              running,
              secret,
              options.proofs,
              options.sealSecret ?? secret,
            );
            spies.push(jest.spyOn(client, 'instruction'));
            return client;
          },
          {
            ownsDaemon: options.ownsDaemon ?? true,
            onLeaseActive: () => reattach.resolve(),
            pool: options.pool,
          },
        );
        const answers: unknown[] = [];
        const predecessors: (string | null)[] = [];
        const recovers: unknown[] = [];
        const real: SeedPort['importSealed'] = (...args) =>
          port.importSealed(...args);
        const realRecover: SeedPort['recoverImport'] = () =>
          port.recoverImport();
        const seedPort: SeedPort = {
          ownsDaemon: () => port.ownsDaemon(),
          admitImport: () =>
            options.unavailable?.()
              ? Promise.resolve('unavailable')
              : port.admitImport(),
          recoverImport: () =>
            (options.recoverImport
              ? options.recoverImport(realRecover)
              : realRecover()
            ).then(
              (outcome) => {
                recovers.push(outcome);
                return outcome;
              },
              (error: unknown) => {
                recovers.push(error);
                throw error;
              },
            ),
          async importSealed(...args) {
            predecessors.push(args[1]);
            const answer = await (
              options.importSealed
                ? options.importSealed(real, ...args)
                : real(...args)
            ).catch((error: unknown) => {
              answers.push(error);
              throw error;
            });
            answers.push(answer);
            return answer;
          },
        };
        let synced = 0;
        const logs: string[] = [];
        const handoff = modules.seed.createCopilotSeedHandoff({
          log: (line) => logs.push(line),
          port: seedPort,
          readSelection: selection,
          syncPreferences: () => {
            synced += 1;
            return Promise.resolve();
          },
          beginBarrier: modules.authority.beginCopilotMigrationBarrier,
          activity: { busy: options.busy ?? ((): boolean => false) },
        });
        const record = (name: string) => (): Promise<never> => {
          legacyCalls.push(name);
          return Promise.reject(new Error(`legacy ${name}`));
        };
        const proxy = modules.proxy.createCopilotConnectionProxy({
          legacy: {
            copilotConnectionStatus: record('status'),
            openManagedCopilotRuntime: record('open'),
            connectCopilot: record('connect'),
            disconnectCopilot: record('disconnect'),
            listCopilotModels: record('models'),
            readCopilotAccountUsage: record('usage'),
            revokeCopilotRuntimes: () => Promise.resolve(),
            shutdownCopilotRuntimes: () => Promise.resolve(),
            recoverCopilotAtStartup: record('recover'),
          },
          selected: async () => {
            await handoff.paused();
            return (await selection()).copilotVaultSelection !== undefined;
          },
          vault: () => vault,
        });
        return {
          modules,
          handoff,
          proxy,
          wire: () =>
            spies.flatMap((spy) =>
              spy.mock.calls.map((call: unknown[]) => String(call[0])),
            ),
          answers,
          predecessors,
          recovers,
          logs,
          synced: () => synced,
          legacy: () =>
            Promise.resolve()
              .then(() => modules.authority.readCopilotCredential())
              .then(
                (read) => read.status,
                (error: unknown) =>
                  error instanceof Error ? error.name : 'failed',
              ),
          daemon: () => running,
          async restart(): Promise<void> {
            reattach = deferred();
            secret = randomBytes(32);
            running = await startDaemon(
              secret,
              options.daemonSecure ?? mainSecure,
              options.composed ?? true,
              true,
            );
          },
          reopen: () => port.reopen(),
          reattached: () => reattach.promise,
        };
      }

      it('imports the legacy grant, selects it and routes to the vault, with no legacy fallback afterwards', async () => {
        const r = await rig();
        await r.handoff.run();
        expect(r.answers).toEqual([{ kind: 'published' }]);
        expect(r.predecessors).toEqual([null]);
        expect(r.logs).toEqual([
          'copilot.handoff.admitted',
          'copilot.handoff.captured:present',
          'copilot.handoff.sent',
          'copilot.handoff.result:published',
          'copilot.handoff.detached',
        ]);
        expect((await selection()).copilotVaultSelection).toMatchObject({
          state: 'selected',
          identity: { origin: 'import', account: { login: 'pilot' } },
        });
        expect(r.synced()).toBe(1);
        expect(await r.legacy()).toBe('CopilotSignInMovingError');
        await expect(r.proxy.copilotConnectionStatus()).resolves.toMatchObject({
          phase: 'connected',
          account: { login: 'pilot' },
        });
        await expect(
          r.proxy.listCopilotModels(new AbortController().signal),
        ).resolves.toEqual([expect.objectContaining({ id: 'copilot:gpt-5' })]);
        const sent = r.wire().filter((name) => name === IMPORT).length;
        await r.handoff.run();
        expect(r.wire().filter((name) => name === IMPORT)).toHaveLength(sent);
        expect(legacyCalls).toEqual([]);
      }, 60_000);

      it('releases legacy after a refused import, and legacy keeps serving', async () => {
        const { randomBytes } = await import('node:crypto');
        const r = await rig({ sealSecret: randomBytes(32) });
        await r.handoff.run();
        expect(r.answers).toEqual([{ kind: 'refused', reason: 'denied' }]);
        expect(await selection()).toEqual({});
        expect(await r.legacy()).toBe('present');
      }, 60_000);

      async function elsewhere(): Promise<string> {
        const { mkdir, writeFile } = await import('node:fs/promises');
        const folder = join(root, 'elsewhere');
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await writeFile(join(folder, 'copilot-account.enc'), 'other');
        return folder;
      }

      it('resends a stale import once, after a fresh capture', async () => {
        const { copyFile } = await import('node:fs/promises');
        const folder = await elsewhere();
        let first = true;
        const r = await rig({
          daemonSecure: folder,
          importSealed: async (real, ...args) => {
            const answer = await real(...args);
            if (first) {
              first = false;
              await copyFile(
                r.modules.paths.getCopilotCredentialFilePath(),
                join(folder, 'copilot-account.enc'),
              );
            }
            return answer;
          },
        });
        await r.handoff.run();
        expect(r.answers).toEqual([
          { kind: 'refused', reason: 'stale' },
          { kind: 'published' },
        ]);
      }, 60_000);

      it('releases legacy after a second stale answer: one resend only', async () => {
        const r = await rig({ daemonSecure: await elsewhere() });
        await r.handoff.run();
        expect(r.answers).toEqual([
          { kind: 'refused', reason: 'stale' },
          { kind: 'refused', reason: 'stale' },
        ]);
        expect(await selection()).toEqual({});
        expect(await r.legacy()).toBe('present');
      }, 60_000);

      it.each<[string, Parameters<typeof rig>[0], string, string]>([
        [
          'an unproven daemon',
          { proofs: { peer: true, server: false } },
          'present',
          'skipped:unproven',
        ],
        [
          'a daemon this launch does not own',
          { ownsDaemon: false },
          'present',
          'skipped:not-owner',
        ],
        [
          'a connection without the peer-only import grant',
          { proofs: { peer: false, server: true } },
          'present',
          'skipped:not-composed',
        ],
        [
          'a locked keyring',
          {
            before: async (): Promise<void> => {
              const { safeStorage } = await import('electron');
              jest
                .spyOn(safeStorage, 'decryptString')
                .mockImplementation(() => {
                  throw new Error('The keyring is locked.');
                });
            },
          },
          'unreadable',
          'released',
        ],
        ['an absent legacy file', { legacy: false }, 'absent', 'released'],
      ])(
        'sends nothing for %s, and never leaves legacy fenced',
        async (_name, options, legacy, last) => {
          const r = await rig(options);
          try {
            await r.handoff.run();
            expect(r.logs.at(-1)).toBe(`copilot.handoff.${last}`);
            expect(r.wire()).not.toContain(IMPORT);
            expect(await selection()).toEqual({});
            expect(await r.legacy()).toBe(legacy);
          } finally {
            jest.restoreAllMocks();
          }
        },
        60_000,
      );

      it('keeps legacy fenced after an import whose answer was lost, until the daemon settles it', async () => {
        let inflight: Promise<unknown> | undefined;
        const r = await rig({
          importSealed: async (real, ...args) => {
            const [generation, predecessor, bytes] = args;
            const running = real(
              generation,
              predecessor,
              Uint8Array.from(bytes),
            );
            inflight = running;
            let done = false;
            void running.finally(() => {
              done = true;
            });
            while (
              !done &&
              (await selection()).copilotVaultSelection?.state !== 'prepared'
            )
              await new Promise((resolve) => setImmediate(resolve));
            throw new Error('The request timed out.');
          },
        });
        await r.handoff.run();
        expect(r.answers).toEqual([expect.any(Error)]);
        expect(
          r.recovers.filter(
            (outcome) => outcome !== 'unresolved' && outcome !== 'published',
          ),
        ).toEqual([]);
        expect(r.logs).toContain('copilot.handoff.recover:1:unresolved');
        expect(r.logs).not.toContain('copilot.handoff.released');
        expect(r.logs.at(-1)).toBe('copilot.handoff.detached');
        expect(await r.legacy()).toBe('CopilotSignInMovingError');
        await expect(inflight).resolves.toEqual({ kind: 'published' });
        await r.handoff.run();
        expect(r.answers).toHaveLength(1);
        expect(await r.legacy()).toBe('CopilotSignInMovingError');
        expect((await selection()).copilotVaultSelection).toMatchObject({
          state: 'selected',
          identity: { origin: 'import' },
        });
        await expect(r.proxy.copilotConnectionStatus()).resolves.toMatchObject({
          phase: 'connected',
        });
        expect(legacyCalls).toEqual([]);
      }, 60_000);

      it('is a quiet no-op where the vault is bound but the daemon composes no import, and legacy keeps serving', async () => {
        const r = await rig({ composed: false });
        await r.handoff.run();
        expect(r.wire()).not.toContain(IMPORT);
        expect(r.logs).toEqual(['copilot.handoff.skipped:not-composed']);
        expect(await selection()).toEqual({});
        expect(await r.legacy()).toBe('present');
        await expect(r.proxy.copilotConnectionStatus()).rejects.toThrow(
          'legacy status',
        );
        expect(legacyCalls).toEqual(['status']);
        await r.handoff.run();
        expect(r.wire()).not.toContain(IMPORT);
        expect(await r.legacy()).toBe('present');
      }, 60_000);

      it("retries an abandoned import (disabled, no pin) at the next attach, naming its receipt's generation", async () => {
        const { randomUUID } = await import('node:crypto');
        const { writeFile } = await import('node:fs/promises');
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
                  account: {
                    host: 'https://github.com',
                    login: 'pilot',
                    id: '123',
                  },
                  origin: 'import',
                },
                pinGeneration: 'abandoned-generation',
                pin: null,
                state: 'disabled',
              },
            },
          }),
        );
        const r = await rig();
        await r.handoff.run();
        expect(r.predecessors).toEqual(['abandoned-generation']);
        expect(r.answers).toEqual([{ kind: 'published' }]);
        expect((await selection()).copilotVaultSelection).toMatchObject({
          state: 'selected',
          identity: { origin: 'import' },
        });
      }, 60_000);

      it.each<[string, boolean]>([
        ["main resends naming the receipt's generation", false],
        ["a reopen's self-recover runs first, then main's resend", true],
      ])(
        'completes an import a daemon stop left prepared at the next attach after a restart: %s',
        async (_name, reopenFirst) => {
          const fsPromises: typeof NodeFsPromises =
            await import('node:fs/promises');
          const realLstat = fsPromises.lstat;
          const held = deferred();
          const failHeld = deferred();
          let armed = true;
          const down = deferred();
          const logged: string[] = [];
          const stderr = jest
            .spyOn(process.stderr, 'write')
            .mockImplementation((text) => {
              logged.push(String(text));
              return true;
            });
          const daemonCodes = (): unknown[] =>
            logged.flatMap((line): unknown[] => {
              try {
                const entry: unknown = JSON.parse(line);
                if (
                  typeof entry !== 'object' ||
                  entry === null ||
                  Reflect.get(entry, 'message') !== 'Copilot vault'
                )
                  return [];
                const details: unknown = Reflect.get(entry, 'details');
                return [
                  typeof details === 'object' && details !== null
                    ? Reflect.get(details, 'code')
                    : undefined,
                ];
              } catch {
                return [];
              }
            });
          try {
            const r = await rig({
              recoverImport: async (real) => {
                await down.promise;
                return real();
              },
            });
            const legacyPath = r.modules.paths.getCopilotCredentialFilePath();
            jest
              .spyOn(fsPromises, 'lstat')
              .mockImplementation(async (path, options) => {
                if (
                  armed &&
                  String(path) === legacyPath &&
                  (await selection()).copilotVaultSelection?.state ===
                    'prepared'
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
            const first = r.handoff.run();
            await held.promise;
            const prepared = (await selection()).copilotVaultSelection;
            if (prepared?.state !== 'prepared')
              throw new Error('Expected a prepared receipt.');
            const stopping = r.daemon().stop('test');
            await new Promise((resolve) => setImmediate(resolve));
            failHeld.resolve();
            await stopping;
            down.resolve();
            await first;
            expect(r.logs).toEqual([
              'copilot.handoff.admitted',
              'copilot.handoff.captured:present',
              'copilot.handoff.sent',
              expect.stringMatching(
                /^copilot\.handoff\.result:(unresolved|lost)$/,
              ),
              'copilot.handoff.recover:1:lost',
              'copilot.handoff.recover:2:lost',
              'copilot.handoff.recover:3:lost',
              'copilot.handoff.detached',
            ]);
            expect(r.recovers).toEqual([
              expect.any(Error),
              expect.any(Error),
              expect.any(Error),
            ]);
            expect(daemonCodes()).toContain('copilot.import.received');
            expect(daemonCodes()).not.toContain('copilot.import.published');
            expect(await r.legacy()).toBe('CopilotSignInMovingError');
            expect(prepared.pinGeneration).toEqual(expect.any(String));
            expect((await selection()).copilotVaultSelection).toEqual(prepared);

            await r.restart();
            await r.reattached();
            const codesBefore = daemonCodes().length;
            r.logs.length = 0;
            if (reopenFirst) r.reopen();
            await r.handoff.run();
            expect(r.predecessors).toEqual([null, prepared.pinGeneration]);
            expect(r.answers.at(-1)).toEqual({ kind: 'published' });
            expect(r.logs).toEqual([
              'copilot.handoff.admitted',
              'copilot.handoff.captured:present',
              'copilot.handoff.sent',
              'copilot.handoff.result:published',
              'copilot.handoff.detached',
            ]);
            const expected = [
              ...(reopenFirst ? ['copilot.reopen.selfRecover.resupply'] : []),
              'copilot.import.received',
              'copilot.import.published',
            ];
            expect(
              daemonCodes().slice(codesBefore, codesBefore + expected.length),
            ).toEqual(expected);

            expect(
              daemonCodes()
                .slice(codesBefore)
                .filter((code) =>
                  String(code).startsWith('copilot.reopen.selfRecover.'),
                ),
            ).toHaveLength(reopenFirst ? 1 : 0);
            const selected = (await selection()).copilotVaultSelection;
            expect(selected).toMatchObject({
              state: 'selected',
              identity: {
                operationId: prepared.identity.operationId,
                origin: 'import',
                account: { login: 'pilot' },
              },
            });
            expect(r.synced()).toBe(1);
            expect(await r.legacy()).toBe('CopilotSignInMovingError');
            await expect(
              r.proxy.copilotConnectionStatus(),
            ).resolves.toMatchObject({
              phase: 'connected',
              account: { login: 'pilot' },
            });
            const sent = r.wire().filter((name) => name === IMPORT).length;
            await r.handoff.run();
            expect(r.wire().filter((name) => name === IMPORT)).toHaveLength(
              sent,
            );
            expect(legacyCalls).toEqual([]);
          } finally {
            stderr.mockRestore();
            jest.restoreAllMocks();
          }
        },
        120_000,
      );

      it('a legacy call during the pause waits for the outcome, then proceeds; a demand already in flight is told the sign-in is moving', async () => {
        const entered = deferred();
        const go = deferred();
        const r = await rig({
          importSealed: async (real, ...args) => {
            entered.resolve();
            await go.promise;
            return real(...args);
          },
        });
        const running = r.handoff.run();
        await entered.promise;
        const demand = Promise.resolve().then(() =>
          r.modules.authority.readCopilotCredential(),
        );
        await expect(demand).rejects.toThrow(
          'Copilot is moving its sign-in. Try again in a moment.',
        );
        const status = r.proxy.copilotConnectionStatus();
        for (let turn = 0; turn < 5; turn += 1)
          expect(await settledNow(status)).toBe('pending');
        expect(legacyCalls).toEqual([]);
        go.resolve();
        await running;
        await expect(status).resolves.toMatchObject({
          phase: 'connected',
          account: { login: 'pilot' },
        });
        expect(legacyCalls).toEqual([]);
      }, 60_000);

      it('defers while a legacy Connect is in flight, and imports at the next attach once it ends', async () => {
        const finished = deferred();
        const tracked: {
          proxy?: ConnectionProxyModule.CopilotConnectionProxy;
        } = {};
        const r = await rig({
          busy: () => tracked.proxy?.busy() ?? false,
        });
        const legacyProxy = r.modules.proxy.createCopilotConnectionProxy({
          legacy: {
            copilotConnectionStatus: () => Promise.resolve(INSTALLED),
            openManagedCopilotRuntime: () =>
              Promise.reject(new Error('unused')),
            connectCopilot: async () => {
              await finished.promise;
              return INSTALLED;
            },
            disconnectCopilot: () => Promise.resolve(),
            listCopilotModels: () => Promise.resolve([]),
            readCopilotAccountUsage: () => Promise.reject(new Error('unused')),
            revokeCopilotRuntimes: () => Promise.resolve(),
            shutdownCopilotRuntimes: () => Promise.resolve(),
            recoverCopilotAtStartup: () => Promise.resolve(),
          },
          selected: () => Promise.resolve(false),
          vault: () => {
            throw new Error('unused');
          },
        });
        tracked.proxy = legacyProxy;
        const connecting = legacyProxy.connectCopilot(
          new AbortController().signal,
          () => undefined,
        );
        await r.handoff.run();
        expect(r.wire()).not.toContain(IMPORT);
        expect(await r.legacy()).toBe('present');
        finished.resolve();
        await connecting;
        await r.handoff.run();
        expect(r.answers).toEqual([{ kind: 'published' }]);
      }, 60_000);

      it.each(['busy', 'unavailable'] as const)(
        'spaces out its tries while Copilot or the service is %s, starts afresh on another service, and imports once that ends',
        async (reason) => {
          let blocked = true;
          const r = await rig({
            [reason]: () => blocked,
          });
          const skipped = (): number => {
            expect(
              r.logs.every(
                (line) => line === `copilot.handoff.skipped:${reason}`,
              ),
            ).toBe(true);
            return r.logs.length;
          };
          const ask = async (daemon: string): Promise<void> => {
            for (let turn = 0; turn < 5; turn += 1)
              await r.handoff.attached(daemon);
          };
          let now = performance.now();
          const clock = jest
            .spyOn(performance, 'now')
            .mockImplementation(() => now);
          try {
            await ask('first');
            expect(skipped()).toBe(1);
            now += 5_000;
            await ask('first');
            expect(skipped()).toBe(2);
            now += 5_000;
            await ask('first');
            expect(skipped()).toBe(2);
            now += 5_000;
            await ask('first');
            expect(skipped()).toBe(3);
            await ask('second');
            expect(skipped()).toBe(4);
            now += 5_000;
            await ask('second');
            expect(skipped()).toBe(5);
            blocked = false;
            await ask('second');
            expect(skipped()).toBe(5);
            now += 10_000;
            await ask('second');
          } finally {
            clock.mockRestore();
          }
          expect(r.answers).toEqual([{ kind: 'published' }]);
          expect((await selection()).copilotVaultSelection).toMatchObject({
            state: 'selected',
            identity: { origin: 'import' },
          });
        },
        60_000,
      );

      it('asks again within 5 s when an import answer is lost, however long it had been waiting', async () => {
        let busy = true;
        let lost = true;
        const r = await rig({
          busy: () => busy,
          importSealed: (real, ...args) =>
            lost ? Promise.reject(new Error('Lost.')) : real(...args),
          recoverImport: (real) =>
            lost ? Promise.reject(new Error('Lost.')) : real(),
        });
        let now = performance.now();
        const clock = jest
          .spyOn(performance, 'now')
          .mockImplementation(() => now);
        const ask = (): Promise<void> => r.handoff.attached('service');
        try {
          for (let turn = 0; turn < 10; turn += 1) {
            await ask();
            now += 300_000;
          }
          busy = false;
          await ask();
          expect(r.answers).toHaveLength(1);
          expect(await r.legacy()).toBe('CopilotSignInMovingError');
          await ask();
          expect(r.answers).toHaveLength(1);
          now += 5_000;
          await ask();
          expect(r.answers).toHaveLength(2);
          lost = false;
          now += 5_000;
          await ask();
        } finally {
          clock.mockRestore();
        }
        expect(r.answers.at(-1)).toEqual({ kind: 'published' });
      }, 60_000);

      it('never tries a service again once it could not prove it, and tries the next one', async () => {
        const r = await rig({ proofs: { peer: true, server: false } });
        let now = performance.now();
        const clock = jest
          .spyOn(performance, 'now')
          .mockImplementation(() => now);
        try {
          await r.handoff.attached('first');
          now += 86_400_000;
          await r.handoff.attached('first');
          expect(r.logs).toEqual(['copilot.handoff.skipped:unproven']);
          await r.handoff.attached('second');
          expect(r.logs).toHaveLength(2);
        } finally {
          clock.mockRestore();
        }
      }, 60_000);

      it('tries once on a background service it cannot prove, however often the app reuses a session, then imports once another one starts', async () => {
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
            const proofs = { peer: true, server: false };
            let authority = '';
            const r = await rig({
              proofs,
              pool: (authorityId, attach) => {
                authority = authorityId;
                host = {
                  authorityId,
                  canonicalDataRoot: root,
                  launch: { ports: { supervisor: {} } },
                  owner: { hasSpawned: (): boolean => true },
                  connect: attach,
                  dispose: (): Promise<void> => Promise.resolve(),
                };
                return access.getElectronDaemonConnections();
              },
            });
            r.modules.seed.installCopilotSeedHandoff(r.handoff);
            const ask = async (): Promise<void> => {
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
              await new Promise((resolve) => setTimeout(resolve, 20));
            };
            for (let turn = 0; turn < 5; turn += 1) await ask();
            expect(r.logs).toEqual(['copilot.handoff.skipped:unproven']);

            proofs.server = true;
            await r.daemon().stop('test');
            await r.restart();
            const deadline = Date.now() + 30_000;
            while (r.answers.length === 0 && Date.now() < deadline) await ask();
            expect(r.answers).toEqual([{ kind: 'published' }]);
            expect((await selection()).copilotVaultSelection).toMatchObject({
              state: 'selected',
              identity: { origin: 'import' },
            });
          });
        } finally {
          owner.abort();
          jest.restoreAllMocks();
          for (const mocked of [HOST, FLIP, CLIENT]) jest.dontMock(mocked);
        }
      }, 90_000);
    });

    describe('lends core-daemon the sign-in the app keeps (CAN-9913)', () => {
      const FLOW = '@canopy/desktop-shared/node/copilot/device-flow';
      const PREFERENCES = '../../lib/preferences-store';
      const signal = new AbortController().signal;

      interface Lender {
        readonly ask: (typeof DaemonCopilotSignInModule)['copilotSignInForDaemon'];
        readonly connection: typeof ConnectionModule;
        readonly authority: typeof GrantAuthorityModule;
        readonly grant: CopilotVaultGrant;
        readonly refreshed: jest.Mock;
        readonly preferences: Partial<PreferencesData>;
      }

      async function withLender(
        run: (lender: Lender) => Promise<void>,
        accessExpiresInMs = 7_200_000,
      ): Promise<void> {
        const preferences: Partial<PreferencesData> = {
          copilotEnabled: true,
          copilotAccount: { host: 'https://github.com', login: 'pilot' },
        };
        const now = Date.now();
        const refreshed = jest.fn(() =>
          Promise.resolve({
            accessToken: 'gho_renewed_by_the_app',
            accessTokenExpiresAt: new Date(now + 28_800_000).toISOString(),
            refreshToken: 'ghr_renewed_by_the_app',
            refreshTokenExpiresAt: new Date(now + 86_400_000).toISOString(),
          }),
        );
        jest.doMock('../legacy-connection', () =>
          jest.requireActual<typeof LegacyConnectionModule>(
            '../legacy-connection',
          ),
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
          refreshDeviceGrant: refreshed,
        }));
        try {
          await jest.isolateModulesAsync(async () => {
            const store: typeof CredentialStoreModule =
              await import('../credential-store');
            const authority: typeof GrantAuthorityModule =
              await import('../grant-authority');
            const connection: typeof ConnectionModule =
              await import('../connection');
            const { copilotSignInForDaemon }: typeof DaemonCopilotSignInModule =
              await import('../../canopy-runtime/daemon-copilot-sign-in');
            const { version: _version, ...value } = {
              ...grant(),
              accessTokenExpiresAt: new Date(
                now + accessExpiresInMs,
              ).toISOString(),
            };
            void _version;
            await store.createCopilotCredential(value);
            try {
              await run({
                ask: copilotSignInForDaemon,
                connection,
                authority,
                grant: { version: 1, ...value },
                refreshed,
                preferences,
              });
            } finally {
              await authority.clearCopilotGrant();
            }
          });
        } finally {
          jest.dontMock(PREFERENCES);
          jest.dontMock(FLOW);
          mockLegacy();
        }
      }

      it('gives the access token and names the account, and never the refresh token', async () => {
        await withLender(async ({ ask, grant: stored, refreshed }) => {
          await expect(ask({ op: 'check' }, signal)).resolves.toEqual({
            state: 'ready',
          });
          const lent = await ask({ op: 'lend' }, signal);
          expect(lent).toEqual({
            state: 'lent',
            accessToken: stored.accessToken,
            expiresAtMs: Date.parse(stored.accessTokenExpiresAt),
            account: { host: 'https://github.com', id: '123', login: 'pilot' },
            generation: expect.any(String) as unknown,
          });
          expect(JSON.stringify(lent)).not.toContain(stored.refreshToken);
          expect(refreshed).not.toHaveBeenCalled();
        });
      }, 60_000);

      it('renews the token itself in its last hour, and keeps the new refresh token too', async () => {
        await withLender(async ({ ask, grant: stored, refreshed }) => {
          const lent = await ask({ op: 'lend' }, signal);
          expect(lent).toMatchObject({
            state: 'lent',
            accessToken: 'gho_renewed_by_the_app',
          });
          expect(refreshed).toHaveBeenCalledTimes(1);
          expect(refreshed).toHaveBeenCalledWith(
            expect.anything(),
            stored.refreshToken,
            expect.anything(),
          );
          expect(JSON.stringify(lent)).not.toContain('ghr_');
        }, 600_000);
      }, 60_000);

      it('ends the use of the token on sign-out, and lends nothing after it', async () => {
        await withLender(async ({ ask, connection, preferences }) => {
          const lent = await ask({ op: 'lend' }, signal);
          if (lent.state !== 'lent') throw new Error('Expected a token.');
          const held = ask({ op: 'hold', generation: lent.generation }, signal);
          await new Promise((done) => setTimeout(done, 20));
          expect(await settledSoon(held)).toBe('pending');
          await connection.disconnectCopilot();
          await expect(held).resolves.toEqual({ state: 'ended' });
          expect(preferences.copilotEnabled).toBe(false);
          await expect(ask({ op: 'lend' }, signal)).resolves.toEqual({
            state: 'unavailable',
            reason: 'signed_out',
          });
          await expect(ask({ op: 'check' }, signal)).resolves.toEqual({
            state: 'unavailable',
            reason: 'signed_out',
          });
        });
      }, 60_000);

      it('lends nothing while the sign-in is frozen for its move, and again once the move is given up', async () => {
        await withLender(async ({ ask, authority }) => {
          const barrier = authority.beginCopilotMigrationBarrier();
          const moving = { state: 'unavailable', reason: 'moving' };
          await expect(ask({ op: 'lend' }, signal)).resolves.toEqual(moving);
          await expect(ask({ op: 'check' }, signal)).resolves.toEqual(moving);
          barrier.detach();
          await expect(ask({ op: 'lend' }, signal)).resolves.toEqual(moving);
          barrier.release();
          await expect(ask({ op: 'lend' }, signal)).resolves.toMatchObject({
            state: 'lent',
          });
        });
      }, 60_000);

      const settledSoon = <T>(work: Promise<T>): Promise<T | 'pending'> =>
        Promise.race([
          work,
          new Promise<'pending'>((resolve) =>
            setImmediate(() => resolve('pending')),
          ),
        ]);

      it.each<
        [string, (proxy: ConnectionProxyModule.CopilotConnectionProxy) => void]
      >([
        ['signs out', (proxy): void => void proxy.disconnectCopilot()],
        [
          'changes the account',
          (proxy): void =>
            void proxy.connectCopilot(signal, () => undefined, true),
        ],
        ['ends every use', (proxy): void => void proxy.revokeCopilotRuntimes()],
        ['quits', (proxy): void => void proxy.shutdownCopilotRuntimes()],
      ])(
        'counts a lent token as use, and ends that use when the app %s',
        async (_name, act) => {
          let selected = false;
          let moving = false;
          const lend = jest.fn(() =>
            Promise.resolve({
              accessToken: 'gho_lent',
              expiresAt: 4_102_444_800_000,
              account: { host: 'https://github.com', id: '1', login: 'one' },
              refreshToken: 'ghr_never',
            }),
          );
          const backend: CopilotConnectionBackend = {
            copilotConnectionStatus: () => Promise.resolve(INSTALLED),
            openManagedCopilotRuntime: () =>
              Promise.reject(new Error('unused')),
            connectCopilot: () => Promise.resolve(INSTALLED),
            disconnectCopilot: () => Promise.resolve(),
            listCopilotModels: () => Promise.resolve([]),
            readCopilotAccountUsage: () => Promise.reject(new Error('unused')),
            revokeCopilotRuntimes: () => Promise.resolve(),
            shutdownCopilotRuntimes: () => Promise.resolve(),
            recoverCopilotAtStartup: () => Promise.resolve(),
          };
          const proxy = connectionProxy.createCopilotConnectionProxy({
            legacy: {
              ...backend,
              lendCopilotAccess: lend,
              copilotLendState: () => Promise.resolve('ready'),
            },
            selected: () => Promise.resolve(selected),
            moving: () => moving,
            vault: () => backend,
          });
          moving = true;
          await expect(proxy.checkCopilotSignIn()).resolves.toBe('moving');
          moving = false;
          await expect(proxy.checkCopilotSignIn()).resolves.toBe('ready');
          const lent = await proxy.lendCopilotSignIn(signal);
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
          await proxy.holdCopilotSignIn('another:0', signal);

          const held = proxy.holdCopilotSignIn(lent.generation, signal);
          expect(await settledSoon(held)).toBe('pending');
          act(proxy);
          await held;
          await proxy.holdCopilotSignIn(lent.generation, signal);

          selected = true;
          const after = proxy.lendCopilotSignIn(signal).catch(() => 'closed');
          expect([
            'closed',
            { state: 'unavailable', reason: 'moved' },
          ]).toContainEqual(await after);
          expect(lend).toHaveBeenCalledTimes(1);
        },
      );
    });

    it('ships macOS and Windows switched on and Linux off, binds nothing with the switch off or in a build that asks for no server proof, and binds the port once otherwise', async () => {
      const recording: CopilotConnectionBackend = {
        copilotConnectionStatus: () => Promise.resolve(INSTALLED),
        openManagedCopilotRuntime: () => Promise.reject(new Error('unused')),
        connectCopilot: () => Promise.resolve(INSTALLED),
        disconnectCopilot: () => Promise.resolve(),
        listCopilotModels: () => Promise.resolve([]),
        readCopilotAccountUsage: () => Promise.reject(new Error('unused')),
        revokeCopilotRuntimes: () => Promise.resolve(),
        shutdownCopilotRuntimes: () => Promise.resolve(),
        recoverCopilotAtStartup: () => Promise.resolve(),
      };
      const { COPILOT_SEALED_IMPORT_SWITCH } =
        await import('@canopy/core-platform/copilot-sealed-import-switch');
      expect(COPILOT_SEALED_IMPORT_SWITCH).toEqual({
        darwin: true,
        win32: true,
        linux: false,
      });
      const switchTo = (on: boolean): void => {
        jest.doMock(
          '@canopy/core-platform/copilot-sealed-import-switch',
          () => ({ COPILOT_SEALED_IMPORT_SWITCH: { [process.platform]: on } }),
        );
      };
      const bindsNothing = (): Promise<void> =>
        jest.isolateModulesAsync(async () => {
          const connection: typeof ConnectionModule =
            await import('../connection');
          const seed: typeof SeedHandoffModule =
            await import('../seed-handoff');
          connection.installCopilotVaultConnection();
          expect(() =>
            connection.bindCopilotVaultConnection(recording),
          ).not.toThrow();
          expect(seed.triggerCopilotSeedHandoff('service')).toBeUndefined();
        });
      let asksProof = true;
      jest.doMock('../../canopy-runtime/spawn-seed-server-proof', () => ({
        asksSpawnServerProof: (): boolean => asksProof,
        sealsCopilotGrants: (): boolean => asksProof,
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { copilotVaultConnectionSelected } =
            await import('../daemon-copilot-vault-route');
          for (const [os, on] of Object.entries(COPILOT_SEALED_IMPORT_SWITCH))
            expect(copilotVaultConnectionSelected(os)).toBe(on);
        });
        switchTo(false);
        await bindsNothing();
        switchTo(true);
        asksProof = false;
        await bindsNothing();
        asksProof = true;
        await jest.isolateModulesAsync(async () => {
          const connection: typeof ConnectionModule =
            await import('../connection');
          connection.installCopilotVaultConnection();
          connection.installCopilotVaultConnection();
          expect(() =>
            connection.bindCopilotVaultConnection(recording),
          ).toThrow('Copilot authority is already composed.');
        });
      } finally {
        jest.dontMock('@canopy/core-platform/copilot-sealed-import-switch');
        jest.dontMock('../../canopy-runtime/spawn-seed-server-proof');
      }
    }, 30_000);

    async function daemonSelection(): Promise<unknown> {
      const { readFile } = await import('node:fs/promises');
      const text = await readFile(join(root, 'preferences.json'), 'utf8').catch(
        () => null,
      );
      if (text === null) return undefined;
      const envelope: unknown = JSON.parse(text);
      const stored: unknown =
        typeof envelope === 'object' && envelope !== null
          ? Reflect.get(envelope, 'preferences')
          : undefined;
      return typeof stored === 'object' && stored !== null
        ? Reflect.get(stored, 'copilotVaultSelection')
        : undefined;
    }

    const absent = (): Promise<{ status: string }> =>
      Promise.resolve({ status: 'absent' });

    function firstConnectProxy(options: {
      vault?: CopilotConnectionBackend;
      port: VaultConnectionModule.CopilotVaultConnectionPort | undefined;
      legacyCredential?: () => Promise<{ status: string }>;
      selected?: () => Promise<boolean>;
      settle?: () => Promise<void>;
    }): {
      proxy: ConnectionProxyModule.CopilotConnectionProxy;
      settled: () => number;
    } {
      const legacyConnected: CopilotConnectionStatus = {
        ...INSTALLED,
        enabled: true,
        phase: 'connected',
        account: { host: 'https://github.com', login: 'legacy' },
      };
      const refuse = (name: string) => (): Promise<never> => {
        legacyCalls.push(name);
        return Promise.reject(new Error(`legacy ${name}`));
      };
      let settled = 0;
      const proxy = connectionProxy.createCopilotConnectionProxy({
        legacy: {
          copilotConnectionStatus: () => {
            legacyCalls.push('status');
            return Promise.resolve(INSTALLED);
          },
          openManagedCopilotRuntime: refuse('open'),
          connectCopilot: () => {
            legacyCalls.push('connect');
            return Promise.resolve(legacyConnected);
          },
          disconnectCopilot: () => {
            legacyCalls.push('disconnect');
            return Promise.resolve();
          },
          listCopilotModels: refuse('models'),
          readCopilotAccountUsage: refuse('usage'),
          revokeCopilotRuntimes: () => Promise.resolve(),
          shutdownCopilotRuntimes: () => Promise.resolve(),
          recoverCopilotAtStartup: refuse('recover'),
        },
        selected:
          options.selected ??
          (async (): Promise<boolean> =>
            (await daemonSelection()) !== undefined),
        vault: () => {
          if (!options.vault)
            throw new connectionProxy.CopilotVaultUnavailableError();
          return options.vault;
        },
        firstVaultSetup: {
          admit: () =>
            vaultConnection.admitFirstCopilotVaultSetup({
              port: options.port,
              legacyCredential: options.legacyCredential ?? absent,
            }),
          settle: () => {
            settled += 1;
            return options.settle?.() ?? Promise.resolve();
          },
        },
      });
      return { proxy, settled: () => settled };
    }

    it('runs vault setup on a first Connect with nothing selected, then routes to the vault (CAN-10639 S2e)', async () => {
      const { randomBytes } = await import('node:crypto');
      const secret = randomBytes(32);
      const running = await startDaemon(secret);
      const {
        backend: vault,
        authorized,
        port,
      } = await backend(() => connect(running, secret));
      const { proxy, settled } = firstConnectProxy({ vault, port });
      expect(await daemonSelection()).toBeUndefined();
      const generation = proxy.getCopilotAccountGeneration();

      await expect(
        proxy.connectCopilot(new AbortController().signal, () => undefined),
      ).resolves.toMatchObject({
        phase: 'connected',
        account: { host: 'https://github.com', login: 'pilot' },
      });
      expect(authorized()).toBe(1);
      expect(provider.purposes).toContain('setup-probe');
      expect(settled()).toBe(1);
      expect(await daemonSelection()).toBeDefined();
      expect(() => proxy.assertCopilotConnectionGeneration(generation)).toThrow(
        'Copilot connection was revoked.',
      );
      await expect(proxy.copilotConnectionStatus()).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'pilot' },
      });
      await expect(
        proxy.listCopilotModels(new AbortController().signal),
      ).resolves.toEqual([expect.objectContaining({ rawModelId: 'gpt-5' })]);
      await expect(
        vaultConnection.admitFirstCopilotVaultSetup({
          port,
          legacyCredential: absent,
        }),
      ).resolves.toBe(false);

      await expect(
        proxy.connectCopilot(new AbortController().signal, () => undefined),
      ).resolves.toMatchObject({ phase: 'connected' });
      expect(authorized()).toBe(1);
      expect(settled()).toBe(1);
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('never retries legacy once an admitted vault sign-in started, and keeps a stale view on the vault (CAN-10639 S2e)', async () => {
      const { randomBytes } = await import('node:crypto');
      const secret = randomBytes(32);
      const running = await startDaemon(secret);
      let attempts = 0;
      const {
        backend: vault,
        authorized,
        port,
      } = await backend(() => connect(running, secret), {
        authorize: () => {
          attempts += 1;
          return attempts === 1
            ? Promise.reject(new Error('Device sign-in was declined.'))
            : Promise.resolve(grant());
        },
      });
      const { proxy, settled } = firstConnectProxy({
        vault,
        port,
        selected: () => Promise.resolve(false),
        settle: () => Promise.reject(new Error('Preferences are unreachable.')),
      });

      await expect(
        proxy.connectCopilot(new AbortController().signal, () => undefined),
      ).rejects.toThrow('Device sign-in was declined.');
      expect(authorized()).toBe(1);
      expect(settled()).toBe(0);
      expect(legacyCalls).toEqual([]);

      await expect(
        proxy.connectCopilot(new AbortController().signal, () => undefined),
      ).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'pilot' },
      });
      expect(authorized()).toBe(2);
      expect(settled()).toBe(1);
      await expect(proxy.copilotConnectionStatus()).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'pilot' },
      });
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('keeps a first Connect on legacy where the daemon proved no spawn secret (CAN-10639 S2e)', async () => {
      const { randomBytes } = await import('node:crypto');
      const secret = randomBytes(32);
      const running = await startDaemon(secret);
      const {
        backend: vault,
        authorized,
        port,
      } = await backend(() =>
        connect(running, secret, { peer: true, server: false }),
      );
      const { proxy, settled } = firstConnectProxy({ vault, port });

      await expect(
        proxy.connectCopilot(new AbortController().signal, () => undefined),
      ).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'legacy' },
      });
      expect(legacyCalls).toEqual(['connect']);
      expect(authorized()).toBe(0);
      expect(provider.purposes).toEqual([]);
      expect(settled()).toBe(0);
      expect(await daemonSelection()).toBeUndefined();
      await expect(proxy.copilotConnectionStatus()).resolves.toEqual(INSTALLED);
      expect(legacyCalls).toEqual(['connect', 'status']);
    }, 60_000);

    it('keeps a first Connect on legacy for a legacy grant, a change of account or an unbound vault (CAN-10639 S2e)', async () => {
      const { randomBytes } = await import('node:crypto');
      const secret = randomBytes(32);
      const running = await startDaemon(secret);
      const {
        backend: vault,
        authorized,
        port,
      } = await backend(() => connect(running, secret));
      await expect(
        vaultConnection.admitFirstCopilotVaultSetup({
          port,
          legacyCredential: absent,
        }),
      ).resolves.toBe(true);
      const cases: {
        name: string;
        proxy: Parameters<typeof firstConnectProxy>[0];
        changeAccount?: boolean;
      }[] = [
        {
          name: 'legacy grant',
          proxy: {
            vault,
            port,
            legacyCredential: () => Promise.resolve({ status: 'present' }),
          },
        },
        {
          name: 'unreadable legacy grant',
          proxy: {
            vault,
            port,
            legacyCredential: () => Promise.resolve({ status: 'unreadable' }),
          },
        },
        {
          name: 'failed legacy read',
          proxy: {
            vault,
            port,
            legacyCredential: () => Promise.reject(new Error('fenced')),
          },
        },
        { name: 'change account', proxy: { vault, port }, changeAccount: true },
        { name: 'unbound vault', proxy: { port: undefined } },
        { name: 'port without a backend', proxy: { port } },
      ];
      for (const entry of cases) {
        legacyCalls.length = 0;
        const { proxy, settled } = firstConnectProxy(entry.proxy);
        await expect(
          proxy.connectCopilot(
            new AbortController().signal,
            () => undefined,
            entry.changeAccount,
          ),
        ).resolves.toMatchObject({ account: { login: 'legacy' } });
        expect({ name: entry.name, calls: legacyCalls }).toEqual({
          name: entry.name,
          calls: ['connect'],
        });
        expect(settled()).toBe(0);
      }
      expect(authorized()).toBe(0);
      expect(provider.purposes).toEqual([]);
      await expect(port.status()).resolves.toMatchObject({
        kind: 'blocked',
        reason: 'absent',
      });
      expect(await daemonSelection()).toBeUndefined();
    }, 60_000);

    it('keeps the saved account and running work when a change of account is refused or cancelled during its check, and replaces both once it is admitted (CAN-10643)', async () => {
      const { randomBytes } = await import('node:crypto');
      const secret = randomBytes(32);
      const running = await startDaemon(secret);
      const first = await backend(() => connect(running, secret));
      await first.backend.connectCopilot(
        new AbortController().signal,
        () => undefined,
      );
      const startTurn = async (
        proxy: ConnectionProxyModule.CopilotConnectionProxy,
      ): Promise<{ run: Promise<{ text: string }>; allow: () => void }> => {
        const asked = deferred();
        const answer = deferred();
        const runtime = await proxy.openManagedCopilotRuntime({
          signal: new AbortController().signal,
          purpose: 'session',
          owner: { kind: 'turn', id: 'turn-1' },
          cwd: root,
        });
        const run = runtime.runTurn(
          turnRequest(async () => {
            asked.resolve();
            await answer.promise;
            return { decision: 'allow' };
          }),
        );
        run.catch(() => undefined);
        await Promise.race([asked.promise, run]);
        return { run, allow: answer.resolve };
      };
      const unproven = await backend(() =>
        connect(running, secret, { peer: true, server: false }),
      );
      const { proxy: refusing } = firstConnectProxy({
        vault: unproven.backend,
        port: unproven.port,
      });
      await expect(refusing.copilotConnectionStatus()).resolves.toMatchObject({
        account: { login: 'pilot' },
      });
      const saved = await unproven.port.status();
      const kept = await startTurn(refusing);
      const generation = refusing.getCopilotAccountGeneration();
      const refusal = refusing.connectCopilot(
        new AbortController().signal,
        () => undefined,
        true,
      );
      await expect(refusal).rejects.toMatchObject({
        repair: 'restart-background-service',
      });
      await expect(refusal).rejects.toThrow(
        /^Restart .+ to connect Copilot\.$/,
      );
      await expect(unproven.port.status()).resolves.toEqual(saved);
      expect(refusing.getCopilotAccountGeneration()).toBe(generation);
      kept.allow();
      await expect(kept.run).resolves.toMatchObject({ text: 'ran ls' });
      await expect(refusing.copilotConnectionStatus()).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'pilot' },
      });
      await expect(
        unproven.backend.connectCopilot(
          new AbortController().signal,
          () => undefined,
          true,
        ),
      ).rejects.toMatchObject({ repair: 'restart-background-service' });
      await expect(unproven.port.status()).resolves.toEqual(saved);
      expect(unproven.authorized()).toBe(0);

      const proven = await backend(() => connect(running, secret), {
        authorize: () =>
          Promise.resolve({ ...grant(), login: 'next', id: '2' }),
      });
      const { proxy: changing } = firstConnectProxy({
        vault: proven.backend,
        port: proven.port,
      });
      await changing.copilotConnectionStatus();
      const replaced = await startTurn(changing);
      const beforeCancel = changing.getCopilotAccountGeneration();
      const cancel = new AbortController();
      jest.spyOn(proven.port, 'admitSetup').mockImplementationOnce(() => {
        cancel.abort();
        return Promise.resolve();
      });
      await expect(
        changing.connectCopilot(cancel.signal, () => undefined, true),
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(proven.port.status()).resolves.toEqual(saved);
      expect(changing.getCopilotAccountGeneration()).toBe(beforeCancel);
      expect(proven.authorized()).toBe(0);
      await expect(
        changing.connectCopilot(
          new AbortController().signal,
          () => undefined,
          true,
        ),
      ).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'next' },
      });
      await expect(replaced.run).rejects.toThrow();
      expect(proven.authorized()).toBe(1);
      expect(legacyCalls).toEqual([]);
    }, 60_000);

    it('lets a later Disconnect or Connect supersede a running first vault setup, as legacy does (CAN-10639 S2e)', async () => {
      const { randomBytes } = await import('node:crypto');
      const secret = randomBytes(32);
      const running = await startDaemon(secret);
      let hold = true;
      let entered = (): void => undefined;
      let release = (): void => undefined;
      const {
        backend: vault,
        authorized,
        port,
      } = await backend(() => connect(running, secret), {
        authorize: (signal) => {
          if (!hold) return Promise.resolve(grant());
          return new Promise((resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new Error('Device sign-in was aborted.')),
              { once: true },
            );
            release = (): void => resolve(grant());
            entered();
          });
        },
      });
      const { proxy } = firstConnectProxy({ vault, port });
      const signedIn = (): Promise<void> =>
        new Promise((resolve) => {
          entered = resolve;
        });

      let started = signedIn();
      const abandoned = proxy.connectCopilot(
        new AbortController().signal,
        () => undefined,
      );
      abandoned.catch(() => undefined);
      await started;
      await proxy.disconnectCopilot();
      release();
      await expect(abandoned).rejects.toThrow();
      expect(legacyCalls).toEqual(['disconnect']);
      expect(await daemonSelection()).toBeUndefined();
      await expect(port.status()).resolves.toMatchObject({
        kind: 'blocked',
        reason: 'absent',
      });

      started = signedIn();
      const superseded = proxy.connectCopilot(
        new AbortController().signal,
        () => undefined,
      );
      superseded.catch(() => undefined);
      await started;
      hold = false;
      await expect(
        proxy.connectCopilot(new AbortController().signal, () => undefined),
      ).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'pilot' },
      });
      await expect(superseded).rejects.toThrow();
      expect(authorized()).toBe(3);
      expect(legacyCalls).toEqual(['disconnect']);
      expect(await daemonSelection()).toBeDefined();
      await expect(proxy.copilotConnectionStatus()).resolves.toMatchObject({
        phase: 'connected',
        account: { login: 'pilot' },
      });
    }, 60_000);
  });
}
