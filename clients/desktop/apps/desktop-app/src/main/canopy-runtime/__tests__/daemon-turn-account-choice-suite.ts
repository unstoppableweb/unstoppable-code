import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { join } from 'node:path';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type * as CoreClientNodeModule from '@canopy/core-client/node';
import { helperNoBillingSourceMessage } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import {
  AI_GATEWAY_MODEL_CATALOG_VERSION,
  type AiGatewayModelCatalogResponse,
} from '@canopy/protocol/ai-gateway-models';
import {
  WORKER_AGENT_HOST_REQUEST_APP_TOKEN_REVISION,
  WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION,
  WORKER_AGENT_HOST_REQUEST_COWORK_CLAUDE_FOLDER_REVISION,
  WORKER_AGENT_HOST_REQUEST_SETTINGS_VARIABLES_REVISION,
  WORKER_AGENT_HOST_REQUEST_VOICE_ROUTES_REVISION,
  WORKER_AGENT_HOST_REQUEST_CODEX_PROXY_WINDOW_REVISION,
  WORKER_AGENT_HOST_REQUEST_OWN_CREDENTIALS_REVISION,
  type AccountProxyPinState,
  type WorkerAgentHostRequest,
  type WorkerAgentHostRequestsItem,
  type WorkerAgentHostResult,
  type WorkerAgentTurnCredentialBinding,
  type WorkerAgentVoiceChatBilling,
} from '@canopy/protocol/canopy-core';
import type * as CodexGatewayProxyServiceModule from '../../agents/codex-gateway-proxy-service';
import type * as BackgroundExecutionContextModule from '../../services/background-execution-context';
import type * as ConnectionModule from '../electron-daemon-connection';
import type { CodexSpeedRouteCatalogFetch } from '../../model-routing/codex-account-models';
import type * as DaemonOwner from '../electron-daemon-owner';

const MODEL = 'claude-opus-5-5';
const CODEX_MODEL = 'gpt-6.3-astra';
const VOICE_MODELS = { claude: MODEL, codex: 'gpt-6-luna' } as const;
const modelOf = (provider: 'claude' | 'codex'): string =>
  provider === 'claude' ? MODEL : CODEX_MODEL;
