import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import * as daemonBotTurn from '../../app-advisor/daemon-bot-turn';
import * as botGate from '../../bots/gate';
import * as daemonOwner from '../electron-daemon-owner';
import * as ownPlugins from '../own-plugins-need-app';
import * as chatService from '../../services/chat-service';
import {
  createMainHostedPeer,
  desktopPeer,
} from '../daemon-chat-main-hosted-peer';
import {
  answer,
  BOTH_OPEN,
  CHAT_ID,
  dismiss,
  first,
  LAUNCH,
  question,
  RESPOND,
  TOOLS_ON,
  withWindow,
  type Scope,
  type Setup,
  type Window,
} from './async-question-answer-route-suite';
import { daemonForTests, eventually } from './daemon-chat-after-commit-suite';

const BOT: Scope = {
  projectId: `bot--${'0'.repeat(25)}1`,
  worktreeId: BOT_PRIMARY_SCOPE_ID,
};
const MODEL = 'gpt-5.3-codex';

async function seedBot(dataRoot: string): Promise<void> {
  const savedAt = '2026-12-22T00:00:00.000Z';
  for (const [file, content] of [
    [
      `app-workspaces/${BOT.projectId}/work-entries.json`,
      { version: 1, entries: [] },
    ],
    ['labs-experiments/bots-effective.json', { version: 1, enabled: true }],
    [
      'bots.json',
      {
        version: 1,
        bots: [
          {
            botId: BOT.projectId.replace('--', '_'),
            kind: 'custom',
            name: 'Helper',
            description: null,
            glyph: { kind: 'default' },
            pins: [],
            showInSidebar: true,
            pinnedToTop: false,
            primaryChatId: CHAT_ID,
            primaryRevision: 1,
            createdAt: savedAt,
            updatedAt: savedAt,
            revision: 0,
            deletedAt: null,
          },
        ],
      },
    ],
  ] as const) {
    const target = join(dataRoot, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(content));
  }
  await mkdir(join(dataRoot, 'app-workspaces', BOT.projectId, 'home'), {
    recursive: true,
  });
  process.env.CANOPY_DATA_DIR = dataRoot;
  jest.spyOn(botGate, 'isBotsExperimentEnabled').mockReturnValue(true);
}

