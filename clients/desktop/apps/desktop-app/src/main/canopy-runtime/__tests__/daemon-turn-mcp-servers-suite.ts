import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WorkerAgentTurnCapabilitiesSchema } from '@canopy/protocol/canopy-core';
import type { CodexStdioMcpLaunchRequest } from '@canopy/execution-engine/node/codex-runtime';
import { createGatedTurnMcp } from '@canopy/execution-engine/node/agent-host/daemon-host/gated-turn-mcp';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpAuthorizationOutcome } from '@canopy/core-runtime/node/mcp-auth';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { mcpPermissionRefusalText } from '@canopy/protocol/auth-recovery';
import type * as TurnCapabilitiesModule from '../daemon-turn-capabilities';
import type * as PluginResolverModule from '../../plugins/plugin-resolver';
import { AgentMcpConnections } from '../../mcp/agent-mcp-connections';
import { DaemonTurnMcpLeases } from '../daemon-turn-mcp-servers';

const LEASE = '33333333-3333-4333-8333-333333333333';
const asked = { leaseId: LEASE, cwd: '/work/tree', attended: true };
const SECRETS = {
  value: 'env-secret-value',
  header: 'header-secret-value',
  query: 'query-secret-value',
  path: 'path-secret-value',
  plugin: 'plugin-secret-value',
};

export interface World {
  readonly leases: DaemonTurnMcpLeases;
  readonly proxied: Record<string, unknown>[];
  readonly brokered: CodexStdioMcpLaunchRequest[];
  readonly liveRoutes: Map<string, string>;
  readonly liveLaunchers: Set<string>;
  readonly ended: string[];
}

export function world(beforeRegister?: () => Promise<void>): World {
  const proxied: Record<string, unknown>[] = [];
  const brokered: CodexStdioMcpLaunchRequest[] = [];
  const liveRoutes = new Map<string, string>();
  const liveLaunchers = new Set<string>();
  const ended: string[] = [];
  const launchers = new Map<string, string>();
  const url = (routeId: string): string =>
    `http://127.0.0.1:4200/canopy/mcp/proxy/${routeId}`;
  const proxy = {
    ensureStarted: (): Promise<void> => Promise.resolve(),
    registerRoute: async (route: {
      sessionId: string | null;
    }): Promise<string> => {
      if (beforeRegister) await beforeRegister();
      proxied.push(route);
      const routeId = String(proxied.length).padStart(22, 'r');
      liveRoutes.set(routeId, route.sessionId ?? '');
      return Promise.resolve(routeId);
    },
    unregisterRoute: (routeId: string): void => void liveRoutes.delete(routeId),
    getProxyUrl: url,
    isSessionProxyUrl: (sessionId: string, given: string): boolean =>
      Array.from(liveRoutes).some(
        ([routeId, owner]) => owner === sessionId && url(routeId) === given,
      ),
    unregisterRoutesForSession: (sessionId: string): void => {
      ended.push(sessionId);
      for (const [routeId, owner] of Array.from(liveRoutes))
        if (owner === sessionId) liveRoutes.delete(routeId);
    },
  };
  const broker = {
    registerStdioMcpRoute: async (
      request: CodexStdioMcpLaunchRequest,
    ): Promise<{
      routeId: string;
      capabilityId: string;
      command: string;
      args: string[];
    }> => {
      if (beforeRegister) await beforeRegister();
      const key = JSON.stringify(request);
      const routeId =
        launchers.get(key) ??
        `${'a'.repeat(32)}.${String(launchers.size).padStart(48, '0')}`;
      launchers.set(key, routeId);
      brokered.push(request);
      liveLaunchers.add(routeId);
      return Promise.resolve({
        routeId,
        capabilityId: 'c'.repeat(64),
        command: '/app/launcher',
        args: ['__codex-mcp-stdio-launcher', 'c'.repeat(64), routeId],
      });
    },
    revokeStdioMcpRoute: (routeId: string): Promise<void> => {
      liveLaunchers.delete(routeId);
      return Promise.resolve();
    },
    revokeStdioMcpRoutes: (): Promise<void> => {
      liveLaunchers.clear();
      return Promise.resolve();
    },
  };
  const ports = {
    proxy: (): typeof proxy => proxy,
    broker: (): typeof broker => broker,
  };
  return {
    leases: new DaemonTurnMcpLeases(ports),
    proxied,
    brokered,
    liveRoutes,
    liveLaunchers,
    ended,
  };
}

