import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Esbuild from 'esbuild';
import { CanopyClientError } from '@canopy/core-client';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ChatLearningCoordinator } from '@canopy/core-runtime/node/memory/transcript-learning';
import { NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE } from '@canopy/memory-store/import/sources';
import {
  MEMORY_GRANTS,
  MEMORY_ROUTING_UNSETTLED_REASON,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createCoreMemoryMaintenanceAdapter } from '../../canopy-runtime/core-memory-maintenance-adapter';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import type * as DaemonOwner from '../../canopy-runtime/electron-daemon-owner';
import { CHAT_LEARNING_SCHEDULER_CALLER } from '../../memory/local/transcript-learning-caller';
import { setLocalMemoryReplicaLocator } from '../../memory/local/scope-resolver';
import * as pipelineOwner from '../../pipelines/daemon-pipeline-owner';
import { learnFromChatsInDaemon } from '../daemon-memory-chats-learn-route';

const HOME_SETTINGS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;

const UNAVAILABLE = {
  payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
};

const CALLERS: Array<[string, CanopyCallerDescriptor]> = [
  [
    'a window',
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [MEMORY_GRANTS.read],
    },
  ],
  [
    'an agent action',
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:chat-1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'mcp',
      grants: [MEMORY_GRANTS.read],
    },
  ],
  [
    'a paired computer',
    remoteBridgeCaller({ controllerDeviceId: 'device-1', bridgeId: 7 }, [
      MEMORY_GRANTS.read,
    ]),
  ],
];

function contextFor(caller: CanopyCallerDescriptor): CanopyHandlerContext {
  return {
    requestId: 'memory-upkeep-request',
    caller,
    metadata: {},
    signal: new AbortController().signal,
  };
}

async function listSnapshots(caller: CanopyCallerDescriptor): Promise<unknown> {
  const list =
    createCoreMemoryMaintenanceAdapter().queries?.['core.memory.snapshot.list'];
  if (!list) throw new Error('Snapshots are not served.');
  return list({ target: { scope: 'user' } }, contextFor(caller));
}

async function listImportSources(
  caller: CanopyCallerDescriptor,
): Promise<unknown> {
  const list =
    createCoreMemoryMaintenanceAdapter().queries?.[
      'core.memory.import.sources.list'
    ];
  if (!list) throw new Error('Import sources are not served.');
  return list({}, contextFor(caller));
}

const LISTS: Array<
  [string, (caller: CanopyCallerDescriptor) => Promise<unknown>]
> = [
  ['snapshots', listSnapshots],
  ['import sources', listImportSources],
];

const EVERY_LIST_AND_CALLER = LISTS.flatMap(([list, read]) =>
  CALLERS.map(([name, caller]) => ({ list, read, name, caller })),
);

const PROJECT = 'learning-project';
const TASK = '00000000-0000-4000-8000-000000009910';
const CHAT = 'learning-chat';
const ASKED = 'ask-pnpm';
const SAID = 'Use pnpm here.';
const FACT = 'Use pnpm in this repository.';
const LEARNING_SCOPE = { projectId: PROJECT, worktreeId: TASK };
type OwnerHandler = NonNullable<
  Parameters<typeof pipelineOwner.setDaemonPipelineOwnerScopeHandler>[1]
>;

async function seedLearningProject(dataRoot: string): Promise<string> {
  const project = join(dataRoot, 'workspaces', PROJECT);
  const memory = join(project, 'memory');
  await mkdir(memory, { recursive: true });
  const save = (path: string, value: object): Promise<void> =>
    writeFile(path, JSON.stringify(value));
  await save(join(project, 'workspace.json'), {
    version: 1,
    id: PROJECT,
    type: 'single-repo',
  });
  await save(join(project, 'worktrees.json'), {
    version: 2,
    worktrees: [
      {
        uuid: TASK,
        storageKey: 'learning-task',
        displayName: 'learning-task',
        branchName: 'main',
        createdAt: '2026-12-22T00:00:00.000Z',
      },
    ],
  });
  await save(join(dataRoot, 'preferences.json'), {
    version: 1,
    preferences: { localMemoryEnabled: true, localMemoryLearnFromChats: true },
  });
  await save(join(memory, 'chat-learning-state.json'), {
    version: 1,
    turns: [
      {
        ...LEARNING_SCOPE,
        chatId: CHAT,
        userMessageId: ASKED,
        at: Date.now(),
        accountId: 'account-a',
        accountBindingVersion: 1,
      },
    ],
  });
  return memory;
}

