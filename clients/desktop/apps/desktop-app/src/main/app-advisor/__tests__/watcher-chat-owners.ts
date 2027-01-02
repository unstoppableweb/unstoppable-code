import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as StorageModule from '@canopy/core-runtime/storage';
import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import type {
  PersistedChatTab,
  SetupAppAdvisorWatchersInput,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import type { BotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type { electronDaemonTurnReads } from '../../services/daemon-chat-turn-outcome';
import type { WorkspaceContextService } from '../../lib/workspace-context-service';
import type { ResourceContextPolicyService } from '../../services/resource-context-policy-service';
import type * as WatchersModule from '../watchers';

type WatcherService = ReturnType<
  typeof WatchersModule.getAppAdvisorWatcherService
>;

const CREATED = '2026-12-21T00:00:00.000Z';
export const TIMEOUT_MS = 120_000;
export const TASK = 'task-1';
export const PROJECT = 'project-1';
export const WORKTREE = '5d0c4c1e-7d55-4c39-9c2e-95329532c0de';

export const DEFAULTS_PROJECT = 'project-2';
export const DEFAULTS_WORKTREE = '7b1e6f0a-3a52-4c4e-8d3b-0c5b9a7f2e11';
export const COWORK = 'cowork-1';
export const ORGANIZATION = '0b0f6a52-6f0e-4f43-9c57-5d1b7e9b1a01';
export const LOST_ORGANIZATION = '0b0f6a52-6f0e-4f43-9c57-5d1b7e9b1a02';

export const UNREADABLE = 'The chats could not be read.';
export const PLACES = [
  ['its home', BOT_PRIMARY_SCOPE_ID],
  ['one of its Work Entries', TASK],
] as const;
export const chatIn = (worktreeId: string, chat: string): string =>
  `${worktreeId}-${chat}`;

export interface Scope {
  readonly projectId: string;
  readonly worktreeId: string;
}
export interface Chat extends Scope {
  readonly chatId: string;
}

type Double = (path: string) => unknown;
const overriding =
  (overrides: Record<string, unknown>): Double =>
  (path) => ({
    ...jest.requireActual<Record<string, unknown>>(path),
    ...overrides,
  });

const daemonStorage = (): typeof StorageModule =>
  jest.requireActual<typeof StorageModule>('@canopy/core-runtime/storage');

interface DaemonChats {
  readonly store: (
    scope: Scope,
    live: readonly PersistedChatTab[],
    archived: readonly PersistedChatTab[],
  ) => Promise<void>;
  readonly chats: Serve;
  readonly readExpiredInQueue: ArmHost['readExpiredInQueue'];
  readonly facts: Serve;
  readonly rewrite: (
    chat: Chat,
    patch: Partial<PersistedChatTab>,
  ) => Promise<void>;
  readonly readTab: ArmHost['readTab'];
  readonly write: Serve;
  readonly close: () => Promise<void>;
}

type Serve = (
  name: string,
  params: unknown,
  context: {
    caller: CanopyCallerDescriptor;
    metadata?: object;
    signal?: AbortSignal;
  },
) => Promise<unknown>;
interface Definition {
  readonly params: { parse(value: unknown): unknown };
  readonly result: { parse(value: unknown): unknown };
}
type Handler = (params: unknown, context: unknown) => Promise<unknown>;

async function openDaemonChats(dataRoot: string): Promise<DaemonChats> {
  let opened: DaemonChats | undefined;
  await jest.isolateModulesAsync(async () => {
    const { installDaemonChatHostPorts } =
      await import('../../../../../core-daemon/src/chat-host-ports');
    const { installDaemonWorktreeRowSource } =
      await import('../../../../../core-daemon/src/worktree-row-source');
    const { createDaemonChatReadsModule } =
      await import('../../../../../core-daemon/src/chat-host-reads');
    const { createDaemonChatContentReadsModule } =
      await import('../../../../../core-daemon/src/chat-host-reads-content');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const { ChatStateV2Repository } =
      await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
    const { CORE_QUERY_DEFINITIONS } =
      await import('@canopy/protocol/canopy-core');
    const ownershipRows: readonly StorageModule.StorageOwnershipRow[] =
      daemonStorage().STORAGE_OWNERSHIP;
    const releaseRows = installDaemonWorktreeRowSource(dataRoot);
    const releasePorts = installDaemonChatHostPorts({
      dataRoot,
      toolsNamespace: 'canopy',
    });
    const repository = new ChatStateV2Repository({
      writerPrincipal: 'daemon',
      ownershipRows,
      enableFormat4: true,
    });
    const serve =
      (definitions: object, handlers: object): Serve =>
      async (name, params, context) => {
        const definition = (
          definitions as Readonly<Record<string, Definition | undefined>>
        )[name];
        const handler = (
          handlers as Readonly<Record<string, Handler | undefined>>
        )[name];
        if (!definition || !handler)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'This background service has no such read.',
            retry: { kind: 'never' },
          });
        return definition.result.parse(
          await handler(definition.params.parse(params), {
            requestId: 'arm-read',
            metadata: {},
            signal: new AbortController().signal,
            ...context,
          }),
        );
      };
    const options = {
      getRepository: (): typeof repository => repository,
      dataRoot,
      ownershipRows,
    };
    const content = createDaemonChatContentReadsModule(options);
    const { createDaemonChatScopeModule, ChatScopeFenceRegistry } =
      await import('../../../../../core-daemon/src/chat-host-scope');
    const fences = new ChatScopeFenceRegistry();
    const writes = createDaemonChatScopeModule({
      ...options,
      ownership: ownershipRows,
      getFences: () => fences,
    });
    const chats = serve(
      CORE_QUERY_DEFINITIONS,
      createDaemonChatReadsModule(options).handlers.queries,
    );
    opened = {
      readExpiredInQueue: async (
        { chatId, ...scope },
        operation,
        params,
      ): Promise<unknown> => {
        let release = (): void => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const write = repository.transact(
          scope,
          [{ type: 'tab.metadata_patched', tabId: chatId, patch: {} }],
          {
            source: 'renderer-command',
            mutationId: `held-${chatId}-${operation}`,
            preparePublish: () => held,
          },
        );
        const expiry = new AbortController();
        const read = chats(operation, params, {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:expired-read',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.chat.read', 'core.chat.host'],
          },
          signal: expiry.signal,
        });
        const settled = read.then(
          () => 'read',
          (error: unknown) => error,
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        expiry.abort('deadline');
        release();
        await write;
        return settled;
      },
      store: async (scope, live, archived): Promise<void> => {
        await repository.transact(
          scope,
          [
            ...live.map((tab) => ({ type: 'tab.created' as const, tab })),
            ...archived.map((tab) => ({
              type: 'archive.upserted' as const,
              entry: { tab, archivedAt: CREATED, turnCount: 0 },
            })),
          ],
          {
            source: 'renderer-command',
            mutationId: `store-${live.map(({ id }) => id).join()}-${scope.projectId}-${scope.worktreeId}`,
          },
        );
      },
      chats,
      facts: serve(content.definitions.queries, content.handlers.queries),
      write: serve(
        writes.definitions.instructions,
        writes.handlers.instructions,
      ),
      rewrite: async ({ chatId, ...scope }, patch): Promise<void> => {
        await repository.transact(
          scope,
          [{ type: 'tab.metadata_patched', tabId: chatId, patch }],
          {
            source: 'renderer-command',
            mutationId: `rewrite-${chatId}-${JSON.stringify(patch)}`,
          },
        );
      },
      readTab: async ({
        chatId,
        ...scope
      }): Promise<PersistedChatTab | undefined> =>
        (
          await repository.getState(scope, {
            chatIds: [chatId],
            fullTranscript: true,
          })
        ).tabsFile.tabs.find((tab) => tab.id === chatId),
      close: async (): Promise<void> => {
        await fences.dispose();
        await repository.drainAll();
        releasePorts();
        releaseRows();
      },
    };
  });
  if (!opened) throw new Error('The daemon chats did not open.');
  return opened;
}

