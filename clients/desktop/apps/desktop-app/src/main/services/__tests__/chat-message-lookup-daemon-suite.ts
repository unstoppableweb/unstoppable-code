import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type * as BotWindowTargetModule from '../../bots/bot-window-target';
import type * as SendModule from '../../agent-messaging/send-orchestration';

const BOT_ID: BotId = 'bot_01m989c9m0zc6vwdz24r4731aa';
const PRIMARY = 'primary-c';
const FIRST_JOB = 'first-job-m';
const SNAPSHOT = 'core.chat.snapshot.get';
const BLOCKS_PAGE = 'core.chat.transcript.blocks.page';
const SCOPE = {
  projectId: projectIdForBotId(BOT_ID),
  worktreeId: BOT_PRIMARY_SCOPE_ID,
  chatId: PRIMARY,
};

interface Graph {
  readonly chat: { saved: string[]; queued: string[]; recorded: string[] };
  readonly failing: Set<string>;
  readonly botWindow: typeof BotWindowTargetModule;
  readonly send: typeof SendModule;
}

async function withDaemonChat(
  use: (graph: Graph) => Promise<void>,
): Promise<void> {
  const chat: Graph['chat'] = { saved: ['hello-m'], queued: [], recorded: [] };
  const failing = new Set<string>();
  const query = jest.fn();
  const mocks: Record<string, Record<string, unknown>> = {
    '../chat-state-construction-gate': {
      isChatStateConstructionAdmitted: () => false,
    },
    '../../canopy-runtime/daemon-chat-session': {
      openDaemonChatSession: () => Promise.resolve({ query }),
    },
    '../../ipc/chat-state': {
      getChatStateCommandPort: () => ({
        getState: () =>
          Promise.resolve({
            tabsFile: { tabs: [{ id: PRIMARY, messages: [] }] },
            runtimeByChatId: {},
          }),
      }),
    },
  };
  for (const [path, overrides] of Object.entries(mocks))
    jest.doMock(
      path,
      () =>
        new Proxy(
          { __esModule: true, ...overrides },
          {
            get: (mocked, name): unknown =>
              Reflect.get(
                Object.hasOwn(mocked, name)
                  ? mocked
                  : jest.requireActual<object>(path),
                name,
              ),
          },
        ),
    );
  try {
    await jest.isolateModulesAsync(async () => {
      const { CanopyClientError } = await import('@canopy/core-client');
      const answers: Record<string, (messageId: string) => unknown> = {
        [BLOCKS_PAGE]: (messageId) => {
          if (chat.saved.includes(messageId))
            return {
              projection: 'bounded-v1',
              messageId,
              firstBlockOrdinal: 0,
              entries: [],
              blockCount: 0,
              transcriptRevision: 1,
            };
          throw new CanopyClientError({
            kind: 'not_found',
            code: `${BLOCKS_PAGE}.notFound`,
            message: 'The chat transcript was not found.',
            retry: { kind: 'never' },
          });
        },
        [SNAPSHOT]: () => ({
          tabs: {
            activeTabId: PRIMARY,
            items: [
              {
                chatId: PRIMARY,
                kind: 'chat',
                facts: {
                  watcherInputs: {
                    start: null,
                    rows: chat.recorded.map((inputId) => ({
                      inputId,
                      acceptedAt: 1,
                      settled: [],
                    })),
                    truncated: false,
                  },
                },
              },
            ],
          },
          archives: [],
          queue: [],
          runtimeByChatId: {
            [PRIMARY]: {
              status: 'streaming',
              queuedMessageIds: chat.queued.map((id) => `row-${id}`),
              queuedInputs: chat.queued.map((inputId) => ({
                queueId: `row-${inputId}`,
                inputId,
              })),
            },
          },
        }),
      };
      query.mockImplementation(
        async (operation: string, params: { messageId: string }) => {
          await Promise.resolve();
          if (failing.has(operation))
            throw new CanopyClientError({
              kind: 'unavailable',
              message: 'Chat storage is temporarily unavailable.',
              retry: { kind: 'same_request', delayMs: 1_000 },
            });
          return answers[operation]?.(params.messageId);
        },
      );
      await use({
        chat,
        failing,
        botWindow: await import('../../bots/bot-window-target'),
        send: await import('../../agent-messaging/send-orchestration'),
      });
    });
  } finally {
    for (const path of Object.keys(mocks)) forgetDoMock(jest, path);
  }
}

const openWithFirstJob = ({
  botWindow,
  send,
}: Graph): Promise<BotWindowTargetModule.BotWindowTarget | null> =>
  botWindow.admitBotWindowTarget(
    {
      botId: BOT_ID,
      firstPrompt: 'Review the open PRs.',
      promptOwner: 3,
      firstPromptUserMessageId: FIRST_JOB,
    },
    {
      assertBotAvailable: () => Promise.resolve(),
      ensurePrimary: () => Promise.resolve(),
      readSavedProjectName: () => Promise.resolve(null),
      readPrimaryChatId: () => Promise.resolve(PRIMARY),
      firstPromptHeld: (_botId, _chatId, userMessageId) =>
        send.agentSendHeld(SCOPE, {
          commandId: `bot-first-prompt-${userMessageId}`,
          userMessageId,
        }),
    },
  );

const UNCHECKED = "Couldn't check this Bot's chat.";

export function registerChatMessageLookupDaemonGolden(): void {
  describe('CAN-9908: main asks core-daemon whether a chat holds a message', () => {
    it("sends a new Bot's first job once, also when its Bot is opened twice or after a restart", () =>
      withDaemonChat(async (graph) => {
        const { botWindow, chat } = graph;
        const claims = botWindow.createBotFirstPromptClaims();
        const first = await openWithFirstJob(graph);
        const second = await openWithFirstJob(graph);
        expect(botWindow.takeBotFirstPrompt(first, claims)).toMatchObject({
          chatId: PRIMARY,
          userMessageId: FIRST_JOB,
        });
        expect(botWindow.takeBotFirstPrompt(second, claims)).toBeNull();
        chat.queued = [FIRST_JOB];
        await expect(openWithFirstJob(graph)).resolves.toEqual({
          botId: BOT_ID,
        });
        chat.queued = [];
        chat.saved = [FIRST_JOB, 'answer-m'];
        await expect(openWithFirstJob(graph)).resolves.toEqual({
          botId: BOT_ID,
        });
      }));

    it('sends no first job while the chat cannot be read, or while the job left the queue and is not saved yet', () =>
      withDaemonChat(async (graph) => {
        const { chat, failing } = graph;
        for (const operation of [SNAPSHOT, BLOCKS_PAGE]) {
          failing.add(operation);
          await expect(openWithFirstJob(graph)).rejects.toThrow(UNCHECKED);
          failing.clear();
        }
        chat.recorded = [FIRST_JOB];
        await expect(openWithFirstJob(graph)).rejects.toThrow(UNCHECKED);
        chat.recorded = ['another-m'];
        expect((await openWithFirstJob(graph))?.firstPrompt).toBeDefined();
      }));
  });
}
