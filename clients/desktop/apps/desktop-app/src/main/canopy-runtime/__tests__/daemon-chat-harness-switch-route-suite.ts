import type {
  ChatTabPluginSelections,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import {
  clearLiveApprovalMode,
  getLiveApprovalMode,
  setLiveApprovalMode,
} from '../../approvals/live-approval-modes';
import {
  CHAT,
  REPO,
  WINDOW,
  cloneInThisRealm,
  daemonChatHooks,
  posix,
  withDaemonChats,
  type ChatScope,
  type DaemonChats,
} from './daemon-chat-harness';

const SESSION = '11111111-2222-4333-8444-555555555555';

const NEXT = 'next';

const only = (...collectionIds: string[]): ChatTabPluginSelections => ({
  collectionIds,
  skillRefs: [],
  pluginRefs: [],
});

export const wireContinue = (
  scope: ChatScope,
  seed: Record<string, unknown> = {},
  action: Record<string, unknown> = {},
  targetTabId = NEXT,
): Record<string, unknown> => ({
  type: 'chat.fork_tab',
  sourceTabId: CHAT,
  targetTabId,
  atMessageId: 'a1',
  cloneMode: 'continuation',
  destinationCreate: {
    type: 'chat.create_tab',
    tabId: targetTabId,
    seedTab: {
      id: targetTabId,
      title: 'Codex: Fix the parser',
      messages: [],
      createdAt: '2026-12-21T01:00:00.000Z',
      model: 'gpt-5.4',
      providerType: 'codex',
      executionHarness: 'codex',
      pendingSystemInstructions: [
        { id: 'handoff', text: '[SESSION HANDOFF]\n\nThe parser is fixed.' },
      ],
      pluginSelections: only('tools'),
      forkedFrom: {
        ...scope,
        chatId: CHAT,
        atMessageId: 'a1',
        continuedFromProvider: 'claude',
      },
      ...seed,
    },
  },
  ...action,
});

export const USED_CHAT: Partial<PersistedChatTab> = {
  providerType: 'claude',
  executionHarness: 'claude',
  model: 'claude-opus-4-6',
  sdkSessionId: SESSION,
  planMode: true,
  deferredToolsAllowed: false,
  pluginSelections: only('tools'),
  messages: [
    {
      id: 'u1',
      role: 'user',
      timestamp: 1,
      blocks: [{ type: 'text', text: 'Fix the parser.' }],
    },
    {
      id: 'a1',
      role: 'assistant',
      timestamp: 2,
      blocks: [{ type: 'text', text: 'Fixed.' }],
    },
  ],
};

type PluginSupport = ReadonlyMap<
  string,
  { claude: 'native' | 'none'; codex: 'native' | 'compat' | 'none' }
>;

const PLUGIN_SUPPORT: PluginSupport = new Map([
  ['market\u0000both', { claude: 'native', codex: 'compat' }],
  ['market\u0000claude-only', { claude: 'native', codex: 'none' }],
]);

const PROTECTED = {
  outcome: 'rejected',
  refusal: { code: 'primary_chat_protected', operation: 'fork' },
};

const SOURCE = CHAT;

export function registerDaemonChatHarnessSwitchRouteSuite(): void {
  posix('continuing a chat on another harness on core-daemon', () => {
    daemonChatHooks();
    cloneInThisRealm();
    const fork = (
      { direct }: DaemonChats,
      commandId: string,
      action = wireContinue(REPO),
      scope = REPO,
    ): Promise<unknown> =>
      direct(scope, commandId, action, WINDOW, 'core.chat.fork');

    it('copies the transcript to the other harness, and never gives the new chat more than its source has', async () => {
      await withDaemonChats(async (chats) => {
        await chats.seed(REPO, USED_CHAT);
        const before = await chats.tab();
        await expect(
          fork(
            chats,
            'continue',
            wireContinue(REPO, {
              planMode: false,
              deferredToolsAllowed: true,
              pluginSelections: only('tools', 'added'),
            }),
          ),
        ).resolves.toMatchObject({ outcome: 'applied', entityId: NEXT });
        const next = await chats.tab(REPO, NEXT);
        expect(next).toMatchObject({
          model: 'gpt-5.4',
          executionHarness: 'codex',
          approvalMode: 'ask',
          planMode: true,
          deferredToolsAllowed: false,
          pluginSelections: { collectionIds: ['tools'] },
        });
        expect(next?.sdkSessionId).toBeUndefined();
        expect(next?.messages.map(({ id }) => id)).toEqual(['u1', 'a1']);
        expect(await chats.tab()).toEqual(before);
      });
    });

    it('refuses a source whose lower approval mode was not saved, and lowers the copy of one lowered meanwhile', async () => {
      const source = [REPO.projectId, REPO.worktreeId, CHAT] as const;
      const next = [REPO.projectId, REPO.worktreeId, NEXT] as const;
      await withDaemonChats(async (chats) => {
        const { seed, sent, state, tab } = chats;
        try {
          await seed(REPO, { ...USED_CHAT, approvalMode: 'full-access' });
          setLiveApprovalMode(...source, 'ask');
          await expect(fork(chats, 'unsaved')).resolves.toMatchObject({
            outcome: 'rejected',
            reason: expect.stringContaining('approval mode') as unknown,
          });
          expect(sent).not.toHaveBeenCalled();
          expect((await state()).ids).toEqual([CHAT]);
          setLiveApprovalMode(...source, 'full-access');
          sent.mockImplementationOnce(() => {
            setLiveApprovalMode(...source, 'ask');
          });
          await expect(fork(chats, 'lowered')).resolves.toMatchObject({
            outcome: 'applied',
          });
          expect((await tab(REPO, NEXT))?.approvalMode).toBe('ask');
          expect(getLiveApprovalMode(...next)).toBe('ask');
        } finally {
          clearLiveApprovalMode(...source);
          clearLiveApprovalMode(...next);
        }
      });
    });

    it('refuses to resume a named session, or to leave out a message that came after the summary', async () => {
      await withDaemonChats(async (chats) => {
        await chats.seed(REPO, USED_CHAT);
        await expect(
          fork(
            chats,
            'session',
            wireContinue(REPO, {}, { sourceSdkSessionId: SESSION }),
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await chats.commit(REPO, [
          {
            type: 'message.upserted',
            chatId: CHAT,
            message: {
              id: 'late',
              role: 'assistant',
              timestamp: 3,
              blocks: [{ type: 'text', text: 'One more thing.' }],
            },
          },
        ]);
        await expect(fork(chats, 'late')).resolves.toMatchObject({
          outcome: 'rejected',
        });
        expect((await chats.state()).ids).toEqual([CHAT]);
      });
    });

    it('makes one chat when an answer is lost, also after core-daemon restarted', async () => {
      await withDaemonChats(async (chats) => {
        await chats.seed(REPO, USED_CHAT);
        chats.loseAnswers(2);
        await expect(fork(chats, 'continue')).rejects.toThrow();
        await expect(fork(chats, 'continue')).resolves.toMatchObject({
          outcome: 'already_applied',
          entityId: NEXT,
        });
        await chats.restart();
        await expect(fork(chats, 'continue')).resolves.toMatchObject({
          outcome: 'already_applied',
        });
        expect((await chats.state()).ids).toEqual([CHAT, NEXT]);
        expect((await chats.tab(REPO, NEXT))?.messages).toHaveLength(2);
      });
    });

    it('makes the new chat the Primary once it is saved, and only for a handoff that still holds', async () => {
      await jest.isolateModulesAsync(async () => {
        const scope = {
          projectId: 'bot--01jabcdefghjkmnpqrstvwxyz0',
          worktreeId: BOT_PRIMARY_SCOPE_ID,
        };
        const claim = { botId: 'bot_1', sourceChatId: SOURCE, revision: 3 };
        let held: typeof claim | null = claim;
        let current = true;
        let running: string[] = [];
        const promote = jest.fn(() => Promise.resolve(true));
        let answersLost = 0;
        const { CanopyOutcomeUnknownError: Unknown } =
          await import('@canopy/core-client/outcome');
        const { sendHarnessSwitch } =
          await import('../daemon-chat-harness-switch-route');
        jest.doMock('../../bots/primary-handoff', () => ({
          readPrimaryHandoffClaim: (): unknown => held,
          isPrimaryHandoffClaimCurrent: (): boolean => current,
          runPrimaryHandoffExclusive: (
            _botId: string,
            operation: () => Promise<unknown>,
          ): Promise<unknown> => operation(),
          promotePrimaryHandoff: promote,
        }));
        jest.doMock('../../bots/primary-chat', () => ({
          isRegistryPrimaryChat: (): boolean => true,
          primaryChatProtectedMessage: (): string => 'Protected.',
          primaryChatRefusal: (): unknown => PROTECTED.refusal,
        }));
        jest.doMock('../../project-discovery/bots/registry', () => ({
          ensureBotRegistryLoaded: (): Promise<void> => Promise.resolve(),
        }));
        jest.doMock(
          '../../integration/claude-terminal-session-service',
          () => ({
            getClaudeTerminalSessionService: (): unknown => ({
              isLaunching: (): boolean => false,
              getState: (): undefined => undefined,
            }),
          }),
        );
        const { configureAgentSessionRuntime } =
          await import('@canopy/core-runtime/node/agent/session');
        configureAgentSessionRuntime({
          getActiveChatIds: (projectId: string, worktreeId: string) =>
            projectId === scope.projectId && worktreeId === scope.worktreeId
              ? running
              : [],
        } as unknown as Parameters<typeof configureAgentSessionRuntime>[0]);
        try {
          const target = {
            operation: 'core.chat.fork',
            params: {
              ...scope,
              commandId: 'handoff',
              action: wireContinue(scope),
              _meta: { idempotencyKey: 'handoff' },
            },
          } as unknown as Parameters<typeof sendHarnessSwitch>[0];
          let open = true;
          let readable = true;
          const kept = jest.fn();
          const sentSwitches: Parameters<
            typeof sendHarnessSwitch
          >[2]['sentSwitches'] = new Map();
          const attempt = async (
            outcome: 'applied' | 'already_applied' | 'rejected',
          ): Promise<{ sent: number; result: unknown; promoted: number }> => {
            promote.mockClear();
            const send = jest.fn(() => {
              if (answersLost === 0)
                return Promise.resolve({
                  commandId: 'handoff',
                  revision: 1,
                  outcome,
                });
              answersLost -= 1;
              return Promise.reject(new Unknown());
            });
            const result = await sendHarnessSwitch(target, send, {
              onKept: kept,
              sentSwitches,
              chatState: () => ({
                getState: (): Promise<never> =>
                  readable
                    ? Promise.resolve({
                        tabsFile: { tabs: open ? [{ id: NEXT }] : [] },
                      } as never)
                    : Promise.reject(new Error('Unreadable.')),
              }),
              pluginSupport: () => Promise.resolve(PLUGIN_SUPPORT),
            });
            return {
              sent: send.mock.calls.length,
              result,
              promoted: promote.mock.calls.length,
            };
          };
          await expect(attempt('applied')).resolves.toMatchObject({
            sent: 1,
            promoted: 1,
          });
          expect(promote).toHaveBeenCalledWith(claim, NEXT);
          answersLost = 1;
          await expect(attempt('already_applied')).resolves.toMatchObject({
            sent: 2,
            promoted: 1,
            result: { outcome: 'applied' },
          });
          expect(kept).not.toHaveBeenCalled();
          promote.mockResolvedValueOnce(false);
          await expect(attempt('applied')).resolves.toMatchObject({
            promoted: 1,
            result: {
              outcome: 'rejected',
              reason: expect.stringContaining('could not become') as unknown,
            },
          });
          expect(kept).toHaveBeenCalledTimes(1);
          await expect(attempt('rejected')).resolves.toMatchObject({
            promoted: 0,
          });
          await expect(attempt('already_applied')).resolves.toMatchObject({
            promoted: 1,
          });
          readable = false;
          await expect(attempt('already_applied')).resolves.toMatchObject({
            promoted: 0,
            result: {
              outcome: 'rejected',
              reason: expect.stringContaining('could not become') as unknown,
            },
          });
          readable = true;
          open = false;
          await expect(attempt('already_applied')).resolves.toMatchObject({
            promoted: 0,
          });
          running = [SOURCE];
          await expect(attempt('applied')).resolves.toMatchObject({
            sent: 0,
            promoted: 0,
            result: {
              outcome: 'rejected',
              reason:
                'Wait for the Primary chat to finish its turn, then hand it off.',
            },
          });
          running = [];
          current = false;
          await expect(attempt('applied')).resolves.toMatchObject({
            promoted: 0,
            result: { outcome: 'rejected' },
          });
          held = null;
          await expect(attempt('applied')).resolves.toMatchObject({
            sent: 0,
            result: PROTECTED,
          });
        } finally {
          for (const mocked of [
            '../../bots/primary-handoff',
            '../../bots/primary-chat',
            '../../project-discovery/bots/registry',
            '../../integration/claude-terminal-session-service',
          ])
            jest.dontMock(mocked);
        }
      });
    });
  });
}