interface ChatReadLimit {
  readonly signal: AbortSignal;
  readonly metadata: { readonly deadlineAt?: string };
}

export interface ArmHost {
  readonly watchers: WatcherService;
  readonly workspace: Pick<WorkspaceContextService, 'accountEpoch'>;
  readonly policy: Pick<ResourceContextPolicyService, 'decide'>;
  readonly turnReads: typeof electronDaemonTurnReads;
  readonly finishPipeline: (status?: 'paused' | 'success') => Promise<void>;
  readonly mapWorkspace: (ids: Record<string, string>) => Promise<void>;
  readonly registryPath: string;
  readonly entriesPath: string;
  readonly entriesPathOf: (projectId: string) => string;
  readonly reloadBots: () => Promise<void>;
  readonly createBot: () => Promise<string>;
  readonly removeBot: (projectId: string) => Promise<void>;
  readonly storeChats: (
    scope: Scope,
    chats: Readonly<Record<string, Partial<PersistedChatTab>>>,
  ) => Promise<void>;
  readonly failRead: (projectId: string, nth: number) => () => boolean;
  readonly rewriteChat: DaemonChats['rewrite'];
  readonly failSessions: (error: Error | null) => () => void;
  readonly stallNextChatRead: () => Promise<ChatReadLimit>;
  readonly readExpiredInQueue: (
    chat: Chat,
    operation: string,
    params: object,
  ) => Promise<unknown>;
  readonly authorizeWatcherDelivery: typeof WatchersModule.authorizeWatcherDelivery;
  readonly readTab: (chat: Chat) => Promise<PersistedChatTab | undefined>;
  readonly beforeWrite: (check?: () => Promise<void>) => void;
  readonly sent: readonly { id: string; context?: string }[];
  readonly woken: readonly Chat[];
}