async function withBot(
  run: (window: Window) => Promise<void>,
  tab: Setup['tab'] = {},
  botPrompt?: Setup['botPrompt'],
): Promise<void> {
  const before = process.env.CANOPY_DATA_DIR;
  try {
    await withWindow(
      BOT,
      {
        ...TOOLS_ON,
        prepare: async (dataRoot): Promise<void> => {
          await seedBot(dataRoot);
          if (tab?.providerType === 'claude') {
            jest
              .spyOn(daemonOwner, 'unservedTurnBilling')
              .mockResolvedValue(undefined);
            jest
              .spyOn(ownPlugins, 'ownPluginsNeedApp')
              .mockResolvedValue(false);
          }
        },
        ...(botPrompt && { botPrompt }),
        tab: {
          model: MODEL,
          providerType: 'codex',
          executionHarness: 'codex',
          sdkSessionId: 'provider-session',
          ...tab,
        },
      },
      run,
    );
  } finally {
    if (before === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = before;
  }
}

const typed = (userMessageId: string): ChatSendMessageRequest => ({
  ...BOT,
  chatId: CHAT_ID,
  userMessageId,
  text: 'Typed meanwhile',
  model: MODEL,
  providerType: 'codex',
});

type MainPeer = ReturnType<typeof createMainHostedPeer>;

function getsInFirst(
  window: Window,
  message: ChatSendMessageRequest,
): () => Promise<void> {
  let turn: { peer: MainPeer; turnRunId: string } | undefined;
  window.on(
    LAUNCH,
    first(async () => {
      const peer = createMainHostedPeer(
        message,
        desktopPeer,
        new AbortController().signal,
      );
      await peer.open(message, message, { idempotencyKey: 'open' });
      const { turnRunId } = await peer.claim(
        message,
        {},
        { idempotencyKey: 'claim' },
      );
      turn = { peer, turnRunId };
    }),
  );
  return async () => {
    if (!turn) throw new Error('No message got in first');
    await turn.peer.settle(
      message,
      { turnRunId: turn.turnRunId, outcome: 'completed' },
      { idempotencyKey: 'settle' },
    );
  };
}

const sentIds = ({ sent }: Window): string[] =>
  sent.map(({ messageId }) => messageId);

export function registerBotQuestionAnswerRouteSuite(): void {
  describe("an answer to a Bot's question (CAN-9911 row 235)", () => {
    it('reaches the Bot once and never as a plain message, waits for no turn, and a Dismiss sends nothing', async () => {
      await withBot(async (window) => {
        await chatService.dispatchLocalWorktreeChatMessage(typed('typed-1'));
        expect(await window.press(answer(), 'cmd-1')).toMatch(
          /^rejected: This Bot can't take the answer now/,
        );
        expect(await window.openCards()).toEqual(BOTH_OPEN);
        expect(await window.messages()).toEqual({
          inChat: ['typed-1'],
          waiting: [],
        });
        await window.loop.endTurns();
        const saves = window.params('core.chat.message.send').length;
        const pressed = await Promise.all([
          window.press(answer(), 'cmd-1'),
          window.press(answer(), 'cmd-2'),
        ]);
        expect(pressed.filter((result) => result === 'applied')).toHaveLength(
          1,
        );
        expect(window.sent).toHaveLength(2);
        expect(window.sent[1]?.text).toContain('A: next');
        expect((await window.messages()).waiting).toEqual([]);
        expect(await window.press(dismiss())).toBe('applied');
        expect(await window.openCards()).toEqual([]);
        await window.loop.endTurns();
        expect(await window.press(answer())).not.toBe('applied');
        expect(window.sent).toHaveLength(2);
        expect(window.params('core.chat.message.send')).toHaveLength(saves);
      });
    });

    it('is not saved with settings the chat no longer has, and is taken back when the Bot can no longer have it', async () => {
      await withBot(async (window) => {
        window.on(
          RESPOND,
          first(() => window.change({ deferredToolsAllowed: false })),
        );
        expect(await window.press(answer(), 'cmd-moved')).toMatch(
          /^rejected: This chat's settings changed/,
        );
        expect(window.params(LAUNCH)).toEqual([]);
        expect(await window.openCards()).toEqual(BOTH_OPEN);
        window.loop.goneNext = true;
        expect(await window.press(answer(), 'cmd-gone')).toMatch(/^rejected: /);
        expect(await window.openCards()).toEqual(BOTH_OPEN);
        getsInFirst(window, typed('typed-between'));
        expect(await window.press(answer(), 'cmd-late')).toMatch(/^rejected: /);
        expect(await window.openCards()).toEqual(BOTH_OPEN);
        expect(await window.messages()).toEqual({
          inChat: ['typed-between'],
          waiting: [],
        });
        expect(sentIds(window)).toEqual([]);
      });
    });

    describe('CAN-9905: a Bot on Claude, whose turns core-daemon runs', () => {
      const CLAUDE = {
        model: 'claude-sonnet-4-6',
        providerType: 'claude',
        executionHarness: 'claude',
        sdkSessionId: undefined,
      } as const;

      it('gets the answer in one turn there, takes the next one after it, and a Dismiss sends nothing', async () => {
        await withBot(
          async (window) => {
            await window.seed(question('q-next'));
            expect(await window.press(answer(), 'cmd-1')).toBe('applied');
            expect(window.sent).toEqual([
              {
                messageId: 'answer-cmd-1',
                text: expect.stringContaining('A: next') as string,
                by: 'daemon',
              },
            ]);
            expect(window.sent[0]?.text).toContain('"surface":"app_advisor"');
            expect(await window.messages()).toEqual({
              inChat: ['answer-cmd-1'],
              waiting: [],
            });
            expect(await window.press(answer(), 'cmd-1')).toMatch(
              /^(already_)?applied/,
            );
            expect(await window.press(answer('q-next'), 'cmd-2')).toMatch(
              /^rejected: This Bot can't take the answer now/,
            );
            expect(await window.openCards()).toEqual(['q-dismiss', 'q-next']);
            window.endDaemonTurn('answer-cmd-1');
            await eventually(async () =>
              expect(await window.press(answer('q-next'), 'cmd-3')).toBe(
                'applied',
              ),
            );
            expect(sentIds(window)).toEqual(['answer-cmd-1', 'answer-cmd-3']);
            expect(await window.press(dismiss())).toBe('applied');
            expect(await window.openCards()).toEqual([]);
            expect(window.sent).toHaveLength(2);
          },
          CLAUDE,
          () => undefined,
        );
      });

      it('leaves the question open and says why while automatic work still runs, and takes the same answer after it', async () => {
        const { kept: sessions } = await daemonForTests();
        const kept = sessions.daemonClaudeKeptSessions();
        const working = jest.spyOn(kept, 'hasLiveWork').mockReturnValue(true);
        const settings = jest.spyOn(kept, 'liveSettings').mockReturnValue({
          reusable: true,
          cwdRootId: null,
          model: null,
          thinkingLevel: null,
          fullAccess: false,
          planMode: false,
          deferredToolsAllowed: false,
          pluginIds: [],
          account: undefined,
          forPerson: false,
        });
        try {
          await withBot(
            async (window) => {
              expect(await window.press(answer(), 'cmd-1')).toBe(
                "rejected: This Bot can't take the answer now. Answer again when nothing else runs or waits in this chat.",
              );
              expect(window.sent).toEqual([]);
              expect(await window.openCards()).toEqual(BOTH_OPEN);
              expect((await window.messages()).waiting).toEqual([]);
              working.mockReturnValue(false);
              expect(await window.press(answer(), 'cmd-2')).toBe('applied');
              expect(sentIds(window)).toEqual(['answer-cmd-2']);
              expect(await window.openCards()).toEqual(['q-dismiss']);
            },
            CLAUDE,
            () => undefined,
          );
        } finally {
          working.mockRestore();
          settings.mockRestore();
        }
      });

      const between = {
        ...typed('typed-between'),
        model: CLAUDE.model,
        providerType: CLAUDE.providerType,
      };

      it('is taken back when the app keeps the turn and another message gets in first', async () => {
        const selection = jest
          .spyOn(daemonBotTurn, 'daemonBotTurnSelection')
          .mockResolvedValue(undefined);
        try {
          await withBot(async (window) => {
            getsInFirst(window, between);
            expect(await window.press(answer(), 'cmd-late')).toMatch(
              /^rejected: /,
            );
            expect(await window.openCards()).toEqual(BOTH_OPEN);
            expect(await window.messages()).toEqual({
              inChat: ['typed-between'],
              waiting: [],
            });
            expect(sentIds(window)).toEqual([]);
          }, CLAUDE);
        } finally {
          selection.mockRestore();
        }
      });

      it('waits for a message that gets in first, then reaches the Bot once', async () => {
        await withBot(
          async (window) => {
            const endFirst = getsInFirst(window, between);
            expect(await window.press(answer(), 'cmd-late')).toBe('applied');
            expect(await window.openCards()).toEqual(['q-dismiss']);
            expect(sentIds(window)).toEqual([]);
            await endFirst();
            await eventually(() =>
              expect(sentIds(window)).toEqual(['answer-cmd-late']),
            );
            window.endDaemonTurn('answer-cmd-late');
            await eventually(async () =>
              expect(await window.messages()).toEqual({
                inChat: ['typed-between', 'answer-cmd-late'],
                waiting: [],
              }),
            );
            expect(sentIds(window)).toEqual(['answer-cmd-late']);
          },
          CLAUDE,
          () => undefined,
        );
      });

      it('opens the question again and says why when the turn of the answer cannot start', async () => {
        let refusal: { readonly refusal: string } | undefined = {
          refusal: 'This Bot is archived.',
        };
        await withBot(
          async (window) => {
            expect(await window.press(answer(), 'cmd-1')).toBe(
              'rejected: This Bot is archived.',
            );
            expect(window.sent).toEqual([]);
            expect(await window.openCards()).toEqual(BOTH_OPEN);
            expect((await window.messages()).waiting).toEqual([]);
            refusal = undefined;
            expect(await window.press(answer(), 'cmd-2')).toBe('applied');
            expect(sentIds(window)).toEqual(['answer-cmd-2']);
            expect(await window.openCards()).toEqual(['q-dismiss']);
          },
          CLAUDE,
          () => refusal,
        );
      });
    });

    it('is refused in a fork with no message of its own, so the Bot never goes on in the other chat', async () => {
      await withBot(
        async (window) => {
          expect(await window.press(answer())).toMatch(
            /^rejected: This forked chat has no message of its own yet/,
          );
          expect(window.params(RESPOND)).toEqual([]);
          expect(await window.openCards()).toEqual(BOTH_OPEN);
          expect(sentIds(window)).toEqual([]);
        },
        { claudeForkSessionOnNextSend: true },
      );
    });
  });
}
