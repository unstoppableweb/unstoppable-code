/**
 * @jest-environment-options {"releaseFinishedTests": true}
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
import type * as CoworkMigrationMapModule from '../../lib/cowork-migration-map';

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
jest.mock('../../codex/runtime-service', (): object => ({
  ...jest.requireActual<object>('../../codex/runtime-service'),
  getCodexRuntimeService: (): never => {
    throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
  },
}));

const emptyModule = (): object => ({});

function forgetDoMock(path: string): void {
  jest.doMock(path, emptyModule);
  jest.dontMock(path);
}

let root = '';
let previousDataDir: string | undefined;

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
  jest.restoreAllMocks();
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

describe('A Bot runs at most its limit of tasks at once (CAN-10092)', () => {
  const BOT = 'bot_01jabcdefghjkmnpqrstvwxyc3' as const;
  const OTHER_BOT = 'bot_01jabcdefghjkmnpqrstvwxyd4' as const;
  const PROJECT = 'project-code';
  const OLD = '2026-01-01T00:00:00.000Z';
  const UNREADABLE = 'unreadable';
  const settingsFiles = new Map<BotId, string>();
  type Chat = {
    status: ChatRuntimeState['status'];
    lastActivityAt?: number;
    queued?: number;
    tab?: Partial<PersistedChatTab>;
    runtime?: Partial<ChatRuntimeState>;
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
  type State = {
    tasks: Task[];
    runs: Run[];
    hungReads: number;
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
    watcherScopeServed: boolean;
    committedReads: number;
    watcherScopeDecided: boolean;
    tabsFileReads: number;
    onTabsFileRead: (() => void) | undefined;
  };
  const freshState = (): State => ({
    tasks: [],
    runs: [],
    hungReads: 0,
    daemonDown: false,
    misScoped: false,
    hungChatReads: 0,
    snapshotReads: 0,
    olderDaemon: false,
    watcherScopeServed: true,
    committedReads: 0,
    watcherScopeDecided: true,
    tabsFileReads: 0,
    onTabsFileRead: undefined,
  });
  const state = freshState();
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
  const chatTranscriptRead = async (params: {
    scope: { worktreeId: string; chatId?: string };
    before?: number;
    view?: 'turns';
  }): Promise<unknown> => {
    if (state.daemonDown) throw new Error('The agent host is unavailable.');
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
    if (state.olderDaemon === 'no_raw_ordinals') delete page.messageOrdinals;
    return page;
  };
  const snapshotScopes: Array<{ workspaceId: string; worktreeId: string }> = [];
  const chatSnapshotRead = (
    operation: string,
    scope: { workspaceId: string; worktreeId: string },
  ): Promise<unknown> => {
    if (operation !== 'core.chat.snapshot.get')
      return Promise.reject(new Error(`Unexpected ${operation}.`));
    state.snapshotReads += 1;
    snapshotScopes.push(scope);
    if (state.hungChatReads > 0) {
      state.hungChatReads -= 1;
      return new Promise<never>(() => undefined);
    }
    if (state.daemonDown)
      return Promise.reject(new Error('The agent host is unavailable.'));
    const older = state.olderDaemon;
    const chats =
      state.tasks.find((task) => task.taskId === scope.worktreeId)?.chats ?? {};
    const ids = Object.keys(chats);
    const queuedIds = (chatId: string): string[] =>
      Array.from(
        { length: chats[chatId]?.queued ?? 0 },
        (_, index) => `${chatId}-q${String(index)}`,
      );
    return Promise.resolve({
      workspaceId: state.misScoped ? 'project-other' : scope.workspaceId,
      worktreeId: scope.worktreeId,
      revision: 1,
      tabs: {
        activeTabId: ids[0] ?? '',
        items: ids.map((chatId) => {
          const tab = legacyTab(chatId, chats[chatId]);
          const kind = tab.kind ?? 'chat';
          const facts = { ...projectChatTabFacts(tab) };
          if (older === 'no_message_count') delete facts.messageCount;
          if (older === 'no_turn_outcomes') delete facts.turnOutcomes;
          if (older === 'no_watcher_inputs') delete facts.watcherInputs;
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
            ...(older === 'no_stored_title' ? {} : { storedTitle: tab.title }),
            ...(older === 'no_facts' || kind === 'file' ? {} : { facts }),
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
  const snapshot = (projectId: string, taskId: string): Promise<unknown> => {
    const chats =
      state.tasks.find((entry) => entry.taskId === taskId)?.chats ?? {};
    return Promise.resolve({
      projectId,
      worktreeId: taskId,
      tabsFile: {
        tabs: Object.entries(chats).map(([id, chat]) => legacyTab(id, chat)),
      },
      runtimeByChatId: Object.fromEntries(
        Object.entries(chats).map(([id, chat]) => [id, legacyRuntime(chat)]),
      ),
      queue: Object.entries(chats)
        .filter(([, chat]) => (chat.queued ?? 0) > 0)
        .map(([chatId, chat]) => ({
          chatId,
          queue: Array.from({ length: chat.queued ?? 0 }, () => ({})),
        })),
    });
  };
  const mockState = (realScope = false): void => {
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
      readCommittedTaskSnapshot: (
        projectId: string,
        taskId: string,
      ): Promise<unknown> => {
        state.committedReads += 1;
        return snapshot(projectId, taskId);
      },
      readTaskSnapshot: snapshot,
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
        selectAgentHostRoute: (): string => 'daemon',
      }),
    );
    if (!realScope)
      jest.doMock('../../canopy-runtime/daemon-chat-scope-route', () => ({
        ...jest.requireActual<object>(
          '../../canopy-runtime/daemon-chat-scope-route',
        ),
        daemonServesChatScope: (): boolean => state.watcherScopeServed,
        daemonChatScopeDecided: (): boolean => state.watcherScopeDecided,
      }));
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
    if (!realScope)
      jest.doMock('../../lib/cowork-migration-map', () => ({
        ...jest.requireActual<typeof CoworkMigrationMapModule>(
          '../../lib/cowork-migration-map',
        ),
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
    Object.assign(state, freshState());
    snapshotScopes.length = 0;
    settingsFiles.clear();
  });
  afterAll(() => {
    for (const path of MOCKED) forgetDoMock(path);
  });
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
    expect(await settingsRoute.load(ipcEvent, { botId: BOT })).toMatchObject({
      workAtOnce: 2,
    });
    const first = working('task-1');
    first.chats.c2 = { status: 'streaming' };
    state.tasks.push(first);
    await expect(limit.admitBotStart(bot(BOT), created)).resolves.toBe(
      'created',
    );
    state.tasks.push(working('task-2'));
    const start = jest.fn(created);
    await expect(limit.admitBotStart(bot(BOT), start)).rejects.toMatchObject({
      limit: 2,
      message:
        'This Bot is at its limit of 2 tasks at once. It can start another when one finishes.',
    });
    expect(start).not.toHaveBeenCalled();
    for (const value of [0, 4, 2.5, '3', null]) {
      await expect(setWorkAtOnce(value)).rejects.toThrow(
        'Invalid Bot settings request.',
      );
    }
    expect(JSON.parse(settingsFiles.get(BOT) ?? '')).toMatchObject({
      workAtOnce: 2,
    });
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
    await expect(limit.admitBotStart(bot(BOT), created)).rejects.toMatchObject({
      limit: 1,
      message:
        'This Bot is at its limit of 1 task at once. It can start another when one finishes.',
    });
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
      await expect(
        limit.admitBotStart(bot(BOT), created),
      ).rejects.toMatchObject({ limit: 1 });
    }
    settingsFiles.set(OTHER_BOT, JSON.stringify({ version: 1, workAtOnce: 3 }));
    settingsFiles.delete(BOT);
    await expect(limit.admitBotStart(bot(BOT), created)).rejects.toMatchObject({
      limit: 1,
    });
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
    await expect(limit.admitBotStart(bot(BOT), created)).resolves.toBe(
      'created',
    );
  });

  it('admits exactly one of two starts at once', async () => {
    const limit = await launch();
    const first = deferred();
    const second = jest.fn((): Promise<string> => Promise.resolve('created'));
    const a = limit.admitBotStart(bot(BOT), () => first.promise);
    const b = limit.admitBotStart(bot(BOT), second);
    await expect(b).rejects.toMatchObject({ limit: 1 });
    expect(second).not.toHaveBeenCalled();
    first.resolve();
    await expect(a).resolves.toBe('created');
    state.tasks.push({
      taskId: 'task-first',
      botId: BOT,
      createdAt: new Date().toISOString(),
      chats: {},
    });
    await expect(limit.admitBotStart(bot(BOT), second)).rejects.toMatchObject({
      limit: 1,
    });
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
    await expect(limit.admitBotStart(bot(BOT), created)).rejects.toMatchObject({
      limit: 1,
    });
    state.runs = [];
    await expect(limit.admitBotStart(bot(BOT), created)).resolves.toBe(
      'created',
    );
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
      limit.admitBotStart(undefined, (): Promise<string> =>
        Promise.resolve('person'),
      ),
    ).resolves.toBe('person');
    await expect(
      limit.admitBotStart(bot(APP_ADVISOR_BOT_ID), (): Promise<string> =>
        Promise.resolve('orchestrator'),
      ),
    ).resolves.toBe('orchestrator');
  });

  it("refuses a start whose state read hangs past its deadline, reserving nothing and freeing the Bot's lock (CAN-10101)", async () => {
    const limit = await launch();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      state.hungReads = 1;
      const hungStart = jest.fn(created);
      const hung = limit.admitBotStart(bot(BOT), hungStart);
      const refused = expect(hung).rejects.toBeInstanceOf(
        limit.BotAdmissionReadTimeoutError,
      );
      const next = limit.admitBotStart(bot(BOT), (): Promise<string> =>
        Promise.resolve('next'),
      );
      await jest.advanceTimersByTimeAsync(limit.BOT_ADMISSION_READ_DEADLINE_MS);
      await refused;
      expect(hungStart).not.toHaveBeenCalled();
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
    state.tasks.push({
      taskId: 'task-new',
      botId: BOT,
      createdAt: new Date().toISOString(),
      chats: {},
    });
    const after = await launch();
    await expect(after.admitBotStart(bot(BOT), created)).rejects.toMatchObject({
      limit: 1,
    });
    state.tasks[0] = {
      ...state.tasks[0],
      chats: { c1: { status: 'completed', lastActivityAt: 1 } },
    };
    await expect(after.admitBotStart(bot(BOT), created)).resolves.toBe(
      'created',
    );
    pending.resolve();
    await expect(held).resolves.toBe('created');
  });

  const startNow = (limit: typeof BotWorkLimitModule): Promise<string> =>
    limit.admitBotStart(bot(BOT), created);

  it("counts a Bot's running chats when the daemon agent host serves chat state (CAN-10110)", async () => {
    const limit = await launch();
    state.tasks.push(working('task-a'));
    await expect(startNow(limit)).rejects.toMatchObject({ limit: 1 });
    state.tasks[0] = {
      ...state.tasks[0],
      chats: { c1: { status: 'completed', lastActivityAt: 1 } },
    };
    await expect(startNow(limit)).resolves.toBe('created');
  });

  it('counts a chat awaiting input or holding a queued message, not one left interrupted (CAN-10110, daemon route)', async () => {
    const limit = await launch();
    const task = (chat: Chat): Task => ({
      taskId: 'task-a',
      botId: BOT,
      createdAt: OLD,
      chats: { c1: chat },
    });
    state.tasks = [task({ status: 'awaiting_input' })];
    await expect(startNow(limit)).rejects.toMatchObject({ limit: 1 });
    state.tasks = [task({ status: 'idle', lastActivityAt: 1, queued: 1 })];
    await expect(startNow(limit)).rejects.toMatchObject({ limit: 1 });
    state.tasks = [
      task({ status: 'interrupted', lastActivityAt: 1, queued: 1 }),
    ];
    await expect(startNow(limit)).resolves.toBe('created');
  });

  it('counts a task whose chat state is unreadable or mis-scoped only within its start grace (CAN-10110)', async () => {
    const limit = await launch();
    const fresh = (): Task => ({
      ...working('task-new'),
      createdAt: new Date().toISOString(),
    });
    state.daemonDown = true;
    state.tasks = [fresh()];
    await expect(startNow(limit)).rejects.toMatchObject({ limit: 1 });
    state.tasks = [working('task-old')];
    await expect(startNow(limit)).resolves.toBe('created');
    state.daemonDown = false;
    state.misScoped = true;
    state.tasks = [fresh()];
    await expect(startNow(limit)).rejects.toMatchObject({ limit: 1 });
    state.tasks = [working('task-old')];
    await expect(startNow(limit)).resolves.toBe('created');
  });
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

  it('filters by running chats (CAN-10115)', async () => {
    const list = await launchList();
    state.tasks = [
      listed('t-running', { c1: { status: 'starting' } }),
      listed('t-done', {
        c1: { status: 'failed', lastActivityAt: 1, queued: 1 },
      }),
      listed('t-unknown', { c1: { status: 'idle' } }),
    ];
    const ids = (filter: { hasRunningChats: boolean }): Promise<string[]> =>
      listTasks(list, filter).then((rows) => rows.map((row) => row.taskId));
    for (const hasRunningChats of [true, false])
      await expect(ids({ hasRunningChats })).resolves.toEqual(
        hasRunningChats ? ['t-running'] : ['t-done'],
      );
  });

  const listChats = (
    list: ListModules,
  ): Promise<Array<Record<string, unknown>>> =>
    list.chats.listChatRows(
      projectsListTaskChatsActionSchema.parse({
        type: 'projects.list_task_chats',
        projectId: PROJECT,
      }),
      { kind: 'app_advisor', chatId: 'advisor-chat' },
    );
  const rowChats = (): Record<string, Chat> => ({
    c1: {
      status: 'completed',
      lastActivityAt: 1,
      tab: {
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
    c2: {
      status: 'failed',
      tab: {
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
    c4: {
      status: 'idle',
      tab: { readOnly: true },
      runtime: { activeTurn: { userMessageId: 'm1', startedAt: 1 } },
    },
  });
  const noSend = {
    canRead: true,
    canWatch: true,
    canSend: false,
    canSteerQueuedMessage: false,
  };
  const allowed = {
    canRead: true,
    canWatch: true,
    canSend: true,
    canSteerQueuedMessage: false,
  };
  const expectedRows = [
    {
      chatId: 'c1',
      hasPluginSelections: true,
      session: {
        expired: true,
        readOnly: true,
        canHandOff: true,
        undeliveredMessagePresent: true,
        undeliveredMessageLength: 5,
        undeliveredFileReferenceCount: 1,
        undeliveredInputMode: 'voice',
      },
      capabilities: noSend,
    },
    {
      chatId: 'c2',
      runtimeState: 'interrupted',
      hasPluginSelections: false,
      capabilities: allowed,
    },
    {
      chatId: 'c3',
      runtimeState: 'queued',
      queuedMessageCount: 1,
      capabilities: { ...allowed, canSteerQueuedMessage: true },
    },
    { chatId: 'c4', session: { readOnly: true }, capabilities: noSend },
  ].map((row) => ({
    projectId: PROJECT,
    taskId: 't-rows',
    retentionState: 'retained',
    ...row,
  }));
  it('builds the same chat rows as the chat target row (CAN-10126)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-rows', rowChats())];
    await expect(listChats(list)).resolves.toMatchObject(expectedRows);
    const snapshot = await list.runtime.readTaskRuntimeSnapshot(
      PROJECT,
      't-rows',
    );
    expect(
      snapshot.tabsFile.tabs.map((tab) =>
        list.chats.projectChatRow(PROJECT, 't-rows', tab, snapshot),
      ),
    ).toMatchObject(expectedRows);
  });

  const targetChats = (): Record<string, Chat> => ({
    empty: {
      status: 'idle',
      tab: {
        customTitle: 'Renamed',
        providerType: 'antigravity',
        model: 'gemini',
        defaultStampModel: 'gemini',
      },
    },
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
  const sendTarget = (
    list: ListModules,
    chatId: string,
  ): Promise<ChatTargetModule.AuthorizedChatTarget> =>
    list.target.resolveAuthorizedChatTarget(
      { projectId: PROJECT, taskId: 't-send', chatId },
      { kind: 'app_advisor', chatId: 'advisor-chat' },
    );

  it('reads the agent target that sends, steers, schedules and creations share (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-send', targetChats())];
    await expect(
      list.runtime.readTaskChatTargets(PROJECT, 't-send'),
    ).resolves.toMatchObject({
      tabCount: 5,
      targets: [
        {
          chatId: 'empty',
          acceptsInput: true,
          reuse: {
            messageCount: 0,
            model: 'gemini',
            defaultStampModel: 'gemini',
            harness: 'antigravity',
          },
        },
        {
          chatId: 'used',
          acceptsInput: true,
          reuse: {
            messageCount: 3,
            interfaceMode: 'claude-code',
            model: 'opus',
            harness: 'claude',
            modelExplicitlyChosen: true,
            billingExplicitlyChosen: false,
          },
        },
        { chatId: 'stale', acceptsInput: false },
        { chatId: 'archived', acceptsInput: false },
      ],
    });
    await expect(sendTarget(list, 'empty')).resolves.toEqual({
      address: { projectId: PROJECT, taskId: 't-send', chatId: 'empty' },
      projectType: 'code',
      scope: { workspaceId: PROJECT, worktreeId: 't-send', chatId: 'empty' },
      title: 'empty',
      acceptsInput: true,
    });
    for (const chatId of ['stale', 'archived'])
      await expect(sendTarget(list, chatId)).resolves.toMatchObject({
        acceptsInput: false,
      });
    for (const chatId of ['file', 'missing'])
      await expect(sendTarget(list, chatId)).rejects.toMatchObject({
        code: 'not_found',
      });
    await expect(
      list.target.resolveAuthorizedChatTarget(
        { projectId: PROJECT, taskId: 't-other', chatId: 'empty' },
        { kind: 'app_advisor', chatId: 'advisor-chat' },
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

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

  it('reads the last user message and agent response (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-read', readChats())];
    await expect(lastMessages(list)).resolves.toEqual({
      user: 'question',
      userTurn: 'u1',
      agent: 'reply',
      disposition: 'failed',
    });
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
  });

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
    const read = (): ReturnType<typeof list.runtime.readTaskWatcherChats> =>
      list.runtime.readTaskWatcherChats(PROJECT, 't-watch');
    state.tasks = [
      listed(
        't-watch',
        watchedChats(watchedRows(), new Date(105).toISOString()),
      ),
    ];
    for (const served of [false, true]) {
      state.watcherScopeServed = served;
      state.daemonDown = !served;
      await expect(read()).resolves.toEqual(expectedWatched(105));
      expect(state.snapshotReads).toBe(served ? 1 : 0);
      expect(state.committedReads).toBe(1);
    }
    state.tasks = [listed('t-watch', watchedChats(watchedRows(), 'garbled'))];
    await expect(read()).resolves.toEqual(expectedWatched(110));
    state.tasks = [
      listed(
        't-watch',
        watchedChats([
          ledgerRow('s0', 50, [{ rootUserMessageId: 'u1', admittedAt: 60 }]),
          ...watchedRows(),
        ]),
      ),
    ];
    const [steered] = await read();
    expect(steered?.inputs.start).toBeNull();
    const many = Array.from(
      { length: CHAT_WATCHER_INPUT_LIMIT + 1 },
      (_, index) =>
        ledgerRow(`m${String(index)}`, 1_000 + index, [
          { rootUserMessageId: `m${String(index)}`, admittedAt: 1_000 + index },
        ]),
    );
    state.tasks = [listed('t-watch', watchedChats(many))];
    const [long] = await read();
    expect(long?.inputs.truncated).toBe(true);
    expect(long?.inputs.rows).toHaveLength(CHAT_WATCHER_INPUT_LIMIT);
    expect(long?.inputs.rows[0]?.inputId).toBe(
      `m${String(CHAT_WATCHER_INPUT_LIMIT)}`,
    );
    expect(long?.inputs.start).toEqual({ inputId: 'm0', occurredAt: 1_000 });
    state.watcherScopeServed = false;
    const [whole] = await read();
    expect(whole?.inputs.truncated).toBe(false);
    expect(whole?.inputs.rows).toHaveLength(CHAT_WATCHER_INPUT_LIMIT + 1);
  });

  const tabs: Record<string, Chat> = {
    open: { status: 'idle' },
    archived: { status: 'idle', tab: { readOnly: true } },
    notes: { status: 'idle', tab: { kind: 'file' } },
  };
  const failure = { code: 'execution_failed' };
  it('Chat readers refuse missing evidence and unavailable or foreign snapshots', async () => {
    const list = await launchList();
    const targetFacts: State['olderDaemon'][] = [
      'no_facts',
      'no_message_count',
      'no_settings',
      'no_stored_title',
    ];
    const readers: Array<{
      task: Task;
      read: () => Promise<unknown>;
      missing?: State['olderDaemon'][];
      timeout?: boolean;
      listing?: boolean;
      scope?: boolean;
    }> = [
      {
        task: listed('t-set', tabs),
        read: () => listTasks(list),
        listing: true,
        timeout: true,
      },
      {
        task: listed('t-set', tabs),
        read: () => listChats(list),
        missing: ['no_facts', 'no_evidence'],
        listing: true,
        timeout: true,
      },
      {
        task: listed('t-send', targetChats()),
        read: () => list.runtime.readTaskChatTargets(PROJECT, 't-send'),
        missing: targetFacts,
      },
      {
        task: listed('t-send', targetChats()),
        read: () => sendTarget(list, 'empty'),
        missing: targetFacts,
        timeout: true,
      },
      {
        task: listed('t-read', readChats()),
        read: () => readTarget(list),
        missing: ['no_turn_outcomes'],
      },
      {
        task: listed('t-read', readChats()),
        read: () => lastMessages(list),
        missing: ['no_raw_ordinals'],
      },
      {
        task: listed('t-watch', watchedChats(watchedRows())),
        read: () => list.runtime.readTaskWatcherChats(PROJECT, 't-watch'),
        missing: ['no_facts', 'no_watcher_inputs', 'no_queued_inputs'],
        scope: true,
      },
      {
        task: listed('t-set', tabs),
        read: () => list.runtime.readTaskTabs(PROJECT, 't-set'),
        timeout: true,
        scope: true,
      },
      {
        task: listed('t-set', tabs),
        read: () =>
          list.runtime.routeTaskChatSettingsRead(PROJECT, 't-set', 'open'),
        timeout: true,
        scope: true,
      },
      {
        task: listed('t-send', targetChats()),
        read: () =>
          list.activeChatInput.resolveCanonicalChatAddress({
            projectId: PROJECT,
            worktreeId: 't-send',
            chatId: 'empty',
          }),
        missing: ['no_facts'],
      },
    ];
    for (const { task, read, missing, listing, timeout, scope } of readers) {
      state.tasks = listing ? [task, listed('second', tabs)] : [task];
      const refuse = async (): Promise<void> => {
        state.snapshotReads = 0;
        await expect(read()).rejects.toMatchObject(failure);
        if (listing || scope)
          expect(state.snapshotReads).toBe(state.watcherScopeDecided ? 1 : 0);
      };
      for (const field of missing ?? []) {
        state.olderDaemon = field;
        await refuse();
      }
      state.olderDaemon = false;
      state.daemonDown = true;
      await refuse();
      state.daemonDown = false;
      state.misScoped = true;
      await refuse();
      state.misScoped = false;
      if (scope) {
        state.watcherScopeServed = false;
        state.watcherScopeDecided = false;
        await refuse();
        state.watcherScopeDecided = true;
        state.watcherScopeServed = true;
      }
      if (timeout) {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
          state.hungChatReads = 1;
          const refused = refuse();
          await jest.advanceTimersByTimeAsync(
            list.runtime.TASK_CHAT_READ_DEADLINE_MS,
          );
          await refused;
        } finally {
          jest.useRealTimers();
        }
      }
    }
    expect(state.committedReads).toBe(0);
    expect(state.tabsFileReads).toBe(0);
  });
  it('routes readTaskTabs, the pipeline and automation chat checks, to the daemon or main alike (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-set', tabs)];
    const expected = [
      { chatId: 'open', kind: 'chat', readOnly: false },
      { chatId: 'archived', kind: 'chat', readOnly: true },
      { chatId: 'notes', kind: 'file', readOnly: false },
    ];
    for (const served of [true, false]) {
      state.watcherScopeServed = served;
      state.daemonDown = !served;
      await expect(
        list.runtime.readTaskTabs(PROJECT, 't-set'),
      ).resolves.toEqual(expected);
    }
    expect(state.tabsFileReads).toBe(1);
    expect(state.snapshotReads).toBe(1);
  });

  it('gates chat dispatch settings reads on the daemon chat route (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-set', tabs)];
    const { runtime, chatService } = list;
    const route = (chatId: string): Promise<unknown> =>
      runtime.routeTaskChatSettingsRead(PROJECT, 't-set', chatId);
    const dispatch = (chatId: string): Promise<unknown> =>
      chatService.buildExistingTabDispatchOptions(PROJECT, 't-set', chatId);
    for (const [id, kind] of Object.entries({
      open: 'settings_unserved',
      archived: 'read_only',
      notes: 'missing',
      gone: 'missing',
    }))
      await expect(route(id)).resolves.toEqual({ kind });
    expect(runtime.taskChatSettingsReadByMain(PROJECT, 't-set')).toBe(false);
    expect(state.snapshotReads).toBe(4);
    const daemonAway = {
      payload: {
        kind: 'unavailable',
        details: { reason: 'host_unavailable' },
        retry: { kind: 'same_request' },
      },
    };
    await expect(dispatch('open')).rejects.toMatchObject(daemonAway);
    await expect(
      list.chatService.assertTerminalChatAcceptsSettings(
        { projectId: PROJECT, worktreeId: 't-set', chatId: 'open' },
        { model: 'other' },
      ),
    ).rejects.toMatchObject(daemonAway);
    await expect(dispatch('gone')).rejects.toThrow(
      chatService.ExistingTabDispatchTargetNotFoundError,
    );
    await expect(dispatch('archived')).rejects.toThrow(
      chatService.TARGET_CHAT_READONLY_MESSAGE,
    );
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
    await expect(deliver('open')).rejects.toMatchObject({
      name: 'WatcherRecipientNotReadyError',
    });
    await expect(deliver('archived')).resolves.toBe('parent_gone');
    await expect(deliver('gone')).resolves.toBe('parent_gone');
    expect(state.snapshotReads).toBe(beforeDeliveries + 4);
    state.watcherScopeServed = false;
    state.watcherScopeDecided = false;
    await expect(
      Promise.resolve().then(() =>
        runtime.taskChatSettingsReadByMain(PROJECT, 't-set'),
      ),
    ).rejects.toMatchObject(failure);
    state.watcherScopeDecided = true;
    state.daemonDown = true;
    await expect(route('open')).resolves.toEqual({ kind: 'main' });
    expect(runtime.taskChatSettingsReadByMain(PROJECT, 't-set')).toBe(true);
    expect(state.snapshotReads).toBe(beforeDeliveries + 4);
    expect(state.tabsFileReads).toBe(0);
  });

  it('gates committed plugin reads and re-checks the route after main reads (CAN-10147)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-set', tabs)];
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
    };
    state.watcherScopeServed = false;
    await expect(committed('open')).resolves.toEqual({});
    await expect(committed('gone')).resolves.toBeUndefined();
    expect(state.tabsFileReads).toBe(2);
    await expect(
      list.chatService.readExistingTabDispatch(PROJECT, 't-set', 'open'),
    ).resolves.toMatchObject({ tab: { id: 'open' } });
    state.watcherScopeServed = true;
    await expect(committed('open')).rejects.toBeInstanceOf(
      list.runtime.TaskChatSettingsUnservedError,
    );
    await expect(committed('archived')).resolves.toBeUndefined();
    await expect(committed('gone')).resolves.toBeUndefined();
    expect(state.tabsFileReads).toBe(3);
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
    state.watcherScopeServed = false;
    state.onTabsFileRead = (): void => {
      state.watcherScopeDecided = false;
    };
    await expect(
      list.chatService.readExistingTabDispatch(PROJECT, 't-set', 'open'),
    ).rejects.toMatchObject(failure);
    expect(state.tabsFileReads).toBe(6);
  });

  it('resolves canonical chat addresses through the agent target read (CAN-10128)', async () => {
    const list = await launchList();
    state.tasks = [listed('t-send', targetChats())];
    const resolve = (
      chatId: string,
    ): ReturnType<typeof list.activeChatInput.resolveCanonicalChatAddress> =>
      list.activeChatInput.resolveCanonicalChatAddress({
        projectId: PROJECT,
        worktreeId: 't-send',
        chatId,
      });
    for (const chatId of ['empty', 'stale', 'archived'])
      await expect(resolve(chatId)).resolves.toEqual({
        projectId: PROJECT,
        taskId: 't-send',
        chatId,
      });
    for (const chatId of ['file', 'missing'])
      await expect(resolve(chatId)).rejects.toMatchObject({
        code: 'not_found',
      });
  });

  it('Standalone reads follow the mapped owner and refuse an undecided registry', async () => {
    for (const path of MOCKED) forgetDoMock(path);
    jest.resetModules();
    try {
      await jest.isolateModulesAsync(async () => {
        mockState(true);
        let registryComplete = false;
        const workspaceTypes: Record<string, 'single-repo' | 'cowork'> = {
          'project-1': 'single-repo',
          'cowork-typed': 'cowork',
        };
        jest.doMock('../../lib/workspace-registry', () => ({
          ...jest.requireActual<object>('../../lib/workspace-registry'),
          getWorkspaceType: (
            projectId: string,
          ): 'single-repo' | 'cowork' | null =>
            workspaceTypes[projectId] ?? null,
          hasCompleteWorkspaceRegistryIndex: (): boolean => registryComplete,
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
          const project = STANDALONE_CHAT_PROJECT_ID;
          const missing = 'cowork-not-typed-yet';
          const mapped = 'legacy-mapped';
          const core = (
            worktreeId: string,
            projectId: string = project,
          ): boolean =>
            runtime.committedChatReadsCore({ projectId, worktreeId });
          state.tasks = [
            listed(missing, { 'tab-main': { status: 'idle' } }),
            listed(mapped, {
              ...watchedChats(watchedRows()),
              archived: tabs.archived,
            }),
          ];
          await expect(
            Promise.resolve().then(() => core(missing)),
          ).rejects.toMatchObject(failure);
          await expect(
            runtime.readTaskTabs(project, missing),
          ).rejects.toMatchObject(failure);
          await expect(
            runtime.readTaskWatcherChats(project, missing),
          ).rejects.toBeInstanceOf(runtime.WatcherChatUnreadableError);
          await expect(
            Promise.resolve().then(() =>
              runtime.taskChatSettingsReadByMain(project, missing),
            ),
          ).rejects.toMatchObject(failure);
          await expect(
            runtime.routeTaskChatSettingsRead(project, missing, 'tab-main'),
          ).rejects.toMatchObject(failure);
          expect(
            state.snapshotReads + state.tabsFileReads + state.committedReads,
          ).toBe(0);
          expect(core(mapped)).toBe(true);
          expect(core('home', 'cowork-mapped')).toBe(true);
          await expect(runtime.readTaskTabs(project, mapped)).resolves.toEqual([
            { chatId: 'watched', kind: 'chat', readOnly: false },
            { chatId: 'archived', kind: 'chat', readOnly: true },
          ]);
          expect(runtime.taskChatSettingsReadByMain(project, mapped)).toBe(
            false,
          );
          for (const [chatId, kind] of Object.entries({
            watched: 'settings_unserved',
            archived: 'read_only',
            missing: 'missing',
          })) {
            await expect(
              runtime.routeTaskChatSettingsRead(project, mapped, chatId),
            ).resolves.toEqual({ kind });
          }
          const [watched, archived] = await runtime.readTaskWatcherChats(
            project,
            mapped,
          );
          expect(watched).toMatchObject({
            chatId: 'watched',
            queuedInputs: [{ queueId: 'q1', inputId: 'u4' }],
            inputs: { start: { inputId: 'u1', occurredAt: 110 } },
          });
          expect(archived).toMatchObject({
            chatId: 'archived',
            queuedInputs: [],
            inputs: { rows: [] },
          });
          expect(state.tabsFileReads + state.committedReads).toBe(0);
          expect(snapshotScopes).toHaveLength(5);
          for (const scope of snapshotScopes)
            expect(scope).toEqual({ workspaceId: project, worktreeId: mapped });
          expect(core('cowork-typed')).toBe(true);
          expect(core('project-1')).toBe(false);
          expect(core('wf-00000000-0000-4000-8000-000000000001')).toBe(false);
          await expect(
            Promise.resolve().then(() =>
              core('cowork-typed', 'STANDALONE-CHAT'),
            ),
          ).rejects.toMatchObject(failure);
          expect(core('wt-1', 'project-1')).toBe(true);
          await expect(
            Promise.resolve().then(() => core('wt-1', 'project-unknown')),
          ).rejects.toMatchObject(failure);
          for (const id of [
            PIPELINE_EDITOR_PROJECT_ID,
            PLAN_EXPLORE_CHAT_PROJECT_ID,
            CODE_REVIEW_CHAT_PROJECT_ID,
          ])
            expect(core('wt-1', id)).toBe(false);
          registryComplete = true;
          expect(core(missing)).toBe(false);
          await expect(runtime.readTaskTabs(project, missing)).resolves.toEqual(
            [{ chatId: 'tab-main', kind: 'chat', readOnly: false }],
          );
          expect(state.tabsFileReads).toBe(1);
          expect(snapshotScopes).toHaveLength(5);
          expect(core(mapped)).toBe(true);
          expect(core('cowork-typed', 'STANDALONE-CHAT')).toBe(false);
        } finally {
          coworkMap.coworkMigrationMapTestExports.resetCache();
        }
      });
    } finally {
      forgetDoMock('../../lib/workspace-registry');
      jest.resetModules();
    }
  });
});
