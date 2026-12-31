import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_FORK_TOOL_RESULTS_REVISION,
  CORE_CHAT_HOSTED_TURN_BILLING_REVISION,
  CoreChatHostedTurnSettingsGetParamsSchema,
  CoreChatHostedTurnSettingsGetResultSchema,
} from '@canopy/protocol/canopy-core';
import * as hostedSettings from '../daemon-chat-hosted-turn-settings';
import { withStoredSendSettings } from '../../lib/stored-send-settings';
import { wireContinue } from './daemon-chat-harness-switch-route-suite';
import {
  CHAT,
  REPO,
  WINDOW,
  cloneInThisRealm,
  daemonChatHooks,
  posix,
  withDaemonChats,
  type DaemonChats,
} from './daemon-chat-harness';

const MOST_ANSWERS = 256;
const OPERATION = 'core.chat.hostedTurnSettings.get';
const SESSION = '11111111-2222-4333-8444-555555555555';
const RESUME_AT = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
const FORK = 'fork';
const SPLIT = 'mcp__canopy__StartForkedAgent';

const ANSWERS = [
  {
    toolUseId: 'tool-1',
    content: 'Not run in this fork; the call belongs to the source chat.',
  },
  {
    toolUseId: 'tool-2',
    content:
      'This is the independent forked chat. The source chat continues separately.',
  },
];

const RESUMED = {
  sdkSessionId: SESSION,
  claudeForkSession: true,
  claudeForkResumeAt: RESUME_AT,
  claudeForkToolResults: ANSWERS,
};

const FRESH = {
  sdkSessionId: undefined,
  claudeForkSession: undefined,
  claudeForkResumeAt: undefined,
  claudeForkToolResults: undefined,
};

const running = (toolNames: readonly string[]): Partial<PersistedChatTab> => ({
  providerType: 'claude',
  executionHarness: 'claude',
  model: 'claude-opus-4-6',
  sdkSessionId: SESSION,
  messages: [
    {
      id: 'asked',
      role: 'user',
      timestamp: 1,
      blocks: [{ type: 'text', text: 'Split this up.' }],
    },
    {
      id: 'calls',
      role: 'assistant',
      timestamp: 2,
      claudeUuid: RESUME_AT,
      blocks: toolNames.map((toolName, index) => ({
        type: 'tool_use',
        toolUseId: `tool-${String(index + 1)}`,
        toolName,
        input: '{}',
      })),
    },
  ],
});

const send = {
  ...REPO,
  chatId: FORK,
  text: 'Continue',
  userMessageId: 'message-1',
  providerType: 'claude' as const,
  executionHarness: 'claude' as const,
  model: 'claude-opus-4-6',
};

type Asked = ChatSendMessageRequest;
type ForkSession = Pick<Asked, keyof typeof FRESH>;

async function forkOf(
  chats: DaemonChats,
  toolNames: readonly string[] = ['Bash', SPLIT],
): Promise<PersistedChatTab | undefined> {
  await chats.seed(REPO, running(toolNames));
  await expect(
    chats.direct(
      REPO,
      'fork',
      { type: 'chat.fork_tab', sourceTabId: CHAT, targetTabId: FORK },
      WINDOW,
      'core.chat.fork',
    ),
  ).resolves.toMatchObject({ outcome: 'applied', entityId: FORK });
  return chats.tab(REPO, FORK);
}