async function withDaemonLearner(
  dataRoot: string,
  answer: OwnerHandler,
  run: (learner: ChatLearningCoordinator) => Promise<void>,
): Promise<void> {
  const { buildSync } = jest.requireActual<typeof Esbuild>('esbuild');
  const daemonSource = join(__dirname, '../../../../../core-daemon/src');
  Reflect.set(
    globalThis,
    '__CHAT_LEARNING_WORKER__',
    buildSync({
      entryPoints: [join(daemonSource, 'chat-learning-worker.ts')],
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'cjs',
      write: false,
      logLevel: 'silent',
    }).outputFiles[0]?.text,
  );
  const releases: (() => void)[] = [];
  let repository: ChatStateV2Repository | undefined;
  let learner: ChatLearningCoordinator | undefined;
  try {
    await jest.isolateModulesAsync(async () => {
      const { STORAGE_OWNERSHIP } =
        await import('@canopy/core-runtime/storage');
      const chats =
        await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
      const { createPipelineOwnerChannel } =
        await import('@canopy/core-runtime/node/pipeline/execution/owner-channel');
      const { installDaemonWorktreeRowSource } =
        await import('../../../../../core-daemon/src/worktree-row-source');
      const { installDaemonChatHostPorts } =
        await import('../../../../../core-daemon/src/chat-host-ports');
      const { DAEMON_CHAT_REPOSITORY_OPTIONS } =
        await import('../../../../../core-daemon/src/chat-host-repository-options');
      const { createDaemonMemoryChatsLearnModule } =
        await import('../../../../../core-daemon/src/memory-chats-learn');
      releases.push(
        installDaemonWorktreeRowSource(dataRoot),
        installDaemonChatHostPorts({ dataRoot, toolsNamespace: 'canopy' }),
      );
      repository = new chats.ChatStateV2Repository({
        writerPrincipal: 'daemon',
        ownershipRows: STORAGE_OWNERSHIP,
        ...DAEMON_CHAT_REPOSITORY_OPTIONS,
      });
      const { broker } = createPipelineOwnerChannel();
      broker.subscribe(
        (item) => {
          if ('withdrawn' in item) return;
          void answer(item, new AbortController().signal)
            .then(({ result }) =>
              broker.respond(item.executionId, item.requestId, result),
            )
            .catch(() => undefined);
        },
        {
          serves: Object.entries(WORKER_PIPELINE_OWNER_SERVED_REVISIONS).map(
            ([kind, revision]) => ({ kind, revision }),
          ),
        },
      );
      createDaemonMemoryChatsLearnModule({
        dataRoot,
        owner: { broker, ownerSubscribed: () => true },
        chats: () => repository,
        onCoordinator: (coordinator) => {
          learner = coordinator;
        },
      });
    });
    if (!repository || !learner) throw new Error('The daemon did not load.');
    await repository.transact(
      LEARNING_SCOPE,
      [
        {
          type: 'tab.created',
          tab: {
            id: CHAT,
            title: 'Learning chat',
            createdAt: '2026-12-22T00:00:00.000Z',
            messages: [
              {
                id: ASKED,
                role: 'user',
                timestamp: Date.parse('2026-12-22T00:00:00.000Z'),
                blocks: [{ type: 'text', text: SAID }],
              },
            ],
          },
        },
      ],
      { source: 'renderer-command', mutationId: 'learning-chat' },
    );
    await run(learner);
  } finally {
    await repository?.drainAll();
    for (const release of releases.reverse()) release();
    Reflect.deleteProperty(globalThis, '__CHAT_LEARNING_WORKER__');
  }
}

