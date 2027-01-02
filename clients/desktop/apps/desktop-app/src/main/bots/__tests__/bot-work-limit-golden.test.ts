/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { standIn } from '@canopy/core-runtime/platform/testing';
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
  ChatRuntimeState,
  ChatSendMessageRequest,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { IpcMainInvokeEvent } from 'electron';
import { createBotSettingsHandlers } from '../../ipc/bot-settings';
import type * as ChatTabsReaderModule from '../../lib/chat-tabs-reader';
import type * as WorkspaceRegistryModule from '../../lib/workspace-registry';
import type * as MigrationMapModule from '../../lib/cowork-migration-map';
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

const BOT = 'bot_01jabcdefghjkmnpqrstvwxyc3';
const OTHER_BOT = 'bot_01jabcdefghjkmnpqrstvwxyd4';
const PROJECT = 'project-code';
const OLD = '2026-01-01T00:00:00.000Z';
const UNREADABLE = 'Chat state could not be read.';
const CALLER = { kind: 'app_advisor', chatId: 'advisor-chat' } as const;

interface Chat {
  status?: ChatRuntimeState['status'];
  lastActivityAt?: number;
  queued?: number;
  tab?: Partial<PersistedChatTab>;
  runtime?: Partial<ChatRuntimeState>;
}
interface Task {
  taskId: string;
  botId?: BotId;
  createdAt: string;
  chats: Record<string, Chat>;
}
interface Run {
  status: string;
  project_id: string;
  worktree_id: string;
}
interface App {
  limit: typeof BotWorkLimitModule;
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
  migrationMap: typeof MigrationMapModule;
}

const settingsFiles = new Map<BotId, string>();
const workspaceTypes = new Map<string, 'single-repo' | 'cowork'>();
const initial = {
  tasks: new Array<Task>(),
  runs: new Array<Run>(),
  hungInventories: 0,
  host: 'daemon',
  registryComplete: false,
  failing: '',
  olderDaemonOmits: 'nothing',
  mainSnapshots: false,
  scopes: new Array<{ workspaceId: string; worktreeId: string }>(),
  reads: { daemon: 0, tabsFile: 0, committed: 0 },
};
let state = initial;
let onTabsFileRead: (() => void) | undefined;
let onHungInventory: (() => void) | undefined;
let transcript: PersistedChatMessage[] = [];

const chatsOf = (taskId: string): [string, Chat][] =>
  Object.entries(
    state.tasks.find((task) => task.taskId === taskId)?.chats ?? {},
  );
const tabOf = ([id, chat]: [string, Chat]): PersistedChatTab => ({
  id,
  title: id,
  messages: [],
  createdAt: OLD,
  ...chat.tab,
});
const runtimeOf = ({
  status = 'idle',
  lastActivityAt,
  runtime,
}: Chat): ChatRuntimeState => ({
  status,
  queuedMessageIds: [],
  ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
  ...runtime,
});
const without = (value: unknown, omitted: string): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, field: unknown) =>
      key === omitted ? undefined : field,
    ),
  );
const mainSnapshot = (projectId: string, taskId: string): object => ({
  projectId,
  worktreeId: taskId,
  tabsFile: { tabs: chatsOf(taskId).map(tabOf) },
  runtimeByChatId: Object.fromEntries(
    chatsOf(taskId).map(([id, chat]) => [id, runtimeOf(chat)]),
  ),
  queue: chatsOf(taskId).map(([chatId, chat]) => ({
    chatId,
    queue: Array.from({ length: chat.queued ?? 0 }, () => ({})),
  })),
});

function daemonSnapshot(workspaceId: string, taskId: string): unknown {
  const chats = chatsOf(taskId);
  return {
    workspaceId: state.failing === 'mis-scoped' ? 'project-other' : workspaceId,
    worktreeId: taskId,
    revision: 1,
    tabs: {
      activeTabId: chats[0]?.[0] ?? '',
      items: chats.map((entry) => {
        const tab = tabOf(entry);
        return {
          chatId: tab.id,
          title: tab.customTitle ?? tab.title,
          kind: tab.kind ?? 'chat',
          createdAt: tab.createdAt,
          readOnly: tab.readOnly,
          storedTitle: tab.title,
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
          facts: tab.kind === 'file' ? undefined : projectChatTabFacts(tab),
        };
      }),
    },
    archives: [],
    runtimeByChatId: Object.fromEntries(
      chats.map(([id, chat]) => {
        const runtime = runtimeOf(chat);
        return [
          id,
          {
            status: runtime.status,
            lastActivityAt: runtime.lastActivityAt,
            queuedMessageIds: [],
            queuedInputs: chatQueuedInputs(runtime),
            evidence: projectChatRuntimeEvidence(runtime),
          },
        ];
      }),
    ),
    queue: chats.map(([chatId, { queued = 0 }]) => ({
      chatId,
      workspaceId,
      worktreeId: taskId,
      entries: Array.from({ length: queued }, (_, index) => ({
        id: `${chatId}-q${index}`,
        origin: 'desktop',
        enqueuedAtMs: 1,
      })),
    })),
  };
}