export function registerClaudeForkToolAnswersSuite(): void {
  posix('CAN-9912: a Claude fork taken while tools were running', () => {
    daemonChatHooks();
    cloneInThisRealm();
    const readSettings = hostedSettings.readHostedTurnSettings;
    const asked = jest.fn<void, [unknown]>();
    let settingsRead: jest.SpyInstance | undefined;

    const connect = ({ daemon }: DaemonChats, revision: number): void => {
      settingsRead = jest
        .spyOn(hostedSettings, 'readHostedTurnSettings')
        .mockImplementation((target) =>
          readSettings(target, {
            route: () => 'daemon',
            session: () =>
              Promise.resolve({
                manifest: { schemaRevisions: new Map([[OPERATION, revision]]) },
                query: async (operation: string, params: unknown) => {
                  asked(params);
                  return CoreChatHostedTurnSettingsGetResultSchema.parse(
                    await daemon(
                      operation,
                      CoreChatHostedTurnSettingsGetParamsSchema.parse(params),
                    ),
                  );
                },
              } as never),
          }),
        );
    };
    const session = async (
      extra: Partial<Asked> = {},
    ): Promise<ForkSession> => {
      const routed = await withStoredSendSettings({ ...send, ...extra });
      if (extra.claudeForkToolResults) {
        expect(routed).toMatchObject(extra);
      }
      const read = await hostedSettings.readHostedTurnSettings(send);
      if (read.status !== 'read') throw new Error('Missing fork settings');
      return {
        sdkSessionId: read.stored.sdkSessionId ?? routed.sdkSessionId,
        claudeForkSession:
          read.stored.claudeForkSessionOnNextSend ?? routed.claudeForkSession,
        claudeForkResumeAt:
          read.claudeForkResumeAt ?? routed.claudeForkResumeAt,
        claudeForkToolResults:
          read.claudeForkToolResults ?? routed.claudeForkToolResults,
      };
    };

    afterEach(() => {
      settingsRead?.mockRestore();
      settingsRead = undefined;
      asked.mockClear();
    });

    it('keeps the session and the tool answers its first send names', async () => {
      await withDaemonChats(async (chats) => {
        await forkOf(chats);
        connect(chats, CORE_CHAT_FORK_TOOL_RESULTS_REVISION);
        await expect(session(RESUMED)).resolves.toEqual(RESUMED);
      });
    });

    it.each<[string, Partial<Asked>]>([
      ['names nothing', {}],
      [
        'names the session, as the composer does',
        {
          sdkSessionId: SESSION,
          claudeForkSession: true,
          claudeForkResumeAt: RESUME_AT,
        },
      ],
    ])(
      'keeps both on a retry before a session was saved that %s',
      async (_retry, extra) => {
        await withDaemonChats(async (chats) => {
          const fork = await forkOf(chats);
          connect(chats, CORE_CHAT_FORK_TOOL_RESULTS_REVISION);
          await expect(session(extra)).resolves.toEqual(RESUMED);
          expect(fork).toMatchObject({
            sdkSessionId: SESSION,
            claudeForkSessionOnNextSend: true,
            forkedFrom: { resumePointRequired: true },
          });
          expect(fork?.forkedFrom).not.toHaveProperty('modelContext');
        });
      },
    );

    it('tells an app that does not ask for tool answers what it was told before', async () => {
      await withDaemonChats(async (chats) => {
        await forkOf(chats);
        connect(chats, CORE_CHAT_HOSTED_TURN_BILLING_REVISION);
        await expect(session()).resolves.toEqual(FRESH);
        await expect(session(RESUMED)).resolves.toEqual(RESUMED);
        expect(asked).toHaveBeenCalled();
        for (const [params] of asked.mock.calls)
          expect(params).not.toHaveProperty('includeForkToolResults');
        const { chat } = CoreChatHostedTurnSettingsGetResultSchema.parse(
          await chats.daemon(OPERATION, {
            scope: { workspaceId: REPO.projectId, worktreeId: REPO.worktreeId },
            chatId: FORK,
          }),
        );
        expect(chat).not.toHaveProperty('claudeForkResumeAt');
        expect(chat).not.toHaveProperty('claudeForkToolResults');
        expect(chat?.settings).not.toHaveProperty('sdkSessionId');
        expect(chat?.settings).not.toHaveProperty(
          'claudeForkSessionOnNextSend',
        );
        expect(chat?.settings.forkedFrom).toEqual({
          ...REPO,
          chatId: CHAT,
          atMessageId: 'calls',
          modelContext: 'fresh',
        });
        expect(chat?.answered).toEqual(
          expect.arrayContaining([
            'sdkSessionId',
            'claudeForkSessionOnNextSend',
          ]),
        );
      });
    });

    it('works as before with a core-daemon that does not know tool answers', async () => {
      await withDaemonChats(async (chats) => {
        const { messages = [], ...source } = running(['Bash', SPLIT]);
        await chats.commit(REPO, [
          {
            type: 'tab.created',
            tab: {
              ...source,
              id: FORK,
              title: 'Fork: Chat',
              createdAt: '2026-12-21T00:00:00.000Z',
              sdkSessionId: undefined,
              messages,
              forkedFrom: {
                ...REPO,
                chatId: CHAT,
                atMessageId: 'calls',
                modelContext: 'fresh',
              },
            },
          },
        ]);
        connect(chats, CORE_CHAT_HOSTED_TURN_BILLING_REVISION);
        await expect(session(RESUMED)).resolves.toEqual(RESUMED);
        await expect(session()).resolves.toEqual(FRESH);
        for (const [params] of asked.mock.calls)
          expect(params).not.toHaveProperty('includeForkToolResults');
      });
    });

    it('starts a fork with more open calls than a turn can answer without the session', async () => {
      await withDaemonChats(async (chats) => {
        const fork = await forkOf(
          chats,
          Array.from({ length: MOST_ANSWERS + 1 }, () => 'Bash'),
        );
        expect(fork).not.toHaveProperty('sdkSessionId');
        expect(fork?.forkedFrom).toMatchObject({ modelContext: 'fresh' });
        connect(chats, CORE_CHAT_FORK_TOOL_RESULTS_REVISION);
        await expect(session()).resolves.toEqual(FRESH);
      });
    });

    it('answers as many open calls as a turn can', async () => {
      await withDaemonChats(async (chats) => {
        await forkOf(
          chats,
          Array.from({ length: MOST_ANSWERS }, () => 'Bash'),
        );
        connect(chats, CORE_CHAT_FORK_TOOL_RESULTS_REVISION);
        const { claudeForkToolResults } = await session();
        expect(claudeForkToolResults).toHaveLength(MOST_ANSWERS);
      });
    });

    it('never hands the session to a chat that continues it on another agent', async () => {
      await withDaemonChats(async (chats) => {
        await chats.seed(REPO, running(['Bash', SPLIT]));
        await expect(
          chats.direct(
            REPO,
            'continue',
            {
              ...wireContinue(REPO, {
                forkedFrom: {
                  ...REPO,
                  chatId: CHAT,
                  atMessageId: 'calls',
                  continuedFromProvider: 'claude',
                },
              }),
              atMessageId: 'calls',
            },
            WINDOW,
            'core.chat.fork',
          ),
        ).resolves.toMatchObject({ outcome: 'applied' });
        const next = await chats.tab(REPO, 'next');
        expect(next).not.toHaveProperty('sdkSessionId');
        expect(next).not.toHaveProperty('claudeForkSessionOnNextSend');
        expect(next?.forkedFrom).toEqual({
          ...REPO,
          chatId: CHAT,
          atMessageId: 'calls',
          continuedFromProvider: 'claude',
        });
      });
    });
  });
}