async function withDaemonChats(
  use: (host: ArmHost) => Promise<void>,
  delivery: boolean,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bot-arm-')));
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = root;
  const daemon = await openDaemonChats(root);
  const woken: Chat[] = [];
  let beforeWrite: (() => Promise<void>) | undefined;
  const sent: { id: string; context?: string }[] = [];
  let sessionFailure: { readonly error: Error | null } | undefined;
  let stalled: ((limit: ChatReadLimit) => void) | undefined;
  let bots = 0;
  let failing: { readonly projectId: string; left: number } | undefined;
  const admitRead = (projectId: string): void => {
    if (failing?.projectId !== projectId) return;
    failing.left -= 1;
    if (failing.left === 0) throw new Error(UNREADABLE);
  };
  const query = async (
    operation: string,
    params: { readonly scope: { readonly workspaceId: string } },
    { caller }: { caller: CanopyCallerDescriptor },
  ): Promise<unknown> => {
    if (operation === 'core.chat.snapshot.get')
      admitRead(params.scope.workspaceId);
    else if (operation !== 'core.chat.transcript.page')
      throw new Error(`Unexpected query: ${operation}`);
    return daemon.chats(operation, params, { caller });
  };
  const sessionQuery = async (
    operation: string,
    params: { readonly scope: { readonly workspaceId: string } },
    caller: CanopyCallerDescriptor,
    limit: ChatReadLimit,
  ): Promise<unknown> => {
    if (sessionFailure?.error) throw sessionFailure.error;
    admitRead(params.scope.workspaceId);
    const readsMessage = operation.startsWith('core.chat.transcript.');
    if (readsMessage && stalled) {
      const reached = stalled;
      stalled = undefined;
      return new Promise((_resolve, reject) => {
        limit.signal.addEventListener('abort', () =>
          reject(new Error('Aborted')),
        );
        reached(limit);
      });
    }
    const serve =
      readsMessage || operation === 'core.chat.snapshot.get'
        ? daemon.chats
        : daemon.facts;
    return serve(sessionFailure ? 'core.no.such.read' : operation, params, {
      caller: { ...caller, grants: ['core.chat.read', 'core.chat.host'] },
      signal: limit.signal,
      metadata: limit.metadata,
    });
  };
  const mocks: Record<string, Double> = {
    '@canopy/core-runtime/storage': daemonStorage,
    '../../bots/gate': () => ({ isBotsExperimentEnabled: () => true }),
    '../../lib/claude-tui-chats': overriding({
      isClaudeTuiChatsEnabled: () => true,
      getEffectiveClaudeChatInterfaceMode: (mode?: string) => mode ?? 'canopy',
    }),
    '../../lib/canopy-cloud-account-store': overriding({
      readCanopyCloudAccountWithStatus: () =>
        Promise.resolve({
          status: 'ok',
          entry: {
            apiKey: 'test',
            capabilities: ['resource-context-v1'],
            account: { id: 'account-1' },
            organizations: [{ id: ORGANIZATION, name: 'Organization' }],
            createdAt: CREATED,
          },
        }),
    }),
    '../chat-watcher-access': overriding({
      resolveChatWatcherTarget: ({
        target,
      }: {
        readonly target: { readonly projectId: string };
      }) =>
        Promise.resolve({
          kind: 'project',
          projectType: target.projectId === COWORK ? 'cowork' : 'code',
          address: target,
        }),
      decideChatWatcherAccess: async (
        {
          destination,
        }: { readonly destination: { readonly projectId: string } },
        target: unknown,
      ) => {
        const botId = botIdForProjectId(destination.projectId);
        const { captureLocalBotEffectAdmission } =
          await import('../../bots/bot-effect-admission');
        return {
          allowed: true,
          target,
          accountEpoch: 0,
          sourceOwner: { kind: 'personal' },
          resourceIncarnation: '1',
          ...(botId && { botAdmission: captureLocalBotEffectAdmission(botId) }),
        };
      },
    }),
    '../../canopy-runtime/daemon-agent-definitions-route': () => ({
      getDaemonAgentDefinitionsRoute: () => ({
        get: () => Promise.resolve({ agent: null }),
      }),
    }),
    '../../canopy-runtime/daemon-chat-session': overriding({
      openDaemonChatSession: (
        clientInstanceId: string,
        grants: CanopyCallerDescriptor['grants'],
      ) =>
        Promise.resolve({
          query: (
            operation: string,
            params: { readonly scope: { readonly workspaceId: string } },
            limit: ChatReadLimit,
          ) =>
            sessionQuery(
              operation,
              params,
              {
                principalId: 'local-desktop-user',
                clientInstanceId,
                authorityId: 'local-desktop',
                interfaceKind: 'desktop',
                grants,
              },
              limit,
            ),
        }),
    }),
    '../../canopy-runtime/daemon-chat-scope-session': () => ({
      daemonSession: () =>
        Promise.resolve({
          instruction: async (
            name: string,
            params: { _meta: { deadlineAt: string } },
          ) => {
            const deadline = params._meta.deadlineAt;
            expect(Date.parse(deadline) - Date.now()).toBeGreaterThan(0);
            expect(Date.parse(deadline) - Date.now()).toBeLessThanOrEqual(
              10_000,
            );
            await beforeWrite?.();
            return daemon.write(name, params, {
              caller: {
                principalId: 'local-desktop-user',
                authorityId: 'local-desktop',
                interfaceKind: 'desktop',
                clientInstanceId: 'electron-main:chat-scope',
                grants: ['core.chat.host'],
              },
              metadata: { deadlineAt: deadline },
            });
          },
        }),
    }),
    ...(delivery
      ? {
          '../../project-discovery/owner-policy': overriding({
            requireAuthorizedProjectIdentity: (projectId: string) =>
              Promise.resolve({
                projectId,
                type: projectId === COWORK ? 'cowork' : 'code',
                owner: { kind: 'personal' },
                readiness: 'ready',
                incarnation: '1',
              }),
          }),
          '../../project-discovery/chats-list': overriding({
            listDiscoverableTaskIds: () => Promise.resolve([TASK]),
          }),
          '../../project-discovery/sources': overriding({
            readProjectEntries: () =>
              Promise.resolve({
                entries: [{ id: TASK, createdAt: CREATED }],
              }),
            readProjectWorktree: () =>
              Promise.resolve({ uuid: WORKTREE, createdAt: CREATED }),
          }),
          '../../canopy-runtime/desktop-runtime-access': overriding({
            getDesktopCanopyRuntime: () => ({ query }),
          }),
        }
      : {}),
    '../../automations/service': () => ({
      getAutomationsService: () => ({
        list: () =>
          Promise.resolve({
            activities: [{ id: 'automation-1', name: 'Automation' }],
          }),
        findActivityForBackgroundAuthorization: () =>
          Promise.resolve({ id: 'automation-1', name: 'Automation' }),
        listRuns: () => Promise.resolve({ runs: [], nextCursor: null }),
      }),
    }),
    '../../canopy-runtime/desktop-runtime': overriding({
      getActiveDesktopRuntimeIfAccepting: () => ({
        daemonChatStatePort: {},
        query,
      }),
    }),
  };
  for (const [path, factory] of Object.entries(mocks))
    jest.doMock(path, () => factory(path));
  try {
    jest.resetModules();
    await jest.isolateModulesAsync(async () => {
      const { resetResolvedCanopyDataDirForTests } =
        await import('@canopy/desktop-shared/canopy-paths');
      resetResolvedCanopyDataDirForTests();
      const { beginWorkspaceRegistryRead, publishWorkspaceRegistry } =
        await import('../../lib/workspace-registry');
      publishWorkspaceRegistry(
        beginWorkspaceRegistryRead(join(root, 'workspaces')),
        new Map([
          [PROJECT, 'single-repo'],
          [DEFAULTS_PROJECT, 'single-repo'],
          [COWORK, 'cowork'],
        ]),
        new Map([[COWORK, null]]),
        { completeIndex: true },
      );
      const { authorizeWatcherDelivery, getAppAdvisorWatcherService } =
        await import('../watchers');
      const { getBotRegistryStore } = await import('../../bots/store-runtime');
      const { createWorkEntry } = await import('../../lib/cowork-work-entries');
      const contextService =
        await import('../../lib/workspace-context-service');
      await seedDataDir(root);
      const releaseKeys = delivery
        ? (await import('../../lib/paths')).installDesktopWorktreeRowSource()
        : undefined;
      await createWorkEntry(COWORK, { id: TASK, createdAt: CREATED });
      const watchers = getAppAdvisorWatcherService();
      watchers.configure(
        {
          getMainWindow: () => null,
          getAppAdvisorWindow: () => null,
          ensureAppAdvisorWindow: () => Promise.reject(new Error('No window.')),
          sendAppAdvisorWindowCommand: () => undefined,
          sendChatWindowCommand: () => false,
          deliverWatcherMessage: async ({
            projectId,
            worktreeId,
            chatId,
            deliveryId,
          }) => {
            sent.push({
              id: deliveryId,
              context: (await daemon.readTab({ projectId, worktreeId, chatId }))
                ?.executionContext,
            });
            woken.push({ projectId, worktreeId, chatId });
            return Promise.resolve('submitted');
          },
        },
        { deferStartupRecovery: true },
      );
      try {
        await use({
          mapWorkspace: (await import('../../lib/cowork-migration-map'))
            .writeCoworkMigrationMap,
          entriesPath: (
            await import('../../lib/paths')
          ).getWorkspaceWorkEntriesFilePath(COWORK),
          entriesPathOf: (await import('../../lib/paths'))
            .getWorkspaceWorkEntriesFilePath,
          reloadBots: () => getBotRegistryStore().loadForRead(),
          registryPath: (
            await import('../../lib/paths')
          ).getBotsRegistryFilePath(),
          watchers,
          workspace: contextService.getWorkspaceContextService(),
          policy: (
            await import('../../services/resource-context-policy-service')
          ).getResourceContextPolicyService(),
          turnReads: (await import('../../services/daemon-chat-turn-outcome'))
            .electronDaemonTurnReads,
          finishPipeline: async (status = 'success'): Promise<void> => {
            const id = 'run-pipeline-1';
            const state = {
              version: 10,
              id,
              pipeline_id: 'pipeline-1',
              pipeline_snapshot: { name: 'Pipeline', jobs: {} },
              pipeline_preference_locator: {
                type: 'file',
                value: join(root, 'pipeline.yaml'),
              },
              cwd: root,
              project_id: PROJECT,
              worktree_id: WORKTREE,
              status,
              completed_at: new Date(Date.now() + 1000).toISOString(),
              jobs: {},
              job_groups: {},
              job_definitions: {},
              pending_pauses: [],
            };
            await writeJson(
              join(root, 'pipeline-executions', id + '.json'),
              state,
            );
            await watchers.handlePipelineTerminalEvent({
              type:
                status === 'paused'
                  ? 'execution.paused'
                  : 'execution.completed',
              executionId: id,
              state,
            } as unknown as Parameters<
              WatcherService['handlePipelineTerminalEvent']
            >[0]);
          },
          woken,
          readTab: daemon.readTab,
          sent,
          beforeWrite: (check) => {
            beforeWrite = check;
          },
          authorizeWatcherDelivery,
          readExpiredInQueue: daemon.readExpiredInQueue,
          rewriteChat: daemon.rewrite,
          failSessions: (error) => {
            sessionFailure = { error };
            return (): void => {
              sessionFailure = undefined;
            };
          },
          stallNextChatRead: () =>
            new Promise((resolve) => {
              stalled = resolve;
            }),
          storeChats: (scope, chats) => {
            return daemon.store(
              scope,
              Object.entries(chats).map(([id, extra]) => ({
                ...createPersistedChatTab({ id, createdAt: CREATED }),
                ...extra,
              })),
              [],
            );
          },
          failRead: (projectId, nth) => {
            const read = { projectId, left: nth };
            failing = read;
            return (): boolean => {
              failing = undefined;
              return read.left <= 0;
            };
          },
          removeBot: async (projectId) => {
            const registry = getBotRegistryStore();
            const bot = registry
              .snapshot()
              .find((record) => projectIdForBotId(record.botId) === projectId);
            if (!bot) throw new Error('Missing Bot');
            await registry.delete(bot.botId, bot.revision);
          },
          createBot: async () => {
            const registry = getBotRegistryStore();
            await registry.load();
            const { botId, primaryRevision } = await registry.create({
              name: `Arming ${String((bots += 1))}`,
              description: null,
              glyph: { kind: 'default' },
              pins: [],
              showInSidebar: true,
              pinnedToTop: false,
            });
            const projectId = projectIdForBotId(botId);
            await registry.setPrimary(
              botId,
              primaryRevision,
              chatIn(BOT_PRIMARY_SCOPE_ID, 'open'),
            );
            await createWorkEntry(projectId, { id: TASK, createdAt: CREATED });
            for (const [, worktreeId] of PLACES) {
              const tab = (
                chat: string,
                extra: Partial<PersistedChatTab> = {},
              ): PersistedChatTab => ({
                ...createPersistedChatTab({
                  id: chatIn(worktreeId, chat),
                  createdAt: CREATED,
                }),
                ...extra,
              });
              await daemon.store(
                { projectId, worktreeId },
                [
                  tab('open'),
                  tab('terminal', { interfaceMode: 'claude-code' }),
                  tab('auto', { interfaceMode: 'auto' }),
                ],
                [tab('archived')],
              );
            }
            return projectId;
          },
        });
      } finally {
        watchers.shutdown();
        await watchers.drain();
        contextService.__resetWorkspaceContextServiceForTests();
        releaseKeys?.();
      }
    });
  } finally {
    for (const path of Object.keys(mocks)) forgetDoMock(jest, path);
    await daemon.close();
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

const serverFile = (id: string, enabled: boolean): object => ({
  version: 1,
  server: {
    definition: {
      id,
      name: id,
      description: '',
      type: 'http',
      url: 'https://example.com/mcp',
      createdAt: CREATED,
      updatedAt: CREATED,
    },
    configs: [
      {
        id: 'config',
        name: 'Default',
        description: '',
        enabled,
        envVars: {},
        extraArgs: [],
        extraHeaders: {},
        createdAt: CREATED,
        updatedAt: CREATED,
      },
    ],
  },
});
export const servers = (
  ...ids: readonly string[]
): NonNullable<PersistedChatTab['pluginSelections']> => ({
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: ids.map((serverId) => ({ serverId, configId: 'config' })),
});
export const USABLE_SERVER = 'server-on';
export const UNUSABLE_SERVER = 'server-off';

async function seedDataDir(root: string): Promise<void> {
  await writeJson(join(root, 'labs-experiments', 'bots-effective.json'), {
    version: 1,
    enabled: true,
  });
  const projects = [
    [PROJECT, 'single-repo', WORKTREE],
    [DEFAULTS_PROJECT, 'single-repo', DEFAULTS_WORKTREE],
    [COWORK, 'cowork', undefined],
  ] as const;
  await writeJson(join(root, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: projects.map(([id, type]) => ({
      id,
      name: id,
      type,
      color: '#000000',
    })),
  });
  for (const [id, type, uuid] of projects) {
    const workspace = join(root, 'workspaces', id);
    await writeJson(join(workspace, 'workspace.json'), {
      version: 1,
      id,
      type,
      ...(id === DEFAULTS_PROJECT && {
        defaultPluginSelections: servers(UNUSABLE_SERVER),
      }),
    });
    if (uuid)
      await writeJson(join(workspace, 'worktrees.json'), {
        version: 2,
        worktrees: [
          {
            uuid,
            storageKey: `wt-${id}`,
            displayName: 'watched',
            branchName: 'watched',
            createdAt: CREATED,
          },
        ],
      });
  }
  const { getMcpServerFilePath } = await import('../../lib/paths');
  for (const id of [USABLE_SERVER, UNUSABLE_SERVER])
    await writeJson(
      getMcpServerFilePath(id),
      serverFile(id, id === USABLE_SERVER),
    );
}

type SetupEntry = SetupAppAdvisorWatchersInput['watchers'][number];
const SETUP_ENTRIES: Readonly<Record<string, (chat: Chat) => SetupEntry>> = {
  pipeline: (chat) => ({
    trigger: 'worktree_pipeline_completion',
    target: {
      kind: 'worktree_pipeline',
      ...watchedScope(chat),
      pipelineId: 'pipeline-1',
    },
  }),
  hook: (chat) => ({
    trigger: 'worktree_hook_triggered',
    target: {
      kind: 'worktree_hook',
      ...watchedScope(chat),
      triggerName: 'pr:create',
    },
  }),
  automation: () => ({
    trigger: 'automation_run',
    target: { kind: 'automation', automationId: 'automation-1' },
  }),
};
const watchedScope = ({ projectId, worktreeId }: Scope): Scope =>
  isBotProjectId(projectId)
    ? { projectId: PROJECT, worktreeId: WORKTREE }
    : { projectId, worktreeId };
export const KINDS = [...Object.keys(SETUP_ENTRIES), 'wakeup', 'command'];

let toolUses = 0;

export async function arm(
  watchers: WatcherService,
  kind: string,
  destination: Chat,
  runsIn: Scope = { projectId: PROJECT, worktreeId: WORKTREE },
  startedByBots?: BotModeOrigins,
): Promise<string> {
  const armedBy = startedByBots
    ? { chatTurn: false, startedByBots }
    : { chatTurn: true };
  const toolUseId = `arm-${String((toolUses += 1))}`;
  try {
    const entry = SETUP_ENTRIES[kind]?.(destination);
    if (entry) {
      const result = await watchers.setup({ watchers: [entry] }, destination, {
        toolUseId,
        ...(startedByBots && { armedByAgentTurn: armedBy }),
      });
      return result.ok
        ? result.results.map(({ status }) => status).join()
        : result.error;
    }
    await (kind === 'wakeup'
      ? watchers.createLocalWatcher(
          { kind: 'scheduled_wakeup', delaySeconds: 3600, scheduledFor: '' },
          destination,
          toolUseId,
          armedBy,
        )
      : watchers.createLocalWatcher(
          {
            kind: 'command_watch',
            command: 'exit 1',
            cwd: tmpdir(),
            intervalSeconds: 3600,
            maxAttempts: 2,
          },
          destination,
          toolUseId,
          armedBy,
          undefined,
          await watchers.captureLocalExecutionScope(runsIn),
        ));
    return 'created';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function armChatWatcher(
  watchers: WatcherService,
  destination: Chat,
  watched: Chat,
): Promise<string> {
  try {
    const result = await watchers.setupCanonicalChatWatchers({
      destination,
      recipient: { kind: 'root' },
      watchers: [
        {
          trigger: 'project_task_chat_completion',
          target: {
            projectId: watched.projectId,
            taskId: watched.worktreeId,
            chatId: watched.chatId,
          },
          armForNextCompletion: true,
        },
      ],
      chatTurn: true,
    });
    return result.ok
      ? result.results.map(({ status }) => status).join()
      : result.error;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function armEach(
  watchers: WatcherService,
  destination: Chat,
): Promise<Record<string, string>> {
  const answers: Record<string, string> = {};
  for (const kind of KINDS)
    answers[kind] = await arm(watchers, kind, destination);
  return answers;
}

export const everyKind = (answer: string): Record<string, string> =>
  Object.fromEntries(KINDS.map((kind) => [kind, answer]));

type StoredWatcher = Parameters<
  typeof WatchersModule.authorizeWatcherDelivery
>[0];

export async function storedWatchers(
  watchers: WatcherService,
): Promise<readonly StoredWatcher[]> {
  const service = watchers as unknown as {
    readFile: () => Promise<{ watchers: StoredWatcher[] }>;
  };
  return (await service.readFile()).watchers;
}

export const EVERY_TRIGGER = [
  'automation_run',
  'command_watch_resolved',
  'scheduled_wakeup',
  'worktree_hook_triggered',
  'worktree_pipeline_completion',
];

export function useDaemonChats({
  delivery = false,
}: { delivery?: boolean } = {}): () => ArmHost {
  let host: ArmHost | undefined;
  let finish: () => void = () => undefined;
  let running: Promise<void> = Promise.resolve();
  beforeAll(async () => {
    await new Promise<void>((resolve, reject) => {
      running = withDaemonChats((opened) => {
        host = opened;
        resolve();
        return new Promise<void>((done) => {
          finish = done;
        });
      }, delivery);
      running.catch(reject);
    });
  }, TIMEOUT_MS);
  afterAll(async () => {
    finish();
    await running;
    host = undefined;
  }, TIMEOUT_MS);
  return () => {
    if (!host) throw new Error('The main process did not open.');
    return host;
  };
}
