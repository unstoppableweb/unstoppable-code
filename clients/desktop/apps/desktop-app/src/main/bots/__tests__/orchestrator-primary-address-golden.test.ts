/**
 * CAN-7420 (BOTS-20 slice 3) golden: agents address the Orchestrator's
 * Primary chat in its Bot-level scope `(app-advisor, home)` as they address
 * a custom Bot's Primary, only while the Bots experiment is on.
 *
 * The agent-facing Bot discovery entry (`dispatchBotAction`) and the read
 * binding every Bot read uses (`resolveBotReadBinding`) run over a
 * disposable data directory with the real Bot registry, chat state and Work
 * Entries, in one data directory, step by step. Only the Bots gate, the account context and the runtime's chat
 * state query (answered by the real chat state service) are replaced:
 * - Bots on: `chatId: 'primary'` with any `taskId` and `taskId: 'home'` with
 *   the Primary's ID read the Primary; `bots.list_task_chats` lists it first
 *   with `role: 'primary'`, then the chat tabs a person added beside it in
 *   home (owner decision 2026-12-03, CAN-8872); `bots.list_tasks` never
 *   lists home.
 * - Watchers may target the Primary in home (by ID or alias) and a live
 *   chat tab beside it, never home as a whole, and a lifecycle event in home
 *   names the Primary or that tab, never a chat with no tab there.
 * - An agent's send to a chat with no tab in home is refused before the chat
 *   service is reached, so no queue row is written; a send to a chat tab
 *   beside the Primary reaches it; a send bound to the Primary is refused at
 *   its commit guard once the Primary changes, and a send to the current
 *   Primary commits.
 * - An agent's send to a custom Bot's Primary reaches that Bot's chat and
 *   is accepted (CAN-8596); with Bots off or the Bot deleted it is refused
 *   as `unknown_bot` before the chat service is reached.
 * - A read bound to the Primary is refused once Bots turn off, and a
 *   Bot-wide listing whose page shows the Primary is refused if Bots turn
 *   off before the page returns.
 * - Before the Primary exists, the alias is a typed `not_found` and home is
 *   no Task.
 * - Bots off: the alias and home are refused exactly as before, and the Work
 *   Entries read as before.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as ChatStateModule from '../../services/chat-state-service';
import type * as ChatServiceModule from '../../services/chat-service';
import type * as CommandAdapterModule from '../../canopy-runtime/core-chat-message-command-adapter';
import type { AgentSendAcceptanceFacts } from '@canopy/desktop-shared/lib/chat-send-actions';
import type * as RowsModule from '../../project-discovery/bots/rows';
import type * as AdmissionModule from '../bot-effect-admission';

const gate = { enabled: false };

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));
// One signed-out account context that never changes during a read.
jest.mock('../../lib/workspace-context-service', (): object => ({
  getWorkspaceContextService: (): object => ({
    initialize: (): Promise<void> => Promise.resolve(),
    whenIdle: (): Promise<void> => Promise.resolve(),
    accountEpoch: (): number => 0,
  }),
}));
// The desktop runtime's chat state query, answered by the real chat state
// service over the same data directory.
jest.mock('../../canopy-runtime/desktop-runtime', (): object => ({
  getActiveDesktopRuntime: (): object => ({
    queryChatStateForLegacyIpc: async (params: {
      scope: { workspaceId: string; worktreeId: string };
    }): Promise<object> => {
      const { getChatStateService: chatState } = jest.requireActual<
        typeof ChatStateModule
      >('../../services/chat-state-service');
      return {
        legacyResult: await chatState().getState({
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
        }),
      };
    },
  }),
}));

// The chat service's send, observed: every call is recorded and runs the
// real send unless a step replaces it, and each send's commit guard is kept.
const chatSends: { projectId: string; worktreeId: string; chatId?: string }[] =
  [];
const sendOverride: {
  run?: (request: { chatId?: string; userMessageId?: string }) => unknown;
} = {};
const sendExecution: {
  options?: {
    canCommitSend?: () => boolean;
    onAgentSendAccepted?: (facts: AgentSendAcceptanceFacts) => void;
  };
} = {};
jest.mock('../../services/chat-service', (): object => {
  const actual = jest.requireActual<typeof ChatServiceModule>(
    '../../services/chat-service',
  );
  return {
    ...actual,
    sendWorktreeChatMessage: (
      ...args: Parameters<typeof actual.sendWorktreeChatMessage>
    ): unknown => {
      const [request] = args;
      chatSends.push({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      });
      return sendOverride.run
        ? sendOverride.run(request)
        : actual.sendWorktreeChatMessage(...args);
    },
  };
});
jest.mock(
  '../../canopy-runtime/core-chat-message-command-adapter',
  (): object => {
    const actual = jest.requireActual<typeof CommandAdapterModule>(
      '../../canopy-runtime/core-chat-message-command-adapter',
    );
    return {
      ...actual,
      withLegacyChatMessageCommand: (
        ...args: Parameters<typeof actual.withLegacyChatMessageCommand>
      ): ReturnType<typeof actual.withLegacyChatMessageCommand> => {
        sendExecution.options = args[3];
        return actual.withLegacyChatMessageCommand(...args);
      },
    };
  },
);

// A step may turn Bots off while a listing's final admission refresh awaits
// (owner-manifest I/O for a project agent), after its rows were built.
const listingRace: { armed: boolean; listed: boolean } = {
  armed: false,
  listed: false,
};
jest.mock('../../project-discovery/bots/rows', (): object => {
  const actual = jest.requireActual<typeof RowsModule>(
    '../../project-discovery/bots/rows',
  );
  return {
    ...actual,
    listBotChatRows: async (
      ...args: Parameters<typeof actual.listBotChatRows>
    ): ReturnType<typeof actual.listBotChatRows> => {
      const listed = await actual.listBotChatRows(...args);
      listingRace.listed = listingRace.armed;
      return listed;
    },
  };
});
jest.mock('../bot-effect-admission', (): object => {
  const actual = jest.requireActual<typeof AdmissionModule>(
    '../bot-effect-admission',
  );
  return {
    ...actual,
    admitBotEffect: <Result>(
      admission: AdmissionModule.BotEffectAdmission,
      effect: (assertCurrent: () => true) => Result | Promise<Result>,
    ): Promise<Result> =>
      actual.admitBotEffect(
        {
          ...admission,
          refresh: async (): Promise<void> => {
            await admission.refresh();
            if (listingRace.listed) gate.enabled = false;
          },
        },
        effect,
      ),
  };
});

import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import {
  admitBotEffect,
  captureLocalBotEffectAdmission,
} from '../bot-effect-admission';
import { ensureBotPrimaryReady } from '../primary-provisioning';
import { getBotRegistryStore } from '../registry-store';
import { revalidatePipelineAgentOrigin } from '../../agent-messaging/sender-context';
import { getChatStateService } from '../../services/chat-state-service';
import { createWorkEntry } from '../../lib/cowork-work-entries';
import {
  parseBotAction,
  type BotAction,
} from '@canopy/desktop-shared/lib/bot-discovery';
import { dispatchBotAction } from '../../project-discovery/bots';
import { requireBot } from '../../project-discovery/bots/registry';
import {
  resolveBotReadBinding,
  type BotReadAction,
} from '../../project-discovery/bots/target';
import { DiscoveryError } from '../../project-discovery/errors';
import {
  ChatWatcherAccessError,
  resolveChatWatcherTarget,
} from '../../app-advisor/chat-watcher-access';
import { resolveCanonicalChatAddress } from '../../services/active-chat-input';
import {
  AgentChatSendError,
  dispatchAgentChatSend,
} from '../../agent-messaging/send-orchestration';
import type { AppAdvisorToolRuntimeSurfaces } from '../../app-advisor/runtime';
import { setChatStateCommandPort } from '../../ipc/chat-state';

const NO_PRIMARY =
  'This Bot has no Primary chat. Use a concrete chat ID from bots.list_task_chats.';
const caller = { kind: 'app_advisor' as const, chatId: 'caller-chat' };
/** No window is open: a send needs the Orchestrator's surfaces, not a window. */
const surfaces: AppAdvisorToolRuntimeSurfaces = {
  getMainWindow: (): null => null,
  getAppAdvisorWindow: (): null => null,
  openAppAdvisorWindow: () => Promise.resolve({ open: false, focused: false }),
  ensureAppAdvisorWindow: () =>
    Promise.resolve({ open: false, focused: false }),
};