const TURNS = [
  { id: 'u0', start: 0, end: 1, complete: true, finalMessageIds: [] },
  {
    id: 'u1',
    start: 1,
    end: 4,
    complete: true,
    finalMessageIds: ['h1', 'a1'],
  },
];
async function transcriptPage(params: {
  before?: number;
  view?: 'turns';
}): Promise<unknown> {
  const { portableDaemonTranscriptPage } =
    await import('../../../../../core-daemon/src/chat-host-transcript-projection');
  const common = { totalMessages: transcript.length, transcriptRevision: 1 };
  if (params.view === 'turns')
    return {
      ...portableDaemonTranscriptPage(
        {
          ...common,
          messages: transcript,
          view: 'turns',
          messageOrdinals: Object.fromEntries(
            transcript.map((row, index) => [row.id, index]),
          ),
        },
        false,
      ),
      turns: TURNS,
    };
  const end = params.before ?? transcript.length;
  const start = Math.max(0, end - 2);
  return without(
    portableDaemonTranscriptPage(
      {
        ...common,
        messages: transcript.slice(start, end),
        ...(start > 0 ? { before: start } : {}),
      },
      true,
    ),
    state.olderDaemonOmits,
  );
}

function query(
  operation: string,
  params: {
    scope: { workspaceId: string; worktreeId: string };
    before?: number;
    view?: 'turns';
  },
): Promise<unknown> {
  if (operation === 'core.chat.transcript.page') return transcriptPage(params);
  if (operation !== 'core.chat.snapshot.get')
    return Promise.reject(new Error(`Unexpected ${operation}.`));
  state.reads.daemon += 1;
  state.scopes.push(params.scope);
  if (state.failing === 'hung') return new Promise(() => undefined);
  if (state.failing === 'down')
    return Promise.reject(new Error('The agent host is unavailable.'));
  const { workspaceId, worktreeId } = params.scope;
  return Promise.resolve(
    without(daemonSnapshot(workspaceId, worktreeId), state.olderDaemonOmits),
  );
}

const DOUBLES: Record<string, () => object> = {
  '../bot-settings': () => ({
    readBotSettings: (botId: BotId): Promise<unknown> =>
      Promise.resolve().then(() =>
        normalizeBotSettings(JSON.parse(settingsFiles.get(botId) ?? '{}')),
      ),
  }),
  '../../project-discovery/sources': () => ({
    readProjectInventory: (): Promise<unknown> => {
      if (state.hungInventories-- <= 0)
        return Promise.resolve({
          items: [{ id: PROJECT, type: 'single-repo' }],
        });
      onHungInventory?.();
      return new Promise(() => undefined);
    },
    readProjectWorktrees: (): Promise<unknown[]> =>
      Promise.resolve(
        state.tasks.map(({ taskId, botId, createdAt }) => ({
          uuid: taskId,
          branchName: taskId,
          createdAt,
          ...(botId === undefined ? {} : { createdBy: { kind: 'bot', botId } }),
        })),
      ),
    readProjectEntries: (): Promise<unknown> =>
      Promise.resolve({ entries: [] }),
    readOptions: (): unknown => ({ caller: { principalId: 'reader' } }),
    readCommittedTaskSnapshot: (
      projectId: string,
      taskId: string,
    ): Promise<object> => {
      state.reads.committed += 1;
      return Promise.resolve(mainSnapshot(projectId, taskId));
    },
    readTaskSnapshot: (projectId: string, taskId: string): Promise<object> =>
      state.mainSnapshots
        ? Promise.resolve(mainSnapshot(projectId, taskId))
        : Promise.reject(new Error('capability_unavailable')),
  }),
  '../../project-discovery/owner-policy': () => ({
    requireAuthorizedProject: (projectId: string): Promise<unknown> =>
      Promise.resolve({ projectId, type: 'code', readiness: 'ready' }),
  }),
  '../../canopy-runtime/desktop-runtime-access': () => ({
    getDesktopCanopyRuntime: (): object => ({ query }),
  }),
  '@canopy/desktop-shared/node/agent-host-route/selector': () => ({
    selectAgentHostRoute: (): string => state.host,
  }),
  '../../lib/workspace-registry': () => ({
    ...jest.requireActual<typeof WorkspaceRegistryModule>(
      '../../lib/workspace-registry',
    ),
    getWorkspaceType: (projectId: string): string | null =>
      workspaceTypes.get(projectId) ?? null,
    hasCompleteWorkspaceRegistryIndex: (): boolean => state.registryComplete,
  }),
  '../../lib/chat-tabs-reader': () => ({
    ...jest.requireActual<typeof ChatTabsReaderModule>(
      '../../lib/chat-tabs-reader',
    ),
    readChatTabsFile: (_projectId: string, taskId: string): Promise<object> => {
      state.reads.tabsFile += 1;
      onTabsFileRead?.();
      return Promise.resolve({ tabs: chatsOf(taskId).map(tabOf) });
    },
  }),
  '../../lib/terminal-driven-chat': () => ({
    claudeTerminalTurnStates: (): Promise<() => undefined> =>
      Promise.resolve(() => undefined),
  }),
  '../../pipelines/pipeline-execution-registry': () => ({
    getActivePipelineExecutionHandles: (): object[] =>
      state.runs.map((run) => ({ id: 'run', getState: (): Run => run })),
  }),
};

async function launch(): Promise<App> {
  let app: App | undefined;
  await jest.isolateModulesAsync(async () => {
    for (const [path, double] of Object.entries(DOUBLES))
      jest.doMock(path, double);
    app = {
      limit: await import('../bot-work-limit'),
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
      migrationMap: await import('../../lib/cowork-migration-map'),
    };
  });
  if (!app) throw new Error('The app did not load.');
  return app;
}

