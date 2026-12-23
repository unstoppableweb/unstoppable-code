/**
 * @jest-environment-options {"releaseFinishedTests": true}
 *
 * CAN-10092 golden: a custom Bot runs at most its limit of tasks at once, and
 * main counts them from persisted state at every start, with the same answer
 * whichever host serves chat state. The project reads that share those routes
 * (task and chat lists, agent targets, transcripts, watcher chats and chat
 * settings) are pinned here over the same fakes.
 *
 * CAN-9907: moved out of orchestrator-primary-golden.test.ts. Each launch here
 * loads a whole module set, and late in that file most of them started with
 * the worker's heap already at 4 GB or more.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  projectsListTaskChatsActionSchema,
  projectsListTasksActionSchema,
} from '@canopy/agent-actions/families/projects/actions';
import {
  botSettingsForWrite,
  normalizeBotSettings,
} from '@canopy/core-runtime/node/bots/bot-home';
import {
  CHAT_WATCHER_INPUT_LIMIT,
  chatQueuedInputs,
  projectChatRuntimeEvidence,
  projectChatTabFacts,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import type {
  ChatInputAttempt,
  ChatRuntimeState,
  ChatSendMessageRequest,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { IpcMainInvokeEvent } from 'electron';
import { createBotSettingsHandlers } from '../../ipc/bot-settings';
import type * as ChatTabsReaderModule from '../../lib/chat-tabs-reader';
import type * as ChatTargetModule from '../../project-discovery/chat-target';
import type * as ChatsListModule from '../../project-discovery/chats-list';
import type * as HistoryModule from '../../project-discovery/reads/history';
import type * as LastMessageModule from '../../project-discovery/reads/last-message';
import type * as TranscriptReaderModule from '../../project-discovery/reads/transcript';
import type * as RuntimeStateModule from '../../project-discovery/runtime-state';
import type * as TasksListModule from '../../project-discovery/tasks-list';
import type * as ActiveChatInputModule from '../../services/active-chat-input';
import type * as ChatQueueServiceModule from '../../services/chat-queue-service';
import type * as ChatServiceModule from '../../services/chat-service';
import type * as WatcherChatDeliveryModule from '../../services/watcher-chat-delivery';
import type * as BotWorkLimitModule from '../bot-work-limit';

jest.mock('electron', () => ({
  app: {
    isPackaged: false,
    userAgentFallback: 'Mozilla/5.0 Electron/1',
    getPath: (): string => '',
  },
  WebContentsView: class {},
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
  session: {
    defaultSession: {
      setUserAgent: (): void => undefined,
      getUserAgent: (): string => 'Mozilla/5.0 Electron/1',
    },
  },
}));
// No test here opens a terminal, so the native pty binding is never needed.
jest.mock('node-pty', (): object => ({
  spawn: (): never => {
    throw new Error('No terminal is opened in this golden.');
  },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => false,
}));
jest.mock('../../lib/daemon-watcher-store-route', () =>
  jest.requireActual<object>('../../__tests__/helpers/watcher-daemon'),
);
// As on a computer without Codex: CI's Tests legs stage the real Codex CLI,
// and an app server a graph started would hold that graph until the file ends.
jest.mock('../../codex/runtime-service', (): object => ({
  ...jest.requireActual<object>('../../codex/runtime-service'),
  getCodexRuntimeService: (): never => {
    throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
  },
}));

const emptyModule = (): object => ({});

/**
 * Unmocks a path given to `jest.doMock`. Jest (jest-runtime 30) keeps a
 * path's factory until the path is mocked again: `jest.dontMock()` and
 * `jest.resetModules()` leave it. A factory made beside an isolated load
 * closes over that scope, so it held the whole module graph the load
 * returned, about 650 MB of main for each path. Swapping in a factory
 * that holds nothing lets the graph go.
 */
function forgetDoMock(path: string): void {
  jest.doMock(path, emptyModule);
  jest.dontMock(path);
}

let root = '';
let previousDataDir: string | undefined;

// Each launch loads main's project reads or chat services afresh.
jest.setTimeout(60_000);

beforeEach(async () => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'bot-work-limit-'));
  const dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  await mkdir(dataDir, { recursive: true });
  resetResolvedCanopyDataDirForTests();
});