let root = '';
let previousDataDir: string | undefined;
/** Named by the provisioning step; the registry store is one per process. */
let primaryChatId = '';

jest.setTimeout(60_000);

// The steps below share one data directory and run in order, as the Bot
// registry store and chat state service are one per main process.
beforeAll(async () => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'orchestrator-primary-address-'));
  const dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  await mkdir(join(dataDir, 'app-workspaces', APP_ADVISOR_PROJECT_ID), {
    recursive: true,
  });
  resetResolvedCanopyDataDirForTests();
  gate.enabled = false;
  await seedWorkEntry();
});

afterAll(async () => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

/** One Orchestrator Work Entry with one chat, as a person left it. */
async function seedWorkEntry(): Promise<void> {
  await createWorkEntry(APP_ADVISOR_PROJECT_ID, {
    id: 'entry-recent',
    createdAt: '2026-11-01T00:00:00.000Z',
  });
  await getChatStateService().replaceCompatibilityTabs(
    { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'entry-recent' },
    {
      version: 1,
      tabs: [
        createPersistedChatTab({
          id: 'chat-recent',
          createdAt: '2026-11-01T00:00:00.000Z',
        }),
      ],
      activeTabId: 'chat-recent',
    },
    { changedTabIds: ['chat-recent'] },
  );
}

async function provisionPrimary(): Promise<string> {
  await ensureBotPrimaryReady(
    APP_ADVISOR_BOT_ID,
    captureLocalBotEffectAdmission(APP_ADVISOR_BOT_ID),
  );
  const store = getBotRegistryStore();
  await store.loadForRead();
  const primaryChatId =
    store.snapshot().find((record) => record.botId === APP_ADVISOR_BOT_ID)
      ?.primaryChatId ?? '';
  expect(primaryChatId).not.toBe('');
  return primaryChatId;
}

type Response = Awaited<ReturnType<typeof dispatchBotAction>>;

/** Parses an action the way the agent tool entry does, defaults included. */
function action(value: Record<string, unknown>): BotAction {
  const parsed = parseBotAction({ botId: APP_ADVISOR_BOT_ID, ...value });
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.action;
}

function readHistory(taskId: string, chatId: string): BotReadAction {
  const parsed = action({ type: 'bots.read_history', taskId, chatId });
  if (parsed.type !== 'bots.read_history') throw new Error('Not a read.');
  return parsed;
}

const list = (
  type: 'bots.list_tasks' | 'bots.list_task_chats',
  taskId?: string,
): Promise<Response> =>
  dispatchBotAction(
    action({ type, ...(taskId === undefined ? {} : { taskId }) }),
    caller,
  );

function rows(response: Response): Record<string, unknown>[] {
  if (!response.ok) throw new Error(JSON.stringify(response));
  const result: unknown = response.result;
  const items =
    typeof result === 'object' && result !== null && 'items' in result
      ? result.items
      : undefined;
  if (!Array.isArray(items)) throw new Error('No items.');
  return items.filter(
    (item): item is Record<string, unknown> =>
      typeof item === 'object' && item !== null,
  );
}

function listRefusal(response: Response): string | undefined {
  return response.ok ? undefined : response.error?.code;
}

type Bound =
  | { ok: true; taskId: string; chatId: string }
  | { ok: false; code: string; message: string };

/**
 * The address every Bot read (history, last message) binds before it reads
 * a transcript, through the same entry the read actions use.
 */
async function bind(taskId: string, chatId: string): Promise<Bound> {
  try {
    const { context } = await resolveBotReadBinding(
      readHistory(taskId, chatId),
      caller,
    );
    if (context.kind !== 'bot') throw new Error('Not a Bot read.');
    return {
      ok: true,
      taskId: context.address.taskId,
      chatId: context.address.chatId,
    };
  } catch (error) {
    if (!(error instanceof DiscoveryError)) throw error;
    return { ok: false, code: error.code, message: error.message };
  }
}

describe("Agents address the Orchestrator's Primary only with Bots on (CAN-7420, BOTS-20 slice 3)", () => {
  it('refuses the alias with a typed not_found before the Primary exists, and home is no Task', async () => {
    gate.enabled = true;
    await expect(bind(BOT_PRIMARY_SCOPE_ID, 'primary')).resolves.toEqual({
      ok: false,
      code: 'not_found',
      message: NO_PRIMARY,
    });
    expect(
      listRefusal(await list('bots.list_task_chats', BOT_PRIMARY_SCOPE_ID)),
    ).toBe('not_found');
    const chats = rows(await list('bots.list_task_chats'));
    expect(chats.map((row) => row.chatId)).toEqual(['chat-recent']);
  });

  it('resolves the primary alias and home to the Primary, lists it first with the tabs beside it, and keeps home out of list_tasks', async () => {
    gate.enabled = true;
    primaryChatId = await provisionPrimary();
    // A chat tab a person added beside the Primary in home (CAN-8872).
    const home = {
      projectId: APP_ADVISOR_PROJECT_ID,
      worktreeId: BOT_PRIMARY_SCOPE_ID,
    };
    const homeTabs = await getChatStateService().getCompatibilityTabs(home);
    await getChatStateService().replaceCompatibilityTabs(
      home,
      {
        ...homeTabs,
        tabs: [
          ...homeTabs.tabs,
          createPersistedChatTab({
            id: 'home-tab',
            createdAt: '2026-11-02T00:00:00.000Z',
          }),
        ],
      },
      { changedTabIds: ['home-tab'] },
    );
    const primary = {
      ok: true,
      taskId: BOT_PRIMARY_SCOPE_ID,
      chatId: primaryChatId,
    };

    const tasks = rows(await list('bots.list_tasks'));
    expect(tasks.map((row) => row.taskId)).toEqual(['entry-recent']);

    const chats = rows(await list('bots.list_task_chats'));
    expect(chats.map((row) => [row.taskId, row.chatId, row.role])).toEqual([
      [BOT_PRIMARY_SCOPE_ID, primaryChatId, 'primary'],
      [BOT_PRIMARY_SCOPE_ID, 'home-tab', undefined],
      ['entry-recent', 'chat-recent', undefined],
    ]);
    const homeChats = rows(
      await list('bots.list_task_chats', BOT_PRIMARY_SCOPE_ID),
    );
    expect(homeChats.map((row) => [row.chatId, row.role])).toEqual([
      [primaryChatId, 'primary'],
      ['home-tab', undefined],
    ]);

    // The alias with home or with a Task, and home with the concrete ID, all
    // read the Primary; a Work Entry chat reads as before.
    await expect(bind(BOT_PRIMARY_SCOPE_ID, 'primary')).resolves.toEqual(
      primary,
    );
    await expect(bind('entry-recent', 'primary')).resolves.toEqual(primary);
    await expect(bind(BOT_PRIMARY_SCOPE_ID, primaryChatId)).resolves.toEqual(
      primary,
    );
    await expect(bind('entry-recent', 'chat-recent')).resolves.toEqual({
      ok: true,
      taskId: 'entry-recent',
      chatId: 'chat-recent',
    });
    // The chat tab beside the Primary reads as itself.
    await expect(bind(BOT_PRIMARY_SCOPE_ID, 'home-tab')).resolves.toEqual({
      ok: true,
      taskId: BOT_PRIMARY_SCOPE_ID,
      chatId: 'home-tab',
    });
    // An unknown Task stays not_found, also with the alias, and home names
    // no chat that has no tab there.
    await expect(bind('entry-gone', 'primary')).resolves.toMatchObject({
      ok: false,
      code: 'not_found',
    });
    for (const chatId of ['never-made', 'chat-recent'])
      await expect(bind(BOT_PRIMARY_SCOPE_ID, chatId)).resolves.toMatchObject({
        ok: false,
        code: 'not_found',
      });
  });

  it("lets watchers and lifecycle events reach the Orchestrator's current Primary and the chat tabs beside it in home", async () => {
    gate.enabled = true;
    const completion = (
      chatId: string,
    ): Parameters<typeof resolveChatWatcherTarget>[0] => ({
      trigger: 'bot_task_chat_completion',
      target: {
        botId: APP_ADVISOR_BOT_ID,
        taskId: BOT_PRIMARY_SCOPE_ID,
        chatId,
      },
    });
    const watch = async (
      entry: Parameters<typeof resolveChatWatcherTarget>[0],
    ): Promise<string> => {
      try {
        await resolveChatWatcherTarget(entry);
        return 'allowed';
      } catch (error) {
        if (!(error instanceof ChatWatcherAccessError)) throw error;
        return error.reason;
      }
    };

    // The Primary, by its ID or the alias, may be watched.
    await expect(watch(completion(primaryChatId))).resolves.toBe('allowed');
    await expect(watch(completion('primary'))).resolves.toBe('allowed');
    // A chat tab beside it may; a chat with no tab in home, and home as a
    // whole, may not.
    await expect(watch(completion('home-tab'))).resolves.toBe('allowed');
    await expect(watch(completion('never-made'))).resolves.toBe(
      'runtime_unavailable',
    );
    await expect(
      watch({
        trigger: 'bot_new_chat_started',
        target: { botId: APP_ADVISOR_BOT_ID, taskId: BOT_PRIMARY_SCOPE_ID },
      }),
    ).resolves.toBe('runtime_unavailable');

    // A lifecycle event names the Primary or a chat tab beside it, never a
    // chat with no tab in home.
    const lifecycle = (
      chatId: string,
    ): ReturnType<typeof resolveCanonicalChatAddress> =>
      resolveCanonicalChatAddress({
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: BOT_PRIMARY_SCOPE_ID,
        chatId,
      });
    await expect(lifecycle(primaryChatId)).resolves.toEqual({
      botId: APP_ADVISOR_BOT_ID,
      taskId: BOT_PRIMARY_SCOPE_ID,
      chatId: primaryChatId,
    });
    await expect(lifecycle('home-tab')).resolves.toEqual({
      botId: APP_ADVISOR_BOT_ID,
      taskId: BOT_PRIMARY_SCOPE_ID,
      chatId: 'home-tab',
    });
    await expect(lifecycle('never-made')).resolves.toBeNull();
  });

  it("refuses an agent's send to a chat with no tab in home before any queue row, delivers one to a tab beside the Primary, and rechecks a Primary-bound send at commit", async () => {
    gate.enabled = true;
    setChatStateCommandPort(getChatStateService());
    const home = {
      projectId: APP_ADVISOR_PROJECT_ID,
      worktreeId: BOT_PRIMARY_SCOPE_ID,
    };
    // An Orchestrator agent in its Work Entry chat sends to home.
    const sendTo = (chatId: string): ReturnType<typeof dispatchAgentChatSend> =>
      dispatchAgentChatSend(
        {
          type: 'bots.send_message',
          botId: APP_ADVISOR_BOT_ID,
          taskId: BOT_PRIMARY_SCOPE_ID,
          chatId,
          text: 'Status?',
        },
        {
          surfaces,
          caller: {
            kind: 'app_advisor',
            source: {
              projectId: APP_ADVISOR_PROJECT_ID,
              worktreeId: 'entry-recent',
              chatId: 'chat-recent',
            },
          },
        },
      );
    const queuedIn = async (chatId: string): Promise<number> =>
      (await getChatStateService().getState(home)).queue.find(
        (entry) => entry.chatId === chatId,
      )?.queue.length ?? 0;

    try {
      // A chat with no tab in home: refused before the chat service, so no
      // queue row is ever written for it.
      const stray = await sendTo('never-made').then(
        () => 'sent',
        (error: unknown) =>
          error instanceof AgentChatSendError ? error.code : String(error),
      );
      expect({
        stray,
        reached: chatSends.length,
        queued: await queuedIn('never-made'),
      }).toEqual({ stray: 'not_found', reached: 0, queued: 0 });

      // The current Primary commits: its commit guard holds at the commit.
      const commit =
        (
          before?: () => Promise<void>,
        ): ((request: {
          chatId?: string;
          userMessageId?: string;
        }) => unknown) =>
        async (request) => {
          await before?.();
          const options = sendExecution.options;
          const acceptedInputId = request.userMessageId;
          if (acceptedInputId === undefined)
            throw new Error('An agent send names its input.');
          if (options?.canCommitSend?.() === false)
            throw new Error('Refused at commit.');
          options?.onAgentSendAccepted?.({
            acceptedInputId,
            disposition: 'queued',
            queuedMessageId: `queued-${acceptedInputId}`,
            acceptedAt: new Date().toISOString(),
          });
          return { ok: true, chatId: request.chatId };
        };
      sendOverride.run = commit();
      // A chat tab a person added beside the Primary takes the send
      // (CAN-8872).
      await expect(sendTo('home-tab')).resolves.toMatchObject({
        disposition: 'queued',
        address: { taskId: BOT_PRIMARY_SCOPE_ID, chatId: 'home-tab' },
      });
      await expect(sendTo(primaryChatId)).resolves.toMatchObject({
        disposition: 'queued',
        address: { taskId: BOT_PRIMARY_SCOPE_ID, chatId: primaryChatId },
      });
      expect(chatSends.map((send) => send.chatId)).toEqual([
        'home-tab',
        primaryChatId,
      ]);

      // The Primary is named again (a new revision) after the send bound it:
      // the commit guard refuses, so nothing is accepted.
      sendOverride.run = commit(async () => {
        const store = getBotRegistryStore();
        const record = store
          .snapshot()
          .find((candidate) => candidate.botId === APP_ADVISOR_BOT_ID);
        if (!record) throw new Error('No Orchestrator record.');
        await store.setPrimary(
          APP_ADVISOR_BOT_ID,
          record.primaryRevision,
          primaryChatId,
        );
      });
      await expect(sendTo('primary')).rejects.toMatchObject({
        code: 'not_found',
      });
    } finally {
      delete sendOverride.run;
      setChatStateCommandPort(null);
    }
  });

  it("delivers an agent's send to a custom Bot's Primary, and refuses a Bot hidden by Labs or deleted (CAN-8596)", async () => {
    gate.enabled = true;
    setChatStateCommandPort(getChatStateService());
    const store = getBotRegistryStore();
    const bot = await store.create({ name: 'Release Lead' });
    await ensureBotPrimaryReady(
      bot.botId,
      captureLocalBotEffectAdmission(bot.botId),
    );
    await store.loadForRead();
    const botPrimary =
      store.snapshot().find((record) => record.botId === bot.botId)
        ?.primaryChatId ?? '';
    expect(botPrimary).not.toBe('');
    // An Orchestrator agent, as a workflow step or a chat, sends to the Bot.
    const sendToBot = (): ReturnType<typeof dispatchAgentChatSend> =>
      dispatchAgentChatSend(
        {
          type: 'bots.send_message',
          botId: bot.botId,
          taskId: BOT_PRIMARY_SCOPE_ID,
          chatId: 'primary',
          text: 'Status?',
        },
        {
          surfaces,
          caller: {
            kind: 'app_advisor',
            source: {
              projectId: APP_ADVISOR_PROJECT_ID,
              worktreeId: 'entry-recent',
              chatId: 'chat-recent',
            },
          },
        },
      );
    const refusal = (): Promise<string> =>
      sendToBot().then(
        () => 'sent',
        (error: unknown) =>
          error instanceof AgentChatSendError ? error.code : String(error),
      );
    const reachedBefore = chatSends.length;
    sendOverride.run = (request): unknown => {
      const acceptedInputId = request.userMessageId;
      if (acceptedInputId === undefined)
        throw new Error('An agent send names its input.');
      if (sendExecution.options?.canCommitSend?.() === false)
        throw new Error('Refused at commit.');
      sendExecution.options?.onAgentSendAccepted?.({
        acceptedInputId,
        disposition: 'queued',
        queuedMessageId: `queued-${acceptedInputId}`,
        acceptedAt: new Date().toISOString(),
      });
      return { ok: true, chatId: request.chatId };
    };
    try {
      // The Bot reports that it takes messages, and the send reaches its
      // Primary in the Bot's own scope.
      expect(requireBot(bot.botId).capabilities.sendMessages).toBe(true);
      await expect(sendToBot()).resolves.toMatchObject({
        disposition: 'queued',
        address: {
          botId: bot.botId,
          taskId: BOT_PRIMARY_SCOPE_ID,
          chatId: botPrimary,
        },
      });
      expect(chatSends.slice(reachedBefore)).toEqual([
        {
          projectId: projectIdForBotId(bot.botId),
          worktreeId: BOT_PRIMARY_SCOPE_ID,
          chatId: botPrimary,
        },
      ]);

      // Bots turned off in Labs hide the Bot: a typed refusal, nothing sent.
      gate.enabled = false;
      expect(await refusal()).toBe('unknown_bot');
      gate.enabled = true;

      // A deleted Bot is refused the same way, and nothing is sent.
      const live = store
        .snapshot()
        .find((record) => record.botId === bot.botId);
      if (!live) throw new Error('No Bot record.');
      await store.delete(bot.botId, live.revision);
      expect(await refusal()).toBe('unknown_bot');
      expect(chatSends.length).toBe(reachedBefore + 1);
    } finally {
      delete sendOverride.run;
      setChatStateCommandPort(null);
    }
  });

  it('fails closed when Bots turn off after a read bound the Primary', async () => {
    gate.enabled = true;
    const { admission } = await resolveBotReadBinding(
      readHistory(BOT_PRIMARY_SCOPE_ID, 'primary'),
      caller,
    );
    await expect(admitBotEffect(admission, () => 'read')).resolves.toBe('read');
    gate.enabled = false;
    await expect(admitBotEffect(admission, () => 'read')).rejects.toMatchObject(
      { code: 'not_found' },
    );
  });

  it('never returns a Primary row from a Bot-wide listing when Bots turn off before the page returns', async () => {
    gate.enabled = true;
    listingRace.armed = true;
    let response: Response;
    try {
      response = await list('bots.list_task_chats');
    } finally {
      listingRace.armed = false;
      listingRace.listed = false;
    }
    expect(gate.enabled).toBe(false);
    expect(
      response.ok ? rows(response).map((row) => row.role) : response.error,
    ).toEqual({
      code: 'cursor_context_changed',
      message: 'This bot context changed. Restart the request.',
    });
    // Restarted, the listing shows the Work Entry chat and no Primary.
    const chats = rows(await list('bots.list_task_chats'));
    expect(chats.map((row) => [row.chatId, row.role])).toEqual([
      ['chat-recent', undefined],
    ]);
  });

  it('refuses the alias and home exactly as before while Bots are off', async () => {
    gate.enabled = false;

    for (const taskId of [BOT_PRIMARY_SCOPE_ID, 'entry-recent'])
      await expect(bind(taskId, 'primary')).resolves.toEqual({
        ok: false,
        code: 'not_found',
        message: NO_PRIMARY,
      });
    await expect(
      bind(BOT_PRIMARY_SCOPE_ID, primaryChatId),
    ).resolves.toMatchObject({ ok: false, code: 'not_found' });
    expect(
      listRefusal(await list('bots.list_task_chats', BOT_PRIMARY_SCOPE_ID)),
    ).toBe('not_found');
    const chats = rows(await list('bots.list_task_chats'));
    expect(chats.map((row) => [row.chatId, row.role])).toEqual([
      ['chat-recent', undefined],
    ]);
    const tasks = rows(await list('bots.list_tasks'));
    expect(tasks.map((row) => row.taskId)).toEqual(['entry-recent']);
    await expect(bind('entry-recent', 'chat-recent')).resolves.toEqual({
      ok: true,
      taskId: 'entry-recent',
      chatId: 'chat-recent',
    });
  });

  it('settles a workflow authored by a replaced Orchestrator Primary permanently', async () => {
    gate.enabled = true;
    const origin = {
      projectId: APP_ADVISOR_PROJECT_ID,
      worktreeId: BOT_PRIMARY_SCOPE_ID,
      chatId: primaryChatId,
    };
    const revalidate = (): Promise<void> =>
      revalidatePipelineAgentOrigin(
        origin,
        { kind: 'personal' },
        APP_ADVISOR_PROJECT_ID,
      );
    await expect(revalidate()).resolves.toBeUndefined();
    const store = getBotRegistryStore();
    const record = store
      .snapshot()
      .find((candidate) => candidate.botId === APP_ADVISOR_BOT_ID);
    if (!record) throw new Error('No Orchestrator record.');
    await store.setPrimary(
      APP_ADVISOR_BOT_ID,
      record.primaryRevision,
      'home-tab',
    );
    const entries = await import('../../lib/cowork-work-entries');
    const lookup = jest
      .spyOn(entries, 'resolveWorkEntryForChat')
      .mockRejectedValueOnce(new Error('The Work Entry registry is missing.'));
    try {
      await expect(revalidate()).rejects.toMatchObject({
        code: 'agent_origin_unavailable',
        message:
          "The Orchestrator chat that set up this workflow was archived or removed, so its runs can't act for it any more. Duplicate the workflow to run it as yours.",
      });
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });
});
