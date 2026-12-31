import { join } from 'node:path';
import type * as DaemonMainHosted from '../../../../../core-daemon/src/chat-turn-main-hosted';
import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { CORE_CHAT_HOSTED_TURN_SETTING_FIELDS } from '@canopy/protocol/canopy-core';
import type { AppSender, AppSendMainReason } from '../../lib/app-sender-gaps';
import type { ChatSendRouteFacts } from '../chat-send-route-facts';
import { endMock } from './end-mock';

const ORG = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
const TEAM = `team-sonnet@${ORG}`;
const SONNET = 'claude-sonnet-4-6';
const CODEX = 'gpt-5.5';
const MESSAGE: ChatSendMessageRequest = {
  projectId: 'project-1',
  worktreeId: '11111111-1111-4111-8111-111111111111',
  chatId: 'chat-1',
  userMessageId: 'message-1',
  text: 'Continue the review',
  providerType: 'claude',
  model: SONNET,
  deferredToolsAllowed: true,
};

export function registerInstalledServiceLoginSuite(): void {
  describe('CAN-9907 installed service logins', () => {
    const open = jest.fn();
    const warn = jest.fn();
    const capabilities = jest.fn();
    const native = jest.fn();
    const ownKey = jest.fn();
    const gateway = jest.fn();
    const daemonBilling = jest.fn();
    let tab: PersistedChatTab;
    let coworkTurnHost: 'worker' | 'main';
    let appTurns: DaemonMainHosted.DaemonChatMainHosted | undefined;
    const mocks: Record<string, () => object> = {
      '../../../../../core-daemon/src/chat-turn-main-hosted': () => {
        const hosted = jest.requireActual<typeof DaemonMainHosted>(
          '../../../../../core-daemon/src/chat-turn-main-hosted',
        );
        const create: typeof hosted.createDaemonChatMainHosted = (options) =>
          (appTurns = hosted.createDaemonChatMainHosted({
            ...options,
            offersServed: false,
          }));
        return { ...hosted, createDaemonChatMainHosted: create };
      },
      '../daemon-chat-session': () => ({
        ...jest.requireActual<object>('../daemon-chat-session'),
        openDaemonChatSession: open,
      }),
      '../../lib/main-process-logging': () => ({
        ...jest.requireActual<object>('../../lib/main-process-logging'),
        logMainProcessWarn: warn,
      }),
      '../../services/chat-state-construction-gate': () => ({
        ...jest.requireActual<object>(
          '../../services/chat-state-construction-gate',
        ),
        isChatStateConstructionAdmitted: () => false,
      }),
      '../daemon-chat-hosted-turn-settings': () => ({
        ...jest.requireActual<object>('../daemon-chat-hosted-turn-settings'),
        readHostedTurnSettings: () =>
          Promise.resolve({
            status: 'read',
            stored: tab,
            answered: CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
            unreadable: [],
            coworkTurnHost,
          }),
      }),
      '../../lib/chat-tabs-reader': () => ({
        ...jest.requireActual<object>('../../lib/chat-tabs-reader'),
        readChatTabsFile: () => Promise.resolve({ tabs: [tab] }),
      }),
      '../../services/session-chat-scope-reads': () => ({
        ...jest.requireActual<object>(
          '../../services/session-chat-scope-reads',
        ),
        readSessionChatScope: () =>
          Promise.resolve({ tabsFile: { tabs: [tab] } }),
      }),
      '../daemon-turn-capabilities': () => ({
        ...jest.requireActual<object>('../daemon-turn-capabilities'),
        capabilitiesForDaemonTurn: capabilities,
      }),
      '../electron-daemon-owner': () => ({
        ...jest.requireActual<object>('../electron-daemon-owner'),
        unservedTurnBilling: daemonBilling,
      }),
      '../settings-agent-variables': () => ({
        ...jest.requireActual<object>('../settings-agent-variables'),
        variablesNeedApp: () => Promise.resolve(false),
      }),
      '../../plugins/global-plugin-overlay': () => ({
        ...jest.requireActual<object>('../../plugins/global-plugin-overlay'),
        resolveEffectiveChatPluginSelections: () => Promise.resolve({}),
      }),
      '@canopy/core-runtime/node/agent/secrets': () => ({
        ...jest.requireActual<object>(
          '@canopy/core-runtime/node/agent/secrets',
        ),
        readChatSecretPresence: () =>
          Promise.resolve({
            current: 'absent',
            allChats: 'absent',
            files: 'absent',
            ambient: 'absent',
          }),
      }),
      '../../auth/provider-auth-state': () => ({
        ...jest.requireActual<object>('../../auth/provider-auth-state'),
        isProviderNativelyAuthenticatedForRouting: native,
        peekProviderNativeAuthAvailability: () => ({
          claude: nativeResult,
          codex: nativeResult,
        }),
      }),
      '../../agents/user-supplied-credential': () => ({
        ...jest.requireActual<object>('../../agents/user-supplied-credential'),
        hasUserSuppliedProviderCredential: ownKey,
      }),
      '../model-gateway-custody-callers': () => ({
        ...jest.requireActual<object>('../model-gateway-custody-callers'),
        hasUsableModelGatewayCredentialInCustody: gateway,
      }),
    };
    let nativeResult = true;
    const connect = (agentCustody: string): void => {
      open.mockResolvedValue({ runtime: { agentCustody }, manifest: {} });
    };
    beforeAll(async () => {
      jest.resetModules();
      for (const [path, make] of Object.entries(mocks)) jest.doMock(path, make);
      const catalog = await import('@canopy/execution-engine/model-catalog');
      catalog.initClaudeModels([{ id: SONNET, label: 'Sonnet' }]);
      catalog.initCodexModels([{ id: CODEX, label: 'Codex' }]);
      const model = {
        recommendedHarness: 'claude' as const,
        contextWindow: 200_000,
        supportsPromptCaching: true,
        supportedThinkingLevels: [],
        toolSchemaProfile: 'standard' as const,
      };
      catalog.initAiGatewayModels(
        [{ ...model, id: TEAM, label: 'Team' }],
        [
          {
            ...model,
            modelId: TEAM,
            gatewayId: 'team/sonnet',
            family: 'custom',
            origin: 'org-gateway',
            organizationId: ORG,
            gatewayOnly: true,
            baseUrl: 'https://gateway.example.test',
          },
        ],
      );
    });
    afterAll(() => {
      for (const path of Object.keys(mocks)) endMock(path);
      jest.resetModules();
    });
    beforeEach(() => {
      tab = {
        id: MESSAGE.chatId,
        title: 'Review',
        messages: [],
        createdAt: '2026-12-26T00:00:00.000Z',
        providerType: 'claude',
        executionHarness: 'claude',
        model: SONNET,
      };
      coworkTurnHost = 'main';
      open.mockReset();
      connect('daemon');
      warn.mockReset();
      capabilities
        .mockReset()
        .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
      daemonBilling.mockReset().mockResolvedValue(undefined);
      nativeResult = true;
      native
        .mockReset()
        .mockImplementation(() => Promise.resolve(nativeResult));
      ownKey.mockReset().mockReturnValue(false);
      gateway.mockReset().mockResolvedValue(false);
    });

    const pick = async (
      send: ChatSendMessageRequest,
      sender?: AppSender,
    ): Promise<{
      routed: ChatSendMessageRequest & ChatSendRouteFacts;
      host: 'in_process' | 'daemon';
      reason: AppSendMainReason | undefined;
    }> => {
      const { withStoredSendSettings } =
        await import('../../lib/stored-send-settings');
      const { routeNoteOf } = await import('../../lib/chat-send-refusals');
      const { resolveChatSendRoute } =
        await import('../daemon-chat-messaging-route');
      const routed = await withStoredSendSettings<
        ChatSendMessageRequest & ChatSendRouteFacts
      >(send, { sender });
      return {
        routed,
        host: resolveChatSendRoute({
          route: () => 'daemon',
          platform: () => 'linux',
        })(routed),
        reason: routeNoteOf(routed)?.picked?.keptBy,
      };
    };
    const kept = { host: 'in_process', reason: 'service_uses_own_login' };

    it.each([
      ['organization', 'claude', SONNET],
      ['API key', 'claude', SONNET],
      ['organization gateway', 'claude', TEAM],
      ['Codex', 'codex', CODEX],
      ['Claude subscription', 'claude', SONNET],
    ] as const)(
      'admits a typed %s chat with the app login',
      async (login, provider, model) => {
        const { checkMainHostedSend } =
          await import('../../services/main-hosted-send-checks');
        const { resolveSendBillingRefusal } =
          await import('../../lib/send-billing-refusal');
        const organization = login.startsWith('organization');
        tab = {
          ...tab,
          providerType: provider,
          executionHarness: provider,
          model,
          executionContext: organization ? `org:${ORG}` : 'personal',
        };
        nativeResult = login !== 'API key' && model !== TEAM;
        ownKey.mockReturnValue(login === 'API key');
        gateway.mockResolvedValue(model === TEAM);
        const result = await pick({
          ...MESSAGE,
          providerType: provider,
          model,
        });
        expect(result).toMatchObject(kept);
        const admitted = await checkMainHostedSend(result.routed);
        expect(admitted).toMatchObject({
          providerType: provider,
          model,
          text: MESSAGE.text,
        });
        await expect(
          resolveSendBillingRefusal({
            concreteModel: admitted.model,
            credentialScope: {
              workspaceId: admitted.projectId,
              workOwner: organization
                ? { kind: 'organization', organizationId: ORG }
                : { kind: 'personal' },
            },
          }),
        ).resolves.toBeNull();
        if (model === TEAM)
          expect(gateway).toHaveBeenCalledWith(ORG, undefined, undefined);
        else if (login === 'API key')
          expect(ownKey).toHaveBeenCalledWith(provider, MESSAGE.projectId);
        else
          expect(native).toHaveBeenCalledWith(provider, 'default-model-lane');
        expect(daemonBilling).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['Codex', 'codex', CODEX],
      ['Claude', 'claude', SONNET],
    ] as const)(
      'sends a %s chat to an installed service that asks the app, as to a service the app started',
      async (_name, provider, model) => {
        tab = {
          ...tab,
          providerType: provider,
          executionHarness: provider,
          model,
        };
        const press = { ...MESSAGE, providerType: provider, model };
        const picks = [];
        for (const custody of ['desktop', 'shared']) {
          connect(custody);
          const { host, reason } = await pick(press);
          picks.push({ host, reason });
        }
        expect(picks[1]).toEqual(picks[0]);
        expect(picks[1]?.reason).not.toBe('service_uses_own_login');
        expect(picks[1]?.reason).not.toBe('service_kind_unread');
      },
    );

    it('starts no workflow step on a service that runs steps on its own login', async () => {
      const { daemonAnswersForItself, daemonRunsStepsForItself } =
        await import('../daemon-agent-custody');
      const checks = ['desktop', 'shared', 'daemon'].map((agentCustody) => {
        const client = { runtime: { agentCustody } };
        return [
          daemonAnswersForItself(client),
          daemonRunsStepsForItself(client),
        ];
      });
      expect(checks).toEqual([
        [false, false],
        [false, true],
        [true, true],
      ]);
    });

    it('logs once why it could not learn which logins the service uses, and again when the reason changes', async () => {
      const { CanopyOperationError } =
        await import('@canopy/core-runtime/runtime/errors');
      const { keptByServiceLogins } = await import('../daemon-login-kind');
      const ask = (): Promise<unknown> =>
        keptByServiceLogins(() => Promise.resolve(undefined));
      const fail = (kind: 'unavailable' | 'permission_denied'): void => {
        open.mockRejectedValue(
          new CanopyOperationError({
            kind,
            message: 'person@example.com sk-ant-secret',
            retry: { kind: 'never' },
          }),
        );
      };
      connect('desktop');
      await ask();
      warn.mockReset();
      fail('unavailable');
      await expect(ask()).resolves.toBe('service_kind_unread');
      await ask();
      fail('permission_denied');
      await ask();
      connect('elsewhere');
      await expect(ask()).resolves.toBe('service_kind_unread');
      connect('desktop');
      await expect(ask()).resolves.toBeUndefined();
      fail('unavailable');
      await ask();
      const what =
        "[chat] Couldn't learn whose logins core-daemon uses, so the app keeps the chat";
      expect(warn.mock.calls).toEqual([
        [what, { reason: 'unavailable' }],
        [what, { reason: 'permission_denied' }],
        [what, { reason: 'unknown_login_kind' }],
        [what, { reason: 'unavailable' }],
      ]);
    });

    it('keeps a queued press for the app, with its message id and text', async () => {
      const { followUpRefusal } = await import('../../lib/chat-send-refusals');
      const result = await pick({
        ...MESSAGE,
        sendWhileRunning: 'queue',
        deferredToolsAllowed: false,
      });
      expect(result).toMatchObject(kept);
      expect(followUpRefusal(result.routed)).toBeUndefined();
      expect(result.routed).toMatchObject({
        userMessageId: MESSAGE.userMessageId,
        text: MESSAGE.text,
        sendWhileRunning: 'queue',
      });
    });

    it.each([
      ['automatic_retry', undefined],
      ['pinned_resume', 'usage_limit'],
      ['usage_resume', 'usage_limit'],
      ['restart_resume', 'app_shutdown'],
      ['sign_in_resume', 'authentication'],
      ['tool_sign_in_resume', 'auth_recovery'],
      ['watcher', undefined],
      ['split_chat', undefined],
      ['agent_message', undefined],
      ['merge_or_ci_chat', undefined],
    ] as const)(
      'keeps %s on the app side of dispatch',
      async (sender, reason) => {
        const { appSendKeptBy, storedRouteFacts } =
          await import('../../lib/stored-send-settings');
        const { appSenderOf } = await import('../../lib/app-sender-gaps');
        const { asOwnRetry, asOwnUsageResume } =
          await import('../own-usage-resume');
        const { isMainHostedForwardRoute } =
          await import('../daemon-chat-provider-event-route');
        const send: ChatSendMessageRequest = {
          ...MESSAGE,
          initiationSource: 'automation',
          botModeOrigins: [],
        };
        if (reason) {
          send.resumesInterruptedTurn = true;
          send.autoResume = { reason, resendsUserMessage: false };
          asOwnUsageResume(send, 'me@example.com');
          expect(
            appSenderOf(send, 'usage-resume', {
              pinned: sender === 'pinned_resume',
            }),
          ).toBe(sender);
        } else if (sender === 'automatic_retry') {
          asOwnRetry(send, 'me@example.com');
          expect(appSenderOf(send, undefined, { startNowOnly: true })).toBe(
            sender,
          );
        }
        await expect(appSendKeptBy(sender, send)).resolves.toBe(kept.reason);
        const { takeRouteNote } = await import('../../lib/chat-send-refusals');
        takeRouteNote(send);
        const facts = await storedRouteFacts(send, sender, send);
        expect(takeRouteNote(send)?.picked).toMatchObject({
          route: 'main',
          keptBy: kept.reason,
        });
        expect(
          isMainHostedForwardRoute({ send: facts, route: () => 'daemon' }),
        ).toBe(true);
        if (sender === 'watcher') {
          const { watcherSendOf } =
            await import('../../services/chat-needs-main');
          await expect(watcherSendOf(send)).resolves.toEqual({
            send,
            needsMain: true,
          });
        }
      },
    );

    it.each(['plan', 'paired message', 'question answer'] as const)(
      'keeps the app route for a %s',
      async (kind) => {
        const { planRoutedToDaemon, pairedMessageRoutedToDaemon } =
          await import('../../services/plan-daemon-send');
        const { answerOnPickedRoute } = await import('../daemon-answer-turn');
        const route =
          kind === 'plan'
            ? planRoutedToDaemon
            : kind === 'paired message'
              ? pairedMessageRoutedToDaemon
              : (
                  message: Parameters<typeof answerOnPickedRoute>[0],
                ): ReturnType<typeof answerOnPickedRoute> =>
                  answerOnPickedRoute(message, false);
        const request = { ...MESSAGE, deferredToolsAllowed: false };
        await expect(route(request)).resolves.toBe(
          kind === 'question answer' ? 'main' : undefined,
        );
        expect(open).toHaveBeenCalled();
        connect('desktop');
        await expect(route(request)).resolves.toMatchObject({
          userMessageId: MESSAGE.userMessageId,
        });
      },
    );

    it("CAN-9909: starts a paired device's Cowork message in core-daemon only while core-daemon runs that chat", async () => {
      const { pairedMessageRoutedToDaemon } =
        await import('../../services/plan-daemon-send');
      const { registerWorkspaceTypes, resetWorkspaceRegistry } =
        await import('../../lib/workspace-registry');
      const { PICKED_ROUTE } = await import('../chat-send-route-facts');
      const projectId = 'cowork-1';
      registerWorkspaceTypes(new Map([[projectId, 'cowork']]));
      connect('desktop');
      const request: ChatSendMessageRequest = {
        ...MESSAGE,
        projectId,
        remoteInput: true,
      };
      try {
        await expect(
          pairedMessageRoutedToDaemon(request),
        ).resolves.toBeUndefined();
        coworkTurnHost = 'worker';
        const routed = await pairedMessageRoutedToDaemon(request);
        expect(routed).toMatchObject({
          projectId,
          userMessageId: MESSAGE.userMessageId,
          [PICKED_ROUTE]: 'daemon',
        });
        expect(routed).not.toHaveProperty('remoteInput');
        await expect(
          pairedMessageRoutedToDaemon({
            ...request,
            attachmentPaths: ['/tmp/a.png'],
          }),
        ).resolves.toMatchObject({
          attachmentPaths: ['/tmp/a.png'],
          [PICKED_ROUTE]: 'daemon',
        });
        coworkTurnHost = 'main';
        await expect(
          pairedMessageRoutedToDaemon({
            ...request,
            attachmentPaths: ['/tmp/a.png'],
          }),
        ).resolves.toBeUndefined();
      } finally {
        resetWorkspaceRegistry();
      }
    });

    it.each(['hook', 'person'] as const)(
      'keeps a new project chat started by a %s',
      async (source) => {
        const { mainPromptMainReason } =
          await import('../../lib/main-prompt-daemon-turn');
        const { promptRoute } = await import('../../lib/main-prompt-chat');
        const chat = { ...MESSAGE, tab, botModeOrigins: [] };
        await expect(mainPromptMainReason(chat, source)).resolves.toBe(
          kept.reason,
        );
        await expect(promptRoute(chat, source)).resolves.toBe('main');
      },
    );

    it.each([true, false])(
      'keeps schedules and automations with tools enabled = %s',
      async (deferredToolsAllowed) => {
        const { sendAutomationInCoreDaemon, routedStaysInMain } =
          await import('../../automations/automation-chat-send');
        const { startAutomationChatInCoreDaemon } =
          await import('../../automations/automation-new-chat-send');
        const send: ChatSendMessageRequest = {
          ...MESSAGE,
          initiationSource: 'automation',
          deferredToolsAllowed,
          botModeOrigins: [],
        };
        const result = await pick(send, 'schedule');
        expect(result).toMatchObject(kept);
        await expect(
          routedStaysInMain(result.routed, 'personal'),
        ).resolves.toBe(kept.reason);
        const scheduled = { ...send, nativeAutomationScheduleId: 'schedule-1' };
        const options = { executionContext: 'personal' };
        const facts = {
          pluginsInUse: undefined,
          changesChatSettings: false,
          authorStarterRecorded: true,
        };
        open.mockClear();
        await expect(
          sendAutomationInCoreDaemon(scheduled, options, facts),
        ).resolves.toBeUndefined();
        expect(open).toHaveBeenCalled();
        open.mockClear();
        await expect(
          startAutomationChatInCoreDaemon(scheduled, options, facts, {
            chatId: 'new-chat',
            createCommandId: 'create-chat',
            inNewWorktree: false,
          }),
        ).resolves.toBeUndefined();
        expect(open).toHaveBeenCalled();
        expect(daemonBilling).not.toHaveBeenCalled();
      },
    );

    it('saves each press once across installation and removal', async () => {
      const { withHostSendHarness, request, boundTurn, WINDOW_CALLER } =
        await import('./daemon-host-send-payer-suite');
      const { buildLaunchIntent } = await import('../daemon-chat-send-launch');
      const { openMainHostedTurn, settleAndForgetMainHostedTurn } =
        await import('../daemon-chat-provider-event-route');
      const { assertDaemonCanRun } =
        await import('../../lib/stored-send-settings');
      await withHostSendHarness(
        async (host) => {
          const { restartOwedCancelsForTests } =
            await import('../daemon-chat-owed-cancels');
          await restartOwedCancelsForTests(join(host.dataRoot, 'stops.json'));
          const press = (id: string): ChatSendMessageRequest =>
            request(id, {
              initiationSource: 'user',
              providerType: 'claude',
              deferredToolsAllowed: false,
              model: SONNET,
              approvalMode: 'ask',
            });
          tab = { ...tab, id: press('before').chatId };
          const worker = async (id: string): Promise<void> => {
            const { routed, host: route, reason } = await pick(press(id));
            expect({ route, reason }).toEqual({
              route: 'daemon',
              reason: undefined,
            });
            await assertDaemonCanRun(routed);
            await host.route(routed, { caller: WINDOW_CALLER });
            await boundTurn(host.binds, id);
            host.finish(id);
            await host.settled();
          };
          connect('desktop');
          await worker('before');
          const pending = await pick(press('during'));
          connect('daemon');
          await expect(assertDaemonCanRun(pending.routed)).rejects.toThrow();
          const current = await pick(press('during'));
          expect(current).toMatchObject(kept);
          const beforeOpen = await host.stored();
          expect(beforeOpen.queued).toEqual([]);
          expect(beforeOpen.all).not.toContain(current.routed.text);
          const turn = openMainHostedTurn(current.routed, {
            queues: () => Promise.resolve([]),
            receipt: () => Promise.resolve('missing'),
            connect: () =>
              Promise.resolve({
                manifest: { schemaRevisions: host.schemaRevisions },
                instruction: host.leased,
              }),
            intent: (send) =>
              buildLaunchIntent(
                send,
                {
                  workspaceId: send.projectId,
                  worktreeId: send.worktreeId,
                },
                {
                  findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
                  resolveCwd: () => host.worktree,
                  approvalRevision: () => 0,
                },
              ),
          });
          try {
            await expect(turn.open(current.routed)).resolves.toMatchObject({
              alreadyAccepted: false,
            });
            await turn.claim();
            expect(turn.isClaimed).toBe(true);
            turn.notePromptSent();
          } finally {
            await settleAndForgetMainHostedTurn(turn, 'completed');
          }
          connect('desktop');
          await worker('after');
          expect(host.binds.map(([params]) => params.turnId)).toEqual([
            'before',
            'after',
          ]);
          const saved = await host.stored();
          expect(saved.queued).toEqual([]);
          for (const id of ['before', 'during', 'after'])
            expect(saved.all.split(press(id).text)).toHaveLength(2);
        },
        { mainHosted: true, providerType: 'claude' },
      );
    }, 60_000);

    it('ends the turn of an app that closes, runs it nowhere else, and keeps its Resume in the next app', async () => {
      const { withHostSendHarness, request } =
        await import('./daemon-host-send-payer-suite');
      const { buildLaunchIntent } = await import('../daemon-chat-send-launch');
      const { openMainHostedTurn, settleAndForgetMainHostedTurn } =
        await import('../daemon-chat-provider-event-route');
      await withHostSendHarness(
        async (host) => {
          const press = request('cut', {
            initiationSource: 'user',
            providerType: 'claude',
            deferredToolsAllowed: false,
            model: SONNET,
            approvalMode: 'ask',
          });
          tab = { ...tab, id: press.chatId };
          const sent = await pick(press);
          expect(sent).toMatchObject(kept);
          const turn = openMainHostedTurn(sent.routed, {
            queues: () => Promise.resolve([]),
            receipt: () => Promise.resolve('missing'),
            connect: () =>
              Promise.resolve({
                manifest: { schemaRevisions: host.schemaRevisions },
                instruction: host.leased,
              }),
            intent: (send) =>
              buildLaunchIntent(
                send,
                { workspaceId: send.projectId, worktreeId: send.worktreeId },
                {
                  findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
                  resolveCwd: () => host.worktree,
                  approvalRevision: () => 0,
                },
              ),
          });
          const expectCutOff = async (): Promise<void> => {
            expect(await host.attempt('cut')).toMatchObject({
              state: 'ended',
              outcome: 'interrupted',
              claim: { host: 'electron_main' },
            });
            const saved = await host.stored();
            expect(saved.queued).toEqual([]);
            expect(saved.all.split(press.text)).toHaveLength(2);
            expect(host.binds).toEqual([]);
          };
          try {
            await turn.open(sent.routed);
            await turn.claim();
            turn.notePromptSent();
            expect(await host.attempt('cut')).toMatchObject({
              state: 'accepted',
              claim: { host: 'electron_main' },
            });
            appTurns?.leaseEnded('main-lease');
            for (let tries = 0; tries < 250; tries += 1) {
              const attempt = await host.attempt('cut');
              if (Reflect.get(Object(attempt), 'state') === 'ended') break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await expectCutOff();
          } finally {
            await settleAndForgetMainHostedTurn(turn, 'cancelled');
          }
          await host.restart();
          await host.returnTaken();
          await expectCutOff();
          await expect(
            pick(
              {
                ...press,
                resumesInterruptedTurn: true,
                autoResume: {
                  reason: 'app_shutdown',
                  resendsUserMessage: false,
                },
              },
              'restart_resume',
            ),
          ).resolves.toMatchObject(kept);
        },
        { mainHosted: true, providerType: 'claude' },
      );
    }, 60_000);

    it.each(['unavailable', 'unrecognized'])(
      'keeps the chat when the login kind is %s even if daemon tools are missing',
      async (kind) => {
        const error = new Error('connection details');
        if (kind === 'unavailable') open.mockRejectedValue(error);
        else connect('unknown');
        capabilities.mockResolvedValue({ unprepared: ['skill-1'] });
        const unread = { host: 'in_process', reason: 'service_kind_unread' };
        await expect(pick(MESSAGE)).resolves.toMatchObject(unread);
        await expect(
          pick({ ...MESSAGE, deferredToolsAllowed: false }),
        ).resolves.toMatchObject(unread);
        expect(capabilities).not.toHaveBeenCalled();
        expect(warn.mock.calls.flat()).not.toContain(error);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(
          'connection details',
        );
      },
    );
  });
}
