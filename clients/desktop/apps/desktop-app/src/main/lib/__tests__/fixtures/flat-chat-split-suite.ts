import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  buildSessionKey,
  destroyAllSessions,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import { stripPendingBind } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import { CanopyErrorPayloadSchema } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import {
  hasLiveChatProviderSession,
  recordSessionEvent,
  registerSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  COWORK_HOME_WORKTREE_ID,
  type ChatTabsFile,
  type PersistedChatTab,
  type UsageLimitedChatEntry,
} from '@canopy/desktop-shared/types';
import {
  addFormat4OnlyContent,
  FORMAT_4_ONLY_CONTENT,
  FORMAT_4_ONLY_TEXT,
  readFormat4OnlyContent,
  runningBackgroundDelegate,
} from '../../../../../../core-daemon/src/__tests__/format4-archive-fixtures';
import { DAEMON_CHAT_REPOSITORY_OPTIONS } from '../../../../../../core-daemon/src/chat-host-repository-options';
import type * as DaemonChatMessaging from '../../../../../../core-daemon/src/chat-host-messaging';
import type * as DaemonChatReads from '../../../../../../core-daemon/src/chat-host-reads';
import type * as DaemonChatScope from '../../../../../../core-daemon/src/chat-host-scope';
import type * as ChildDeleteFenceModule from '@canopy/core-runtime/node/chat/storage/chat-child-delete-fence';
import type * as RepositoryModule from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import * as DesktopRuntime from '../../../canopy-runtime/desktop-runtime';
import * as DaemonAccess from '../../../canopy-runtime/electron-daemon-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../../canopy-runtime/desktop-runtime-identity';
import * as ChatPluginRoute from '../../daemon-chat-plugin-route';
import * as ChatHistoryRoute from '../../../canopy-runtime/daemon-chat-history-route';
import { setAwaitedCoworkTabs } from '../../cowork-late-tabs';
import { migrateStandaloneChatToCowork } from '../../cowork-migration';
import { writeCoworkMigrationMap } from '../../cowork-migration-map';
import * as CoworkRecords from '../../cowork-workspace-records';
import * as CoworkWorkEntries from '../../cowork-work-entries';
import * as Migrations from '../../migrations';
import { getWorkspacesRootDir } from '../../paths';
import { assertChatScopeAcceptsTurns } from '../../retired-chat-scope-guard';
import * as SidebarItems from '../../sidebar-items';
import * as TerminalDrivenChat from '../../terminal-driven-chat';
import * as UsageLimitedChatsRegistry from '../../usage-limited-chats-registry';
import type * as UsageLimitedChatsRoute from '../../../canopy-runtime/daemon-usage-limited-chats-route';
import * as WindowSend from '../../window-send';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
} from '../../workspace-registry';
import { migrateAppAdvisorChatsToWorkEntries } from '../../app-advisor-work-entry-migration';
import {
  flatChatSplitTestExports,
  migrateCoworkChatsToWorkEntries,
} from '../../cowork-work-entry-migration';

const FLAT_SPLIT = 'core.chat.scope.flatSplit';
const CREATED = '2026-11-01T10:00:00.000Z';

type Step = 'copy' | 'retire';
type Instruction = (operation: string, params: unknown) => Promise<unknown>;
type Fault = (serve: () => Promise<unknown>) => Promise<unknown>;

function chat(id: string): PersistedChatTab {
  return {
    id,
    title: `Chat ${id}`,
    createdAt: CREATED,
    messages: (['user', 'assistant'] as const).map((role, index) => ({
      id: `${id}-${role}`,
      role,
      timestamp: index + 1,
      blocks: [{ type: 'text', text: `${role} about ${id}` }],
    })),
  };
}

interface DaemonModules {
  readonly scope: typeof DaemonChatScope;
  readonly messaging: typeof DaemonChatMessaging;
  readonly reads: typeof DaemonChatReads;
  readonly Repository: typeof RepositoryModule.ChatStateV2Repository;
  readonly childDeleteFence: typeof ChildDeleteFenceModule.chatChildDeleteFence;
  readonly release: () => void;
}

async function loadDaemonModules(dataRoot: string): Promise<DaemonModules> {
  let loaded: DaemonModules | undefined;
  await jest.isolateModulesAsync(async () => {
    const { ChatStateV2Repository: Repository } =
      await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
    const { chatChildDeleteFence: childDeleteFence } =
      await import('@canopy/core-runtime/node/chat/storage/chat-child-delete-fence');
    const { installDaemonWorktreeRowSource } =
      await import('../../../../../../core-daemon/src/worktree-row-source');
    const { installDaemonChatHostPorts } =
      await import('../../../../../../core-daemon/src/chat-host-ports');
    const scope =
      await import('../../../../../../core-daemon/src/chat-host-scope');
    const messaging =
      await import('../../../../../../core-daemon/src/chat-host-messaging');
    const reads =
      await import('../../../../../../core-daemon/src/chat-host-reads');
    const releaseRows = installDaemonWorktreeRowSource(dataRoot);
    const releasePorts = installDaemonChatHostPorts({ dataRoot });
    loaded = {
      scope,
      messaging,
      reads,
      Repository,
      childDeleteFence,
      release: (): void => {
        releasePorts();
        releaseRows();
      },
    };
  });
  if (!loaded) throw new Error('The daemon modules did not load');
  return loaded;
}

type Instructions = Readonly<Record<string, unknown>>;

function composeDaemon(
  daemon: DaemonModules,
  dataRoot: string,
): {
  repository: ChatStateV2Repository;
  instructions: Instructions;
  stop: () => Promise<void>;
} {
  const repository = new daemon.Repository({
    writerPrincipal: 'daemon',
    ownershipRows: STORAGE_OWNERSHIP,
    ...DAEMON_CHAT_REPOSITORY_OPTIONS,
    isRetiringWorkEntry: (scope): Promise<boolean> =>
      daemon.scope.isRetiringWorkEntry(dataRoot, scope),
  });
  const fences = new daemon.scope.ChatScopeFenceRegistry({
    storageIdentity: daemon.scope.chatScopeStorageIdentity,
  });
  const shared = {
    getRepository: (): ChatStateV2Repository => repository,
    dataRoot,
    ownership: STORAGE_OWNERSHIP,
  };
  return {
    repository,
    instructions: {
      ...daemon.scope.createDaemonChatScopeModule({
        ...shared,
        getFences: () => fences,
      }).handlers.instructions,
      ...daemon.messaging.createDaemonChatMessagingModule({
        ...shared,
        getTurns: () => undefined,
      }).handlers.instructions,
    },
    stop: async (): Promise<void> => {
      await fences.dispose();
      await repository.drainAll();
    },
  };
}

async function serveDaemon(
  daemon: DaemonModules,
  instructions: Instructions,
  operation: string,
  params: unknown,
): Promise<unknown> {
  const handler = instructions[operation];
  if (typeof handler !== 'function')
    throw new Error(`Unexpected daemon instruction: ${operation}`);
  try {
    return await (Reflect.apply(handler, undefined, [
      params,
      {
        requestId: randomUUID(),
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:chat-scope',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: daemon.scope.DAEMON_CHAT_SCOPE_PEER_GRANTS,
        },
        lease: { leaseId: 'electron-main-chat-scope' },
        metadata: {},
        signal: new AbortController().signal,
      },
    ]) as Promise<unknown>);
  } catch (error) {
    const { success, data } = CanopyErrorPayloadSchema.safeParse(
      Reflect.get(Object(error), 'payload'),
    );
    throw success ? new CanopyClientError(data) : error;
  }
}

function messageTo(
  projectId: string,
  worktreeId: string,
  chatId: string,
  messageId: string,
): object {
  return {
    scope: { workspaceId: projectId, worktreeId },
    commandId: `send-${messageId}`,
    chatId,
    messageId,
    text: 'Sent from search',
    _meta: { idempotencyKey: `send-${messageId}` },
  };
}