const ACCOUNTS = {
  claude: ['a1a1a1a1a1a1a1a1', 'b2b2b2b2b2b2b2b2'],
  codex: ['c3c3c3c3c3c3c3c3', 'd4d4d4d4d4d4d4d4'],
} as const;
const PINNED_MODEL = `pin-${ACCOUNTS.claude[0]}/${MODEL}`;
const SCOPE = { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' };
const KEY = 'ws-1/wt-1/chat-1';
const CREDITS_CATALOG: AiGatewayModelCatalogResponse = {
  version: AI_GATEWAY_MODEL_CATALOG_VERSION,
  models: (
    [
      ['claude', VOICE_MODELS.claude, 'anthropic/claude-opus-5.5'],
      ['codex', VOICE_MODELS.codex, 'openai/gpt-6-luna'],
    ] as const
  ).map(([harness, id, gatewayId]) => ({
    id,
    gatewayId,
    label: id,
    family: harness,
    familyLabel: harness,
    recommendedHarness: harness,
    contextWindow: 272_000,
    supportsPromptCaching: true,
    requiresLocalHarnessSupport: false,
    showMoreOnly: false,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    toolSchemaProfile: 'standard',
  })),
};
const NO_CHOICE: AccountProxyPinState = { pins: [], direct: [], pending: [] };

const DIFFERENT_ROUTE = {
  status: 'failure',
  message: 'The desktop sees a different billing route for this turn.',
} as const;
const NO_ROUTE = {
  status: 'failure',
  message: 'The desktop could not resolve model routing for this turn.',
} as const;

interface Sent {
  readonly model: string;
  readonly session: string | undefined;
  readonly parent: string | undefined;
}

interface Preferences {
  accountProxyEnabled: boolean;
  accountProxyConnection: { id: string; kind: 'server'; url: string };
  accountProxyKeepChatOnOneAccount: boolean;
  accountProxyRouteClaude: boolean;
  accountProxyRouteCodex: boolean;
  accountProxyLocalStartWithApp: boolean;
  aiCreditsRoutingMode: 'off' | 'on';
}

const MOCKED = [
  'electron',
  '@canopy/core-client/node',
  '../electron-daemon-access',
  '../electron-daemon-connection',
  '../daemon-own-key-lease',
  '../../lib/daemon-account-proxy-route',
  '../../lib/preferences-store',
  '../../lib/account-proxy-credential-store',
  '../../lib/window-send',
  '../../lib/model-gateway-state',
  '../../auth/provider-auth-state',
  '../../agents/user-supplied-credential',
  '../../agent-runs/turn-launch-routing',
  '../../services/background-execution-context',
] as const;

const pinTo = (
  harness: 'claude' | 'codex',
  connectionId = 'conn-1',
): AccountProxyPinState => ({
  ...NO_CHOICE,
  pins: [
    {
      key: KEY,
      value: {
        harness,
        connectionId,
        authIndex: ACCOUNTS[harness][0],
        provider: harness,
        source: 'sign-in',
        label: 'pinned@example.com',
        pinnedAt: Date.now(),
        prefix: `pin-${ACCOUNTS[harness][0]}`,
      },
    },
  ],
});

const ownLogin = (): AccountProxyPinState => ({
  ...NO_CHOICE,
  direct: [{ key: KEY, value: { harness: 'claude', chosenAt: 1 } }],
});

export function registerDaemonTurnAccountChoiceSuite(): void {
  describe('the account a core-daemon turn is paid by (CAN-9908 row 414)', () => {
    let proxy: Server;
    let root: string;
    let owner: typeof DaemonOwner;
    let broker: ReturnType<
      typeof CodexGatewayProxyServiceModule.getCodexGatewayProxyService
    >;
    let onFrame:
      | ((
          frame:
            | { kind: 'item'; item: WorkerAgentHostRequestsItem }
            | { kind: 'end' },
        ) => void)
      | undefined;
    let preferences: Preferences;
    let pins: () => Promise<AccountProxyPinState>;
    let saving: Promise<void>;
    let gateway: { kind: string; reason?: string };
    let openParams: unknown;
    const revisions = new Map<string, number>();
    let signedIn: boolean;
    let signedOutOf: string | undefined;
    let projectReadable: boolean;
    let reachable: boolean;
    let listens: boolean;
    let refusedConnections = 0;
    let ownKey: boolean;
    let appToken: boolean;
    const sent: Sent[] = [];
    const changedAccounts = new Map<string, object | null>();
    const answers = new Map<string, (result: WorkerAgentHostResult) => void>();
    let requests = 0;
    const spies: { mockRestore(): void }[] = [];
    const restoredAfter = <T extends { mockRestore(): void }>(spy: T): T => {
      spies.push(spy);
      return spy;
    };
    const savedDataDir = process.env.CANOPY_DATA_DIR;

    beforeEach(async () => {
      sent.length = 0;
      changedAccounts.clear();
      answers.clear();
      onFrame = undefined;
      signedIn = true;
      signedOutOf = undefined;
      projectReadable = true;
      reachable = true;
      listens = true;
      ownKey = false;
      appToken = false;
      saving = Promise.resolve();
      gateway = { kind: 'unrestricted' };
      revisions.set('worker.agent.hostRequests', 7);
      pins = (): Promise<AccountProxyPinState> => Promise.resolve(NO_CHOICE);
      root = await mkdtemp(join(tmpdir(), 'turn-account-'));
      process.env.CANOPY_DATA_DIR = root;
      proxy = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const url = request.url ?? '';
          const reply = (body: unknown): void => {
            response.writeHead(200, {
              'content-type': 'application/json',
              'x-cpa-version': '8.1.22',
            });
            response.end(JSON.stringify(body));
          };
          if (url.startsWith('/v8/management/credentials/models')) {
            const index = /name=(\w+)\.json/.exec(url)?.[1] ?? '';
            const model =
              index.startsWith('a') || index.startsWith('b')
                ? MODEL
                : CODEX_MODEL;
            reply({ models: [{ id: model }, { id: `pin-${index}/${model}` }] });
          } else if (url.startsWith('/v8/management/credentials'))
            reply({
              files: (['claude', 'codex'] as const)
                .flatMap((provider) =>
                  ACCOUNTS[provider].map((index, position) => {
                    const changed = changedAccounts.get(index);
                    return changed === null
                      ? null
                      : {
                          auth_index: index,
                          provider,
                          email:
                            position === 0
                              ? 'pinned@example.com'
                              : 'other@example.com',
                          name: `${index}.json`,
                          status: 'active',
                          ...changed,
                        };
                  }),
                )
                .filter((account) => account !== null),
            });
          else if (url === '/v8/management/config')
            reply({
              routing: { strategy: 'round-robin', 'session-affinity': true },
            });
          else if (url.startsWith('/v8/management')) reply(['client-key']);
          else {
            const header = (name: string): string | undefined => {
              const value = request.headers[name];
              return typeof value === 'string' ? value : undefined;
            };
            const body = JSON.parse(Buffer.concat(chunks).toString()) as {
              model: string;
            };
            sent.push({
              model: body.model,
              session: header('x-session-id'),
              parent: header('x-parent-session-id'),
            });
            response.setHeader(
              'x-cpa-trace-id',
              `20261228000000-${body.model === CODEX_MODEL ? ACCOUNTS.codex[1] : ACCOUNTS.claude[1]}-request`,
            );
            reply({ ok: true });
          }
        });
      });
      await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
      const { port } = proxy.address() as AddressInfo;
      preferences = {
        accountProxyEnabled: true,
        accountProxyConnection: {
          id: 'conn-1',
          kind: 'server',
          url: `http://127.0.0.1:${port}`,
        },
        accountProxyKeepChatOnOneAccount: true,
        accountProxyRouteClaude: true,
        accountProxyRouteCodex: true,
        accountProxyLocalStartWithApp: false,
        aiCreditsRoutingMode: 'off',
      };

      jest.resetModules();
      jest.doMock('electron', () => ({
        app: {
          getVersion: (): unknown => 'test',
          getAppPath: (): unknown => join(__dirname, '../../../../../..'),
          isPackaged: false,
        },
        BrowserWindow: { getAllWindows: (): unknown => [] },
      }));
      const client = {
        signal: new AbortController().signal,
        runtime: {},
        identity: { runtimeId: 'daemon', daemonEpoch: 'one' },
        manifest: {
          schemaRevisions: revisions,
        },
        close: (): unknown => Promise.resolve(),
        openStream: (
          _name: string,
          params: unknown,
          options: { onFrame: typeof onFrame },
        ): unknown => {
          openParams = params;
          if (!listens) return Promise.reject(new Error('Unknown stream.'));
          onFrame = options.onFrame;
          return Promise.resolve({ close: () => undefined });
        },
        instruction: (
          _name: string,
          params: { requestId: string; result: WorkerAgentHostResult },
        ): unknown => {
          answers.get(params.requestId)?.(params.result);
          return Promise.resolve({
            requestId: params.requestId,
            outcome: 'applied',
            settledAt: new Date().toISOString(),
          });
        },
      };
      const host = {
        authorityId: 'authority-1',
        launch: {
          dataRootHash: 'c'.repeat(64),
          ports: { descriptor: {}, supervisor: {} },
        },
        owner: {
          isSpawnedDaemon: (): unknown => Promise.resolve(true),
          hasSpawned: (): unknown => true,
          connect: (): unknown => {
            if (reachable) return Promise.resolve(client);
            refusedConnections += 1;
            return Promise.reject(new Error('The service is away.'));
          },
        },
      };
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonHost: (): unknown => Promise.resolve(host),
        peekElectronDaemonHost: (): unknown => host,
      }));
      jest.doMock('@canopy/core-client/node', () => ({
        ...jest.requireActual<typeof CoreClientNodeModule>(
          '@canopy/core-client/node',
        ),
        probeCanopyDaemon: async (options: {
          connect: (endpoint: unknown, setup: unknown) => Promise<unknown>;
        }): Promise<unknown> => ({
          kind: 'live',
          descriptor: {},
          value: await options.connect(
            { kind: 'socket', path: '/run/core.sock', auth: {} },
            { timeoutMs: 1_000, signal: new AbortController().signal },
          ),
        }),
      }));
      jest.doMock('../electron-daemon-connection', () => ({
        ...jest.requireActual<typeof ConnectionModule>(
          '../electron-daemon-connection',
        ),
        createElectronDaemonConnectionService: (options: {
          attach: (signal: AbortSignal) => Promise<unknown>;
        }): unknown => ({
          get: async (): Promise<unknown> => ({
            signal: client.signal,
            client: await options.attach(new AbortController().signal),
          }),
          dispose: (): unknown => Promise.resolve(),
        }),
      }));
      jest.doMock('../../lib/daemon-account-proxy-route', () => ({
        daemonAccountProxy: {
          loadPins: async (): Promise<unknown> => ({
            revision: 'a'.repeat(64),
            state: await pins(),
          }),
          savePins: async (): Promise<unknown> => {
            await saving;
            return { revision: 'b'.repeat(64) };
          },
          setChatPin: ({ choice }: { choice: { kind: string } }): unknown =>
            Promise.resolve({ kind: choice.kind }),
          chatPin: (): unknown =>
            Promise.resolve({ enabled: true, options: [] }),
        },
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        readPreferencesFile: (): unknown => Promise.resolve({ ...preferences }),
        readPreferencesFileDetailed: (): unknown =>
          Promise.resolve({
            authority: 'ok',
            preferences: { ...preferences },
          }),
        updatePreferencesFile: (): unknown =>
          Promise.resolve({ ...preferences }),
      }));
      jest.doMock('../../lib/account-proxy-credential-store', () => ({
        AccountProxyStorageUnavailableError: class extends Error {},
        loadAccountProxyCredentials: (): unknown =>
          Promise.resolve({
            managementKey: 'management-key',
            clientKey: 'client-key',
            keyRejection: null,
          }),
      }));
      jest.doMock('../../lib/window-send', () => ({
        sendToAllWindows: (): unknown => undefined,
        sendToWindow: (): unknown => undefined,
      }));
      jest.doMock('../../lib/model-gateway-state', () => ({
        ...jest.requireActual<object>('../../lib/model-gateway-state'),
        getModelGatewayRequirementForOwner: (): unknown =>
          Promise.resolve(gateway),
      }));
      jest.doMock('../../auth/provider-auth-state', () => ({
        ...jest.requireActual<object>('../../auth/provider-auth-state'),
        isProviderNativelyAuthenticatedForRouting: (
          provider: string,
        ): unknown => Promise.resolve(signedIn && provider !== signedOutOf),
      }));
      jest.doMock('../../agents/user-supplied-credential', () => ({
        ...jest.requireActual<object>('../../agents/user-supplied-credential'),
        hasUserSuppliedProviderCredential: (): unknown => ownKey,
        holdsClaudeSignInToken: (): unknown => appToken,
      }));
      jest.doMock('../daemon-own-key-lease', () => ({
        ...jest.requireActual<object>('../daemon-own-key-lease'),
        readOwnClaudeKey: (): unknown => (ownKey ? {} : null),
      }));
      jest.doMock('../../agent-runs/turn-launch-routing', () => ({
        nativeClaudeTurnRouting: (): unknown => Promise.resolve(undefined),
      }));
      const resolveBackgroundWorkspaceTarget = (): ReturnType<
        typeof BackgroundExecutionContextModule.resolveBackgroundWorkspaceTarget
      > =>
        projectReadable
          ? Promise.resolve({
              workspaceOwner: { kind: 'personal' },
              linkedPersonalCandidate: false,
              ownershipTransferred: false,
              privateMemory: false,
              memoryMalformed: false,
            })
          : Promise.reject(new Error('unreadable'));
      jest.doMock(
        '../../services/background-execution-context',
        () =>
          new Proxy(
            jest.requireActual<typeof BackgroundExecutionContextModule>(
              '../../services/background-execution-context',
            ),
            {
              get: (actual, name): unknown =>
                name === 'resolveBackgroundWorkspaceTarget'
                  ? resolveBackgroundWorkspaceTarget
                  : Reflect.get(actual, name),
            },
          ),
      );
      (await import('../../lib/model-config')).loadModelsFromPackageJson();
      owner = await import('../electron-daemon-owner');
      broker = (
        await import('../../agents/codex-gateway-proxy-service')
      ).getCodexGatewayProxyService();
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
    }, 60_000);

    afterEach(async () => {
      await owner.disposeDaemonPipelineOwner();
      await broker.shutdown();
      for (const spy of spies.splice(0)) spy.mockRestore();
      for (const name of MOCKED) forgetDoMock(jest, name);
      jest.resetModules();
      proxy.closeAllConnections();
      await new Promise((done) => proxy.close(done));
      if (savedDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = savedDataDir;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });

    const raise = (
      request: (count: number) => WorkerAgentHostRequest['request'],
    ): Promise<WorkerAgentHostResult> => {
      requests += 1;
      const requestId = `request-${requests}`;
      const answer = new Promise<WorkerAgentHostResult>((resolve) =>
        answers.set(requestId, resolve),
      );
      onFrame?.({
        kind: 'item',
        item: {
          requestId,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request: request(requests),
        },
      });
      return answer;
    };

    const attest = (
      binding: Partial<WorkerAgentTurnCredentialBinding> = {},
      model = MODEL,
    ): Promise<WorkerAgentHostResult> =>
      raise((count) => ({
        kind: 'owner.turnCredential.attest',
        binding: {
          attemptRef: `attempt-${count}`,
          admissionGeneration: 1,
          scope: SCOPE,
          provider: 'claude',
          route: 'accountProxy',
          ...binding,
        },
        model,
      }));

    const sendOn = async (result: WorkerAgentHostResult): Promise<number> => {
      if (result.status !== 'turnCredential.attested')
        throw new Error(`Not vouched for: ${JSON.stringify(result)}`);
      const env = result.attestation.lease?.envOverride;
      if (!env) throw new Error('The attestation carries no lease.');
      const response = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: MODEL, messages: [] }),
      });
      await response.text();
      return response.status;
    };

    const giveBack = (result: WorkerAgentHostResult): Promise<unknown> => {
      if (result.status !== 'turnCredential.attested')
        throw new Error(`Not vouched for: ${JSON.stringify(result)}`);
      const { attestationId } = result.attestation;
      return raise(() => ({
        kind: 'owner.turnCredential.release',
        attestationId,
      }));
    };

    const CHAT = {
      projectId: SCOPE.workspaceId,
      worktreeId: SCOPE.worktreeId,
      chatId: SCOPE.chatId,
      harness: 'claude',
    } as const;

    const choose = async (direct: boolean): Promise<void> => {
      const { chatPins } = await import('../../account-proxy/chat-pins-lazy');
      await chatPins().setAccountProxyChatPin({
        ...CHAT,
        authIndex: null,
        ...(direct && { direct }),
      });
    };
    const chosen = async (): Promise<unknown> => {
      const { chatPins } = await import('../../account-proxy/chat-pins-lazy');
      const { pin, direct, pending } =
        await chatPins().getAccountProxyChatPinView(CHAT);
      return {
        pinned: pin !== null,
        ownLogin: direct?.chosen,
        waiting: pending?.kind ?? null,
      };
    };

    it.each(['claude', 'codex'] as const)(
      'CAN-9907: says which account served a %s turn, once a request and under its chat',
      async (provider) => {
        const { getAccountProxySessionAccounts, onAccountProxyResponse } =
          await import('../../account-proxy/attribution');
        revisions.set(
          'worker.agent.hostRequests',
          WORKER_AGENT_HOST_REQUEST_OWN_CREDENTIALS_REVISION,
        );
        const heard: unknown[] = [];
        const stop = onAccountProxyResponse((response) => heard.push(response));
        const turn = await attest({ provider }, modelOf(provider));
        for (let request = 0; request < 2; request += 1)
          if (provider === 'claude') expect(await sendOn(turn)).toBe(200);
          else {
            const lease =
              turn.status === 'turnCredential.attested'
                ? turn.attestation.lease
                : undefined;
            const { base_url } = (
              lease?.codexConfig as
                | {
                    model_providers: Record<
                      'canopy_account_proxy',
                      { base_url: string }
                    >;
                  }
                | undefined
            )?.model_providers.canopy_account_proxy ?? { base_url: '' };
            const response = await fetch(`${base_url}/responses`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: CODEX_MODEL, input: [] }),
            });
            await response.text();
            expect(response.status).toBe(200);
          }
        stop();
        const account = {
          connectionId: 'conn-1',
          authIndex: ACCOUNTS[provider][1],
        };
        expect(getAccountProxySessionAccounts(KEY)).toMatchObject([
          { ...account, requests: 2, current: true },
        ]);
        expect(heard).toMatchObject([
          { ...account, sessionId: KEY, daemonTurn: true },
          { ...account, sessionId: KEY, daemonTurn: true },
        ]);
      },
    );

    it('CAN-9907: records nothing for a helper call, which names no chat', async () => {
      const { onAccountProxyResponse } =
        await import('../../account-proxy/attribution');
      const { resolveHelperInvocation } =
        await import('../../ollama/helper-invocation');
      const heard = jest.fn();
      const stop = onAccountProxyResponse(heard);
      const helper = await resolveHelperInvocation(MODEL, undefined, {
        workOwner: { kind: 'personal' },
        personalGatewaySwap: false,
      });
      expect(helper.accountProxyRouted).toBe(true);
      const response = await fetch(
        `${helper.envOverride?.ANTHROPIC_BASE_URL ?? ''}/v1/messages`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${helper.envOverride?.ANTHROPIC_AUTH_TOKEN ?? ''}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ model: MODEL, messages: [] }),
        },
      );
      await response.text();
      helper.dispose();
      stop();
      expect(response.status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(heard).not.toHaveBeenCalled();
    });

    it('keeps a running turn on its account when the choice changes, and starts the next on the new one', async () => {
      pins = (): Promise<AccountProxyPinState> =>
        Promise.resolve(pinTo('claude'));
      const running = await attest();
      expect(await sendOn(running)).toBe(200);
      await choose(true);
      expect(await chosen()).toEqual({
        pinned: true,
        ownLogin: false,
        waiting: 'direct',
      });
      expect(await sendOn(running)).toBe(200);
      expect(sent.map(({ model }) => model)).toEqual([
        PINNED_MODEL,
        PINNED_MODEL,
      ]);
      await giveBack(running);
      expect(await chosen()).toEqual({
        pinned: false,
        ownLogin: true,
        waiting: null,
      });
      expect(await attest({ route: 'native' })).toMatchObject({
        status: 'turnCredential.attested',
      });
    });

    it("starts the next turn on the new choice when it asks before the last turn's end arrives", async () => {
      pins = (): Promise<AccountProxyPinState> =>
        Promise.resolve(pinTo('claude'));
      const running = await attest();
      await choose(true);
      const next = attest({ route: 'native' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      await giveBack(running);
      expect(await next).toMatchObject({ status: 'turnCredential.attested' });
    });

    it('applies a waiting choice after a launch that main refused', async () => {
      pins = (): Promise<AccountProxyPinState> =>
        Promise.resolve(pinTo('claude'));
      const running = await attest();
      await choose(true);
      await giveBack(running);
      expect(await attest()).toEqual(DIFFERENT_ROUTE);
      await choose(false);
      expect(await chosen()).toEqual({
        pinned: false,
        ownLogin: false,
        waiting: null,
      });
    });

    it('keeps the choice waiting while core-daemon is away, and applies it once it is back', async () => {
      pins = (): Promise<AccountProxyPinState> =>
        Promise.resolve(pinTo('claude'));
      await attest();
      await choose(true);
      const waiting = { pinned: true, ownLogin: false, waiting: 'direct' };
      expect(await chosen()).toEqual(waiting);
      onFrame?.({ kind: 'end' });
      expect(await chosen()).toEqual(waiting);
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(await chosen()).toEqual({
        pinned: false,
        ownLogin: true,
        waiting: null,
      });
    });

    it('never waits for core-daemon to say who pays for a Codex chat without a key', async () => {
      preferences.accountProxyEnabled = false;
      reachable = false;
      onFrame?.({ kind: 'end' });
      await expect(
        owner.unservedTurnBilling(
          'codex',
          CHAT,
          CODEX_MODEL,
          new AbortController().signal,
        ),
      ).resolves.toBeUndefined();
    });

    it('requires a confirmed Codex login when a key variable is present', async () => {
      const codexRuntime = await import('../../codex/runtime-service');
      spies.push(
        jest.spyOn(codexRuntime, 'getCodexRuntimeService').mockReturnValue({
          admin: (): object => ({
            request: (): Promise<object> => Promise.resolve({ config: {} }),
          }),
        } as never),
      );
      preferences.accountProxyEnabled = false;
      ownKey = true;
      const ask = (): ReturnType<typeof owner.unservedTurnBilling> =>
        owner.unservedTurnBilling('codex', CHAT, CODEX_MODEL);
      const current = WORKER_AGENT_HOST_REQUEST_OWN_CREDENTIALS_REVISION;
      revisions.set('worker.agent.hostRequests', current - 1);
      await expect(ask()).resolves.toBe('own_key');
      revisions.set('worker.agent.hostRequests', current);
      await expect(ask()).resolves.toBeUndefined();
      const native = (): Promise<WorkerAgentHostResult> =>
        attest({ provider: 'codex', route: 'native' }, CODEX_MODEL);
      const answer = await native();
      expect(answer).toMatchObject({
        status: 'turnCredential.attested',
        attestation: { binding: { provider: 'codex', route: 'native' } },
      });
      expect(answer).not.toHaveProperty('attestation.lease');
      await giveBack(answer);
      signedIn = false;
      await expect(ask()).resolves.toBe('own_key');
      await expect(native()).resolves.toMatchObject({ status: 'failure' });
      expect(sent).toEqual([]);
    });

    describe("CAN-9909: who pays for a message to a Bot's chat", () => {
      const organizationId = '0b9f3c2e-7d41-4c55-9a7e-2f1e6d8b4a10';
      const ask = (): ReturnType<typeof owner.unservedTurnBilling> =>
        owner.unservedTurnBilling(
          'codex',
          { projectId: 'app-advisor', worktreeId: 'home', chatId: 'bot-chat' },
          CODEX_MODEL,
        );
      const records = async (
        executionContext: string | undefined,
      ): Promise<jest.SpyInstance> => {
        restoredAfter(
          jest.spyOn(
            await import('../../services/chat-authorization-facts'),
            'readChatAuthorizationFacts',
          ),
        ).mockResolvedValue({ executionContext });
        const read = restoredAfter(
          jest.spyOn(
            await import('../../agents/ai-credits-routing'),
            'resolveAiCreditsRoutingOverride',
          ),
        );
        read.mockResolvedValue(null);
        return read;
      };

      it.each([
        [
          'its organization',
          `org:${organizationId}`,
          { kind: 'organization', organizationId },
        ],
        ['no owner', undefined, { kind: 'personal' }],
      ] as const)(
        'is looked up for the owner of a chat that records %s',
        async (_what, executionContext, workOwner) => {
          const read = await records(executionContext);
          await ask();
          expect(read).toHaveBeenCalledWith(
            CODEX_MODEL,
            'codex',
            undefined,
            expect.any(String),
            expect.objectContaining({ workOwner }),
          );
        },
      );

      it('is not guessed while the recorded owner is damaged', async () => {
        const read = await records('org:nobody');
        await expect(ask()).rejects.toThrow('recorded owner is damaged');
        expect(read).not.toHaveBeenCalled();
      });
    });

    it('sends the account proxy window only to a worker that can read it', async () => {
      const { setCodexSpeedRouteCatalogSource } =
        await import('../../model-routing/codex-account-models');
      const current = WORKER_AGENT_HOST_REQUEST_CODEX_PROXY_WINDOW_REVISION;
      let reads = 0;
      setCodexSpeedRouteCatalogSource('account-proxy', {
        key: () => 'conn-1',
        fetch: () => {
          reads += 1;
          return Promise.resolve<CodexSpeedRouteCatalogFetch>({
            truncated: false,
            models: [
              {
                model: CODEX_MODEL,
                id: CODEX_MODEL,
                tiers: null,
                source: 'unknown',
                contextWindow: 272_000,
                maxContextWindow: 600_000,
              },
            ],
          });
        },
      });
      for (const revision of [current - 1, current]) {
        revisions.set('worker.agent.hostRequests', revision);
        const result = await attest({ provider: 'codex' }, CODEX_MODEL);
        if (
          result.status !== 'turnCredential.attested' ||
          !result.attestation.lease
        )
          throw new Error('Missing account proxy lease');
        const { lease } = result.attestation;
        expect(lease.codexConfig?.model_provider).toBe('canopy_account_proxy');
        expect(lease.codexProxyWindow).toEqual(
          revision === current
            ? { model: CODEX_MODEL, maxTokens: 600_000 }
            : undefined,
        );
        expect(reads).toBe(revision === current ? 1 : 0);
        await giveBack(result);
      }
      expect(sent).toEqual([]);
    });

    it('does not start on the proxy a chat set to its own Claude login', async () => {
      pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
      const result = await attest();
      if (result.status !== 'failure') await sendOn(result);
      expect(sent).toEqual([]);
      expect(result).toEqual(DIFFERENT_ROUTE);
      const own = await attest({ route: 'native' });
      expect(own).toMatchObject({ status: 'turnCredential.attested' });
      expect(JSON.stringify(own)).not.toContain('"lease"');
    });

    it('starts nothing for a chat on its own Claude login while that is signed out', async () => {
      pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
      signedIn = false;
      for (const route of ['native', 'accountProxy', 'aiCredits'] as const)
        expect(await attest({ route })).toEqual(NO_ROUTE);
      expect(sent).toEqual([]);
    });

    it('starts nothing for a project whose owner cannot be read (CAN-6997)', async () => {
      projectReadable = false;
      for (const route of ['accountProxy', 'native', 'aiCredits'] as const)
        expect(await attest({ route })).toEqual({
          status: 'failure',
          message: 'The desktop cannot bill this organization for this turn.',
        });
      expect(sent).toEqual([]);
    });

    it('sends every request of a pinned chat to its pinned account', async () => {
      pins = (): Promise<AccountProxyPinState> =>
        Promise.resolve(pinTo('claude'));
      expect(await sendOn(await attest())).toBe(200);
      expect(sent.map(({ model }) => model)).toEqual([PINNED_MODEL]);
    });

    it('does not start a chat pinned to an account on another proxy', async () => {
      pins = (): Promise<AccountProxyPinState> =>
        Promise.resolve(pinTo('claude', 'conn-gone'));
      expect(await attest()).toEqual(NO_ROUTE);
      expect(sent).toEqual([]);
    });

    it.each(['claude', 'codex'] as const)(
      'does not start a %s chat whose choice cannot be read',
      async (provider) => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.reject(new Error('The choice is unreadable.'));
        for (const route of ['accountProxy', 'native'] as const)
          expect(await attest({ provider, route }, modelOf(provider))).toEqual({
            status: 'failure',
            message: 'The choice is unreadable.',
          });
        expect(sent).toEqual([]);
      },
    );

    it.each(['claude', 'codex'] as const)(
      'does not move a pinned %s chat to its login while the proxy is down',
      async (provider) => {
        preferences.accountProxyConnection.url = 'http://127.0.0.1:1';
        const turn = (): Promise<WorkerAgentHostResult> =>
          attest({ provider, route: 'native' }, modelOf(provider));
        expect(await turn()).toMatchObject({
          status: 'turnCredential.attested',
        });
        const { resetAccountProxyChatPinsForTests } =
          await import('../../account-proxy/chat-pins');
        resetAccountProxyChatPinsForTests();
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo(provider));
        expect(await turn()).toMatchObject({ status: 'failure' });
      },
    );

    it.each(['workspaceId', 'worktreeId', 'chatId'] as const)(
      'does not start a turn whose binding has no valid %s',
      async (field) => {
        const scope = { ...SCOPE, [field]: 'one/two' };
        expect(await attest({ scope })).toMatchObject({ status: 'failure' });
        expect(sent).toEqual([]);
      },
    );

    it('does not start a pinned Codex chat, on the proxy or beside it', async () => {
      pins = (): Promise<AccountProxyPinState> =>
        Promise.resolve(pinTo('codex'));
      for (const route of ['accountProxy', 'native'] as const)
        expect(
          await attest({ provider: 'codex', route }, modelOf('codex')),
        ).toMatchObject({ status: 'failure' });
      expect(sent).toEqual([]);
    });

    it("leaves a chat with no choice to the proxy, whatever another chat's is", async () => {
      expect(await sendOn(await attest())).toBe(200);
      pins = (): Promise<AccountProxyPinState> =>
        Promise.resolve(pinTo('claude'));
      const other = { ...SCOPE, chatId: 'chat-2' };
      expect(await sendOn(await attest({ scope: other }))).toBe(200);
      expect(sent.map(({ model }) => model)).toEqual([MODEL, MODEL]);
      expect(sent.map(({ parent }) => parent)).toEqual([undefined, undefined]);
    });

    it('keeps a chat on one proxy account across its turns, as a session of main does (CAN-6997)', async () => {
      for (const scope of [SCOPE, SCOPE, { ...SCOPE, chatId: 'chat-2' }])
        expect(await sendOn(await attest({ scope }))).toBe(200);
      const [first, second, other] = sent.map(({ session }) => session);
      expect(first).toMatch(/^canopy-[0-9a-f]{32}$/);
      expect(second).toBe(first);
      expect(other).not.toBe(first);
    });

    it.each(['claude', 'codex'] as const)(
      'never reads the choices with the proxy off, and vouches for a native %s turn',
      async (provider) => {
        preferences.accountProxyEnabled = false;
        let reads = 0;
        pins = (): Promise<AccountProxyPinState> => {
          reads += 1;
          return Promise.reject(new Error('unreadable'));
        };
        expect(
          await attest({ provider, route: 'native' }, modelOf(provider)),
        ).toMatchObject({ status: 'turnCredential.attested' });
        expect(reads).toBe(0);
      },
    );

    describe('the own Claude key a Workflow Assistant message would be paid by (CAN-9908)', () => {
      const WORKFLOW_CHAT = {
        projectId: SCOPE.workspaceId,
        worktreeId: SCOPE.worktreeId,
        chatId: SCOPE.chatId,
      };
      const ask = (
        until?: AbortSignal,
      ): ReturnType<typeof DaemonOwner.unservedTurnBilling> =>
        owner.unservedTurnBilling('claude', WORKFLOW_CHAT, MODEL, until);
      const disconnect = (): void => {
        reachable = false;
        onFrame?.({ kind: 'end' });
      };
      const waiting = async (): Promise<{
        readonly until: AbortController;
        readonly answers: unknown[];
        readonly done: Promise<void>;
      }> => {
        disconnect();
        const before = refusedConnections;
        const until = new AbortController();
        const answers: unknown[] = [];
        const done = ask(until.signal).then(
          (state) => void answers.push(state ?? 'served'),
          (error: unknown) =>
            void answers.push(error instanceof Error ? error.name : 'unknown'),
        );
        while (refusedConnections === before && answers.length === 0)
          await new Promise((resolve) => setImmediate(resolve));
        return { until, answers, done };
      };

      beforeEach(async () => {
        ownKey = true;
        preferences.accountProxyEnabled = false;
        revisions.set('worker.agent.hostRequests', 13);
        await ask();
        jest.useFakeTimers({
          doNotFake: ['Date', 'nextTick', 'queueMicrotask', 'setImmediate'],
        });
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it('waits for a connection that opens again, then says that the key is served', async () => {
        const { until, answers, done } = await waiting();
        await jest.advanceTimersByTimeAsync(8_000);
        expect(answers).toEqual([]);
        reachable = true;
        await jest.advanceTimersByTimeAsync(1_000);
        await done;
        expect(answers).toEqual(['served']);
        expect(until.signal.aborted).toBe(false);
      });

      it('gives up after 10 seconds without a connection, and does not call the service too old', async () => {
        const { answers, done } = await waiting();
        await jest.advanceTimersByTimeAsync(9_900);
        expect(answers).toEqual([]);
        await jest.advanceTimersByTimeAsync(100);
        await done;
        expect(answers).toEqual(['DaemonOwnerNotConnectedError']);
      });

      it('says at once that a service that is too old does not serve the key, also right after it reconnects', async () => {
        revisions.set('worker.agent.hostRequests', 12);
        await expect(ask(new AbortController().signal)).resolves.toBe(
          'own_key',
        );
        for (const opens of [true, false]) {
          disconnect();
          reachable = true;
          listens = opens;
          await expect(ask(new AbortController().signal)).resolves.toBe(
            'own_key',
          );
        }
      });

      it('ends the wait when the caller stops it', async () => {
        const { until, answers, done } = await waiting();
        await jest.advanceTimersByTimeAsync(2_000);
        const stopped = new Error('stopped');
        stopped.name = 'StoppedByCaller';
        until.abort(stopped);
        await done;
        expect(answers).toEqual(['StoppedByCaller']);
      });

      it('answers a caller that sets no limit at once, as before', async () => {
        disconnect();
        await expect(ask()).resolves.toBe('own_key');
      });

      it('counts a sign-in token of the app as the payer when the route is not read in time', async () => {
        ownKey = false;
        appToken = true;
        preferences.accountProxyEnabled = true;
        pins = (): Promise<AccountProxyPinState> =>
          new Promise(() => undefined);
        const until = new AbortController();
        const answer = ask(until.signal);
        until.abort();
        await expect(answer).resolves.toBe('app_token');
      });

      describe('a Claude folder of its own (CAN-9907)', () => {
        const before = process.env.CLAUDE_CONFIG_DIR;
        const useFolder = (folder: string | undefined): void => {
          if (folder === undefined) delete process.env.CLAUDE_CONFIG_DIR;
          else process.env.CLAUDE_CONFIG_DIR = folder;
        };
        beforeEach(() => {
          ownKey = false;
          preferences.accountProxyEnabled = false;
        });
        afterEach(() => {
          useFolder(before);
        });

        it.each([
          ['no folder', undefined, undefined],
          ['a blank folder', ' ', undefined],
          ['another folder', join(tmpdir(), 'claude-work'), 'app_folder'],
        ])(
          'keeps a chat in the app only for %s',
          async (_what, folder, kept) => {
            useFolder(folder);
            await expect(ask()).resolves.toBe(kept);
            await expect(
              owner.unservedTurnBilling('codex', WORKFLOW_CHAT, CODEX_MODEL),
            ).resolves.toBeUndefined();
          },
        );

        it.each([
          [
            'a service that follows it',
            WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION,
            join(tmpdir(), 'work'),
            true,
          ],
          [
            'an older service',
            WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION - 1,
            join(tmpdir(), 'work'),
            false,
          ],
          [
            'a relative path',
            WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION,
            'claude-work',
            false,
          ],
          [
            'a path with a detour',
            WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION,
            `${tmpdir()}/a/../work`,
            false,
          ],
        ])(
          'CAN-9909: names the folder to core-daemon only where it can run there: %s',
          async (_what, revision, folder, followed) => {
            revisions.set('worker.agent.hostRequests', revision);
            useFolder(folder);
            await expect(ask()).resolves.toBe(
              followed ? undefined : 'app_folder',
            );
            const place = await owner.claudeFolderOf(SCOPE.workspaceId);
            expect(place?.followed).toBe(followed);
            expect(place?.path).toBe(
              revision === WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION
                ? folder
                : undefined,
            );
            for (const id of [
              PIPELINE_EDITOR_PROJECT_ID,
              STANDALONE_CHAT_PROJECT_ID,
            ])
              await expect(owner.claudeFolderOf(id)).resolves.toMatchObject({
                followed: false,
              });
          },
        );

        it.each([
          [WORKER_AGENT_HOST_REQUEST_COWORK_CLAUDE_FOLDER_REVISION, true],
          [WORKER_AGENT_HOST_REQUEST_COWORK_CLAUDE_FOLDER_REVISION - 1, false],
        ])(
          'CAN-9907: names the folder of a Cowork chat to a core-daemon at revision %i: %s',
          async (revision, followed) => {
            const folder = join(tmpdir(), 'work');
            revisions.set('worker.agent.hostRequests', revision);
            useFolder(folder);
            await expect(
              owner.claudeFolderOf(STANDALONE_CHAT_PROJECT_ID),
            ).resolves.toEqual(
              followed ? { path: folder, followed } : { followed },
            );
            await expect(
              owner.unservedTurnBilling(
                'claude',
                { ...WORKFLOW_CHAT, projectId: STANDALONE_CHAT_PROJECT_ID },
                MODEL,
              ),
            ).resolves.toBe(followed ? undefined : 'app_folder');
          },
        );

        it.each([
          [WORKER_AGENT_HOST_REQUEST_SETTINGS_VARIABLES_REVISION, true],
          [WORKER_AGENT_HOST_REQUEST_SETTINGS_VARIABLES_REVISION - 1, false],
        ])(
          'CAN-9909: names the home folder that Settings give agents to a core-daemon at revision %i: %s',
          async (revision, followed) => {
            revisions.set('worker.agent.hostRequests', revision);
            const configPaths = await import('../../pipelines/config-paths');
            const usual = homedir();
            const env = restoredAfter(
              jest.spyOn(configPaths, 'getEnhancedEnv'),
            );
            env.mockReturnValue({ HOME: usual });
            await expect(
              owner.claudeFolderOf(SCOPE.workspaceId),
            ).resolves.toBeUndefined();
            env.mockReturnValue({ HOME: '/work/home' });
            await expect(
              owner.claudeFolderOf(SCOPE.workspaceId),
            ).resolves.toEqual(
              followed
                ? { path: '{"home":"/work/home"}', followed: true }
                : { followed: false },
            );
            const { limitIsOfAnotherLogin } =
              await import('../../agents/claude-limit-login');
            expect(limitIsOfAnotherLogin('claude', SCOPE.workspaceId)).toBe(
              true,
            );
          },
        );

        it('CAN-9909: still vouches for the Workflow Assistant with another folder, and names none, because the app cannot run it', async () => {
          revisions.set(
            'worker.agent.hostRequests',
            WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION,
          );
          useFolder(join(tmpdir(), 'claude-work'));
          const answer = await attest({
            route: 'native',
            scope: { ...SCOPE, workspaceId: PIPELINE_EDITOR_PROJECT_ID },
          });
          expect(answer).toMatchObject({ status: 'turnCredential.attested' });
          expect(answer).not.toHaveProperty('attestation.claudeFolder');
        });

        it.each<
          [string, string, string | undefined, string | undefined, string]
        >([
          [
            'does not count where only Settings name another folder',
            SCOPE.workspaceId,
            join(tmpdir(), 'claude-work'),
            undefined,
            'clear',
          ],
          [
            'counts where the app itself uses that folder',
            SCOPE.workspaceId,
            join(tmpdir(), 'claude-work'),
            join(tmpdir(), 'claude-work'),
            'reached',
          ],
          [
            'counts where nobody names a folder',
            SCOPE.workspaceId,
            undefined,
            undefined,
            'reached',
          ],
          [
            'counts for the Workflow Assistant, which stays in the usual folder',
            PIPELINE_EDITOR_PROJECT_ID,
            join(tmpdir(), 'claude-work'),
            undefined,
            'reached',
          ],
        ])(
          "CAN-9909: a usage limit of the app's login %s",
          async (_where, workspaceId, settings, shell, quota) => {
            jest.doMock('../../agent-runs/turn-launch-routing', () => ({
              nativeClaudeTurnRouting: (): object => ({
                route: 'native_subscription',
                quota: 'reached',
                userCredential: false,
                nativeAccountChangedAtMs: null,
                modAdmission: false,
                modSurface: false,
              }),
            }));
            revisions.set(
              'worker.agent.hostRequests',
              WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION,
            );
            useFolder(shell);
            const configPaths = await import('../../pipelines/config-paths');
            const { CLAUDE_CONFIG_DIR: _own, ...others } = process.env;
            void _own;
            restoredAfter(
              jest.spyOn(configPaths, 'getEnhancedEnv'),
            ).mockReturnValue({
              ...(others as Record<string, string>),
              ...(settings !== undefined && { CLAUDE_CONFIG_DIR: settings }),
            });
            await expect(
              attest({ route: 'native', scope: { ...SCOPE, workspaceId } }),
            ).resolves.toMatchObject({
              status: 'turnCredential.attested',
              attestation: { claudeRouting: { quota } },
            });
          },
        );

        it('CAN-9909: never moves a turn to AI Credits for a limit of another login', async () => {
          const [quota, { resolveAiCreditsRoutingDecision }] =
            await Promise.all([
              import('../../agents/ai-credits-quota-state'),
              import('../../agents/ai-credits-routing'),
            ]);
          restoredAfter(
            jest.spyOn(quota, 'isProviderQuotaReached'),
          ).mockReturnValue(true);
          const decide = (
            ignoresUsageLimit: boolean,
          ): ReturnType<typeof resolveAiCreditsRoutingDecision> =>
            resolveAiCreditsRoutingDecision(
              undefined,
              'claude',
              () => Promise.resolve(true),
              false,
              'on-quota',
              ignoresUsageLimit,
            );
          await expect(decide(false)).resolves.toMatchObject({
            kind: 'route',
          });
          await expect(decide(true)).resolves.toEqual({ kind: 'native' });
        });

        it.each([
          ['no folder', undefined, { status: 'turnCredential.attested' }],
          [
            'another folder',
            join(tmpdir(), 'claude-work'),
            { status: 'failure', reason: 'app_token' },
          ],
        ])(
          'CAN-9909: vouches for a Claude turn that core-daemon starts itself only with %s',
          async (_what, folder, answer) => {
            revisions.set(
              'worker.agent.hostRequests',
              WORKER_AGENT_HOST_REQUEST_APP_TOKEN_REVISION,
            );
            useFolder(folder);
            await expect(attest({ route: 'native' })).resolves.toMatchObject(
              answer,
            );
            await expect(
              attest({ provider: 'codex', route: 'native' }, CODEX_MODEL),
            ).resolves.toMatchObject({ status: 'turnCredential.attested' });
          },
        );

        it('CAN-9909: still vouches for the Workflow Assistant with another folder, because the app cannot run it', async () => {
          revisions.set(
            'worker.agent.hostRequests',
            WORKER_AGENT_HOST_REQUEST_APP_TOKEN_REVISION,
          );
          useFolder(join(tmpdir(), 'claude-work'));
          await expect(
            attest({
              route: 'native',
              scope: { ...SCOPE, workspaceId: PIPELINE_EDITOR_PROJECT_ID },
            }),
          ).resolves.toMatchObject({ status: 'turnCredential.attested' });
        });

        it('still names a key or a token of the app first', async () => {
          useFolder(join(tmpdir(), 'claude-work'));
          appToken = true;
          await expect(ask()).resolves.toBe('app_token');
          appToken = false;
          ownKey = true;
          revisions.set('worker.agent.hostRequests', 12);
          await expect(ask()).resolves.toBe('own_key');
        });
      });
    });

    describe('the account a voice reply is paid by (CAN-9909 W130)', () => {
      const refused = (message: string): WorkerAgentHostResult => ({
        status: 'failure',
        message,
        voiceRefused: true,
      });
      const LOGIN_ONLY = refused(
        'This chat uses your Claude login, not the account proxy. Choose a Claude model in Settings, Voice.',
      );
      const UNUSABLE = refused(
        "Voice couldn't use the account chosen for this chat. Try again, or choose another account below the message box.",
      );
      const AT_LIMIT = refused(
        'The account chosen for this chat is at its limit. Try again later, or choose another account below the message box.',
      );
      const UNREADABLE = refused(
        "Couldn't read the account chosen for this chat. Try again.",
      );
      const WAITING = refused(
        "This chat's account changes when its current reply ends. Try again then.",
      );
      const signedOut = (provider: 'claude' | 'codex'): WorkerAgentHostResult =>
        refused(helperNoBillingSourceMessage(provider));

      const speak = (
        provider: 'claude' | 'codex',
        billing: Pick<
          WorkerAgentVoiceChatBilling,
          'chatCredits' | 'chatProvider' | 'chatSubscription'
        > = { chatProvider: 'claude' },
        bot?: { readonly projectId: string; readonly worktreeId: string },
      ): Promise<WorkerAgentHostResult> =>
        raise(() => ({
          kind: 'helper.route.resolve',
          model: VOICE_MODELS[provider],
          ...(!bot && { workspaceId: SCOPE.workspaceId }),
          workOwner: null,
          routing: { onDeviceOnly: false },
          voice: {
            chat: {
              projectId: SCOPE.workspaceId,
              worktreeId: SCOPE.worktreeId,
              chatId: SCOPE.chatId,
              ...bot,
            },
            thinkingLevel: 'high',
            ...billing,
          },
        }));

      const paidBy = (result: WorkerAgentHostResult): unknown => {
        if (result.status !== 'route') return result;
        const { accountProxyRouted, aiCreditsRouted, harness } = result.route;
        if (accountProxyRouted) return 'the account proxy';
        return aiCreditsRouted ? 'AI Credits' : `the ${harness} login`;
      };

      const turnCreditsOn = async (
        mode: 'on' | 'off' = 'on',
        personalEligible = true,
      ): Promise<void> => {
        preferences.aiCreditsRoutingMode = mode;
        (await import('../../lib/model-config')).updateAiGatewayModelCatalog(
          CREDITS_CATALOG,
        );
        restoredAfter(
          jest.spyOn(
            await import('../../lib/canopy-cloud-account-store'),
            'loadCanopyCloudAccount',
          ),
        ).mockResolvedValue({
          apiKey: 'test-key',
          account: { id: 'acct-1' },
        } as never);
        restoredAfter(
          jest.spyOn(
            await import('../../canopy-cloud/config'),
            'getCanopyCloudBaseUrl',
          ),
        ).mockReturnValue('https://cloud.example.test');
        restoredAfter(
          jest.spyOn(
            await import('../../ipc/settings'),
            'loadNativeAiCreditsAvailability',
          ),
        ).mockResolvedValue({
          personalEligible,
          inOrg: false,
          orgCreditPoolCovered: false,
          orgSpendable: false,
          pricingUrl: '',
        });
        (
          await import('../../agents/ai-credits-routing')
        ).setAiCreditsRoutingModeCache(mode);
      };

      const replyOn = async (
        result: WorkerAgentHostResult,
      ): Promise<number> => {
        if (result.status !== 'route')
          throw new Error(`No route: ${JSON.stringify(result)}`);
        const { harness, resolvedModel } = result.route;
        const [address] =
          /http:\/\/127\.0\.0\.1:\d+\/codex-gateway\/[a-f0-9]+/.exec(
            JSON.stringify(result.route),
          ) ?? [];
        const response = await fetch(
          `${address}${harness === 'codex' ? '/responses' : '/v1/messages'}`,
          {
            method: 'POST',
            headers: {
              authorization: 'Bearer canopy-loopback-broker',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ model: resolvedModel }),
          },
        );
        await response.text();
        return response.status;
      };

      it.each(['claude', 'codex'] as const)(
        'bills AI Credits for a %s reply in a chat with no choice, and holds the route open',
        async (provider) => {
          await turnCreditsOn();
          const held = restoredAfter(
            jest.spyOn(broker, 'retainRoutesForSession'),
          );
          expect(paidBy(await speak(provider))).toBe('AI Credits');
          expect(held).toHaveBeenCalledTimes(1);
        },
      );

      const onCredits = (
        chatProvider: 'claude' | 'codex',
      ): Pick<WorkerAgentVoiceChatBilling, 'chatCredits' | 'chatProvider'> => ({
        chatProvider,
        chatCredits: { activatedAt: 1 },
      });

      it.each([
        ['claude', true],
        ['claude', false],
        ['codex', true],
        ['codex', false],
      ] as const)(
        'bills AI Credits for a %s reply in a chat set to them while they are off for every chat and the person is signed in (account proxy on: %s)',
        async (provider, proxied) => {
          preferences.accountProxyEnabled = proxied;
          await turnCreditsOn('off');
          expect(paidBy(await speak(provider, onCredits(provider)))).toBe(
            'AI Credits',
          );
          expect(sent).toEqual([]);
        },
      );

      it.each([
        ['claude', true],
        ['claude', false],
        ['codex', true],
        ['codex', false],
      ] as const)(
        'refuses a %s reply in a chat set to AI Credits when they cannot pay, and uses no login or proxy (account proxy on: %s)',
        async (provider, proxied) => {
          preferences.accountProxyEnabled = proxied;
          await turnCreditsOn('off', false);
          expect(await speak(provider, onCredits(provider))).toEqual(
            refused(
              "Couldn't use credits for this message. Check your credits balance, or choose another provider for this chat.",
            ),
          );
          expect(sent).toEqual([]);
        },
      );

      const untilReset = (
        chatProvider: 'claude' | 'codex',
      ): Pick<WorkerAgentVoiceChatBilling, 'chatCredits' | 'chatProvider'> => ({
        chatProvider,
        chatCredits: { activatedAt: 1, untilReset: true },
      });
      const BOT_CHAT = { projectId: 'app-advisor', worktreeId: 'global' };

      describe.each([
        ['on AI Credits until the usage limit resets', untilReset, undefined],
        ['of a Bot set to AI Credits', onCredits, BOT_CHAT],
      ] as const)('in a chat %s', (_name, billing, bot) => {
        it.each([
          ['claude', true],
          ['claude', false],
          ['codex', true],
          ['codex', false],
        ] as const)(
          'bills AI Credits for a %s reply while the person is signed in (account proxy on: %s)',
          async (provider, proxied) => {
            preferences.accountProxyEnabled = proxied;
            await turnCreditsOn('off');
            expect(paidBy(await speak(provider, billing(provider), bot))).toBe(
              'AI Credits',
            );
            expect(sent).toEqual([]);
          },
        );

        it.each([
          ['claude', true],
          ['claude', false],
          ['codex', true],
          ['codex', false],
        ] as const)(
          'refuses a %s reply when they cannot pay, and uses no login or proxy (account proxy on: %s)',
          async (provider, proxied) => {
            preferences.accountProxyEnabled = proxied;
            await turnCreditsOn('off', false);
            expect(await speak(provider, billing(provider), bot)).toEqual(
              refused(
                "Couldn't use credits for this message. Check your credits balance, or choose another provider for this chat.",
              ),
            );
            expect(sent).toEqual([]);
          },
        );
      });

      it.each([
        ['claude', true],
        ['claude', false],
        ['codex', true],
        ['codex', false],
      ] as const)(
        'says to choose another voice model when AI Credits lack the %s one, whether or not the balance could pay (%s)',
        async (provider, eligible) => {
          preferences.accountProxyEnabled = false;
          await turnCreditsOn('off', eligible);
          (await import('../../lib/model-config')).updateAiGatewayModelCatalog({
            ...CREDITS_CATALOG,
            models: CREDITS_CATALOG.models.filter(
              ({ id }) => id !== VOICE_MODELS[provider],
            ),
          });
          expect(await speak(provider, onCredits(provider))).toEqual(
            refused(
              "The model voice uses isn't available with credits. Choose another model in Settings, Voice.",
            ),
          );
          expect(sent).toEqual([]);
        },
      );

      it.each(['claude', 'codex'] as const)(
        'refuses a reply in a %s chat on AI Credits until the reset once its account has changed, and follows a lasting choice still',
        async (chatProvider) => {
          preferences.accountProxyEnabled = false;
          await turnCreditsOn('off');
          restoredAfter(
            jest.spyOn(
              await import('../../agents/native-account-change'),
              'getNativeAccountChangedAt',
            ),
          ).mockImplementation((provider) =>
            provider === chatProvider ? 2 : undefined,
          );
          for (const model of ['claude', 'codex'] as const) {
            expect(await speak(model, untilReset(chatProvider))).toEqual(
              refused(
                "Couldn't use credits for this message. Check your credits balance, or choose another provider for this chat.",
              ),
            );
            expect(paidBy(await speak(model, onCredits(chatProvider)))).toBe(
              'AI Credits',
            );
          }
          expect(sent).toEqual([]);
        },
      );

      it.each(['claude', 'codex'] as const)(
        'bills the login for a %s reply in a chat not set to AI Credits while they are off for every chat',
        async (provider) => {
          preferences.accountProxyEnabled = false;
          await turnCreditsOn('off');
          expect(paidBy(await speak(provider))).toBe(`the ${provider} login`);
        },
      );

      it('follows a stored Claude login in a Claude chat set to AI Credits, and not once the chat moved to Codex', async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        await turnCreditsOn('off');
        expect(paidBy(await speak('claude', onCredits('claude')))).toBe(
          'the claude login',
        );
        expect(paidBy(await speak('claude', onCredits('codex')))).toBe(
          'AI Credits',
        );
      });

      it.each(['claude', 'codex'] as const)(
        'keeps a %s reply off AI Credits in a chat on its Claude login',
        async (provider) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(ownLogin());
          preferences.accountProxyRouteCodex = false;
          await turnCreditsOn();
          expect(paidBy(await speak(provider))).toBe(`the ${provider} login`);
        },
      );

      it('keeps a claude reply off the proxy in a chat on its Claude login', async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        expect(paidBy(await speak('claude'))).toBe('the claude login');
      });

      it('refuses a codex reply the proxy would pay for in a chat on its Claude login', async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        expect(await speak('codex')).toEqual(LOGIN_ONLY);
      });

      it("refuses a codex reply for a chat on its Claude login without looking at the proxy's accounts", async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        for (const index of ACCOUNTS.codex)
          changedAccounts.set(index, { disabled: true });
        expect(await speak('codex')).toEqual(LOGIN_ONLY);
      });

      it("refuses a codex reply for a chat on its Claude login while the proxy can't be reached", async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        preferences.accountProxyConnection.url = 'http://127.0.0.1:1';
        expect(await speak('codex')).toEqual(LOGIN_ONLY);
      });

      it('refuses a codex reply beside the proxy for a chat on its Claude login while that is signed out', async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        preferences.accountProxyRouteCodex = false;
        signedOutOf = 'claude';
        expect(await speak('codex')).toEqual(signedOut('claude'));
      });

      it('does not refuse a codex reply for the proxy when an AI gateway is required', async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        gateway = { kind: 'blocked', reason: 'account-unavailable' };
        expect(paidBy(await speak('codex'))).toBe('the codex login');
      });

      it.each(['claude', 'codex'] as const)(
        'bills AI Credits for a %s reply when the proxy is off for Claude, though a Claude login is stored',
        async (provider) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(ownLogin());
          preferences.accountProxyRouteClaude = false;
          await turnCreditsOn();
          expect(paidBy(await speak(provider))).toBe('AI Credits');
        },
      );

      it('sends a codex reply of a chat pinned to a Claude account to the proxy, pinned to no account', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('claude'));
        expect(await replyOn(await speak('codex'))).toBe(200);
        expect(sent.map(({ model }) => model)).toEqual([VOICE_MODELS.codex]);
      });

      it('offers voice routes to a core-daemon that asks for them, and pays from the pinned account', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('claude'));
        revisions.set(
          'worker.agent.hostRequests',
          WORKER_AGENT_HOST_REQUEST_VOICE_ROUTES_REVISION,
        );
        onFrame?.({ kind: 'end' });
        await owner.ensureDaemonAgentOwnerSettlement(() => true);
        expect(openParams).toMatchObject({ voiceRoutes: true });
        expect(await replyOn(await speak('claude'))).toBe(200);
        expect(sent.map(({ model }) => model)).toEqual([PINNED_MODEL]);
      });

      it.each([
        ['claude', 'off'],
        ['claude', 'on'],
        ['codex', 'off'],
        ['codex', 'on'],
      ] as const)(
        'refuses a %s reply in a chat on its Claude login while that is signed out, with AI Credits %s',
        async (provider, credits) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(ownLogin());
          signedOutOf = 'claude';
          if (credits === 'on') await turnCreditsOn();
          expect(await speak(provider)).toEqual(signedOut('claude'));
        },
      );

      it.each(['claude', 'codex'] as const)(
        'sends a %s reply of a pinned chat to its pinned account',
        async (provider) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(pinTo(provider));
          expect(await replyOn(await speak(provider))).toBe(200);
          expect(sent.map(({ model }) => model)).toEqual([
            `pin-${ACCOUNTS[provider][0]}/${VOICE_MODELS[provider]}`,
          ]);
        },
      );

      it('sends a codex reply to the Codex account pinned after the chat moved off its Claude login, and a claude reply to that login', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve({ ...pinTo('codex'), direct: ownLogin().direct });
        const onCodex = { chatProvider: 'codex' } as const;
        expect(await replyOn(await speak('codex', onCodex))).toBe(200);
        expect(sent.map(({ model }) => model)).toEqual([
          `pin-${ACCOUNTS.codex[0]}/${VOICE_MODELS.codex}`,
        ]);
        expect(paidBy(await speak('claude', onCodex))).toBe('the claude login');
      });

      it.each([
        ['is back on Claude', { chatProvider: 'claude' }],
        ['names no provider', {}],
      ] as const)(
        'refuses a codex reply in a chat on its Claude login that %s, though a Codex account was pinned in it',
        async (_where, chat) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve({ ...pinTo('codex'), direct: ownLogin().direct });
          expect(await speak('codex', chat)).toEqual(LOGIN_ONLY);
          expect(sent).toEqual([]);
        },
      );

      it('sends a codex reply of a chat moved to Codex to the proxy, though a Claude login is stored', async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        const spoken = await speak('codex', { chatProvider: 'codex' });
        expect(await replyOn(spoken)).toBe(200);
        expect(sent.map(({ model }) => model)).toEqual([VOICE_MODELS.codex]);
      });

      it('bills no AI Credits for a codex reply in a My subscription chat moved to Codex, though a Claude login is stored', async () => {
        pins = (): Promise<AccountProxyPinState> => Promise.resolve(ownLogin());
        preferences.accountProxyRouteCodex = false;
        await turnCreditsOn();
        const spoken = await speak('codex', {
          chatProvider: 'codex',
          chatSubscription: true,
        });
        expect(paidBy(spoken)).toBe('the codex login');
      });

      it('sends a claude reply of a chat pinned to a Codex account to the proxy, pinned to no account', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('codex'));
        const spoken = await speak('claude', { chatProvider: 'codex' });
        expect(await replyOn(spoken)).toBe(200);
        expect(sent.map(({ model }) => model)).toEqual([VOICE_MODELS.claude]);
      });

      const limitedFor = (ms: number): object => ({
        unavailable: true,
        next_retry_after: new Date(Date.now() + ms).toISOString(),
      });

      it.each(['claude', 'codex'] as const)(
        'refuses a %s reply at once while the pinned account is at its limit, and names no account',
        async (provider) => {
          changedAccounts.set(ACCOUNTS[provider][0], limitedFor(3_600_000));
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(pinTo(provider));
          expect(await speak(provider)).toEqual(AT_LIMIT);
          expect(sent).toEqual([]);
        },
      );

      it('keeps a claude reply on the pinned account when its limit ends within the time of a reply', async () => {
        changedAccounts.set(ACCOUNTS.claude[0], limitedFor(30_000));
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('claude'));
        expect(await replyOn(await speak('claude'))).toBe(200);
        expect(sent.map(({ model }) => model)).toEqual([PINNED_MODEL]);
      });

      it.each(['claude', 'codex'] as const)(
        "refuses a %s reply the pinned account can't take, and names no account",
        async (provider) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(pinTo(provider, 'conn-gone'));
          expect(await speak(provider)).toEqual(UNUSABLE);
        },
      );

      it.each([
        ['claude', 'was removed from the proxy', null],
        ['claude', 'was turned off there', { disabled: true }],
        ['claude', 'needs a new login', { requires_sign_in: true }],
        ['claude', 'was replaced', { email: 'new@example.com' }],
        ['codex', 'was removed from the proxy', null],
      ] as const)(
        'refuses a %s reply before its route opens when the pinned account %s, and names no account',
        async (provider, _problem, changed) => {
          changedAccounts.set(ACCOUNTS[provider][0], changed);
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(pinTo(provider));
          expect(await speak(provider)).toEqual(UNUSABLE);
          expect(sent).toEqual([]);
        },
      );

      it.each(['claude', 'codex'] as const)(
        "refuses a %s reply when the chat's choice cannot be read",
        async (provider) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.reject(new Error('pinned@example.com is unreadable.'));
          expect(await speak(provider)).toEqual(UNREADABLE);
        },
      );

      it('waits for a choice made during a reply, then uses it', async () => {
        const running = await attest();
        await choose(true);
        expect(await speak('claude')).toEqual(WAITING);
        await giveBack(running);
        expect(paidBy(await speak('claude'))).toBe('the claude login');
      });

      const letGo = (
        result: WorkerAgentHostResult,
      ): Promise<WorkerAgentHostResult> => {
        if (result.status !== 'route')
          throw new Error(`No route: ${JSON.stringify(result)}`);
        const { leaseId } = result.route;
        return raise(() => ({ kind: 'helper.route.release', leaseId }));
      };
      const SWITCHED = { pinned: false, ownLogin: true, waiting: null };

      it.each(['claude', 'codex'] as const)(
        'sends a %s reply to the pinned account after the chat is switched to its Claude login, which applies once the reply is over',
        async (provider) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(pinTo(provider));
          const spoken = await speak(provider);
          await choose(true);
          expect(await chosen()).toMatchObject({ waiting: 'direct' });
          expect(await replyOn(spoken)).toBe(200);
          expect(sent.map(({ model }) => model)).toEqual([
            `pin-${ACCOUNTS[provider][0]}/${VOICE_MODELS[provider]}`,
          ]);
          await letGo(spoken);
          expect(await chosen()).toEqual(SWITCHED);
        },
      );

      it.each(['claude', 'codex'] as const)(
        'keeps a %s reply on AI Credits when its chat with no choice is switched to its Claude login, and moves the next one',
        async (provider) => {
          preferences.accountProxyRouteCodex = false;
          await turnCreditsOn();
          const spoken = await speak(provider);
          expect(paidBy(spoken)).toBe('AI Credits');
          await choose(true);
          expect(await chosen()).toMatchObject({
            ownLogin: false,
            waiting: 'direct',
          });
          await letGo(spoken);
          expect(await chosen()).toEqual(SWITCHED);
          const next = await speak(provider);
          expect(paidBy(next)).toBe(`the ${provider} login`);
        },
      );

      it('waits for a choice that is still being saved, and pays with it', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('claude'));
        await chosen();
        let saved = (): void => undefined;
        saving = new Promise<void>((resolve) => {
          saved = resolve;
        });
        const choosing = choose(true);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const reply = speak('claude');
        const early = await Promise.race([
          reply,
          new Promise((resolve) => setTimeout(resolve, 3_000)),
        ]);
        expect(early).toBeUndefined();
        saved();
        await choosing;
        expect(paidBy(await reply)).toBe('the claude login');
      });

      it.each(['voice', 'typed'] as const)(
        'keeps a choice waiting for a voice reply and a typed one, when the %s one ends first',
        async (first) => {
          pins = (): Promise<AccountProxyPinState> =>
            Promise.resolve(pinTo('claude'));
          const typed = await attest();
          const spoken = await speak('claude');
          await choose(true);
          const ends = [
            (): Promise<unknown> => letGo(spoken),
            (): Promise<unknown> => giveBack(typed),
          ];
          if (first === 'typed') ends.reverse();
          await ends[0]?.();
          expect(await chosen()).toMatchObject({ waiting: 'direct' });
          await ends[1]?.();
          expect(await chosen()).toEqual(SWITCHED);
        },
      );

      it('starts a typed message on the account in effect when a voice reply keeps a choice waiting', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('claude'));
        await speak('claude');
        await choose(true);
        expect(await sendOn(await attest())).toBe(200);
        expect(sent.map(({ model }) => model)).toEqual([PINNED_MODEL]);
      });

      it('lets a choice apply at once after a refused voice reply', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('claude', 'conn-gone'));
        expect(await speak('claude')).toEqual(UNUSABLE);
        await choose(true);
        expect(await chosen()).toEqual(SWITCHED);
      });

      it('lets a waiting choice apply when a voice reply is withdrawn while its route opens', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('claude'));
        const register = broker.registerRoute.bind(broker);
        let open = (): void => undefined;
        const opened = new Promise<void>((resolve) => {
          open = resolve;
        });
        const registered: Promise<unknown>[] = [];
        await new Promise<void>((opening) => {
          restoredAfter(
            jest.spyOn(broker, 'registerRoute'),
          ).mockImplementationOnce((options) => {
            const route = opened.then(() => register(options));
            registered.push(route);
            opening();
            return route;
          });
          void speak('claude');
        });
        const requestId = `request-${requests}`;
        await choose(true);
        expect(await chosen()).toMatchObject({ waiting: 'direct' });
        onFrame?.({ kind: 'item', item: { withdrawn: true, requestId } });
        expect(await chosen()).toEqual(SWITCHED);
        open();
        await Promise.all(registered);
      });

      it('lets a waiting choice apply when the connection ends, and closes the route', async () => {
        pins = (): Promise<AccountProxyPinState> =>
          Promise.resolve(pinTo('claude'));
        const spoken = await speak('claude');
        await choose(true);
        onFrame?.({ kind: 'end' });
        expect(await chosen()).toEqual(SWITCHED);
        expect(await replyOn(spoken)).not.toBe(200);
        expect(sent).toEqual([]);
      });

      it.each(['claude', 'codex'] as const)(
        'says a My subscription chat is signed out of %s before main has a sign-in state of its own',
        async (provider) => {
          preferences.accountProxyEnabled = false;
          signedOutOf = provider;
          expect(await speak(provider, { chatSubscription: true })).toEqual(
            signedOut(provider),
          );
        },
      );
    });
  });
}
