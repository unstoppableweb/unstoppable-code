/**
 * CAN-9909 golden suite: Electron main's `worker.agent.provider.list` route
 * to core-daemon's provider registry. Main reads its host facts in process,
 * publishes them for the call's scope and probe mode, and answers the
 * registry's list; the real daemon registry module answers here. A daemon
 * that does not serve the list answers in process, and an outage answers
 * main's own list. `model-registry:get` (async) reaches
 * worker.agent.provider.list through this route on darwin, linux and win32:
 * its snapshot is the one main's host built under the daemon's list, and an
 * outage keeps the host's whole catalog.
 */
import type { createCanopyDispatcher as CreateCanopyDispatcherFn } from '@canopy/core-runtime';
import type { createWorkerAgentProviderHandlers as CreateProviderHandlersFn } from '@canopy/core-runtime/node/agent/providers';
import type { ModelRegistrySnapshot } from '@canopy/desktop-shared/types';
import type { CanopyOperationError as CanopyOperationErrorType } from '@canopy/core-runtime/runtime/errors';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
  WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS,
  WorkerAgentProviderFactsSchema,
  type CanopyCallerDescriptor,
  type WorkerAgentProviderListParams,
  type WorkerAgentProviderListResult,
} from '@canopy/protocol/canopy-core';
import type * as ProviderListRouteModule from '../../agent-providers/daemon-provider-list-route';
import type * as ProviderRegistryModule from '../../../../../core-daemon/src/agent-provider-registry';
import type * as DesktopProviderHostModule from '../../agent-providers/desktop-provider-host';
import type * as ModelRegistryProjectionModule from '../../agent-providers/model-registry-projection';

const CHECKED_AT = '2026-12-20T10:00:00.000Z';

/** The registry module's two operations, as the dispatcher serves them. */
interface RegistryDispatcher {
  query(
    name: 'worker.agent.provider.list',
    params: unknown,
    options: { readonly caller: CanopyCallerDescriptor },
  ): Promise<unknown>;
  instruction(
    name: 'worker.agent.provider.facts.publish',
    params: unknown,
    options: { readonly caller: CanopyCallerDescriptor },
  ): Promise<unknown>;
}

function localList(
  params: WorkerAgentProviderListParams,
): WorkerAgentProviderListResult {
  return {
    authorityId: 'local-desktop',
    targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
    probed: params.probe,
    providers: [
      {
        providerId: 'claude',
        name: 'Claude',
        authState: 'ready',
        checkedAt: CHECKED_AT,
        models: [
          {
            modelId: 'claude-opus',
            name: 'Opus',
            contextWindow: 200_000,
            outputLimit: null,
            billingSources: ['provider_account', 'ai_credits'],
            gatewayOrigin: 'hosted',
            thinkingLevels: ['low', 'high'],
            blockedByOrganization: params.scope.workspaceId === 'blocked',
          },
        ],
        usageLimit: {
          authState: 'authenticated',
          lastUpdatedAt: CHECKED_AT,
          error: null,
          windows: [{ id: 'five_hour', label: '5 hours', usedPercent: 40 }],
          accountProxy: null,
        },
      },
      {
        providerId: 'codex',
        name: 'Codex',
        authState: 'missing',
        checkedAt: CHECKED_AT,
        models: [],
        usageLimit: null,
      },
    ],
  };
}

type Call = 'publish' | 'list';

/** The registry snapshot main's host builds: one model per local provider. */
function hostSnapshot(): ModelRegistrySnapshot {
  return {
    claude: [{ id: 'claude-opus', label: 'Opus' }],
    codex: [{ id: 'gpt-codex', label: 'Codex' }],
    ollama: [{ id: 'ollama:llama3', rawModelId: 'llama3', label: 'Llama 3' }],
    aliases: {},
  };
}

const IPC_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'renderer:main',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};