const sentRows = (messageId: string): string[] => [
  messageId,
  `${messageId}-turn-timer`,
];

async function messageIds(
  repository: ChatStateV2Repository,
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<string[]> {
  const { tabsFile } = await repository.getState(
    { projectId, worktreeId },
    { chatIds: [chatId], fullTranscript: true },
  );
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  return (tab?.messages ?? []).map(({ id }) => id);
}

export function registerFlatChatSplitSuite(dataRoot: string): void {
  describe('flat chats split into Work Entries', () => {
    registerSplitCases(dataRoot);
  });
}

function registerSplitCases(dataRoot: string): void {
  let daemon: DaemonModules;
  beforeAll(async () => {
    daemon = await loadDaemonModules(dataRoot);
  }, 120_000);
  afterAll(() => daemon.release());

  describe.each([
    {
      name: 'a flat Cowork home',
      projectId: 'cowork-flat-split',
      slot: COWORK_HOME_WORKTREE_ID,
      base: 'workspaces',
      migrate: migrateCoworkChatsToWorkEntries,
    },
    {
      name: 'an App Advisor global file',
      projectId: APP_ADVISOR_PROJECT_ID,
      slot: APP_ADVISOR_WORKTREE_ID,
      base: 'app-workspaces',
      migrate: migrateAppAdvisorChatsToWorkEntries,
    },
  ])('upgrading from $name', ({ projectId, slot, base, migrate }) => {
    const root = join(dataRoot, base, projectId);
    const flatFile = join(root, 'chats', `${slot}.json`);
    const chatIds = ['first', slot, 'second'];
    const migratedId = `migrated-${slot}-${createHash('sha256')
      .update(`${projectId}\n${slot}`)
      .digest('hex')
      .slice(0, 24)}`;
    const entryOf = (chatId: string): string =>
      chatId === slot ? migratedId : chatId;
    const marks = new Set<string>();
    let repository: ChatStateV2Repository;
    let instructions: Instructions;
    let stopDaemon: () => Promise<void>;
    let sent: Step[];
    let faults: Partial<Record<Step, Fault>>;
    let connect: () => Promise<{ client: { instruction: Instruction } }>;
    let retryDelaysMs: number[] | undefined;

    const serve = (operation: string, params: unknown): Promise<unknown> =>
      serveDaemon(daemon, instructions, operation, params);

    function startDaemon(): void {
      ({
        repository,
        instructions,
        stop: stopDaemon,
      } = composeDaemon(daemon, dataRoot));
    }

    async function launch(): Promise<void> {
      await migrate();
      await flatChatSplitTestExports.settled();
    }

    async function relaunch(next: typeof faults = {}): Promise<void> {
      await stopDaemon();
      startDaemon();
      faults = next;
      sent = [];
      await launch();
    }

    const slotChats = async (): Promise<string[]> =>
      (
        await repository.getState(
          { projectId, worktreeId: slot },
          { chatIds: [] },
        )
      ).tabsFile.tabs.map((tab) => tab.id);

    const registry = (): Promise<string> =>
      readFile(join(root, 'work-entries.json'), 'utf8');

    const change = (
      worktreeId: string,
      mutations: Parameters<ChatStateV2Repository['transact']>[1],
    ): Promise<unknown> =>
      repository.transact({ projectId, worktreeId }, mutations, {
        source: 'renderer-command',
        chatIds: chatIds.filter((id) => id !== slot),
      });

    async function expectSplit(ids: readonly string[]): Promise<void> {
      const registered = await CoworkWorkEntries.listWorkEntryIds(projectId);
      expect(registered).toEqual(ids.map(entryOf));
      for (const [index, id] of ids.entries()) {
        const { tabsFile } = await repository.getState(
          { projectId, worktreeId: registered[index] ?? '' },
          { chatIds: [id], fullTranscript: true },
        );
        expect(
          tabsFile.tabs.map(({ id: tabId, title, messages }) => ({
            id: tabId,
            title,
            messages: messages.map((message) => message.id),
          })),
        ).toEqual([
          {
            id,
            title: `Chat ${id}`,
            messages: [`${id}-user`, `${id}-assistant`],
          },
        ]);
      }
    }

    beforeEach(async () => {
      if (base === 'workspaces')
        publishWorkspaceRegistry(
          beginWorkspaceRegistryRead(getWorkspacesRootDir()),
          new Map([[projectId, 'cowork']]),
          new Map([[projectId, null]]),
          { completeIndex: true },
        );
      await rm(root, { recursive: true, force: true });
      for (const worktreeId of [slot, ...chatIds.map(entryOf)])
        for (const chatId of chatIds)
          daemon
            .childDeleteFence(
              join(root, 'chat-storage-v2', worktreeId, 'transcripts'),
            )
            .restoreIfDeleted(chatId);
      await mkdir(join(root, 'chats'), { recursive: true });
      if (base === 'workspaces')
        await writeFile(
          join(root, 'workspace.json'),
          JSON.stringify({
            version: 1,
            id: projectId,
            name: 'Flat',
            type: 'cowork',
            repos: [],
            createdAt: CREATED,
          }),
        );
      await writeFile(
        flatFile,
        JSON.stringify({
          version: 1,
          activeTabId: 'first',
          tabs: [
            ...chatIds.map(chat),
            {
              id: 'viewer',
              kind: 'file',
              title: 'notes.md',
              filePath: 'notes.md',
              createdAt: CREATED,
              messages: [],
            },
          ],
        } satisfies ChatTabsFile),
      );
      marks.clear();
      sent = [];
      faults = {};
      retryDelaysMs = flatChatSplitTestExports.retryDelaysMs.splice(0);
      startDaemon();
      const instruction: Instruction = async (operation, params) => {
        if (operation !== FLAT_SPLIT) return serve(operation, params);
        const step: unknown = Reflect.get(Object(params), 'step');
        if (step !== 'copy' && step !== 'retire')
          throw new Error('Unexpected flat split step');
        sent.push(step);
        const run = (): Promise<unknown> => serve(operation, params);
        return (faults[step] ?? ((next): Promise<unknown> => next()))(run);
      };
      connect = (): ReturnType<typeof connect> =>
        Promise.resolve({ client: { instruction } });
      jest.mocked(DaemonAccess.getElectronDaemonConnections).mockReturnValue({
        get: () => connect(),
      } as unknown as ReturnType<
        typeof DaemonAccess.getElectronDaemonConnections
      >);
      jest
        .mocked(DaemonAccess.getElectronDaemonFilesContext)
        .mockResolvedValue({
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        } as unknown as Awaited<
          ReturnType<typeof DaemonAccess.getElectronDaemonFilesContext>
        >);
      jest
        .spyOn(Migrations, 'hasMigrationRun')
        .mockImplementation((key) => Promise.resolve(marks.has(key)));
      jest.spyOn(Migrations, 'markMigrationRun').mockImplementation((key) => {
        marks.add(key);
        return Promise.resolve();
      });
      jest
        .spyOn(SidebarItems, 'readWorkspaceIndexEntries')
        .mockResolvedValue([
          { id: projectId, type: 'cowork' },
        ] as unknown as Awaited<
          ReturnType<typeof SidebarItems.readWorkspaceIndexEntries>
        >);
      jest
        .spyOn(ChatPluginRoute, 'relocateChatPluginDir')
        .mockResolvedValue('moved');
      jest
        .spyOn(TerminalDrivenChat, 'claudeTerminalTurnStates')
        .mockResolvedValue(() => undefined);
      jest
        .spyOn(WindowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(async () => {
      flatChatSplitTestExports.retryDelaysMs.splice(0);
      await flatChatSplitTestExports.settled();
      if (retryDelaysMs)
        flatChatSplitTestExports.retryDelaysMs.splice(
          0,
          Infinity,
          ...retryDelaysMs,
        );
      retryDelaysMs = undefined;
      await stopDaemon();
      const actual = jest.requireActual<typeof DaemonAccess>(
        '../../../canopy-runtime/electron-daemon-access',
      );
      jest
        .mocked(DaemonAccess.getElectronDaemonConnections)
        .mockImplementation(actual.getElectronDaemonConnections);
      jest
        .mocked(DaemonAccess.getElectronDaemonFilesContext)
        .mockImplementation(actual.getElectronDaemonFilesContext);
      await rm(root, { recursive: true, force: true });
    });

    test('a second launch after success changes nothing, even without its mark', async () => {
      await launch();
      await expectSplit(chatIds);
      const rows = await registry();
      const revision = await repository.getRevision({
        projectId,
        worktreeId: 'first',
      });
      await relaunch();
      expect(sent).toEqual([]);
      marks.clear();
      await relaunch();
      await expectSplit(chatIds);
      expect(await registry()).toBe(rows);
      expect(
        await repository.getRevision({ projectId, worktreeId: 'first' }),
      ).toBe(revision);
      expect(await slotChats()).toEqual([]);
      expect(marks.size).toBe(1);
    });

    if (base === 'workspaces')
      describe('beside a legacy project that has to wait', () => {
        const late = 'cowork-late-split';
        const lateRoot = join(dataRoot, base, late);
        const legacy = join(dataRoot, 'standalone-chat');
        const project = join(legacy, 'default');
        const SPLIT = 'cowork_work_entries';

        const bringOldChat = async (id = 'old'): Promise<void> => {
          await mkdir(project, { recursive: true });
          await writeFile(
            join(project, 'chat-tabs.json'),
            JSON.stringify({
              version: 1,
              activeTabId: id,
              tabs: [chat(id)],
            } satisfies ChatTabsFile),
          );
        };
        const startApp = async (
          next: Parameters<typeof relaunch>[0] = {},
        ): Promise<void> => {
          await migrateStandaloneChatToCowork();
          await relaunch(next);
        };
        const expectOneEntry = async (): Promise<void> => {
          expect(await CoworkWorkEntries.listWorkEntryIds(late)).toEqual([
            'old',
          ]);
          expect(await messageIds(repository, late, 'old', 'old')).toEqual([
            'old-user',
            'old-assistant',
          ]);
        };
        const clear = async (): Promise<void> => {
          setAwaitedCoworkTabs();
          await writeCoworkMigrationMap({});
          for (const path of [lateRoot, legacy])
            await rm(path, { recursive: true, force: true });
        };

        beforeEach(async () => {
          await clear();
          for (const scope of [slot, 'old'])
            daemon
              .childDeleteFence(
                join(lateRoot, 'chat-storage-v2', scope, 'transcripts'),
              )
              .restoreIfDeleted('old');
          await mkdir(lateRoot, { recursive: true });
          await writeFile(
            join(lateRoot, 'workspace.json'),
            JSON.stringify({
              version: 1,
              name: 'Late',
              type: 'cowork',
              repos: [],
              createdAt: CREATED,
            }),
          );
          publishWorkspaceRegistry(
            beginWorkspaceRegistryRead(getWorkspacesRootDir()),
            new Map([
              [projectId, 'cowork'],
              [late, 'cowork'],
            ]),
            new Map([
              [projectId, null],
              [late, null],
            ]),
            { completeIndex: true },
          );
          jest
            .mocked(SidebarItems.readWorkspaceIndexEntries)
            .mockResolvedValue([
              { id: projectId, type: 'cowork' },
              { id: late, type: 'cowork' },
            ] as unknown as Awaited<
              ReturnType<typeof SidebarItems.readWorkspaceIndexEntries>
            >);
          jest
            .spyOn(Migrations, 'completedMigrationKeys')
            .mockImplementation((prefix) =>
              Promise.resolve([...marks].filter((k) => k.startsWith(prefix))),
            );
          jest
            .spyOn(CoworkRecords, 'recordMigratedCoworkWorkspace')
            .mockResolvedValue(late);
          jest
            .spyOn(ChatHistoryRoute, 'scaffoldChatHistoryOnDaemon')
            .mockResolvedValue(undefined);
          await bringOldChat();
        });
        afterEach(async () => {
          await repository.drainAll();
          await clear();
        });

        test('chats that come after the split was marked are split on their own', async () => {
          marks.add(SPLIT);
          const refuse = (): Promise<never> =>
            Promise.reject(new Error('The daemon stopped'));
          await startApp({ copy: refuse });
          expect(await CoworkWorkEntries.listWorkEntryIds(late)).toEqual([]);
          expect(marks.has('cowork_workspaces')).toBe(true);
          await startApp();
          await expectOneEntry();
          expect(sent).toEqual(['copy', 'retire']);
          expect(await slotChats()).toEqual([...chatIds, 'viewer']);

          await startApp();
          expect(sent).toEqual([]);
          await expectOneEntry();

          marks.delete('cowork_workspaces');
          await writeCoworkMigrationMap({});
          await bringOldChat('newer');
          await startApp();
          expect(
            await readFile(join(project, 'chat-tabs.json'), 'utf8'),
          ).toContain('newer-user');
          expect(marks.has('cowork_workspaces')).toBe(false);
          await expectOneEntry();
        });

        test.each([
          ['no chats file', []],
          ['a chats file without a revision', [chat('mine')]],
        ])(
          "the old file's revision hides no chat that only the workspace's journal holds, beside %s",
          async (_beside, mine) => {
            const flat = join(project, 'chat-tabs.json');
            await writeFile(
              flat,
              JSON.stringify({
                version: 1,
                revision: 50,
                activeTabId: 'old',
                tabs: [chat('old')],
              } satisfies ChatTabsFile),
            );
            await mkdir(join(lateRoot, 'chat-journals'));
            await writeFile(
              join(lateRoot, 'chat-journals', `${slot}.jsonl`),
              `${JSON.stringify({
                v: 1,
                revision: 4,
                mutationId: 'own-chat',
                occurredAt: CREATED,
                source: 'import',
                mutations: [{ type: 'tab.created', tab: chat('own') }],
              })}\n`,
            );
            if (mine.length > 0) {
              await mkdir(join(lateRoot, 'chats'));
              await writeFile(
                join(lateRoot, 'chats', `${slot}.json`),
                JSON.stringify({
                  version: 1,
                  activeTabId: 'mine',
                  tabs: mine,
                } satisfies ChatTabsFile),
              );
            }
            await migrateStandaloneChatToCowork();
            await expect(stat(flat)).rejects.toThrow('ENOENT');
            try {
              const { tabsFile } = await repository.getState(
                { projectId: late, worktreeId: slot },
                { chatIds: [] },
              );
              expect(tabsFile.tabs.map(({ id }) => id).sort()).toEqual(
                [...mine.map(({ id }) => id), 'old', 'own'].sort(),
              );
              expect(await messageIds(repository, late, slot, 'own')).toEqual([
                'own-user',
                'own-assistant',
              ]);
            } finally {
              await repository.drainAll();
            }
          },
        );
      });

    describe('interrupted or unanswered, with one try per launch', () => {
      const stopped = (): Promise<never> =>
        Promise.reject(new Error('The daemon stopped'));
      const lostReply: Fault = async (run) => {
        await run();
        throw new CanopyOutcomeUnknownError();
      };
      test.each<{
        name: string;
        inject: () => void;
        sent: Step[];
        rows: number;
        flat: 'intact' | 'retired';
      }>([
        {
          name: 'between two copies',
          inject: (): void => {
            const copyChats = repository.copyChats.bind(repository);
            let copies = 0;
            jest
              .spyOn(repository, 'copyChats')
              .mockImplementation((...args) => {
                copies += 1;
                return copies === 1 ? copyChats(...args) : stopped();
              });
            faults.copy = async (run): Promise<never> => {
              await run();
              return stopped();
            };
          },
          sent: ['copy'],
          rows: 0,
          flat: 'intact',
        },
        {
          name: "by a lost copy reply that the resend can't recover",
          inject: (): void => {
            faults.copy = lostReply;
          },
          sent: ['copy'],
          rows: 0,
          flat: 'intact',
        },
        {
          name: 'after the copies and before the registry rows',
          inject: (): void => {
            jest
              .spyOn(CoworkWorkEntries, 'appendWorkEntryRows')
              .mockRejectedValueOnce(new Error('The app stopped'));
          },
          sent: ['copy'],
          rows: 0,
          flat: 'intact',
        },
        {
          name: 'after the registry rows and before the flat chats retire',
          inject: (): void => {
            faults.retire = stopped;
          },
          sent: ['copy', 'retire'],
          rows: 3,
          flat: 'intact',
        },
        {
          name: "by a lost retire reply that the resend can't recover",
          inject: (): void => {
            faults.retire = lostReply;
          },
          sent: ['copy', 'retire'],
          rows: 3,
          flat: 'retired',
        },
      ])(
        '$name: nothing is lost and the next launch finishes without duplicates',
        async ({ inject, sent: expected, rows, flat }) => {
          inject();
          await launch();
          expect([...new Set(sent)]).toEqual(expected);
          expect(marks.size).toBe(0);
          expect(
            await CoworkWorkEntries.listWorkEntryIds(projectId),
          ).toHaveLength(rows);
          const left = await slotChats();
          expect(left).toEqual(flat === 'intact' ? [...chatIds, 'viewer'] : []);
          await relaunch();
          await expectSplit(chatIds);
          expect(await slotChats()).toEqual([]);
          expect(marks.size).toBe(1);
        },
      );

      async function wipeEntry(entryId: string): Promise<void> {
        const begun: unknown = await serve('core.chat.scope.deletion.begin', {
          scope: { projectId, worktreeId: entryId },
          fence: 'storage',
          ttlMs: 60_000,
          _meta: { idempotencyKey: randomUUID() },
        });
        const fenceId: unknown = Reflect.get(Object(begun), 'fenceId');
        await serve('core.chat.scope.deletion.complete', {
          fenceId,
          wipe: true,
          _meta: { idempotencyKey: randomUUID() },
        });
      }

      async function deleteEntry(entryId: string): Promise<void> {
        await wipeEntry(entryId);
        await CoworkWorkEntries.removeWorkEntryRow(projectId, entryId);
      }

      test('an entry the user deleted before the flat chats retired stays deleted', async () => {
        faults.retire = stopped;
        await launch();
        await deleteEntry('second');
        await relaunch();
        await expectSplit(['first', slot]);
        expect(await slotChats()).toEqual([]);
        expect(marks.size).toBe(1);
      });

      const entryIds = (): Promise<string[]> =>
        CoworkWorkEntries.listWorkEntryIds(projectId);
      const rowsOf = (worktreeId: string, chatId: string): Promise<string[]> =>
        messageIds(repository, projectId, worktreeId, chatId);
      const flatRows = ['second-user', 'second-assistant'];

      async function furtherEntry(): Promise<string> {
        const further = (await entryIds()).filter((id) =>
          id.startsWith('kept-'),
        );
        expect(further).toHaveLength(1);
        return further[0] ?? '';
      }

      async function storeSession(provider: 'claude' | 'codex'): Promise<void> {
        const flat = JSON.parse(
          await readFile(flatFile, 'utf8'),
        ) as ChatTabsFile;
        await writeFile(
          flatFile,
          JSON.stringify({
            ...flat,
            tabs: flat.tabs.map((tab) =>
              tab.id === 'second'
                ? {
                    ...tab,
                    providerType: provider,
                    sdkSessionId: 'session-1',
                    sharedRun: {
                      externalId: 'page',
                      shareScope: 'team',
                      sharedAt: CREATED,
                    },
                  }
                : tab,
            ),
          } satisfies ChatTabsFile),
        );
        const { tabsFile: migrated } = await repository.getState(
          { projectId, worktreeId: slot },
          { chatIds: [] },
        );
        expect(migrated.tabs.find(({ id }) => id === 'second')).toMatchObject({
          executionHarness: provider,
          sdkSessionId: 'session-1',
        });
      }

      const renameOnBothSides = async (): Promise<void> => {
        for (const worktreeId of ['second', slot])
          await change(worktreeId, [
            {
              type: 'tab.metadata_patched',
              tabId: 'second',
              patch: { customTitle: `Renamed in ${worktreeId}` },
            },
          ]);
      };

      test.each([
        { provider: 'claude', session: { forks: true, id: 'session-1' } },
        { provider: 'codex', session: {} },
      ] as const)(
        'a further entry of a $provider chat never goes on with the session or the shared page of the first',
        async ({ provider, session }) => {
          await storeSession(provider);
          faults.retire = stopped;
          await launch();
          await renameOnBothSides();
          await relaunch();
          const further = await furtherEntry();
          const sessionOf = async (worktreeId: string): Promise<object> => {
            const { tabsFile } = await repository.getState(
              { projectId, worktreeId },
              { chatIds: [] },
            );
            const tab = tabsFile.tabs[0];
            return {
              ...(tab?.sdkSessionId && { id: tab.sdkSessionId }),
              ...(tab?.claudeForkSessionOnNextSend && { forks: true }),
              ...(tab?.sharedRun && { page: tab.sharedRun.externalId }),
            };
          };
          expect(await sessionOf('second')).toEqual({
            id: 'session-1',
            page: 'page',
          });
          expect(await sessionOf(further)).toEqual(session);
        },
      );

      async function interruptRetirement(): Promise<void> {
        faults.retire = stopped;
        await launch();
        expect(sent).toContain('retire');
        expect(await slotChats()).toContain('second');
      }

      async function renameBeforeRetirement(): Promise<void> {
        await interruptRetirement();
        await change(slot, [
          {
            type: 'tab.metadata_patched',
            tabId: 'second',
            patch: { customTitle: 'Renamed' },
          },
        ]);
        await relaunch();
      }

      async function expectRenamed(worktreeId: string): Promise<void> {
        const { tabsFile } = await repository.getState(
          { projectId, worktreeId },
          { chatIds: [] },
        );
        expect(tabsFile.tabs[0]?.customTitle).toBe('Renamed');
        expect(await slotChats()).toEqual([]);
        expect(marks.size).toBe(1);
      }

      test('a chat renamed after its copy keeps its new name in the same entry', async () => {
        await renameBeforeRetirement();
        await expectSplit(chatIds);
        await expectRenamed('second');
      });

      test('a chat closed after its copy does not come back as an entry', async () => {
        await interruptRetirement();
        await change(slot, [{ type: 'tab.removed', tabId: 'second' }]);
        await relaunch();
        await expectSplit(['first', slot]);
        expect(await rowsOf('second', 'second')).toEqual([]);
        expect(await slotChats()).toEqual([]);
        expect(marks.size).toBe(1);
      });

      async function listedCopy(
        extra?: PersistedChatTab['messages'][number],
      ): Promise<void> {
        await writeFile(
          flatFile,
          JSON.stringify({
            version: 1,
            activeTabId: 'second',
            tabs: [chat('second')],
          } satisfies ChatTabsFile),
        );
        const source = { projectId, worktreeId: slot };
        const { tabsFile } = await repository.getState(source, { chatIds: [] });
        await repository.copyChats(
          source,
          { projectId, worktreeId: 'second' },
          {
            tabsFile: {
              ...tabsFile,
              tabs: tabsFile.tabs.map(stripPendingBind),
            },
            archivesFile: { version: 1, archived: [] },
          },
        );
        await CoworkWorkEntries.appendWorkEntryRows(projectId, [
          { id: 'second', createdAt: CREATED },
        ]);
        if (extra)
          await change('second', [
            { type: 'message.upserted', chatId: 'second', message: extra },
          ]);
      }

      const reply: PersistedChatTab['messages'][number] = {
        id: 'entry-reply',
        role: 'assistant',
        timestamp: 3,
        blocks: [{ type: 'text', text: 'Reply in the entry' }],
      };

      async function expectReply(): Promise<void> {
        const { tabsFile } = await repository.getState(
          { projectId, worktreeId: 'second' },
          { chatIds: ['second'], fullTranscript: true },
        );
        const messages = tabsFile.tabs[0]?.messages;
        expect(messages?.map(({ id }) => id)).toEqual([...flatRows, reply.id]);
        expect(messages?.at(-1)?.blocks).toEqual(reply.blocks);
      }

      test('renaming the flat chat keeps the extra reply in the entry main made', async () => {
        await listedCopy(reply);
        await renameBeforeRetirement();
        await expectReply();
        const further = await furtherEntry();
        expect(await entryIds()).toEqual(['second', further]);
        expect(await rowsOf(further, further)).toEqual(flatRows);
        await expectRenamed(further);
      });

      test('a format 4 chat becomes an entry with its child stream and its paged message', async () => {
        const chatIn = (
          worktreeId: string,
          chats: ChatStateV2Repository,
        ): Parameters<typeof readFormat4OnlyContent>[1] => ({
          repository: chats,
          scope: { projectId, worktreeId },
          chatId: 'second',
          directory: join(root, 'chat-storage-v2', worktreeId),
        });
        await stopDaemon();
        const promoting = new daemon.Repository({
          ...DAEMON_CHAT_REPOSITORY_OPTIONS,
          writerPrincipal: 'daemon',
          ownershipRows: STORAGE_OWNERSHIP,
          format4Promotion: (): boolean => true,
        });
        try {
          for (const content of FORMAT_4_ONLY_CONTENT)
            await addFormat4OnlyContent(content, chatIn(slot, promoting));
        } finally {
          await promoting.drainAll();
        }
        startDaemon();
        expect(
          await repository.scopeReadOnlyReason({ projectId, worktreeId: slot }),
        ).toBeUndefined();

        await launch();
        expect(sent).toEqual(['copy', 'retire']);
        expect(await entryIds()).toEqual(chatIds.map(entryOf));
        for (const content of FORMAT_4_ONLY_CONTENT)
          expect(
            await readFormat4OnlyContent(content, chatIn('second', repository)),
          ).toEqual(FORMAT_4_ONLY_TEXT[content]);
        expect(await rowsOf('second', 'second')).toEqual(
          expect.arrayContaining(flatRows),
        );
        expect(await slotChats()).toEqual([]);
        expect(marks.size).toBe(1);
      });

      const attempt = (state: 'claimed' | 'ended'): Promise<unknown> =>
        repository.transactWith(
          { projectId, worktreeId: slot },
          (_current, _revision, { turnLaunchAttempts }) => {
            turnLaunchAttempts?.put({
              attemptRef: 'attempt',
              admissionGeneration: 1,
              chatId: 'second',
              messageId: 'waiting',
              eventNamespace: 'initial',
              state,
              claim: {
                launchRequestId: 'launch',
                intentDigest: 'digest',
                turnRunId: 'run',
              },
            });
            return [];
          },
          { source: 'renderer-command' },
        );
      const runtime = (status: 'streaming' | 'idle'): Promise<unknown> =>
        change(slot, [
          {
            type: 'runtime.patched',
            chatId: 'second',
            runtime: { status, queuedMessageIds: [] },
          },
        ]);
      const uses = [
        {
          name: 'a running turn',
          begin: (): Promise<unknown> => runtime('streaming'),
          end: (): Promise<unknown> => runtime('idle'),
        },
        {
          name: 'a queued message that is starting',
          begin: (): Promise<unknown> => attempt('claimed'),
          end: (): Promise<unknown> => attempt('ended'),
        },
        {
          name: 'an open terminal',
          begin: (): Promise<unknown> => {
            jest
              .mocked(TerminalDrivenChat.claudeTerminalTurnStates)
              .mockResolvedValue(({ chatId }) =>
                chatId === 'second' ? 'idle' : undefined,
              );
            return Promise.resolve();
          },
          end: (): Promise<unknown> => {
            jest
              .mocked(TerminalDrivenChat.claudeTerminalTurnStates)
              .mockResolvedValue(() => 'exited');
            return Promise.resolve();
          },
        },
      ];
      test.each(uses)(
        'a flat chat copied before $name began stays in the slot until that ends',
        async ({ begin, end }) => {
          faults.copy = async (run): Promise<unknown> => {
            const answer = await run();
            await begin();
            return answer;
          };
          await launch();
          expect(await entryIds()).toEqual(chatIds.map(entryOf));
          expect(await slotChats()).toEqual(['second', 'viewer']);
          expect(await rowsOf(slot, 'second')).toEqual(flatRows);
          expect(marks.size).toBe(0);
          await end();
          await relaunch();
          await expectSplit(chatIds);
          expect(await slotChats()).toEqual([]);
          expect(marks.size).toBe(1);
        },
      );

      describe('while something the chat started can still answer', () => {
        const sessionKey = buildSessionKey(projectId, slot, 'second');
        const task = (event: object): void =>
          recordSessionEvent(sessionKey, {
            type: 'system',
            task_id: 'background-task',
            ...event,
          });
        const leaveAgentRunning = (): void => {
          const session: Partial<AgentSession> = {
            isDisposed: (): boolean => false,
            destroy: (): Promise<void> => Promise.resolve(),
          };
          registerSession(
            sessionKey,
            session as AgentSession,
            new AbortController(),
            'claude',
          );
          task({
            subtype: 'task_started',
            task_type: 'local_agent',
            is_backgrounded: true,
            description: 'Check the notes',
          });
        };
        const finish = (): void =>
          task({ subtype: 'task_notification', status: 'completed' });
        const endSession = async (): Promise<void> => {
          await destroyAllSessions();
          expect(hasLiveChatProviderSession(projectId, slot, 'second')).toBe(
            false,
          );
        };
        afterEach(endSession);

        test('the chat stays whole in the slot, with no entry, and moves once its agent and session have ended', async () => {
          leaveAgentRunning();
          await launch();
          expect(await entryIds()).toEqual(['first', migratedId]);
          expect(await rowsOf('second', 'second')).toEqual([]);
          expect(await slotChats()).toEqual(['second', 'viewer']);
          expect(await rowsOf(slot, 'second')).toEqual(flatRows);
          expect(marks.size).toBe(0);
          finish();
          await relaunch();
          expect(await entryIds()).toEqual(['first', migratedId]);
          expect(await slotChats()).toEqual(['second', 'viewer']);
          expect(marks.size).toBe(0);
          await endSession();
          await relaunch();
          await expectSplit(chatIds);
          expect(await slotChats()).toEqual([]);
          expect(marks.size).toBe(1);
        });

        test('an agent that starts after the copy still keeps the chat from leaving the slot', async () => {
          faults.copy = async (run): Promise<unknown> => {
            const answer = await run();
            leaveAgentRunning();
            return answer;
          };
          await launch();
          expect(await slotChats()).toEqual(['second', 'viewer']);
          expect(marks.size).toBe(0);
          await change(slot, [
            {
              type: 'message.upserted',
              chatId: 'second',
              message: {
                id: 'late-answer',
                role: 'assistant',
                timestamp: 9,
                blocks: [{ type: 'text', text: 'What the agent found' }],
              },
            },
          ]);
          finish();
          await relaunch();
          expect(await slotChats()).toEqual(['second', 'viewer']);
          expect(marks.size).toBe(0);
          await endSession();
          await relaunch();
          expect(await entryIds()).toEqual(chatIds.map(entryOf));
          expect(await rowsOf('second', 'second')).toEqual([
            ...flatRows,
            'late-answer',
          ]);
          expect(await slotChats()).toEqual([]);
          expect(marks.size).toBe(1);
        });
      });

      if (slot === COWORK_HOME_WORKTREE_ID)
        describe('a usage limit saved for the flat chat', () => {
          const homeKey = { projectId, worktreeId: slot, chatId: 'second' };
          const entryKey = { ...homeKey, worktreeId: 'second' };
          const limit: UsageLimitedChatEntry = {
            ...homeKey,
            provider: 'claude',
            detectedAt: 1,
            workspaceName: 'Flat',
            chatTitle: 'Recorded title',
            resetsAt: Date.UTC(2026, 11, 22, 18),
            interruptedUserMessageId: 'second-user',
            usageResumeAccountEmail: 'person@example.com',
          };

          async function splitWithSavedLimit(): Promise<void> {
            await launch();
            expect(await slotChats()).toEqual([]);
            jest
              .spyOn(UsageLimitedChatsRegistry, 'readUsageLimitedChats')
              .mockResolvedValue([limit]);
            const queries: unknown = daemon.reads.createDaemonChatReadsModule({
              getRepository: () => repository,
              dataRoot,
              ownershipRows: STORAGE_OWNERSHIP,
            }).handlers.queries;
            jest
              .spyOn(DesktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
              .mockReturnValue({
                daemonChatStatePort: {},
                query: async (
                  operation: string,
                  params: unknown,
                  { caller }: { caller: unknown },
                ): Promise<unknown> => {
                  const handler: unknown = Reflect.get(
                    Object(queries),
                    operation,
                  );
                  if (
                    operation !== 'core.chat.snapshot.get' ||
                    typeof handler !== 'function'
                  )
                    throw new Error(`Unexpected daemon query: ${operation}`);
                  return await (Reflect.apply(handler, undefined, [
                    params,
                    {
                      requestId: randomUUID(),
                      caller,
                      metadata: {},
                      signal: new AbortController().signal,
                    },
                  ]) as Promise<unknown>);
                },
              } as unknown as ReturnType<
                typeof DesktopRuntime.getActiveDesktopRuntimeIfAccepting
              >);
          }

          const resume = async (
            worktreeId: string,
          ): Promise<{
            dispatched: unknown[];
            cleared: unknown[];
            result: unknown;
          }> => {
            const { resumeUsageLimitedChatsWith } =
              await import('../../../ipc/usage-limited-chats');
            const dispatched: unknown[] = [];
            const cleared: unknown[] = [];
            const result = await resumeUsageLimitedChatsWith(
              { targets: [{ ...homeKey, worktreeId }] },
              {
                dispatchContinue: (target): Promise<void> => {
                  dispatched.push(target);
                  return Promise.resolve();
                },
                clearRegistryAndBanner: (target): Promise<void> => {
                  cleared.push(target);
                  return Promise.resolve();
                },
              },
            );
            return { dispatched, cleared, result };
          };

          test('resumes a moved chat from its notice under its saved limit, and clears that one', async () => {
            await splitWithSavedLimit();
            const { dispatched, cleared, result } = await resume('second');
            expect(dispatched).toEqual([homeKey]);
            expect(cleared).toEqual([homeKey]);
            expect(result).toEqual({ resumedCount: 1, failedTargets: [] });
          });

          test('never takes the saved limit of a chat that is in another entry', async () => {
            await splitWithSavedLimit();
            const asked = { ...homeKey, worktreeId: 'first' };
            const { handleListUsageLimitedIdleChats } =
              await import('../../../ipc/usage-limited-chats');
            await expect(
              handleListUsageLimitedIdleChats({
                provider: 'claude',
                target: asked,
                includeUsageResumeInterruption: true,
              }),
            ).resolves.toEqual([]);
            const { dispatched, cleared } = await resume('first');
            expect(dispatched).toEqual([asked]);
            expect(cleared).toEqual([asked]);
          });

          const registryCalls = async (
            act: () => Promise<void>,
          ): Promise<unknown[]> => {
            const calls: unknown[] = [];
            jest
              .spyOn(
                jest.requireMock<typeof UsageLimitedChatsRoute>(
                  '../../../canopy-runtime/daemon-usage-limited-chats-route',
                ),
                'sendUsageLimitedChatsCall',
              )
              .mockImplementation((call) => {
                calls.push(call);
                return Promise.resolve(
                  call.operation === 'core.agent.usageLimit.clear'
                    ? { preservedNewerRecord: false }
                    : {},
                );
              });
            await act();
            return calls;
          };

          test('a send in a moved chat clears its saved limit too', async () => {
            expect(
              await registryCalls(() =>
                UsageLimitedChatsRegistry.clearUsageLimitedChat(entryKey, {
                  onlyIfDetectedBefore: 5,
                }),
              ),
            ).toEqual([
              {
                operation: 'core.agent.usageLimit.clear',
                params: { target: entryKey, onlyIfDetectedBefore: 5 },
              },
              {
                operation: 'core.agent.usageLimit.clear',
                params: { target: homeKey, onlyIfDetectedBefore: 5 },
              },
            ]);
          });

          test('a new limit in a moved chat replaces its older saved one', async () => {
            expect(
              await registryCalls(() =>
                UsageLimitedChatsRegistry.recordUsageLimitedChat({
                  ...limit,
                  ...entryKey,
                  detectedAt: 7,
                }),
              ),
            ).toEqual([
              expect.objectContaining({
                operation: 'core.agent.usageLimit.record',
              }),
              {
                operation: 'core.agent.usageLimit.clear',
                params: { target: homeKey, onlyIfDetectedBefore: 7 },
              },
            ]);
          });
        });

      if (slot === COWORK_HOME_WORKTREE_ID)
        describe('with messages sent to the flat chat', () => {
          const send = async (
            worktreeId: string,
            messageId: string,
            outcome = 'applied',
          ): Promise<void> => {
            await expect(
              serve(
                'core.chat.message.send',
                messageTo(projectId, worktreeId, 'second', messageId),
              ),
            ).resolves.toMatchObject({ outcome, messageId });
          };
          const sendAfterCopy: Fault = async (run) => {
            const answer = await run();
            await send(slot, 'late');
            return answer;
          };

          test('one sent between the copy and the retire is in the entry, once', async () => {
            expect(() =>
              assertChatScopeAcceptsTurns(projectId, slot),
            ).not.toThrow();
            faults.copy = sendAfterCopy;
            await launch();
            expect(await slotChats()).toEqual(['second', 'viewer']);
            await relaunch();
            expect(await entryIds()).toEqual(chatIds.map(entryOf));
            expect(await rowsOf('second', 'second')).toEqual([
              ...flatRows,
              ...sentRows('late'),
            ]);
            expect(await slotChats()).toEqual([]);
            expect(marks.size).toBe(1);
          });

          test('one sent after the copy outlives the entry the user deletes, and a rerun copies it once', async () => {
            faults.copy = sendAfterCopy;
            faults.retire = stopped;
            await launch();
            await deleteEntry('second');
            jest
              .spyOn(CoworkWorkEntries, 'appendWorkEntryRows')
              .mockRejectedValueOnce(new Error('The app stopped'));
            await relaunch();
            expect(await slotChats()).toContain('second');
            await relaunch();
            const further = await furtherEntry();
            expect(await entryIds()).toEqual(['first', migratedId, further]);
            expect(await rowsOf(further, further)).toEqual([
              ...flatRows,
              ...sentRows('late'),
            ]);
            expect(await slotChats()).toEqual([]);
            const rows = await registry();
            marks.clear();
            await relaunch();
            expect(await registry()).toBe(rows);
          });

          test('messages in both the flat chat and its entry are both kept', async () => {
            faults.copy = sendAfterCopy;
            faults.retire = stopped;
            await launch();
            await send('second', 'used');
            await relaunch({ retire: stopped });
            await relaunch();
            const further = await furtherEntry();
            expect(await entryIds()).toEqual([
              ...chatIds.map(entryOf),
              further,
            ]);
            expect(await rowsOf('second', 'second')).toEqual([
              ...flatRows,
              ...sentRows('used'),
            ]);
            expect(await rowsOf(further, further)).toEqual([
              ...flatRows,
              ...sentRows('late'),
            ]);
            expect(await slotChats()).toEqual([]);
            expect(marks.size).toBe(1);
          });

          test('a send repeated after its chat left keeps its first receipt', async () => {
            await send(slot, 'early');
            await launch();
            expect(await slotChats()).toEqual([]);
            await relaunch();
            await send(slot, 'early', 'already_applied');
            expect(await rowsOf('second', 'second')).toEqual([
              ...flatRows,
              ...sentRows('early'),
            ]);
            expect(await slotChats()).toEqual([]);
          });

          test('a chat that cannot be copied takes messages where it is, and is split once it can', async () => {
            const copyChats = repository.copyChats.bind(repository);
            jest
              .spyOn(repository, 'copyChats')
              .mockImplementation((...args) =>
                args[1].worktreeId === 'second'
                  ? stopped()
                  : copyChats(...args),
              );
            await launch();
            await expectSplit(['first', slot]);
            expect(await slotChats()).toEqual(['second', 'viewer']);
            await send(slot, 'late');
            await relaunch();
            expect(await entryIds()).toEqual(['first', migratedId, 'second']);
            expect(await rowsOf('second', 'second')).toEqual([
              ...flatRows,
              ...sentRows('late'),
            ]);
            expect(await slotChats()).toEqual([]);
          });
        });

      if (slot === APP_ADVISOR_WORKTREE_ID)
        describe('deleting a Task whose old Bot chat is still there', () => {
          const old = { projectId, worktreeId: slot };

          async function filesAbout(chatId: string): Promise<string[]> {
            const entries = await readdir(root, {
              recursive: true,
              withFileTypes: true,
            });
            const found: string[] = [];
            for (const entry of entries) {
              if (!entry.isFile()) continue;
              const file = join(entry.parentPath, entry.name);
              if ((await readFile(file)).includes(`user about ${chatId}`))
                found.push(file);
            }
            return found;
          }

          const unreadableOldChats = (): jest.SpyInstance => {
            const getState = repository.getState.bind(repository);
            return jest
              .spyOn(repository, 'getState')
              .mockImplementation((scope, ...rest) =>
                scope.worktreeId === slot
                  ? stopped()
                  : getState(scope, ...rest),
              );
          };

          const isRetiring = (): Promise<boolean> =>
            daemon.scope.isRetiringWorkEntry(dataRoot, {
              projectId,
              worktreeId: 'second',
            });

          const copiesOfSecond =
            (copy: () => Promise<void>): Fault =>
            (run) => {
              const copyChats = repository.copyChats.bind(repository);
              jest
                .spyOn(repository, 'copyChats')
                .mockImplementation((...args) =>
                  args[1].worktreeId === 'second' ? copy() : copyChats(...args),
                );
              return run();
            };

          async function takeBackTheCopy(): Promise<string[]> {
            const retitle = (title: string): Promise<unknown> =>
              change(slot, [
                {
                  type: 'tab.metadata_patched',
                  tabId: 'second',
                  patch: { title },
                },
              ]);
            await interruptRetirement();
            await retitle('Renamed');
            await relaunch({ copy: copiesOfSecond(stopped), retire: stopped });
            expect(await entryIds()).toEqual(chatIds.map(entryOf));
            expect(await rowsOf('second', 'second')).toEqual([]);
            await retitle('Chat second');
            return flatRows;
          }

          async function takeBackTheCopyForACard(): Promise<string[]> {
            const running = runningBackgroundDelegate();
            const card = {
              ...running,
              blocks: running.blocks.map((block) =>
                block.type === 'delegated_agent_call'
                  ? { ...block, status: 'completed' as const }
                  : block,
              ),
            };
            await interruptRetirement();
            await change(slot, [
              { type: 'message.upserted', chatId: 'second', message: card },
            ]);
            await relaunch({ copy: copiesOfSecond(stopped), retire: stopped });
            expect(await rowsOf('second', 'second')).toEqual([]);
            return [...flatRows, card.id];
          }

          async function neverWriteTheCopy(): Promise<string[]> {
            faults.copy = copiesOfSecond(() => Promise.resolve());
            await interruptRetirement();
            expect(await entryIds()).toEqual(chatIds.map(entryOf));
            return flatRows;
          }

          async function loseTheRecordOfTheCopy(): Promise<string[]> {
            await interruptRetirement();
            const recorded = repository.recordedMutationIds.bind(repository);
            jest
              .spyOn(repository, 'recordedMutationIds')
              .mockImplementation((scope) =>
                scope.worktreeId === 'second'
                  ? Promise.resolve([])
                  : recorded(scope),
              );
            return flatRows;
          }

          async function expectKeptAndMovedAgain(
            rows: readonly string[],
          ): Promise<void> {
            expect(await entryIds()).toEqual(['first', migratedId]);
            expect(await rowsOf(slot, 'second')).toEqual(rows);
            await relaunch();
            const further = await furtherEntry();
            expect(await entryIds()).toEqual(['first', migratedId, further]);
            expect(await rowsOf(further, further)).toEqual(rows);
            expect(await slotChats()).toEqual([]);
            expect(marks.size).toBe(1);
          }

          async function expectGone(): Promise<void> {
            expect(await entryIds()).toEqual(['first', migratedId]);
            expect(await slotChats()).not.toContain('second');
            expect(await filesAbout('second')).toEqual([]);
          }

          test('removes the old chat with the Task, and a core-daemon that starts anew brings neither back', async () => {
            await interruptRetirement();
            await deleteEntry('second');
            await expectGone();
            expect(await slotChats()).toEqual(['first', slot, 'viewer']);

            await stopDaemon();
            daemon.release();
            daemon = await loadDaemonModules(dataRoot);
            startDaemon();
            faults = {};
            await launch();
            await expectGone();
            await expectSplit(['first', slot]);
            expect(marks.size).toBe(1);
          });

          test('leaves the old chats of other Tasks and those not moved yet', async () => {
            const copyChats = repository.copyChats.bind(repository);
            jest
              .spyOn(repository, 'copyChats')
              .mockImplementation((...args) =>
                args[1].worktreeId === 'first' ? stopped() : copyChats(...args),
              );
            faults.retire = stopped;
            await launch();
            expect(await entryIds()).toEqual([migratedId, 'second']);

            await deleteEntry('second');
            expect(await slotChats()).toEqual(['first', slot, 'viewer']);
            for (const id of ['first', slot])
              expect(await rowsOf(slot, id)).toEqual([
                `${id}-user`,
                `${id}-assistant`,
              ]);

            await relaunch();
            await expectSplit([slot, 'first']);
          });

          test('keeps an old chat that changed after its copy, which comes back as a Task', async () => {
            await interruptRetirement();
            await change(slot, [
              {
                type: 'tab.metadata_patched',
                tabId: 'second',
                patch: { customTitle: 'Renamed' },
              },
            ]);
            await deleteEntry('second');
            expect(await slotChats()).toContain('second');
            expect(await rowsOf(slot, 'second')).toEqual(flatRows);

            await relaunch();
            const further = await furtherEntry();
            expect(await entryIds()).toEqual(['first', migratedId, further]);
            expect(await rowsOf(further, further)).toEqual(flatRows);
            await expectRenamed(further);
          });

          test('keeps an old chat that is in use', async () => {
            await interruptRetirement();
            await runtime('streaming');
            await deleteEntry('second');
            expect(await entryIds()).toEqual(['first', migratedId]);
            expect(await rowsOf(slot, 'second')).toEqual(flatRows);
          });

          test('keeps the Task and its chat when the old chat cannot be removed, and a second delete removes both', async () => {
            await interruptRetirement();
            const transactWith = repository.transactWith.bind(repository);
            const refused = jest
              .spyOn(repository, 'transactWith')
              .mockImplementation((scope, ...rest) =>
                scope.worktreeId === slot
                  ? stopped()
                  : transactWith(scope, ...rest),
              );
            await expect(deleteEntry('second')).rejects.toThrow();
            refused.mockRestore();
            expect(await entryIds()).toEqual(chatIds.map(entryOf));
            expect(await rowsOf('second', 'second')).toEqual(flatRows);
            expect(await rowsOf(slot, 'second')).toEqual(flatRows);

            await deleteEntry('second');
            await expectGone();
          });

          test('deletes a Task that was never an old Bot chat even when those cannot be read', async () => {
            await interruptRetirement();
            const added = { projectId, worktreeId: 'added' };
            await CoworkWorkEntries.appendWorkEntryRows(projectId, [
              { id: 'added', createdAt: CREATED },
            ]);
            await repository.transact(
              added,
              [{ type: 'tab.created', tab: chat('added') }],
              { source: 'renderer-command' },
            );
            const unreadable = unreadableOldChats();
            await deleteEntry('added');
            unreadable.mockRestore();
            expect(await entryIds()).toEqual(chatIds.map(entryOf));
            expect(await filesAbout('added')).toEqual([]);
            expect(await slotChats()).toEqual([...chatIds, 'viewer']);
          });

          test('deletes a Task that was an old Bot chat when those cannot be read, logs that and keeps the old chat', async () => {
            await interruptRetirement();
            const unreadable = unreadableOldChats();
            const stderr = jest
              .spyOn(process.stderr, 'write')
              .mockReturnValue(true);
            await deleteEntry('second');
            const logged = stderr.mock.calls.map(([text]) => String(text));
            stderr.mockRestore();
            unreadable.mockRestore();
            expect(logged).toContain(
              '[chat-scope] Checking for an old copy failed: The daemon stopped\n',
            );
            expect(await entryIds()).toEqual(['first', migratedId]);
            expect(await rowsOf(slot, 'second')).toEqual(flatRows);

            await relaunch();
            await expectGone();
          });

          test.each<[string, () => Promise<string[]>]>([
            [
              'the move took back the copy and stopped before a new one',
              takeBackTheCopy,
            ],
            [
              'the move took back the copy because of a new helper card',
              takeBackTheCopyForACard,
            ],
            ['the recorded copy was never written', neverWriteTheCopy],
            ['nothing shows that the copy was written', loseTheRecordOfTheCopy],
          ])(
            'keeps the old chat when %s, and the next move makes it a Task again',
            async (_when, prepare) => {
              const rows = await prepare();
              expect(await isRetiring()).toBe(false);
              await deleteEntry('second');
              await expectKeptAndMovedAgain(rows);
            },
          );

          test('keeps the only copy when a second delete finds the Task already retiring', async () => {
            const rows = await takeBackTheCopy();
            const unreadable = unreadableOldChats();
            await wipeEntry('second');
            unreadable.mockRestore();
            expect(await isRetiring()).toBe(true);
            await deleteEntry('second');
            await expectKeptAndMovedAgain(rows);
          });

          test('removes the old chat on a second delete after the first one stopped halfway', async () => {
            await interruptRetirement();
            const unreadable = unreadableOldChats();
            const halfway = jest
              .spyOn(repository, 'deleteEmptyScope')
              .mockImplementation(stopped);
            await expect(wipeEntry('second')).rejects.toThrow();
            halfway.mockRestore();
            unreadable.mockRestore();
            expect(await isRetiring()).toBe(true);
            expect(await rowsOf('second', 'second')).toEqual([]);
            expect(await rowsOf(slot, 'second')).toEqual(flatRows);

            await deleteEntry('second');
            await expectGone();
            await relaunch();
            await expectGone();
          });

          test('removes the old chat of a Task that an older app made and that went on', async () => {
            await listedCopy(reply);
            await interruptRetirement();
            await deleteEntry('second');
            expect(await entryIds()).toEqual([]);
            expect(await slotChats()).toEqual([]);
            expect(await filesAbout('second')).toEqual([]);
          });

          const whileItReadsTheTask: Fault = async (run) => {
            const getState = repository.getState.bind(repository);
            const reads = Promise.withResolvers<void>();
            const goesOn = Promise.withResolvers<void>();
            const held = jest
              .spyOn(repository, 'getState')
              .mockImplementation(async (scope, ...rest) => {
                if (scope.worktreeId === 'second') {
                  held.mockRestore();
                  reads.resolve();
                  await goesOn.promise;
                }
                return getState(scope, ...rest);
              });
            const move = run();
            await reads.promise;
            const deletion = deleteEntry('second');
            goesOn.resolve();
            const answer = await move;
            await deletion;
            return answer;
          };
          const afterwards: Fault = async (run) => {
            const answer = await run();
            await deleteEntry('second');
            return answer;
          };
          const atOnce: Fault = async (run) => {
            const [answer] = await Promise.all([run(), deleteEntry('second')]);
            return answer;
          };
          test.each<[string, typeof faults]>([
            ['while the move reads that Task', { copy: whileItReadsTheTask }],
            ['between the two steps of the move', { copy: afterwards }],
            ['while the move removes old chats', { retire: atOnce }],
          ])('%s brings neither back', async (_when, next) => {
            await interruptRetirement();
            await relaunch(next);
            await expectGone();
            await relaunch();
            await expectGone();
            await expectSplit(['first', slot]);
            expect(
              (await repository.getState(old, { chatIds: [] })).tabsFile.tabs,
            ).toEqual([]);
          });
        });
    });
  });

  test("a custom Bot's home is no flat slot and still takes a message", async () => {
    const projectId = 'bot--01jabcdefghjkmnpqrstvwxyz0';
    const root = join(dataRoot, 'app-workspaces', projectId);
    const files = {
      [join(dataRoot, 'labs-experiments', 'bots-effective.json')]: {
        version: 1,
        enabled: true,
      },
      [join(dataRoot, 'bots.json')]: {
        version: 1,
        bots: [
          {
            botId: APP_ADVISOR_BOT_ID,
            kind: 'default',
            name: 'Orchestrator',
            pinnedToTop: true,
            primaryChatId: null,
            primaryRevision: 0,
          },
          {
            botId: botIdForProjectId(projectId),
            kind: 'custom',
            name: 'Helper Bot',
            pinnedToTop: false,
            primaryChatId: 'primary',
            primaryRevision: 1,
          },
        ].map((bot) => ({
          ...bot,
          description: null,
          glyph: { kind: 'default' },
          pins: [],
          showInSidebar: true,
          revision: 1,
          createdAt: CREATED,
          updatedAt: CREATED,
          deletedAt: null,
        })),
      },
      [join(root, 'chats', 'home.json')]: {
        version: 1,
        activeTabId: 'primary',
        tabs: [chat('primary')],
      } satisfies ChatTabsFile,
    };
    await mkdir(join(root, 'home'), { recursive: true });
    for (const [path, value] of Object.entries(files)) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(value));
    }
    const { repository, instructions, stop } = composeDaemon(daemon, dataRoot);
    try {
      expect(() =>
        assertChatScopeAcceptsTurns(projectId, COWORK_HOME_WORKTREE_ID),
      ).not.toThrow();
      await expect(
        serveDaemon(
          daemon,
          instructions,
          'core.chat.message.send',
          messageTo(projectId, COWORK_HOME_WORKTREE_ID, 'primary', 'hello'),
        ),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect(
        await messageIds(
          repository,
          projectId,
          COWORK_HOME_WORKTREE_ID,
          'primary',
        ),
      ).toEqual(['primary-user', 'primary-assistant', ...sentRows('hello')]);
    } finally {
      await stop();
      await rm(root, { recursive: true, force: true });
      for (const path of Object.keys(files)) await rm(path, { force: true });
    }
  });
}
