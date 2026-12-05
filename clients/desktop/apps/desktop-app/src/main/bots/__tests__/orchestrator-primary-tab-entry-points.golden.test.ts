/**
 * CAN-9023 golden: with Bots on, a quick prompt, a Slack thread and a Task the
 * Orchestrator creates for itself open as new chat tabs beside the
 * Orchestrator's Primary chat (scope `home`), never as Tasks and never in a
 * tab the person is using. Over a disposable data directory with the real Bot
 * registry, Primary and Slack conversations record:
 * - A quick prompt with no chosen Work Entry targets `home` without creating
 *   an entry or taking over a starter; Bots off, a Primary not yet named and
 *   a chosen entry keep their Work Entry.
 * - A new Slack thread opens its tab in `home` and keeps it there; a thread
 *   already in the Slack conversations entry stays there; two first messages
 *   of one thread land in one scope; Slack reads admit only its own tabs
 *   there; a `home` thread is refused, before anything is written, while
 *   Bots are off, and the Primary is never a Slack thread's tab: a send
 *   naming it saves nothing, so Slack never gains a read of the Primary.
 * - Only the Orchestrator's own `bots.create_task` for itself, from the
 *   canonical action that opts in, opens in `home`; the legacy advisor-chat
 *   adapter, another Bot, a project agent, a workflow run, a task chat and
 *   Bots off keep creating the Task.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';

const gate = { enabled: false };

jest.mock('electron', () => ({
  app: { isPackaged: false, getPath: (): string => tmpdir() },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));
// The new tab's model; the Orchestrator's own default is not under test.
jest.mock('../../agents/agent-default-model', (): object => ({
  resolveBotChatStartSelection: (): Promise<object> =>
    Promise.resolve({ model: 'claude-test' }),
}));
jest.mock('../../remote-control/host/remote-chat-create', (): object => ({
  resolveRemoteCreateTabSeed: (): Promise<object> =>
    Promise.resolve({ model: 'claude-test' }),
  remoteCreateTabNoModelMessage: (): string => 'No model.',
}));

import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { SLACK_THREAD_PRIMARY_UNAVAILABLE_REFUSAL } from '@canopy/protocol/remote-control/channels';
import { captureLocalBotEffectAdmission } from '../bot-effect-admission';
import { ensureBotPrimaryReady } from '../primary-provisioning';
import { readBotPrimary } from '../primary-chat';
import { listWorkEntryIds } from '../../lib/cowork-work-entries';
import { getAppAdvisorSlackConversationsFilePath } from '../../lib/paths';
import { resolveQuickPromptTarget } from '../../app-advisor/quick-prompt-target';
import {
  createHostedOrchestratorDesktop,
  isSlackConversationsChat,
  resolveSlackConversationsEntry,
  resolveSlackThreadScope,
} from '../../remote-control/host/hosted-orchestrator-desktop';
import { routesOwnTaskToPrimaryScope } from '../../agent-messaging/creation-orchestration';

const THREAD_A = '4d5e6f7a-8b9c-4d0e-8f1a-2b3c4d5e6f7a';
const THREAD_B = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
const THREAD_C = '6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c';
const PROMPT_CHAT = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
const SLACK_ATTRIBUTION = {
  firstPartyClient: 'slack',
  sender: { kind: 'slack', name: 'Pat' },
} as never;

let root = '';
let previousDataDir: string | undefined;

jest.setTimeout(60_000);

beforeEach(async () => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'orchestrator-primary-entry-points-'));
  const dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  await mkdir(join(dataDir, 'app-workspaces', APP_ADVISOR_PROJECT_ID), {
    recursive: true,
  });
  resetResolvedCanopyDataDirForTests();
  gate.enabled = false;
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

/** Bots on and the Orchestrator's Primary named. */
async function primaryReady(): Promise<string> {
  gate.enabled = true;
  await ensureBotPrimaryReady(
    APP_ADVISOR_BOT_ID,
    captureLocalBotEffectAdmission(APP_ADVISOR_BOT_ID),
  );
  const primary = readBotPrimary(APP_ADVISOR_BOT_ID);
  if (primary === null) throw new Error('The Primary was not named.');
  return primary.chatId;
}

