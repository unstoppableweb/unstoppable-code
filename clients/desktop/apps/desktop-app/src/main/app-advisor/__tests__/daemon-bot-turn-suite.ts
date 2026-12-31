import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';
import { buildSync } from 'esbuild';
import * as modAdmission from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import * as agentSessions from '@canopy/core-runtime/node/agent/session';
import { GOOGLE_RUNS_NO_BOTS } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { AGENT_MODEL_PREFIX } from '@canopy/protocol/agents';
import {
  BOT_OWNER_UNREAD_MESSAGE,
  CHAT_CREDITS_REFUSAL_MESSAGES,
  CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION,
} from '@canopy/protocol/canopy-core';
import type * as gatewayModels from '@canopy/execution-engine/lib/gateway-model-availability';
import { claudePluginsLeftOut } from '@canopy/execution-engine/node/agent-host/daemon-host/claude-project-settings';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import * as agentRoute from '../../canopy-runtime/agent-chat-route';
import * as routeFacts from '../../canopy-runtime/chat-send-route-facts';
import * as pluginCheck from '../../canopy-runtime/claude-plugin-check';
import * as peer from '../../canopy-runtime/daemon-chat-main-hosted-peer';
import * as hostedSettings from '../../canopy-runtime/daemon-chat-hosted-turn-settings';
import * as chatSession from '../../canopy-runtime/daemon-chat-session';
import * as launch from '../../canopy-runtime/daemon-chat-send-launch';
import type { LocalComposerPress } from '../../canopy-runtime/local-composer-press';
import type { DaemonChatSendLaunchDependencies } from '../../canopy-runtime/daemon-chat-send-launch';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import * as daemonOwner from '../../canopy-runtime/electron-daemon-owner';
import * as creditsRouting from '../../agents/ai-credits-routing';
import * as suppliedCredential from '../../agents/user-supplied-credential';
import type * as workOwners from '../../agents/work-owner';
import * as chatPins from '../../account-proxy/chat-pins-lazy';
import * as providerAuth from '../../auth/provider-auth-state';
import { BOT_CHAT_PAYER_UNREAD } from '../../canopy-runtime/app-named-payer';
import * as modelPolicy from '../../lib/model-policy-state';
import * as sendBilling from '../../lib/send-billing-refusal';
import * as authorizationFacts from '../../services/chat-authorization-facts';
import * as chatScope from '../../services/session-chat-scope-reads';
import { BOT_BILLING_CHOICE_DAMAGED } from '../../bots/bot-payer';
import * as ownPlugins from '../../canopy-runtime/own-plugins-need-app';
import * as settingsVariables from '../../canopy-runtime/settings-agent-variables';
import * as environmentStore from '../../lib/user-environment-store';
import * as committedChats from '../../lib/committed-chat-scope';
import * as preferences from '../../lib/preferences-store';
import * as resumedMessages from '../../lib/resumed-agent-rules';
import * as configPaths from '../../pipelines/config-paths';
import { DEVICE_ACCESS_LOST } from '../bot-device-send';
import { assertStatedPayer } from '../../services/main-hosted-billing';
import { CREDITS_CANNOT_PAY_MESSAGE } from '@canopy/core-runtime/node/agent/tools-on-turns';
import * as secretPresence from '@canopy/core-runtime/node/agent/secrets';
import * as cursorRuntime from '../../cursor/runtime-availability';
import * as openCodeSelection from '../../opencode/selection';
import * as copilotConnection from '../../copilot/connection';
import * as copilotRuntime from '../../copilot/runtime-availability';
import * as guardFeed from '../../agent-secrets/daemon-guard-feed';
import { botChatNeedsApp } from '../bot-chat-needs-app';
import {
  AUTOMATION_OWNER_DIFFERS,
  BOT_CHAT_OWNER_UNREAD,
  ORGANIZATION_CANNOT_PAY,
} from '../bot-automation-owner';
import * as botTurnSelection from '../bot-turn-selection';
import type { BotTurnSelection } from '../bot-turn-selection';
import {
  daemonBotTurnSelection,
  sendBotTurnToDaemon,
  type DaemonBotTurnChecks,
} from '../daemon-bot-turn';

const REQUEST: ChatSendMessageRequest = {
  projectId: 'app-advisor',
  worktreeId: 'work',
  chatId: 'chat',
  userMessageId: 'message-1',
  text: 'Hello',
  approvalMode: 'auto',
  assistantMode: 'app-advisor',
  pluginSelections: { collectionIds: ['a'], skillRefs: [], pluginRefs: [] },
};
const SELECTION = {
  model: 'claude-sonnet',
  providerType: 'claude',
  executionHarness: 'claude',
} as const;
const SENDER = {
  kind: 'bot',
  botId: `bot_${'0'.repeat(26)}`,
  taskId: 'task',
  chatId: 'other',
} as const;
const AGENT = {
  agentSent: { sender: SENDER, chatTitle: 'Other', projectLabel: 'Bot' },
  agentSenderProvenance: {
    version: 1,
    capturedAt: '2026-12-26T00:00:00.000Z',
    acceptedInputId: 'message-1',
    sender: SENDER,
    owner: { kind: 'personal' },
    botModeOrigins: [SENDER.botId],
  },
  hiddenContext: { kind: 'agent-sender-context', text: 'From a Bot.' },
} as const;
const SAVED = { commandId: 'c', revision: 1, outcome: 'applied' } as const;
const ORGANIZATION_ID = '0b9f3c2e-7d41-4c55-9a7e-2f1e6d8b4a10';
const ORGANIZATION = `org:${ORGANIZATION_ID}`;
const OTHER_ORGANIZATION = 'org:5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const automationOf = (
  executionContext?: string,
): Pick<ChatSendMessageRequest, 'automationDispatch'> => ({
  automationDispatch: {
    version: 1,
    automationName: 'Morning report',
    presentation: 'background',
    ...(executionContext !== undefined && { executionContext }),
  },
});

