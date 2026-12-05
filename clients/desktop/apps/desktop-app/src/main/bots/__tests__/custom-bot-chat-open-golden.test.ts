/**
 * CAN-8614 golden: main lets a person open a custom Bot's own chats. A window
 * open request that names a custom Bot may name one of its chats or Tasks,
 * which main resolves in that Bot's workspace; fields that name only the
 * default Bot's archives or prompts are still refused beside a custom Bot
 * (its own new chat is admitted since CAN-8682), an unavailable Bot is still refused (fail closed), and settings
 * cannot also open a chat. A workflow run that sent to a custom Bot records
 * that Bot's workspace, so the run's Go to chat finds the chat there; a run
 * for the Orchestrator records what it did before.
 *
 * A custom Bot's Primary scope holds its current Primary and the earlier
 * Primary sessions a handoff left there, and is never a Task: main opens
 * those chats too, and still refuses an id that is none of the Bot's.
 *
 * The floating panel lists only the Orchestrator's chats, so a custom Bot's
 * chat opens on the docked page when the Bot is not showing, and in the
 * separate window when that window already shows; the Orchestrator opens as
 * before.
 *
 * Covers the admission of `app-advisor:window-open`
 * (`IPC_CHANNELS.appAdvisorWindowOpen`, `api.appAdvisor.openWindow`) and the
 * run-result fields recorded for a pipeline's `core.chat.message.send`.
 */
import type { AppAdvisorWindowOpenRequest } from '@canopy/desktop-shared/types';
import type { PipelineChatSendRecord } from '@canopy/execution-engine/types/pipeline';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  admitBotWindowTarget,
  botWindowLayout,
  botWindowSelectionProjectId,
  resolveBotWindowChat,
  type BotWindowChatDeps,
  type BotWindowTargetDeps,
} from '../bot-window-target';
import { automationRunResultFromChatSend } from '../../automations/pipeline-run-chat-sends';

const BOT_ID: BotId = 'bot_01m8s1g2qf0nex3ns0tne8ac24';
const CHAT_ID = '894fc9eb-6a3c-4b8e-9f0e-6c1f0e8b2a11';
const TASK_ID = '5d2f7c1e-3b4a-4c9d-8e6f-1a2b3c4d5e6f';
const MESSAGE_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const PRIMARY_CHAT_ID = '85d86537-1c2b-4d3e-8f4a-5b6c7d8e9f0a';
const EARLIER_PRIMARY_CHAT_ID = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
const ARCHIVED_HOME_CHAT_ID = '6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c';
const UNKNOWN_CHAT_ID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';

function deps(available = true): BotWindowTargetDeps & {
  readonly primaries: BotId[];
} {
  const primaries: BotId[] = [];
  return {
    primaries,
    assertBotAvailable: (): Promise<void> =>
      available
        ? Promise.resolve()
        : Promise.reject(new Error('Bot was not found.')),
    ensurePrimary: (botId): Promise<void> => {
      primaries.push(botId);
      return Promise.resolve();
    },
    readSavedProjectName: (): Promise<null> => Promise.resolve(null),
  };
}

function admit(
  request: AppAdvisorWindowOpenRequest,
  available = true,
): ReturnType<typeof admitBotWindowTarget> {
  return admitBotWindowTarget(request, deps(available));
}

/**
 * A custom Bot's workspace as main reads it: a Task holds `CHAT_ID`; its
 * Primary scope holds the current Primary, an earlier Primary session and
 * an archived chat.
 */
function chatDeps(): BotWindowChatDeps {
  const botProjectId = projectIdForBotId(BOT_ID);
  return {
    resolveWorkEntryForChat: (projectId, chatId) =>
      Promise.resolve(
        projectId === botProjectId && chatId === CHAT_ID
          ? { entryId: TASK_ID, archivedInEntryId: null }
          : { entryId: null, archivedInEntryId: null },
      ),
    readLiveChatIds: (projectId, scopeId) =>
      Promise.resolve(
        projectId === botProjectId && scopeId === BOT_PRIMARY_SCOPE_ID
          ? [PRIMARY_CHAT_ID, EARLIER_PRIMARY_CHAT_ID]
          : [],
      ),
    readArchivedChatIds: (projectId, scopeId) =>
      Promise.resolve(
        projectId === botProjectId && scopeId === BOT_PRIMARY_SCOPE_ID
          ? [ARCHIVED_HOME_CHAT_ID]
          : [],
      ),
  };
}

function sendRecord(botId: string): PipelineChatSendRecord {
  return {
    version: 1,
    address: { kind: 'bot', botId, taskId: TASK_ID, chatId: CHAT_ID },
    userMessageId: MESSAGE_ID,
    state: 'sent',
    chatCreated: true,
    acceptedAt: '2026-12-01T16:56:00.000Z',
  };
}