/** The chats the Slack conversations record names, with their scope. */
async function recordedSlackChats(): Promise<
  { chatId: string; entryId: string }[]
> {
  const text = await readFile(
    getAppAdvisorSlackConversationsFilePath(),
    'utf8',
  );
  const record: unknown = JSON.parse(text);
  const chats: unknown = Reflect.get(Object(record), 'chats');
  if (!Array.isArray(chats)) throw new Error('No chats in the record.');
  return chats.map((chat: unknown) => ({
    chatId: String(Reflect.get(Object(chat), 'chatId')),
    entryId: String(Reflect.get(Object(chat), 'entryId')),
  }));
}

/** A Slack send through the real desktop wiring, over an empty chat state. */
function slackDesktop(): {
  commands: ChatCommandRequest[];
  open: (entryId: string, chatId: string) => Promise<unknown>;
} {
  const commands: ChatCommandRequest[] = [];
  const applied = (request: ChatCommandRequest): ChatCommandResult => ({
    commandId: request.commandId,
    revision: commands.length,
    outcome: 'applied',
    entityId:
      'tabId' in request.command && typeof request.command.tabId === 'string'
        ? request.command.tabId
        : undefined,
  });
  const desktop = createHostedOrchestratorDesktop({
    chatPort: () => ({
      getState: (): Promise<ChatStateSnapshot> =>
        Promise.resolve({
          tabsFile: { version: 1, tabs: [], activeTabId: null },
          archives: [],
          runtimeByChatId: {},
        } as unknown as ChatStateSnapshot),
      transcriptPage: (): Promise<never> =>
        Promise.reject(new Error('Not read.')),
    }),
    dispatch: (request) => {
      commands.push(request);
      return Promise.resolve(applied(request));
    },
  });
  return {
    commands,
    open: (entryId, chatId) =>
      desktop.openSlackTab(
        { entryId, chatId, userMessageId: 'message-1', commandId: 'send-1' },
        SLACK_ATTRIBUTION,
        () =>
          Promise.resolve({
            commandId: 'send-1',
            revision: 1,
            outcome: 'applied',
            messageId: 'message-1',
          }),
      ),
  };
}