afterEach(async () => {
  // Jest keeps the restore of every spy until it is restored, and a spy's
  // original method closes over the launched graph it came from.
  jest.restoreAllMocks();
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

describe('A Bot runs at most its limit of tasks at once (CAN-10092)', () => {
  // Main's persisted state, read fresh at every admission: the project list,
  // each project's worktrees, each task's chat runtime and the active runs.
  const BOT = 'bot_01jabcdefghjkmnpqrstvwxyc3' as const;
  const OTHER_BOT = 'bot_01jabcdefghjkmnpqrstvwxyd4' as const;
  const PROJECT = 'project-code';
  const OLD = '2026-01-01T00:00:00.000Z';
  const SENTENCE =
    'This Bot is at its limit of 1 task at once. It can start another when one finishes.';
  const SENTENCE_2 =
    'This Bot is at its limit of 2 tasks at once. It can start another when one finishes.';
  // CAN-10100: each Bot's settings file as raw text, read through the
  // production normalizer and written through the production writer.
  const UNREADABLE = 'unreadable';
  const settingsFiles = new Map<BotId, string>();
  // CAN-10126: `tab` and `runtime` override the persisted chat a row reads.
  type Chat = {
    status: ChatRuntimeState['status'];
    lastActivityAt?: number;
    queued?: number;
    tab?: Partial<PersistedChatTab>;
    runtime?: Partial<ChatRuntimeState>;
    // CAN-10128: the stored rows and turns the transcript page reads.
    transcript?: {
      rows: PersistedChatMessage[];
      turns: Array<{
        id: string;
        start: number;
        end: number;
        complete: boolean;
        finalMessageIds: string[];
      }>;
    };
  };
  type Task = {
    taskId: string;
    botId?: BotId;
    createdAt: string;
    chats: Record<string, Chat>;
  };
  type Run = { status: string; project_id: string; worktree_id: string };
  // CAN-10110: which host serves chat state. The route is fixed per build in
  // production; `flip` alternates per read to show the count never depends
  // on one route's answer shape.
  type Route = 'in_process' | 'daemon' | 'flip';
  const state: {
    tasks: Task[];
    runs: Run[];
    hungReads: number;
    route: Route;
    chatReads: number;
    daemonDown: boolean;
    misScoped: boolean;
    hungChatReads: number;
    snapshotReads: number;
    olderDaemon:
      | false
      | 'no_facts'
      | 'no_evidence'
      | 'no_message_count'
      | 'no_settings'
      | 'no_stored_title'
      | 'no_turn_outcomes'
      | 'no_raw_ordinals'
      | 'no_watcher_inputs'
      | 'no_queued_inputs';
    // CAN-10128: the agent host route App Advisor watchers see; the
    // dispatcher fake above still picks the answering host per read.
    watcherRoute: 'in_process' | 'daemon';
    watcherScopeServed: boolean;
    committedReads: number;
    // CAN-10128: whether the workspace registry has decided the scope (it
    // has not before main's first complete sidebar read), and main's own
    // tabs-file reads.
    watcherScopeDecided: boolean;
    tabsFileReads: number;
    // CAN-10147: runs inside main's tabs-file read, to move the route.
    onTabsFileRead: (() => void) | undefined;
  } = {
    tasks: [],
    runs: [],
    hungReads: 0,
    route: 'flip',
    chatReads: 0,
    daemonDown: false,
    misScoped: false,
    hungChatReads: 0,
    snapshotReads: 0,
    olderDaemon: false,
    watcherRoute: 'in_process',
    watcherScopeServed: true,
    committedReads: 0,
    watcherScopeDecided: true,
    tabsFileReads: 0,
    onTabsFileRead: undefined,
  };
  // The persisted chat both hosts project; the row facts go through the
  // production reducers, so this fake changes when they do.
  const legacyTab = (chatId: string, chat?: Chat): PersistedChatTab => ({
    id: chatId,
    title: chatId,
    messages: [],
    createdAt: OLD,
    ...chat?.tab,
  });
  const legacyRuntime = (chat?: Chat): ChatRuntimeState => ({
    status: chat?.status ?? 'idle',
    queuedMessageIds: [],
    ...(chat?.lastActivityAt === undefined
      ? {}
      : { lastActivityAt: chat.lastActivityAt }),
    ...chat?.runtime,
  });
  const servingRoute = (): 'in_process' | 'daemon' => {
    if (state.route !== 'flip') return state.route;
    state.chatReads += 1;
    return state.chatReads % 2 === 0 ? 'daemon' : 'in_process';
  };
  // CAN-10128: `core.chat.transcript.page` through the daemon's projection
  // (the adapter golden holds the in-process one equal), so its hidden-row
  // rule is production's. Raw pages hold two rows, so reads page back.
  const chatTranscriptRead = async (params: {
    scope: { worktreeId: string; chatId?: string };
    before?: number;
    view?: 'turns';
  }): Promise<unknown> => {
    const route = servingRoute();
    if (route === 'daemon' && state.daemonDown)
      throw new Error('The agent host is unavailable.');
    const { portableDaemonTranscriptPage } =
      await import('../../../../../core-daemon/src/chat-host-transcript-projection');
    const transcript = state.tasks.find(
      (task) => task.taskId === params.scope.worktreeId,
    )?.chats[params.scope.chatId ?? '']?.transcript ?? { rows: [], turns: [] };
    const { rows, turns } = transcript;
    if (params.view === 'turns') {
      const kept = rows.filter((row) =>
        turns.some(
          (turn) => turn.id === row.id || turn.finalMessageIds.includes(row.id),
        ),
      );
      return {
        ...portableDaemonTranscriptPage(
          {
            messages: kept,
            view: 'turns',
            messageOrdinals: Object.fromEntries(
              kept.map((row) => [row.id, rows.indexOf(row)]),
            ),
            totalMessages: rows.length,
            transcriptRevision: 1,
          },
          false,
        ),
        turns,
      };
    }
    const end = params.before ?? rows.length;
    const start = Math.max(0, end - 2);
    const page = portableDaemonTranscriptPage(
      {
        messages: rows.slice(start, end),
        ...(start > 0 ? { before: start } : {}),
        totalMessages: rows.length,
        transcriptRevision: 1,
      },
      true,
    );
    if (route === 'daemon' && state.olderDaemon === 'no_raw_ordinals')
      delete page.messageOrdinals;
    return page;
  };
  // `core.chat.snapshot.get` as the dispatcher serves it on each route. The
  // daemon copies the requested scope back; the in-process adapter reports
  // the snapshot's own scope. Both report queued messages as queue rows.
  const chatSnapshotRead = (
    operation: string,
    scope: { workspaceId: string; worktreeId: string },
  ): Promise<unknown> => {
    if (operation !== 'core.chat.snapshot.get')
      return Promise.reject(new Error(`Unexpected ${operation}.`));
    state.snapshotReads += 1;
    // CAN-10115: a chat read that never answers (a hung daemon).
    if (state.hungChatReads > 0) {
      state.hungChatReads -= 1;
      return new Promise<never>(() => undefined);
    }
    const route = servingRoute();
    if (route === 'daemon' && state.daemonDown)
      return Promise.reject(new Error('The agent host is unavailable.'));
    // CAN-10126: an older daemon build projects neither the tab facts nor
    // the runtime evidence; each is checked on its own. CAN-10128: a
    // CAN-10126 build projects the facts without the message count.
    const older = route === 'daemon' ? state.olderDaemon : false;
    const chats =
      state.tasks.find((task) => task.taskId === scope.worktreeId)?.chats ?? {};
    const ids = Object.keys(chats);
    const queuedIds = (chatId: string): string[] =>
      Array.from(
        { length: chats[chatId]?.queued ?? 0 },
        (_, index) => `${chatId}-q${String(index)}`,
      );
    return Promise.resolve({
      workspaceId:
        route === 'in_process' && state.misScoped
          ? 'project-other'
          : scope.workspaceId,
      worktreeId: scope.worktreeId,
      revision: 1,
      tabs: {
        activeTabId: ids[0] ?? '',
        items: ids.map((chatId) => {
          const tab = legacyTab(chatId, chats[chatId]);
          const kind = tab.kind ?? 'chat';
          const facts = projectChatTabFacts(tab);
          const withoutCount = { ...facts };
          delete withoutCount.messageCount;
          // CAN-10128: a build before the turn outcomes.
          const withoutOutcomes = { ...facts };
          delete withoutOutcomes.turnOutcomes;
          const withoutWatcherInputs = { ...facts };
          delete withoutWatcherInputs.watcherInputs;
          return {
            chatId,
            title: tab.customTitle ?? tab.title,
            kind,
            createdAt: tab.createdAt,
            ...(tab.readOnly === undefined ? {} : { readOnly: tab.readOnly }),
            ...(older === 'no_settings'
              ? {}
              : {
                  settings: {
                    model: tab.model ?? null,
                    providerId: tab.providerType ?? null,
                    executionHarness: tab.executionHarness ?? null,
                    modelSelectionMode: 'manual',
                    thinkingLevel: null,
                    speed: null,
                    planMode: false,
                    approvalMode: null,
                    interfaceMode: tab.interfaceMode ?? null,
                    customTitle: tab.customTitle ?? null,
                  },
                }),
            // CAN-10128: a host older than CAN-9138 sends no stored title.
            ...(older === 'no_stored_title' ? {} : { storedTitle: tab.title }),
            // Both hosts send facts on chat tabs only.
            ...(older === 'no_facts' || kind === 'file'
              ? {}
              : {
                  facts:
                    older === 'no_message_count'
                      ? withoutCount
                      : older === 'no_turn_outcomes'
                        ? withoutOutcomes
                        : older === 'no_watcher_inputs'
                          ? withoutWatcherInputs
                          : facts,
                }),
          };
        }),
      },
      archives: [],
      runtimeByChatId: Object.fromEntries(
        ids.map((chatId) => [
          chatId,
          {
            status: chats[chatId]?.status,
            queuedMessageIds: queuedIds(chatId),
            ...(older === 'no_queued_inputs'
              ? {}
              : {
                  queuedInputs: chatQueuedInputs(legacyRuntime(chats[chatId])),
                }),
            ...(chats[chatId]?.lastActivityAt === undefined
              ? {}
              : { lastActivityAt: chats[chatId]?.lastActivityAt }),
            ...(older !== 'no_evidence'
              ? {
                  evidence: projectChatRuntimeEvidence(
                    legacyRuntime(chats[chatId]),
                  ),
                }
              : {}),
          },
        ]),
      ),
      queue: ids
        .filter((chatId) => queuedIds(chatId).length > 0)
        .map((chatId) => ({
          chatId,
          workspaceId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          entries: queuedIds(chatId).map((id) => ({
            id,
            origin: 'desktop',
            enqueuedAtMs: 1,
          })),
        })),
    });
  };
  const MOCKED = [
    '../../project-discovery/sources',
    '../../canopy-runtime/desktop-runtime-access',
    '../../lib/terminal-driven-chat',
    '../../lib/cowork-migration-map',
    '../../pipelines/pipeline-execution-registry',
    '../bot-settings',
    '../../project-discovery/owner-policy',
    '@canopy/desktop-shared/node/agent-host-route/selector',
    '../../canopy-runtime/daemon-chat-scope-route',
    '../../lib/chat-tabs-reader',
  ];
  const mockState = (): void => {
    jest.doMock('../bot-settings', () => ({
      readBotSettings: (botId: BotId): Promise<unknown> => {
        const raw = settingsFiles.get(botId);
        if (raw === UNREADABLE)
          return Promise.reject(new Error('Settings could not be read.'));
        return Promise.resolve(
          normalizeBotSettings(raw === undefined ? undefined : JSON.parse(raw)),
        );
      },
    }));
    jest.doMock('../../project-discovery/sources', () => ({
      readProjectInventory: (): Promise<unknown> => {
        // CAN-10101: a read that never answers (a hung disk or daemon).
        if (state.hungReads > 0) {
          state.hungReads -= 1;
          return new Promise<never>(() => undefined);
        }
        return Promise.resolve({
          items: [{ id: PROJECT, type: 'single-repo' }],
        });
      },
      readProjectWorktrees: (): Promise<unknown[]> =>
        Promise.resolve(
          state.tasks.map((task) => ({
            uuid: task.taskId,
            branchName: task.taskId,
            createdAt: task.createdAt,
            ...(task.botId
              ? { createdBy: { kind: 'bot', botId: task.botId } }
              : {}),
          })),
        ),
      readProjectEntries: (): Promise<unknown> =>
        Promise.resolve({ entries: [] }),
      readOptions: (): unknown => ({ caller: { principalId: 'reader' } }),
      // CAN-10128: main's committed watcher read, which only the in-process
      // route and unserved scopes use.
      readCommittedTaskSnapshot: (
        projectId: string,
        taskId: string,
      ): Promise<unknown> => {
        state.committedReads += 1;
        const chats =
          state.tasks.find((entry) => entry.taskId === taskId)?.chats ?? {};
        return Promise.resolve({
          projectId,
          worktreeId: taskId,
          tabsFile: {
            tabs: Object.entries(chats).map(([id, chat]) =>
              legacyTab(id, chat),
            ),
          },
          runtimeByChatId: Object.fromEntries(
            Object.entries(chats).map(([id, chat]) => [
              id,
              legacyRuntime(chat),
            ]),
          ),
        });
      },
      readTaskSnapshot: (
        projectId: string,
        taskId: string,
      ): Promise<unknown> => {
        // The compatibility read refuses under the daemon route, as in
        // production; the count must not depend on it.
        if (state.route === 'daemon')
          return Promise.reject(new Error('capability_unavailable'));
        const chats =
          state.tasks.find((entry) => entry.taskId === taskId)?.chats ?? {};
        return Promise.resolve({
          projectId,
          worktreeId: taskId,
          tabsFile: {
            tabs: Object.entries(chats).map(([id, chat]) =>
              legacyTab(id, chat),
            ),
          },
          runtimeByChatId: Object.fromEntries(
            Object.entries(chats).map(([id, chat]) => [
              id,
              legacyRuntime(chat),
            ]),
          ),
          queue: Object.entries(chats)
            .filter(([, chat]) => (chat.queued ?? 0) > 0)
            .map(([chatId, chat]) => ({
              chatId,
              queue: Array.from({ length: chat.queued ?? 0 }, () => ({})),
            })),
        });
      },
    }));
    jest.doMock('../../canopy-runtime/desktop-runtime-access', () => ({
      getDesktopCanopyRuntime: (): unknown => ({
        query: (
          operation: string,
          params: {
            scope: { workspaceId: string; worktreeId: string; chatId?: string };
            before?: number;
            view?: 'turns';
          },
        ): Promise<unknown> =>
          operation === 'core.chat.transcript.page'
            ? chatTranscriptRead(params)
            : chatSnapshotRead(operation, params.scope),
      }),
    }));
    jest.doMock(
      '@canopy/desktop-shared/node/agent-host-route/selector',
      () => ({
        selectAgentHostRoute: (): string => state.watcherRoute,
      }),
    );
    // The rest of the module is real: watcher delivery's scope activity loads
    // it, and the cases here settle at the gate before that route is used.
    jest.doMock('../../canopy-runtime/daemon-chat-scope-route', () => ({
      ...jest.requireActual<object>(
        '../../canopy-runtime/daemon-chat-scope-route',
      ),
      daemonServesChatScope: (): boolean => state.watcherScopeServed,
      daemonChatScopeDecided: (): boolean => state.watcherScopeDecided,
    }));
    // CAN-10128: main's tabs file, which only the in-process route and
    // unserved scopes read, serving the same rows as the snapshot fake.
    jest.doMock('../../lib/chat-tabs-reader', () => ({
      ...jest.requireActual<typeof ChatTabsReaderModule>(
        '../../lib/chat-tabs-reader',
      ),
      readChatTabsFile: (
        _projectId: string,
        taskId: string,
      ): Promise<unknown> => {
        state.tabsFileReads += 1;
        state.onTabsFileRead?.();
        const chats =
          state.tasks.find((entry) => entry.taskId === taskId)?.chats ?? {};
        return Promise.resolve({
          tabs: Object.entries(chats).map(([id, chat]) => legacyTab(id, chat)),
        });
      },
    }));
    jest.doMock('../../lib/terminal-driven-chat', () => ({
      claudeTerminalTurnStates: (): Promise<() => undefined> =>
        Promise.resolve(() => undefined),
    }));
    jest.doMock('../../lib/cowork-migration-map', () => ({
      resolveCoworkWorkspaceId: (id: string): string => id,
    }));
    jest.doMock('../../pipelines/pipeline-execution-registry', () => ({
      getActivePipelineExecutionHandles: (): unknown[] =>
        state.runs.map((run) => ({
          id: run.worktree_id,
          getState: (): Run => run,
        })),
    }));
  };
  // A fresh main process: module state (locks, reservations) starts empty.
  const launch = async (): Promise<typeof BotWorkLimitModule> => {
    let loaded: typeof BotWorkLimitModule | undefined;
    await jest.isolateModulesAsync(async () => {
      mockState();
      loaded = await import('../bot-work-limit');
    });
    if (!loaded) throw new Error('bot-work-limit did not load.');
    return loaded;
  };
  const bot = (botId: BotId): { kind: 'bot'; botId: BotId } => ({
    kind: 'bot',
    botId,
  });
  const deferred = (): { promise: Promise<string>; resolve: () => void } => {
    let resolve = (): void => undefined;
    const promise = new Promise<string>((done) => {
      resolve = (): void => done('created');
    });
    return { promise, resolve };
  };

  beforeEach(() => {
    state.tasks = [];
    state.runs = [];
    state.hungReads = 0;
    state.route = 'flip';
    state.chatReads = 0;
    state.daemonDown = false;
    state.misScoped = false;
    state.hungChatReads = 0;
    state.snapshotReads = 0;
    state.olderDaemon = false;
    state.watcherRoute = 'in_process';
    state.watcherScopeServed = true;
    state.committedReads = 0;
    state.watcherScopeDecided = true;
    state.tabsFileReads = 0;
    state.onTabsFileRead = undefined;
    settingsFiles.clear();
  });
  afterAll(() => {
    for (const path of MOCKED) forgetDoMock(path);
  });
  // Bot settings' save route in main, writing the Bot's settings file.
  const settingsRoute = createBotSettingsHandlers({
    isTrustedSender: () => true,
    isEnabled: () => true,
    runtime: () => {
      throw new Error('not used');
    },
    readInstructions: () => Promise.resolve({ content: '', revision: 'r0' }),
    readSettings: (botId) =>
      Promise.resolve(
        normalizeBotSettings(
          settingsFiles.has(botId)
            ? JSON.parse(settingsFiles.get(botId) ?? '')
            : undefined,
        ),
      ),
    updateSettings: (botId, patch) => {
      const write = botSettingsForWrite(
        settingsFiles.get(botId) ?? null,
        patch,
      );
      settingsFiles.set(botId, write.text);
      return Promise.resolve(write.settings);
    },
    readAlwaysAllow: () => Promise.resolve(false),
    setAlwaysAllow: () => Promise.resolve(),
  });
  const ipcEvent = {} as IpcMainInvokeEvent;
  const setWorkAtOnce = (value: unknown): Promise<unknown> =>
    settingsRoute.save(ipcEvent, {
      botId: BOT,
      kind: 'workAtOnce',
      workAtOnce: value,
    });
  const working = (taskId: string): Task => ({
    taskId,
    botId: BOT,
    createdAt: OLD,
    chats: { c1: { status: 'streaming' } },
  });
  const created = (): Promise<string> => Promise.resolve('created');

  it('admits up to the Work at once saved in Bot settings, and refuses past it (CAN-10100)', async () => {
    const limit = await launch();
    expect(await settingsRoute.load(ipcEvent, { botId: BOT })).toMatchObject({
      workAtOnce: 1,
    });
    await expect(setWorkAtOnce(2)).resolves.toEqual({
      kind: 'workAtOnce',
      workAtOnce: 2,
    });
    expect(JSON.parse(settingsFiles.get(BOT) ?? '')).toMatchObject({
      workAtOnce: 2,
    });
    expect(await settingsRoute.load(ipcEvent, { botId: BOT })).toMatchObject({
      workAtOnce: 2,
    });
    state.tasks.push(working('task-1'));
    await expect(limit.admitBotStart(bot(BOT), created)).resolves.toBe(
      'created',
    );
    state.tasks.push(working('task-2'));
    const start = jest.fn(created);
    await expect(limit.admitBotStart(bot(BOT), start)).rejects.toThrow(
      SENTENCE_2,
    );
    expect(start).not.toHaveBeenCalled();
    // Only 1, 2 or 3: anything else is refused and nothing is written.
    for (const value of [0, 4, 2.5, '3', null]) {
      await expect(setWorkAtOnce(value)).rejects.toThrow(
        'Invalid Bot settings request.',
      );
    }
    expect(JSON.parse(settingsFiles.get(BOT) ?? '')).toMatchObject({
      workAtOnce: 2,
    });
    // Back to 1: the file no longer carries it.
    await expect(setWorkAtOnce(1)).resolves.toEqual({
      kind: 'workAtOnce',
      workAtOnce: 1,
    });
    expect(JSON.parse(settingsFiles.get(BOT) ?? '')).not.toHaveProperty(
      'workAtOnce',
    );
  });

  it('refuses the next start once Work at once is lowered below the running tasks (CAN-10100)', async () => {
    const limit = await launch();
    await setWorkAtOnce(3);
    state.tasks.push(working('task-1'), working('task-2'));
    await expect(limit.admitBotStart(bot(BOT), created)).resolves.toBe(
      'created',
    );
    await setWorkAtOnce(1);
    // The same process, no restart: the next admission reads the new value.
    await expect(limit.admitBotStart(bot(BOT), created)).rejects.toThrow(
      SENTENCE,
    );
  });

  it('reads Work at once at every admission; a bad or unreadable value is 1 (CAN-10100)', async () => {
    const limit = await launch();
    state.tasks.push(working('task-1'));
    settingsFiles.set(BOT, JSON.stringify({ version: 1, workAtOnce: 2 }));
    await expect(limit.admitBotStart(bot(BOT), created)).resolves.toBe(
      'created',
    );
    for (const raw of [
      JSON.stringify({ version: 1, workAtOnce: 7 }),
      JSON.stringify({ version: 1, workAtOnce: '2' }),
      UNREADABLE,
    ]) {
      settingsFiles.set(BOT, raw);
      await expect(limit.admitBotStart(bot(BOT), created)).rejects.toThrow(
        SENTENCE,
      );
    }
    // Another Bot's setting never raises this one's.
    settingsFiles.set(OTHER_BOT, JSON.stringify({ version: 1, workAtOnce: 3 }));
    settingsFiles.delete(BOT);
    await expect(limit.admitBotStart(bot(BOT), created)).rejects.toThrow(
      SENTENCE,
    );
  });

  it('refuses a Bot at its limit with the fixed sentence, before anything is created', async () => {
    const limit = await launch();
    state.tasks.push({
      taskId: 'task-running',
      botId: BOT,
      createdAt: OLD,
      chats: { c1: { status: 'streaming' } },
    });
    const start = jest.fn((): Promise<string> => Promise.resolve('created'));
    await expect(limit.admitBotStart(bot(BOT), start)).rejects.toThrow(
      SENTENCE,
    );
    expect(start).not.toHaveBeenCalled();
  });

  it('admits a Bot under its limit, and counts only its own working tasks', async () => {
    const limit = await launch();
    state.tasks.push(
      {
        taskId: 'task-done',
        botId: BOT,
        createdAt: OLD,
        chats: { c1: { status: 'completed', lastActivityAt: 1 } },
      },
      {
        taskId: 'task-other-bot',
        botId: OTHER_BOT,
        createdAt: OLD,
        chats: { c2: { status: 'streaming' } },
      },
      {
        taskId: 'task-person',
        createdAt: OLD,
        chats: { c3: { status: 'streaming' } },
      },
    );
    await expect(
      limit.admitBotStart(
        bot(BOT),
        (): Promise<string> => Promise.resolve('created'),
      ),
    ).resolves.toBe('created');
  });

  it('admits exactly one of two starts at once', async () => {
    const limit = await launch();
    const first = deferred();
    const second = jest.fn((): Promise<string> => Promise.resolve('created'));
    const a = limit.admitBotStart(bot(BOT), () => first.promise);
    const b = limit.admitBotStart(bot(BOT), second);
    await expect(b).rejects.toThrow(SENTENCE);
    expect(second).not.toHaveBeenCalled();
    first.resolve();
    await expect(a).resolves.toBe('created');
    // The start wrote its task: its stored state now holds the slot while
    // its first chat has not run, not the released reservation.
    state.tasks.push({
      taskId: 'task-first',
      botId: BOT,
      createdAt: new Date().toISOString(),
      chats: {},
    });
    await expect(limit.admitBotStart(bot(BOT), second)).rejects.toThrow(
      SENTENCE,
    );
    expect(second).not.toHaveBeenCalled();
  });

  it('frees the slot when the Bot task’s workflow run finishes', async () => {
    const limit = await launch();
    state.tasks.push({
      taskId: 'task-run',
      botId: BOT,
      createdAt: OLD,
      chats: { c1: { status: 'completed', lastActivityAt: 1 } },
    });
    state.runs.push({
      status: 'running',
      project_id: PROJECT,
      worktree_id: 'task-run',
    });
    await expect(
      limit.admitBotStart(
        bot(BOT),
        (): Promise<string> => Promise.resolve('created'),
      ),
    ).rejects.toThrow(SENTENCE);
    state.runs = [];
    await expect(
      limit.admitBotStart(
        bot(BOT),
        (): Promise<string> => Promise.resolve('created'),
      ),
    ).resolves.toBe('created');
  });

  it("never limits a person's own start or the Orchestrator", async () => {
    const limit = await launch();
    state.tasks.push({
      taskId: 'task-running',
      botId: BOT,
      createdAt: OLD,
      chats: { c1: { status: 'streaming' } },
    });
    await expect(
      limit.admitBotStart(
        undefined,
        (): Promise<string> => Promise.resolve('person'),
      ),
    ).resolves.toBe('person');
    await expect(
      limit.admitBotStart(
        bot(APP_ADVISOR_BOT_ID),
        (): Promise<string> => Promise.resolve('orchestrator'),
      ),
    ).resolves.toBe('orchestrator');
  });

  it("refuses a start whose state read hangs past its deadline, reserving nothing and freeing the Bot's lock (CAN-10101)", async () => {
    const limit = await launch();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      state.hungReads = 1;
      const hungStart = jest.fn(
        (): Promise<string> => Promise.resolve('created'),
      );
      const hung = limit.admitBotStart(bot(BOT), hungStart);
      let settled = false;
      hung
        .catch(() => undefined)
        .finally(() => {
          settled = true;
        });
      const refused = expect(hung).rejects.toBeInstanceOf(
        limit.BotAdmissionReadTimeoutError,
      );
      // Queued behind the hung read on the same Bot's lock.
      const next = limit.admitBotStart(
        bot(BOT),
        (): Promise<string> => Promise.resolve('next'),
      );
      await jest.advanceTimersByTimeAsync(
        limit.BOT_ADMISSION_READ_DEADLINE_MS - 1,
      );
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await refused;
      expect(settled).toBe(true);
      expect(hungStart).not.toHaveBeenCalled();
      // The lock is free and nothing was reserved: the next start reads
      // afresh and is admitted.
      await expect(next).resolves.toBe('next');
    } finally {
      jest.useRealTimers();
    }
  });

  it('recomputes the count from state after a restart', async () => {
    const before = await launch();
    const pending = deferred();
    let begin = (): void => undefined;
    const begun = new Promise<void>((done) => {
      begin = done;
    });
    const held = before.admitBotStart(bot(BOT), () => {
      begin();
      return pending.promise;
    });
    await begun;
    // The start wrote its task, then the app quit before its chat ran.
    state.tasks.push({
      taskId: 'task-new',
      botId: BOT,
      createdAt: new Date().toISOString(),
      chats: {},
    });
    const after = await launch();
    await expect(
      after.admitBotStart(
        bot(BOT),
        (): Promise<string> => Promise.resolve('created'),
      ),
    ).rejects.toThrow(SENTENCE);
    // Its chat ran and finished: the stored state frees the slot.
    state.tasks[0] = {
      ...state.tasks[0],
      chats: { c1: { status: 'completed', lastActivityAt: 1 } },
    };
    await expect(
      after.admitBotStart(
        bot(BOT),
        (): Promise<string> => Promise.resolve('created'),
      ),
    ).resolves.toBe('created');
    pending.resolve();
    await expect(held).resolves.toBe('created');
  });

  const startNow = (limit: typeof BotWorkLimitModule): Promise<string> =>
    limit.admitBotStart(bot(BOT), created);

  it("counts a Bot's running chats when the daemon agent host serves chat state (CAN-10110)", async () => {
    const limit = await launch();
    state.route = 'daemon';
    state.tasks.push(working('task-a'));
    await expect(startNow(limit)).rejects.toThrow(SENTENCE);
    state.tasks[0] = {
      ...state.tasks[0],
      chats: { c1: { status: 'completed', lastActivityAt: 1 } },
    };
    await expect(startNow(limit)).resolves.toBe('created');
  });

  it.each(['in_process', 'daemon'] as const)(
    'counts a chat awaiting input or holding a queued message, not one left interrupted (CAN-10110, %s route)',
    async (route) => {
      const limit = await launch();
      state.route = route;
      const task = (chat: Chat): Task => ({
        taskId: 'task-a',
        botId: BOT,
        createdAt: OLD,
        chats: { c1: chat },
      });
      state.tasks = [task({ status: 'awaiting_input' })];
      await expect(startNow(limit)).rejects.toThrow(SENTENCE);
      state.tasks = [task({ status: 'idle', lastActivityAt: 1, queued: 1 })];
      await expect(startNow(limit)).rejects.toThrow(SENTENCE);
      state.tasks = [
        task({ status: 'interrupted', lastActivityAt: 1, queued: 1 }),
      ];
      await expect(startNow(limit)).resolves.toBe('created');
    },
  );

  it('counts a task whose chat state is unreadable or mis-scoped only within its start grace (CAN-10110)', async () => {
    const limit = await launch();
    const fresh = (): Task => ({
      ...working('task-new'),
      createdAt: new Date().toISOString(),
    });
    state.route = 'daemon';
    state.daemonDown = true;
    state.tasks = [fresh()];
    await expect(startNow(limit)).rejects.toThrow(SENTENCE);
    state.tasks = [working('task-old')];
    await expect(startNow(limit)).resolves.toBe('created');
    state.route = 'in_process';
    state.daemonDown = false;
    state.misScoped = true;
    state.tasks = [fresh()];
    await expect(startNow(limit)).rejects.toThrow(SENTENCE);
    state.tasks = [working('task-old')];
    await expect(startNow(limit)).resolves.toBe('created');
  });
  // CAN-10115: `projects.list_tasks` reads each task's chats through the
  // same route-following read, with one mapping.
  type ListModules = {
    tasks: typeof TasksListModule;
    runtime: typeof RuntimeStateModule;
    chats: typeof ChatsListModule;
    target: typeof ChatTargetModule;
    transcript: typeof TranscriptReaderModule;
    lastMessage: typeof LastMessageModule;
    history: typeof HistoryModule;
    chatService: typeof ChatServiceModule;
    chatQueue: typeof ChatQueueServiceModule;
    activeChatInput: typeof ActiveChatInputModule;
    watcherDelivery: typeof WatcherChatDeliveryModule;
  };
  // Made outside `launchList`, so the mock module Jest keeps for this path
  // until the next reset does not share a scope with the modules it loads.
  const ownerPolicy = (): object => ({
    requireAuthorizedProject: (projectId: string): Promise<unknown> =>
      Promise.resolve({ projectId, type: 'code', readiness: 'ready' }),
  });
  const launchList = async (): Promise<ListModules> => {
    let loaded: ListModules | undefined;
    await jest.isolateModulesAsync(async () => {
      mockState();
      jest.doMock('../../project-discovery/owner-policy', ownerPolicy);
      loaded = {
        tasks: await import('../../project-discovery/tasks-list'),
        runtime: await import('../../project-discovery/runtime-state'),
        chats: await import('../../project-discovery/chats-list'),
        target: await import('../../project-discovery/chat-target'),
        transcript: await import('../../project-discovery/reads/transcript'),
        lastMessage: await import('../../project-discovery/reads/last-message'),
        history: await import('../../project-discovery/reads/history'),
        chatService: await import('../../services/chat-service'),
        chatQueue: await import('../../services/chat-queue-service'),
        activeChatInput: await import('../../services/active-chat-input'),
        watcherDelivery: await import('../../services/watcher-chat-delivery'),
      };
    });
    if (!loaded) throw new Error('tasks-list did not load.');
    return loaded;
  };
  const listTasks = (
    list: ListModules,
    filter: { hasRunningChats?: boolean } = {},
  ): Promise<
    Array<{
      taskId: string;
      chatCount: number;
      hasRunningChats: boolean | null;
    }>
  > =>
    list.tasks
      .listTaskRows(
        projectsListTasksActionSchema.parse({
          type: 'projects.list_tasks',
          projectId: PROJECT,
          ...filter,
        }),
        { kind: 'app_advisor', chatId: 'advisor-chat' },
      )
      .then(({ items }) =>
        items.map(({ taskId, chatCount, hasRunningChats }) => ({
          taskId,
          chatCount,
          hasRunningChats,
        })),
      );
  const listed = (taskId: string, chats: Record<string, Chat>): Task => ({
    taskId,
    createdAt: OLD,
    chats,
  });

  it('lists tasks with their running chats when the daemon agent host serves chat state (CAN-10115)', async () => {
    const list = await launchList();
    state.route = 'daemon';
    state.tasks = [
      listed('t-streaming', {
        c1: { status: 'streaming' },
        c2: { status: 'completed', lastActivityAt: 1 },
      }),
      listed('t-completed', { c1: { status: 'completed', lastActivityAt: 1 } }),
      listed('t-queued', {
        c1: { status: 'idle', lastActivityAt: 1, queued: 1 },
      }),
      listed('t-waiting-queued', {
        c1: { status: 'awaiting_input', queued: 1 },
      }),
      listed('t-waiting', { c1: { status: 'awaiting_input' } }),
      listed('t-synthesized', { c1: { status: 'idle' } }),
      listed('t-empty', {}),
    ];
    // Running is observed running only: a queued message is not running,
    // and a chat waiting on a person or with no evidence is unknown.
    await expect(listTasks(list)).resolves.toEqual([
      { taskId: 't-streaming', chatCount: 2, hasRunningChats: true },
      { taskId: 't-completed', chatCount: 1, hasRunningChats: false },
      { taskId: 't-queued', chatCount: 1, hasRunningChats: false },
      { taskId: 't-waiting-queued', chatCount: 1, hasRunningChats: false },
      { taskId: 't-waiting', chatCount: 1, hasRunningChats: null },
      { taskId: 't-synthesized', chatCount: 1, hasRunningChats: null },
      { taskId: 't-empty', chatCount: 0, hasRunningChats: false },
    ]);
  });

  it('filters by running chats with the same answer on either route (CAN-10115)', async () => {
    const list = await launchList();
    state.route = 'flip';
    state.tasks = [
      listed('t-running', { c1: { status: 'starting' } }),
      listed('t-done', {
        c1: { status: 'failed', lastActivityAt: 1, queued: 1 },
      }),
      listed('t-unknown', { c1: { status: 'idle' } }),
    ];
    // Three reads per listing on alternating routes: two listings in a row
    // serve every task from both routes under the same filter.
    const ids = (filter: { hasRunningChats: boolean }): Promise<string[]> =>
      listTasks(list, filter).then((rows) => rows.map((row) => row.taskId));
    for (const hasRunningChats of [true, true, false, false])
      await expect(ids({ hasRunningChats })).resolves.toEqual(
        hasRunningChats ? ['t-running'] : ['t-done'],
      );
  });

  it('fails the listing when a chat read fails, is mis-scoped or never answers, and reads no further task (CAN-10115)', async () => {
    const list = await launchList();
    state.route = 'daemon';
    state.daemonDown = true;
    state.tasks = [
      listed('t-a', { c1: { status: 'streaming' } }),
      listed('t-b', { c1: { status: 'streaming' } }),
    ];
    await expect(listTasks(list)).rejects.toThrow(
      'Chat state could not be read.',
    );
    // The listing ended at the failed read.
    expect(state.snapshotReads).toBe(1);
    state.daemonDown = false;
    state.route = 'in_process';
    state.misScoped = true;
    await expect(listTasks(list)).rejects.toThrow(
      'Chat state could not be read.',
    );
    state.misScoped = false;
    state.route = 'daemon';
    state.tasks = [
      listed('t-a', { c1: { status: 'streaming' } }),
      listed('t-b', { c1: { status: 'streaming' } }),
    ];
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      state.hungChatReads = 1;
      state.snapshotReads = 0;
      let settled = false;
      const hung = listTasks(list);
      hung
        .catch(() => undefined)
        .finally(() => {
          settled = true;
        });
      const refused = expect(hung).rejects.toThrow(
        'Chat state could not be read.',
      );
      const deadline = list.runtime.TASK_CHAT_READ_DEADLINE_MS;
      await jest.advanceTimersByTimeAsync(deadline - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await refused;
      await jest.advanceTimersByTimeAsync(deadline);
      // The listing ended at the overdue read: the next task is never read.
      expect(state.snapshotReads).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // CAN-10126: `projects.list_task_chats` builds its rows from the same
  // route-following read, with the row facts the core snapshot carries.
  const listChats = (
    list: ListModules,
  ): Promise<Array<Record<string, unknown>>> =>
    list.chats
      .listChatRows(
        projectsListTaskChatsActionSchema.parse({
          type: 'projects.list_task_chats',
          projectId: PROJECT,
        }),
        { kind: 'app_advisor', chatId: 'advisor-chat' },
      )
      .then((rows) =>
        rows.map(({ runtimeObservedAt, ...row }) => {
          expect(Number.isNaN(Date.parse(runtimeObservedAt))).toBe(false);
          return row;
        }),
      );
  const rowChats = (): Record<string, Chat> => ({
    // An expired session with a dropped voice message and a selection.
    c1: {
      status: 'completed',
      lastActivityAt: 1,
      tab: {
        description: 'Plan the release',
        staleSessionDetected: {
          droppedMessageText: 'hello',
          droppedFileReferences: [{ displayPath: 'a.ts', absolutePath: '/a' }],
          droppedInputMode: 'voice',
        },
        pluginSelections: {
          collectionIds: ['collection-1'],
          skillRefs: [],
          pluginRefs: [],
        },
      },
    },
    // A named chat whose turn failed when the app restarted.
    c2: {
      status: 'failed',
      tab: {
        customTitle: 'Named',
        providerType: 'claude',
        executionHarness: 'claude',
        model: 'opus',
        pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      },
      runtime: {
        error: {
          code: 'interrupted',
          message: 'Interrupted.',
          retryable: true,
          occurredAt: OLD,
        },
      },
    },
    // A queued message its live session can take as a steer.
    c3: {
      status: 'idle',
      lastActivityAt: 2,
      queued: 1,
      runtime: {
        steeringCapabilities: {
          provider: 'claude',
          generation: 'g1',
          steer: true,
          withdraw: true,
          interrupt: true,
        },
      },
    },
    // Idle with only an active turn as evidence; read-only.
    c4: {
      status: 'idle',
      tab: { readOnly: true },
      runtime: { activeTurn: { userMessageId: 'm1', startedAt: 1 } },
    },
  });
  const idleSession = {
    state: 'idle',
    expired: false,
    readOnly: false,
    canHandOff: false,
    undeliveredMessagePresent: false,
    undeliveredMessageLength: 0,
    undeliveredFileReferenceCount: 0,
  };
  const noSteer = {
    canRead: true,
    canSend: true,
    canWatch: true,
    canSteerQueuedMessage: false,
    unavailableReason: 'no_queued_message',
  };
  const expectedRows = [
    {
      projectId: PROJECT,
      taskId: 't-rows',
      chatId: 'c1',
      title: 'c1',
      description: 'Plan the release',
      createdAt: OLD,
      lastActivityAt: new Date(1).toISOString(),
      retentionState: 'retained',
      runtimeState: 'idle',
      queuedMessageCount: 0,
      hasPluginSelections: true,
      session: {
        state: 'expired',
        expired: true,
        readOnly: true,
        canHandOff: true,
        undeliveredMessagePresent: true,
        undeliveredMessageLength: 5,
        undeliveredFileReferenceCount: 1,
        undeliveredInputMode: 'voice',
      },
      capabilities: { ...noSteer, canSend: false },
    },
    {
      projectId: PROJECT,
      taskId: 't-rows',
      chatId: 'c2',
      title: 'Named',
      createdAt: OLD,
      retentionState: 'retained',
      runtimeState: 'interrupted',
      queuedMessageCount: 0,
      providerType: 'claude',
      executionHarness: 'claude',
      model: 'opus',
      hasPluginSelections: false,
      session: idleSession,
      capabilities: noSteer,
    },
    {
      projectId: PROJECT,
      taskId: 't-rows',
      chatId: 'c3',
      title: 'c3',
      createdAt: OLD,
      lastActivityAt: new Date(2).toISOString(),
      retentionState: 'retained',
      runtimeState: 'queued',
      queuedMessageCount: 1,
      session: { ...idleSession, state: 'active' },
      capabilities: {
        canRead: true,
        canSend: true,
        canWatch: true,
        canSteerQueuedMessage: true,
      },
    },
    {
      projectId: PROJECT,
      taskId: 't-rows',
      chatId: 'c4',
      title: 'c4',
      createdAt: OLD,
      retentionState: 'retained',
      runtimeState: 'idle',
      queuedMessageCount: 0,
      session: { ...idleSession, readOnly: true },
      capabilities: { ...noSteer, canSend: false },
    },
  ];

  it('lists task chats when the daemon agent host serves chat state (CAN-10126)', async () => {
    const list = await launchList();
    state.route = 'daemon';
    state.tasks = [listed('t-rows', rowChats())];
    await expect(listChats(list)).resolves.toEqual(expectedRows);
  });

  it('builds the same chat rows on either route as the chat target row (CAN-10126)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-rows', rowChats())];
    state.route = 'flip';
    await expect(listChats(list)).resolves.toEqual(expectedRows);
    await expect(listChats(list)).resolves.toEqual(expectedRows);
    // Chat targets still project the legacy snapshot (sub-slice 2): the one
    // row builder gives the same row from it.
    state.route = 'in_process';
    const snapshot = await list.runtime.readTaskRuntimeSnapshot(
      PROJECT,
      't-rows',
    );
    const targetRows = snapshot.tabsFile.tabs.map((tab) => {
      const { runtimeObservedAt, ...row } = list.chats.projectChatRow(
        PROJECT,
        't-rows',
        tab,
        snapshot,
      );
      expect(Number.isNaN(Date.parse(runtimeObservedAt))).toBe(false);
      return row;
    });
    expect(targetRows).toEqual(expectedRows);
  });

  it('fails the chat listing when an older daemon leaves out the row facts or a read fails or never answers (CAN-10126)', async () => {
    const list = await launchList();
    state.tasks = [
      listed('t-a', { c1: { status: 'streaming' } }),
      listed('t-b', { c1: { status: 'streaming' } }),
    ];
    state.route = 'daemon';
    for (const older of ['no_facts', 'no_evidence'] as const) {
      state.olderDaemon = older;
      state.snapshotReads = 0;
      await expect(listChats(list)).rejects.toThrow(
        'Chat state could not be read.',
      );
      // The listing ended at the unreadable read.
      expect(state.snapshotReads).toBe(1);
    }
    // The in-process host projects them.
    state.route = 'in_process';
    await expect(listChats(list)).resolves.toHaveLength(2);
    state.olderDaemon = false;
    state.route = 'daemon';
    state.daemonDown = true;
    await expect(listChats(list)).rejects.toThrow(
      'Chat state could not be read.',
    );
    state.daemonDown = false;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      state.hungChatReads = 1;
      state.snapshotReads = 0;
      const refused = expect(listChats(list)).rejects.toThrow(
        'Chat state could not be read.',
      );
      await jest.advanceTimersByTimeAsync(
        list.runtime.TASK_CHAT_READ_DEADLINE_MS,
      );
      await refused;
      await jest.advanceTimersByTimeAsync(
        list.runtime.TASK_CHAT_READ_DEADLINE_MS,
      );
      // The listing ended at the overdue read.
      expect(state.snapshotReads).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
  // CAN-10128: agent sends and creations read their target chats through the
  // same route-following read, as stored facts only.
  const targetChats = (): Record<string, Chat> => ({
    // An empty chat that only inherited the default model. A person renamed
    // it; agent targets carry the stored title.
    empty: {
      status: 'idle',
      tab: {
        customTitle: 'Renamed',
        providerType: 'antigravity',
        model: 'gemini',
        defaultStampModel: 'gemini',
      },
    },
    // A chat with history whose model a person chose.
    used: {
      status: 'completed',
      tab: {
        executionHarness: 'claude',
        model: 'opus',
        interfaceMode: 'claude-code',
        modelExplicitlyChosen: true,
        billingExplicitlyChosen: false,
        transcript: {
          format: 'complete-message-jsonl-v1',
          committedMessageCount: 3,
          committedByteLength: 10,
          transcriptRevision: 1,
          hasActiveSidecar: false,
        },
      },
    },
    stale: {
      status: 'idle',
      tab: { staleSessionDetected: { droppedMessageText: 'hello' } },
    },
    archived: { status: 'idle', tab: { readOnly: true } },
    file: { status: 'idle', tab: { kind: 'file' } },
  });
  const reuseOf = (
    chat: Partial<RuntimeStateModule.ReusableChatFacts>,
  ): RuntimeStateModule.ReusableChatFacts => ({
    kind: 'chat',
    messageCount: 0,
    interfaceMode: undefined,
    model: undefined,
    defaultStampModel: undefined,
    harness: undefined,
    ...chat,
  });
  const expectedTargets = {
    // The file tab counts toward the starter check, never as a target.
    tabCount: 5,
    targets: [
      {
        chatId: 'empty',
        title: 'empty',
        acceptsInput: true,
        executionHarness: undefined,
        reuse: reuseOf({
          model: 'gemini',
          defaultStampModel: 'gemini',
          harness: 'antigravity',
        }),
      },
      {
        chatId: 'used',
        title: 'used',
        acceptsInput: true,
        executionHarness: 'claude',
        reuse: reuseOf({
          messageCount: 3,
          interfaceMode: 'claude-code',
          model: 'opus',
          harness: 'claude',
          modelExplicitlyChosen: true,
          billingExplicitlyChosen: false,
        }),
      },
      {
        chatId: 'stale',
        title: 'stale',
        acceptsInput: false,
        executionHarness: undefined,
        reuse: reuseOf({}),
      },
      {
        chatId: 'archived',
        title: 'archived',
        acceptsInput: false,
        executionHarness: undefined,
        reuse: reuseOf({}),
      },
    ],
  };
  const sendTarget = (
    list: ListModules,
    chatId: string,
  ): Promise<ChatTargetModule.AuthorizedChatTarget> =>
    list.target.resolveAuthorizedChatTarget(
      { projectId: PROJECT, taskId: 't-send', chatId },
      { kind: 'app_advisor', chatId: 'advisor-chat' },
    );

  it('reads the agent target that sends, steers, schedules and creations share on either route (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-send', targetChats())];
    for (const route of ['daemon', 'in_process', 'flip', 'flip'] as const) {
      state.route = route;
      // Each pass reads an even number of times: shift the second `flip`
      // pass so each read is served by the other route this time.
      if (route === 'flip') state.chatReads += 1;
      await expect(
        list.runtime.readTaskChatTargets(PROJECT, 't-send'),
      ).resolves.toEqual(expectedTargets);
      await expect(sendTarget(list, 'empty')).resolves.toEqual({
        address: { projectId: PROJECT, taskId: 't-send', chatId: 'empty' },
        projectType: 'code',
        scope: { workspaceId: PROJECT, worktreeId: 't-send', chatId: 'empty' },
        title: 'empty',
        acceptsInput: true,
      });
      // An expired session or an archived chat takes no agent message.
      for (const chatId of ['stale', 'archived'])
        await expect(sendTarget(list, chatId)).resolves.toMatchObject({
          acceptsInput: false,
        });
      // A file tab or an unknown chat is not a chat of the task.
      for (const chatId of ['file', 'missing'])
        await expect(sendTarget(list, chatId)).rejects.toThrow(
          'Chat was not found.',
        );
    }
    // A task outside the project's discoverable tasks is refused first.
    await expect(
      list.target.resolveAuthorizedChatTarget(
        { projectId: PROJECT, taskId: 't-other', chatId: 'empty' },
        { kind: 'app_advisor', chatId: 'advisor-chat' },
      ),
    ).rejects.toThrow('Task was not found.');
  });

  it('refuses agent targets when an older daemon leaves out their facts or a read fails or never answers (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-send', targetChats())];
    state.route = 'daemon';
    for (const older of [
      'no_facts',
      'no_message_count',
      'no_settings',
      'no_stored_title',
    ] as const) {
      state.olderDaemon = older;
      await expect(
        list.runtime.readTaskChatTargets(PROJECT, 't-send'),
      ).rejects.toThrow('Chat state could not be read.');
      await expect(sendTarget(list, 'empty')).rejects.toThrow(
        'Chat state could not be read.',
      );
    }
    // The in-process host projects them.
    state.route = 'in_process';
    await expect(sendTarget(list, 'empty')).resolves.toMatchObject({
      acceptsInput: true,
    });
    state.olderDaemon = false;
    state.route = 'daemon';
    state.daemonDown = true;
    await expect(sendTarget(list, 'empty')).rejects.toThrow(
      'Chat state could not be read.',
    );
    state.daemonDown = false;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      state.hungChatReads = 1;
      const refused = expect(sendTarget(list, 'empty')).rejects.toThrow(
        'Chat state could not be read.',
      );
      await jest.advanceTimersByTimeAsync(
        list.runtime.TASK_CHAT_READ_DEADLINE_MS,
      );
      await refused;
    } finally {
      jest.useRealTimers();
    }
  });

  // CAN-10128: the project reads resolve their chat and page its transcript
  // through the same route-following reads. A hidden host row sits between
  // the prompt and the reply, and is a final row of the turn.
  const settled = (
    turnOutcome: 'completed' | 'failed',
    turnSettledAt: number,
  ): ChatInputAttempt<ChatSendMessageRequest> => ({
    id: `attempt-${String(turnSettledAt)}`,
    generation: 'g1',
    provider: 'claude',
    createdAt: 1,
    rootUserMessageId: 'u1',
    turnOutcome,
    turnSettledAt,
  });
  const readChats = (): Record<string, Chat> => ({
    replied: {
      status: 'completed',
      tab: {
        inputDelivery: {
          version: 1,
          epoch: 1,
          rows: [
            {
              id: 'row-1',
              revision: 1,
              createdAt: 1,
              state: 'sending',
              text: 'question',
              payload: {
                projectId: PROJECT,
                worktreeId: 't-read',
                chatId: 'replied',
                userMessageId: 'u1',
                text: 'question',
              },
              settingsKey: 'settings',
              // A retried turn: its latest settlement is the outcome.
              attempts: [settled('failed', 9), settled('completed', 5)],
            },
          ],
        },
      },
      transcript: {
        rows: [
          {
            id: 'u0',
            role: 'user',
            timestamp: 0,
            blocks: [{ type: 'text', text: 'earlier' }],
          },
          {
            id: 'u1',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'question' }],
          },
          {
            id: 'h1',
            role: 'user',
            timestamp: 2,
            hidden: true,
            blocks: [{ type: 'text', text: 'host context' }],
          },
          {
            id: 'a1',
            role: 'assistant',
            timestamp: 3,
            blocks: [{ type: 'text', text: 'reply' }],
          },
        ],
        // Each row's turn is its own, so an ordinal off by one reads the
        // other turn.
        turns: [
          { id: 'u0', start: 0, end: 1, complete: true, finalMessageIds: [] },
          {
            id: 'u1',
            start: 1,
            end: 4,
            complete: true,
            finalMessageIds: ['h1', 'a1'],
          },
        ],
      },
    },
  });
  const readTarget = (
    list: ListModules,
  ): Promise<ChatTargetModule.AuthorizedChatRead> =>
    list.target.resolveAuthorizedChatRead(
      { projectId: PROJECT, taskId: 't-read', chatId: 'replied' },
      { kind: 'app_advisor', chatId: 'advisor-chat' },
    );
  const lastMessages = async (
    list: ListModules,
  ): Promise<{
    user: string | undefined;
    userTurn: string | undefined;
    agent: string | undefined;
    disposition: string | undefined;
  }> => {
    const context = await readTarget(list);
    const reader = (): TranscriptReaderModule.TranscriptReader =>
      new list.transcript.TranscriptReader(context);
    const user = await list.lastMessage.getLastUserMessage(reader(), context);
    const agent = await list.lastMessage.getLastAgentResponse(
      reader(),
      context,
    );
    return {
      user: user.message?.text,
      userTurn: user.message?.turnId,
      agent: agent.message?.text,
      disposition: agent.terminalDisposition,
    };
  };

  it('reads the last user message and agent response on either route (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-read', readChats())];
    for (const route of ['daemon', 'in_process', 'flip', 'flip'] as const) {
      state.route = route;
      if (route === 'flip') state.chatReads += 1;
      await expect(lastMessages(list)).resolves.toEqual({
        user: 'question',
        userTurn: 'u1',
        agent: 'reply',
        disposition: 'failed',
      });
      // History pages back across the hidden row; the cursor keeps raw
      // positions.
      const context = await readTarget(list);
      const scan = await list.history.readHistory(
        { pageSize: 2, order: 'desc' },
        new list.transcript.TranscriptReader(context),
        context,
      );
      expect(
        scan.result.items.map(({ text, turnId }) => ({ text, turnId })),
      ).toEqual([
        { text: 'reply', turnId: 'u1' },
        { text: 'question', turnId: 'u1' },
      ]);
      expect(scan.next).toEqual({ before: 2, offset: 1 });
    }
  });

  it('refuses the reads when an older daemon leaves out turn outcomes or hidden-row ordinals (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-read', readChats())];
    state.route = 'daemon';
    state.olderDaemon = 'no_turn_outcomes';
    await expect(readTarget(list)).rejects.toThrow(
      'Chat state could not be read.',
    );
    // A raw page that dropped a hidden row without naming its ordinals.
    state.olderDaemon = 'no_raw_ordinals';
    await expect(lastMessages(list)).rejects.toThrow(
      'Chat transcript could not be read.',
    );
    state.route = 'in_process';
    await expect(lastMessages(list)).resolves.toMatchObject({
      user: 'question',
    });
    state.olderDaemon = false;
    state.route = 'daemon';
    state.daemonDown = true;
    await expect(readTarget(list)).rejects.toThrow(
      'Chat state could not be read.',
    );
  });

  // CAN-10128: App Advisor chat watchers read a task's input ledger evidence
  // and queued inputs through the daemon route when it serves the scope, and
  // through main's committed read otherwise; both through the production
  // reducers, so this fake changes when they do.
  const request = (userMessageId: string): ChatSendMessageRequest => ({
    projectId: PROJECT,
    worktreeId: 't-watch',
    chatId: 'watched',
    userMessageId,
    text: '',
  });
  type LedgerRow = NonNullable<
    PersistedChatTab['inputDelivery']
  >['rows'][number];
  type LedgerAttempt = LedgerRow['attempts'][number];
  const ledgerRow = (
    id: string,
    createdAt: number,
    attempts: Array<Partial<LedgerAttempt>>,
  ): LedgerRow => ({
    id,
    revision: 1,
    createdAt,
    state: 'picked-up',
    text: '',
    payload: request(id),
    settingsKey: 'k',
    attempts: attempts.map((attempt, index) => ({
      id: `${id}-a${String(index)}`,
      generation: 'g',
      provider: 'claude',
      createdAt,
      ...attempt,
    })),
  });
  const watchedChats = (
    rows: LedgerRow[],
    marker?: string,
  ): Record<string, Chat> => ({
    watched: {
      status: 'idle',
      tab: {
        inputDelivery: { version: 1, epoch: 1, rows },
        ...(marker === undefined
          ? {}
          : { newChatStartedWatcherFiredAt: marker }),
      },
      runtime: {
        queuedMessages: [
          {
            id: 'q1',
            request: request('u4'),
            origin: 'desktop',
            enqueuedAtMs: 1,
          },
        ],
      },
    },
  });
  // u1 started the chat and completed; u2 steered into u1; u3 failed twice.
  const watchedRows = (): LedgerRow[] => [
    ledgerRow('u3', 400, [
      { rootUserMessageId: 'u3', turnOutcome: 'failed', turnSettledAt: 450 },
      { rootUserMessageId: 'u3', turnOutcome: 'failed', turnSettledAt: 500 },
    ]),
    ledgerRow('u1', 100, [
      {
        rootUserMessageId: 'u1',
        admittedAt: 110,
        turnOutcome: 'completed',
        turnSettledAt: 200,
      },
    ]),
    ledgerRow('u2', 300, [
      { rootUserMessageId: 'u1', turnOutcome: 'completed', turnSettledAt: 350 },
    ]),
  ];
  const expectedWatched = (occurredAt: number): unknown => [
    {
      chatId: 'watched',
      createdAt: OLD,
      inputs: {
        start: { inputId: 'u1', occurredAt },
        rows: [
          {
            inputId: 'u3',
            acceptedAt: 400,
            settled: [
              { outcome: 'failed', settledAt: 450 },
              { outcome: 'failed', settledAt: 500 },
            ],
          },
          { inputId: 'u2', acceptedAt: 300, settled: [] },
          {
            inputId: 'u1',
            acceptedAt: 100,
            settled: [{ outcome: 'completed', settledAt: 200 }],
          },
        ],
        truncated: false,
      },
      queuedInputs: [{ queueId: 'q1', inputId: 'u4' }],
    },
  ];

  it('reads watcher chats from the daemon route or the committed read with the same evidence (CAN-10128)', async () => {
    const list = await launchList();
    const marker = new Date(105).toISOString();
    state.tasks = [listed('t-watch', watchedChats(watchedRows(), marker))];
    // In process the watchers keep the committed read, never the dispatcher.
    state.watcherRoute = 'in_process';
    await expect(
      list.runtime.readTaskWatcherChats(PROJECT, 't-watch'),
    ).resolves.toEqual(expectedWatched(105));
    expect(state.snapshotReads).toBe(0);
    expect(state.committedReads).toBe(1);
    // Under the daemon route either host's projection gives the same answer.
    state.watcherRoute = 'daemon';
    for (const route of ['daemon', 'in_process'] as const) {
      state.route = route;
      await expect(
        list.runtime.readTaskWatcherChats(PROJECT, 't-watch'),
      ).resolves.toEqual(expectedWatched(105));
    }
    expect(state.committedReads).toBe(1);
    // Without a parsable marker the start is the first input's admission.
    state.tasks = [listed('t-watch', watchedChats(watchedRows(), 'garbled'))];
    await expect(
      list.runtime.readTaskWatcherChats(PROJECT, 't-watch'),
    ).resolves.toEqual(expectedWatched(110));
    // A first input that steered into another root is no start evidence.
    state.tasks = [
      listed(
        't-watch',
        watchedChats([
          ledgerRow('s0', 50, [{ rootUserMessageId: 'u1', admittedAt: 60 }]),
          ...watchedRows(),
        ]),
      ),
    ];
    const [steered] = await list.runtime.readTaskWatcherChats(
      PROJECT,
      't-watch',
    );
    expect(steered?.inputs.start).toBeNull();
    // A long chat keeps only the newest inputs and says so.
    const many = Array.from(
      { length: CHAT_WATCHER_INPUT_LIMIT + 1 },
      (_, index) =>
        ledgerRow(`m${String(index)}`, 1_000 + index, [
          { rootUserMessageId: `m${String(index)}`, admittedAt: 1_000 + index },
        ]),
    );
    state.tasks = [listed('t-watch', watchedChats(many))];
    const [long] = await list.runtime.readTaskWatcherChats(PROJECT, 't-watch');
    expect(long?.inputs.truncated).toBe(true);
    expect(long?.inputs.rows).toHaveLength(CHAT_WATCHER_INPUT_LIMIT);
    expect(long?.inputs.rows[0]?.inputId).toBe(
      `m${String(CHAT_WATCHER_INPUT_LIMIT)}`,
    );
    // The start is the first input, even when the window left it out.
    expect(long?.inputs.start).toEqual({ inputId: 'm0', occurredAt: 1_000 });
    // Main's own committed read keeps the whole ledger; only the wire is capped.
    state.watcherRoute = 'in_process';
    const [whole] = await list.runtime.readTaskWatcherChats(PROJECT, 't-watch');
    expect(whole?.inputs.truncated).toBe(false);
    expect(whole?.inputs.rows).toHaveLength(CHAT_WATCHER_INPUT_LIMIT + 1);
    // A scope the daemon does not serve (cowork, a Bot) keeps the committed
    // read under the daemon route, so its watchers never see the refusal.
    state.watcherRoute = 'daemon';
    state.watcherScopeServed = false;
    state.daemonDown = true;
    const reads = state.snapshotReads;
    await expect(
      list.runtime.readTaskWatcherChats(PROJECT, 't-watch'),
    ).resolves.toHaveLength(1);
    expect(state.snapshotReads).toBe(reads);
  });

  it('refuses watcher chat reads when an older daemon leaves out their facts or a read fails (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-watch', watchedChats(watchedRows()))];
    state.watcherRoute = 'daemon';
    state.route = 'daemon';
    for (const older of [
      'no_facts',
      'no_watcher_inputs',
      'no_queued_inputs',
    ] as const) {
      state.olderDaemon = older;
      await expect(
        list.runtime.readTaskWatcherChats(PROJECT, 't-watch'),
      ).rejects.toThrow('Chat state could not be read.');
    }
    state.olderDaemon = false;
    state.daemonDown = true;
    await expect(
      list.runtime.readTaskWatcherChats(PROJECT, 't-watch'),
    ).rejects.toThrow('Chat state could not be read.');
    // In process the committed read answers regardless.
    state.watcherRoute = 'in_process';
    await expect(
      list.runtime.readTaskWatcherChats(PROJECT, 't-watch'),
    ).resolves.toHaveLength(1);
    expect(state.snapshotReads).toBe(4);
  });

  // CAN-10128: the pipeline and automation chat checks (an automation's
  // target chat, a pipeline send's chat) read a task's tabs through the same
  // route choice as the watchers: the daemon for a scope it serves, main's
  // tabs file otherwise, and never main's store for an undecided scope.
  it('routes readTaskTabs, the pipeline and automation chat checks, to the daemon or main alike (CAN-10128)', async () => {
    const list = await launchList();
    const chats: Record<string, Chat> = {
      open: { status: 'idle' },
      archived: { status: 'idle', tab: { readOnly: true } },
      notes: { status: 'idle', tab: { kind: 'file' } },
    };
    state.tasks = [listed('t-tabs', chats)];
    const expected = [
      { chatId: 'open', kind: 'chat', readOnly: false },
      { chatId: 'archived', kind: 'chat', readOnly: true },
      { chatId: 'notes', kind: 'file', readOnly: false },
    ];
    // In process: main's tabs file, never the dispatcher.
    state.watcherRoute = 'in_process';
    await expect(list.runtime.readTaskTabs(PROJECT, 't-tabs')).resolves.toEqual(
      expected,
    );
    expect(state.tabsFileReads).toBe(1);
    expect(state.snapshotReads).toBe(0);
    // Under the daemon route either host's projection gives the same answer,
    // and main's tabs file is not read.
    state.watcherRoute = 'daemon';
    for (const route of ['daemon', 'in_process'] as const) {
      state.route = route;
      await expect(
        list.runtime.readTaskTabs(PROJECT, 't-tabs'),
      ).resolves.toEqual(expected);
    }
    expect(state.tabsFileReads).toBe(1);
    expect(state.snapshotReads).toBe(2);
    // A failed, mis-scoped or hung read is unreadable, never an empty task.
    state.route = 'daemon';
    state.daemonDown = true;
    await expect(list.runtime.readTaskTabs(PROJECT, 't-tabs')).rejects.toThrow(
      'Chat state could not be read.',
    );
    state.daemonDown = false;
    state.route = 'in_process';
    state.misScoped = true;
    await expect(list.runtime.readTaskTabs(PROJECT, 't-tabs')).rejects.toThrow(
      'Chat state could not be read.',
    );
    state.misScoped = false;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      state.hungChatReads = 1;
      const hung = list.runtime.readTaskTabs(PROJECT, 't-tabs');
      const settled = expect(hung).rejects.toThrow(
        'Chat state could not be read.',
      );
      await jest.advanceTimersByTimeAsync(
        list.runtime.TASK_CHAT_READ_DEADLINE_MS,
      );
      await settled;
    } finally {
      jest.useRealTimers();
    }
    // Before the registry decides the scope, the read is unreadable: neither
    // the daemon nor main's store answers. Watchers share the rule.
    state.watcherScopeServed = false;
    state.watcherScopeDecided = false;
    const reads = state.snapshotReads;
    await expect(list.runtime.readTaskTabs(PROJECT, 't-tabs')).rejects.toThrow(
      'Chat state could not be read.',
    );
    await expect(
      list.runtime.readTaskWatcherChats(PROJECT, 't-tabs'),
    ).rejects.toThrow('Chat state could not be read.');
    expect(state.snapshotReads).toBe(reads);
    expect(state.tabsFileReads).toBe(1);
    expect(state.committedReads).toBe(0);
    // Once decided, a scope the daemon does not serve (cowork, a Bot) keeps
    // main's tabs file under the daemon route, so it never sees the refusal.
    state.watcherScopeDecided = true;
    state.watcherScopeServed = false;
    state.daemonDown = true;
    await expect(list.runtime.readTaskTabs(PROJECT, 't-tabs')).resolves.toEqual(
      expected,
    );
    expect(state.tabsFileReads).toBe(2);
    expect(state.snapshotReads).toBe(reads);
  });

  // CAN-10128: every reader of `buildExistingTabDispatchOptions` goes
  // through one gate (its callers include pipelines,
  // automations, watcher delivery, delegation, the queue, usage-limit and
  // auth resumes and split agents). Main's tabs file answers only when it is
  // the authority; a daemon-served chat gets its presence and archive answer
  // from the core snapshot and its settings refused, never read from main's
  // store.
  it('gates chat dispatch settings reads on the daemon chat route (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [
      listed('t-set', {
        open: { status: 'idle' },
        archived: { status: 'idle', tab: { readOnly: true } },
        notes: { status: 'idle', tab: { kind: 'file' } },
      }),
    ];
    const route = (
      chatId: string,
    ): ReturnType<typeof list.runtime.routeTaskChatSettingsRead> =>
      list.runtime.routeTaskChatSettingsRead(PROJECT, 't-set', chatId);
    // In process: main's store is the authority, and nothing else is read.
    state.watcherRoute = 'in_process';
    await expect(route('open')).resolves.toEqual({ kind: 'main' });
    expect(list.runtime.taskChatSettingsReadByMain(PROJECT, 't-set')).toBe(
      true,
    );
    expect(state.tabsFileReads).toBe(0);
    expect(state.snapshotReads).toBe(0);
    // Under the daemon route either answering host gives the same answers.
    state.watcherRoute = 'daemon';
    for (const host of ['daemon', 'in_process'] as const) {
      state.route = host;
      await expect(route('open')).resolves.toEqual({
        kind: 'settings_unserved',
      });
      await expect(route('archived')).resolves.toEqual({ kind: 'read_only' });
      await expect(route('notes')).resolves.toEqual({ kind: 'missing' });
      await expect(route('gone')).resolves.toEqual({ kind: 'missing' });
    }
    expect(state.snapshotReads).toBe(8);
    expect(state.tabsFileReads).toBe(0);
    // A polling caller (the usage-limit resume preview) skips a served chat
    // without a read.
    expect(list.runtime.taskChatSettingsReadByMain(PROJECT, 't-set')).toBe(
      false,
    );
    expect(state.snapshotReads).toBe(8);
    // The settings reads refuse through the gate with fixed text, never
    // reading main's store.
    const unserved = {
      code: 'missing_capability',
      message:
        "This chat's settings are not served by the background service yet.",
    };
    await expect(
      list.chatService.buildExistingTabDispatchOptions(
        PROJECT,
        't-set',
        'open',
      ),
    ).rejects.toMatchObject(unserved);
    await expect(
      list.chatService.assertTerminalChatAcceptsSettings(
        { projectId: PROJECT, worktreeId: 't-set', chatId: 'open' },
        { model: 'other' },
      ),
    ).rejects.toMatchObject(unserved);
    await expect(
      list.chatService.buildExistingTabDispatchOptions(
        PROJECT,
        't-set',
        'gone',
      ),
    ).rejects.toThrow(list.chatService.ExistingTabDispatchTargetNotFoundError);
    await expect(
      list.chatService.buildExistingTabDispatchOptions(
        PROJECT,
        't-set',
        'archived',
      ),
    ).rejects.toThrow(list.chatService.TARGET_CHAT_READONLY_MESSAGE);
    // Watcher delivery takes the gate's answer before main's recovered
    // store: a served chat's delivery stays pending (refused, not dropped),
    // and only a missing or archived chat is gone.
    const deliver = (
      chatId: string,
    ): ReturnType<
      typeof list.watcherDelivery.deliverGeneratedWatcherMessageToChat
    > =>
      list.watcherDelivery.deliverGeneratedWatcherMessageToChat({
        projectId: PROJECT,
        worktreeId: 't-set',
        chatId,
        userMessageId: `watcher-${chatId}`,
        text: 'Watcher fired.',
      });
    const beforeDeliveries = state.snapshotReads;
    await expect(deliver('open')).rejects.toMatchObject(unserved);
    await expect(deliver('archived')).resolves.toBe('parent_gone');
    await expect(deliver('gone')).resolves.toBe('parent_gone');
    // The gate answered each one, not main's recovered store.
    expect(state.snapshotReads).toBe(beforeDeliveries + 3);
    expect(state.tabsFileReads).toBe(0);
    // A mis-scoped answer is unreadable, never a missing chat.
    state.misScoped = true;
    await expect(route('gone')).rejects.toThrow(
      'Chat state could not be read.',
    );
    state.misScoped = false;
    // A failed or hung read is unreadable, never a missing chat.
    state.route = 'daemon';
    state.daemonDown = true;
    await expect(route('open')).rejects.toThrow(
      'Chat state could not be read.',
    );
    state.daemonDown = false;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      state.hungChatReads = 1;
      const settled = expect(route('open')).rejects.toThrow(
        'Chat state could not be read.',
      );
      await jest.advanceTimersByTimeAsync(
        list.runtime.TASK_CHAT_READ_DEADLINE_MS,
      );
      await settled;
    } finally {
      jest.useRealTimers();
    }
    // An undecided scope is unreadable without any read.
    state.watcherScopeServed = false;
    state.watcherScopeDecided = false;
    const reads = state.snapshotReads;
    await expect(route('open')).rejects.toThrow(
      'Chat state could not be read.',
    );
    expect(() =>
      list.runtime.taskChatSettingsReadByMain(PROJECT, 't-set'),
    ).toThrow('Chat state could not be read.');
    expect(state.snapshotReads).toBe(reads);
    // A scope the daemon does not serve stays main's, even with it down.
    state.watcherScopeDecided = true;
    state.watcherScopeServed = false;
    state.daemonDown = true;
    await expect(route('open')).resolves.toEqual({ kind: 'main' });
    expect(list.runtime.taskChatSettingsReadByMain(PROJECT, 't-set')).toBe(
      true,
    );
    expect(state.snapshotReads).toBe(reads);
    expect(state.tabsFileReads).toBe(0);
  });

  // CAN-10147: the committed-plugin read and the one gated tab read behind
  // the dispatch and composer options take the same gate. A served chat
  // refuses (the queue parks it), a missing or archived one answers no tab,
  // and a route that moves while main's file is read refuses its answer.
  it('gates committed plugin reads and re-checks the route after main reads (CAN-10147)', async () => {
    const list = await launchList();
    state.tasks = [
      listed('t-set', {
        open: { status: 'idle' },
        archived: { status: 'idle', tab: { readOnly: true } },
      }),
    ];
    const committed = (
      chatId: string,
    ): ReturnType<typeof list.chatQueue.readCommittedPluginSelections> =>
      list.chatQueue.readCommittedPluginSelections({
        projectId: PROJECT,
        worktreeId: 't-set',
        chatId,
      });
    const unserved = {
      code: 'missing_capability',
      message:
        "This chat's settings are not served by the background service yet.",
    };
    // In process: main's tabs file answers, as before.
    state.watcherRoute = 'in_process';
    // The fake tab has no plugin fields; a found tab answers an object.
    await expect(committed('open')).resolves.toEqual({});
    await expect(committed('gone')).resolves.toBeUndefined();
    expect(state.tabsFileReads).toBe(2);
    await expect(
      list.chatService.readExistingTabDispatch(PROJECT, 't-set', 'open'),
    ).resolves.toMatchObject({ tab: { id: 'open' } });
    expect(state.tabsFileReads).toBe(3);
    // Under the daemon route a served chat refuses; missing and archived
    // answer no tab. Main's file is never read.
    state.watcherRoute = 'daemon';
    state.route = 'daemon';
    await expect(committed('open')).rejects.toBeInstanceOf(
      list.runtime.TaskChatSettingsUnservedError,
    );
    await expect(committed('open')).rejects.toMatchObject(unserved);
    await expect(committed('archived')).resolves.toBeUndefined();
    await expect(committed('gone')).resolves.toBeUndefined();
    expect(state.tabsFileReads).toBe(3);
    // The workspace registry hands the scope to the daemon while main's file
    // is read: both reads refuse instead of answering main's copy.
    state.watcherScopeServed = false;
    state.onTabsFileRead = (): void => {
      state.watcherScopeServed = true;
    };
    await expect(committed('open')).rejects.toMatchObject(unserved);
    state.watcherScopeServed = false;
    await expect(
      list.chatService.buildExistingTabDispatchOptions(
        PROJECT,
        't-set',
        'open',
      ),
    ).rejects.toMatchObject(unserved);
    // The scope becomes undecided during the read: unreadable, never main's.
    state.watcherScopeServed = false;
    state.onTabsFileRead = (): void => {
      state.watcherScopeDecided = false;
    };
    await expect(
      list.chatService.readExistingTabDispatch(PROJECT, 't-set', 'open'),
    ).rejects.toThrow('Chat state could not be read.');
    expect(state.tabsFileReads).toBe(6);
  });

  // CAN-10128: App Advisor watcher sources normalize a project chat address
  // through the agent target read, never the compatibility snapshot the
  // daemon route refuses. Only the address is used, so an archived or
  // expired chat still resolves.
  it('resolves canonical chat addresses through the agent target read on either route (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-send', targetChats())];
    // Its lazy imports load after the isolated launch, under the same global
    // `jest.doMock` fakes, as the chat service case above does.
    const resolve = (
      chatId: string,
    ): ReturnType<typeof list.activeChatInput.resolveCanonicalChatAddress> =>
      list.activeChatInput.resolveCanonicalChatAddress({
        projectId: PROJECT,
        worktreeId: 't-send',
        chatId,
      });
    for (const route of ['daemon', 'in_process', 'flip', 'flip'] as const) {
      state.route = route;
      if (route === 'flip') state.chatReads += 1;
      for (const chatId of ['empty', 'stale', 'archived'])
        await expect(resolve(chatId)).resolves.toEqual({
          projectId: PROJECT,
          taskId: 't-send',
          chatId,
        });
      for (const chatId of ['file', 'missing'])
        await expect(resolve(chatId)).rejects.toThrow('Chat was not found.');
    }
    // Unreadable is an error, never a chat or no chat.
    state.route = 'daemon';
    state.olderDaemon = 'no_facts';
    await expect(resolve('empty')).rejects.toThrow(
      'Chat state could not be read.',
    );
    state.olderDaemon = false;
    state.daemonDown = true;
    await expect(resolve('empty')).rejects.toThrow(
      'Chat state could not be read.',
    );
  });

  it('decides committedChatReadsCore on ownerDecisionScope for legacy standalone-chat scopes (CAN-9910 FU-14938)', async () => {
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    const tempDir = await mkdtemp(join(tmpdir(), 'can-9910-fu14938-'));
    process.env.CANOPY_DATA_DIR = tempDir;
    const localMocks = [
      '@canopy/desktop-shared/node/agent-host-route/selector',
      '../../canopy-runtime/desktop-runtime-access',
      '../../lib/workspace-registry',
      '../../lib/chat-tabs-reader',
      '../../lib/terminal-driven-chat',
      '../../project-discovery/sources',
    ];
    for (const path of MOCKED) forgetDoMock(path);
    jest.resetModules();
    try {
      await jest.isolateModulesAsync(async () => {
        let route: 'daemon' | 'in_process' = 'daemon';
        let registryComplete = false;
        const workspaceTypes: Record<string, 'single-repo' | 'cowork'> = {
          'project-1': 'single-repo',
          'cowork-typed': 'cowork',
        };
        const daemonSnapshotQueries = jest.fn(
          (
            _operation: string,
            params: { scope: { workspaceId: string; worktreeId: string } },
          ): Promise<unknown> =>
            Promise.resolve({
              workspaceId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
              tabs: {
                items: [
                  {
                    chatId: 'tab-daemon',
                    kind: 'chat',
                    readOnly: false,
                    createdAt: 100,
                    facts: {
                      watcherInputs: {
                        start: { inputId: 'u1', occurredAt: 100 },
                        rows: [{ inputId: 'u1', acceptedAt: 100, settled: [] }],
                        truncated: false,
                      },
                    },
                  },
                  {
                    chatId: 'tab-archived',
                    kind: 'chat',
                    readOnly: true,
                    createdAt: 101,
                    facts: {
                      watcherInputs: {
                        start: null,
                        rows: [],
                        truncated: false,
                      },
                    },
                  },
                ],
              },
              runtimeByChatId: {
                'tab-daemon': {
                  queuedInputs: [{ queueId: 'q1', inputId: 'u2' }],
                },
              },
            }),
        );
        const readChatTabsFile = jest.fn(
          (): Promise<{ tabs: Array<{ id: string; kind: 'chat' }> }> =>
            Promise.resolve({ tabs: [{ id: 'tab-main', kind: 'chat' }] }),
        );
        const readCommittedTaskSnapshot = jest.fn(
          (
            projectId: string,
            worktreeId: string,
          ): Promise<{
            projectId: string;
            worktreeId: string;
            tabsFile: { tabs: [] };
            runtimeByChatId: Record<string, never>;
          }> =>
            Promise.resolve({
              projectId,
              worktreeId,
              tabsFile: { tabs: [] },
              runtimeByChatId: {},
            }),
        );

        jest.doMock(
          '@canopy/desktop-shared/node/agent-host-route/selector',
          () => ({
            selectAgentHostRoute: (): 'daemon' | 'in_process' => route,
          }),
        );
        jest.doMock('../../canopy-runtime/desktop-runtime-access', () => ({
          getDesktopCanopyRuntime: (): {
            query: typeof daemonSnapshotQueries;
          } => ({
            query: daemonSnapshotQueries,
          }),
        }));
        jest.doMock('../../lib/workspace-registry', () => ({
          ...jest.requireActual<object>('../../lib/workspace-registry'),
          getWorkspaceType: (
            projectId: string,
          ): 'single-repo' | 'cowork' | null =>
            workspaceTypes[projectId] ?? null,
          hasCompleteWorkspaceRegistryIndex: (): boolean => registryComplete,
        }));
        jest.doMock('../../lib/chat-tabs-reader', () => ({
          ...jest.requireActual<typeof ChatTabsReaderModule>(
            '../../lib/chat-tabs-reader',
          ),
          readChatTabsFile,
        }));
        jest.doMock('../../lib/terminal-driven-chat', () => ({
          claudeTerminalTurnStates: (): Promise<() => undefined> =>
            Promise.resolve(() => undefined),
        }));
        jest.doMock('../../project-discovery/sources', () => ({
          ...jest.requireActual<object>('../../project-discovery/sources'),
          readCommittedTaskSnapshot,
        }));

        const {
          CODE_REVIEW_CHAT_PROJECT_ID,
          PIPELINE_EDITOR_PROJECT_ID,
          PLAN_EXPLORE_CHAT_PROJECT_ID,
          STANDALONE_CHAT_PROJECT_ID,
        } = await import('@canopy/protocol/chat-targets');
        const coworkMap = await import('../../lib/cowork-migration-map');
        const runtime = await import('../../project-discovery/runtime-state');

        await coworkMap.writeCoworkMigrationMap({
          'legacy-mapped': 'cowork-mapped',
        });
        try {
          // Pre-registry: an unmapped legacy standalone-chat scope is undecided
          // and must fail closed as unreadable rather than falling back to main.
          const unmappedStandalone = {
            projectId: STANDALONE_CHAT_PROJECT_ID,
            worktreeId: 'cowork-not-typed-yet',
          };
          expect(() =>
            runtime.committedChatReadsCore(unmappedStandalone),
          ).toThrow('Chat state could not be read.');
          await expect(
            runtime.readTaskTabs(
              STANDALONE_CHAT_PROJECT_ID,
              'cowork-not-typed-yet',
            ),
          ).rejects.toThrow('Chat state could not be read.');
          await expect(
            runtime.readTaskWatcherChats(
              STANDALONE_CHAT_PROJECT_ID,
              'cowork-not-typed-yet',
            ),
          ).rejects.toBeInstanceOf(runtime.WatcherChatUnreadableError);
          expect(() =>
            runtime.taskChatSettingsReadByMain(
              STANDALONE_CHAT_PROJECT_ID,
              'cowork-not-typed-yet',
            ),
          ).toThrow('Chat state could not be read.');
          await expect(
            runtime.routeTaskChatSettingsRead(
              STANDALONE_CHAT_PROJECT_ID,
              'cowork-not-typed-yet',
              'tab-main',
            ),
          ).rejects.toThrow('Chat state could not be read.');
          expect(daemonSnapshotQueries).not.toHaveBeenCalled();
          expect(readChatTabsFile).not.toHaveBeenCalled();
          expect(readCommittedTaskSnapshot).not.toHaveBeenCalled();

          // Pre-registry: a mapped legacy standalone-chat scope (and its
          // canonical cowork home) is already served by the daemon via the
          // migration map and stays readable at startup across all 4 callers.
          expect(
            runtime.committedChatReadsCore({
              projectId: STANDALONE_CHAT_PROJECT_ID,
              worktreeId: 'legacy-mapped',
            }),
          ).toBe(true);
          expect(
            runtime.committedChatReadsCore({
              projectId: 'cowork-mapped',
              worktreeId: 'home',
            }),
          ).toBe(true);
          await expect(
            runtime.readTaskTabs(STANDALONE_CHAT_PROJECT_ID, 'legacy-mapped'),
          ).resolves.toEqual([
            { chatId: 'tab-daemon', kind: 'chat', readOnly: false },
            { chatId: 'tab-archived', kind: 'chat', readOnly: true },
          ]);
          expect(
            runtime.taskChatSettingsReadByMain(
              STANDALONE_CHAT_PROJECT_ID,
              'legacy-mapped',
            ),
          ).toBe(false);
          await expect(
            runtime.routeTaskChatSettingsRead(
              STANDALONE_CHAT_PROJECT_ID,
              'legacy-mapped',
              'tab-daemon',
            ),
          ).resolves.toEqual({ kind: 'settings_unserved' });
          await expect(
            runtime.routeTaskChatSettingsRead(
              STANDALONE_CHAT_PROJECT_ID,
              'legacy-mapped',
              'tab-archived',
            ),
          ).resolves.toEqual({ kind: 'read_only' });
          await expect(
            runtime.routeTaskChatSettingsRead(
              STANDALONE_CHAT_PROJECT_ID,
              'legacy-mapped',
              'tab-missing',
            ),
          ).resolves.toEqual({ kind: 'missing' });
          await expect(
            runtime.readTaskWatcherChats(
              STANDALONE_CHAT_PROJECT_ID,
              'legacy-mapped',
            ),
          ).resolves.toEqual([
            {
              chatId: 'tab-daemon',
              createdAt: 100,
              inputs: {
                start: { inputId: 'u1', occurredAt: 100 },
                rows: [{ inputId: 'u1', acceptedAt: 100, settled: [] }],
                truncated: false,
              },
              queuedInputs: [{ queueId: 'q1', inputId: 'u2' }],
            },
            {
              chatId: 'tab-archived',
              createdAt: 101,
              inputs: { start: null, rows: [], truncated: false },
              queuedInputs: [],
            },
          ]);
          expect(daemonSnapshotQueries).toHaveBeenCalledTimes(5);
          for (const [operation, params] of daemonSnapshotQueries.mock.calls) {
            expect(operation).toBe('core.chat.snapshot.get');
            expect(params).toEqual({
              scope: {
                workspaceId: STANDALONE_CHAT_PROJECT_ID,
                worktreeId: 'legacy-mapped',
              },
            });
          }
          expect(readChatTabsFile).not.toHaveBeenCalled();
          expect(readCommittedTaskSnapshot).not.toHaveBeenCalled();

          // Pre-registry: a standalone selector whose workspace is already typed
          // as cowork is decided and served; one already typed as non-cowork is
          // decided and stays on main.
          expect(
            runtime.committedChatReadsCore({
              projectId: STANDALONE_CHAT_PROJECT_ID,
              worktreeId: 'cowork-typed',
            }),
          ).toBe(true);
          expect(
            runtime.committedChatReadsCore({
              projectId: STANDALONE_CHAT_PROJECT_ID,
              worktreeId: 'project-1',
            }),
          ).toBe(false);

          // Pre-registry: workflow standalone scopes are NOT remapped and stay
          // decided-unserved on main.
          expect(
            runtime.committedChatReadsCore({
              projectId: STANDALONE_CHAT_PROJECT_ID,
              worktreeId: 'wf-00000000-0000-4000-8000-000000000001',
            }),
          ).toBe(false);

          // Pre-registry: only the exact standalone sentinel is remapped; a
          // differently-cased projectId is not remapped to cowork-typed and
          // fails closed until the registry completes.
          expect(() =>
            runtime.committedChatReadsCore({
              projectId: 'STANDALONE-CHAT',
              worktreeId: 'cowork-typed',
            }),
          ).toThrow('Chat state could not be read.');

          // Pre-registry: non-standalone callers keep their existing behavior.
          expect(
            runtime.committedChatReadsCore({
              projectId: 'project-1',
              worktreeId: 'wt-1',
            }),
          ).toBe(true);
          expect(() =>
            runtime.committedChatReadsCore({
              projectId: 'project-unknown',
              worktreeId: 'wt-1',
            }),
          ).toThrow('Chat state could not be read.');
          for (const projectId of [
            PIPELINE_EDITOR_PROJECT_ID,
            PLAN_EXPLORE_CHAT_PROJECT_ID,
            CODE_REVIEW_CHAT_PROJECT_ID,
          ]) {
            expect(
              runtime.committedChatReadsCore({
                projectId,
                worktreeId: 'wt-1',
              }),
            ).toBe(false);
          }

          // Once the registry is complete: unmapped standalone is decided and
          // falls back to main's read; mapped standalone is decided and served;
          // wrong-case standalone stays unserved.
          registryComplete = true;
          expect(runtime.committedChatReadsCore(unmappedStandalone)).toBe(
            false,
          );
          await expect(
            runtime.readTaskTabs(
              STANDALONE_CHAT_PROJECT_ID,
              'cowork-not-typed-yet',
            ),
          ).resolves.toEqual([
            { chatId: 'tab-main', kind: 'chat', readOnly: false },
          ]);
          expect(readChatTabsFile).toHaveBeenCalledTimes(1);
          expect(
            runtime.committedChatReadsCore({
              projectId: STANDALONE_CHAT_PROJECT_ID,
              worktreeId: 'legacy-mapped',
            }),
          ).toBe(true);
          expect(
            runtime.committedChatReadsCore({
              projectId: 'STANDALONE-CHAT',
              worktreeId: 'cowork-typed',
            }),
          ).toBe(false);

          // In-process route always stays on main, even before registry completes.
          registryComplete = false;
          route = 'in_process';
          expect(runtime.committedChatReadsCore(unmappedStandalone)).toBe(
            false,
          );
        } finally {
          coworkMap.coworkMigrationMapTestExports.resetCache();
        }
      });
    } finally {
      for (const path of localMocks) forgetDoMock(path);
      jest.resetModules();
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