describe("opening a custom Bot's own chats (CAN-8614)", () => {
  it("admits a custom Bot with one of its chats or Tasks, resolved in that Bot's workspace", async () => {
    const chat = await admit({ botId: BOT_ID, chatId: CHAT_ID });
    expect(chat).toEqual({ botId: BOT_ID });
    expect(botWindowSelectionProjectId(chat)).toBe(projectIdForBotId(BOT_ID));
    const turn = await admit({
      botId: BOT_ID,
      chatId: CHAT_ID,
      userMessageId: MESSAGE_ID,
    });
    expect(turn).toEqual({ botId: BOT_ID });
    const task = await admit({ botId: BOT_ID, workEntryId: TASK_ID });
    expect(botWindowSelectionProjectId(task)).toBe(projectIdForBotId(BOT_ID));
  });

  it("opens a custom Bot's current and earlier Primary chats, and refuses another id", async () => {
    const projectId = botWindowSelectionProjectId(
      await admit({ botId: BOT_ID, chatId: PRIMARY_CHAT_ID }),
    );
    await expect(
      resolveBotWindowChat(projectId, PRIMARY_CHAT_ID, chatDeps()),
    ).resolves.toEqual({ archived: false });
    await expect(
      resolveBotWindowChat(projectId, EARLIER_PRIMARY_CHAT_ID, chatDeps()),
    ).resolves.toEqual({ archived: false });
    await expect(
      resolveBotWindowChat(projectId, ARCHIVED_HOME_CHAT_ID, chatDeps()),
    ).resolves.toEqual({ archived: true });
    // A Task's chat opens as before.
    await expect(
      resolveBotWindowChat(projectId, CHAT_ID, chatDeps()),
    ).resolves.toEqual({ archived: false });
    await expect(
      resolveBotWindowChat(projectId, UNKNOWN_CHAT_ID, chatDeps()),
    ).rejects.toThrow(`Unknown Bot chat ${UNKNOWN_CHAT_ID}.`);
    // The Orchestrator does not open a custom Bot's Primary chat.
    await expect(
      resolveBotWindowChat(APP_ADVISOR_PROJECT_ID, PRIMARY_CHAT_ID, chatDeps()),
    ).rejects.toThrow(`Unknown App Advisor chat ${PRIMARY_CHAT_ID}.`);
  });

  it("resolves the default Bot's chats in the Orchestrator's workspace, as before", async () => {
    expect(botWindowSelectionProjectId(null)).toBe(APP_ADVISOR_PROJECT_ID);
    expect(
      botWindowSelectionProjectId(
        await admit({ botId: APP_ADVISOR_BOT_ID, chatId: CHAT_ID }),
      ),
    ).toBe(APP_ADVISOR_PROJECT_ID);
  });

  // A custom Bot's own new chat is admitted since CAN-8682
  // (custom-bot-new-chat-golden).
  it("still refuses the default Bot's archives and prompts beside a custom Bot", async () => {
    await expect(
      admit({ botId: BOT_ID, archivedOverview: {} }),
    ).rejects.toThrow('A custom Bot opens only its own chats.');
    await expect(admit({ botId: BOT_ID, quickPrompt: 'hi' })).rejects.toThrow(
      'A custom Bot opens only its own chats.',
    );
    // The main sidebar's Archive names an Orchestrator chat (CAN-9018).
    await expect(
      admit({ botId: BOT_ID, archiveWorkEntryId: CHAT_ID }),
    ).rejects.toThrow('A custom Bot opens only its own chats.');
  });

  it('refuses an unavailable custom Bot and settings that also open a chat', async () => {
    await expect(
      admit({ botId: BOT_ID, chatId: CHAT_ID }, false),
    ).rejects.toThrow('Bot was not found.');
    await expect(
      admit({ botId: BOT_ID, openSettings: true, chatId: CHAT_ID }),
    ).rejects.toThrow('Settings open without a chat.');
  });

  it("records a custom Bot's workspace on a workflow run that sent to it", () => {
    expect(
      automationRunResultFromChatSend(sendRecord(BOT_ID), undefined),
    ).toEqual({
      appAdvisorChatId: CHAT_ID,
      projectId: projectIdForBotId(BOT_ID),
      userMessageId: MESSAGE_ID,
    });
    expect(
      automationRunResultFromChatSend(
        sendRecord(APP_ADVISOR_BOT_ID),
        undefined,
      ),
    ).toEqual({ appAdvisorChatId: CHAT_ID, userMessageId: MESSAGE_ID });
  });

  it("opens a custom Bot's chat where it can show, and the Orchestrator as before", () => {
    // customBot, requested, shown (null: hidden), selectsChat, expected.
    const cases = [
      // Not showing, or the Orchestrator floating: docked, never floating.
      [true, undefined, null, true, 'docked'],
      [true, undefined, 'floating', true, 'docked'],
      [true, 'floating', null, true, 'docked'],
      [true, undefined, null, false, 'docked'],
      // Its separate window shows: a child row or Go to chat opens it there.
      [true, 'docked', 'full', true, 'full'],
      [true, undefined, 'full', true, 'full'],
      // Docked stays docked; the Bot's row still docks; archives open full.
      [true, undefined, 'docked', true, undefined],
      [true, 'docked', 'full', false, 'docked'],
      [true, 'full', null, true, 'full'],
      // The Orchestrator keeps what it asks for.
      [false, undefined, null, true, undefined],
      [false, undefined, 'floating', true, undefined],
      [false, 'docked', 'full', true, 'docked'],
      [false, 'floating', null, true, 'floating'],
    ] as const;
    for (const [customBot, requested, shown, selectsChat, expected] of cases)
      expect(
        botWindowLayout(requested, { customBot, selectsChat, shown }),
      ).toBe(expected);
  });
});