describe('Quick prompt, Slack and the Orchestrator’s own chats open beside its Primary (CAN-9023)', () => {
  it('a quick prompt opens a new tab beside the Primary only while Bots are on', async () => {
    // Bots off: a Work Entry for the prompt, as before.
    const off = await resolveQuickPromptTarget({}, PROMPT_CHAT);
    expect(off).toEqual({
      entryId: PROMPT_CHAT,
      removeEntryOnFailure: true,
      replaceActiveEmpty: true,
    });

    // Bots on but no Primary named yet (this test runs first): still a Work
    // Entry.
    gate.enabled = true;
    const second = '8b9c0d1e-2f3a-4b4c-8d5e-6f7a8b9c0d1e';
    await expect(resolveQuickPromptTarget({}, second)).resolves.toMatchObject({
      entryId: second,
    });

    // Bots on with a Primary: a new tab in `home`, no Task, no starter taken
    // over and nothing to remove on failure.
    await primaryReady();
    const entriesBefore = await listWorkEntryIds(APP_ADVISOR_PROJECT_ID);
    await expect(
      resolveQuickPromptTarget(
        { quickPromptTitle: 'Debug Morning summary' },
        '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
      ),
    ).resolves.toEqual({
      entryId: BOT_PRIMARY_SCOPE_ID,
      removeEntryOnFailure: false,
      replaceActiveEmpty: false,
    });
    expect(await listWorkEntryIds(APP_ADVISOR_PROJECT_ID)).toEqual(
      entriesBefore,
    );

    // A chosen Work Entry keeps its target.
    await expect(
      resolveQuickPromptTarget({ quickPromptWorkEntryId: PROMPT_CHAT }, 'x'),
    ).resolves.toEqual({
      entryId: PROMPT_CHAT,
      removeEntryOnFailure: false,
      replaceActiveEmpty: false,
    });
  });

  it('a new Slack thread opens its own tab beside the Primary and keeps it; older threads stay', async () => {
    // Bots off: the Slack conversations entry, as before.
    const slackEntry = await resolveSlackThreadScope(THREAD_A);
    expect(slackEntry).not.toBe(BOT_PRIMARY_SCOPE_ID);
    expect(slackEntry).toBe(await resolveSlackConversationsEntry());

    const primaryChatId = await primaryReady();
    // A thread already in the Slack conversations entry stays there.
    await expect(resolveSlackThreadScope(THREAD_A)).resolves.toBe(slackEntry);
    // Two first messages of a new thread at once land in one scope: `home`.
    await expect(
      Promise.all([
        resolveSlackThreadScope(THREAD_B),
        resolveSlackThreadScope(THREAD_B),
      ]),
    ).resolves.toEqual([BOT_PRIMARY_SCOPE_ID, BOT_PRIMARY_SCOPE_ID]);

    // The thread's tab is created there under its own ID, then sent to.
    const slack = slackDesktop();
    await expect(slack.open(BOT_PRIMARY_SCOPE_ID, THREAD_B)).resolves.toEqual(
      expect.objectContaining({ status: 'dispatched' }),
    );
    expect(
      slack.commands.map((request) => [
        request.worktreeId,
        request.command.type,
        'tabId' in request.command ? request.command.tabId : undefined,
      ]),
    ).toEqual([
      [BOT_PRIMARY_SCOPE_ID, 'chat.create_tab', THREAD_B],
      [BOT_PRIMARY_SCOPE_ID, 'chat.patch_tab_settings', THREAD_B],
    ]);

    // Slack reads admit its own tab there, never the Primary or a tab it did
    // not open, and a thread in the Slack entry is not read from `home`.
    await expect(
      isSlackConversationsChat(BOT_PRIMARY_SCOPE_ID, THREAD_B),
    ).resolves.toBe(true);
    await expect(
      isSlackConversationsChat(BOT_PRIMARY_SCOPE_ID, primaryChatId),
    ).resolves.toBe(false);
    await expect(
      isSlackConversationsChat(BOT_PRIMARY_SCOPE_ID, THREAD_A),
    ).resolves.toBe(false);
    await expect(isSlackConversationsChat(slackEntry, THREAD_B)).resolves.toBe(
      false,
    );

    // The Primary itself is never a Slack thread's tab.
    const primaryAttempt = slackDesktop();
    await expect(
      primaryAttempt.open(BOT_PRIMARY_SCOPE_ID, primaryChatId),
    ).resolves.toEqual(expect.objectContaining({ status: 'refused' }));
    expect(primaryAttempt.commands).toEqual([]);
    // The same through the scope resolution a hosted send runs first: a
    // command naming the Primary's chat saves nothing, so its refused send
    // leaves Slack no read of the Primary's transcript.
    await expect(resolveSlackThreadScope(primaryChatId)).resolves.toBe(
      BOT_PRIMARY_SCOPE_ID,
    );
    const hosted = slackDesktop();
    await expect(
      hosted.open(BOT_PRIMARY_SCOPE_ID, primaryChatId),
    ).resolves.toEqual(expect.objectContaining({ status: 'refused' }));
    expect(hosted.commands).toEqual([]);
    expect(
      (await recordedSlackChats()).map((chat) => chat.chatId),
    ).not.toContain(primaryChatId);
    await expect(
      isSlackConversationsChat(BOT_PRIMARY_SCOPE_ID, primaryChatId),
    ).resolves.toBe(false);
    // An ordinary new thread is still saved beside the Primary and read.
    expect(await recordedSlackChats()).toContainEqual({
      chatId: THREAD_B,
      entryId: BOT_PRIMARY_SCOPE_ID,
    });
    // Even a record that names the Primary in `home` (written before this
    // rule, or a chat later made the Primary) never admits a read of it.
    const path = getAppAdvisorSlackConversationsFilePath();
    const saved: unknown = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(
      path,
      JSON.stringify({
        ...Object(saved),
        chats: [
          ...(await recordedSlackChats()),
          { chatId: primaryChatId, entryId: BOT_PRIMARY_SCOPE_ID },
        ],
      }),
    );
    await expect(
      isSlackConversationsChat(BOT_PRIMARY_SCOPE_ID, primaryChatId),
    ).resolves.toBe(false);
    await expect(
      isSlackConversationsChat(BOT_PRIMARY_SCOPE_ID, THREAD_B),
    ).resolves.toBe(true);

    // Bots off: the thread keeps its tab and is refused before anything is
    // written; a new thread goes to the Slack conversations entry again.
    gate.enabled = false;
    await expect(resolveSlackThreadScope(THREAD_B)).resolves.toBe(
      BOT_PRIMARY_SCOPE_ID,
    );
    const refused = slackDesktop();
    await expect(refused.open(BOT_PRIMARY_SCOPE_ID, THREAD_B)).resolves.toEqual(
      {
        status: 'refused',
        reason: SLACK_THREAD_PRIMARY_UNAVAILABLE_REFUSAL,
      },
    );
    expect(refused.commands).toEqual([]);
    await expect(resolveSlackThreadScope(THREAD_C)).resolves.toBe(slackEntry);
    // Bots back on: the thread is again read and sent beside the Primary.
    gate.enabled = true;
    await expect(resolveSlackThreadScope(THREAD_B)).resolves.toBe(
      BOT_PRIMARY_SCOPE_ID,
    );
  });

  it("only the Orchestrator's own Task for itself opens beside the Primary", async () => {
    const orchestrator = {
      kind: 'app_advisor',
      source: {
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: BOT_PRIMARY_SCOPE_ID,
        chatId: 'orchestrator-chat',
      },
    } as const;
    // Only the canonical agent action opts in; the legacy advisor-chat
    // adapter's result promises a registered Work Entry.
    const own = { caller: orchestrator, ownTaskPrimaryTab: true } as const;
    const legacy = { caller: orchestrator } as const;
    const createTask = {
      type: 'bots.create_task',
      botId: APP_ADVISOR_BOT_ID,
      title: 'Plan the week',
      initialMessage: 'Plan the week',
    } as const;
    // Bots off: the Task, as before. (A Primary not yet named is covered by
    // the quick prompt test, which runs first: the registry keeps a named
    // Primary for the rest of the file.)
    await expect(routesOwnTaskToPrimaryScope(createTask, own)).resolves.toBe(
      false,
    );

    await primaryReady();
    await expect(routesOwnTaskToPrimaryScope(createTask, own)).resolves.toBe(
      true,
    );
    await expect(routesOwnTaskToPrimaryScope(createTask, legacy)).resolves.toBe(
      false,
    );
    // Another Bot's chat, a project agent and a workflow run keep the Task.
    for (const caller of [
      {
        kind: 'app_advisor',
        source: {
          projectId: 'bot_01m8s1g2qf0nex3ns0tne8ac24',
          worktreeId: BOT_PRIMARY_SCOPE_ID,
          chatId: 'custom-bot-chat',
        },
      },
      {
        kind: 'project_root',
        source: { projectId: 'project-1', worktreeId: 'w', chatId: 'c' },
      },
      {
        kind: 'pipeline',
        source: {
          executionId: 'execution-1',
          pipelineId: 'workflow',
          stepId: 'create',
          pipelineName: 'Workflow',
          owner: { kind: 'personal' },
        },
      },
    ] as const)
      await expect(
        routesOwnTaskToPrimaryScope(createTask, {
          caller,
          ownTaskPrimaryTab: true,
        }),
      ).resolves.toBe(false);
    // Another Bot's Task and a chat in an existing Task keep their target.
    await expect(
      routesOwnTaskToPrimaryScope(
        { ...createTask, botId: 'bot_01m8s1g2qf0nex3ns0tne8ac24' },
        own,
      ),
    ).resolves.toBe(false);
    await expect(
      routesOwnTaskToPrimaryScope(
        {
          type: 'bots.create_task_chat',
          botId: APP_ADVISOR_BOT_ID,
          taskId: 'entry-1',
          initialMessage: 'Hi',
        },
        own,
      ),
    ).resolves.toBe(false);
  });
});