beforeEach(() => {
  state = {
    ...initial,
    tasks: [],
    runs: [],
    scopes: [],
    reads: { daemon: 0, tabsFile: 0, committed: 0 },
  };
  onTabsFileRead = undefined;
  onHungInventory = undefined;
  settingsFiles.clear();
  workspaceTypes.clear();
  workspaceTypes.set(PROJECT, 'single-repo');
});
afterAll(() => {
  for (const path of Object.keys(DOUBLES)) forgetDoMock(path);
});

async function failsAfter(
  deadline: number,
  read: () => Promise<unknown>,
  waits: {
    readHangs?: Promise<unknown>;
    nextFinishes?: () => Promise<unknown> | undefined;
  } = {},
): Promise<unknown> {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  try {
    let result: unknown = 'pending';
    const done = read().then(
      () => (result = 'read'),
      (error: unknown) => (result = error),
    );
    await waits.readHangs;
    await jest.advanceTimersByTimeAsync(deadline - 1);
    expect(result).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    await done;
    await waits.nextFinishes?.();
    await jest.advanceTimersByTimeAsync(deadline);
    return result;
  } finally {
    jest.useRealTimers();
  }
}

describe('A Bot runs at most its limit of tasks at once', () => {
  const sentence = (limit: string): string =>
    `This Bot is at its limit of ${limit} at once. It can start another when one finishes.`;
  const creator = (botId: BotId): { kind: 'bot'; botId: BotId } => ({
    kind: 'bot',
    botId,
  });
  const created = (): Promise<string> => Promise.resolve('created');
  const start = ({ limit }: App, run = created): Promise<string> =>
    limit.admitBotStart(creator(BOT), run);
  const task = (chat?: Chat, extra: Partial<Task> = {}): Task => ({
    taskId: `task-${state.tasks.length}`,
    botId: BOT,
    createdAt: OLD,
    chats: chat === undefined ? {} : { c1: chat },
    ...extra,
  });
  const running: Chat = { status: 'streaming' };
  const done: Chat = { status: 'completed', lastActivityAt: 1 };

  it('admits up to the Work at once saved in Bot settings, reads it at every start, treats a bad or unreadable value as 1, and refuses before anything is created', async () => {
    const settings = createBotSettingsHandlers({
      isTrustedSender: () => true,
      isEnabled: () => true,
      runtime: () => {
        throw new Error('not used');
      },
      readInstructions: () => Promise.resolve({ content: '', revision: 'r0' }),
      readSettings: (botId) =>
        Promise.resolve(
          normalizeBotSettings(JSON.parse(settingsFiles.get(botId) ?? '{}')),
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
    const event = standIn<IpcMainInvokeEvent>({});
    const save = (workAtOnce: unknown): Promise<unknown> =>
      settings.save(event, { botId: BOT, kind: 'workAtOnce', workAtOnce });
    const saved = (): Promise<unknown> => settings.load(event, { botId: BOT });
    const app = await launch();
    expect(await saved()).toMatchObject({ workAtOnce: 1 });
    expect(await save(2)).toEqual({ kind: 'workAtOnce', workAtOnce: 2 });
    for (const value of [0, 4, 2.5, '3', null])
      await expect(save(value)).rejects.toThrow(
        'Invalid Bot settings request.',
      );
    expect(await saved()).toMatchObject({ workAtOnce: 2 });
    state.tasks.push(task(undefined, { chats: { c1: running, c2: running } }));
    expect(await start(app)).toBe('created');
    state.tasks.push(task(running));
    const refused = jest.fn(created);
    const two = start(app, refused);
    await expect(two).rejects.toThrow(sentence('2 tasks'));
    await expect(two).rejects.toMatchObject({ limit: 2 });
    expect(refused).not.toHaveBeenCalled();
    await save(3);
    expect(await start(app)).toBe('created');
    await save(1);
    const one = start(app);
    await expect(one).rejects.toThrow(sentence('1 task'));
    await expect(one).rejects.toMatchObject({ limit: 1 });
    expect(JSON.parse(settingsFiles.get(BOT) ?? '')).not.toHaveProperty(
      'workAtOnce',
    );
    state.tasks.pop();
    settingsFiles.set(OTHER_BOT, '{"version":1,"workAtOnce":3}');
    for (const raw of [
      '{"version":1,"workAtOnce":7}',
      '{"version":1,"workAtOnce":"2"}',
      '{ not json',
    ]) {
      settingsFiles.set(BOT, raw);
      await expect(start(app)).rejects.toThrow(sentence('1 task'));
    }
  });

  it("counts only the Bot's own tasks that work, wait for the person, hold a message or just started, and never limits a person or the Orchestrator", async () => {
    const app = await launch();
    const admits = (): Promise<unknown> =>
      start(app).then(
        () => true,
        (error: unknown) => {
          expect(error).toMatchObject({ message: sentence('1 task') });
          return false;
        },
      );
    const fresh = { createdAt: new Date().toISOString() };
    const runs = (status: string): Run[] => [
      { status, project_id: PROJECT, worktree_id: 'task-0' },
    ];
    for (const [name, admitted, only, extra] of [
      ['running', false, task(running), {}],
      ['awaiting input', false, task({ status: 'awaiting_input' }), {}],
      ['queued', false, task({ lastActivityAt: 1, queued: 1 }), {}],
      [
        'interrupted',
        true,
        task({ status: 'interrupted', lastActivityAt: 1, queued: 1 }),
        {},
      ],
      ['done', true, task(done), {}],
      ['done at once', true, task(done, fresh), {}],
      ['in a workflow run', false, task(done), { runs: runs('running') }],
      ['after its workflow run', true, task(done), { runs: runs('completed') }],
      ["another Bot's", true, task(running, { botId: OTHER_BOT }), {}],
      ["a person's", true, task(running, { botId: undefined }), {}],
      ['just started', false, task(undefined, fresh), {}],
      ['unread, new', false, task(running, fresh), { failing: 'down' }],
      ['unread, old', true, task(running), { failing: 'down' }],
      [
        'mis-scoped, new',
        false,
        task(running, fresh),
        { failing: 'mis-scoped' },
      ],
      ['mis-scoped, old', true, task(running), { failing: 'mis-scoped' }],
    ] as const) {
      state = { ...state, runs: [], failing: '', ...extra, tasks: [only] };
      expect([name, await admits()]).toEqual([name, admitted]);
    }
    state = { ...state, failing: '', tasks: [task(running)] };
    for (const owner of [undefined, creator(APP_ADVISOR_BOT_ID)])
      expect(await app.limit.admitBotStart(owner, created)).toBe('created');
  });

  it('admits exactly one of two starts at once, and counts the task it made after the app restarts', async () => {
    const app = await launch();
    let finish = (): void => undefined;
    const first = start(
      app,
      () => new Promise((resolve) => (finish = (): void => resolve('first'))),
    );
    const second = jest.fn(created);
    await expect(start(app, second)).rejects.toThrow(sentence('1 task'));
    state.tasks = [task(undefined, { createdAt: new Date().toISOString() })];
    const restarted = await launch();
    await expect(start(restarted, second)).rejects.toThrow(sentence('1 task'));
    finish();
    expect(await first).toBe('first');
    await expect(start(app, second)).rejects.toThrow(sentence('1 task'));
    expect(second).not.toHaveBeenCalled();
    state.tasks = [task(done)];
    expect(await start(restarted)).toBe('created');
  });

  it('refuses a start whose state read hangs past its deadline, and lets the next one through', async () => {
    const app = await launch();
    state.hungInventories = 1;
    const hung = jest.fn(created);
    const { limit } = app;
    let next: Promise<string> | undefined;
    const readHangs = new Promise<void>(
      (resolve) => (onHungInventory = resolve),
    );
    expect(
      await failsAfter(
        limit.BOT_ADMISSION_READ_DEADLINE_MS,
        () => {
          const refused = start(app, hung);
          next = start(app);
          return refused;
        },
        { readHangs, nextFinishes: () => next },
      ),
    ).toBeInstanceOf(limit.BotAdmissionReadTimeoutError);
    expect(hung).not.toHaveBeenCalled();
    expect(await next).toBe('created');
  });
});

describe('Task and chat reads from the background service', () => {
  const listed = (taskId: string, chats: Record<string, Chat>): Task => ({
    taskId,
    createdAt: OLD,
    chats,
  });
  const listTasks = async (
    app: App,
    filter: { hasRunningChats?: boolean } = {},
  ): Promise<unknown[][]> =>
    (
      await app.tasks.listTaskRows(
        projectsListTasksActionSchema.parse({
          type: 'projects.list_tasks',
          projectId: PROJECT,
          ...filter,
        }),
        CALLER,
      )
    ).items.map((row) => [row.taskId, row.chatCount, row.hasRunningChats]);
  const listChats = (
    app: App,
  ): ReturnType<(typeof ChatsListModule)['listChatRows']> =>
    app.chats.listChatRows(
      projectsListTaskChatsActionSchema.parse({
        type: 'projects.list_task_chats',
        projectId: PROJECT,
      }),
      CALLER,
    );
  const sendTarget = (
    app: App,
    chatId: string,
    taskId = 't-a',
  ): Promise<ChatTargetModule.AuthorizedChatTarget> =>
    app.target.resolveAuthorizedChatTarget(
      { projectId: PROJECT, taskId, chatId },
      CALLER,
    );
  const readTarget = (app: App): Promise<ChatTargetModule.AuthorizedChatRead> =>
    app.target.resolveAuthorizedChatRead(
      { projectId: PROJECT, taskId: 't-a', chatId: 'open' },
      CALLER,
    );
  const addressOf = (app: App, chatId: string): Promise<unknown> =>
    app.activeChatInput.resolveCanonicalChatAddress({
      projectId: PROJECT,
      worktreeId: 't-a',
      chatId,
    });
  const watched = (app: App): Promise<RuntimeStateModule.WatcherChat[]> =>
    app.runtime.readTaskWatcherChats(PROJECT, 't-a');
  const openChats = (): Record<string, Chat> => ({
    open: {},
    archived: { tab: { readOnly: true } },
    notes: { tab: { kind: 'file' } },
  });

  it.each<[string, (app: App) => Promise<unknown>, string[]]>([
    ['the task list', listTasks, []],
    [
      'the chat list',
      listChats,
      ['facts', 'evidence', 'settings', 'storedTitle'],
    ],
    [
      'the chat a message is sent to',
      (app): Promise<unknown> => sendTarget(app, 'open'),
      ['facts', 'messageCount', 'settings', 'storedTitle'],
    ],
    [
      'the chat a message is steered in',
      (app): Promise<unknown> => addressOf(app, 'open'),
      ['facts'],
    ],
    ['the chat a transcript is read from', readTarget, ['turnOutcomes']],
    [
      'the chats a watcher follows',
      watched,
      ['facts', 'watcherInputs', 'queuedInputs'],
    ],
    [
      'the chats a workflow or automation checks',
      ({ runtime }): Promise<unknown> => runtime.readTaskTabs(PROJECT, 't-a'),
      [],
    ],
    [
      'the chat whose settings a send needs',
      ({ runtime }): Promise<unknown> =>
        runtime.routeTaskChatSettingsRead(PROJECT, 't-a', 'open'),
      [],
    ],
  ])(
    'fails %s, and reads no further, when the service is down, answers for another project, never answers or is too old to say',
    async (_name, read, omissions) => {
      const app = await launch();
      state.tasks = [listed('t-a', openChats()), listed('t-b', openChats())];
      await expect(read(app)).resolves.toBeDefined();
      for (const change of [
        { failing: 'down' },
        { failing: 'mis-scoped' },
        ...omissions.map((olderDaemonOmits) => ({ olderDaemonOmits })),
      ]) {
        state = {
          ...state,
          failing: '',
          olderDaemonOmits: 'nothing',
          ...change,
        };
        state.reads.daemon = 0;
        await expect(read(app)).rejects.toThrow(UNREADABLE);
        expect(state.reads).toEqual({ daemon: 1, tabsFile: 0, committed: 0 });
      }
      state = { ...state, failing: 'hung', olderDaemonOmits: 'nothing' };
      state.reads.daemon = 0;
      expect(
        await failsAfter(app.runtime.TASK_CHAT_READ_DEADLINE_MS, () =>
          read(app),
        ),
      ).toMatchObject({ message: UNREADABLE });
      expect(state.reads.daemon).toBe(1);
    },
  );

  it('lists tasks with how many chats they have and whether one runs, and filters by it', async () => {
    const app = await launch();
    state.tasks = [
      listed('streaming', {
        c1: { status: 'streaming' },
        c2: { status: 'completed', lastActivityAt: 1 },
      }),
      listed('starting', { c1: { status: 'starting' } }),
      listed('completed', { c1: { status: 'completed', lastActivityAt: 1 } }),
      listed('failed', {
        c1: { status: 'failed', lastActivityAt: 1, queued: 1 },
      }),
      listed('queued', { c1: { lastActivityAt: 1, queued: 1 } }),
      listed('waiting-queued', { c1: { status: 'awaiting_input', queued: 1 } }),
      listed('waiting', { c1: { status: 'awaiting_input' } }),
      listed('unknown', { c1: {} }),
      listed('empty', {}),
    ];
    const rows = [
      ['streaming', 2, true],
      ['starting', 1, true],
      ['completed', 1, false],
      ['failed', 1, false],
      ['queued', 1, false],
      ['waiting-queued', 1, false],
      ['waiting', 1, null],
      ['unknown', 1, null],
      ['empty', 0, false],
    ];
    expect(await listTasks(app)).toEqual(rows);
    for (const hasRunningChats of [true, false])
      expect(await listTasks(app, { hasRunningChats })).toEqual(
        rows.filter((row) => row[2] === hasRunningChats),
      );
  });

  it("lists a task's chats with their session, runtime and what an agent can do, the same as one chat read on its own", async () => {
    const app = await launch();
    const selections = { collectionIds: [], skillRefs: [], pluginRefs: [] };
    state.tasks = [
      listed('t-a', {
        c1: {
          status: 'completed',
          lastActivityAt: 1,
          tab: {
            description: 'Plan the release',
            staleSessionDetected: {
              droppedMessageText: 'hello',
              droppedFileReferences: [
                { displayPath: 'a.ts', absolutePath: '/a' },
              ],
              droppedInputMode: 'voice',
            },
            pluginSelections: { ...selections, collectionIds: ['one'] },
          },
        },
        c2: {
          status: 'failed',
          tab: {
            customTitle: 'Named',
            providerType: 'claude',
            executionHarness: 'claude',
            model: 'opus',
            pluginSelections: selections,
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
          tab: { readOnly: true },
          runtime: { activeTurn: { userMessageId: 'm1', startedAt: 1 } },
        },
      }),
    ];
    const session = {
      state: 'idle',
      expired: false,
      readOnly: false,
      canHandOff: false,
      undeliveredMessagePresent: false,
      undeliveredMessageLength: 0,
      undeliveredFileReferenceCount: 0,
    };
    const capabilities = {
      canRead: true,
      canSend: true,
      canWatch: true,
      canSteerQueuedMessage: false,
      unavailableReason: 'no_queued_message',
    };
    const runtimeObservedAt: unknown = expect.stringMatching(/^\d{4}-.*Z$/);
    const row = (chatId: string, fields: object): object => ({
      projectId: PROJECT,
      taskId: 't-a',
      chatId,
      title: chatId,
      createdAt: OLD,
      retentionState: 'retained',
      runtimeState: 'idle',
      runtimeObservedAt,
      queuedMessageCount: 0,
      session,
      capabilities,
      ...fields,
    });
    const rows = [
      row('c1', {
        description: 'Plan the release',
        lastActivityAt: new Date(1).toISOString(),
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
        capabilities: { ...capabilities, canSend: false },
      }),
      row('c2', {
        title: 'Named',
        runtimeState: 'interrupted',
        providerType: 'claude',
        executionHarness: 'claude',
        model: 'opus',
        hasPluginSelections: false,
      }),
      row('c3', {
        lastActivityAt: new Date(2).toISOString(),
        runtimeState: 'queued',
        queuedMessageCount: 1,
        session: { ...session, state: 'active' },
        capabilities: {
          canRead: true,
          canSend: true,
          canWatch: true,
          canSteerQueuedMessage: true,
        },
      }),
      row('c4', {
        session: { ...session, readOnly: true },
        capabilities: { ...capabilities, canSend: false },
      }),
    ];
    expect(await listChats(app)).toEqual(rows);
    state.mainSnapshots = true;
    const snapshot = await app.runtime.readTaskRuntimeSnapshot(PROJECT, 't-a');
    expect(
      snapshot.tabsFile.tabs.map((tab) =>
        app.chats.projectChatRow(PROJECT, 't-a', tab, snapshot),
      ),
    ).toEqual(rows);
  });

  it('finds the chat an agent may message, says when it takes no input, and refuses files and chats or tasks that do not exist', async () => {
    const app = await launch();
    state.tasks = [
      listed('t-a', {
        empty: {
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
          tab: { staleSessionDetected: { droppedMessageText: 'hello' } },
        },
        ...openChats(),
      }),
    ];
    const target = (
      chatId: string,
      acceptsInput: boolean,
      reuse: object = {},
      executionHarness?: string,
    ): object => ({
      chatId,
      title: chatId,
      acceptsInput,
      executionHarness,
      reuse: { kind: 'chat', messageCount: 0, ...reuse },
    });
    expect(await app.runtime.readTaskChatTargets(PROJECT, 't-a')).toEqual({
      tabCount: 6,
      targets: [
        target('empty', true, {
          model: 'gemini',
          defaultStampModel: 'gemini',
          harness: 'antigravity',
        }),
        target(
          'used',
          true,
          {
            messageCount: 3,
            interfaceMode: 'claude-code',
            model: 'opus',
            harness: 'claude',
            modelExplicitlyChosen: true,
            billingExplicitlyChosen: false,
          },
          'claude',
        ),
        target('stale', false),
        target('open', true),
        target('archived', false),
      ],
    });
    for (const [chatId, acceptsInput] of [
      ['empty', true],
      ['stale', false],
      ['archived', false],
    ] as const) {
      const address = { projectId: PROJECT, taskId: 't-a', chatId };
      expect(await sendTarget(app, chatId)).toEqual({
        address,
        projectType: 'code',
        scope: { workspaceId: PROJECT, worktreeId: 't-a', chatId },
        title: chatId,
        acceptsInput,
      });
      expect(await addressOf(app, chatId)).toEqual(address);
    }
    for (const chatId of ['notes', 'missing']) {
      await expect(sendTarget(app, chatId)).rejects.toThrow(
        'Chat was not found.',
      );
      await expect(addressOf(app, chatId)).rejects.toThrow(
        'Chat was not found.',
      );
    }
    await expect(sendTarget(app, 'empty', 't-other')).rejects.toThrow(
      'Task was not found.',
    );
  });

  const request = (userMessageId: string): ChatSendMessageRequest => ({
    projectId: PROJECT,
    worktreeId: 't-a',
    chatId: 'open',
    userMessageId,
    text: '',
  });
  type LedgerRow = NonNullable<
    PersistedChatTab['inputDelivery']
  >['rows'][number];
  const ledgerRow = (
    id: string,
    createdAt: number,
    attempts: Partial<LedgerRow['attempts'][number]>[],
  ): LedgerRow => ({
    id,
    revision: 1,
    createdAt,
    state: 'picked-up',
    text: '',
    payload: request(id),
    settingsKey: 'k',
    attempts: attempts.map((attempt, index) => ({
      id: `${id}-a${index}`,
      generation: 'g',
      provider: 'claude',
      createdAt,
      rootUserMessageId: id,
      ...attempt,
    })),
  });

  it('reads the last user message, the last agent response and the history past hidden host rows, and refuses when it cannot place them', async () => {
    const app = await launch();
    const say = (
      id: string,
      role: PersistedChatMessage['role'],
      words: string,
      hidden?: true,
    ): PersistedChatMessage => ({
      id,
      role,
      timestamp: 1,
      ...(hidden && { hidden }),
      blocks: [{ type: 'text', text: words }],
    });
    transcript = [
      say('u0', 'user', 'earlier'),
      say('u1', 'user', 'question'),
      say('h1', 'user', 'host context', true),
      say('a1', 'assistant', 'reply'),
    ];
    const rows = [
      ledgerRow('u1', 1, [
        { turnOutcome: 'failed', turnSettledAt: 9 },
        { turnOutcome: 'completed', turnSettledAt: 5 },
      ]),
    ];
    state.tasks = [
      listed('t-a', {
        open: { tab: { inputDelivery: { version: 1, epoch: 1, rows } } },
      }),
    ];
    const context = await readTarget(app);
    const reader = (): TranscriptReaderModule.TranscriptReader =>
      new app.transcript.TranscriptReader(context);
    const lastUser = (): ReturnType<
      typeof app.lastMessage.getLastUserMessage
    > => app.lastMessage.getLastUserMessage(reader(), context);
    expect(await lastUser()).toMatchObject({
      message: { text: 'question', turnId: 'u1' },
    });
    expect(
      await app.lastMessage.getLastAgentResponse(reader(), context),
    ).toMatchObject({
      message: { text: 'reply' },
      terminalDisposition: 'failed',
    });
    const { result, next } = await app.history.readHistory(
      { pageSize: 2, order: 'desc' },
      reader(),
      context,
    );
    expect(result.items).toMatchObject([
      { text: 'reply', turnId: 'u1' },
      { text: 'question', turnId: 'u1' },
    ]);
    expect(next).toEqual({ before: 2, offset: 1 });
    state.olderDaemonOmits = 'messageOrdinals';
    await expect(lastUser()).rejects.toThrow(
      'Chat transcript could not be read.',
    );
  });

  it('gives watchers the first input, the settled turns and the queue of each chat, from the background service or the app itself', async () => {
    const app = await launch();
    const settledAt = (
      turnOutcome: 'completed' | 'failed',
      turnSettledAt: number,
      extra: object = {},
    ): object => ({ turnOutcome, turnSettledAt, ...extra });
    const rows = [
      ledgerRow('u3', 400, [
        settledAt('failed', 450),
        settledAt('failed', 500),
      ]),
      ledgerRow('u1', 100, [settledAt('completed', 200, { admittedAt: 110 })]),
      ledgerRow('u2', 300, [
        settledAt('completed', 350, { rootUserMessageId: 'u1' }),
      ]),
    ];
    const show = (ledger: LedgerRow[], marker?: string): void => {
      state.tasks = [
        listed('t-a', {
          open: {
            tab: {
              inputDelivery: { version: 1, epoch: 1, rows: ledger },
              newChatStartedWatcherFiredAt: marker,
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
        }),
      ];
    };
    const expected = (occurredAt: number): unknown => [
      {
        chatId: 'open',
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
    show(rows, new Date(105).toISOString());
    for (const host of ['in_process', 'daemon']) {
      state.host = host;
      expect(await watched(app)).toEqual(expected(105));
    }
    expect(state.reads).toEqual({ daemon: 1, tabsFile: 0, committed: 1 });
    show(rows, 'garbled');
    expect(await watched(app)).toEqual(expected(110));
    show([
      ledgerRow('s0', 50, [{ rootUserMessageId: 'u1', admittedAt: 60 }]),
      ...rows,
    ]);
    expect((await watched(app))[0]?.inputs.start).toBeNull();
    show(
      Array.from({ length: CHAT_WATCHER_INPUT_LIMIT + 1 }, (_, index) =>
        ledgerRow(`m${index}`, 1_000 + index, [{ admittedAt: 1_000 + index }]),
      ),
    );
    for (const [host, count] of [
      ['daemon', CHAT_WATCHER_INPUT_LIMIT],
      ['in_process', CHAT_WATCHER_INPUT_LIMIT + 1],
    ] as const) {
      state.host = host;
      const [chat] = await watched(app);
      expect(chat?.inputs).toMatchObject({
        truncated: host === 'daemon',
        start: { inputId: 'm0', occurredAt: 1_000 },
      });
      expect(chat?.inputs.rows).toHaveLength(count);
      expect(chat?.inputs.rows[0]?.inputId).toBe(
        `m${CHAT_WATCHER_INPUT_LIMIT}`,
      );
    }
  });

  it('refuses to send while the background service that has the chat’s settings is away, also when it takes the chat over mid-read, and never to a missing or archived chat', async () => {
    const app = await launch();
    const { chatService, chatQueue, runtime } = app;
    state.tasks = [listed('t-a', openChats())];
    const away = {
      payload: {
        kind: 'unavailable',
        details: { reason: 'host_unavailable' },
        retry: { kind: 'same_request' },
      },
    };
    const options = (chatId: string): Promise<unknown> =>
      chatService.buildExistingTabDispatchOptions(PROJECT, 't-a', chatId);
    const plugins = (chatId: string): Promise<unknown> =>
      chatQueue.readCommittedPluginSelections({
        projectId: PROJECT,
        worktreeId: 't-a',
        chatId,
      });
    const deliver = (chatId: string): Promise<unknown> =>
      app.watcherDelivery.deliverGeneratedWatcherMessageToChat({
        projectId: PROJECT,
        worktreeId: 't-a',
        chatId,
        userMessageId: `watcher-${chatId}`,
        text: 'Watcher fired.',
      });
    for (const [chatId, kind] of [
      ['open', 'settings_unserved'],
      ['archived', 'read_only'],
      ['notes', 'missing'],
      ['gone', 'missing'],
    ])
      expect(
        await runtime.routeTaskChatSettingsRead(PROJECT, 't-a', chatId ?? ''),
      ).toEqual({ kind });
    await expect(options('open')).rejects.toMatchObject(away);
    await expect(plugins('open')).rejects.toBeInstanceOf(
      runtime.TaskChatSettingsUnservedError,
    );
    await expect(deliver('open')).rejects.toMatchObject({
      name: 'WatcherRecipientNotReadyError',
      message:
        "The chat cannot take the watcher's message yet. The desktop daemon is not reachable now.",
    });
    await expect(
      chatService.assertTerminalChatAcceptsSettings(
        { projectId: PROJECT, worktreeId: 't-a', chatId: 'open' },
        { model: 'other' },
      ),
    ).rejects.toMatchObject(away);
    await expect(options('gone')).rejects.toThrow(
      chatService.ExistingTabDispatchTargetNotFoundError,
    );
    await expect(options('archived')).rejects.toThrow(
      chatService.TARGET_CHAT_READONLY_MESSAGE,
    );
    for (const chatId of ['archived', 'gone']) {
      expect(await deliver(chatId)).toBe('parent_gone');
      expect(await plugins(chatId)).toBeUndefined();
    }
    expect(state.reads.tabsFile).toBe(0);

    state.host = 'in_process';
    expect(await plugins('open')).toEqual({});
    expect(await plugins('gone')).toBeUndefined();
    const dispatch = (): Promise<unknown> =>
      chatService.readExistingTabDispatch(PROJECT, 't-a', 'open');
    expect(await dispatch()).toMatchObject({ tab: { id: 'open' } });

    state.host = 'daemon';
    for (const send of [options, plugins]) {
      workspaceTypes.clear();
      state.registryComplete = true;
      onTabsFileRead = (): void =>
        void workspaceTypes.set(PROJECT, 'single-repo');
      await expect(send('open')).rejects.toMatchObject({
        code: 'missing_capability',
      });
    }
    workspaceTypes.clear();
    onTabsFileRead = (): void => void (state.registryComplete = false);
    await expect(dispatch()).rejects.toThrow(UNREADABLE);
  });

  it('reads a chat from the owner of its project, also under its older standalone address, and reads nothing while the owner is not known', async () => {
    const app = await launch();
    const { runtime, migrationMap } = app;
    await migrationMap.writeCoworkMigrationMap({
      'legacy-mapped': 'cowork-mapped',
    });
    workspaceTypes.set('cowork-typed', 'cowork');
    const owner = (projectId: string, worktreeId: string): string => {
      try {
        return runtime.committedChatReadsCore({ projectId, worktreeId })
          ? 'service'
          : 'app';
      } catch (error) {
        expect(error).toMatchObject({ message: UNREADABLE });
        return 'unknown';
      }
    };
    const untyped = 'cowork-not-typed-yet';
    for (const [projectId, worktreeId, loading, loaded] of [
      [PROJECT, 't-a', 'service', 'service'],
      ['project-unknown', 't-a', 'unknown', 'app'],
      ['cowork-mapped', 'home', 'service', 'service'],
      [STANDALONE_CHAT_PROJECT_ID, 'legacy-mapped', 'service', 'service'],
      [STANDALONE_CHAT_PROJECT_ID, 'cowork-typed', 'service', 'service'],
      [STANDALONE_CHAT_PROJECT_ID, PROJECT, 'app', 'app'],
      [STANDALONE_CHAT_PROJECT_ID, untyped, 'unknown', 'app'],
      [
        STANDALONE_CHAT_PROJECT_ID,
        'wf-00000000-0000-4000-8000-000000000001',
        'app',
        'app',
      ],
      ['STANDALONE-CHAT', 'cowork-typed', 'unknown', 'app'],
      [PIPELINE_EDITOR_PROJECT_ID, 't-a', 'app', 'app'],
      [PLAN_EXPLORE_CHAT_PROJECT_ID, 't-a', 'app', 'app'],
      [CODE_REVIEW_CHAT_PROJECT_ID, 't-a', 'app', 'app'],
    ] as const) {
      const owners = [loading, loaded].map((_, index) => {
        state.registryComplete = index === 1;
        return owner(projectId, worktreeId);
      });
      expect([projectId, worktreeId, owners]).toEqual([
        projectId,
        worktreeId,
        [loading, loaded],
      ]);
    }

    state.registryComplete = false;
    state.tasks = ['legacy-mapped', untyped].map((taskId) =>
      listed(taskId, {
        ...openChats(),
        open: {
          tab: {
            inputDelivery: {
              version: 1,
              epoch: 1,
              rows: [ledgerRow('u1', 100, [{ admittedAt: 110 }])],
            },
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
      }),
    );
    const standalone = STANDALONE_CHAT_PROJECT_ID;
    const readTabs = (taskId: string): Promise<unknown> =>
      runtime.readTaskTabs(standalone, taskId);
    const readWatched = (taskId: string): Promise<unknown> =>
      runtime.readTaskWatcherChats(standalone, taskId);
    const readSettings = (taskId: string): Promise<unknown> =>
      runtime.routeTaskChatSettingsRead(standalone, taskId, 'open');
    for (const read of [readTabs, readWatched, readSettings]) {
      const reading = read(untyped);
      await expect(reading).rejects.toThrow(UNREADABLE);
      if (read === readWatched)
        await expect(reading).rejects.toBeInstanceOf(
          runtime.WatcherChatUnreadableError,
        );
    }
    expect(() =>
      runtime.taskChatSettingsReadByMain(standalone, untyped),
    ).toThrow(UNREADABLE);
    expect(state.reads).toEqual({ daemon: 0, tabsFile: 0, committed: 0 });

    const tabs = [
      { chatId: 'open', kind: 'chat', readOnly: false },
      { chatId: 'archived', kind: 'chat', readOnly: true },
      { chatId: 'notes', kind: 'file', readOnly: false },
    ];
    expect(await readTabs('legacy-mapped')).toEqual(tabs);
    expect(await readWatched('legacy-mapped')).toMatchObject([
      {
        chatId: 'open',
        queuedInputs: [{ queueId: 'q1', inputId: 'u4' }],
        inputs: { start: { inputId: 'u1', occurredAt: 110 } },
      },
      { chatId: 'archived', queuedInputs: [], inputs: { rows: [] } },
    ]);
    expect(await readSettings('legacy-mapped')).toEqual({
      kind: 'settings_unserved',
    });
    expect(state.scopes).toEqual(
      Array.from({ length: 3 }, (): object => ({
        workspaceId: standalone,
        worktreeId: 'legacy-mapped',
      })),
    );
    expect(state.reads).toEqual({ daemon: 3, tabsFile: 0, committed: 0 });
    state.failing = 'down';
    for (const [host, registryComplete] of [
      ['daemon', true],
      ['in_process', false],
    ] as const) {
      state = { ...state, host, registryComplete };
      expect(await readTabs(untyped)).toEqual(tabs);
      expect(await readWatched(untyped)).toHaveLength(2);
      expect(await readSettings(untyped)).toEqual({ kind: 'main' });
      expect(runtime.taskChatSettingsReadByMain(standalone, untyped)).toBe(
        true,
      );
    }
    expect(state.reads).toEqual({ daemon: 3, tabsFile: 2, committed: 2 });
    migrationMap.coworkMigrationMapTestExports.resetCache();
  });
});