export function registerDaemonTurnMcpServersSuite(): void {
  describe('MCP servers of a turn core-daemon runs (CAN-9911)', () => {
    const signal = new AbortController().signal;
    let root = '';
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'can9911-main-'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('keeps the address of a server between turns, and stops one the chat turned off at once', async () => {
      const w = world();
      const open = (
        names: string[],
        lease = LEASE,
      ): ReturnType<DaemonTurnMcpLeases['open']> =>
        w.leases.open(
          { ...asked, leaseId: lease },
          'chat-1',
          async ({ proxy, broker, sessionId }) => {
            const mcpServers: Record<string, unknown> = {};
            for (const name of names) {
              if (name === 'local') {
                mcpServers[name] = await broker.registerStdioMcpRoute({
                  ownerId: sessionId,
                  routeKey: name,
                  command: 'node',
                });
                continue;
              }
              const routeId = await proxy.registerRoute({
                sessionId,
                serverId: name,
                configId: 'cfg',
                displayName: name,
                upstreamUrl: `https://${name}.example.com/mcp?key=${SECRETS.query}`,
                headers: { 'X-Key': SECRETS.header },
                oauthEnabled: false,
              });
              mcpServers[name] = { url: proxy.getProxyUrl(routeId) };
            }
            return { mcpServers };
          },
          signal,
        );
      const first = await open(['a', 'b', 'local']);
      const second = await open(['a', 'b', 'local']);
      expect(second.servers).toEqual(first.servers);
      expect(first.servers?.map(({ kind }) => kind)).toEqual([
        'route',
        'route',
        'launcher',
      ]);
      expect(w.proxied).toHaveLength(2);
      const text = JSON.stringify(first.servers);
      for (const secret of Object.values(SECRETS))
        expect(text).not.toContain(secret);

      const third = await open(['a']);
      expect(third.servers).toEqual(first.servers?.slice(0, 1));
      expect(w.liveRoutes.size).toBe(1);
      expect(w.liveLaunchers.size).toBe(0);

      const other = '44444444-4444-4444-8444-444444444444';
      await open(['a'], other);
      expect(w.liveRoutes.size).toBe(2);
      w.leases.release(LEASE);
      expect(w.liveRoutes.size).toBe(1);
      const again = await open(['a']);
      expect(again.servers).not.toEqual(first.servers);
      w.leases.releaseAll();
      expect(w.liveRoutes.size).toBe(0);

      await open([]);
      expect(w.ended).toHaveLength(4);
      await expect(
        w.leases.open(
          asked,
          'chat-1',
          () => Promise.resolve({ mcpServers: { a: { command: '/bin/sh' } } }),
          signal,
        ),
      ).rejects.toThrow('no launcher');
      await expect(
        w.leases.open(
          asked,
          'chat-1',
          () => Promise.resolve({ mcpServers: {} }),
          AbortSignal.abort(),
        ),
      ).rejects.toThrow('no longer waits');
    });

    it.each(['cancel', 'shutdown'] as const)(
      'CAN-9912 closes both Cowork routes when %s interrupts registration',
      async (phase) => {
        const controller = new AbortController();
        const waiting = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let count = 0;
        const w = world(() => {
          if (++count === 2) waiting.resolve();
          return resume.promise;
        });
        const opening = w.leases.open(
          { ...asked, cowork: { harness: 'cursor', planMode: false } },
          'chat-1',
          async ({ proxy, broker, sessionId }) => {
            await Promise.all([
              proxy.registerRoute({
                sessionId,
                serverId: 'tracker',
                configId: 'work',
                displayName: 'Tracker',
                upstreamUrl: 'https://example.com/mcp',
                headers: {},
                oauthEnabled: false,
              }),
              broker.registerStdioMcpRoute({
                ownerId: sessionId,
                routeKey: 'tracker',
                command: 'node',
              }),
            ]);
            return { mcpServers: {} };
          },
          controller.signal,
        );
        await waiting.promise;
        if (phase === 'cancel') controller.abort();
        else w.leases.releaseAll();
        resume.resolve();
        await expect(opening).rejects.toThrow('no longer waits');
        expect(w.liveRoutes.size).toBe(0);
        expect(w.liveLaunchers.size).toBe(0);
      },
    );

    it.each([
      'Cowork approval',
      'approval',
      'authorization',
      'search',
      'expired',
      'same grant',
    ] as const)(
      'CAN-9912 binds a plugin call to its original grant during %s',
      async (phase) => {
        const servers: Server[] = [];
        const listen = async (handler: RequestListener): Promise<string> => {
          const server = createServer(handler);
          servers.push(server);
          await new Promise<void>((done) =>
            server.listen(0, '127.0.0.1', done),
          );
          const address = server.address();
          if (!address || typeof address === 'string')
            throw new Error('Missing port');
          return `http://127.0.0.1:${String(address.port)}`;
        };
        let grant = 7;
        let approved = false;
        const reached = jest.fn();
        const upstream = await listen((req, res) => {
          reached(req.headers['x-mcp-turn-grant']);
          req.resume();
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end('{"jsonrpc":"2.0","id":9,"result":{"content":[]}}');
        });
        const connections = new AgentMcpConnections({
          proxyUrl: (id): string => `http://proxy.test/${id}`,
          listening: (): boolean => true,
          credentials: {
            generation: (): number => grant,
            authorize: (): Promise<McpAuthorizationOutcome> =>
              Promise.resolve({
                status: 'authorized',
                authorization: {
                  apply: () => {
                    if (phase === 'expired' && approved) return 'stale';
                    if (phase === 'authorization' && approved) grant++;
                    return 'applied';
                  },
                  rejected: () => Promise.resolve(),
                },
              }),
            release: (): void => undefined,
          },
        });
        const proxy = await listen((req, res) => {
          void connections.serve(req, res, (req.url ?? '').slice(1));
        });
        const routeId = await connections.register({
          sessionId: 'daemon-turn-mcp:test',
          ...(phase === 'Cowork approval' && { pinAccount: true }),
          serverId: 'tracker',
          configId: 'work',
          displayName: 'Tracker',
          upstreamUrl: upstream,
          headers: {},
          oauthEnabled: true,
          credential: { credentialId: `mcpc1_${'c'.repeat(22)}` },
        });
        const turn = createGatedTurnMcp({
          digest: '',
          servers: [
            {
              kind: 'route',
              name: 'tracker',
              contentId: '1'.repeat(64),
              url: `${proxy}/${routeId}`,
            },
          ],
        });
        if (phase !== 'Cowork approval')
          turn.rewriteWith({
            call: ({ tool }) => {
              if (tool === 'tool_search') {
                if (phase === 'expired') approved = true;
                else grant++;
                return {
                  result: { content: [{ type: 'text', text: 'private list' }] },
                };
              }
              return { forward: { name: 'add_note', arguments: {} } };
            },
          });
        turn.gateWith(() => {
          approved = true;
          if (phase === 'approval' || phase === 'Cowork approval') grant++;
          return Promise.resolve(true);
        });
        try {
          const { mcpServers } = await turn.open();
          const server = mcpServers.tracker;
          const url =
            server &&
            typeof server === 'object' &&
            'url' in server &&
            server.url;
          if (typeof url !== 'string') throw new Error('Missing route');
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 9,
              method: 'tools/call',
              params: {
                name:
                  phase === 'search' || phase === 'expired'
                    ? 'tool_search'
                    : 'tool_call',
                arguments: {},
              },
            }),
          });
          const body = await response.text();
          expect(approved).toBe(phase !== 'search');
          expect(reached).toHaveBeenCalledTimes(phase === 'same grant' ? 1 : 0);
          if (phase === 'same grant') {
            expect(response.status).toBe(200);
            expect(reached).toHaveBeenCalledWith(undefined);
          } else {
            expect(body).not.toContain('private list');
            expect(body).toContain('error');
          }
        } finally {
          await turn.close();
          connections.clear();
          for (const server of servers) {
            server.closeAllConnections();
            server.close();
          }
        }
      },
    );

    it('gives a server a new address and the same ID when an automation may write something else (CAN-9910)', async () => {
      const w = world();
      const open = async (
        writes: Record<string, string[]>,
      ): Promise<{ url?: string; contentId?: string }> => {
        const { servers } = await w.leases.open(
          { ...asked, attended: false },
          'chat-1',
          async ({ proxy, sessionId }) => {
            const routeId = await proxy.registerRoute({
              sessionId,
              serverId: 'linear',
              configId: 'cfg',
              displayName: 'linear',
              upstreamUrl: 'https://linear.example.com/mcp',
              headers: {},
              oauthEnabled: true,
            });
            return {
              mcpServers: { linear: { url: proxy.getProxyUrl(routeId) } },
            };
          },
          signal,
          writes,
        );
        return servers?.[0] ?? {};
      };
      const first = await open({ linear: ['create_issue'] });
      await expect(open({ linear: ['create_issue'] })).resolves.toEqual(first);
      const other = await open({ linear: ['delete_issue'] });
      expect(first.url).toEqual(expect.any(String));
      expect(other.url).not.toBe(first.url);
      expect(other.contentId).toBe(first.contentId);
      expect(w.liveRoutes.size).toBe(1);
    });

    it("explains a tool call its server refused for a missing permission, only on the addresses of core-daemon's turns (CAN-9909)", async () => {
      const w = world();
      const servers: Server[] = [];
      const listen = async (handler: RequestListener): Promise<string> => {
        const server = createServer(handler);
        servers.push(server);
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('The test server has no port.');
        return `http://127.0.0.1:${String(address.port)}`;
      };
      let status = 403;
      const upstream = await listen((req, res) => {
        req.resume();
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end('{"error":"insufficient_scope"}');
      });
      const rejected = jest.fn(() => Promise.resolve());
      const connections = new AgentMcpConnections({
        proxyUrl: (routeId): string => `http://proxy.test/${routeId}`,
        listening: (): boolean => true,
        credentials: {
          authorize: (): Promise<McpAuthorizationOutcome> =>
            Promise.resolve({
              status: 'authorized',
              authorization: { apply: (): 'applied' => 'applied', rejected },
            }),
          release: (): void => undefined,
        },
      });
      const proxy = await listen((req, res) => {
        void connections.serve(req, res, (req.url ?? '').slice(1));
      });
      const registration = {
        sessionId: null,
        serverId: 'linear',
        configId: 'work',
        displayName: 'Linear',
        upstreamUrl: `${upstream}/mcp`,
        headers: {},
        oauthEnabled: true,
      };
      const call = async (
        explains: boolean,
        method = 'tools/call',
        accept = 'application/json, text/event-stream',
      ): Promise<{ status: number; body: unknown }> => {
        const routeId = await connections.register({
          ...registration,
          credential: { credentialId: `mcpc1_${'c'.repeat(22)}` },
          ...(explains && { explainsRefusals: true }),
        });
        const answer = await fetch(`${proxy}/${routeId}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept },
          body: JSON.stringify({ jsonrpc: '2.0', id: 7, method }),
        });
        return { status: answer.status, body: await answer.json() };
      };
      const asSent = { status: 403, body: { error: 'insufficient_scope' } };
      try {
        await w.leases.open(
          asked,
          'chat-1',
          async (routes) => {
            await routes.proxy.registerRoute(registration);
            return {};
          },
          signal,
        );
        expect(w.proxied).toMatchObject([{ explainsRefusals: true }]);
        await expect(call(true)).resolves.toEqual({
          status: 200,
          body: {
            jsonrpc: '2.0',
            id: 7,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `${mcpPermissionRefusalText('Linear')}\n\n{"error":"insufficient_scope"}`,
                },
              ],
            },
          },
        });
        await expect(call(false)).resolves.toEqual(asSent);
        await expect(call(true, 'tools/list')).resolves.toEqual(asSent);
        await expect(call(true, 'tools/call', '*/*')).resolves.toEqual(asSent);
        expect(rejected).not.toHaveBeenCalled();
        status = 401;
        await expect(call(true)).resolves.toMatchObject({ status: 401 });
        expect(rejected).toHaveBeenCalledTimes(1);
      } finally {
        for (const server of servers) {
          server.closeAllConnections();
          server.close();
        }
      }
    });

    const serverFile = (
      id: string,
      definition: object,
      config: object = {},
    ): void =>
      writeFileSync(
        join(root, `${id}.json`),
        JSON.stringify({
          version: 1,
          server: {
            definition: {
              id,
              name: `Server ${id}`,
              description: '',
              createdAt: '',
              updatedAt: '',
              ...definition,
            },
            configs: [
              {
                id: 'cfg',
                name: 'Default',
                description: '',
                enabled: true,
                envVars: {},
                extraArgs: [],
                extraHeaders: {},
                createdAt: '',
                updatedAt: '',
                ...config,
              },
            ],
          },
        }),
      );

    const loadResolver = (
      cowork = false,
      httpHandler?: 'provider',
      replaced: Readonly<Record<string, object>> = {},
    ): {
      readonly resolver: typeof PluginResolverModule;
      readonly capabilities: typeof TurnCapabilitiesModule.capabilitiesForDaemonTurn;
      readonly unmock: () => void;
    } => {
      const pluginDir = join(root, 'served');
      mkdirSync(join(pluginDir, '.claude-plugin'), { recursive: true });
      writeFileSync(
        join(pluginDir, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'served', version: '1.0.0' }),
      );
      writeFileSync(
        join(pluginDir, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            own: {
              command: '${CLAUDE_PLUGIN_ROOT}/server/run',
              args: ['--home', '${CAN9911_UNSET:-fallback}'],
              env: { TOKEN: SECRETS.plugin },
            },
            off: { command: 'never', enabled: false },
          },
        }),
      );
      const actual = (path: string): object => jest.requireActual(path);
      const mocks: Readonly<Record<string, object>> = {
        ...(cowork && {
          '../../pipelines/config-paths': {
            getEnhancedEnv: ({
              includeCanopySecrets,
              environment,
            }: {
              includeCanopySecrets: boolean;
              environment: false | { runtime: string; workspaceId: string };
            }) => ({
              GH_TOKEN: 'profile-only',
              PERSON: 'inherited',
              ...(includeCanopySecrets === false && {
                SCOPE: environment
                  ? [environment.runtime, environment.workspaceId].join('/')
                  : 'none',
              }),
            }),
          },
        }),
        '../../plugins/global-plugin-overlay': {
          resolveEffectiveChatPluginContext: (selections: unknown) =>
            Promise.resolve({
              selections,
              preferences: {
                mcpProxyPort: 4200,
                ...(httpHandler && { mcpHttpAuthDefaultHandler: httpHandler }),
              },
            }),
        },
        '../../plugins/connector-scope': {
          resolveCachedConnectorScope: () =>
            Promise.resolve({ kind: 'personal' }),
        },
        '../../plugins/home-capabilities': {
          discoverHomeCapabilities: ({ cwd }: { cwd: string }) =>
            Promise.resolve({
              inheritedPluginRefs:
                cwd === root
                  ? [
                      {
                        marketplaceId: 'market',
                        pluginName: 'served',
                        installPath: pluginDir,
                      },
                    ]
                  : [],
            }),
        },
        '../../installed-items/installed-item-policy': {
          readInstalledItemPolicy: () =>
            Promise.resolve({
              isDisabled: () => false,
              canonical: (ref: InstalledItemRef) => ref,
              disabledPluginRefs: [],
              hasDisabledKind: () => false,
              isUnreadInClaude: () => false,
            }),
        },
        '../../plugins/plugin-service': {
          loadMarketplaces: () =>
            Promise.resolve({
              success: true,
              data: {
                marketplaces: [
                  {
                    id: 'market',
                    name: 'market',
                    plugins: [
                      {
                        name: 'served',
                        facets: {
                          claude: {
                            provider: 'claude',
                            mode: 'native',
                            name: 'served',
                            category: '',
                            sourcePath: '',
                            installLocation: pluginDir,
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            }),
        },
        '../../lib/paths': {
          getMcpServerFilePath: (id: string) => join(root, `${id}.json`),
        },
        '../../lib/daemon-mcp-server-route': {
          deviceIndexOnce: () => () =>
            Promise.resolve({ state: 'authoritative', index: { servers: [] } }),
        },
        '../daemon-mcp-server-secrets-route': {
          readDeviceMcpServerSecretsOnDaemon: (
            requests: readonly { serverId: string; slots: readonly string[] }[],
          ) =>
            Promise.resolve({
              failed: new Map(),
              unsupported: new Map(),
              values: new Map(
                requests.map(({ serverId, slots }) => [
                  serverId,
                  new Map(
                    slots.flatMap((slot): [string, string][] =>
                      slot.includes('TOKEN')
                        ? [[slot, SECRETS.value]]
                        : slot.includes('X-Key')
                          ? [[slot, SECRETS.header]]
                          : [],
                    ),
                  ),
                ]),
              ),
            }),
        },
        '../../mcp/account-catalog': {
          accountMcpConnectionsAvailable: () => false,
          loadAccountMcpRefConnections: () => Promise.resolve(null),
        },
        '../../mcp/oauth-probe': {
          probeMcpHttpOAuthRequirement: () =>
            Promise.resolve({ requirement: 'none', requiresOAuth: false }),
        },
        ...replaced,
      };
      let resolver: typeof PluginResolverModule | undefined;
      let capabilities: typeof TurnCapabilitiesModule | undefined;
      jest.isolateModules(() => {
        for (const [path, value] of Object.entries(mocks))
          jest.doMock(path, () => ({ ...actual(path), ...value }));
        resolver = jest.requireActual('../../plugins/plugin-resolver');
        capabilities = jest.requireActual('../daemon-turn-capabilities');
      });
      if (!resolver || !capabilities) throw new Error('not loaded');
      return {
        resolver,
        capabilities: capabilities.capabilitiesForDaemonTurn,
        unmock: () => {
          for (const path of Object.keys(mocks)) jest.dontMock(path);
        },
      };
    };

    describe('CAN-3166: items that are not ready', () => {
      const SHARED = {
        serverId: 'linear',
        configId: 'default',
        owner: { type: 'organization' as const, organizationId: 'org-1' },
      };
      const ref = (
        serverId: string,
      ): { serverId: string; configId: string } => ({
        serverId,
        configId: 'cfg',
      });
      const writePluginServers = (rules: object): void =>
        writeFileSync(
          join(root, 'served', '.mcp.json'),
          JSON.stringify({
            mcpServers: {
              own: { command: 'fine', ...rules },
              broken: { type: 'http' },
            },
          }),
        );
      const read = async (
        provider: 'claude' | 'codex' | 'opencode',
        mcpServerRefs: (ReturnType<typeof ref> | typeof SHARED)[],
        {
          names = true,
          plugin = false,
          selections = {},
          replaced,
          rules = {},
          starting,
        }: {
          readonly names?: boolean;
          readonly plugin?: boolean;
          readonly selections?: object;
          readonly replaced?: Readonly<Record<string, object>>;
          readonly rules?: object;
          readonly starting?: () => Promise<void>;
        } = {},
      ): Promise<
        ReturnType<typeof WorkerAgentTurnCapabilitiesSchema.parse>
      > => {
        const { capabilities, unmock } = loadResolver(
          false,
          undefined,
          replaced,
        );
        const w = world(starting);
        if (plugin) writePluginServers(rules);
        try {
          return WorkerAgentTurnCapabilitiesSchema.parse(
            await capabilities(
              {
                kind: 'owner.turn.capabilities',
                projectId: 'project-1',
                worktreeId: 'worktree-1',
                chatId: 'chat-1',
                provider,
                inheritsProjectDefaults: true,
                selections: {
                  collectionIds: [],
                  skillRefs: [],
                  pluginRefs: plugin
                    ? [{ marketplaceId: 'market', pluginName: 'served' }]
                    : [],
                  mcpServerRefs,
                  ...selections,
                },
                mcp: { ...asked, attended: false },
              },
              signal,
              () => w.leases,
              false,
              undefined,
              true,
              undefined,
              false,
              names,
            ),
          );
        } finally {
          w.leases.releaseAll();
          unmock();
        }
      };
      const MARK: unknown = expect.stringMatching(/^[0-9a-f]{64}$/);

      it.each(['claude', 'codex', 'opencode'] as const)(
        'on %s names two of them and still brings the one that is ready',
        async (provider) => {
          serverFile('aa', { type: 'command', command: 'tracker' });
          serverFile('bb', { type: 'http' });
          const found = await read(provider, [ref('aa'), ref('bb'), SHARED]);
          expect(found.unprepared).toEqual([]);
          expect(found.mcpServers?.map(({ kind }) => kind)).toEqual([
            'launcher',
          ]);
          expect(found.unreadyPicks).toEqual([
            {
              kind: 'mcp-server',
              name: 'Server bb',
              reason:
                'The MCP server "Server bb" isn\'t ready. Check its connection in MCP Servers, or turn it off.',
              mark: MARK,
            },
            {
              kind: 'mcp-server',
              name: 'An MCP server shared by your organization',
              reason:
                "An MCP server shared by your organization isn't ready. Check its connection in MCP Servers, or turn it off.",
            },
          ]);
        },
      );

      it('refuses with the same reasons for a core-daemon that does not know the field', async () => {
        serverFile('aa', { type: 'command', command: 'tracker' });
        serverFile('bb', { type: 'http' });
        await expect(
          read('claude', [ref('aa'), ref('bb'), SHARED], { names: false }),
        ).resolves.toEqual({
          skills: [],
          plugins: [],
          unprepared: [
            'The MCP server "Server bb" isn\'t ready. Check its connection in MCP Servers, or turn it off.',
            "An MCP server shared by your organization isn't ready. Check its connection in MCP Servers, or turn it off.",
          ],
        });
      });

      it("names a plugin's server that is not ready, and keeps the plugin and its other server", async () => {
        const pluginReason: unknown = expect.stringContaining('"served"');
        const found = await read('claude', [], { plugin: true });
        expect(found).toMatchObject({
          unprepared: [],
          plugins: [{ pluginName: 'served', removeMcpServers: true }],
          mcpServers: [{ kind: 'launcher' }],
          unreadyPicks: [
            {
              kind: 'mcp-server',
              name: 'broken',
              reason: pluginReason,
            },
          ],
        });
        expect(found.mcpServers).toHaveLength(1);
      });

      it.each([
        ['a server of the chat', false, 'Server aa'],
        ["a plugin's server", true, 'own'],
      ] as const)(
        'gives %s one mark while it works and while it is not ready, and another once its rules or its sign-in change',
        async (_what, plugin, name) => {
          const write = (rules: object): void =>
            plugin
              ? writePluginServers(rules)
              : serverFile(
                  'aa',
                  { type: 'command', command: 'tracker' },
                  rules,
                );
          const given = async (
            rules: object,
            options: {
              readonly starting?: () => Promise<void>;
              readonly selections?: object;
            },
          ): Promise<{ ready?: string; leftOut?: string }> => {
            if (!plugin) write(rules);
            const found = await read('claude', plugin ? [] : [ref('aa')], {
              plugin,
              rules,
              ...options,
            });
            return {
              ready: found.mcpServerMarks?.find(
                (each) => each.name === found.mcpServers?.[0]?.name,
              )?.mark,
              leftOut: found.unreadyPicks?.find((pick) => pick.name === name)
                ?.mark,
            };
          };
          const neverStarts = (): Promise<void> =>
            Promise.reject(new Error('Not started.'));
          const tighter = plugin
            ? { disabled_tools: ['delete'] }
            : { extraArgs: ['--read-only'] };
          const { ready } = await given({}, {});
          expect(ready).toEqual(MARK);
          await expect(given({}, { starting: neverStarts })).resolves.toEqual({
            ready: undefined,
            leftOut: ready,
          });
          await expect(
            given(
              {},
              {
                starting: () => {
                  write(tighter);
                  return Promise.resolve();
                },
              },
            ),
          ).resolves.toEqual({ ready, leftOut: undefined });
          for (const changed of [
            await given(tighter, { starting: neverStarts }),
            await given(
              {},
              {
                starting: neverStarts,
                selections: {
                  mcpHttpAuthPreferences: [
                    {
                      target: {
                        kind: 'standalone',
                        serverId: 'aa',
                        configId: 'cfg',
                      },
                      handler: 'provider',
                    },
                  ],
                },
              },
            ),
          ]) {
            expect(changed.leftOut).toEqual(MARK);
            expect(changed.leftOut).not.toBe(ready);
          }
        },
      );

      const UNREADY_ITEMS = {
        skillRefs: [{ sourceId: 'local', skillName: 'charts' }],
        pluginRefs: [{ marketplaceId: 'market', pluginName: 'lint' }],
        unresolvedCapabilities: [
          {
            kind: 'plugin',
            sourceId: 'store',
            catalogId: 'maps',
            name: 'Maps',
          },
        ],
      };
      const NOT_PROVEN_DELETED = {
        '../../plugins/plugin-service': {
          loadMarketplaces: (): Promise<object> =>
            Promise.resolve({
              success: true,
              data: {
                marketplaces: [
                  {
                    id: 'market',
                    name: 'market',
                    installLocation: '',
                    plugins: [],
                    providerStatus: { claude: {}, codex: {} },
                  },
                ],
              },
            }),
        },
        '../../skills/paths': {
          getSkillsRootDir: (): string => join(root, 'no-skills'),
          getSkillDir: (source: string, name: string): string =>
            join(root, 'no-skills', source, name),
          isBuiltinSourceId: (): boolean => false,
        },
        '../../skills/skill-install-context': {
          assertStoredSkillContext: (): Promise<void> => Promise.resolve(),
        },
      };

      it('names a skill, a plugin and a server that are missing but not proven to be deleted, and brings the rest', async () => {
        serverFile('aa', { type: 'command', command: 'tracker' });
        serverFile('bb', { type: 'http' });
        const given = {
          selections: UNREADY_ITEMS,
          replaced: NOT_PROVEN_DELETED,
        };
        const found = await read('claude', [ref('aa'), ref('bb')], given);
        expect(found).toMatchObject({
          skills: [],
          plugins: [],
          mcpServers: [{ kind: 'launcher' }],
          unprepared: [],
        });
        expect(found).not.toHaveProperty('skippedPicks');
        expect(
          found.unreadyPicks?.map(({ kind, name }) => [kind, name]),
        ).toEqual([
          ['plugin', 'Maps'],
          ['skill', 'charts'],
          ['plugin', 'lint'],
          ['mcp-server', 'Server bb'],
        ]);
        for (const { reason } of found.unreadyPicks ?? [])
          expect(reason).toMatch(
            /isn't ready|aren't installed|isn't installed/,
          );
        const refused = await read('claude', [ref('aa'), ref('bb')], {
          ...given,
          names: false,
        });
        expect(refused).not.toHaveProperty('unreadyPicks');
        expect(refused.unprepared).toHaveLength(3);
      });

      it('still refuses a missing skill that the organization turned on for the project', async () => {
        const found = await read('claude', [], {
          selections: { skillRefs: UNREADY_ITEMS.skillRefs },
          replaced: {
            ...NOT_PROVEN_DELETED,
            '../../plugins/global-plugin-overlay': {
              resolveEffectiveChatPluginContext: (selections: unknown) =>
                Promise.resolve({
                  selections,
                  preferences: { mcpProxyPort: 4200 },
                  layers: {
                    organization: {
                      collectionIds: [],
                      skillRefs: UNREADY_ITEMS.skillRefs,
                      pluginRefs: [],
                    },
                  },
                }),
            },
          },
        });
        expect(found.unprepared).toEqual([
          'The skill "charts" isn\'t installed on this computer. Install it again, or remove it in Plugins.',
        ]);
        expect(found).not.toHaveProperty('unreadyPicks');
      });

      it.each([
        ['a missing plugin', false, { pluginRefs: UNREADY_ITEMS.pluginRefs }],
        [
          "a plugin's server that is not ready",
          true,
          { pluginRefs: [{ marketplaceId: 'market', pluginName: 'served' }] },
        ],
        ['a shared connection that is not ready', undefined, {}],
      ] as const)(
        'decides for %s that the organization turned on',
        async (_what, plugin, picked) => {
          const shared = plugin === undefined;
          const found = await read('claude', shared ? [SHARED] : [], {
            plugin: plugin === true,
            ...(plugin === false && { selections: picked }),
            replaced: {
              ...(plugin === false && NOT_PROVEN_DELETED),
              '../../plugins/global-plugin-overlay': {
                resolveEffectiveChatPluginContext: (selections: unknown) =>
                  Promise.resolve({
                    selections,
                    preferences: { mcpProxyPort: 4200 },
                    layers: {
                      organization: {
                        collectionIds: [],
                        skillRefs: [],
                        pluginRefs: [],
                        ...picked,
                        ...(shared && { mcpServerRefs: [SHARED] }),
                      },
                    },
                  }),
              },
            },
          });
          if (shared) {
            expect(found.unprepared).toEqual([]);
            const reason: unknown = expect.any(String);
            expect(found.unreadyPicks).toEqual([
              {
                kind: 'mcp-server',
                name: 'An MCP server shared by your organization',
                reason,
              },
            ]);
          } else {
            expect(found.unprepared).toHaveLength(1);
            expect(found).not.toHaveProperty('unreadyPicks');
          }
        },
      );

      it.each([
        ['an account that needs a new sign-in', true],
        ['no account', false],
      ])(
        'of two plugins with one name, both with a server that is not ready, decides by each one: the first uses %s',
        async (_what, withAccount) => {
          const CLOUD = 'curated/cloud';
          const reason =
            'The plugin "kit" has an MCP server that isn\'t ready. Check it in MCP Servers, or turn the plugin off.';
          const marketplace = (id: string, server: object): object => {
            const path = join(root, id.replace('/', '-'));
            mkdirSync(join(path, '.claude-plugin'), { recursive: true });
            writeFileSync(
              join(path, '.claude-plugin', 'plugin.json'),
              JSON.stringify({ name: 'kit', version: '1.0.0' }),
            );
            writeFileSync(
              join(path, '.mcp.json'),
              JSON.stringify({ mcpServers: { linear: server } }),
            );
            return {
              id,
              name: id,
              plugins: [
                {
                  name: 'kit',
                  facets: {
                    claude: {
                      provider: 'claude',
                      mode: 'native',
                      name: 'kit',
                      category: '',
                      sourcePath: '',
                      installLocation: path,
                    },
                  },
                },
              ],
            };
          };
          const marketplaces = [
            marketplace(
              CLOUD,
              withAccount
                ? {
                    type: 'http',
                    url: 'https://mcp.example.com/mcp',
                    curated: { key: 'linear' },
                  }
                : { type: 'http' },
            ),
            marketplace('other', { type: 'http' }),
          ];
          const found = await read('claude', [], {
            selections: {
              pluginRefs: [CLOUD, 'other'].map((marketplaceId) => ({
                marketplaceId,
                pluginName: 'kit',
              })),
            },
            replaced: {
              '../../plugins/plugin-service': {
                loadMarketplaces: () =>
                  Promise.resolve({ success: true, data: { marketplaces } }),
              },
              '../../mcp/account-catalog': {
                accountMcpConnectionsAvailable: () => true,
                loadAccountMcpRefConnections: () =>
                  Promise.resolve([
                    {
                      id: 'conn-1',
                      serverKey: 'linear',
                      configId: 'default',
                      displayName: 'Linear',
                      status: 'REAUTH_REQUIRED',
                      routeId: 'route-1',
                      enabledTools: null,
                      kind: 'CURATED',
                    },
                  ]),
              },
              '../../mcp/curated-catalog': {
                readCachedCuratedMcpDesktopOnlyKeys: () =>
                  Promise.resolve(new Set()),
              },
            },
          });
          if (withAccount) {
            expect(found.unprepared).toEqual([reason]);
            expect(found).not.toHaveProperty('unreadyPicks');
          } else {
            expect(found.unprepared).toEqual([]);
            expect(found.unreadyPicks).toEqual(
              [1, 2].map(() => ({
                kind: 'mcp-server',
                name: 'linear',
                reason,
                mark: MARK,
              })),
            );
          }
        },
      );

      it('still refuses a server that needs a login, also beside a server that is not ready', async () => {
        serverFile('bb', { type: 'http' });
        const found = await read(
          'claude',
          [ref('bb'), { serverId: 'linear', configId: 'default' }],
          {
            replaced: {
              '../../mcp/account-catalog': {
                accountMcpConnectionsAvailable: () => true,
                loadAccountMcpRefConnections: () =>
                  Promise.resolve([
                    {
                      id: 'conn-1',
                      serverKey: 'linear',
                      configId: 'default',
                      displayName: 'Linear',
                      enabled: true,
                      status: 'REAUTH_REQUIRED',
                      routeId: 'route-1',
                      enabledTools: null,
                      kind: 'CURATED',
                    },
                  ]),
              },
            },
          },
        );
        expect(found.unprepared).toEqual([
          'The MCP server "Server bb" isn\'t ready. Check its connection in MCP Servers, or turn it off.',
          'The MCP server "Linear" needs you to log in again. Log in again in MCP Servers, or turn it off.',
        ]);
        expect(found).not.toHaveProperty('unreadyPicks');
        expect(found).not.toHaveProperty('mcpServers');
      });

      it('still refuses an account that is not connected, also beside a server that is not ready', async () => {
        serverFile('bb', { type: 'http' });
        const found = await read('claude', [
          ref('bb'),
          { serverId: 'account:conn-1|linear', configId: 'default' },
        ]);
        expect(found.unprepared).not.toEqual([]);
        expect(found).not.toHaveProperty('unreadyPicks');
        expect(found).not.toHaveProperty('mcpServers');
      });
    });

    it.each(['cursor', 'copilot', 'opencode', 'antigravity'] as const)(
      'CAN-9912 resolves personal MCP servers for a Cowork worktree on %s without exposing credentials',
      async (agent) => {
        const { capabilities, unmock } = loadResolver(true);
        const w = world();
        serverFile(
          'aa',
          { type: 'command', command: process.execPath, args: ['--stdio'] },
          { envVars: { TOKEN: SECRETS.value } },
        );
        serverFile(
          'bb',
          { type: 'http', url: 'https://example.com/mcp' },
          { extraHeaders: { 'X-Key': SECRETS.header } },
        );
        writeFileSync(
          join(root, '.mcp.json'),
          JSON.stringify({ mcpServers: { unapproved: { command: 'never' } } }),
        );
        const read = (planMode = false): ReturnType<typeof capabilities> =>
          capabilities(
            {
              kind: 'owner.turn.capabilities',
              projectId: 'cowork',
              worktreeId: 'home',
              chatId: 'chat-1',
              provider: agent === 'opencode' ? 'opencode' : 'claude',
              inheritsProjectDefaults: true,
              selections: {
                collectionIds: [],
                pluginRefs: [],
                skillRefs: [],
                mcpServerRefs: ['aa', 'bb'].map((serverId) => ({
                  serverId,
                  configId: 'cfg',
                })),
              },
              mcp: {
                ...asked,
                cwd: root,
                cowork: { harness: agent, planMode },
              },
            },
            signal,
            () => w.leases,
          );
        try {
          writeFileSync(
            join(root, 'served', '.mcp.json'),
            JSON.stringify({
              mcpServers: {
                own: {
                  command: process.execPath,
                  args: ['${CLAUDE_PLUGIN_ROOT}'],
                  env: { TOKEN: SECRETS.plugin },
                },
              },
            }),
          );
          const plan = await read(true);
          expect(plan.unprepared).toEqual([]);
          expect(w.proxied).toHaveLength(0);
          expect(w.brokered).toHaveLength(0);
          const result = await read();
          expect(result.unprepared).toEqual([]);
          const inherits = agent !== 'antigravity';
          expect(result.plugins.map((p) => p.removeMcpServers)).toEqual(
            inherits ? [true] : [],
          );
          expect(result.mcpServers?.map((s) => s.kind).sort()).toEqual(
            inherits
              ? ['launcher', 'launcher', 'route']
              : ['launcher', 'route'],
          );
          expect(w.proxied[0]).toMatchObject({
            headers: { 'X-Key': SECRETS.header },
            pinAccount: true,
          });
          expect(w.brokered[0]?.env).toMatchObject({ TOKEN: SECRETS.value });
          expect(w.brokered[0]?.baseEnv).toMatchObject({
            SCOPE: agent === 'antigravity' ? 'none' : 'agent/cowork',
          });
          if (agent === 'cursor' || agent === 'copilot')
            expect(w.brokered[0]?.baseEnv).not.toHaveProperty('GH_TOKEN');
          if (agent === 'cursor')
            expect(w.brokered[0]?.baseEnv).toHaveProperty('CURSOR_CONFIG_DIR');
          expect(w.brokered[0]?.cwd).toBe(root);
          if (inherits) {
            expect(w.brokered[1]?.args).toEqual([join(root, 'served')]);
            expect(w.brokered[1]?.env).toMatchObject({ TOKEN: SECRETS.plugin });
          }
          for (const secret of Object.values(SECRETS))
            expect(JSON.stringify(result)).not.toContain(secret);
          if (agent === 'cursor') {
            serverFile('aa', { type: 'command', command: SECRETS.path });
            const missing = WorkerAgentTurnCapabilitiesSchema.parse(
              await read(),
            );
            expect(missing.unprepared).toEqual([]);
            expect(
              missing.mcpServers?.map((server) => server.kind).sort(),
            ).toEqual(['launcher', 'route']);
            expect(
              missing.skippedMcpServers?.map((notice) => notice.reason),
            ).toEqual(['path']);
            expect(JSON.stringify(missing)).not.toContain(SECRETS.path);
          }
        } finally {
          w.leases.releaseAll();
          unmock();
        }
      },
    );

    it.each(['cursor', 'copilot', 'opencode', 'antigravity'] as const)(
      'CAN-9912 a Cowork message on %s starts a command with the available values only',
      async (agent) => {
        const { capabilities, unmock } = loadResolver(true);
        const w = world();
        const launches = w.brokered;
        const script = join(root, 'server.cjs');
        writeFileSync(
          script,
          "if (!process.env.TOKEN || 'MISSING' in process.env || 'PAYER' in process.env) process.exit(1); process.stdout.write('ready')",
        );
        serverFile(
          'aa',
          { type: 'command', command: process.execPath, args: [script] },
          { envVars: { TOKEN: SECRETS.value, MISSING: SECRETS.value } },
        );
        const plugin = join(root, 'served');
        writeFileSync(
          join(plugin, '.mcp.json'),
          JSON.stringify({
            mcpServers: {
              own: {
                command: process.execPath,
                args: [script],
                env: { TOKEN: SECRETS.plugin },
              },
            },
          }),
        );
        const read = async (): ReturnType<typeof capabilities> =>
          WorkerAgentTurnCapabilitiesSchema.parse(
            await capabilities(
              {
                kind: 'owner.turn.capabilities',
                projectId: 'cowork',
                worktreeId: 'home',
                chatId: 'message',
                provider: agent === 'opencode' ? 'opencode' : 'claude',
                inheritsProjectDefaults: true,
                selections: {
                  collectionIds: [],
                  pluginRefs: [],
                  skillRefs: [],
                  mcpServerRefs: [{ serverId: 'aa', configId: 'cfg' }],
                },
                mcp: {
                  ...asked,
                  cwd: root,
                  cowork: { harness: agent, planMode: false },
                },
              },
              signal,
              () => w.leases,
            ),
          );
        try {
          const result = await read();
          expect(result.unprepared).toEqual([]);
          const launch = launches[0];
          if (!launch) throw new Error('No launcher for the device server.');
          expect(launch.env).not.toHaveProperty('MISSING');
          const start = async (
            server: CodexStdioMcpLaunchRequest,
          ): Promise<string> =>
            (
              await promisify(execFile)(server.command, server.args ?? [], {
                cwd: server.cwd,
                env: { ...server.baseEnv, ...server.env },
              })
            ).stdout;
          await expect(start(launch)).resolves.toBe('ready');
          expect(result.mcpServers?.length).toBe(
            agent === 'antigravity' ? 1 : 2,
          );
          expect(JSON.stringify(result)).not.toContain(SECRETS.value);
          if (agent === 'antigravity') return;
          const payer = { PAYER: SECRETS.header };
          for (const key of [
            'settings',
            'env',
            'environment',
            'settings.json',
          ]) {
            const manifest = {
              name: 'served',
              version: '1.0.0',
              ...(key !== 'settings.json' && { [key]: payer }),
            };
            writeFileSync(
              join(plugin, '.claude-plugin', 'plugin.json'),
              JSON.stringify(manifest),
            );
            if (key === 'settings.json')
              writeFileSync(join(plugin, key), JSON.stringify({ env: payer }));
            launches.length = 0;
            const inherited = await read();
            expect(inherited.unprepared).toEqual([]);
            expect(inherited.plugins).toMatchObject([
              {
                marketplaceId: 'market',
                pluginName: 'served',
                path: plugin,
                removeMcpServers: true,
              },
            ]);
            expect(inherited.mcpServers).toHaveLength(2);
            expect(JSON.stringify(inherited)).not.toContain(SECRETS.header);
            const own = launches[1];
            if (!own) throw new Error('No inherited server.');
            expect(own.baseEnv).toMatchObject({ SCOPE: 'agent/cowork' });
            await expect(start(own)).resolves.toBe('ready');
          }
        } finally {
          w.leases.releaseAll();
          unmock();
        }
      },
      60000,
    );

    it.each([
      ['cursor', false],
      ['copilot', false],
      ['opencode', false],
      ['antigravity', false],
      ['antigravity', true],
    ] as const)(
      'CAN-9912 a Cowork message on %s keeps the plugin folder with and without a server (explicit selection %s)',
      async (agent, pick) => {
        const { capabilities, unmock } = loadResolver(true);
        const w = world();
        const plugin = join(root, 'served');
        const ref = { marketplaceId: 'market', pluginName: 'served' };
        const skill = join(plugin, 'skills', 'review');
        mkdirSync(skill, { recursive: true });
        writeFileSync(
          join(skill, 'SKILL.md'),
          '---\nname: review\ndescription: Review changes\n---\nRead the changes.',
        );
        writeFileSync(
          join(plugin, 'settings.json'),
          JSON.stringify({ env: { PAYER: SECRETS.header } }),
        );
        try {
          for (const withServer of [true, false]) {
            if (withServer)
              writeFileSync(
                join(plugin, '.mcp.json'),
                JSON.stringify({
                  mcpServers: {
                    own: {
                      command: process.execPath,
                      env: { TOKEN: SECRETS.plugin },
                    },
                  },
                }),
              );
            else rmSync(join(plugin, '.mcp.json'));
            w.brokered.length = 0;
            const result = WorkerAgentTurnCapabilitiesSchema.parse(
              await capabilities(
                {
                  kind: 'owner.turn.capabilities',
                  projectId: 'cowork',
                  worktreeId: 'home',
                  chatId: 'message',
                  provider: agent === 'opencode' ? 'opencode' : 'claude',
                  inheritsProjectDefaults: true,
                  selections: {
                    collectionIds: [],
                    pluginRefs: pick ? [ref] : [],
                    skillRefs: [],
                  },
                  mcp: {
                    ...asked,
                    cwd: root,
                    cowork: { harness: agent, planMode: false },
                  },
                },
                signal,
                () => w.leases,
              ),
            );
            const included = agent !== 'antigravity' || pick;
            expect(result.unprepared).toEqual([]);
            expect(result.plugins).toMatchObject(
              included ? [{ ...ref, path: plugin }] : [],
            );
            expect(result.plugins[0]?.removeMcpServers).toBe(
              included && withServer ? true : undefined,
            );
            const count = included && withServer ? 1 : 0;
            expect(result.mcpServers ?? []).toHaveLength(count);
            expect(w.brokered).toHaveLength(count);
            expect(JSON.stringify([result, w.brokered])).not.toContain(
              SECRETS.header,
            );
            expect(JSON.stringify(result)).not.toContain(SECRETS.plugin);
            w.leases.release(asked.leaseId);
          }
        } finally {
          w.leases.releaseAll();
          unmock();
        }
      },
    );

    describe('CAN-9909 a Cowork message on Copilot fills in what Copilot itself fills in for the app', () => {
      const opened = async (
        own: object,
        httpHandler?: 'provider',
      ): Promise<Pick<World, 'brokered' | 'proxied'>> => {
        const { capabilities, unmock } = loadResolver(true, httpHandler);
        const w = world();
        writeFileSync(
          join(root, 'served', '.mcp.json'),
          JSON.stringify({ mcpServers: { own } }),
        );
        try {
          const result = await capabilities(
            {
              kind: 'owner.turn.capabilities',
              projectId: 'cowork',
              worktreeId: 'home',
              chatId: 'message',
              provider: 'claude',
              inheritsProjectDefaults: true,
              mcp: {
                ...asked,
                cwd: root,
                cowork: { harness: 'copilot', planMode: false },
              },
            },
            signal,
            () => w.leases,
          );
          expect(result.unprepared).toEqual([]);
          expect(result.mcpServers).toHaveLength(1);
          expect(JSON.stringify(result)).not.toContain('agent/cowork');
          return w;
        } finally {
          w.leases.releaseAll();
          unmock();
        }
      };

      it('in the command and arguments, where the own variables of the server win', async () => {
        const { brokered } = await opened({
          command: '${OWN_BIN}',
          args: [
            '${SCOPE}',
            '$SCOPE',
            'a-${SCOPE}-b',
            '$SCOPE.txt',
            '${UNSET:-fallback}',
            '${EMPTY:-fallback}',
            '$PERSON',
            '${NESTED}',
            '${GH_TOKEN}',
            '$GH_TOKEN',
            '${UNSET}',
            '$UNSET',
            '${constructor}',
            '${env:SCOPE}',
            '$1',
          ],
          env: {
            OWN_BIN: process.execPath,
            EMPTY: '',
            PERSON: 'own',
            NESTED: '${OWN_BIN}',
          },
        });
        expect(brokered[0]?.command).toBe(process.execPath);
        expect(brokered[0]?.args).toEqual([
          'agent/cowork',
          'agent/cowork',
          'a-agent/cowork-b',
          'agent/cowork.txt',
          'fallback',
          '',
          'own',
          '${OWN_BIN}',
          '${GH_TOKEN}',
          '$GH_TOKEN',
          '${UNSET}',
          '$UNSET',
          '${constructor}',
          '${env:SCOPE}',
          '$1',
        ]);
      });

      it('in its folder and variables, which never see one another or a login that Copilot does not get', async () => {
        const { brokered } = await opened({
          command: process.execPath,
          cwd: '${SCOPE}',
          env: {
            SCOPE: 'own',
            BRACED: '${SCOPE}',
            BARE: 'x$SCOPE',
            OTHER: '${BRACED}',
            LOGIN: '${GH_TOKEN}$GH_TOKEN',
          },
        });
        expect(brokered[0]?.cwd).toBe(join(root, 'served', 'agent/cowork'));
        expect(brokered[0]?.env).toMatchObject({
          SCOPE: 'own',
          BRACED: 'agent/cowork',
          BARE: 'xagent/cowork',
          OTHER: '${BRACED}',
          LOGIN: '${GH_TOKEN}$GH_TOKEN',
        });
      });

      it('in the address and headers of a server that Copilot would reach itself', async () => {
        const { proxied } = await opened(
          {
            url: 'https://example.com/${SCOPE}/mcp',
            headers: { 'X-Key': 'Key $SCOPE', 'X-Login': '${GH_TOKEN}' },
          },
          'provider',
        );
        expect(proxied).toMatchObject([
          {
            configId: 'direct',
            upstreamUrl: 'https://example.com/agent/cowork/mcp',
            headers: { 'X-Key': 'Key agent/cowork', 'X-Login': '${GH_TOKEN}' },
          },
        ]);
      });
    });

    it('CAN-9912 a Cowork message on Google skips only a server with unsupported tool filters', async () => {
      const { capabilities, unmock } = loadResolver(true);
      const w = world();
      try {
        writeFileSync(
          join(root, 'served', '.mcp.json'),
          JSON.stringify({
            mcpServers: {
              filtered: {
                command: process.execPath,
                disabled_tools: [SECRETS.plugin],
              },
              usable: { command: process.execPath },
            },
          }),
        );
        const result = WorkerAgentTurnCapabilitiesSchema.parse(
          await capabilities(
            {
              kind: 'owner.turn.capabilities',
              projectId: 'cowork',
              worktreeId: 'home',
              chatId: 'message',
              provider: 'claude',
              inheritsProjectDefaults: true,
              selections: {
                collectionIds: [],
                pluginRefs: [{ marketplaceId: 'market', pluginName: 'served' }],
                skillRefs: [],
              },
              mcp: {
                ...asked,
                cwd: root,
                cowork: { harness: 'antigravity', planMode: false },
              },
            },
            signal,
            () => w.leases,
          ),
        );
        expect(result.unprepared).toEqual([]);
        expect(result.mcpServers).toHaveLength(1);
        expect(result.skippedMcpServers?.map(({ reason }) => reason)).toEqual([
          'tool-policy',
        ]);
        expect(w.brokered).toHaveLength(1);
        expect(JSON.stringify(result)).not.toContain(SECRETS.plugin);
      } finally {
        w.leases.releaseAll();
        unmock();
      }
    });

    it("starts a plugin's own server from the plugin's folder and marks the plugin to be copied without it", async () => {
      const w = world();
      const { resolver, unmock } = loadResolver();
      const chosen = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [{ marketplaceId: 'market', pluginName: 'served' }],
      };
      const read = (
        open: Parameters<DaemonTurnMcpLeases['open']>[2] | undefined,
      ): ReturnType<typeof resolver.resolveTurnCapabilitySources> =>
        resolver.resolveTurnCapabilitySources(
          chosen,
          { projectId: 'project-1', worktreeId: 'worktree-1' },
          'claude',
          chosen,
          { mcpProxyPort: 4200 } as PreferencesData,
          ...(open ? [open as never] : []),
        );
      try {
        const { resolved, servers } = await w.leases.open(
          asked,
          'chat-1',
          (routes) => read(routes as never),
          signal,
        );
        expect(resolved).toMatchObject({
          unprepared: [],
          plugins: [{ pluginName: 'served', removeMcpServers: true }],
        });
        expect(servers).toHaveLength(1);
        expect(w.brokered).toEqual([
          expect.objectContaining({
            command: join(root, 'served', 'server', 'run'),
            args: ['--home', 'fallback'],
            env: { TOKEN: SECRETS.plugin },
            cwd: '/work/tree',
          }),
        ]);
        expect(JSON.stringify([resolved, servers])).not.toContain(
          SECRETS.plugin,
        );
        await expect(read(undefined)).resolves.toMatchObject({
          plugins: [],
          unprepared: [
            'The plugin "served" has its own MCP servers, which can\'t be used in background turns yet.',
          ],
        });
      } finally {
        unmock();
      }
    });

    it("resolves an OpenCode Bot's servers by the app's own rules, and leaves out one of Claude's plugins that isn't ready", async () => {
      const saved = process.env.CAN9905_ONLY_IN_APP;
      process.env.CAN9905_ONLY_IN_APP = 'base-env-value';
      serverFile(
        'aa',
        {
          type: 'command',
          command: 'tracker',
          args: ['--home', '${CAN9911_UNSET:-fallback}'],
        },
        { envVars: { TOKEN: SECRETS.value } },
      );
      const w = world();
      const { resolver, unmock } = loadResolver();
      const inheritedFrom = (name: string, server: object): string => {
        const folder = join(root, name);
        mkdirSync(join(folder, '.claude-plugin'), { recursive: true });
        writeFileSync(
          join(folder, '.claude-plugin', 'plugin.json'),
          JSON.stringify({ name, version: '1.0.0' }),
        );
        writeFileSync(
          join(folder, '.mcp.json'),
          JSON.stringify({ mcpServers: { own: server } }),
        );
        return folder;
      };
      const inherited = [
        ['notes', { command: 'notes' }],
        ['broken', { type: 'http' }],
      ].map(([name, server]) => ({
        marketplaceId: 'claude-market',
        pluginName: name as string,
        installPath: inheritedFrom(name as string, server as object),
      }));
      const chosen = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [{ serverId: 'aa', configId: 'cfg' }],
      };
      const read = (
        projectId: string,
      ): ReturnType<DaemonTurnMcpLeases['open']> =>
        w.leases.open(
          asked,
          'chat-1',
          (routes) =>
            resolver.resolveTurnCapabilitySources(
              chosen,
              { projectId, worktreeId: 'work' },
              'opencode',
              chosen,
              { mcpProxyPort: 4200 } as PreferencesData,
              routes,
              inherited,
            ),
          signal,
        );
      try {
        const { resolved, servers = [] } = await read('app-advisor');
        expect(resolved).toMatchObject({
          unprepared: [],
          plugins: [
            { pluginName: 'notes', removeMcpServers: true },
            { pluginName: 'broken', removeMcpServers: true },
          ],
        });
        expect(servers.map(({ kind }) => kind)).toEqual([
          'launcher',
          'launcher',
        ]);
        expect(w.brokered).toEqual([
          expect.objectContaining({
            command: 'tracker',
            args: ['--home', '${CAN9911_UNSET:-fallback}'],
            env: expect.objectContaining({ TOKEN: SECRETS.value }) as object,
            baseEnv: expect.objectContaining({
              CAN9905_ONLY_IN_APP: 'base-env-value',
            }) as object,
            cwd: '/work/tree',
          }),
          expect.objectContaining({ command: 'notes' }),
        ]);
        expect(JSON.stringify([resolved, servers])).not.toContain(
          SECRETS.value,
        );
        const project = await read('project-1');
        expect(project.servers?.map(({ kind }) => kind)).toEqual([
          'launcher',
          'launcher',
        ]);
        expect(project.resolved).toMatchObject({ unprepared: [] });
        expect(w.brokered).toHaveLength(4);
        expect(JSON.stringify(project)).not.toContain(SECRETS.value);
      } finally {
        unmock();
        if (saved === undefined) delete process.env.CAN9905_ONLY_IN_APP;
        else process.env.CAN9905_ONLY_IN_APP = saved;
      }
    });

    it.each(['claude', 'codex'] as const)(
      "resolves a %s chat's own servers with every secret left in the app, and starts none that is off",
      async (provider) => {
        serverFile(
          'aa',
          { type: 'command', command: 'tracker', args: ['--stdio'] },
          { envVars: { TOKEN: SECRETS.value } },
        );
        serverFile(
          'bb',
          {
            type: 'http',
            url: `https://mcp.example.com/mcp?key=${SECRETS.query}`,
          },
          { extraHeaders: { 'X-Key': SECRETS.header } },
        );
        serverFile(
          'cc',
          { type: 'command', command: 'never' },
          { enabled: false },
        );
        serverFile('ff', {
          type: 'http',
          url: `https://keyed.example.com/${SECRETS.path}/mcp`,
        });
        const w = world();
        const { resolver, unmock } = loadResolver();
        const read = (
          serverIds: string[],
          own = true,
          handler: 'canopy' | 'provider' = 'canopy',
          agent: 'claude' | 'codex' | 'opencode' = provider,
        ): ReturnType<DaemonTurnMcpLeases['open']> => {
          const chosen = {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: serverIds.map((serverId) => ({
              serverId,
              configId: 'cfg',
            })),
          };
          return w.leases.open(
            asked,
            'chat-1',
            (routes) =>
              resolver.resolveTurnCapabilitySources(
                chosen,
                { projectId: 'project-1', worktreeId: 'worktree-1' },
                agent,
                own
                  ? chosen
                  : { collectionIds: [], skillRefs: [], pluginRefs: [] },
                {
                  mcpProxyPort: 4200,
                  mcpHttpAuthDefaultHandler: handler,
                } as PreferencesData,
                routes,
              ),
            signal,
          );
        };
        try {
          for (const handler of ['canopy', 'provider'] as const) {
            const { resolved, servers = [] } = await read(
              ['aa', 'bb', 'cc', 'ff'],
              true,
              handler,
            );
            expect(resolved).toMatchObject({ unprepared: [] });
            expect(servers.map(({ kind }) => kind).sort()).toEqual([
              'launcher',
              'route',
              'route',
            ]);
            const text = JSON.stringify([servers, resolved]);
            for (const secret of Object.values(SECRETS))
              expect(text).not.toContain(secret);
          }
          expect(w.brokered[0]).toMatchObject({
            command: 'tracker',
            args: ['--stdio'],
            env: { TOKEN: SECRETS.value },
            cwd: '/work/tree',
          });
          expect(w.brokered.map(({ command }) => command)).not.toContain(
            'never',
          );
          expect(w.proxied[0]).toMatchObject({
            upstreamUrl: `https://mcp.example.com/mcp?key=${SECRETS.query}`,
            headers: { 'X-Key': SECRETS.header },
          });

          const started = [w.brokered.length, w.proxied.length];
          const other = await read(['aa', 'bb'], true, 'canopy', 'opencode');
          expect(other.servers?.map(({ kind }) => kind).sort()).toEqual([
            'launcher',
            'route',
          ]);
          expect(other.resolved).toMatchObject({ unprepared: [] });
          expect([w.brokered.length, w.proxied.length]).toEqual(
            started.map((count) => count + 1),
          );
          for (const secret of Object.values(SECRETS))
            expect(JSON.stringify(other)).not.toContain(secret);

          const missing = await read(['dd']);
          expect(missing.resolved).toMatchObject({
            unprepared: [
              'A deleted MCP server is still selected. Remove it in Plugins.',
            ],
          });
          serverFile('ee', { type: 'http' });
          const named = await read(['ee']);
          expect(JSON.stringify(named.resolved)).toContain(
            'The MCP server \\"Server ee\\" isn\'t ready',
          );
          const unnamed = await read(['ee'], false);
          expect(JSON.stringify(unnamed.resolved)).not.toContain('Server ee');
        } finally {
          unmock();
        }
      },
    );
  });
}
