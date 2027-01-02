import type { JSDOM } from 'jsdom';
import type {
  ChatSendMessageRequest,
  ChatSendMessageResult,
} from '@canopy/desktop-shared/types';
import type * as ChatStoreModule from '@/stores/chatStore';
import type * as TabUtilsModule from '../../tab-utils';
import { initAiGatewayModels } from '@canopy/execution-engine/model-catalog';
import {
  computeIncrementalTurnGroups,
  createEmptyTurnGroupCache,
} from '@/components/chat/incremental-turn-groups';
import {
  hasConfirmedPayer,
  resolveChatBillingFramework,
  shownPayer,
  type ResolveChatBillingInput,
} from '@/lib/chatBillingFramework';
import type * as PressedBillingModule from '@/lib/pressedBilling';
import type * as WorkspaceContextModule from '../../../workspaceContextStore';
import type * as PresentationModule from '../../optimistic-presentation';
import type { ChatTab } from '../../types';
import {
  attachRestoredIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { TurnWorkerUnavailableError } from '../../../../../../main/agent-runs/turn-runs';
import * as appErrorPolicy from '../../../../../../main/ipc/app-error-policy';
import { toIpcRejection } from '../../../../../../main/ipc/app-error-rejection';
import {
  resolveIpcAppError,
  restoreIpcAppError,
} from '../../../../../../preload/ipc-app-errors';
import { classifyError } from '@canopy/protocol/app-errors';

export function registerComposerPayerSuite(): void {
  describe('what the composer shows would pay, and what a Send press states (CAN-6997)', () => {
    const MODEL = 'claude-opus-5';
    const CREDITS_ONLY = 'credits-only-model';
    const UNSERVED = 'claude-subscription-only';
    type GatewayEntry = Parameters<typeof initAiGatewayModels>[1][number];
    const entry = (modelId: string, gatewayOnly: boolean): GatewayEntry => ({
      modelId,
      gatewayId: `anthropic/${modelId}`,
      family: 'anthropic',
      recommendedHarness: 'claude',
      gatewayOnly,
      contextWindow: 1_000_000,
      supportsPromptCaching: true,
      supportedThinkingLevels: ['off'],
      toolSchemaProfile: 'standard',
    });
    const AVAILABLE = {
      selectable: true,
      nativeAuth: true,
      creditsEligible: true,
      loading: false,
    };
    const INPUT: ResolveChatBillingInput = {
      model: MODEL,
      provider: 'claude',
      availability: AVAILABLE,
      aiCreditsRoutingActive: false,
      subscriptionBillingOverride: false,
      routingActiveForChat: false,
      aiCreditsRoutingMode: 'off',
      accountProxyRoutes: false,
      usesClaudeLogin: false,
    };

    const NO_BALANCE = { ...AVAILABLE, creditsEligible: false };
    const SIGNED_OUT = {
      ...AVAILABLE,
      nativeAuth: false,
      nativeAuthInconclusive: false,
    };
    const LOADING = { ...NO_BALANCE, creditsLoading: true };
    const NO_ACCOUNT = {
      ...NO_BALANCE,
      nativeAuthInconclusive: false,
      creditsLoading: false,
      creditsInconclusive: false,
    };
    const UNREADABLE = { ...NO_ACCOUNT, creditsInconclusive: true };

    afterAll(() => initAiGatewayModels([], []));

    it.each<[string, Partial<ResolveChatBillingInput>, string | null, string]>([
      ['a default chat', {}, 'subscription', 'subscription'],
      [
        'AI Credits for every chat, before any status arrived',
        { aiCreditsRoutingMode: 'on' },
        'ai-credits',
        'ai_credits',
      ],
      [
        'a status left from before the mode was turned off',
        { routingActiveForChat: true },
        'subscription',
        'subscription',
      ],
      [
        'a mode not read yet',
        { aiCreditsRoutingMode: null },
        'subscription',
        'pending',
      ],
      [
        'the mode on with the balance still loading',
        {
          aiCreditsRoutingMode: 'on',
          availability: {
            ...AVAILABLE,
            creditsEligible: false,
            creditsLoading: true,
          },
        },
        'subscription',
        'pending',
      ],
      [
        'the mode on with no balance',
        { aiCreditsRoutingMode: 'on', availability: NO_BALANCE },
        'subscription',
        'subscription',
      ],
      [
        'the mode on with no balance left, in a chat that last ran on credits',
        {
          aiCreditsRoutingMode: 'on',
          availability: NO_BALANCE,
          routingActiveForChat: true,
        },
        'subscription',
        'subscription',
      ],
      [
        'the mode on, signed out of Canopy, in a chat that last ran on credits',
        {
          aiCreditsRoutingMode: 'on',
          availability: NO_ACCOUNT,
          routingActiveForChat: true,
        },
        'subscription',
        'subscription',
      ],
      [
        'the mode on with a balance, in a chat that last ran on credits',
        { aiCreditsRoutingMode: 'on', routingActiveForChat: true },
        'ai-credits',
        'ai_credits',
      ],
      [
        "the mode on with a balance that can't be read, in a chat that last ran on credits",
        {
          aiCreditsRoutingMode: 'on',
          availability: UNREADABLE,
          routingActiveForChat: true,
        },
        'ai-credits',
        'pending',
      ],
      [
        'the mode on with no balance left, for a model only credits serve',
        {
          aiCreditsRoutingMode: 'on',
          model: CREDITS_ONLY,
          availability: NO_BALANCE,
          routingActiveForChat: true,
        },
        'ai-credits',
        'ai_credits',
      ],
      [
        'the mode on with no balance, and the proxy on, which it outranks',
        {
          aiCreditsRoutingMode: 'on',
          availability: NO_BALANCE,
          accountProxyRoutes: true,
        },
        'subscription',
        'subscription',
      ],
      [
        "the mode on for a model credits don't serve, and the proxy on",
        {
          aiCreditsRoutingMode: 'on',
          model: UNSERVED,
          accountProxyRoutes: true,
        },
        'subscription',
        'subscription',
      ],
      [
        "its own AI Credits choice for a model they don't serve",
        { aiCreditsRoutingActive: true, model: UNSERVED },
        'subscription',
        'pending',
      ],
      [
        'the last status, while the balance loads',
        { routingActiveForChat: true, availability: LOADING },
        'ai-credits',
        'pending',
      ],
      [
        'the last status, while the balance loads and the proxy is on',
        {
          routingActiveForChat: true,
          availability: LOADING,
          accountProxyRoutes: true,
        },
        'ai-credits',
        'pending',
      ],
      [
        '"My subscription" with the mode on',
        { aiCreditsRoutingMode: 'on', subscriptionBillingOverride: true },
        'subscription',
        'subscription',
      ],
      [
        'its own Claude login with the proxy and the mode on',
        {
          aiCreditsRoutingMode: 'on',
          accountProxyRoutes: true,
          usesClaudeLogin: true,
        },
        'subscription',
        'subscription',
      ],
      [
        'a Claude login choice not read yet',
        { accountProxyRoutes: true, usesClaudeLogin: null },
        'subscription',
        'pending',
      ],
      [
        'the account proxy',
        { accountProxyRoutes: true },
        'subscription',
        'account_proxy',
      ],
      [
        'a proxy status not read yet',
        { accountProxyRoutes: null },
        'subscription',
        'pending',
      ],
      [
        'a person signed out of Claude, whom mode on-quota moves to credits',
        { aiCreditsRoutingMode: 'on-quota', availability: SIGNED_OUT },
        'ai-credits',
        'ai_credits',
      ],
      [
        'a sign-in that could not be checked, in mode on-quota',
        {
          aiCreditsRoutingMode: 'on-quota',
          availability: { ...SIGNED_OUT, nativeAuthInconclusive: true },
        },
        'subscription',
        'subscription',
      ],
      [
        'a person signed out of Claude who chose "My subscription"',
        {
          aiCreditsRoutingMode: 'on-quota',
          availability: SIGNED_OUT,
          subscriptionBillingOverride: true,
        },
        'subscription',
        'subscription',
      ],
      [
        'its own AI Credits choice',
        { aiCreditsRoutingActive: true },
        'ai-credits',
        'ai_credits',
      ],
      [
        'an organization gateway',
        { modelGatewayEnforced: true },
        null,
        'model_gateway',
      ],
    ])('names the source for %s', (_name, facts, framework, source) => {
      initAiGatewayModels([], [entry(MODEL, false), entry(CREDITS_ONLY, true)]);
      expect(resolveChatBillingFramework({ ...INPUT, ...facts })).toMatchObject(
        {
          framework,
          source,
        },
      );
    });

    it('counts a payer as confirmed only once sign-in or credits are known to cover the chat', () => {
      initAiGatewayModels([], [entry(MODEL, false)]);
      const confirmed = (
        availability: NonNullable<ResolveChatBillingInput['availability']>,
        facts: Partial<ResolveChatBillingInput>,
      ): boolean =>
        hasConfirmedPayer(
          resolveChatBillingFramework({ ...INPUT, availability, ...facts }),
          availability,
        );
      const off = { aiCreditsRoutingMode: 'off' as const };
      expect(confirmed(SIGNED_OUT, off)).toBe(false);
      expect(
        confirmed({ ...SIGNED_OUT, nativeAuthInconclusive: true }, off),
      ).toBe(false);
      expect(
        confirmed(
          { ...SIGNED_OUT, creditsEligible: false, creditsLoading: true },
          off,
        ),
      ).toBe(false);
      expect(confirmed({ ...SIGNED_OUT, nativeAuth: true }, off)).toBe(true);
      const creditsRefreshing = {
        ...SIGNED_OUT,
        creditsEligible: false,
        creditsLoading: true,
      };
      const on = { aiCreditsRoutingMode: 'on' as const };
      for (const [nativeAuth, settled] of [
        [true, true],
        [false, false],
      ] as const) {
        const availability = { ...creditsRefreshing, nativeAuth };
        expect(
          resolveChatBillingFramework({ ...INPUT, availability, ...on }).source,
        ).toBe('pending');
        expect(confirmed(availability, on)).toBe(settled);
      }
      expect(
        confirmed(SIGNED_OUT, { ...off, aiCreditsRoutingActive: true }),
      ).toBe(true);
    });

    it('marks a provider while the balance loads, the one the billing tooltip names', () => {
      initAiGatewayModels([], [entry(MODEL, false)]);
      for (const [facts, shown] of [
        [
          { aiCreditsRoutingMode: 'on' as const },
          { framework: 'subscription', current: 'claude' },
        ],
        [
          { routingActiveForChat: true },
          { framework: 'ai-credits', current: 'credits' },
        ],
      ] as const) {
        const resolution = resolveChatBillingFramework({
          ...INPUT,
          availability: LOADING,
          ...facts,
        });
        expect(resolution.source).toBe('pending');
        expect(shownPayer(resolution, 'claude')).toEqual(shown);
      }
    });

    it("marks and names the subscription, with no credits card, once a chat's credits ran out", () => {
      initAiGatewayModels([], [entry(MODEL, false)]);
      for (const availability of [NO_BALANCE, NO_ACCOUNT]) {
        const resolution = resolveChatBillingFramework({
          ...INPUT,
          aiCreditsRoutingMode: 'on',
          availability,
          routingActiveForChat: true,
        });
        expect(resolution.aiCreditsBannerVisible).toBe(false);
        expect(shownPayer(resolution, 'claude')).toEqual({
          framework: 'subscription',
          current: 'claude',
        });
      }
    });

    describe('through the chat store', () => {
      const TARGET = {
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
      };
      const CREDITS = {
        active: true,
        scope: 'persistent' as const,
        activatedAt: 77,
      };
      const sent: ChatSendMessageRequest[] = [];
      const edits: unknown[] = [];
      let heldDefault: Promise<void> | undefined;
      let answer: (() => ChatSendMessageResult) | undefined;
      let chats: typeof ChatStoreModule;
      let billing: typeof PressedBillingModule;
      let tabs: typeof TabUtilsModule;
      let presentation: typeof PresentationModule;
      let owners: typeof WorkspaceContextModule;
      let refuse: ((id: string) => Error) | undefined;
      let controls: object = {};
      let dom: JSDOM | undefined;
      const domGlobals: string[] = [];

      beforeAll(async () => {
        const { JSDOM: Dom } = await import('jsdom');
        dom = new Dom('<!doctype html><html><body></body></html>', {
          url: 'http://localhost/',
        });
        for (const key of Object.getOwnPropertyNames(dom.window)) {
          if (key in globalThis) continue;
          Object.defineProperty(globalThis, key, {
            configurable: true,
            writable: true,
            value: Reflect.get(dom.window, key),
          });
          domGlobals.push(key);
        }
        const api = (methods: Record<string, unknown>): unknown =>
          new Proxy(methods, {
            get: (own, name): unknown =>
              (Reflect.get(own, name) as unknown) ??
              (String(name).startsWith('on')
                ? () => (): undefined => undefined
                : () => Promise.resolve(undefined)),
          });
        const scripted: Record<string, unknown> = {
          chat: api({
            sendMessage: (request: ChatSendMessageRequest) => {
              sent.push(request);
              return refuse
                ? Promise.reject(refuse(request.userMessageId))
                : Promise.resolve(answer?.() ?? { disposition: 'dispatched' });
            },
            editQueuedMessage: (request: unknown): Promise<void> => {
              edits.push(request);
              return Promise.resolve();
            },
            command: () => Promise.resolve({ status: 'accepted' }),
          }),
          remoteControl: api({ getContext: () => controls }),
          approvals: api({
            getResolvedDefault: async () => {
              await heldDefault;
              return 'ask';
            },
          }),
        };
        Reflect.set(
          globalThis.window,
          'api',
          new Proxy(scripted, {
            get: (own, name): unknown =>
              (Reflect.get(own, name) as unknown) ?? api({}),
          }),
        );
        chats = await import('@/stores/chatStore');
        billing = await import('@/lib/pressedBilling');
        tabs = await import('../../tab-utils');
        presentation = await import('../../optimistic-presentation');
        owners = await import('../../../workspaceContextStore');
      }, 120_000);

      afterAll(() => {
        for (const key of domGlobals.splice(0))
          Reflect.deleteProperty(globalThis, key);
        dom?.window.close();
        dom = undefined;
      });

      function open(
        fields: Record<string, unknown>,
        key = 'proj-1/wt-1',
      ): void {
        const timestamp = 1;
        const tab = {
          ...tabs.createEmptyTab({ model: MODEL }),
          id: TARGET.chatId,
          deferredToolsAllowed: false,
          modelExplicitlyChosen: true,
          messages: [
            {
              id: 'u0',
              role: 'user',
              blocks: [{ type: 'text', text: 'earlier' }],
              timestamp,
            },
            {
              id: 'a0',
              role: 'assistant',
              blocks: [{ type: 'text', text: 'ok' }],
              timestamp,
            },
          ],
          ...fields,
        };
        chats.useChatStore.setState({
          approvalDefaultsCache: {},
          worktreeChats: {
            [key]: { tabs: [tab], activeTabId: tab.id },
          },
        } as never);
      }

      const send = (text: string, userMessageId?: string): Promise<unknown> =>
        Promise.resolve(
          chats.useChatStore
            .getState()
            .sendMessage(
              text,
              undefined,
              TARGET,
              'typed',
              userMessageId === undefined ? undefined : { userMessageId },
            ),
        );

      it('states the source and choice at the press, though AI Credits are picked while the send waits', async () => {
        open({});
        const hide = billing.showBillingSource(TARGET, 'subscription');
        let release = (): void => undefined;
        heldDefault = new Promise((resolve) => {
          release = resolve;
        });
        const sending = send('waits');
        await new Promise((resolve) => setTimeout(resolve, 20));
        chats.useChatStore.setState((state) => ({
          worktreeChats: {
            'proj-1/wt-1': {
              ...state.worktreeChats['proj-1/wt-1'],
              tabs: state.worktreeChats['proj-1/wt-1']?.tabs.map((tab) => ({
                ...tab,
                aiCreditsRouting: CREDITS,
              })),
            },
          },
        }));
        release();
        await sending;
        heldDefault = undefined;
        hide();
        expect(sent.at(-1)?.billing).toEqual({
          from: 'composer',
          displayed: 'subscription',
          choice: { kind: 'default' },
        });
      });

      it('a queued send states its choice with the matching fields', async () => {
        open({
          status: 'streaming',
          approvalMode: 'ask',
          aiCreditsRouting: CREDITS,
        });
        const hide = billing.showBillingSource(TARGET, 'ai_credits');
        const before = sent.length;
        await send('queued');
        hide();
        expect(sent).toHaveLength(before + 1);
        expect(sent.at(-1)).toMatchObject({
          aiCreditsRouting: CREDITS,
          billing: {
            from: 'composer',
            displayed: 'ai_credits',
            choice: {
              kind: 'ai_credits',
              scope: 'persistent',
              activatedAt: 77,
            },
          },
        });
      });

      it('states the payer anew when an edit of a queued message is saved', async () => {
        open({
          status: 'streaming',
          aiCreditsRouting: CREDITS,
          queuedMessages: [{ text: 'first', hostQueueEntryId: 'queue-1' }],
          editingQueuedMessageIndex: 0,
        });
        const hide = billing.showBillingSource(TARGET, 'ai_credits');
        chats.useChatStore
          .getState()
          .saveEditedQueuedMessage(
            0,
            'edited',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            TARGET,
          );
        hide();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(edits).toEqual([
          expect.objectContaining({
            entryId: 'queue-1',
            text: 'edited',
            billing: {
              from: 'composer',
              displayed: 'ai_credits',
              choice: {
                kind: 'ai_credits',
                scope: 'persistent',
                activatedAt: 77,
              },
            },
          }),
        ]);
      });

      it.each([
        ['resumes', 'fork' as const, true],
        ['does not resume', 'stopped' as const, false],
      ])(
        '%s a fork whose open tool call ended as "%s"',
        async (_does, reason, resumes) => {
          const resumeAt = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
          open({
            providerType: 'claude',
            executionHarness: 'claude',
            sdkSessionId: 'session-1',
            claudeForkSessionOnNextSend: true,
            forkedFrom: {
              ...TARGET,
              chatId: 'source',
              atMessageId: 'calls',
              resumePointRequired: true,
            },
            messages: [
              {
                id: 'asked',
                role: 'user',
                blocks: [{ type: 'text', text: 'Run it' }],
                timestamp: 1,
              },
              {
                id: 'calls',
                role: 'assistant',
                claudeUuid: resumeAt,
                blocks: [
                  {
                    type: 'tool_use',
                    toolUseId: 'tool-1',
                    toolName: 'Bash',
                    input: '{}',
                  },
                ],
                timestamp: 2,
              },
              {
                id: 'closed',
                role: 'system',
                blocks: [
                  {
                    type: 'tool_result',
                    toolUseId: 'tool-1',
                    toolName: 'Bash',
                    output: '',
                    isError: true,
                    interruption: { reason, at: 3 },
                  },
                ],
                timestamp: 3,
              },
            ],
          });
          const before = sent.length;
          await send('again');
          expect(sent).toHaveLength(before + 1);
          const request = sent.at(-1);
          expect({
            sdkSessionId: request?.sdkSessionId,
            claudeForkSession: request?.claudeForkSession,
            claudeForkResumeAt: request?.claudeForkResumeAt,
            claudeForkStartsFresh: request?.claudeForkStartsFresh,
          }).toEqual(
            resumes
              ? {
                  sdkSessionId: 'session-1',
                  claudeForkSession: true,
                  claudeForkResumeAt: resumeAt,
                  claudeForkStartsFresh: undefined,
                }
              : {
                  sdkSessionId: undefined,
                  claudeForkSession: undefined,
                  claudeForkResumeAt: undefined,
                  claudeForkStartsFresh: true,
                },
          );
        },
      );

      const BOT = `bot--${'0'.repeat(25)}1`;
      it.each([
        ['first', 'an ordinary chat', 'proj-1'],
        ['later', 'an ordinary chat', 'proj-1'],
        ['first', 'a Bot chat', BOT],
        ['later', 'a Bot chat', BOT],
      ])(
        'a %s message in %s that was refused after it was saved shows why and stays in the chat once',
        async (which, _where, projectId) => {
          const target = { ...TARGET, projectId };
          const key = `${projectId}/${TARGET.worktreeId}`;
          const userMessageId = `refused-${which}`;
          const text = 'Keep this text';
          const reason = "Couldn't verify who owned this work.";
          const tabNow = (): Record<string, unknown> & {
            messages: { id: string; role: string }[];
          } =>
            chats.useChatStore.getState().worktreeChats[key]?.tabs[0] as never;
          open(which === 'first' ? { messages: [] } : {}, key);
          const syncBefore = chats.useChatStore.getState().chatStateSync;
          chats.useChatStore.setState({
            chatStateSync: { [key]: { phase: 'live', revision: 1 } },
          } as never);
          const presented =
            which === 'first' &&
            chats.useChatStore.getState().presentProvisionalFirstSend(target, {
              userMessageId,
              text,
              submittedAt: 2,
            });
          expect(presented).toBe(which === 'first');
          answer = (): ChatSendMessageResult => {
            const saved = {
              id: userMessageId,
              role: 'user',
              blocks: [{ type: 'text', text }],
              timestamp: 2,
            };
            chats.useChatStore.setState({
              worktreeChats: {
                [key]: {
                  tabs: [
                    {
                      ...tabNow(),
                      messages: [
                        ...tabNow().messages.filter(
                          ({ id }) => id !== userMessageId,
                        ),
                        saved,
                      ],
                      pendingUserMessages: [],
                    },
                  ],
                  activeTabId: TARGET.chatId,
                },
              },
            } as never);
            return {
              refusedSend: {
                code: 'background_service_unavailable',
                message: reason,
                saved: true,
              },
            };
          };
          const returned = jest.fn(() => true);
          try {
            await chats.useChatStore
              .getState()
              .sendMessage(text, undefined, target, 'typed', {
                userMessageId,
                onPreDispatchRejected: returned,
              });
          } finally {
            answer = undefined;
            chats.useChatStore.setState({ chatStateSync: syncBefore });
          }
          expect(returned).not.toHaveBeenCalled();
          expect(tabNow()).toMatchObject({ status: 'error', error: reason });
          const { preserveRendererOnlyTabFields } =
            await import('../../canonical-changes');
          const updated = preserveRendererOnlyTabFields(
            tabNow() as never,
            {
              ...tabNow(),
              sendRefusal: undefined,
              messages: tabNow().messages.filter(({ role }) => role === 'user'),
            } as never,
          );
          expect(updated.sendRefusal).toBe(reason);
          expect(JSON.stringify(tabNow().messages)).not.toContain(reason);
          expect(tabNow().pendingTurn).toBeUndefined();
          expect(
            tabNow().messages.filter(({ id }) => id === userMessageId),
          ).toHaveLength(1);
        },
      );

      it('gives a Bot message back to its box when its chat could not be read, and shows why', async () => {
        const key = `${BOT}/${TARGET.worktreeId}`;
        const refusal = {
          code: 'workflow_chat_send_refused' as const,
          message: 'This chat has settings that cannot be read here yet.',
        };
        open({}, key);
        const syncBefore = chats.useChatStore.getState().chatStateSync;
        chats.useChatStore.setState({
          chatStateSync: { [key]: { phase: 'live', revision: 1 } },
        } as never);
        answer = (): ChatSendMessageResult => ({ refusedSend: refusal });
        const returned = jest.fn(() => true);
        try {
          await chats.useChatStore
            .getState()
            .sendMessage(
              'Keep this text',
              undefined,
              { ...TARGET, projectId: BOT },
              'typed',
              { userMessageId: 'unread-1', onPreDispatchRejected: returned },
            );
        } finally {
          answer = undefined;
          chats.useChatStore.setState({ chatStateSync: syncBefore });
        }
        expect(returned).toHaveBeenCalledWith(refusal);
        const tab = chats.useChatStore.getState().worktreeChats[key]?.tabs[0];
        expect(tab?.sendRefusal).toBe(refusal.message);
        expect(JSON.stringify(tab?.messages)).not.toContain('Keep this text');
      });

      it('states no source while no composer shows one', async () => {
        open({ subscriptionBillingOverride: true });
        await send('unshown');
        expect(sent.at(-1)).toMatchObject({
          subscriptionBillingOverride: true,
          billing: { displayed: 'pending', choice: { kind: 'subscription' } },
        });
      });

      describe('a message whose turn could not start (CAN-9909)', () => {
        const chat = (): ChatTab => {
          const [tab] =
            chats.useChatStore.getState().worktreeChats['proj-1/wt-1']?.tabs ??
            [];
          if (!tab) throw new Error('Expected a chat');
          return tab;
        };
        const shown = (): string[] =>
          presentation
            .presentedMessages(chat())
            .flatMap(({ blocks }) =>
              blocks.flatMap((block) =>
                block.type === 'text' ? [block.text] : [],
              ),
            );
        let stableBuildErrors: jest.SpyInstance<boolean, []>;
        const overIpc = (error: Error): Error => {
          const sent = toIpcRejection(
            'chat:send-message',
            error instanceof TurnWorkerUnavailableError
              ? classifyError(error, 'external.service_unavailable')
              : error,
          );
          try {
            return restoreIpcAppError(
              new Error(
                formatIpcLegacyError('chat:send-message', String(sent)),
              ),
            );
          } catch (restored) {
            attachRestoredIpcAppError(restored, () =>
              resolveIpcAppError((restored as Error).message),
            );
            return restored as Error;
          }
        };
        const saveFailedTurn = (id: string): void =>
          chats.useChatStore.setState((state) => ({
            worktreeChats: {
              'proj-1/wt-1': {
                ...state.worktreeChats['proj-1/wt-1'],
                tabs: [
                  {
                    ...chat(),
                    status: 'idle',
                    pendingTurn: undefined,
                    pendingUserMessages: undefined,
                    messages: [
                      ...chat().messages.filter(
                        ({ blocks }) =>
                          !blocks.some(({ type }) => type === 'turn_timer'),
                      ),
                      {
                        id: `${id}-turn-timer`,
                        role: 'system',
                        timestamp: 2,
                        blocks: [
                          { type: 'turn_timer', startedAt: 1, completedAt: 2 },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          }));

        beforeEach(() => {
          stableBuildErrors = jest
            .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
            .mockReturnValue(false);
          controls = { mode: 'local' };
          owners.useWorkspaceContextStore.setState({ identityGeneration: 1 });
        });
        afterEach(() => {
          stableBuildErrors.mockRestore();
          refuse = undefined;
          controls = {};
          owners.useWorkspaceContextStore.setState({
            identityGeneration: null,
          });
        });

        it.each([
          ['before its saved copy arrives', false, false],
          ['after its saved copy arrived', true, false],
          [
            'after its saved copy arrived, as the first of its chat',
            true,
            true,
          ],
        ])(
          'says so under the message when the app answers %s',
          async (_when, saved, first) => {
            open(first ? { messages: [] } : {});
            const id = `not-started-${String(saved)}-${String(first)}`;
            if (first)
              expect(
                chats.useChatStore
                  .getState()
                  .presentProvisionalFirstSend(TARGET, {
                    userMessageId: id,
                    submittedAt: 1,
                    text: 'hello',
                  }),
              ).toBe(true);
            refuse = (): Error => {
              if (saved) saveFailedTurn(id);
              return overIpc(new TurnWorkerUnavailableError());
            };
            await send('hello', id);
            expect(shown().slice(-2)).toEqual([
              'hello',
              presentation.TURN_NOT_STARTED,
            ]);
            expect(chat()).toMatchObject({ status: 'error' });
            expect(chat().pendingTurn).toBeUndefined();
            expect(chat().pendingUserMessages ?? []).toEqual([]);
          },
        );

        it('still says that delivery is unknown when no answer came', async () => {
          open({});
          refuse = (): Error => overIpc(new Error('The connection closed.'));
          await send('hello', 'reply-lost');
          expect(shown().slice(-2)).toEqual([
            'hello',
            presentation.LOCAL_DELIVERY_UNKNOWN,
          ]);
        });

        it.each([
          ['new', true],
          ['existing', false],
        ])(
          'shows no finished reply and logs the error without its text in a chat that is %s',
          async (_which, first) => {
            open(first ? { messages: [] } : {});
            const id = `reply-lost-${String(first)}`;
            if (first)
              chats.useChatStore
                .getState()
                .presentProvisionalFirstSend(TARGET, {
                  userMessageId: id,
                  submittedAt: 1,
                  text: 'hello',
                });
            const warned = jest
              .spyOn(console, 'warn')
              .mockImplementation(() => undefined);
            refuse = (): Error =>
              overIpc(
                classifyError(
                  new TypeError('hello was lost'),
                  'external.service_unavailable',
                ),
              );
            await send('hello', id);
            const lines = warned.mock.calls.map(([line]) => String(line));
            warned.mockRestore();
            expect(shown().slice(-2)).toEqual([
              'hello',
              presentation.LOCAL_DELIVERY_UNKNOWN,
            ]);
            for (const trailingTurnSettled of [true, false])
              expect(
                computeIncrementalTurnGroups(
                  chat().id,
                  presentation.presentedMessages(chat()),
                  undefined,
                  createEmptyTurnGroupCache(),
                  trailingTurnSettled,
                )
                  .slice(-2)
                  .map(({ kind }) => kind),
              ).toEqual(['standalone', 'standalone']);
            expect(lines).toContainEqual(
              expect.stringMatching(
                /^\[chat\] A sent message is unconfirmed: \S+ external\.service_unavailable$/,
              ),
            );
            expect(lines.join()).not.toContain('hello');
          },
        );
      });
    });
  });
}