export function registerProviderListDaemonRouteSuite(): void {
  describe('worker.agent.provider.list through core-daemon provider registry (CAN-9909)', () => {
    let route: typeof ProviderListRouteModule;
    let registry: typeof ProviderRegistryModule;
    let createCanopyDispatcher: typeof CreateCanopyDispatcherFn;
    let CanopyOperationError: typeof CanopyOperationErrorType;
    let createWorkerAgentProviderHandlers: typeof CreateProviderHandlersFn;
    let providerHost: typeof DesktopProviderHostModule;
    let projection: typeof ModelRegistryProjectionModule;
    let mockPlatform: string | null;

    beforeEach(async () => {
      jest.resetModules();
      mockPlatform = 'darwin';
      jest.doMock('../../canopy-runtime/daemon-read-route-guard', () => ({
        resolveReadRoutePlatform: (): string | null => mockPlatform,
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonConnections: (): never => {
          throw new Error('The route opened a daemon session.');
        },
        getElectronDaemonFilesContext: (): never => {
          throw new Error('The route read the daemon files context.');
        },
        isAdmittedAnotherBuildDaemon: (): boolean => false,
        onElectronDaemonLeaseActive: (): (() => void) => (): void => {},
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-owner', () => ({
        getDaemonOwnerSession: (): Promise<void> => Promise.resolve(),
      }));
      jest.doMock('../../lib/main-process-logging', () => ({
        logMainProcessWarn: (): void => {},
      }));
      jest.doMock('../../lib/model-policy-state', () => ({
        isModelBlockedByCurrentPolicy: (): boolean => false,
      }));
      ({ createCanopyDispatcher } = await import('@canopy/core-runtime'));
      ({ createWorkerAgentProviderHandlers } =
        await import('@canopy/core-runtime/node/agent/providers'));
      providerHost =
        await import('../../agent-providers/desktop-provider-host');
      projection =
        await import('../../agent-providers/model-registry-projection');
      ({ CanopyOperationError } =
        await import('@canopy/core-runtime/runtime/errors'));
      route = await import('../../agent-providers/daemon-provider-list-route');
      registry =
        await import('../../../../../core-daemon/src/agent-provider-registry');
    });

    afterEach(() => {
      // resetModules keeps doMock factories: drop the partial mocks so later
      // suites in the runner load the real modules.
      jest.dontMock('../../lib/main-process-logging');
      jest.dontMock('../../lib/model-policy-state');
      jest.resetModules();
    });

    /** Sessions whose calls reach a real daemon provider registry. */
    function daemonSessions(
      options: {
        readonly platformSupport?: () => readonly (
          | 'claude'
          | 'codex'
          | 'ollama'
        )[];
        readonly refuse?: (call: Call, attempt: number) => Error | undefined;
      } = {},
    ): {
      readonly sessions: Parameters<
        typeof route.createProviderListDaemonRoute
      >[0]['sessions'];
      readonly calls: Call[];
      readonly published: unknown[];
      restart(): void;
    } {
      const peer: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:provider-list',
        authorityId: 'daemon-authority',
        interfaceKind: 'desktop',
        grants: [
          WORKER_AGENT_GRANTS.read,
          WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
        ],
      };
      const build = (): RegistryDispatcher => {
        const module = registry.createDaemonAgentProviderRegistryModule({
          authorityId: 'daemon-authority',
          os: 'darwin',
          arch: 'arm64',
          ...(options.platformSupport
            ? { platformSupport: options.platformSupport }
            : {}),
        });
        return createCanopyDispatcher({
          profile: 'worker',
          definitions: module.definitions,
          handlers: module.handlers,
        });
      };
      let dispatcher = build();
      const calls: Call[] = [];
      const published: unknown[] = [];
      const client = {
        // The route sends only the list query and the facts publish.
        query: (_name: string, params: unknown): Promise<unknown> =>
          dispatcher.query('worker.agent.provider.list', params, {
            caller: peer,
          }),
        instruction: (_name: string, params: unknown): Promise<unknown> => {
          published.push(params);
          return dispatcher.instruction(
            'worker.agent.provider.facts.publish',
            params,
            { caller: peer },
          );
        },
      };
      const sessions = {
        run: <T>(
          operation: string,
          call: (
            session: never,
            callOptions: {
              readonly metadata: { readonly deadlineAt: string };
              readonly signal: AbortSignal;
            },
          ) => Promise<T>,
        ): Promise<T> => {
          const kind: Call =
            operation === 'worker.agent.provider.list' ? 'list' : 'publish';
          calls.push(kind);
          const refusal = options.refuse?.(
            kind,
            calls.filter((entry) => entry === kind).length,
          );
          if (refusal) return Promise.reject(refusal);
          return call(client as never, {
            metadata: {
              deadlineAt: new Date(Date.now() + 5_000).toISOString(),
            },
            signal: new AbortController().signal,
          });
        },
      };
      return {
        sessions,
        calls,
        published,
        restart: (): void => {
          dispatcher = build();
        },
      };
    }

    it('publishes main facts for the call scope and probe mode and answers the daemon registry list', async () => {
      const daemon = daemonSessions();
      const subject = route.createProviderListDaemonRoute({
        sessions: daemon.sessions,
      });
      const params: WorkerAgentProviderListParams = {
        scope: { workspaceId: 'blocked', chatId: 'chat-1' },
        probe: true,
      };
      const inProcess = jest.fn(() => Promise.resolve(localList(params)));
      const result = await subject.list(params, inProcess);
      expect(inProcess).toHaveBeenCalledTimes(1);
      expect(daemon.calls).toEqual(['publish', 'list']);
      const local = localList(params);
      expect(result).toEqual({
        ...local,
        authorityId: 'daemon-authority',
      });
      expect(result.providers[0]?.models[0]?.blockedByOrganization).toBe(true);
      const [publish] = daemon.published;
      expect(publish).toMatchObject({ revision: 1 });
      expect(
        WorkerAgentProviderFactsSchema.parse(
          (publish as { facts: unknown }).facts,
        ),
      ).toEqual({
        scope: { workspaceId: 'blocked', chatId: 'chat-1' },
        probe: true,
        checkedAt: CHECKED_AT,
        providers: local.providers.map(
          ({ providerId, authState, models, usageLimit }) => ({
            providerId,
            authState,
            models,
            usageLimit,
          }),
        ),
      });
    });

    it('answers the daemon registry platform filter, not main list', async () => {
      const daemon = daemonSessions({ platformSupport: () => ['codex'] });
      const subject = route.createProviderListDaemonRoute({
        sessions: daemon.sessions,
      });
      const params = { scope: {}, probe: false };
      const result = await subject.list(params, () =>
        Promise.resolve(localList(params)),
      );
      expect(result.providers.map((provider) => provider.providerId)).toEqual([
        'codex',
      ]);
    });

    it('republishes once when the daemon lost its facts between the publish and the read', async () => {
      const daemon = daemonSessions();
      const subject = route.createProviderListDaemonRoute({
        sessions: {
          run: (operation, call) => {
            // The daemon restarts right after the first publish.
            if (
              operation === 'worker.agent.provider.list' &&
              daemon.calls.filter((entry) => entry === 'list').length === 0
            )
              daemon.restart();
            return daemon.sessions.run(operation, call);
          },
        },
      });
      const params = { scope: {}, probe: false };
      const result = await subject.list(params, () =>
        Promise.resolve(localList(params)),
      );
      expect(daemon.calls).toEqual(['publish', 'list', 'publish', 'list']);
      expect(result.providers).toHaveLength(2);
    });

    it('answers main list when the facts are absent again after the republish', async () => {
      const daemon = daemonSessions();
      const subject = route.createProviderListDaemonRoute({
        sessions: {
          run: (operation, call) => {
            // The daemon restarts after every publish, so each read misses.
            if (operation === 'worker.agent.provider.list') daemon.restart();
            return daemon.sessions.run(operation, call);
          },
        },
      });
      const params = { scope: { workspaceId: 'ws-1' }, probe: false };
      await expect(
        subject.list(params, () => Promise.resolve(localList(params))),
      ).resolves.toEqual(localList(params));
      expect(daemon.calls).toEqual(['publish', 'list', 'publish', 'list']);
    });

    it('notes an unreachable daemon on the provider_list health consumer and a latched one not again', async () => {
      const notes: string[] = [];
      const sessions = (
        latched: boolean,
      ): ReturnType<typeof route.createProviderListRouteSessions> =>
        route.createProviderListRouteSessions({
          selected: () => true,
          connections: (): never => {
            throw new Error('The route opened a daemon connection.');
          },
          // The host context fails before any connection: unreachable.
          filesContext: () => Promise.reject(new Error('Host is down.')),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => latched,
            enableConsumer: () => undefined,
            noteFallback: (reason) => {
              notes.push(reason);
            },
          },
          onLeaseActive: () => (): void => undefined,
          adoptOwner: () => Promise.resolve(),
          isAnotherBuild: () => false,
        });
      const params = { scope: {}, probe: false };
      await expect(
        route
          .createProviderListDaemonRoute({ sessions: sessions(false) })
          .list(params, () => Promise.resolve(localList(params))),
      ).resolves.toEqual(localList(params));
      expect(notes).toEqual(['host_unavailable']);
      await expect(
        route
          .createProviderListDaemonRoute({ sessions: sessions(true) })
          .list(params, () => Promise.resolve(localList(params))),
      ).resolves.toEqual(localList(params));
      expect(notes).toEqual(['host_unavailable']);
    });

    it('answers in process when the daemon does not serve the list or the selection', async () => {
      const notServed = new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          "The background service doesn't serve the agent provider list.",
        retry: { kind: 'never' },
      });
      for (const refuse of [
        (call: Call): Error | undefined =>
          call === 'publish' ? notServed : undefined,
        (call: Call): Error | undefined =>
          call === 'list' ? notServed : undefined,
      ]) {
        const daemon = daemonSessions({ refuse });
        const subject = route.createProviderListDaemonRoute({
          sessions: daemon.sessions,
        });
        const params = { scope: {}, probe: false };
        await expect(
          subject.list(params, () => Promise.resolve(localList(params))),
        ).resolves.toEqual(localList(params));
      }
      // Another authority's selection is the daemon's to refuse.
      const daemon = daemonSessions();
      const subject = route.createProviderListDaemonRoute({
        sessions: daemon.sessions,
      });
      const params = { scope: { authorityId: 'local-desktop' }, probe: false };
      await expect(
        subject.list(params, () => Promise.resolve(localList(params))),
      ).resolves.toEqual(localList(params));
    });

    it('answers main list, best effort, when the daemon is out', async () => {
      const outage = route.createProviderListUnavailableError();
      for (const failing of ['publish', 'list'] as const) {
        const daemon = daemonSessions({
          refuse: (call) => (call === failing ? outage : undefined),
        });
        const subject = route.createProviderListDaemonRoute({
          sessions: daemon.sessions,
        });
        const params = { scope: {}, probe: false };
        await expect(
          subject.list(params, () => Promise.resolve(localList(params))),
        ).resolves.toEqual(localList(params));
      }
    });

    it('keeps other daemon refusals typed', async () => {
      const denied = new CanopyOperationError({
        kind: 'permission_denied',
        message: 'The caller lacks the provider facts publish grant.',
        retry: { kind: 'never' },
      });
      const daemon = daemonSessions({
        refuse: (call) => (call === 'publish' ? denied : undefined),
      });
      const subject = route.createProviderListDaemonRoute({
        sessions: daemon.sessions,
      });
      const params = { scope: {}, probe: false };
      await expect(
        subject.list(params, () => Promise.resolve(localList(params))),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    });

    /**
     * `model-registry:get`'s projection over main's real desktop host, with
     * worker.agent.provider.list served by this route.
     */
    function modelRegistryThroughRoute(
      sessions: Parameters<
        typeof route.createProviderListDaemonRoute
      >[0]['sessions'],
    ): Promise<ModelRegistrySnapshot> {
      const host = providerHost.createDesktopProviderHost({
        buildRegistry: hostSnapshot,
        supported: () => ({
          claude: true,
          codex: true,
          ollama: true,
          antigravity: false,
          cursor: false,
          copilot: false,
          opencode: false,
        }),
        platformSupported: () => ({
          claude: true,
          codex: true,
          ollama: true,
          antigravity: false,
          cursor: false,
          copilot: false,
          opencode: false,
        }),
        readAuthState: () => Promise.resolve('ready'),
        readUsage: () =>
          Promise.resolve({ updatedAt: CHECKED_AT, providers: [] }),
        resolveOwner: () => Promise.resolve(undefined),
        refreshPolicy: () => Promise.resolve(),
        isBlocked: () => false,
        now: () => new Date(CHECKED_AT),
      });
      const inProcess =
        createWorkerAgentProviderHandlers(host).queries[
          'worker.agent.provider.list'
        ];
      const subject = route.createProviderListDaemonRoute({ sessions });
      // The typed maps keep the list's result type on `query()`.
      const dispatcher = createCanopyDispatcher({
        profile: 'worker',
        definitions: {
          queries: {
            'worker.agent.provider.list':
              WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS[
                'worker.agent.provider.list'
              ],
          },
          instructions: {},
          streams: {},
        },
        handlers: {
          queries: {
            'worker.agent.provider.list': (params, context) =>
              subject.list(params, () =>
                Promise.resolve(inProcess(params, context)),
              ),
          },
          instructions: {},
          streams: {},
        },
      });
      return projection.getModelRegistryThroughWorker(dispatcher, IPC_CALLER);
    }

    it('model-registry:get keeps the host catalog when the daemon is out', async () => {
      const outage = route.createProviderListUnavailableError();
      for (const failing of ['publish', 'list'] as const) {
        const daemon = daemonSessions({
          refuse: (call) => (call === failing ? outage : undefined),
        });
        await expect(
          modelRegistryThroughRoute(daemon.sessions),
        ).resolves.toEqual(hostSnapshot());
      }
    });

    it('model-registry:get projects the host snapshot under the daemon registry list', async () => {
      // The daemon's platform support withholds Ollama, which main lists.
      const daemon = daemonSessions({
        platformSupport: () => ['claude', 'codex'],
      });
      await expect(modelRegistryThroughRoute(daemon.sessions)).resolves.toEqual(
        { ...hostSnapshot(), ollama: [] },
      );
      expect(daemon.calls).toEqual(['publish', 'list']);
      // A daemon list that keeps every provider leaves the snapshot whole.
      await expect(
        modelRegistryThroughRoute(daemonSessions().sessions),
      ).resolves.toEqual(hostSnapshot());
    });

    it('keeps reading when a concurrent call already published newer facts for the scope', async () => {
      const daemon = daemonSessions();
      const publisherId = '5d0b9f68-4c3e-4f5b-9a8e-2b0c1f2d3e4f';
      const first = route.createProviderListDaemonRoute({
        sessions: daemon.sessions,
        publisherId,
      });
      const second = route.createProviderListDaemonRoute({
        sessions: daemon.sessions,
        publisherId,
      });
      const params = { scope: {}, probe: false };
      // `second` holds revision 2 before `first` sends revision 1... then 2.
      await second.list(params, () => Promise.resolve(localList(params)));
      await second.list(params, () => Promise.resolve(localList(params)));
      const result = await first.list(params, () =>
        Promise.resolve(localList(params)),
      );
      expect(result.providers).toHaveLength(2);
    });

    it('answers in process, opening no daemon session, where the route is not selected', async () => {
      mockPlatform = null;
      const params = { scope: {}, probe: false };
      const inProcess = jest.fn(() => Promise.resolve(localList(params)));
      await expect(
        route.listProvidersInDaemon(params, inProcess),
      ).resolves.toEqual(localList(params));
      expect(inProcess).toHaveBeenCalledTimes(1);
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        mockPlatform = platform;
        expect(route.selectDaemonProviderList()).toBe(
          route.DAEMON_PROVIDER_LIST_PLATFORMS[platform],
        );
      }
    });
  });
}