export function registerMemoryUpkeepRefusalSuite(): void {
  describe('memory upkeep while core-daemon cannot answer (CAN-9910)', () => {
    const homes = new Map<string, string | undefined>();
    let latched: boolean;
    let connect: jest.Mock<Promise<never>, []>;
    let filesContext: jest.SpyInstance;
    let settleOwner: jest.SpyInstance;

    beforeEach(() => {
      for (const setting of HOME_SETTINGS) {
        homes.set(setting, process.env[setting]);
        delete process.env[setting];
      }
      latched = false;
      const health = getElectronDaemonHealth();
      jest.spyOn(health, 'isLatched').mockImplementation(() => latched);
      jest.spyOn(health, 'noteFallback').mockImplementation(() => undefined);
      jest
        .spyOn(health, 'setConsumerEnabled')
        .mockImplementation(() => undefined);
      connect = jest.fn(() => Promise.reject(new Error('No answer was set.')));
      filesContext = jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          canonicalDataRoot: '/data',
        });
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () => connect(),
        acquire: () => connect(),
        dispose: () => Promise.resolve(),
      });
      jest
        .spyOn(pipelineOwner, 'setDaemonPipelineOwnerScopeHandler')
        .mockImplementation(() => undefined);
      settleOwner = jest
        .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockRejectedValue(new Error('The service is down.'));
    });

    afterEach(() => {
      setLocalMemoryReplicaLocator(null);
      jest.restoreAllMocks();
      for (const [setting, value] of homes)
        if (value === undefined) delete process.env[setting];
        else process.env[setting] = value;
    });

    test.each(EVERY_LIST_AND_CALLER)(
      'refuses $list to $name when the service cannot be reached',
      async ({ read, caller }) => {
        filesContext.mockRejectedValue(new Error('The service is down.'));
        await expect(read(caller)).rejects.toMatchObject(UNAVAILABLE);
        expect(connect).not.toHaveBeenCalled();
      },
    );

    test.each(EVERY_LIST_AND_CALLER)(
      'refuses $list to $name without dialing while the service is latched',
      async ({ read, caller }) => {
        latched = true;
        await expect(read(caller)).rejects.toMatchObject(UNAVAILABLE);
        expect(filesContext).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      },
    );

    test.each(EVERY_LIST_AND_CALLER)(
      'refuses $list to $name when the service no longer knows the lease',
      async ({ read, caller }) => {
        connect.mockRejectedValue(
          new CanopyClientError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        );
        await expect(read(caller)).rejects.toMatchObject(UNAVAILABLE);
        expect(connect).toHaveBeenCalledTimes(1);
      },
    );

    test.each(CALLERS)(
      'refuses snapshots to %s when the service does not serve them',
      async (_name, caller) => {
        connect.mockRejectedValue(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: 'This service is stopping and no longer reads memory.',
            retry: { kind: 'never' },
          }),
        );
        await expect(listSnapshots(caller)).rejects.toMatchObject(UNAVAILABLE);
        expect(connect).toHaveBeenCalledTimes(1);
      },
    );

    test.each(CALLERS)(
      'gives %s the reason the service cannot list import sources',
      async (_name, caller) => {
        const payload = {
          kind: 'capability_unavailable' as const,
          message: 'This service could not list the memory files to import.',
          retry: { kind: 'never' as const },
        };
        connect.mockRejectedValue(new CanopyClientError(payload));
        await expect(listImportSources(caller)).rejects.toMatchObject({
          payload,
        });
        expect(connect).toHaveBeenCalledTimes(1);
      },
    );

    test.each(EVERY_LIST_AND_CALLER)(
      'gives $name the refusal for $list while memory routing is unsettled',
      async ({ read, caller }) => {
        const payload = {
          kind: 'capability_unavailable' as const,
          message: 'Memory routing is not settled.',
          details: { reason: MEMORY_ROUTING_UNSETTLED_REASON },
          retry: { kind: 'same_request' as const },
        };
        connect.mockRejectedValue(new CanopyClientError(payload));
        await expect(read(caller)).rejects.toMatchObject({ payload });
        expect(connect).toHaveBeenCalledTimes(1);
      },
    );

    test.each(HOME_SETTINGS)(
      'refuses to list import sources while %s is set, as the import does',
      async (setting) => {
        process.env[setting] = '/custom/agent-home';
        for (const [, caller] of CALLERS)
          await expect(listImportSources(caller)).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              message: NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE,
              retry: { kind: 'never' },
            },
          });
        expect(filesContext).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      },
    );

    const learn = (): Promise<unknown> =>
      learnFromChatsInDaemon(
        { memory: 'user' },
        { scope: 'user' },
        contextFor(CHAT_LEARNING_SCHEDULER_CALLER),
      );

    test('refuses chat learning without dialing while the service is latched', async () => {
      latched = true;
      await expect(learn()).rejects.toMatchObject(UNAVAILABLE);
      expect(settleOwner).not.toHaveBeenCalled();
    });

    test('refuses chat learning when the service cannot be reached', async () => {
      await expect(learn()).rejects.toMatchObject(UNAVAILABLE);
      expect(settleOwner).toHaveBeenCalledTimes(1);
    });

    test('refuses chat learning for memory synced to an account without dialing', async () => {
      setLocalMemoryReplicaLocator({
        signedInAccountId: () => 'account-a',
        replicaDir: () => '/data/memory-replicas/account-a/user',
      });
      await expect(learn()).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          message: 'Chat learning is not available for synced memory.',
          retry: { kind: 'never' },
        },
      });
      expect(settleOwner).not.toHaveBeenCalled();
    });

    test('learns from a chat core-daemon hosts while main refuses to host chats', async () => {
      const dataRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'learn-refused-')),
      );
      const previousDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = dataRoot;
      Reflect.set(globalThis, '__CANOPY_SOURCE_BUILD__', true);
      jest.resetModules();
      try {
        const memory = await seedLearningProject(dataRoot);
        const { MAIN_MAY_HOST_CHATS } =
          await import('@canopy/desktop-shared/node/agent-host-route/main-chat-hosting');
        const { getChatStateService } =
          await import('../../services/chat-state-service');
        expect(MAIN_MAY_HOST_CHATS).toBe(false);
        expect(() => getChatStateService()).toThrow(
          'Storage write to chat_storage_v2 by electron_main refused',
        );

        const route = await import('../daemon-memory-chats-learn-route');
        const { installChatLearningFlagSource } =
          await import('@canopy/core-runtime/node/memory/transcript-learning/gate');
        installChatLearningFlagSource({
          isEnabled: () => true,
          subscribe: () => (): void => undefined,
        });
        const { getElectronDaemonHealth: healthOf } =
          await import('../../canopy-runtime/electron-daemon-health');
        jest.spyOn(healthOf(), 'isLatched').mockReturnValue(false);
        jest
          .spyOn(healthOf(), 'setConsumerEnabled')
          .mockImplementation(() => undefined);
        const accounts = await import('../canopy-cloud-account-store');
        jest
          .spyOn(accounts, 'peekCanopyCloudAccountId')
          .mockReturnValue('account-a');
        const preferences = await import('../preferences-store');
        jest.spyOn(preferences, 'readPreferencesFile').mockResolvedValue({
          localMemoryEnabled: true,
          localMemoryLearnFromChats: true,
        } as never);
        const models = await import('../../memory/local/helper-model');
        jest.spyOn(models, 'resolveLocalMemoryRunModel').mockResolvedValue({
          helperModel: { model: 'test-model', thinkingLevel: 'high' },
        } as never);
        const helpers = await import('../../memory/local/structured-helper');
        jest
          .spyOn(helpers, 'runLocalMemoryStructuredHelper')
          .mockResolvedValue({
            value: {
              facts: [
                {
                  text: FACT,
                  evidence: [{ turnId: ASKED, role: 'user', quote: SAID }],
                },
              ],
            },
          } as never);
        const observed = await import('../helper-observed-task');
        jest
          .spyOn(observed, 'startObservedHelperTask')
          .mockImplementation(() => undefined);
        jest
          .spyOn(observed, 'finalizeObservedHelperTask')
          .mockImplementation(() => undefined);

        const owners = await import('../../pipelines/daemon-pipeline-owner');
        let handler: OwnerHandler | null = null;
        jest
          .spyOn(owners, 'setDaemonPipelineOwnerScopeHandler')
          .mockImplementation((_scope, next) => {
            handler = next;
          });
        jest
          .spyOn(owners, 'ensureDaemonPipelineOwnerSettlement')
          .mockResolvedValue(undefined);

        const asked: string[] = [];
        let refusal: unknown;
        const answer: OwnerHandler = async (item, signal) => {
          const serve = handler;
          if (!serve) throw new Error('The app serves no memory requests.');
          asked.push(item.request.action);
          const answered = await serve(item, signal);
          if (item.request.action === 'owner.memory.chatsLearn.checkModel')
            refusal = await serve(
              {
                ...item,
                request: {
                  action: 'owner.memory.chatsLearn.extractEvidence',
                  ...LEARNING_SCOPE,
                  chatId: CHAT,
                  allowedUserMessageIds: [ASKED],
                },
              },
              signal,
            );
          return answered;
        };

        await withDaemonLearner(dataRoot, answer, async (learner) => {
          jest
            .spyOn(
              jest.requireMock<typeof DaemonOwner>(
                '../../canopy-runtime/electron-daemon-owner',
              ),
              'getDaemonPipelineOwnerClient',
            )
            .mockResolvedValue({
              manifest: { has: () => true },
              signal: new AbortController().signal,
              instruction: () =>
                learner.learn({ scope: 'workspace', workspaceId: PROJECT }),
            } as never);
          await expect(
            route.learnFromChatsInDaemon(
              { memory: 'workspace', workspaceId: PROJECT },
              { scope: 'workspace', workspaceId: PROJECT },
              contextFor(CHAT_LEARNING_SCHEDULER_CALLER),
            ),
          ).resolves.toEqual({ status: 'learned', notes: 1 });
        });

        expect(refusal).toEqual({
          result: {
            status: 'owner',
            value: {
              kind: 'memory.chatsLearn.extractEvidence',
              status: 'unavailable',
            },
          },
        });
        expect(asked).toContain('owner.memory.chatsLearn.extractFacts');
        expect(asked).not.toContain('owner.memory.chatsLearn.extractEvidence');
        const inbox = join(memory, 'inbox');
        const notes = (await readdir(inbox)).filter((name) =>
          name.endsWith('.md'),
        );
        expect(notes).toHaveLength(1);
        expect(await readFile(join(inbox, String(notes[0])), 'utf8')).toContain(
          FACT,
        );
      } finally {
        Reflect.deleteProperty(globalThis, '__CANOPY_SOURCE_BUILD__');
        if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = previousDataDir;
        jest.resetModules();
        await rm(dataRoot, { recursive: true, force: true, maxRetries: 5 });
      }
    }, 120_000);
  });
}
