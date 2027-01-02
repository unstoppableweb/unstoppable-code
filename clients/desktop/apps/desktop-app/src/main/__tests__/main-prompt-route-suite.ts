import { TOOLS_ON_GAPS } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type {
  ChatTabPluginSelections,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';

type Params = Record<string, unknown>;

export interface MainPromptRouteCall {
  readonly operation: string;
  readonly params: Params;
  readonly caller?: { readonly clientInstanceId: string };
}

export interface MainPromptRouteIdentity {
  readonly operationId: string;
  readonly actionIndex: number;
}

export interface MainPromptRouteFault {
  readonly operation: string;
  readonly kind: 'dies_before' | 'dies_after' | 'reply_lost';
  readonly times: number;
}

export interface MainPromptRouteDispatch {
  readonly request: Params;
  readonly hostFeature: string | undefined;
  readonly owner: string | undefined;
  readonly account: string | undefined;
  readonly workOwner: unknown;
}

export type MainPromptRouteMainFault =
  | 'dies_before_send'
  | 'dies_after_send'
  | 'dies_after_claim'
  | 'send_reply_lost'
  | 'claim_reply_lost'
  | 'claim_unconfirmed'
  | 'withdrawal_unconfirmed'
  | 'setup_failed'
  | 'setup_cancelled'
  | 'stopped'
  | 'stopped_by_run'
  | 'fails_after_prompt';

export interface MainPromptRouteHarness {
  readonly calls: () => readonly MainPromptRouteCall[];
  readonly mainDispatches: () => readonly MainPromptRouteDispatch[];
  readonly mainRuns: () => readonly Params[];
  readonly payWithOwnKey: () => void;
  readonly payWithAppToken: () => void;
  readonly inheritPlugins: (selections: ChatTabPluginSelections) => void;
  readonly storeSecrets: (contents: string) => void;
  readonly missVariables: () => void;
  readonly mainReason: (
    source: 'hook' | 'person',
    tab?: Partial<PersistedChatTab>,
    projectId?: string,
  ) => Promise<string | undefined>;
  readonly chatErrors: () => string[];
  readonly notices: () => (string | undefined)[];
  readonly openWindow: () => void;
  readonly useMainRoute: () => void;
  readonly serveOffers: (served: boolean) => void;
  readonly setWorkspaceDefaultMode: (mode: string | undefined) => void;
  readonly onCreate: (run: (() => void) | undefined) => void;
  readonly beforeMainTurn: (run: (() => void) | undefined) => void;
  readonly movePolicy: () => void;
  readonly setFault: (fault: MainPromptRouteFault | undefined) => void;
  readonly setMainFault: (
    kind: MainPromptRouteMainFault,
    times?: number,
  ) => void;
  readonly setMainDispatchError: (error: Error | undefined) => void;
  readonly setMainAdmissionError: (error: Error | undefined) => void;
  readonly holdWorktree: () => void;
  readonly releaseWorktree: () => void;
  readonly runIdentity: () => Promise<MainPromptRouteIdentity>;
  readonly launchHookChat: (
    identity: MainPromptRouteIdentity,
    action: Params,
  ) => Promise<unknown>;
  readonly setQueuedHookChatTools: (
    identity: MainPromptRouteIdentity,
    allowed: boolean,
  ) => void;
  readonly launchRebaseChat: (model: string) => Promise<{ chatId: string }>;
  readonly restart: (which?: 'main' | 'both') => Promise<void>;
  readonly finished: (identity: MainPromptRouteIdentity) => Promise<void>;
  readonly queueStatus: (identity: MainPromptRouteIdentity) => Promise<string>;
  readonly until: (
    check: () => boolean | Promise<boolean>,
    label: string,
  ) => Promise<void>;
  readonly restartTimeoutMs: number;
}

const HOOK_FEATURE = 'hook-chat';
const APPROVAL_MOVED = 'The approval settings changed while it was starting.';

export function registerMainPromptRouteSuite(
  harness: MainPromptRouteHarness,
): void {
  describe('row 285: a prompt main starts, once core-daemon can run it (CAN-9909)', () => {
    beforeEach(() => {
      harness.useMainRoute();
      harness.releaseWorktree();
    });

    it('starts a rebase conflict chat in core-daemon once shared gaps close, at the narrower approval mode', async () => {
      const ready = jest.replaceProperty(TOOLS_ON_GAPS, 'claude', {
        ...TOOLS_ON_GAPS.claude,
        everyChat: [],
      });
      try {
        harness.setWorkspaceDefaultMode('auto');
        harness.onCreate(() => harness.setWorkspaceDefaultMode('ask'));
        await harness.launchRebaseChat('claude-sonnet-4-6');
        expect(harness.mainDispatches()).toEqual([]);
        const turn = harness
          .calls()
          .filter(
            ({ operation, params }) =>
              operation === 'core.chat.message.send' ||
              (operation === 'core.chat.turn.launch' &&
                params.host !== 'electron_main'),
          );
        expect(turn.map(({ operation }) => operation)).toEqual([
          'core.chat.message.send',
          'core.chat.turn.launch',
        ]);
        expect(turn[0]?.params).toMatchObject({
          launchIntent: {
            approval: { mode: 'ask' },
            capabilities: { deferredToolsAllowed: true },
          },
        });
        expect(turn[0]?.params).not.toHaveProperty('hostSend');
      } finally {
        ready.restore();
      }
    });
  });

  describe('row 285: a prompt main starts follows the ordinary send route (CAN-9905)', () => {
    const created = (): MainPromptRouteCall[] =>
      harness
        .calls()
        .filter(({ operation }) => operation === 'core.chat.create');
    const expectNoDaemonTurn = (): void =>
      expect(
        harness
          .calls()
          .filter(
            ({ operation, params }) =>
              operation === 'core.chat.message.send' ||
              (operation === 'core.chat.turn.launch' &&
                params.host !== 'electron_main'),
          ),
      ).toEqual([]);
    const handed = (): unknown[] =>
      harness.mainDispatches().map(({ request }) => request.userMessageId);
    const ran = (): readonly Params[] => harness.mainRuns();
    const hookChat = (
      identity: MainPromptRouteIdentity,
      action: Params = {},
    ): Promise<unknown> =>
      harness.launchHookChat(identity, {
        model: 'claude-sonnet-4-6',
        ...action,
      });
    const messageId = ({ operationId }: MainPromptRouteIdentity): string =>
      `msg-hook-${operationId}-0`;

    beforeEach(() => {
      harness.useMainRoute();
      harness.releaseWorktree();
    });
    afterEach(expectNoDaemonTurn);

    it("a hook's chat is created by core-daemon and runs once in main at its mode, as a hook", async () => {
      harness.setWorkspaceDefaultMode('auto');
      const identity = await harness.runIdentity();
      await expect(
        hookChat(identity, { approvalMode: 'auto' }),
      ).resolves.toMatchObject({ status: 'started' });
      expect(created()).toMatchObject([
        { caller: { clientInstanceId: 'desktop-main:hook-chat' } },
      ]);
      expect(ran()).toMatchObject([
        {
          userMessageId: messageId(identity),
          approvalMode: 'auto',
          initiationSource: 'hook',
        },
      ]);
      expect(harness.mainDispatches()).toMatchObject([
        { hostFeature: HOOK_FEATURE, owner: 'personal' },
      ]);
    });

    it('runs at no wider a mode than is allowed when it is sent, also when it waited', async () => {
      harness.setWorkspaceDefaultMode('full-access');
      harness.holdWorktree();
      const identity = await harness.runIdentity();
      await expect(
        hookChat(identity, { approvalMode: 'full-access' }),
      ).resolves.toMatchObject({ status: 'queued' });
      harness.setWorkspaceDefaultMode('auto');
      harness.onCreate(() => harness.setWorkspaceDefaultMode('ask'));
      harness.releaseWorktree();
      await harness.finished(identity);
      expect(created()).toMatchObject([
        { params: { action: { approvalMode: 'auto' } } },
      ]);
      expect(ran()).toMatchObject([{ approvalMode: 'ask' }]);
    });

    it('does not run when the approval policy moves after its mode was read, and says so', async () => {
      harness.setWorkspaceDefaultMode('auto');
      harness.beforeMainTurn(() => harness.movePolicy());
      const identity = await harness.runIdentity();
      await expect(hookChat(identity)).rejects.toThrow(APPROVAL_MOVED);
      expect(ran()).toEqual([]);
      expect(harness.chatErrors()).toEqual([APPROVAL_MOVED]);
      await expect(harness.queueStatus(identity)).resolves.toBe('failed');
    });

    it('is asked again under the same id when its hand-over gets no answer, and runs once', async () => {
      const identity = await harness.runIdentity();
      harness.setMainFault('send_reply_lost');
      await expect(hookChat(identity)).resolves.toMatchObject({
        status: 'started',
      });
      expect(handed()).toEqual([messageId(identity), messageId(identity)]);
      expect(ran()).toHaveLength(1);
    });

    it('never runs again when core-daemon does not confirm it took the prompt back, and may have started', async () => {
      const identity = await harness.runIdentity();
      harness.setMainFault('withdrawal_unconfirmed');
      await expect(hookChat(identity)).rejects.toThrow('may have started');
      expect(ran()).toEqual([]);
      await expect(harness.queueStatus(identity)).resolves.toBe('failed');
    });

    it.each([
      ['dies_before_send', 1],
      ['dies_after_send', 1],
      ['dies_after_claim', 0],
    ] as const)(
      'is recognized after main stops in the hand-over (%s), and an agent gets its prompt %i more time(s)',
      async (kind, runs) => {
        const identity = await harness.runIdentity();
        harness.setMainFault(kind);
        void hookChat(identity).catch(() => undefined);
        await harness.until(() => handed().length > 0, 'the hand-over');
        expect(ran()).toEqual([]);
        await harness.restart();
        harness.releaseWorktree();
        await harness.finished(identity);
        expect(handed()).toEqual([messageId(identity), messageId(identity)]);
        expect(ran()).toHaveLength(runs);
      },
      harness.restartTimeoutMs,
    );

    describe('what keeps a prompt main starts in main (CAN-9912)', () => {
      const team = { collectionIds: ['team'], skillRefs: [], pluginRefs: [] };

      let gaps: { restore: () => void };
      beforeEach(() => {
        gaps = jest.replaceProperty(TOOLS_ON_GAPS, 'claude', {
          ...TOOLS_ON_GAPS.claude,
          everyChat: ['load_more_tools'],
        });
      });
      afterEach(() => gaps.restore());

      it('a hook while the version of core-daemon is unread, and nothing for a person with tools off', async () => {
        await expect(harness.mainReason('hook')).resolves.toBe('unread');
        await expect(harness.mainReason('person')).resolves.toBeUndefined();
      });

      it.each<[string, Partial<PersistedChatTab>, string?]>([
        ['load_more_tools', { deferredToolsAllowed: true }],
        ['load_more_tools', { deferredToolsAllowed: undefined }],
        ['other_chat_kind', {}, 'cw'],
        ['harness', { providerType: 'copilot', executionHarness: 'copilot' }],
        ['model', { model: undefined }],
        ['persistent_effort', { thinkingLevel: 'persistent' }],
        ['account', { executionContext: 'org:one' }],
      ])('%s', async (reason, tab, projectId = 'p') => {
        await expect(
          harness.mainReason('person', tab, projectId),
        ).resolves.toBe(reason);
      });

      it('nothing for plan mode, files or plugins, which core-daemon takes', async () => {
        harness.inheritPlugins(team);
        await expect(
          harness.mainReason('person', {
            planMode: true,
            pluginSelections: team,
            messages: [
              {
                id: 'm',
                role: 'user',
                timestamp: 1,
                blocks: [{ type: 'file_references', references: [] }],
              },
            ],
          }),
        ).resolves.toBeUndefined();
      });

      it('an Agent, only when it cannot run here (CAN-9909)', async () => {
        const store = await import('../agents/agent-model-store');
        const catalog = await import('@canopy/desktop-shared/types');
        catalog.initClaudeModels([
          { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
        ]);
        const read = jest.spyOn(store, 'getAgentModel');
        const reason = async (
          more: object | null,
          model = 'agent_model_reviewer',
        ): Promise<unknown> => {
          read.mockResolvedValue(
            more && {
              id: 'agent_model_reviewer',
              name: 'Reviewer',
              baseModel: 'claude-sonnet-4-6',
              instructions: 'Review it.',
              pluginSelections: { ...team, collectionIds: [] },
              createdAt: '2026-12-26T00:00:00.000Z',
              updatedAt: '2026-12-26T00:00:00.000Z',
              ...more,
            },
          );
          return harness.mainReason('person', { model });
        };
        try {
          await expect(reason({})).resolves.toBeUndefined();
          await expect(
            reason({ pluginSelections: team }),
          ).resolves.toBeUndefined();
          await expect(reason({ baseModel: 'default' })).resolves.toBe('model');
          await expect(reason(null)).resolves.toBe('model');
          const moved = (to: string): Promise<unknown> =>
            reason({ baseModel: 'gpt-5.5' }, `agent_model_reviewer@${to}`);
          await expect(moved('claude-sonnet-4-6')).resolves.toBeUndefined();
          await expect(moved('some-model@some-gateway')).resolves.toBe(
            'model_only_in_app',
          );
        } finally {
          read.mockRestore();
          catalog.initClaudeModels([]);
        }
      });

      it.each<[string | undefined, () => void]>([
        ['billing', (): void => harness.payWithOwnKey()],
        ['billing', (): void => harness.payWithAppToken()],
        [
          undefined,
          (): void =>
            harness.storeSecrets(
              JSON.stringify({
                version: 1,
                chats: [
                  {
                    scope: { projectId: 'q', worktreeId: 'x', chatId: 'other' },
                    secrets: { KEY: {} },
                  },
                ],
              }),
            ),
        ],
        ['secrets_unread', (): void => harness.storeSecrets('{')],
        ['settings_environment', (): void => harness.missVariables()],
      ])('%s, found outside the chat', async (reason, arrange) => {
        arrange();
        await expect(harness.mainReason('person')).resolves.toBe(reason);
      });
    });
  });
}