export function registerDaemonBotTurnSuite(): void {
  describe('CAN-9905: handing a Bot turn to core-daemon', () => {
    type Route = (
      request: ChatSendMessageRequest,
      deps: DaemonChatSendLaunchDependencies,
    ) => ReturnType<typeof launch.routeChatSendToDaemon>;
    const steps: string[] = [];
    const instruction = jest.fn();
    let current = true;
    let storedChoice: hostedSettings.HostedTurnSettings = { status: 'missing' };
    let recordedOwner: string | undefined;
    const payerNow = jest.fn<
      ReturnType<typeof daemonOwner.chatTurnPayer>,
      Parameters<typeof daemonOwner.chatTurnPayer>
    >();

    const send = (
      fields: Partial<ChatSendMessageRequest>,
      route: Route,
      checks: Partial<DaemonBotTurnChecks> = {},
      localComposer?: LocalComposerPress,
    ): ReturnType<typeof sendBotTurnToDaemon> => {
      jest.spyOn(launch, 'routeChatSendToDaemon').mockImplementation(route);
      jest
        .spyOn(hostedSettings, 'readHostedTurnSettings')
        .mockResolvedValue(storedChoice);
      jest.spyOn(daemonOwner, 'chatTurnPayer').mockImplementation(payerNow);
      jest
        .spyOn(authorizationFacts, 'readChatAuthorizationFacts')
        .mockResolvedValue({ executionContext: recordedOwner });
      return sendBotTurnToDaemon(
        { ...REQUEST, ...fields },
        SELECTION,
        { ...(localComposer && { localComposer }) },
        {
          feature: undefined,
          remoteBridge: undefined,
          canCommit: undefined,
          beforeSave: () => {
            steps.push('checked');
            return Promise.resolve();
          },
          assertCurrent: () => {
            if (!current) throw new Error('The sender is gone.');
          },
          ...checks,
        },
      );
    };
    const save = (deps: DaemonChatSendLaunchDependencies): Promise<unknown> => {
      const caller = deps.caller();
      if (!caller) throw new Error('Expected a caller.');
      return deps.send(
        { commandId: 'c', messageId: 'message-1', text: 'Hello' } as never,
        { caller, metadata: { idempotencyKey: 'c' } },
      );
    };

    beforeEach(() => {
      steps.length = 0;
      current = true;
      storedChoice = { status: 'missing' };
      recordedOwner = undefined;
      payerNow.mockReset().mockResolvedValue('subscription');
      instruction.mockReset().mockImplementation(() => {
        steps.push('saved');
        return Promise.resolve(SAVED);
      });
      setDesktopCanopyRuntime({
        instruction,
      } as unknown as DesktopCanopyDispatcher);
      jest
        .spyOn(peer.desktopPeer, 'connect')
        .mockResolvedValue({ instruction });
    });
    afterEach(() => {
      jest.restoreAllMocks();
      setDesktopCanopyRuntime(null);
    });

    describe('CAN-9909: who pays for a message to a Bot', () => {
      const CREDITS = {
        aiCreditsRouting: {
          active: true,
          scope: 'persistent',
          activatedAt: 1_790_000_000_000,
        },
      } as const;
      const CHOICE = {
        kind: 'ai_credits',
        scope: 'persistent',
        activatedAt: 1_790_000_000_000,
      } as const;
      const SHOWN = {
        from: 'composer',
        displayed: 'ai_credits',
        choice: CHOICE,
      } as const;
      const DEFAULT = { kind: 'default' } as const;
      const stores = (stored: Partial<ChatSendMessageRequest>): void => {
        storedChoice = {
          status: 'read',
          stored,
          answered: ['aiCreditsRouting', 'subscriptionBillingOverride'],
          unreadable: [],
        } as hostedSettings.HostedTurnSettings;
      };
      const named = async (
        fields: Partial<ChatSendMessageRequest>,
        checks: Partial<DaemonBotTurnChecks> = {},
        localComposer?: LocalComposerPress,
      ): Promise<Partial<ChatSendMessageRequest>> => {
        let seen: Partial<ChatSendMessageRequest> = {};
        await send(
          fields,
          (request) => {
            seen = request;
            return Promise.resolve({ disposition: 'dispatched' });
          },
          checks,
          localComposer,
        );
        const { billing, aiCreditsRouting, subscriptionBillingOverride } = seen;
        return Object.fromEntries(
          Object.entries({
            billing,
            aiCreditsRouting,
            subscriptionBillingOverride,
          }).filter(([, value]) => value !== undefined),
        );
      };

      it("passes on the payer that the person's own composer showed", async () => {
        await expect(
          named({ ...CREDITS, billing: SHOWN }),
        ).resolves.toStrictEqual({ ...CREDITS, billing: SHOWN });
        const own = {
          from: 'composer',
          displayed: 'subscription',
          choice: DEFAULT,
        } as const;
        await expect(named({ billing: own })).resolves.toStrictEqual({
          billing: own,
        });
        expect(payerNow).not.toHaveBeenCalled();
      });

      it.each([
        { what: 'the choice stored with the chat', stored: {} },
        { what: 'a choice that is not stored yet', stored: CREDITS },
      ])(
        'names no payer itself while the composer still looks for it, with $what',
        async ({ stored }) => {
          stores(stored);
          payerNow.mockResolvedValue('ai_credits');
          const billing = {
            from: 'composer',
            displayed: 'pending',
            choice: DEFAULT,
          } as const;
          await expect(named({ billing })).resolves.toStrictEqual({ billing });
          expect(payerNow).not.toHaveBeenCalled();
        },
      );

      it('names no payer itself for a message typed in the window that states none', async () => {
        stores(CREDITS);
        payerNow.mockResolvedValue('ai_credits');
        await expect(
          named({}, {}, {} as LocalComposerPress),
        ).resolves.toStrictEqual({});
        expect(payerNow).not.toHaveBeenCalled();
      });

      it.each(['ai_credits', 'account_proxy', 'model_gateway'] as const)(
        'names %s for a message without a composer, by the choice stored with its chat',
        async (displayed) => {
          stores(CREDITS);
          payerNow.mockResolvedValue(displayed);
          await expect(named({})).resolves.toStrictEqual({
            ...CREDITS,
            billing: { from: 'composer', displayed, choice: CHOICE },
          });
          expect(payerNow).toHaveBeenCalledWith(
            'claude',
            SELECTION.model,
            expect.objectContaining({ chatRouting: CREDITS.aiCreditsRouting }),
          );
        },
      );

      it.each(['a paired device', 'another agent', 'an automation'] as const)(
        'never takes the payer that a message of %s names',
        async (from) => {
          stores({});
          payerNow.mockResolvedValue('account_proxy');
          const seen = await named(
            {
              ...(from !== 'a paired device' && AGENT),
              ...(from === 'an automation' && {
                automationDispatch: {
                  version: 1,
                  automationName: 'Morning report',
                  presentation: 'background',
                  executionContext: 'personal',
                },
              }),
              ...CREDITS,
              billing: SHOWN,
            } as Partial<ChatSendMessageRequest>,
            from === 'a paired device'
              ? { remoteBridge: { bridgeId: 7 } as never }
              : {},
          );
          expect(seen.billing).toStrictEqual({
            from: 'composer',
            displayed: 'account_proxy',
            choice: DEFAULT,
          });
        },
      );

      it('names nobody while the payer or the stored choice cannot be read, so only the own sign-in may pay', async () => {
        payerNow.mockRejectedValue(new Error('Unread.'));
        await expect(named({})).resolves.toStrictEqual({});
        payerNow.mockReset().mockResolvedValue('ai_credits');
        storedChoice = { status: 'unread' };
        await expect(named({})).resolves.toStrictEqual({});
        expect(payerNow).not.toHaveBeenCalled();
      });

      it.each<
        [string, string | undefined, Partial<ChatSendMessageRequest>, string]
      >([
        [
          "another agent's message to a chat of an organization",
          ORGANIZATION,
          AGENT as unknown as Partial<ChatSendMessageRequest>,
          ORGANIZATION,
        ],
        [
          "an organization's automation, whose new chat records no owner yet",
          undefined,
          {
            ...(AGENT as unknown as Partial<ChatSendMessageRequest>),
            ...automationOf(ORGANIZATION),
          },
          ORGANIZATION,
        ],
        [
          "another agent's message to a chat that records no owner",
          undefined,
          AGENT as unknown as Partial<ChatSendMessageRequest>,
          'personal',
        ],
      ])(
        'looks for the payer of %s with the right owner',
        async (_what, owner, fields, executionContext) => {
          recordedOwner = owner;
          payerNow.mockResolvedValue('model_gateway');
          await expect(named(fields)).resolves.toMatchObject({
            billing: { displayed: 'model_gateway' },
          });
          expect(payerNow).toHaveBeenCalledWith(
            'claude',
            SELECTION.model,
            expect.objectContaining({ executionContext }),
          );
        },
      );

      it("saves nothing for an organization's automation while its payer cannot be read", async () => {
        recordedOwner = ORGANIZATION;
        payerNow.mockRejectedValue(new Error('Unread.'));
        await expect(
          named({
            ...(AGENT as unknown as Partial<ChatSendMessageRequest>),
            ...automationOf(ORGANIZATION),
          }),
        ).rejects.toThrow(BOT_CHAT_PAYER_UNREAD);
        expect(instruction).not.toHaveBeenCalled();
      });

      it.each<[string, hostedSettings.HostedTurnSettings, string]>([
        ['cannot be read', { status: 'unread' }, BOT_CHAT_PAYER_UNREAD],
        [
          'is damaged',
          {
            status: 'read',
            stored: {},
            answered: [],
            unreadable: ['subscriptionBillingOverride'],
          } as unknown as hostedSettings.HostedTurnSettings,
          BOT_BILLING_CHOICE_DAMAGED,
        ],
      ])(
        "saves nothing for an organization's automation while the stored billing choice %s",
        async (_what, choice, message) => {
          recordedOwner = ORGANIZATION;
          storedChoice = choice;
          await expect(
            named({
              ...(AGENT as unknown as Partial<ChatSendMessageRequest>),
              ...automationOf(ORGANIZATION),
            }),
          ).rejects.toThrow(message);
          expect(instruction).not.toHaveBeenCalled();
          expect(payerNow).not.toHaveBeenCalled();
        },
      );

      it("leaves the payer of the app's own message to core-daemon, which knows its sender", async () => {
        await expect(
          named({ ...CREDITS, billing: SHOWN }, { feature: 'usage-resume' }),
        ).resolves.toStrictEqual({});
      });
    });

    describe('which Bots core-daemon runs', () => {
      const claude = (model: string): BotTurnSelection => ({
        ...SELECTION,
        model,
      });
      const codex: BotTurnSelection = {
        model: 'gpt-5.5',
        providerType: 'codex',
        executionHarness: 'codex',
      };
      const PAYER_FIELDS = [
        'aiCreditsRouting',
        'subscriptionBillingOverride',
      ] as const;
      const chose = (
        stored: Pick<ChatSendMessageRequest, (typeof PAYER_FIELDS)[number]>,
        unreadable: readonly (typeof PAYER_FIELDS)[number][] = [],
      ): hostedSettings.HostedTurnSettings => ({
        status: 'read',
        stored,
        answered: PAYER_FIELDS.filter((field) => !unreadable.includes(field)),
        unreadable,
      });
      const placed = async (
        selection: BotTurnSelection,
        facts: {
          readonly payer?: typeof daemonOwner.unservedTurnBilling;
          readonly needsVariables?: boolean;
          readonly worksInApp?: boolean;
          readonly needsPlugins?: boolean;
          readonly logins?: 'daemon' | 'desktop' | 'unread';
          readonly sends?: number;
          readonly request?: Partial<ChatSendMessageRequest>;
          readonly stored?: hostedSettings.HostedTurnSettings;
          readonly owner?: string | Error;
          readonly newChat?: boolean;
          readonly paidBy?:
            | Awaited<ReturnType<typeof daemonOwner.chatTurnPayer>>
            | Error;
          readonly blocks?: string;
        } = {},
      ): Promise<BotTurnSelection | undefined> => {
        jest
          .spyOn(botTurnSelection, 'resolveBotTurnSelection')
          .mockResolvedValue(selection);
        const logins = facts.logins ?? 'desktop';
        const session = jest.spyOn(chatSession, 'openDaemonChatSession');
        if (logins === 'unread')
          session.mockRejectedValue(new Error('No core-daemon.'));
        else
          session.mockResolvedValue({
            runtime: { agentCustody: logins },
            manifest: {
              schemaRevisions: new Map([
                ['core.chat.message.send', facts.sends ?? 1_000],
              ]),
            },
          } as unknown as Awaited<
            ReturnType<typeof chatSession.openDaemonChatSession>
          >);
        jest
          .spyOn(daemonOwner, 'unservedTurnBilling')
          .mockImplementation(
            facts.payer ??
              ((): Promise<undefined> => Promise.resolve(undefined)),
          );
        jest
          .spyOn(hostedSettings, 'readHostedTurnSettings')
          .mockResolvedValue(facts.stored ?? chose({}));
        jest
          .spyOn(settingsVariables, 'variablesNeedApp')
          .mockResolvedValue(facts.needsVariables === true);
        jest
          .spyOn(ownPlugins, 'ownPluginsNeedApp')
          .mockResolvedValue(facts.needsPlugins === true);
        jest
          .spyOn(agentSessions, 'chatHasNativeBackgroundWork')
          .mockReturnValue(facts.worksInApp === true);
        const { owner, paidBy = 'subscription' } = facts;
        jest
          .spyOn(authorizationFacts, 'readChatAuthorizationFacts')
          .mockImplementation(() =>
            owner instanceof Error
              ? Promise.reject(owner)
              : Promise.resolve({ executionContext: owner }),
          );
        jest.spyOn(chatScope, 'readSessionChatScope').mockResolvedValue({
          tabsFile: {
            tabs: [
              { id: 'chat', messages: facts.newChat ? [] : [{ id: 'older' }] },
            ],
          },
        } as never);
        jest
          .spyOn(daemonOwner, 'chatTurnPayer')
          .mockImplementation(() =>
            paidBy instanceof Error
              ? Promise.reject(paidBy)
              : Promise.resolve(paidBy),
          );
        jest
          .spyOn(modelPolicy, 'isModelBlockedByStoredPolicy')
          .mockImplementation((model, payer) =>
            Promise.resolve(
              facts.blocks !== undefined &&
                model === facts.blocks &&
                payer?.kind === 'organization' &&
                payer.organizationId === ORGANIZATION_ID,
            ),
          );
        jest
          .spyOn(sendBilling, 'resolveSendBillingRefusal')
          .mockResolvedValue(null);
        jest
          .spyOn(chatPins, 'prepareAccountProxyChatRoutes')
          .mockResolvedValue(undefined);
        jest
          .spyOn(suppliedCredential, 'hasUserSuppliedProviderCredential')
          .mockReturnValue(false);
        jest
          .spyOn(providerAuth, 'isProviderNativelyAuthenticatedForRouting')
          .mockResolvedValue(true);
        return daemonBotTurnSelection({ ...REQUEST, ...facts.request });
      };

      it('takes a Bot on a model only the AI gateway has', async () => {
        const gateway = claude('kimi@gateway');
        jest
          .spyOn(routeFacts, 'isMainOnlyChatModel')
          .mockImplementation((model) => model === 'lost@gateway');
        await expect(placed(gateway)).resolves.toEqual(gateway);
        await expect(placed(claude('lost@gateway'))).resolves.toBeUndefined();
      });

      it.each([
        [
          'which runs on Claude',
          { model: 'opus', harness: 'claude', picks: {} },
          true,
        ],
        ['which cannot be used here', 'agent_unavailable', false],
        ['whose plugins core-daemon cannot bring', 'picks_not_ready', false],
        ['whose model only the app has', 'model_only_in_app', false],
      ])('takes a Bot on an Agent %s: %j', async (_which, runsAs, takes) => {
        const agent = claude(`${AGENT_MODEL_PREFIX}reviewer`);
        const read = jest
          .spyOn(agentRoute, 'agentRunsAs')
          .mockResolvedValue(runsAs as never);
        await expect(placed(agent)).resolves.toEqual(takes ? agent : undefined);
        expect(read).toHaveBeenCalledWith(agent.model, 'claude', 'app-advisor');
      });

      it('asks nothing that could refuse the chat once the service uses its own logins', async () => {
        const payer = jest.fn(() => Promise.resolve(undefined));
        await expect(
          placed(SELECTION, { logins: 'daemon', payer }),
        ).resolves.toBeUndefined();
        expect(payer).not.toHaveBeenCalled();
      });

      it.each<[string, BotTurnSelection]>([
        ['Claude', SELECTION],
        ['Codex', codex],
        [
          'Codex on Persistent effort',
          { ...codex, thinkingLevel: 'persistent' },
        ],
      ])(
        'takes a Bot on %s, with the agent the app chose',
        async (_name, selection) => {
          await expect(placed(selection)).resolves.toEqual(selection);
        },
      );

      it("asks who pays for Codex, and leaves out what only Claude has: the person's plugins", async () => {
        const facts = { needsPlugins: true };
        await expect(placed(codex, facts)).resolves.toEqual(codex);
        expect(daemonOwner.unservedTurnBilling).toHaveBeenCalledWith(
          'codex',
          expect.anything(),
          codex.model,
        );
        expect(ownPlugins.ownPluginsNeedApp).not.toHaveBeenCalled();
      });

      it.each<[string, Parameters<typeof placed>[1]]>([
        [
          "the person's own API key pays",
          { payer: (): Promise<'own_key'> => Promise.resolve('own_key') },
        ],
        [
          'an account proxy, a gateway or AI Credits pay',
          {
            payer: (): Promise<'billed_route'> =>
              Promise.resolve('billed_route'),
          },
        ],
        [
          'the payer cannot be read',
          { payer: (): Promise<never> => Promise.reject(new Error('Unread.')) },
        ],
        [
          'core-daemon would not pass on a variable from Settings',
          { needsVariables: true },
        ],
        ['its last turn left work running in the app', { worksInApp: true }],
        ['the background service uses its own logins', { logins: 'daemon' }],
        [
          'nobody can say whose logins the background service uses',
          { logins: 'unread' },
        ],
      ])('leaves a Codex Bot with the app when %s', async (_name, facts) => {
        await expect(placed(codex, facts)).resolves.toBeUndefined();
      });

      it.each<[string, BotTurnSelection]>([
        ['Claude', SELECTION],
        ['Codex', codex],
      ])(
        'CAN-9909: leaves a message to a Bot on %s with the app while nobody can read who pays for it, after one more try',
        async (_name, selection) => {
          const payer = jest.fn(() => Promise.reject(new Error('Unread.')));
          await expect(placed(selection, { payer })).resolves.toBeUndefined();
          expect(payer).toHaveBeenCalledTimes(2);
          await expect(
            placed(selection, { stored: { status: 'unread' } }),
          ).resolves.toBeUndefined();
          await expect(
            placed(selection, {
              stored: { status: 'unread' },
              request: { watcherFired: { kind: 'ci' }, botModeOrigins: [] },
            }),
          ).resolves.toBeUndefined();
        },
      );

      it.each<[string, BotTurnSelection]>([
        ['Claude', SELECTION],
        ['Codex', codex],
      ])(
        "CAN-9909: gives a person's message to a Bot on %s back when AI Credits can't pay, and leaves the app its own",
        async (_name, selection) => {
          const payer = (): Promise<'credits_cannot_pay'> =>
            Promise.resolve('credits_cannot_pay');
          await expect(placed(selection, { payer })).rejects.toMatchObject({
            name: 'MessageRefusedBeforeSaveError',
            message: CREDITS_CANNOT_PAY_MESSAGE,
          });
          await expect(
            placed(selection, {
              payer,
              request: { watcherFired: { kind: 'ci' }, botModeOrigins: [] },
            }),
          ).resolves.toBeUndefined();
        },
      );

      it("CAN-9909: refuses a typed message the app would run when its AI Credits can't pay", async () => {
        const payer = jest.spyOn(daemonOwner, 'unservedTurnBilling');
        const press = (): Promise<void> =>
          assertStatedPayer(
            {
              ...REQUEST,
              providerType: 'claude',
              model: 'claude-sonnet',
              aiCreditsRouting: {
                active: true,
                scope: 'persistent',
                activatedAt: 1,
              },
            },
            {
              from: 'composer',
              displayed: 'ai_credits',
              choice: {
                kind: 'ai_credits',
                scope: 'persistent',
                activatedAt: 1,
              },
            },
          );
        payer.mockResolvedValue('credits_cannot_pay');
        await expect(press()).rejects.toMatchObject({
          name: 'MessageRefusedBeforeSaveError',
          message: CREDITS_CANNOT_PAY_MESSAGE,
        });
        payer.mockRejectedValue(new Error('Unread.'));
        await expect(press()).resolves.toBeUndefined();
        payer.mockResolvedValue(undefined);
        await expect(press()).resolves.toBeUndefined();
      });

      it.each<[string, BotTurnSelection]>([
        ['Claude', SELECTION],
        ['Codex', codex],
      ])(
        'CAN-9909: asks who pays for a Bot on %s by the choice stored with its chat, and lets any payer core-daemon can use pay',
        async (_name, selection) => {
          const stored = { subscriptionBillingOverride: true };
          await expect(
            placed(selection, { stored: chose(stored) }),
          ).resolves.toEqual(selection);
          const [agent, chat] =
            jest.mocked(daemonOwner.unservedTurnBilling).mock.lastCall ?? [];
          expect(agent).toBe(selection.executionHarness);
          expect(chat).toMatchObject(stored);
          expect(chat).not.toHaveProperty('ownSignInOnly');
        },
      );

      describe('CAN-9905: the billing choice a Codex Bot is sent on', () => {
        const SUBSCRIPTION = { subscriptionBillingOverride: true };
        const CREDITS = {
          aiCreditsRouting: {
            active: true,
            scope: 'persistent',
            activatedAt: 1_790_000_000_000,
          },
        } as const;
        const sent = (
          stored: hostedSettings.HostedTurnSettings,
          request: Partial<ChatSendMessageRequest> = {},
          creditsForEveryChat = true,
        ): Promise<BotTurnSelection | undefined> => {
          const payer: typeof daemonOwner.unservedTurnBilling = (
            _provider,
            chat,
          ) =>
            Promise.resolve(
              chat.subscriptionBillingOverride === true ||
                (!creditsForEveryChat && chat.aiCreditsRouting === undefined)
                ? undefined
                : 'billed_route',
            );
          return placed(codex, {
            payer,
            request,
            stored,
          });
        };

        it.each<[string, Parameters<typeof sent>]>([
          [
            'both say subscription while AI Credits pay for every chat',
            [chose(SUBSCRIPTION), SUBSCRIPTION],
          ],
          [
            'only the chat says subscription while AI Credits pay for every chat',
            [chose(SUBSCRIPTION)],
          ],
          [
            'a brand-new chat has nothing stored yet',
            [{ status: 'missing' }, SUBSCRIPTION, false],
          ],
          ['a chat has no choice of its own', [chose({}), {}, false]],
          ['only the message says AI Credits', [chose({}), CREDITS, false]],
          [
            'the credits value is damaged, but the chat says subscription',
            [chose(SUBSCRIPTION, ['aiCreditsRouting'])],
          ],
        ])('goes to core-daemon when %s', async (_name, facts) => {
          await expect(sent(...facts)).resolves.toEqual(codex);
        });

        it.each<[string, Parameters<typeof sent>]>([
          [
            'only the message says subscription while AI Credits pay for every chat',
            [chose({}), SUBSCRIPTION],
          ],
          [
            'the chat says AI Credits and the message says subscription',
            [chose(CREDITS), SUBSCRIPTION, false],
          ],
          [
            'a brand-new chat has nothing stored while AI Credits pay for every chat',
            [{ status: 'missing' }, SUBSCRIPTION],
          ],
          ['the chat could not be read', [{ status: 'unread' }, {}, false]],
          [
            'an older core-daemon does not answer for the choice',
            [
              { status: 'read', stored: {}, answered: [], unreadable: [] },
              {},
              false,
            ],
          ],
        ])('stays in the app when %s', async (_name, facts) => {
          await expect(sent(...facts)).resolves.toBeUndefined();
        });

        it('is refused before the save, saying what to change, when the stored choice is damaged', async () => {
          for (const field of PAYER_FIELDS)
            await expect(
              sent(chose({}, [field]), SUBSCRIPTION),
            ).rejects.toMatchObject({
              name: 'MessageRefusedBeforeSaveError',
              message: BOT_BILLING_CHOICE_DAMAGED,
            });
        });
      });

      it.each<[string, BotTurnSelection]>([
        [
          "OpenCode with another agent's model",
          { ...codex, executionHarness: 'opencode' },
        ],
        [
          "Cursor with another agent's model",
          { ...codex, executionHarness: 'cursor' },
        ],
        [
          "Copilot with another agent's model",
          { ...codex, executionHarness: 'copilot' },
        ],
        [
          "a model of Claude's named as one of Ollama",
          { ...SELECTION, providerType: 'ollama' },
        ],
        ['an Ollama model whose provider is not named', claude('ollama-qwen3')],
      ])('leaves a Bot on %s with the app', async (_name, selection) => {
        await expect(placed(selection)).resolves.toBeUndefined();
      });

      it.each<[string, string]>([
        ['an Agent', `${AGENT_MODEL_PREFIX}reviewer`],
        [
          "an organization's route to one of Codex's models",
          'gpt-6.1-terra@gateway',
        ],
        ["another vendor's model", 'kimi-k3'],
      ])(
        'CAN-9909: leaves a Codex Bot on %s with the app, also when core-daemon could pay for it',
        async (_which, model) => {
          const selection = { ...codex, model };
          jest.spyOn(routeFacts, 'isMainOnlyChatModel').mockReturnValue(false);
          jest.spyOn(agentRoute, 'agentRunsAs').mockResolvedValue({
            model: codex.model,
            harness: 'codex',
            picks: {},
          } as never);
          await expect(placed(selection)).resolves.toBeUndefined();
        },
      );

      it('CAN-9909: refuses a Bot on Google before the save, in the words core-daemon uses', async () => {
        await expect(
          placed({
            model: 'antigravity:gemini',
            providerType: 'antigravity',
            executionHarness: 'antigravity',
          }),
        ).rejects.toThrow(GOOGLE_RUNS_NO_BOTS);
      });

      it.each<[string, Parameters<typeof placed>[1]]>([
        [
          "a sign-in token pays that core-daemon can't borrow",
          {
            payer: (): Promise<'app_token'> => Promise.resolve('app_token'),
          },
        ],
        [
          "the person's own API key pays, and core-daemon does not serve it",
          { payer: (): Promise<'own_key'> => Promise.resolve('own_key') },
        ],
        [
          'the payer cannot be read',
          { payer: (): Promise<never> => Promise.reject(new Error('Unread.')) },
        ],
        [
          'core-daemon would not pass on a variable from Settings',
          { needsVariables: true },
        ],
        ['its last turn left work running in the app', { worksInApp: true }],
        [
          'the installed service runs agents on its own logins',
          { logins: 'daemon' },
        ],
        ["whose logins core-daemon uses can't be read", { logins: 'unread' }],
        [
          'a plugin of the person would not load in core-daemon',
          { needsPlugins: true },
        ],
      ])('leaves a Claude Bot with the app when %s', async (_name, facts) => {
        await expect(placed(SELECTION, facts)).resolves.toBeUndefined();
      });

      describe("CAN-9909: an automation's message and the owner its Bot's chat records", () => {
        const DIFFERS = {
          payload: {
            kind: 'failed_precondition',
            message: AUTOMATION_OWNER_DIFFERS,
            details: { reason: 'automation_owner_differs', effects: 'none' },
          },
        };
        const CREDITS = {
          aiCreditsRouting: {
            active: true,
            scope: 'persistent',
            activatedAt: 1_790_000_000_000,
          },
        } as const;
        const organizations = (
          facts: Parameters<typeof placed>[1] = {},
          selection: BotTurnSelection = SELECTION,
        ): ReturnType<typeof placed> =>
          placed(selection, {
            owner: ORGANIZATION,
            request: automationOf(ORGANIZATION),
            ...facts,
          });
        afterEach(() => creditsRouting.clearAiCreditsRoutingModeCache());

        it.each<[string, BotTurnSelection]>([
          ['Claude', SELECTION],
          ['Codex', codex],
        ])(
          "goes to core-daemon for a Bot on %s when both name the same organization, and asks for that organization's payer",
          async (_agent, selection) => {
            await expect(organizations({}, selection)).resolves.toEqual(
              selection,
            );
            expect(daemonOwner.chatTurnPayer).toHaveBeenCalledWith(
              selection.executionHarness,
              selection.model,
              expect.objectContaining({ executionContext: ORGANIZATION }),
            );
          },
        );

        it.each<[string, BotTurnSelection]>([
          ['Claude', SELECTION],
          ['Codex', codex],
        ])(
          "goes to core-daemon into a new chat of a Bot on %s, and looks for the payer of the automation's organization",
          async (_agent, selection) => {
            await expect(
              organizations({ owner: undefined, newChat: true }, selection),
            ).resolves.toEqual(selection);
            expect(daemonOwner.unservedTurnBilling).toHaveBeenCalledWith(
              selection.executionHarness,
              expect.objectContaining({
                workOwner: {
                  kind: 'organization',
                  organizationId: ORGANIZATION_ID,
                },
              }),
              selection.model,
            );
          },
        );

        it.each<[string, string | undefined, string | undefined]>([
          [
            "an organization's automation to another organization's Bot chat",
            ORGANIZATION,
            OTHER_ORGANIZATION,
          ],
          [
            "a personal automation to an organization's Bot chat",
            'personal',
            ORGANIZATION,
          ],
          [
            "an automation that names no owner to an organization's Bot chat",
            undefined,
            ORGANIZATION,
          ],
          [
            "an organization's automation to a personal Bot chat",
            ORGANIZATION,
            'personal',
          ],
          [
            "an organization's automation to a used chat that records no owner",
            ORGANIZATION,
            undefined,
          ],
          [
            'an automation whose own owner is damaged',
            'org:nobody',
            ORGANIZATION,
          ],
        ])(
          'is refused before either side may run it: %s',
          async (_what, named, owner) => {
            const payer = jest.fn(() => Promise.resolve(undefined));
            await expect(
              placed(SELECTION, { owner, payer, request: automationOf(named) }),
            ).rejects.toMatchObject(DIFFERS);
            expect(payer).not.toHaveBeenCalled();
          },
        );

        it.each<[string, string | Error]>([
          ['cannot be read', new Error('Unread.')],
          ['is damaged', 'org:nobody'],
        ])(
          "is refused while the owner of the Bot's chat %s, whoever the automation belongs to",
          async (_what, owner) => {
            for (const named of ['personal', ORGANIZATION])
              await expect(
                placed(SELECTION, { owner, request: automationOf(named) }),
              ).rejects.toThrow(BOT_CHAT_OWNER_UNREAD);
          },
        );

        it('is checked again each time a message that waits is tried', async () => {
          await expect(organizations()).resolves.toEqual(SELECTION);
          await expect(
            organizations({ owner: OTHER_ORGANIZATION }),
          ).rejects.toMatchObject(DIFFERS);
        });

        it('is refused on a model that the organization blocks', async () => {
          await expect(
            organizations({ blocks: SELECTION.model }),
          ).rejects.toThrow('blocked by your organization policy');
          await expect(organizations({ blocks: 'other' })).resolves.toEqual(
            SELECTION,
          );
        });

        it("runs on the organization's credits, and never on the person's sign-in in their place", async () => {
          const stored = chose(CREDITS);
          await expect(
            organizations({ stored, paidBy: 'ai_credits' }),
          ).resolves.toEqual(SELECTION);
          await expect(organizations({ stored })).rejects.toThrow(
            ORGANIZATION_CANNOT_PAY,
          );
          creditsRouting.setAiCreditsRoutingModeCache('on');
          await expect(organizations()).rejects.toThrow(
            ORGANIZATION_CANNOT_PAY,
          );
        });

        it.each<[string, Parameters<typeof placed>[1], string]>([
          [
            'the payer cannot be read',
            { paidBy: new Error('Unread.') },
            BOT_CHAT_PAYER_UNREAD,
          ],
          [
            "the chat's billing choice cannot be read",
            { stored: { status: 'unread' } },
            BOT_CHAT_PAYER_UNREAD,
          ],
          [
            "the chat's billing choice is damaged",
            { stored: chose({}, ['aiCreditsRouting']) },
            BOT_BILLING_CHOICE_DAMAGED,
          ],
        ])('is refused while %s', async (_what, facts, message) => {
          await expect(organizations(facts)).rejects.toThrow(message);
        });

        it('stays in the app while core-daemon is too old to take it', async () => {
          const revision = CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION;
          await expect(
            organizations({ sends: revision - 1 }),
          ).resolves.toBeUndefined();
          await expect(organizations({ sends: revision })).resolves.toEqual(
            SELECTION,
          );
        });

        it("reads no owner for a person's own message", async () => {
          await expect(
            placed(SELECTION, { owner: new Error('Unread.') }),
          ).resolves.toEqual(SELECTION);
        });
      });

      describe('on an agent whose turns core-daemon refuses more often', () => {
        const agents: [string, BotTurnSelection][] = [
          [
            'OpenCode',
            {
              model: 'opencode:fixture%2Fmodel',
              providerType: 'opencode',
              executionHarness: 'opencode',
            },
          ],
        ];
        const cursor: BotTurnSelection = {
          model: 'cursor-default',
          providerType: 'cursor',
          executionHarness: 'cursor',
        };
        const ollama = (
          executionHarness: 'claude' | 'codex',
        ): BotTurnSelection => ({
          model: 'ollama-qwen3',
          providerType: 'ollama',
          executionHarness,
        });
        agents.push(
          ['Cursor', cursor],
          ["Ollama through Claude's agent", ollama('claude')],
          ["Ollama through Codex's agent", ollama('codex')],
        );
        const NO_SECRETS = {
          current: 'absent',
          currentAmbient: 'absent',
          allChats: 'absent',
          files: 'absent',
          ambient: 'absent',
        } as const;
        interface Facts {
          readonly secrets?: () => Promise<object>;
          readonly settings?: object;
          readonly owner?: string;
          readonly blocked?: boolean;
          readonly unready?: boolean;
          readonly needsVariables?: boolean;
          readonly logins?: 'daemon' | 'unread';
        }
        const SETTINGS = {
          status: 'read',
          stored: { providerSwitchSeedPending: false },
          answered: [],
          unreadable: [],
          bringsOwedHistory: true,
        };
        const place = (
          selection: BotTurnSelection,
          {
            secrets = (): Promise<object> => Promise.resolve(NO_SECRETS),
            settings = SETTINGS,
            owner,
            blocked = false,
            unready = false,
            needsVariables = false,
            logins,
          }: Facts,
        ): Promise<BotTurnSelection | undefined> => {
          jest
            .spyOn(secretPresence, 'readChatSecretPresence')
            .mockImplementation(secrets as never);
          jest
            .spyOn(openCodeSelection, 'assertOpenCodeSelectionAvailable')
            .mockImplementation(() =>
              unready
                ? Promise.reject(new Error('Not available.'))
                : Promise.resolve({
                    kind: 'native',
                    supportedThinkingLevels: [],
                  }),
            );
          jest
            .spyOn(cursorRuntime, 'isCursorRuntimeAvailable')
            .mockResolvedValue(!unready);
          return placed(selection, {
            needsVariables,
            stored: settings as hostedSettings.HostedTurnSettings,
            ...(owner && { owner }),
            ...(blocked && { blocks: selection.model }),
            ...(logins && { logins }),
          });
        };

        describe.each(agents)('%s', (_agent, selection) => {
          it.each<[string, Facts]>([
            ['in a chat of the person', {}],
            ['in a new chat', { settings: { status: 'missing' } }],
            ['for the personal account', { owner: 'personal' }],
            ['for an organization', { owner: ORGANIZATION }],
            [
              'in a chat continued from another agent',
              {
                settings: {
                  ...SETTINGS,
                  stored: { forkedFrom: { continuedFromProvider: 'claude' } },
                },
              },
            ],
          ])('takes a Bot %s', async (_where, facts) => {
            await expect(place(selection, facts)).resolves.toEqual(selection);
          });

          it.each<[string, Facts]>([
            [
              'nobody can say whether a secret is kept',
              {
                secrets: (): Promise<never> =>
                  Promise.reject(new Error('Unread.')),
              },
            ],
            [
              'the list of kept secrets is damaged',
              {
                secrets: (): Promise<object> =>
                  Promise.resolve({ ...NO_SECRETS, allChats: 'unknown' }),
              },
            ],
            [
              'nobody can say whether the chat was forked',
              { settings: { ...SETTINGS, unreadable: ['forkedFrom'] } },
            ],
            [
              'the settings of the chat cannot be read',
              { settings: { status: 'unread' } },
            ],
            [
              "an organization's rules block the model",
              { owner: ORGANIZATION, blocked: true },
            ],
            ['nobody can say whose chat it is', { owner: 'org:lost' }],
            [
              'core-daemon does not take the chat',
              {
                owner: ORGANIZATION,
                settings: { ...SETTINGS, personalTurn: false },
              },
            ],
            ['Settings give it a variable', { needsVariables: true }],
            [
              'the background service uses its own logins',
              { logins: 'daemon' },
            ],
            [
              'nobody can say whose logins the background service uses',
              { logins: 'unread' },
            ],
          ])('leaves a Bot with the app when %s', async (_when, facts) => {
            await expect(place(selection, facts)).resolves.toBeUndefined();
          });
        });

        describe.each(agents)('CAN-9909: %s', (_agent, selection) => {
          it.each<[string, Facts]>([
            [
              'the chat still owes the agent its earlier messages',
              {
                settings: {
                  ...SETTINGS,
                  stored: { providerSwitchSeedPending: true },
                },
              },
            ],
            [
              'the chat was forked',
              {
                settings: {
                  ...SETTINGS,
                  stored: {
                    forkedFrom: {
                      chatId: 'source',
                      modelContext: 'visible-transcript',
                    },
                  },
                },
              },
            ],
          ])('takes a Bot when %s', async (_when, facts) => {
            await expect(place(selection, facts)).resolves.toEqual(selection);
          });
        });

        it.each(agents)(
          'CAN-9912: leaves the earlier messages of a Bot on %s to an older core-daemon only where that brings them',
          async (_agent, selection) => {
            const older = { ...SETTINGS, bringsOwedHistory: undefined };
            const { executionHarness } = selection;
            await expect(
              place(selection, { settings: older }),
            ).resolves.toEqual(selection);
            await expect(
              place(selection, {
                settings: {
                  ...older,
                  stored: { providerSwitchSeedPending: true },
                },
              }),
            ).resolves.toEqual(
              executionHarness === 'claude' || executionHarness === 'codex'
                ? selection
                : undefined,
            );
          },
        );

        it.each(agents.slice(0, 2))(
          'CAN-9909: takes a Bot on %s when another chat keeps a secret',
          async (_agent, selection) => {
            await expect(
              place(selection, {
                secrets: () =>
                  Promise.resolve({ ...NO_SECRETS, allChats: 'present' }),
              }),
            ).resolves.toEqual(selection);
          },
        );

        it.each<[string, BotTurnSelection, string]>([
          [
            'Cursor',
            cursor,
            'Connect Cursor in Settings to send with Cursor, or choose another model.',
          ],
          [
            'OpenCode',
            {
              model: 'opencode:fixture%2Fmodel',
              providerType: 'opencode',
              executionHarness: 'opencode',
            },
            'Not available.',
          ],
        ])(
          'CAN-9909: says what is missing before the save when %s is not ready',
          async (_agent, selection, missing) => {
            await expect(place(selection, { unready: true })).rejects.toThrow(
              missing,
            );
          },
        );

        const FORKED = {
          settings: {
            ...SETTINGS,
            stored: { forkedFrom: { chatId: 'source', atMessageId: 'm-1' } },
          },
        };

        it.each(agents.slice(0, 2))(
          'leaves a Bot on %s with the app when its fork would lose the earlier messages',
          async (_agent, selection) => {
            await expect(place(selection, FORKED)).resolves.toBeUndefined();
          },
        );

        it('leaves a forked Cursor Bot that also changed agents with the app, or it would get its history twice', async () => {
          await expect(
            place(cursor, {
              settings: {
                ...SETTINGS,
                stored: {
                  providerSwitchSeedPending: true,
                  forkedFrom: {
                    chatId: 'source',
                    atMessageId: 'm-1',
                    modelContext: 'visible-transcript',
                  },
                },
              },
            }),
          ).resolves.toBeUndefined();
        });

        it.each(
          agents
            .slice(0, 2)
            .flatMap(([agent, selection]) =>
              (['ask', 'full-access'] as const).map(
                (approvalMode) => [agent, approvalMode, selection] as const,
              ),
            ),
        )(
          'CAN-9909: takes a Bot on %s that has a saved secret of its own, on %s',
          async (_agent, approvalMode, selection) => {
            jest
              .spyOn(secretPresence, 'readChatSecretPresence')
              .mockResolvedValue({
                ...NO_SECRETS,
                current: 'present',
                currentAmbient: 'present',
              });
            jest
              .spyOn(authorizationFacts, 'readChatAuthorizationFacts')
              .mockResolvedValue({ executionContext: undefined });
            jest
              .spyOn(openCodeSelection, 'assertOpenCodeSelectionAvailable')
              .mockResolvedValue({
                kind: 'native',
                supportedThinkingLevels: [],
              });
            jest
              .spyOn(cursorRuntime, 'isCursorRuntimeAvailable')
              .mockResolvedValue(true);
            await expect(
              placed(selection, {
                stored:
                  SETTINGS as unknown as hostedSettings.HostedTurnSettings,
                request: { approvalMode },
              }),
            ).resolves.toEqual(selection);
          },
        );

        it.each(agents.slice(2))(
          'leaves a Bot on %s with the app while any chat keeps a secret, which core-daemon refuses it for',
          async (_agent, selection) => {
            await expect(
              place(selection, {
                secrets: () =>
                  Promise.resolve({ ...NO_SECRETS, allChats: 'present' }),
              }),
            ).resolves.toBeUndefined();
          },
        );

        it.each(agents.slice(2))(
          "takes any forked Bot on %s, as it takes one on that agent's own models",
          async (_agent, selection) => {
            await expect(place(selection, FORKED)).resolves.toEqual(selection);
          },
        );

        describe('a Bot on Copilot', () => {
          const AVAILABLE = { copilotTurn: { kind: 'available' } };
          const UNABLE = {
            copilotTurn: { kind: 'unavailable', reasons: ['runner_not_ready'] },
          };
          const needsApp = async ({
            settings = { ...SETTINGS, ...AVAILABLE },
            connected = true,
            modelOffered = true,
            secrets = NO_SECRETS,
            hides = true,
            request = {},
          }: {
            readonly settings?: object;
            readonly secrets?: object;
            readonly connected?: boolean;
            readonly modelOffered?: boolean;
            readonly hides?: boolean;
            readonly request?: Partial<ChatSendMessageRequest>;
          }): Promise<{ needed: boolean; asked: unknown }> => {
            jest
              .spyOn(secretPresence, 'readChatSecretPresence')
              .mockResolvedValue(secrets as never);
            jest
              .spyOn(guardFeed, 'daemonHidesSavedSecrets')
              .mockResolvedValue(hides);
            jest
              .spyOn(authorizationFacts, 'readChatAuthorizationFacts')
              .mockResolvedValue({ executionContext: undefined });
            jest
              .spyOn(copilotRuntime, 'isCopilotRuntimeAvailable')
              .mockResolvedValue(connected);
            jest
              .spyOn(copilotConnection, 'assertCopilotModelAvailable')
              .mockImplementation(() =>
                modelOffered
                  ? Promise.resolve(undefined as never)
                  : Promise.reject(new Error('Not offered.')),
              );
            const read = jest
              .spyOn(hostedSettings, 'readHostedTurnSettings')
              .mockResolvedValue(settings as hostedSettings.HostedTurnSettings);
            const needed = await botChatNeedsApp(
              { ...REQUEST, ...request },
              { model: 'copilot:gpt-5', executionHarness: 'copilot' },
            );
            return { needed, asked: read.mock.calls[0]?.[1] };
          };

          it.each<[string, object]>([
            ['a saved chat', { ...SETTINGS, ...AVAILABLE }],
            ['a new chat', { status: 'missing', ...AVAILABLE }],
          ])(
            'can leave the app in %s once core-daemon says it can run it',
            async (_where, settings) => {
              await expect(needsApp({ settings })).resolves.toEqual({
                needed: false,
                asked: { checkCopilotTurn: true },
              });
            },
          );

          it.each<[string, Parameters<typeof needsApp>[0]]>([
            [
              'core-daemon cannot run it',
              { settings: { ...SETTINGS, ...UNABLE } },
            ],
            [
              'core-daemon cannot run it in a new chat',
              { settings: { status: 'missing', ...UNABLE } },
            ],
            ['core-daemon does not say', { settings: SETTINGS }],
            ['Copilot is not connected', { connected: false }],
            ['Copilot does not offer the model', { modelOffered: false }],
          ])('stays in the app when %s', async (_when, facts) => {
            await expect(needsApp(facts)).resolves.toMatchObject({
              needed: true,
            });
          });

          it("CAN-9909: refuses a message of a Bot set to AI Credits before it is saved, because Copilot can't use them", async () => {
            const aiCreditsRouting = {
              active: true,
              scope: 'persistent' as const,
              activatedAt: 1,
            };
            const refused = {
              name: 'MessageRefusedBeforeSaveError',
              message: expect.stringContaining(
                "Copilot can't use them",
              ) as string,
            };
            await expect(
              needsApp({
                settings: {
                  ...SETTINGS,
                  ...AVAILABLE,
                  stored: { aiCreditsRouting },
                },
              }),
            ).rejects.toMatchObject(refused);
            await expect(
              needsApp({
                settings: { status: 'missing', ...AVAILABLE },
                request: { aiCreditsRouting },
              }),
            ).rejects.toMatchObject(refused);
            await expect(
              needsApp({
                settings: {
                  ...SETTINGS,
                  ...AVAILABLE,
                  stored: {
                    aiCreditsRouting: { ...aiCreditsRouting, active: false },
                  },
                },
              }),
            ).resolves.toMatchObject({ needed: false });
          });

          it('CAN-9909: sends a Bot whose AI Credits period is over only to a core-daemon that also counts it as over', async () => {
            const aiCreditsRouting = {
              active: true,
              scope: 'session' as const,
              activatedAt: 1,
              resetsAt: 2,
            };
            for (const [readsCreditsPeriod, needed] of [
              [true, false],
              [undefined, true],
            ] as const) {
              await expect(
                needsApp({
                  settings: {
                    ...SETTINGS,
                    ...AVAILABLE,
                    readsCreditsPeriod,
                    stored: { aiCreditsRouting },
                  },
                }),
              ).resolves.toMatchObject({ needed });
              await expect(
                needsApp({
                  settings: {
                    status: 'missing',
                    ...AVAILABLE,
                    readsCreditsPeriod,
                  },
                  request: { aiCreditsRouting },
                }),
              ).resolves.toMatchObject({ needed });
            }
          });

          const OWN_SECRET = { ...NO_SECRETS, current: 'present' };
          const HIDING = {
            settings: { ...SETTINGS, ...AVAILABLE, hidesCopilotSecrets: true },
          };

          it.each<[string, object]>([
            ['any chat', { ...NO_SECRETS, allChats: 'present' }],
            ['its own chat', OWN_SECRET],
          ])(
            'CAN-9909: can leave the app while %s keeps a secret that core-daemon hides',
            async (_who, secrets) => {
              await expect(
                needsApp({ ...HIDING, secrets }),
              ).resolves.toMatchObject({ needed: false });
              await expect(
                needsApp({
                  settings: {
                    status: 'missing',
                    ...AVAILABLE,
                    hidesCopilotSecrets: true,
                  },
                  secrets,
                }),
              ).resolves.toMatchObject({ needed: false });
            },
          );

          it.each<[string, Parameters<typeof needsApp>[0]]>([
            [
              'any chat keeps a secret, which this core-daemon does not hide',
              { secrets: { ...NO_SECRETS, allChats: 'present' } },
            ],
            [
              'core-daemon cannot hide every saved secret now',
              { ...HIDING, secrets: OWN_SECRET, hides: false },
            ],
            [
              'nobody can say whether a chat keeps a secret',
              { ...HIDING, secrets: { ...NO_SECRETS, allChats: 'unknown' } },
            ],
            [
              'its chat owes it the earlier messages, which this core-daemon does not bring',
              {
                settings: {
                  ...SETTINGS,
                  ...AVAILABLE,
                  stored: { providerSwitchSeedPending: true },
                },
              },
            ],
          ])('CAN-9909: stays in the app when %s', async (_when, facts) => {
            await expect(needsApp(facts)).resolves.toMatchObject({
              needed: true,
            });
          });

          it.each<[string, object]>([
            [
              'a chat that owes it the earlier messages, once core-daemon brings them',
              {
                bringsCopilotHistory: true,
                stored: { providerSwitchSeedPending: true },
              },
            ],
            [
              'a forked chat, whose messages core-daemon always brought',
              {
                stored: {
                  forkedFrom: { chatId: 'source', atMessageId: 'm-1' },
                },
              },
            ],
          ])('CAN-9909: can leave the app in %s', async (_where, more) => {
            await expect(
              needsApp({ settings: { ...SETTINGS, ...AVAILABLE, ...more } }),
            ).resolves.toMatchObject({ needed: false });
          });

          const COPILOT: BotTurnSelection = {
            model: 'copilot:gpt-5',
            providerType: 'copilot',
            executionHarness: 'copilot',
          };
          const DELEGATED = {
            managedDelegationDeliveryId: 'delivery-1',
            agentSent: {
              sender: {
                kind: 'managed_delegate',
                delegationId: 'delegation-1',
              },
            },
            initiationSource: 'automation',
          };

          it.each<[string, Readonly<Record<string, unknown>>]>([
            ['a person', {}],
            ['a watcher', { watcherFired: { kind: 'ci' }, botModeOrigins: [] }],
            ["a delegate's report", DELEGATED],
            ['another agent', AGENT],
            ['a workflow', { initiationSource: 'automation' }],
            [
              'an automation',
              {
                automationDispatch: {
                  version: 1,
                  automationName: 'Morning report',
                  presentation: 'background',
                },
              },
            ],
          ])(
            'CAN-9909: goes to core-daemon with a message of %s only once core-daemon says it can run it',
            async (sender, fields) => {
              const placedWith = async (
                answer: object,
                sends = 1_000,
              ): Promise<BotTurnSelection | undefined> => {
                await needsApp({});
                return placed(COPILOT, {
                  sends,
                  stored: {
                    ...SETTINGS,
                    ...answer,
                  } as unknown as hostedSettings.HostedTurnSettings,
                  request: { ...fields },
                });
              };
              await expect(placedWith(AVAILABLE)).resolves.toEqual(COPILOT);
              expect(
                hostedSettings.readHostedTurnSettings,
              ).toHaveBeenCalledWith(expect.anything(), {
                checkCopilotTurn: true,
              });
              await expect(placedWith(UNABLE)).resolves.toBeUndefined();
              await expect(placedWith({})).resolves.toBeUndefined();
              await expect(placedWith(AVAILABLE, 12)).resolves.toEqual(
                sender === 'a person' ? COPILOT : undefined,
              );
            },
          );
        });

        it("asks nobody who pays for Ollama, and keeps the person's Claude plugins for it", async () => {
          await place(ollama('claude'), {});
          expect(daemonOwner.unservedTurnBilling).not.toHaveBeenCalled();
          expect(ownPlugins.ownPluginsNeedApp).toHaveBeenCalled();
        });

        it("does not count on the app's Claude key for Ollama", async () => {
          await place(ollama('claude'), {});
          expect(settingsVariables.variablesNeedApp).toHaveBeenLastCalledWith(
            expect.anything(),
            'claude',
            { ownKeyIsLent: false },
          );
        });
      });

      describe('a turn no person started', () => {
        const WATCHER = { watcherFired: { kind: 'ci' }, botModeOrigins: [] };
        const DELEGATE = {
          sender: {
            kind: 'managed_delegate',
            delegationId: 'delegation-1',
          },
        };

        it.each<[string, Readonly<Record<string, unknown>>]>([
          ['a watcher', WATCHER],
          [
            'a wake-up the Bot scheduled',
            { ...WATCHER, watcherFired: { kind: 'scheduled_wakeup' } },
          ],
          [
            "a delegate's report",
            {
              managedDelegationDeliveryId: 'delivery-1',
              agentSent: DELEGATE,
              initiationSource: 'automation',
            },
          ],
          ["another Bot's message", AGENT],
          ['a hand-off from a Bot', { initiationSource: 'app_advisor' }],
          ["a workflow's message", { initiationSource: 'automation' }],
          [
            'a message that names a Bot behind it',
            { botModeOrigins: [SENDER.botId] },
          ],
          ['a message whose Bots cannot be read', { botModeOrigins: 'floor' }],
          ["a teammate's Slack message", { userMessageId: 'ambient-1' }],
          ['an internal row', { internalRow: { kind: 'notice' } }],
        ])(
          'goes to core-daemon for a Bot on Claude, and for one on Codex if the service is new enough, when it is from %s',
          async (_sender, fields) => {
            await expect(
              placed(SELECTION, { request: { ...fields } }),
            ).resolves.toEqual(SELECTION);
            await expect(
              placed(codex, { request: { ...fields } }),
            ).resolves.toEqual(codex);
            await expect(
              placed(SELECTION, { sends: 12, request: { ...fields } }),
            ).resolves.toEqual(SELECTION);
            await expect(
              placed(codex, { sends: 12, request: { ...fields } }),
            ).resolves.toBeUndefined();
          },
        );

        it("goes to an older service too when it is a person's message to a Codex Bot", async () => {
          await expect(placed(codex, { sends: 12 })).resolves.toEqual(codex);
        });

        it.each(['daemon', 'unread'] as const)(
          'stays in the app when the service uses its own logins or they cannot be read (%s)',
          async (logins) => {
            const senders: readonly Readonly<Record<string, unknown>>[] = [
              WATCHER,
              { ...WATCHER, watcherFired: { kind: 'scheduled_wakeup' } },
              { agentSent: DELEGATE, initiationSource: 'automation' },
              { initiationSource: 'automation' },
              { botModeOrigins: [SENDER.botId] },
            ];
            for (const fields of senders)
              await expect(
                placed(SELECTION, { logins, request: { ...fields } }),
              ).resolves.toBeUndefined();
          },
        );

        const resumed = (
          messages: Record<string, object>,
          resumes: string | undefined = 'first',
          sends = 1_000,
        ): Promise<BotTurnSelection | undefined> => {
          jest
            .spyOn(committedChats, 'readCommittedChatTurns')
            .mockResolvedValue({
              tabsFile: { tabs: [{ id: 'chat' }] },
              launchAttempts: [],
            } as never);
          jest
            .spyOn(resumedMessages, 'savedMessage')
            .mockImplementation((_chat, id) =>
              Promise.resolve({
                ...(messages[id] && {
                  message: { id, role: 'user', ...messages[id] } as never,
                }),
                fromSchedule: id.startsWith('automation-'),
              }),
            );
          return placed(codex, {
            sends,
            request: {
              autoResume: {
                reason: 'usage_limit',
                ...(resumes && { resumesUserMessageId: resumes }),
              } as never,
            },
          });
        };
        const HUMAN = { userMessageSource: 'human' };
        const RESUME = (resumesUserMessageId: string): object => ({
          userMessageSource: 'auto_resume',
          autoResume: { resumesUserMessageId },
        });

        it("goes to core-daemon for a Codex Bot when it resumes a person's message, also through another resume", async () => {
          for (const sends of [12, 13]) {
            await expect(
              resumed({ first: HUMAN }, 'first', sends),
            ).resolves.toEqual(codex);
            await expect(
              resumed({ first: RESUME('older'), older: HUMAN }, 'first', sends),
            ).resolves.toEqual(codex);
          }
        });

        it.each<[string, Record<string, object>, string]>([
          [
            "a watcher's message",
            {
              first: {
                userMessageSource: 'watcher',
                watcherFired: { kind: 'ci' },
              },
            },
            'first',
          ],
          [
            "an agent's message, through another resume",
            {
              first: RESUME('older'),
              older: { userMessageSource: 'agent', agentSent: DELEGATE },
            },
            'first',
          ],
          ["a schedule's message", { 'automation-1': HUMAN }, 'automation-1'],
          ['a message that is gone', {}, 'first'],
          ['nobody can say what', { first: HUMAN }, ''],
        ])(
          'goes only to a new enough service for a Codex Bot when it resumes %s',
          async (_what, messages, resumes) => {
            await expect(
              resumed(messages, resumes, 12),
            ).resolves.toBeUndefined();
            await expect(resumed(messages, resumes, 13)).resolves.toEqual(
              codex,
            );
          },
        );

        it.each<[string, Readonly<Record<string, unknown>>]>([
          ['a watcher', WATCHER],
          [
            "a delegate's report",
            {
              managedDelegationDeliveryId: 'delivery-1',
              agentSent: DELEGATE,
              initiationSource: 'automation',
            },
          ],
          ["another Bot's message", AGENT],
          ['a hand-off from a Bot', { initiationSource: 'app_advisor' }],
          ["a workflow's message", { initiationSource: 'automation' }],
        ])(
          'CAN-9909: goes to core-daemon for a Codex Bot too when it is from %s',
          async (_sender, fields) => {
            await expect(
              placed(codex, { request: { ...fields } }),
            ).resolves.toEqual(codex);
          },
        );

        it("CAN-9909: goes to core-daemon for a Codex Bot when it resumes a watcher's message", async () => {
          await expect(
            resumed({
              first: {
                userMessageSource: 'watcher',
                watcherFired: { kind: 'ci' },
              },
            }),
          ).resolves.toEqual(codex);
        });

        it.each<[string, BotTurnSelection]>([
          ['Claude', SELECTION],
          ['Codex', codex],
        ])(
          "CAN-9909: goes to core-daemon for a Bot on %s when it is an automation's message",
          async (_agent, selection) => {
            await expect(
              placed(selection, {
                request: {
                  automationDispatch: {
                    version: 1,
                    automationName: 'Morning report',
                    presentation: 'background',
                  },
                },
              }),
            ).resolves.toEqual(selection);
          },
        );

        it.each([
          ['stays in the app', 'before', 13],
          ['goes to core-daemon', 'at', 14],
        ])(
          "CAN-9909: %s for an automation's message %s the send revision that checks the owner of a Bot's chat",
          async (goes, _when, sends) => {
            const automationDispatch = {
              version: 1,
              automationName: 'Morning report',
              presentation: 'background',
            } as const;
            await expect(
              placed(SELECTION, { sends, request: { automationDispatch } }),
            ).resolves.toEqual(
              goes === 'stays in the app' ? undefined : SELECTION,
            );
            await expect(placed(SELECTION, { sends })).resolves.toEqual(
              SELECTION,
            );
          },
        );
      });

      describe('the variables in Settings', () => {
        let openCode = '';
        beforeEach(async () => {
          openCode = await mkdtemp(join(tmpdir(), 'bot-variables-'));
          await mkdir(join(openCode, 'opencode'));
          jest
            .spyOn(configPaths, 'getEnhancedEnv')
            .mockReturnValue({ XDG_CONFIG_HOME: openCode });
        });
        afterEach(() => rm(openCode, { recursive: true, force: true }));
        const openCodeSettings = (text: string): Promise<void> =>
          writeFile(join(openCode, 'opencode', 'opencode.json'), text);

        const needsApp = async (
          names: readonly string[],
          { lends = true, project = 'app-advisor', agent = 'claude' } = {},
        ): Promise<boolean> => {
          jest.spyOn(configPaths, 'getEnhancedEnv').mockReturnValue({
            XDG_CONFIG_HOME: openCode,
            ...Object.fromEntries(names.map((key) => [key, 'set'])),
          });
          const data = createDefaultEnvironmentConfig('2026-12-27T00:00:00Z');
          jest
            .spyOn(environmentStore, 'readEnvironmentConfig')
            .mockResolvedValue({
              encryptionAvailable: true,
              data: {
                ...data,
                environments: data.environments.map((each) => ({
                  ...each,
                  variables:
                    each.defaultKind === 'agent'
                      ? names.map((key) => ({ key, value: 'set' }))
                      : [],
                })),
              },
            });
          jest
            .spyOn(daemonOwner, 'lendsClaudeCredential')
            .mockResolvedValue(lends);
          jest.spyOn(chatSession, 'openDaemonChatSession').mockResolvedValue({
            manifest: {
              schemaRevisions: new Map([['core.chat.message.send', 1_000]]),
            },
          } as never);
          return settingsVariables.variablesNeedApp(project, agent, {
            ownKeyIsLent: true,
          });
        };

        it('leave a Bot with core-daemon for the key, token, address and cloud account of Claude that the app lends', async () => {
          for (const name of [
            'ANTHROPIC_API_KEY',
            'ANTHROPIC_AUTH_TOKEN',
            'ANTHROPIC_BASE_URL',
            'ANTHROPIC_CUSTOM_HEADERS',
            'CLAUDE_CODE_OAUTH_TOKEN',
            'CLAUDE_CODE_USE_BEDROCK',
            'CLAUDE_CODE_USE_VERTEX',
          ])
            await expect(needsApp([name, 'OTHER'])).resolves.toBe(false);
        });

        it.each<[string, readonly string[], Parameters<typeof needsApp>[1]]>([
          [
            'a key the app cannot lend',
            ['ANTHROPIC_API_KEY'],
            { lends: false },
          ],
          ['Foundry', ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_FOUNDRY'], {}],
          [
            'a cloud account the app cannot lend',
            ['CLAUDE_CODE_USE_BEDROCK'],
            { lends: false },
          ],
          [
            'an address in lower case, which the app does not lend',
            ['ANTHROPIC_API_KEY', 'anthropic_base_url'],
            {},
          ],
          ['another home folder', ['HOME'], {}],
          ['another Claude folder', ['CLAUDE_CONFIG_DIR'], {}],
          [
            "another agent's turn",
            ['ANTHROPIC_API_KEY'],
            { agent: 'opencode' },
          ],
        ])('keep a Bot in the app for %s', async (_what, names, facts) => {
          await expect(needsApp(names, facts)).resolves.toBe(true);
        });

        it.each(['opencode', 'cursor'])(
          'CAN-9909: leave a Bot on %s with core-daemon for a variable that picks no sign-in, endpoint or folder',
          async (agent) => {
            await expect(needsApp(['PROJECT_API'], { agent })).resolves.toBe(
              false,
            );
          },
        );

        it.each([
          ['cursor', 'Path'],
          ['cursor', 'BASH_ENV'],
          ['cursor', 'LD_LIBRARY_PATH'],
          ['opencode', 'HOME'],
          ['opencode', 'OPENAI_BASE_URL'],
          ['opencode', 'NODE_OPTIONS'],
        ])(
          'CAN-9909: keep a Bot on %s in the app for %s, which core-daemon would leave out',
          async (agent, name) => {
            await expect(
              needsApp(['PROJECT_API', name], { agent }),
            ).resolves.toBe(true);
          },
        );

        it("CAN-9909: keep an OpenCode Bot in the app for a name that OpenCode's own settings use, and while those can't be read", async () => {
          const agent = { agent: 'opencode' };
          await openCodeSettings(
            JSON.stringify({
              provider: {
                mine: { options: { apiKey: '{env:MY_MODEL_KEY}' } },
              },
            }),
          );
          await expect(needsApp(['MY_MODEL_KEY'], agent)).resolves.toBe(true);
          await expect(needsApp(['PROJECT_API'], agent)).resolves.toBe(false);
          await openCodeSettings('{');
          await expect(needsApp(['PROJECT_API'], agent)).resolves.toBe(true);
        });

        it('do not bring a Bot whose key the app lends to a service with its own logins', async () => {
          await expect(needsApp(['ANTHROPIC_API_KEY'])).resolves.toBe(false);
          await expect(
            placed(SELECTION, { needsVariables: false, logins: 'daemon' }),
          ).resolves.toBeUndefined();
          expect(settingsVariables.variablesNeedApp).not.toHaveBeenCalled();
          expect(daemonOwner.unservedTurnBilling).not.toHaveBeenCalled();
        });

        it('are asked about with the key the app lends to a Bot', async () => {
          await placed(SELECTION);
          expect(settingsVariables.variablesNeedApp).toHaveBeenCalledWith(
            'app-advisor',
            'claude',
            { ownKeyIsLent: true },
          );
        });
      });

      describe("the person's own Claude Code plugins", () => {
        const ID = 'tidy@market';
        let folder = '';
        const put = async (name: string, content: unknown): Promise<void> => {
          const file = join(folder, name);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(
            file,
            typeof content === 'string' ? content : JSON.stringify(content),
          );
        };
        const checkHere: typeof pluginCheck.readClaudePluginsLeftOut = ({
          folder: cwd,
          configDir,
          ...rules
        }) => Promise.resolve(claudePluginsLeftOut(cwd, configDir, rules));
        const needsApp = async (
          files: Record<string, unknown>,
          { modsChecked = true, movedTo = '', check = checkHere } = {},
        ): Promise<boolean> => {
          for (const [name, content] of Object.entries({
            'settings.json': { enabledPlugins: { [ID]: true } },
            'tidy/.claude-plugin/plugin.json': { name: 'tidy' },
            'plugins/installed_plugins.json': {
              version: 2,
              plugins: {
                [ID]: [{ scope: 'user', installPath: join(folder, 'tidy') }],
              },
            },
            'plugins/known_marketplaces.json': {
              market: {
                source: { source: 'github', repo: 'a/b' },
                installLocation: join(folder, 'market'),
              },
            },
            'market/.claude-plugin/marketplace.json': {
              name: 'market',
              plugins: [{ name: 'tidy', source: './tidy' }],
            },
            ...files,
          }))
            await put(name, content);
          jest
            .spyOn(configPaths, 'getEnhancedEnv')
            .mockReturnValue({ CLAUDE_CONFIG_DIR: movedTo });
          jest
            .spyOn(pluginCheck, 'readClaudePluginsLeftOut')
            .mockImplementation(check);
          jest
            .spyOn(preferences, 'readPreferencesFile')
            .mockResolvedValue(preferences.DEFAULT_PREFERENCES);
          jest
            .spyOn(modAdmission, 'resolveClaudeModConfigDirectory')
            .mockReturnValue(folder);
          jest
            .spyOn(modAdmission, 'resolveClaudeModAdmissionContext')
            .mockResolvedValue(
              modsChecked
                ? {
                    enabled: true,
                    authority: 'ok',
                    admissions: [],
                    modsDisabled: false,
                    ambientPlugins: [
                      { pluginId: ID, installPath: join(folder, 'tidy') },
                    ],
                  }
                : undefined,
            );
          return ownPlugins.ownPluginsNeedApp(
            'app-advisor',
            join(folder, 'bot'),
          );
        };
        beforeEach(async () => {
          folder = await mkdtemp(join(tmpdir(), 'own-plugins-'));
          await mkdir(join(folder, 'bot'));
        });
        afterEach(() => rm(folder, { recursive: true, force: true }));

        it.each<[string, Record<string, unknown>]>([
          [
            'one with MCP servers from a marketplace the person never added',
            { 'tidy/.mcp.json': { mcpServers: { a: { command: 'run' } } } },
          ],
          [
            'one while the install list cannot be read',
            { 'plugins/installed_plugins.json': '{' },
          ],
        ])('keep a Bot in the app: %s', async (_which, files) => {
          await expect(needsApp(files)).resolves.toBe(true);
        });

        it('CAN-9909: keep no Bot in the app: one whose MCP servers core-daemon starts itself', async () => {
          await expect(
            needsApp({
              'settings.json': {
                enabledPlugins: { [ID]: true },
                extraKnownMarketplaces: {
                  market: { source: { source: 'github', repo: 'a/b' } },
                },
              },
              'tidy/.mcp.json': { mcpServers: { a: { command: 'run' } } },
            }),
          ).resolves.toBe(false);
        });

        const MOD = {
          'tidy/hooks/hooks.json': { modules: ['./mod.js'] },
          'tidy/hooks/mod.js': 'export default {};',
        };

        it.each<[string, Record<string, unknown>]>([
          [
            'one that is turned off',
            { 'settings.json': { enabledPlugins: { [ID]: false } } },
          ],
          ['one no settings name', { 'settings.json': {} }],
          [
            'one that is not installed',
            { 'plugins/installed_plugins.json': { version: 2, plugins: {} } },
          ],
          [
            'one with an install record whose copy is gone, which the app loads no more than core-daemon',
            {
              'plugins/installed_plugins.json': {
                version: 2,
                plugins: {
                  [ID]: [{ scope: 'user', installPath: '/gone/tidy' }],
                },
              },
            },
          ],
          ['a Mod the app refuses too', MOD],
          ['one with ordinary parts', {}],
        ])('keep no Bot in the app: %s', async (_which, files) => {
          await expect(needsApp(files)).resolves.toBe(false);
        });

        it("CAN-9909: are checked in the app's Claude folder once core-daemon follows it", async () => {
          jest
            .spyOn(daemonOwner, 'claudeFolderOf')
            .mockResolvedValue({ path: folder, followed: true });
          await expect(needsApp({}, { movedTo: folder })).resolves.toBe(false);
          await expect(
            needsApp(
              { 'plugins/installed_plugins.json': '{' },
              { movedTo: folder },
            ),
          ).resolves.toBe(true);
        });

        it("keep a Bot in the app when core-daemon doesn't follow the app's Claude folder", async () => {
          jest
            .spyOn(daemonOwner, 'claudeFolderOf')
            .mockResolvedValue({ followed: false });
          await expect(needsApp({}, { movedTo: folder })).resolves.toBe(true);
          await expect(
            needsApp({ 'settings.json': {} }, { movedTo: folder }),
          ).resolves.toBe(false);
        });

        it('CAN-9909: leave a Bot to core-daemon when the check in its own thread refuses a settings file', async () => {
          const outfile = join(folder, 'claude-plugin-check-worker.cjs');
          buildSync({
            entryPoints: [
              join(
                __dirname,
                '../../canopy-runtime/claude-plugin-check-worker.ts',
              ),
            ],
            outfile,
            bundle: true,
            platform: 'node',
            format: 'cjs',
            logLevel: 'silent',
          });
          const workerThreads = jest.requireActual<typeof WorkerThreads>(
            'node:worker_threads',
          );
          const { Worker } = workerThreads;
          const started = jest
            .spyOn(workerThreads, 'Worker')
            .mockImplementation(
              (_file, options) => new Worker(outfile, options),
            );
          const check = pluginCheck.readClaudePluginsLeftOut;
          await expect(needsApp({}, { check })).resolves.toBe(false);
          await expect(
            needsApp(
              { 'remote-settings.json': ' '.repeat(8 * 1024 * 1024 + 1) },
              { check },
            ),
          ).resolves.toBe(false);
          expect(started).toHaveBeenCalledTimes(2);
        }, 60_000);

        it('keep a Bot in the app for a Mod that the app loads unchecked', async () => {
          await expect(needsApp(MOD, { modsChecked: false })).resolves.toBe(
            true,
          );
        });
      });

      it('asks nothing about plugins for a Bot that stays in the app anyway', async () => {
        const asked = jest.spyOn(ownPlugins, 'ownPluginsNeedApp');
        await placed({ ...codex, executionHarness: 'copilot' });
        expect(asked).not.toHaveBeenCalled();
      });
    });

    describe.each(['Claude', 'Codex'] as const)(
      "CAN-9909: who pays once the app's own %s session has started for a chat",
      (agent) => {
        const BOT_CHAT = { projectId: 'app-advisor', model: SELECTION.model };
        const PROJECT_CHAT = { projectId: 'ws-1', model: SELECTION.model };
        const REFUSED =
          CHAT_CREDITS_REFUSAL_MESSAGES.billing_organization_refused;
        type Credits = Awaited<
          ReturnType<typeof creditsRouting.getAiCreditsRoutingContext>
        >;
        let host: {
          port: {
            resolveSessionAiCreditsAttribution(
              session: never,
            ): Promise<unknown>;
          };
          routing: typeof creditsRouting;
          owners: typeof workOwners;
          models: typeof gatewayModels;
        };

        const loadHostWithoutStandInsOfEarlierSuites =
          async (): Promise<void> => {
            for (const path of [
              '../../agents/ai-credits-routing',
              '../../agents/work-owner',
              '../../services/chat-authorization-facts',
              '@canopy/execution-engine/lib/gateway-model-availability',
            ])
              forgetDoMock(jest, path);
            await jest.isolateModulesAsync(async () => {
              host = {
                routing: await import('../../agents/ai-credits-routing'),
                owners: await import('../../agents/work-owner'),
                models:
                  await import('@canopy/execution-engine/lib/gateway-model-availability'),
                port:
                  agent === 'Claude'
                    ? (
                        await import('../../agent-host-adapters/desktop-claude-session-host')
                      ).createDesktopClaudeSessionHostPort().billing
                    : (
                        await import('../../agent-host-adapters/desktop-codex-provider-host')
                      ).createDesktopCodexProviderHostPort().aiCredits,
              };
            });
          };
        beforeAll(loadHostWithoutStandInsOfEarlierSuites, 60_000);

        const starts = async (
          chat: typeof BOT_CHAT,
          owner: string | Error | undefined,
          credits: { readonly creditsEligible: boolean } | null,
        ): Promise<{ readonly paid: unknown; readonly asked: number }> => {
          const sharedModuleReadAfterIsolatedLoad = authorizationFacts;
          jest
            .spyOn(
              sharedModuleReadAfterIsolatedLoad,
              'readChatAuthorizationFacts',
            )
            .mockImplementation(() =>
              owner instanceof Error
                ? Promise.reject(owner)
                : Promise.resolve({ executionContext: owner }),
            );
          jest
            .spyOn(host.routing, 'resolveSessionAiCreditsAttribution')
            .mockImplementation(async (session) => {
              const workOwner =
                await host.owners.resolveSessionWorkOwner(session);
              return { ...(workOwner && { workOwner }) };
            });
          const read = jest
            .spyOn(host.routing, 'getAiCreditsRoutingContext')
            .mockResolvedValue(credits as Credits);
          const session = {
            ...chat,
            worktreeId: 'home',
            chatId: `session-${agent}`,
          };
          if (chat === BOT_CHAT) host.owners.captureSessionWorkOwner(session);
          const paid = await host.port.resolveSessionAiCreditsAttribution(
            session as never,
          );
          return { paid, asked: read.mock.calls.length };
        };
        const OWNER = {
          workOwner: { kind: 'organization', organizationId: ORGANIZATION_ID },
        };

        it.each([
          ['ran out', { creditsEligible: false }],
          ['cannot be read', null],
        ])(
          "refuses an organization's Bot chat whose credits %s, instead of going on with the person's sign-in",
          async (_what, credits) => {
            await expect(
              starts(BOT_CHAT, ORGANIZATION, credits),
            ).rejects.toThrow(REFUSED);
          },
        );

        it("goes on with an organization's Bot chat on its credits, or on its gateway without them", async () => {
          await expect(
            starts(BOT_CHAT, ORGANIZATION, { creditsEligible: true }),
          ).resolves.toEqual({ paid: OWNER, asked: 1 });
          jest
            .spyOn(host.models, 'resolveGatewayModelEntry')
            .mockReturnValue({ origin: 'org-gateway' } as never);
          await expect(
            starts(BOT_CHAT, ORGANIZATION, null),
          ).resolves.toMatchObject({ paid: OWNER });
        });

        it("refuses a Bot chat whose owner cannot be read, instead of leaving out the organization's name", async () => {
          await expect(
            starts(BOT_CHAT, new Error('Unread.'), { creditsEligible: true }),
          ).rejects.toThrow(BOT_OWNER_UNREAD_MESSAGE);
        });

        it('changes nothing for a personal Bot chat or a project chat', async () => {
          await expect(starts(BOT_CHAT, 'personal', null)).resolves.toEqual({
            paid: { workOwner: { kind: 'personal' } },
            asked: 0,
          });
          await expect(
            starts(PROJECT_CHAT, new Error('Unread.'), null),
          ).resolves.toEqual({ paid: {}, asked: 0 });
        });
      },
    );

    it("sends a person's message with the turn's own agent, and nothing core-daemon can't take", async () => {
      let given: ChatSendMessageRequest | undefined;
      await expect(
        send({}, async (request, deps) => {
          given = request;
          await save(deps);
          return { disposition: 'dispatched' };
        }),
      ).resolves.toBe('dispatched');
      expect(given).toEqual({
        projectId: 'app-advisor',
        worktreeId: 'work',
        chatId: 'chat',
        userMessageId: 'message-1',
        text: 'Hello',
        approvalMode: 'auto',
        ...SELECTION,
      });
      expect(steps).toEqual(['checked', 'saved']);
    });

    it.each([
      [
        'a watcher',
        'watcher-delivery',
        { watcherFired: { kind: 'ci' }, botModeOrigins: [] },
      ],
      [
        'a resumed turn',
        'usage-resume',
        { resumesInterruptedTurn: true, initiationSource: 'automation' },
      ],
    ] as const)(
      'keeps the facts of %s and sends as that feature',
      async (_name, feature, facts) => {
        await send(
          facts,
          (request, deps) => {
            expect(request).toMatchObject(facts);
            expect(deps.trustedHostSend).toEqual({
              feature,
              initiator: 'local',
            });
            expect(deps.caller()?.clientInstanceId).toBe(
              `desktop-main:${feature}`,
            );
            return Promise.resolve({ disposition: 'dispatched' });
          },
          { feature },
        );
      },
    );

    it("keeps an agent's proven sender beside the message", async () => {
      await send(
        AGENT as unknown as Partial<ChatSendMessageRequest>,
        async (request, deps) => {
          expect(request).not.toHaveProperty('agentSent');
          await save(deps);
          return { disposition: 'dispatched' };
        },
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.chat.message.send',
        expect.objectContaining({
          agentSend: {
            version: 1,
            agentSent: AGENT.agentSent,
            provenance: AGENT.agentSenderProvenance,
            hiddenContext: AGENT.hiddenContext,
          },
        }),
      );
    });

    it("CAN-9909: keeps an automation's start notice and plugin picks beside its message, and none of its grants", async () => {
      const PICKS = { collectionIds: ['own'], skillRefs: [], pluginRefs: [] };
      let params: unknown;
      instruction.mockImplementation((_operation: unknown, sent: unknown) => {
        params = sent;
        return Promise.resolve(SAVED);
      });
      await send(
        {
          ...AGENT,
          automationDispatch: {
            version: 1,
            automationName: 'Morning report',
            presentation: 'background',
            executionContext: 'personal',
            scheduleId: 'schedule-1',
            packageOverlay: { packageDigest: 'digest-1', resources: [] },
            sharedConnectionWrites: { linear: ['create_issue'] },
            artifactRepublishAutomationId: 'schedule-1',
          },
          turnOverride: { version: 1, pluginSelections: PICKS },
        } as unknown as Partial<ChatSendMessageRequest>,
        async (_request, deps) => {
          await save(deps);
          return { disposition: 'dispatched' };
        },
      );
      expect(Reflect.get(Object(params), 'agentSend')).toHaveProperty(
        'automationDispatch',
        {
          version: 1,
          automationName: 'Morning report',
          presentation: 'background',
          executionContext: 'personal',
          scheduleId: 'schedule-1',
          pluginSelections: PICKS,
        },
      );
    });

    it('saves nothing for a sender that is gone, and starts nothing once it left', async () => {
      await expect(
        send({}, async (_request, deps) => {
          current = false;
          await save(deps);
          return { disposition: 'dispatched' };
        }),
      ).rejects.toThrow('The sender is gone.');
      expect(instruction).not.toHaveBeenCalled();
      current = true;
      await send({}, async (_request, deps) => {
        await save(deps);
        expect(deps.stillAllowed?.()).toBe(true);
        current = false;
        expect(deps.stillAllowed?.()).toBe(false);
        return { disposition: 'dispatched' };
      });
    });

    it('shows a refusal, and never runs the turn in the app', async () => {
      const refused = new CanopyOperationError({
        kind: 'unavailable',
        message: 'The background service is down.',
        retry: { kind: 'never' },
      });
      await expect(send({}, () => Promise.reject(refused))).rejects.toBe(
        refused,
      );
      await expect(send({}, () => Promise.resolve(undefined))).rejects.toThrow(
        'cannot take this message',
      );
    });

    describe('from a paired device', () => {
      const BRIDGE = {
        controllerDeviceId: 'phone',
        bridgeId: 7,
        ownerInstance: '00000000-0000-4000-8000-000000000007',
      };
      const sendFromPhone = (
        route: Route,
        fields: Partial<ChatSendMessageRequest> = {},
        checks: Partial<DaemonBotTurnChecks> = {},
      ): ReturnType<typeof send> =>
        send({ remoteInput: true, ...fields }, route, {
          remoteBridge: BRIDGE,
          ...checks,
        });
      const refusal = (
        kind: 'capability_unavailable' | 'failed_precondition',
        message: string,
      ): CanopyOperationError =>
        new CanopyOperationError({
          kind,
          ...(kind === 'failed_precondition' && {
            code: 'core.chat.turn.launch.refused',
          }),
          message,
          details: { reason: 'pairing_revoked' },
          retry: { kind: 'never' },
        });

      it('names the device beside the message, and only ever opens a turn', async () => {
        await expect(
          sendFromPhone(
            async (request, deps) => {
              expect(request).not.toHaveProperty('sendWhileRunning');
              expect(request).not.toHaveProperty('steerTurnId');
              expect(deps.caller()?.clientInstanceId).toBe('desktop-main-chat');
              await save(deps);
              return { disposition: 'dispatched' };
            },
            { sendWhileRunning: 'steer', steerTurnId: 'message-0' },
          ),
        ).resolves.toBe('dispatched');
        expect(instruction).toHaveBeenCalledWith(
          'core.chat.message.send',
          expect.objectContaining({ remoteBridge: BRIDGE }),
        );
      });

      it("shows core-daemon's reason, before the save and after it", async () => {
        instruction.mockRejectedValueOnce(
          refusal('capability_unavailable', 'This Bot is still working.'),
        );
        await expect(
          sendFromPhone(async (_request, deps) => {
            await save(deps);
            return { disposition: 'dispatched' };
          }),
        ).rejects.toMatchObject({
          name: 'BotDeviceSendRefusedError',
          message: 'This Bot is still working.',
          saved: false,
        });
        await expect(
          sendFromPhone(async (_request, deps) => {
            await save(deps);
            throw refusal('failed_precondition', 'No access.');
          }),
        ).rejects.toMatchObject({ message: 'No access.', saved: true });
      });

      it('says that the device lost access when that stopped its turn', async () => {
        await expect(
          sendFromPhone(async (_request, deps) => {
            await save(deps);
            current = false;
            expect(deps.stillAllowed?.()).toBe(false);
            throw refusal('failed_precondition', 'The turn did not start.');
          }),
        ).rejects.toMatchObject({ message: DEVICE_ACCESS_LOST, saved: true });
      });

      it('refuses a device that names another sender', async () => {
        await expect(
          sendFromPhone(
            () => Promise.resolve({ disposition: 'dispatched' }),
            AGENT as unknown as Partial<ChatSendMessageRequest>,
          ),
        ).rejects.toThrow('cannot take this message');
        expect(instruction).not.toHaveBeenCalled();
      });
    });
  });
}
