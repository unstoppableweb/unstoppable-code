import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  ChatSendMessageRequest,
  ScheduledActivity,
  UsageLimitedChatEntry,
} from '@canopy/desktop-shared/types';
import type { ReadAloudEvent } from '@canopy/desktop-shared/voice-call/read-aloud';
import { TURN_VARIABLES_UNREADABLE } from '@canopy/core-runtime/user-environment';
import {
  PAIRED_SCHEDULE_PROJECT_MESSAGE,
  PAIRED_SCHEDULE_UNPAIRED_MESSAGE,
} from '@canopy/protocol/automations/schedule-manage';
import { agentSecretsDirUnder } from '@canopy/core-runtime/node/agent/secrets';
import * as sessions from '@canopy/core-runtime/node/agent/session';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import {
  CLAUDE_MODELS,
  initClaudeModels,
} from '@canopy/execution-engine/model-catalog';
import {
  COWORK_HOME_WORKTREE_ID,
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import * as paths from '../../lib/paths';
import * as agents from '../../canopy-runtime/agent-chat-route';
import * as canopyRoute from '../../canopy-runtime/daemon-automation-run-send';
import * as hosted from '../../canopy-runtime/daemon-chat-hosted-turn-settings';
import { PICKED_ROUTE } from '../../canopy-runtime/chat-send-route-facts';
import * as credits from '../../agents/ai-credits-routing';
import * as userCredentials from '../../agents/user-supplied-credential';
import * as proxy from '../../account-proxy/routing';
import * as signIn from '../../auth/provider-auth-state';
import * as policy from '../../lib/model-policy-state';
import * as billing from '../../lib/send-billing-refusal';
import * as settings from '../../lib/stored-send-settings';
import * as environmentStore from '../../lib/user-environment-store';
import * as preferences from '../../lib/preferences-store';
import * as worktrees from '../../lib/resolve-worktree';
import * as registry from '../../lib/usage-limited-chats-registry';
import * as terminalModes from '../../lib/claude-tui-chats';
import { mayBeInClaudeTerminal } from '../../lib/terminal-driven-chat';
import * as workspaces from '../../lib/workspace-registry';
import * as approvals from '../../lib/approval-mode-resolution';
import * as chats from '../../services/chat-service';
import * as gate from '../../services/chat-state-construction-gate';
import type { ChatSecretStore } from '../../agent-secrets/chat-secret-store';
import * as reads from '../../services/session-chat-scope-reads';
import type { readChatAuthorizationFacts } from '../../services/chat-authorization-facts';
import * as owners from '../../agents/work-owner';
import { chatTurnWorkOwner } from '../../canopy-runtime/daemon-turn-route-lease';
import { createDesktopStructuredHelperPorts } from '../../helper-runs/structured-helper-ports';
import {
  BOT_ORGANIZATION_LEFT_MESSAGE,
  BOT_ORGANIZATION_UNREAD_MESSAGE,
  type VoiceSpeechSurface,
} from '@canopy/protocol/canopy-core';
import type { TurnOriginsReadDeps } from '../../bots/bot-mode-origins';
import type { CloudSpeechConnection } from '../../voice-call/cloud-speech-client';
import type {
  ReadAloudCloudSession,
  ReadAloudDeps,
} from '../../voice/read-aloud-service';
import {
  automationStaysInMain,
  routedStaysInMain,
  savedSecretsKeepInApp,
  sendAutomationInCoreDaemon,
} from '../automation-chat-send';
import { startAutomationChatInCoreDaemon } from '../automation-new-chat-send';
import { refusedChatWallet } from '../credits-hold';
import { interruptedSends } from '../interrupted-sends';
import { changesChatSettings, settingsToSave } from '../schedule-chat-settings';
import * as logging from '../../lib/main-process-logging';
import type { dispatchTrustedChatCommand } from '../../canopy-runtime/core-chat-command-adapter';
import { chatBillingOwner } from '../../pipelines/host-wait-for-agent-reply';
import {
  contextOf,
  linkedProjectViewedBy,
  PERSONAL,
  RUN_ORG,
} from './linked-project-owners';
import {
  PHONE,
  runScheduleThroughService,
  scheduledAppMessage,
  SCHEDULED_CHAT,
  type ScheduledRunOutcome,
  type ScheduledRunSetup,
} from './scheduled-run-through-service';
import {
  automationSendCaller,
  automationSendIds,
  isScheduleStarterProven,
} from '../automation-send';
import * as ownedPipelines from '../owned-pipeline';
import { runsSchedulesOwnMessage } from '../schedule-own-workflow';
import {
  carryPersonAuthor,
  notePersonCreated,
  notePersonUpdated,
  personsWorkflowHash,
} from '../schedule-person-author';
import { chatAutomationToPipeline } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { chatTurnStarter } from '../../../../../core-daemon/src/chat-turn-starter';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { requestTurnBotModeOrigins } from '../../bots/bot-mode-origins';
import * as projectOwner from '../../lib/project-owner';
import { pipelineTrustedCaller } from '../../agent-messaging/pipeline-caller';
import { buildPipelineSenderRequest } from '../../agent-messaging/sender-context';
import type { BotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import * as daemonSession from '../../canopy-runtime/daemon-chat-session';
import {
  boundTurn,
  request as hostRequest,
  withHostSendHarness,
} from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import {
  endUnstartedSend,
  endUnstartedSendWithOutcome,
} from '../../canopy-runtime/unstarted-send';

type Request = Parameters<typeof sendAutomationInCoreDaemon>[0];

const REQUEST: Request = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
  userMessageId: 'automation-run-1',
  text: 'Write the report',
  providerType: 'claude',
  model: 'claude-opus-5-6',
  deferredToolsAllowed: false,
  initiationSource: 'automation',
  automationName: 'Morning report',
  nativeAutomationRunInputId: 'automation-run-1',
  nativeAutomationScheduleId: 'schedule-1',
  approvalMode: 'ask',
  botModeOrigins: [],
};
const BOT = 'bot_00000000000000000000000001';
const SENDER = {
  kind: 'project',
  projectType: 'code',
  projectId: 'author-project',
  taskId: 'author-worktree',
  chatId: 'author-chat',
} as const;
const PROVEN = { botModeOrigins: [], starterRecorded: true } as const;
const UNRECORDED = { botModeOriginsUnrecorded: true } as const;
const PLAIN = {
  pluginsInUse: undefined,
  changesChatSettings: false,
  authorStarterRecorded: true,
};
const PLUGINS = {
  collectionIds: [],
  skillRefs: [{ sourceId: 'source-1', skillName: 'report' }],
  pluginRefs: [],
};

export function registerAutomationChatSendSuite(): void {
  describe('where a scheduled message starts its turn (CAN-9912)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const route = async (
      options: {
        picked?: 'main' | 'daemon';
        served?: boolean;
        backgroundWork?: true;
        secrets?: 'secrets_present' | 'secrets_unread';
        readsBillingChoice?: boolean;
        variables?: 'given' | 'withheld' | 'unreadable';
        sendRevision?: number;
        paidBy?: 'own_key' | 'billed_route';
        readsBilling?: true;
        blocked?: boolean;
        delegates?: 'off' | 'explicit-only' | 'proactive' | 'unread';
      } = {},
    ): Promise<{
      main: jest.SpiedFunction<typeof chats.sendWorktreeChatMessage>;
      daemon: jest.SpiedFunction<
        typeof canopyRoute.sendAutomationRunThroughDaemon
      >;
    }> => {
      const owner = await import('../../canopy-runtime/electron-daemon-owner');
      jest
        .spyOn(gate, 'isChatStateConstructionAdmitted')
        .mockReturnValue(false);
      jest
        .spyOn(settings, 'withStoredSendSettings')
        .mockImplementation((send) =>
          Promise.resolve({
            ...send,
            [PICKED_ROUTE]: options.picked ?? 'daemon',
          }),
        );
      jest
        .spyOn(sessions, 'chatHasNativeBackgroundWork')
        .mockReturnValue(options.backgroundWork === true);
      jest
        .spyOn(canopyRoute, 'savedSecretsKeepInMain')
        .mockResolvedValue(options.secrets);
      settingsHold(
        options.variables === 'unreadable'
          ? undefined
          : options.variables
            ? [
                {
                  key:
                    options.variables === 'given'
                      ? 'TRACKER_TOKEN'
                      : 'ANTHROPIC_API_KEY',
                  value: 'secret-value',
                  secret: true,
                },
              ]
            : [],
      );
      jest
        .spyOn(worktrees, 'resolveWorktreeCwd')
        .mockReturnValue('/work/project-1');
      const prefs = jest.spyOn(preferences, 'readPreferencesFile');
      if (options.delegates === 'unread')
        prefs.mockRejectedValue(new Error('unreadable'));
      else
        prefs.mockResolvedValue({
          ...DEFAULT_PREFERENCES,
          managedDelegationMode: options.delegates,
        });
      jest.spyOn(daemonSession, 'openDaemonChatSession').mockResolvedValue({
        manifest: {
          schemaRevisions: new Map([
            ['core.chat.message.send', options.sendRevision ?? 12],
          ]),
        },
      } as never);
      jest
        .spyOn(canopyRoute, 'daemonServesAutomationRuns')
        .mockResolvedValue(options.served ?? true);
      if (!options.readsBilling)
        jest
          .spyOn(owner, 'unservedTurnBilling')
          .mockResolvedValue(options.paidBy);
      jest
        .spyOn(canopyRoute, 'daemonReadsBillingChoice')
        .mockResolvedValue(options.readsBillingChoice ?? true);
      jest
        .spyOn(policy, 'isModelBlockedByStoredPolicy')
        .mockResolvedValue(options.blocked ?? false);
      jest.spyOn(billing, 'resolveSendBillingRefusal').mockResolvedValue(null);
      jest.spyOn(owners, 'prepareSessionWorkOwner').mockReturnValue({
        owner: Promise.resolve({ kind: 'personal' }),
        commit: () => true,
      });
      jest
        .spyOn(chats, 'assertWorktreeChatSendNotSplitLocked')
        .mockReturnValue({ projectId: 'project-1', worktreeId: 'worktree-1' });
      jest
        .spyOn(reads, 'readSessionChatScope')
        .mockResolvedValue({ tabsFile: { tabs: [] } } as never);
      jest
        .spyOn(approvals, 'resolvePersistedApprovalMode')
        .mockResolvedValue('ask');
      jest
        .spyOn(registry, 'clearUsageLimitedChat')
        .mockResolvedValue(undefined);
      return {
        main: jest
          .spyOn(chats, 'sendWorktreeChatMessage')
          .mockResolvedValue({ ok: true, chatId: 'chat-1' }),
        daemon: jest
          .spyOn(canopyRoute, 'sendAutomationRunThroughDaemon')
          .mockResolvedValue(undefined),
      };
    };
    const settingsHold = (
      variables: { key: string; value: string; secret: boolean }[] | undefined,
    ): void => {
      const config = createDefaultEnvironmentConfig('2026-01-01T00:00:00Z');
      const id = config.globalRuntimes.agent;
      const environments = config.environments.map((each) =>
        each.id === id ? { ...each, variables: variables ?? [] } : each,
      );
      const read = jest.spyOn(environmentStore, 'readEnvironmentConfig');
      if (variables)
        read.mockResolvedValue({
          data: { ...config, environments },
          encryptionAvailable: true,
        });
      else read.mockRejectedValue(new Error('unreadable'));
    };
    const send = (): Promise<{ chatId: string } | undefined> =>
      sendAutomationInCoreDaemon(
        REQUEST,
        { executionContext: 'personal' },
        PLAIN,
      );

    it('while the Settings hold no variables, a chat the background service can run goes there with its schedule and saved approval mode, never through main', async () => {
      const { main, daemon } = await route();
      await expect(send()).resolves.toEqual({ chatId: 'chat-1' });
      expect(main).not.toHaveBeenCalled();
      expect(daemon).toHaveBeenCalledTimes(1);
      expect(daemon.mock.calls[0]?.[0]).toMatchObject({
        run: {
          scheduleId: 'schedule-1',
          automationName: 'Morning report',
          executionContext: 'personal',
        },
        savedApprovalMode: 'ask',
        request: { userMessageId: 'automation-run-1', approvalMode: 'ask' },
      });
    });

    it.each([
      ['a sign-in token only the app has', 'token', null, true],
      ['agent variables that cannot be read', 'unreadable', null, true],
      ['a token, when the route cannot be read', 'token', 'unreadable', true],
      [
        'a token, when a gateway pays',
        'token',
        { envOverride: {}, modelGatewayRouted: true },
        false,
      ],
      ['no token', 'none', null, false],
    ] as const)(
      'reads who pays for a scheduled Claude message: %s',
      async (_name, held, routed, staysInApp) => {
        const { daemon } = await route({ readsBilling: true });
        const [configPaths, creditsRouting, logging] = await Promise.all([
          import('../../pipelines/config-paths'),
          import('../../agents/ai-credits-routing'),
          import('../../lib/main-process-logging'),
        ]);
        const warned = jest
          .spyOn(logging, 'logMainProcessWarn')
          .mockImplementation(() => undefined);
        jest.spyOn(configPaths, 'getEnhancedEnv').mockImplementation(() => {
          if (held === 'unreadable') throw new Error('unreadable');
          return held === 'token'
            ? { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-canary' }
            : {};
        });
        const routing = jest.spyOn(
          creditsRouting,
          'resolveAiCreditsRoutingOverride',
        );
        if (routed === 'unreadable')
          routing.mockRejectedValue(new Error('unreadable'));
        else routing.mockResolvedValue(routed as never);
        await expect(
          routedStaysInMain(
            {
              ...REQUEST,
              chatId: 'chat-1',
              [PICKED_ROUTE]: 'daemon',
            },
            'personal',
          ),
        ).resolves.toBe(staysInApp ? 'billing_only_in_main' : undefined);
        expect(
          warned.mock.calls.some(([message]) =>
            message.includes("Could not read the agents' environment"),
          ),
        ).toBe(held === 'unreadable');
        await send();
        expect(daemon).toHaveBeenCalledTimes(staysInApp ? 0 : 1);
      },
    );

    it('lets the daemon refuse an unreadable environment without retrying the schedule in main', async () => {
      const { main, daemon } = await route({ variables: 'unreadable' });
      daemon.mockRejectedValueOnce(new Error(TURN_VARIABLES_UNREADABLE));
      await expect(send()).rejects.toThrow(TURN_VARIABLES_UNREADABLE);
      expect(daemon).toHaveBeenCalledTimes(1);
      expect(main).not.toHaveBeenCalled();
    });

    it.each([
      ['tools_on', { picked: 'main' }],
      ['secrets_present', { secrets: 'secrets_present' }],
      ['secrets_unread', { secrets: 'secrets_unread' }],
      ['settings_environment', { variables: 'withheld' }],
      ['settings_environment', { variables: 'given', sendRevision: 5 }],
      ['older_core_daemon', { served: false }],
      ['billing_only_in_main', { paidBy: 'own_key' }],
      ['background_work_in_app', { backgroundWork: true }],
    ] as const)(
      'stays on the path in main for %s: %j',
      async (reason, options) => {
        const { main, daemon } = await route(options);
        await expect(
          routedStaysInMain(
            {
              ...REQUEST,
              chatId: 'chat-1',
              [PICKED_ROUTE]: 'picked' in options ? options.picked : 'daemon',
            },
            'personal',
          ),
        ).resolves.toBe(reason);
        await expect(send()).resolves.toBeUndefined();
        expect(main).not.toHaveBeenCalled();
        expect(daemon).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['on', 11, 'older_core_daemon'],
      ['on', 12, undefined],
      ['off', 11, undefined],
    ] as const)(
      'with its tools %s and core-daemon at send revision %i, a schedule is kept in the app for: %s',
      async (tools, sendRevision, reason) => {
        await route({ sendRevision });
        await expect(
          routedStaysInMain(
            {
              ...REQUEST,
              chatId: 'chat-1',
              deferredToolsAllowed: tools === 'on',
              [PICKED_ROUTE]: 'daemon',
            },
            'personal',
          ),
        ).resolves.toBe(reason);
      },
    );

    it.each<[string, Partial<Request>]>([
      ['in plan mode', { planMode: true }],
      [
        'on Persistent effort',
        {
          providerType: 'codex',
          model: 'gpt-6-luna',
          thinkingLevel: 'persistent',
        },
      ],
      [
        "with its chat's own approval rules",
        {
          sessionApprovalRules: [
            { id: 'rule-1', behavior: 'deny', toolName: 'Bash' },
          ] as never,
        },
      ],
      [
        "on Codex with its chat's own approval rules",
        {
          providerType: 'codex',
          model: 'gpt-6-luna',
          sessionApprovalRules: [
            { id: 'rule-1', behavior: 'deny', toolName: 'Bash' },
          ] as never,
        },
      ],
      [
        'on Codex in Full access with a rule that denies a tool',
        {
          providerType: 'codex',
          model: 'gpt-6-luna',
          approvalMode: 'full-access',
          sessionApprovalRules: [
            { id: 'rule-1', behavior: 'allow', toolName: 'Bash' },
            { id: 'rule-2', behavior: 'deny', toolName: 'Bash' },
          ] as never,
        },
      ],
      [
        'on Codex in Full access with rules that only allow',
        {
          providerType: 'codex',
          model: 'gpt-6-luna',
          approvalMode: 'full-access',
          sessionApprovalRules: [
            { id: 'rule-1', behavior: 'allow', toolName: 'Bash' },
          ] as never,
        },
      ],
      ['that chose its subscription', { subscriptionBillingOverride: true }],
      [
        'that chose AI Credits',
        { aiCreditsRouting: { active: true, scope: 'persistent' } as never },
      ],
      ['that is a fork', { claudeForkSession: true }],
      ['on an Agent', { model: 'agent_model_reviewer' }],
      [
        'with files and attachments',
        {
          fileReferences: [{ displayPath: 'a.ts', absolutePath: '/tree/a.ts' }],
          attachmentPaths: ['/attachments/shot.png'],
          attachmentPromptContexts: [
            {
              attachmentPath: '/attachments/shot.png',
              promptKind: 'in-app-browser-resource',
            },
          ],
        },
      ],
      [
        'with plugins and its tools on',
        { deferredToolsAllowed: true, pluginSelections: PLUGINS },
      ],
      ...(
        [
          ['codex', 'gpt-6-luna'],
          ['cursor', 'cursor-default'],
          ['opencode', 'opencode:fixture%2Fmodel'],
          ['antigravity', 'antigravity:gemini-4-neon'],
          ['copilot', 'copilot:gpt-5'],
        ] as const
      ).map(([providerType, model]): [string, Partial<Request>] => [
        `on ${providerType} with plugins and its tools on`,
        {
          providerType,
          model,
          deferredToolsAllowed: true,
          pluginSelections: PLUGINS,
        },
      ]),
    ])(
      'a schedule for a chat %s starts in core-daemon, and the turn path of the app is not called',
      async (_name, extra) => {
        const { main, daemon } = await route();
        jest.spyOn(agents, 'modelPaidFor').mockResolvedValue('claude-opus-5-6');
        await expect(
          sendAutomationInCoreDaemon(
            { ...REQUEST, ...extra },
            { executionContext: 'personal' },
            { ...PLAIN, pluginsInUse: extra.pluginSelections },
          ),
        ).resolves.toEqual({ chatId: 'chat-1' });
        expect(main).not.toHaveBeenCalled();
        expect(daemon).toHaveBeenCalledTimes(1);
        const sent = daemon.mock.calls[0]?.[0].request;
        expect(sent).toMatchObject({
          botModeOrigins: [],
          initiationSource: 'automation',
          ...(extra.planMode && { planMode: true }),
          ...(extra.thinkingLevel && { thinkingLevel: extra.thinkingLevel }),
          ...(extra.sessionApprovalRules && {
            sessionApprovalRules: extra.sessionApprovalRules,
          }),
          ...(extra.attachmentPaths && {
            fileReferences: extra.fileReferences,
            attachmentPaths: extra.attachmentPaths,
            attachmentPromptContexts: extra.attachmentPromptContexts,
          }),
        });
        expect(sent).not.toHaveProperty('pluginSelections');
        expect(sent).not.toHaveProperty('aiCreditsRouting');
        expect(sent).not.toHaveProperty('subscriptionBillingOverride');
      },
    );

    describe('a chat that changed agent and kept its terminal mode', () => {
      const LEFTOVER: Request = {
        ...REQUEST,
        providerType: 'codex',
        executionHarness: 'codex',
        model: 'gpt-6-luna',
        interfaceMode: 'claude-code',
      };
      const run = (
        request = LEFTOVER,
        facts = PLAIN,
      ): ReturnType<typeof sendAutomationInCoreDaemon> =>
        sendAutomationInCoreDaemon(
          request,
          { executionContext: 'personal' },
          facts,
        );
      const terminalIs = async (state: string | undefined): Promise<void> => {
        const terminals =
          await import('../../integration/claude-terminal-session-service');
        jest
          .spyOn(terminals, 'getClaudeTerminalSessionService')
          .mockReturnValue({
            getState: () => state && { turnState: state },
          } as never);
      };
      beforeEach(() => {
        jest
          .spyOn(terminalModes, 'getEffectiveClaudeChatInterfaceMode')
          .mockImplementation((mode) => mode ?? 'canopy');
      });

      it('runs its schedule in core-daemon, which is not told the old mode', async () => {
        for (const state of [undefined, 'exited', 'error']) {
          const { main, daemon } = await route();
          await terminalIs(state);
          daemon.mockClear();
          await expect(run()).resolves.toEqual({ chatId: 'chat-1' });
          expect(main).not.toHaveBeenCalled();
          expect(daemon).toHaveBeenCalledTimes(1);
          expect(daemon.mock.calls[0]?.[0].request).not.toHaveProperty(
            'interfaceMode',
          );
        }
      });

      it('keeps its schedule in the app while that terminal is still open, which core-daemon would refuse', async () => {
        const { daemon } = await route();
        for (const state of ['idle', 'running', 'uninitialized']) {
          await terminalIs(state);
          await expect(run()).resolves.toBeUndefined();
        }
        expect(daemon).not.toHaveBeenCalled();
      });

      it('leaves a Claude chat in its terminal, and one whose schedule would change its settings, to the app', async () => {
        const { daemon } = await route();
        await terminalIs(undefined);
        const inTerminal: Request = {
          ...REQUEST,
          interfaceMode: 'claude-code',
        };
        const known = [...CLAUDE_MODELS];
        const list = (ids: readonly string[]): void =>
          initClaudeModels(ids.map((id) => ({ id, label: id })));
        try {
          for (const listed of [[], ['claude-opus-5-6']]) {
            list(listed);
            for (const providerType of ['claude', undefined] as const) {
              const chat = { ...inTerminal, providerType };
              expect(automationStaysInMain(chat, PLAIN)).toBe('terminal_chat');
              await expect(run(chat)).resolves.toBeUndefined();
            }
          }
        } finally {
          list(known);
        }
        const changes = { ...PLAIN, changesChatSettings: true };
        expect(automationStaysInMain(LEFTOVER, changes)).toBe('terminal_chat');
        expect(daemon).not.toHaveBeenCalled();
      });

      it.each([
        [{ providerType: 'claude', model: 'retired-model' }, true],
        [{ model: 'retired-model' }, true],
        [{ providerType: 'claude' }, true],
        [{}, true],
        [{ providerType: 'codex', model: 'retired-model' }, false],
        [{ providerType: 'claude', model: 'opencode:a%2Fb' }, false],
        [{ providerType: 'cursor' }, false],
      ] as const)(
        'reads %j with a terminal mode as a chat Claude may drive in its terminal: %s',
        (chat, may) => {
          expect(
            mayBeInClaudeTerminal({
              interfaceMode: 'claude-code',
              ...chat,
            }),
          ).toBe(may);
          expect(mayBeInClaudeTerminal({ ...chat })).toBe(false);
        },
      );
    });

    it.each([
      ['a Bot', [BOT], false, [BOT]],
      ['nobody, as its author says', [], true, []],
      ['nobody, though no author says so', [], false, 'floor'],
      ['nobody it can name', undefined, true, 'floor'],
      ['Bots nobody can read', 'floor', true, 'floor'],
    ] as const)(
      'CAN-9909: a Cowork schedule with %s behind it goes to core-daemon with that limit',
      async (_who, botModeOrigins, authorStarterRecorded, told) => {
        const { main, daemon } = await route();
        const cowork = jest
          .spyOn(workspaces, 'isCoworkWorkspace')
          .mockReturnValue(true);
        const sent = (): ReturnType<typeof sendAutomationInCoreDaemon> =>
          sendAutomationInCoreDaemon(
            {
              ...REQUEST,
              botModeOrigins:
                typeof botModeOrigins === 'object'
                  ? [...botModeOrigins]
                  : botModeOrigins,
              ...(told === 'floor' && { botModeOriginsUnrecorded: true }),
            },
            { executionContext: 'personal' },
            { ...PLAIN, authorStarterRecorded },
          );
        await expect(sent()).resolves.toEqual({ chatId: 'chat-1' });
        expect(main).not.toHaveBeenCalled();
        const request = daemon.mock.calls[0]?.[0].request;
        expect(request?.botModeOrigins).toEqual(told);
        expect(request).not.toHaveProperty('botModeOriginsUnrecorded');
        cowork.mockReturnValue(false);
        await expect(sent()).resolves.toEqual(
          told.length === 0 ? { chatId: 'chat-1' } : undefined,
        );
      },
    );

    describe('while a secret is saved on this computer', () => {
      const sends = async (
        hides: boolean | 'unread',
        request: Partial<Request> = {},
        options: Parameters<typeof route>[0] = {},
      ): Promise<{ sent: boolean; asked: number; logged: string }> => {
        const { main, daemon } = await route({
          secrets: 'secrets_present',
          ...options,
        });
        const warned = jest
          .spyOn(logging, 'logMainProcessWarn')
          .mockImplementation(() => undefined);
        const guardFeed = await import('../../agent-secrets/daemon-guard-feed');
        const asked = jest.spyOn(guardFeed, 'daemonHidesSavedSecrets');
        if (hides === 'unread')
          asked.mockRejectedValue(new Error('sk_live_canary'));
        else asked.mockResolvedValue(hides);
        const before = daemon.mock.calls.length;
        const earlier = asked.mock.calls.length;
        await sendAutomationInCoreDaemon(
          { ...REQUEST, ...request },
          { executionContext: 'personal' },
          PLAIN,
        );
        expect(main).not.toHaveBeenCalled();
        return {
          sent: daemon.mock.calls.length > before,
          asked: asked.mock.calls.length - earlier,
          logged: JSON.stringify(warned.mock.calls),
        };
      };

      it.each([
        ['with its tools off', {}],
        ['with its tools on', { deferredToolsAllowed: true }],
        ['in Full access', { approvalMode: 'full-access' }],
      ] as const)(
        'a Claude schedule starts in core-daemon %s, once core-daemon hides the values',
        async (_how, request) => {
          await expect(sends(true, request)).resolves.toMatchObject({
            sent: true,
            asked: 1,
          });
        },
      );

      it('stays in the app when core-daemon cannot hide them or cannot say so, and logs no value', async () => {
        await expect(sends(false)).resolves.toMatchObject({ sent: false });
        const unread = await sends('unread');
        expect(unread.sent).toBe(false);
        expect(unread.logged).not.toContain('sk_live_canary');
      });

      it.each([
        ['explicit-only', false],
        ['proactive', false],
        ['unread', false],
        ['off', true],
      ] as const)(
        'with delegates %s, a schedule that could start one in the app stays there and the log says why',
        async (delegates, sent) => {
          const said = jest
            .spyOn(logging, 'logMainProcessInfo')
            .mockImplementation(() => undefined);
          await expect(sends(true, {}, { delegates })).resolves.toMatchObject({
            sent,
          });
          expect(
            said.mock.calls.filter(([, context]) =>
              isDeepStrictEqual(context, {
                reason: 'delegates_while_secrets_saved',
              }),
            ),
          ).toHaveLength(sent ? 0 : 1);
        },
      );

      it.each([
        ['claude', 'off', undefined],
        ['claude', 'proactive', undefined],
        ['codex', 'off', undefined],
        ['cursor', 'proactive', undefined],
        ['opencode', 'proactive', undefined],
        ['antigravity', 'proactive', undefined],
        ['ollama', 'off', 'secrets_present'],
      ] as const)(
        'CAN-9909: a Cowork schedule on %s with delegates %s is kept in the app for: %s',
        async (providerType, delegates, reason) => {
          await route({ secrets: 'secrets_present', delegates });
          jest
            .spyOn(logging, 'logMainProcessInfo')
            .mockImplementation(() => undefined);
          const guardFeed =
            await import('../../agent-secrets/daemon-guard-feed');
          const hides = jest
            .spyOn(guardFeed, 'daemonHidesSavedSecrets')
            .mockResolvedValue(true);
          jest.spyOn(workspaces, 'isCoworkWorkspace').mockReturnValue(true);
          const kept = (): Promise<unknown> =>
            savedSecretsKeepInApp({
              ...REQUEST,
              chatId: 'chat-1',
              model: undefined,
              providerType,
            });
          await expect(kept()).resolves.toBe(reason);
          hides.mockResolvedValue(false);
          await expect(kept()).resolves.toBe('secrets_present');
        },
      );

      it.each([
        ['Cowork', true],
        ['project', false],
      ] as const)(
        'CAN-9909: a %s schedule on Copilot starts in core-daemon only once core-daemon hides the values there',
        async (_kind, inCowork) => {
          await route({ secrets: 'secrets_present', delegates: 'proactive' });
          jest
            .spyOn(logging, 'logMainProcessInfo')
            .mockImplementation(() => undefined);
          const guardFeed =
            await import('../../agent-secrets/daemon-guard-feed');
          jest.spyOn(workspaces, 'isCoworkWorkspace').mockReturnValue(inCowork);
          const hides = jest
            .spyOn(guardFeed, 'daemonHidesSavedSecrets')
            .mockResolvedValue(true);
          const read = jest.spyOn(hosted, 'readHostedTurnSettings');
          const kept = (): Promise<unknown> =>
            savedSecretsKeepInApp({
              ...REQUEST,
              chatId: 'chat-1',
              model: 'copilot:gpt-test',
              providerType: 'copilot',
            });
          const answers = (more: object = {}): void =>
            void read.mockResolvedValue({
              status: 'missing',
              copilotTurn: { kind: 'available' },
              ...more,
            });
          answers({ hidesCopilotSecrets: true });
          await expect(kept()).resolves.toBeUndefined();
          hides.mockResolvedValue(false);
          await expect(kept()).resolves.toBe('secrets_present');
          hides.mockResolvedValue(true);
          answers();
          await expect(kept()).resolves.toBe('secrets_present');
          read.mockResolvedValue({ status: 'unread' });
          await expect(kept()).resolves.toBe('secrets_present');
        },
      );

      it('starts in core-daemon with delegates on while no secret is saved', async () => {
        await expect(
          sends(true, {}, { secrets: undefined, delegates: 'proactive' }),
        ).resolves.toMatchObject({ sent: true, asked: 0 });
      });

      it('stays in the app until a core-daemon that keeps secrets from schedules confirms the current list', async () => {
        const root = await mkdtemp(join(tmpdir(), 'canopy-schedule-guard-'));
        const connection =
          await import('../../canopy-runtime/electron-daemon-connection');
        const guardFeed = await import('../../agent-secrets/daemon-guard-feed');
        const secretStore =
          await import('../../agent-secrets/chat-secret-store');
        const syncs: unknown[] = [];
        const service = { revision: 2, confirms: true };
        let heard = (): void => undefined;
        const told = new Promise<void>((resolve) => {
          heard = resolve;
        });
        const instruction = (
          _operation: string,
          params: unknown,
        ): Promise<unknown> => {
          syncs.push(params);
          heard();
          return service.confirms
            ? Promise.resolve({})
            : Promise.reject(new Error('unavailable'));
        };
        jest
          .spyOn(connection, 'createElectronDaemonRouteSessions')
          .mockReturnValue({
            run: (
              _operation: string,
              call: (session: unknown, options: unknown) => unknown,
            ) =>
              call(
                {
                  manifest: {
                    schemaRevisions: new Map([
                      ['core.agent.secretGuard.sync', service.revision],
                    ]),
                  },
                  instruction,
                },
                {},
              ),
          } as never);
        const newStore = (name: string): ChatSecretStore =>
          new secretStore.ChatSecretStore({
            dataRoot: () => root,
            filePath: () => join(root, name),
            auditFilePath: () => join(root, 'audit.jsonl'),
            encryption: {
              available: () => false,
              encrypt: (text) => Buffer.from(text),
              decrypt: (ciphertext) => ciphertext.toString(),
            },
          });
        const store = newStore('chat-secrets.json');
        const { daemon } = await route({ secrets: 'secrets_present' });
        jest
          .spyOn(logging, 'logMainProcessWarn')
          .mockImplementation(() => undefined);
        try {
          await store.put(
            {
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              chatId: 'chat-2',
            },
            { STRIPE_SECRET_KEY: 'sk_test_canary' },
          );
          secretStore.setChatSecretStoreForTests(store);
          await expect(send()).resolves.toBeUndefined();
          expect(syncs).toEqual([]);

          guardFeed.startChatSecretGuardFeed();
          await told;
          expect(syncs[0]).toMatchObject({
            readable: true,
            values: expect.arrayContaining([
              expect.objectContaining({ value: 'sk_test_canary' }),
            ]) as unknown,
          });
          service.revision = 1;
          await expect(send()).resolves.toBeUndefined();

          service.revision = 2;
          service.confirms = false;
          await expect(send()).resolves.toBeUndefined();

          service.confirms = true;
          await writeFile(join(root, 'unreadable.json'), '{"version":99}');
          secretStore.setChatSecretStoreForTests(newStore('unreadable.json'));
          await expect(send()).resolves.toBeUndefined();
          expect(syncs.at(-1)).toMatchObject({ readable: false, values: [] });
          expect(daemon).not.toHaveBeenCalled();

          secretStore.setChatSecretStoreForTests(store);
          await expect(send()).resolves.toEqual({ chatId: 'chat-1' });
          expect(daemon).toHaveBeenCalledTimes(1);
          expect(syncs.at(-1)).toMatchObject({
            readable: true,
            values: expect.arrayContaining([
              expect.objectContaining({ value: 'sk_test_canary' }),
            ]) as unknown,
          });
        } finally {
          secretStore.setChatSecretStoreForTests(null);
          await rm(root, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 50,
          });
        }
      });

      it.each([
        ['codex', 'gpt-6-luna'],
        ['cursor', 'cursor-default'],
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['antigravity', 'antigravity:gemini-4-neon'],
      ] as const)(
        'stays in the app without asking on %s',
        async (providerType, model) => {
          for (const secrets of ['secrets_present', 'secrets_unread'] as const)
            await expect(
              sends(true, { providerType, model }, { secrets }),
            ).resolves.toMatchObject({ sent: false, asked: 0 });
        },
      );

      it('stays in the app without asking when secrets cannot be read', async () => {
        await expect(
          sends(true, {}, { secrets: 'secrets_unread' }),
        ).resolves.toMatchObject({ sent: false, asked: 0 });
      });
    });

    describe('a schedule with settings its chat does not have', () => {
      const CHAT = {
        providerType: 'claude',
        executionHarness: 'claude',
        model: 'claude-opus-5-6',
      } as const;
      const TURN = {
        version: 1,
        model: 'claude-sonnet-5-6',
        providerType: 'claude',
        executionHarness: 'claude',
        resetRuntime: true,
        planMode: true,
      } as const;
      const saves = async (
        outcome: 'applied' | 'rejected' = 'applied',
      ): Promise<jest.SpiedFunction<typeof dispatchTrustedChatCommand>> => {
        const creation =
          await import('../../agent-messaging/creation-orchestration');
        const commands =
          await import('../../canopy-runtime/core-chat-command-adapter');
        jest
          .spyOn(creation, 'agentChatCreationDispatchOptions')
          .mockReturnValue({} as never);
        return jest
          .spyOn(commands, 'dispatchTrustedChatCommand')
          .mockImplementation(({ commandId }) =>
            Promise.resolve({ commandId, revision: 1, outcome }),
          );
      };
      const run = (
        turn: Parameters<typeof settingsToSave>[1] = TURN,
        beforeCommit?: () => void,
      ): Promise<{ chatId: string } | undefined> =>
        sendAutomationInCoreDaemon(
          {
            ...REQUEST,
            ...(turn.model && { model: turn.model }),
            ...(turn.planMode !== undefined && { planMode: turn.planMode }),
          },
          { executionContext: 'personal', beforeCommit },
          {
            ...PLAIN,
            changesChatSettings: true,
            settingsToSave: settingsToSave(CHAT, turn),
          },
        );

      it('saves them in its chat, then sends once in core-daemon, and the turn path of the app is not called', async () => {
        const { main, daemon } = await route();
        const saved = await saves();
        await expect(run()).resolves.toEqual({ chatId: 'chat-1' });
        expect(
          saved.mock.calls.map(([{ commandId, command }]) => [
            commandId,
            command,
          ]),
        ).toEqual([
          [
            'automation-run-1:model',
            {
              type: 'chat.set_model',
              tabId: 'chat-1',
              model: 'claude-sonnet-5-6',
              providerType: 'claude',
            },
          ],
          [
            'automation-run-1:settings',
            {
              type: 'chat.patch_tab_settings',
              tabId: 'chat-1',
              patch: { planMode: true },
            },
          ],
        ]);
        expect(daemon).toHaveBeenCalledTimes(1);
        expect(daemon.mock.calls[0]?.[0].request).toMatchObject({
          model: 'claude-sonnet-5-6',
          planMode: true,
        });
        expect(saved.mock.invocationCallOrder[1]).toBeLessThan(
          daemon.mock.invocationCallOrder[0] ?? 0,
        );
        expect(main).not.toHaveBeenCalled();
      });

      it('saves nothing when core-daemon cannot run it, its model is blocked or it was turned off', async () => {
        const saved = await saves();
        await route({ picked: 'main' });
        await expect(run()).resolves.toBeUndefined();
        await route({ blocked: true });
        await expect(run()).rejects.toThrow('blocked');
        const { daemon } = await route();
        await expect(
          run(TURN, () => {
            throw new Error('This schedule is off.');
          }),
        ).rejects.toThrow('off');
        expect(saved).not.toHaveBeenCalled();
        expect(daemon).not.toHaveBeenCalled();
      });

      it('checks who pays for the schedule, not for the account in view, before it saves them', async () => {
        const { daemon } = await route();
        const saved = await saves();
        const payer =
          await import('../../canopy-runtime/electron-daemon-owner');
        const billed = jest
          .spyOn(payer, 'unservedTurnBilling')
          .mockImplementation((_provider, { workOwner }) =>
            Promise.resolve(
              workOwner?.kind === 'personal' ? undefined : 'own_key',
            ),
          );
        await expect(run()).resolves.toEqual({ chatId: 'chat-1' });
        expect(billed.mock.calls.map(([, chat]) => chat.workOwner)).toEqual([
          { kind: 'personal' },
          { kind: 'personal' },
        ]);
        expect(saved).toHaveBeenCalledTimes(2);
        expect(daemon).toHaveBeenCalledTimes(1);
      });

      it('sends nothing when they cannot be saved', async () => {
        const { main, daemon } = await route();
        await saves('rejected');
        await expect(run()).rejects.toThrow('not sent');
        expect(daemon).not.toHaveBeenCalled();
        expect(main).not.toHaveBeenCalled();
      });

      it('leaves a chat with messages on its own agent, and Persistent effort to a person', async () => {
        const saved = await saves();
        await route();
        jest.spyOn(reads, 'readSessionChatScope').mockResolvedValue({
          tabsFile: { tabs: [{ id: 'chat-1', messages: [{ id: 'm-1' }] }] },
        } as never);
        await expect(
          run({
            version: 1,
            model: 'gpt-6-luna',
            providerType: 'codex',
            executionHarness: 'codex',
            resetRuntime: true,
          }),
        ).resolves.toBeUndefined();
        expect(saved).not.toHaveBeenCalled();
        expect(
          settingsToSave(CHAT, {
            version: 1,
            modelConfig: { thinkingLevel: 'persistent' },
          }),
        ).toBeUndefined();
      });
    });

    it('stays in the app when an older core-daemon would not read who the chat chose to pay', async () => {
      const { daemon } = await route({ readsBillingChoice: false });
      await expect(
        sendAutomationInCoreDaemon(
          { ...REQUEST, subscriptionBillingOverride: true },
          { executionContext: 'personal' },
          PLAIN,
        ),
      ).resolves.toBeUndefined();
      expect(daemon).not.toHaveBeenCalled();
      await expect(send()).resolves.toEqual({ chatId: 'chat-1' });
    });

    it('CAN-9911: runs a Codex chat on the payer it chose, and keeps it in the app when that payer is not confirmed', async () => {
      const aiCreditsRouting = {
        active: true,
        scope: 'persistent' as const,
        activatedAt: 1,
      };
      const run = (): ReturnType<typeof sendAutomationInCoreDaemon> =>
        sendAutomationInCoreDaemon(
          {
            ...REQUEST,
            providerType: 'codex',
            model: 'gpt-6-luna',
            aiCreditsRouting,
          },
          { executionContext: 'personal' },
          PLAIN,
        );
      const owner = await import('../../canopy-runtime/electron-daemon-owner');
      const { daemon } = await route();
      await expect(run()).resolves.toEqual({ chatId: 'chat-1' });
      expect(owner.unservedTurnBilling).toHaveBeenLastCalledWith(
        'codex',
        expect.objectContaining({ aiCreditsRouting }),
        'gpt-6-luna',
      );
      expect(daemon).toHaveBeenCalledTimes(1);
      expect(daemon.mock.calls[0]?.[0].request).not.toHaveProperty(
        'aiCreditsRouting',
      );
      await route({ paidBy: 'billed_route' });
      await expect(run()).resolves.toBeUndefined();
      expect(daemon).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['cursor', 'cursor-default'],
      ['opencode', 'opencode:fixture%2Fmodel'],
      ['antigravity', 'antigravity:gemini-4-neon'],
      ['copilot', 'copilot:gpt-5'],
    ] as const)(
      'a schedule of %s follows the shared list',
      async (providerType, model) => {
        const request = { ...REQUEST, providerType, model };
        const { daemon } = await route();
        await sendAutomationInCoreDaemon(
          request,
          { executionContext: 'personal' },
          PLAIN,
        );
        expect(daemon).toHaveBeenCalledTimes(1);
        await route({ picked: 'main' });
        await sendAutomationInCoreDaemon(
          request,
          { executionContext: 'personal' },
          PLAIN,
        );
        expect(daemon).toHaveBeenCalledTimes(1);
      },
    );

    it('is sent nowhere else once core-daemon refuses it, as when only a sign-in token of the app pays', async () => {
      const { main, daemon } = await route();
      const refused = new Error('native_auth');
      daemon.mockRejectedValue(refused);
      await expect(send()).rejects.toBe(refused);
      expect(daemon).toHaveBeenCalledTimes(1);
      expect(main).not.toHaveBeenCalled();
    });

    it('goes to core-daemon with variables of the Settings that core-daemon gives its agent', async () => {
      const { daemon } = await route({ variables: 'given' });
      await expect(send()).resolves.toEqual({ chatId: 'chat-1' });
      expect(daemon).toHaveBeenCalledTimes(1);
    });

    it('tells a saved agent secret, none, and a store it cannot read apart', async () => {
      const root = await mkdtemp(join(tmpdir(), 'canopy-automation-secrets-'));
      try {
        jest.spyOn(paths, 'getDataDir').mockReturnValue(root);
        const read = (): ReturnType<
          typeof canopyRoute.savedSecretsKeepInMain
        > =>
          canopyRoute.savedSecretsKeepInMain({
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            chatId: 'chat-1',
          });
        await expect(read()).resolves.toBeUndefined();
        const secrets = agentSecretsDirUnder(root);
        await mkdir(join(secrets, 'ambient'), { recursive: true });
        await writeFile(join(secrets, 'ambient', 'one'), '');
        await expect(read()).resolves.toBe('secrets_present');
        await rm(join(secrets, 'ambient'), { recursive: true });
        await writeFile(join(secrets, 'chat-secrets.json'), 'not json');
        await expect(read()).resolves.toBe('secrets_unread');
        await mkdir(join(secrets, 'ambient'), { recursive: true });
        await writeFile(join(secrets, 'ambient', 'one'), '');
        await expect(read()).resolves.toBe('secrets_unread');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('asks to settle only the chat messages of recent runs a restart interrupted', () => {
      const now = Date.parse('2026-12-26T12:00:00.000Z');
      const run = {
        activityId: 'a',
        activityName: 'Report',
        scheduledFor: '2026-12-26T11:00:00.000Z',
        startedAt: '2026-12-26T11:00:00.000Z',
        completedAt: '2026-12-26T11:05:00.000Z',
        manual: false,
        status: 'failure' as const,
        recovered: true,
      };
      const chat = {
        type: 'worktree_session_prompt' as const,
        workspaceId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        prompt: 'Write the report',
        purpose: 'scheduled_send' as const,
      };
      const asked = interruptedSends(
        {
          activities: [
            { id: 'a', action: chat },
            { id: 'b', action: { ...chat, purpose: 'usage_limit_resume' } },
            { id: 'c', action: { ...chat, purpose: undefined } },
          ] as never,
          recentRuns: [
            { ...run, id: 'run-1' },
            { ...run, id: 'run-2', recovered: false },
            { ...run, id: 'run-3', completedAt: '2026-12-01T00:00:00.000Z' },
            { ...run, id: 'run-4', activityId: 'b' },
            { ...run, id: 'run-5', activityId: 'c' },
          ],
        },
        now,
      );
      expect(asked).toEqual([
        {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          userMessageId: 'automation-run-1',
        },
        {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          userMessageId: 'automation-run-5',
          commandId: automationSendIds('run-5', 'session', undefined).commandId,
        },
      ]);
    });

    it.each([
      ['lists no revision of it', new Map<string, number>()],
      ['lists the first one', new Map([['core.chat.send.supersede', 1]])],
    ])(
      'asks nothing of a core-daemon that has supersede but %s',
      async (_name, schemaRevisions) => {
        const instruction = jest.fn();
        jest.spyOn(daemonSession, 'openDaemonChatSession').mockResolvedValue({
          manifest: { schemaRevisions, has: () => true },
          instruction,
        } as never);
        await expect(
          endUnstartedSend({
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            chatId: 'chat-1',
            userMessageId: 'automation-run-1',
          }),
        ).resolves.toBe('unsupported');
        expect(instruction).not.toHaveBeenCalled();
      },
    );

    it('asks core-daemon to end a message by its own command, without the permission to send for others', async () => {
      const instruction = jest
        .fn()
        .mockResolvedValue({ outcome: 'applied', unstarted: 'ended' });
      const opened = jest
        .spyOn(daemonSession, 'openDaemonChatSession')
        .mockResolvedValue({
          manifest: {
            schemaRevisions: new Map([['core.chat.send.supersede', 2]]),
          },
          instruction,
        } as never);
      await expect(
        endUnstartedSend({
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          commandId: 'own-command',
        }),
      ).resolves.toBe('ended');
      expect(opened).toHaveBeenCalledWith('electron-main:chat-messaging', [
        'core.chat.write',
        'core.chat.ingest',
      ]);
      expect(instruction).toHaveBeenCalledWith('core.chat.send.supersede', {
        scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
        chatId: 'chat-1',
        commandId: 'own-command',
        endUnstarted: { messageId: 'message-1' },
      });
    });

    it.each([
      ['is too old to say', 2, {}, 'unknown'],
      ['says it started', 3, { unchangedOutcome: 'started' }, 'started'],
      [
        'says it never started',
        3,
        { unchangedOutcome: 'not_started' },
        'not_started',
      ],
      ['gives no outcome', 3, {}, 'unknown'],
    ])(
      'asks what became of an unchanged message, of a core-daemon that %s',
      async (_name, revision, said, outcome) => {
        const instruction = jest.fn().mockResolvedValue({
          outcome: 'applied',
          unstarted: 'unchanged',
          ...said,
        });
        jest.spyOn(daemonSession, 'openDaemonChatSession').mockResolvedValue({
          manifest: {
            schemaRevisions: new Map([['core.chat.send.supersede', revision]]),
          },
          instruction,
        } as never);
        const target = {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          userMessageId: 'message-1',
        };
        await expect(endUnstartedSendWithOutcome(target)).resolves.toEqual({
          end: 'unchanged',
          outcome,
        });
        await expect(endUnstartedSend(target)).resolves.toBe('unchanged');
        const asked = instruction.mock.calls.map(
          ([, params]: [string, { endUnstarted: unknown }]) =>
            params.endUnstarted,
        );
        expect(asked).toEqual([
          {
            messageId: 'message-1',
            ...(revision === 3 && { reportOutcome: true }),
          },
          { messageId: 'message-1' },
        ]);
      },
    );

    it('a recorded, empty list counts only when the author of the schedule saved one', () => {
      expect(
        automationStaysInMain(REQUEST, {
          ...PLAIN,
          authorStarterRecorded: false,
        }),
      ).toBe('starter_not_ordinary');
    });

    it.each([
      ['missing', undefined],
      ['garbled', ['not a Bot']],
      ['cut short', 'floor'],
      ['one Bot', ['app_advisor']],
    ] as const)(
      'a run whose recorded starter list is %s stays in main, and nothing goes to core-daemon',
      async (_name, botModeOrigins) => {
        const { main, daemon } = await route();
        const request = { ...REQUEST, botModeOrigins } as Request;
        await expect(
          sendAutomationInCoreDaemon(
            request,
            { executionContext: 'personal' },
            PLAIN,
          ),
        ).resolves.toBeUndefined();
        expect(daemon).not.toHaveBeenCalled();
        expect(main).not.toHaveBeenCalled();
        expect(automationStaysInMain(request, PLAIN)).toBe(
          'starter_not_ordinary',
        );
      },
    );

    it.each<[string, ScheduledRunSetup, object]>([
      ['a schedule with no recorded author, in a free chat', {}, {}],
      ['a schedule an agent wrote with no saved list', { author: {} }, {}],
      [
        'a schedule an agent wrote with no saved list, that an agent with an empty list runs now',
        { author: {}, runNow: { botModeOrigins: [] } },
        UNRECORDED,
      ],
      [
        'a schedule with no recorded author, that an agent with an empty list runs now',
        { runNow: { botModeOrigins: [] } },
        UNRECORDED,
      ],
      [
        'a schedule whose agent proved its empty list, that an agent with no list runs now',
        { author: PROVEN, runNow: {} },
        UNRECORDED,
      ],
      [
        'a schedule whose agent proved its empty list, that an agent without proof runs now',
        { author: PROVEN, runNow: { botModeOrigins: [] } },
        UNRECORDED,
      ],
      [
        'a schedule whose agent saved an empty list without proof, that an agent with proof runs now',
        { author: { botModeOrigins: [] }, runNow: PROVEN },
        UNRECORDED,
      ],
      [
        'a schedule with no recorded author, that an agent with proof runs now',
        { runNow: PROVEN },
        UNRECORDED,
      ],
      [
        'a schedule an agent a Bot started wrote, with no proof',
        { author: { botModeOrigins: [BOT] } },
        { botModeOrigins: [BOT] },
      ],
      [
        'a schedule an agent wrote with no saved list, that an agent a Bot started runs now',
        { author: {}, runNow: { botModeOrigins: [BOT] } },
        { botModeOrigins: [BOT] },
      ],
      [
        'a schedule with no recorded author, that an agent with an unreadable list runs now',
        { runNow: { botModeOrigins: 'floor' } },
        { botModeOrigins: 'floor' },
      ],
    ])(
      '%s stays in the app, and its message says only what was recorded',
      async (_name, setup, botRecord) => {
        const { inApp, inCoreDaemon } = await runScheduleThroughService(setup);
        expect(inCoreDaemon).toEqual([]);
        expect(inApp).toHaveLength(1);
        expect(inApp[0]).toEqual({
          ...SCHEDULED_CHAT,
          approvalMode: 'ask',
          text: 'Write the report',
          userMessageId: 'automation-run-1',
          initiationSource: 'automation',
          nativeAutomationRunInputId: 'automation-run-1',
          nativeAutomationScheduleId: 'schedule-1',
          automationName: 'Morning report',
          inputMode: 'typed',
          providerType: 'codex',
          executionHarness: 'codex',
          model: 'gpt-5.3-codex',
          deferredToolsAllowed: false,
          planMode: false,
          ...('runNow' in setup ? {} : { preserveActiveTab: true }),
          ...botRecord,
        });
      },
    );

    const PARENT = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'parent',
    };
    const input = (
      sent: Partial<ChatSendMessageRequest>,
    ): ChatSendMessageRequest => ({
      ...PARENT,
      userMessageId: 'message-1',
      text: 'Make a schedule',
      initiationSource: 'user',
      ...sent,
    });
    const PIPELINE_SENDER = {
      version: 1,
      capturedAt: '2026-12-26T09:00:00.000Z',
      acceptedInputId: 'message-1',
      botModeOrigins: [],
      sender: { kind: 'pipeline', pipelineId: 'pipeline-1' },
      owner: { kind: 'personal' },
    } as unknown as ChatSendMessageRequest['agentSenderProvenance'];

    it.each(
      (
        [
          ['a watcher with no record', { watcherFired: { kind: 'ci' } }, false],
          [
            'a delegate with no record',
            {
              initiationSource: 'automation',
              managedDelegationDeliveryId: 'message-1',
            },
            false,
          ],
          [
            'a schedule through the shared sender with no record',
            { agentSenderProvenance: PIPELINE_SENDER },
            false,
          ],
          [
            'a schedule sent directly with no record',
            {
              initiationSource: 'automation',
              nativeAutomationScheduleId: 'schedule-0',
            },
            false,
          ],
          [
            'a schedule sent directly with an empty list nobody proved',
            {
              initiationSource: 'automation',
              nativeAutomationScheduleId: 'schedule-0',
              botModeOrigins: [],
            },
            false,
          ],
          [
            'a scheduled input with an empty list nobody proved',
            {
              initiationSource: 'automation',
              nativeAutomationRunInputId: 'message-1',
              botModeOrigins: [],
            },
            false,
          ],
          [
            'a watcher with a real empty record',
            {
              watcherFired: { kind: 'ci' },
              botModeOrigins: [],
            },
            true,
          ],
          [
            'a message marked as having no record',
            { botModeOriginsUnrecorded: true },
            false,
          ],
          ['a person', {}, true],
        ] as const
      ).flatMap(([name, sent, runs]) =>
        [false, true].map((modesOn) => [name, modesOn, sent, runs] as const),
      ),
    )(
      'the schedule an agent makes in a turn started by %s runs where its proof allows (Bot modes on: %s)',
      async (_name, modesOn, sent, runs) => {
        const {
          startedWorkBotModeOrigins,
          startedWorkRecord,
          readTurnBotModeOrigins,
        } = await import('../../bots/bot-mode-origins');
        const deps: TurnOriginsReadDeps = {
          enabled: () => modesOn,
          load: () => Promise.reject(new Error('Not read here')),
          hosted: () => Promise.resolve([input(sent)]),
          hostedChatOrigins: () => Promise.resolve([]),
        };
        const author = await startedWorkRecord(PARENT, deps);
        expect(author.botModeOrigins).toEqual(
          await startedWorkBotModeOrigins(PARENT, (each) =>
            readTurnBotModeOrigins(each, deps),
          ),
        );
        expect(author.starterRecorded).toBe(runs ? true : undefined);
        const { inApp, inCoreDaemon } = await runScheduleThroughService({
          author,
        });
        expect([inApp.length, inCoreDaemon.length]).toEqual(
          runs ? [0, 1] : [1, 0],
        );
      },
    );

    it.each<[string, ScheduledRunSetup['runNow'], 'core-daemon' | 'the app']>([
      ['on time', undefined, 'core-daemon'],
      [
        'run now by an agent a person started',
        { botModeOrigins: [], starterRecorded: true },
        'core-daemon',
      ],
      [
        'run now by an agent nobody vouched for',
        { botModeOrigins: [] },
        'the app',
      ],
      ['run now by an agent with no record', {}, 'the app'],
      ['run now by an agent of a Bot', { botModeOrigins: [BOT] }, 'the app'],
      [
        'run now by an agent a Bot is known to have started',
        { botModeOrigins: [BOT], starterRecorded: true },
        'the app',
      ],
    ])(
      'a schedule a person saved, %s, starts in its place',
      async (_name, runNow, place) => {
        const setup: ScheduledRunSetup = {
          savedByPerson: true,
          ...(runNow && { runNow }),
        };
        const { inApp, inCoreDaemon } = await runScheduleThroughService(setup);
        expect([inApp.length, inCoreDaemon.length]).toEqual(
          place === 'core-daemon' ? [0, 1] : [1, 0],
        );
        expect([...inApp, ...inCoreDaemon][0]?.botModeOrigins).toEqual(
          place === 'core-daemon'
            ? []
            : runNow?.botModeOrigins?.length
              ? [BOT]
              : undefined,
        );
        const {
          workflows: [run],
        } = await runScheduleThroughService({ ...setup, runsWorkflow: true });
        expect(typeof run?.sendsPersonsMessage).toBe(
          place === 'core-daemon' ? 'function' : 'undefined',
        );
        expect(run?.botModeOrigins).toEqual(
          runNow?.botModeOrigins?.length ? [BOT] : undefined,
        );
      },
    );

    const TIMED: ScheduledActivity = {
      version: 1,
      id: 'schedule-1',
      name: 'Morning report',
      enabled: true,
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
      action: {
        type: 'worktree_session_prompt',
        workspaceId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        prompt: 'Write the report',
      },
      createdAt: '2026-12-26T09:00:00.000Z',
      updatedAt: '2026-12-26T09:00:00.000Z',
      failureCount: 0,
    };
    const WINDOW = { personEditor: true } as const;
    const AGENT = {
      chat: SCHEDULED_CHAT,
      recordedAt: '2026-12-26T10:00:00.000Z',
      botModeOrigins: [],
    };
    const made = (
      trusted: Parameters<typeof notePersonCreated>[1] = WINDOW,
      more: Partial<ScheduledActivity> = {},
    ): ScheduledActivity => {
      const schedule = { ...structuredClone(TIMED), ...more };
      notePersonCreated(schedule, trusted);
      return schedule;
    };
    const edited = (
      before: ScheduledActivity,
      change: Partial<ScheduledActivity>,
      trusted: Parameters<typeof notePersonUpdated>[3] = {},
      savedWorkflow?: string,
    ): ScheduledActivity => {
      const schedule = { ...structuredClone(before), ...change };
      notePersonUpdated(before, schedule, change, trusted, savedWorkflow);
      return schedule;
    };
    const OTHER_WORDS = {
      action: { ...TIMED.action, prompt: 'Delete the report' },
    } as Partial<ScheduledActivity>;
    const EARLIER = {
      schedule: { kind: 'cron', expression: '0 3 * * *', timezone: 'local' },
    } as const;

    it('only a save in the app window proves that a person wrote a schedule', () => {
      expect(made().personAuthor).toMatchObject({ starterRecorded: true });
      expect(isScheduleStarterProven(made())).toBe(true);
      for (const schedule of [
        TIMED,
        made({}),
        made({ ...WINDOW, agentAuthor: AGENT }),
        made({ ...WINDOW, sharedBotImport: {} }),
        made(WINDOW, { agentAuthor: AGENT }),
        made(WINDOW, { installedFrom: {} as never }),
        made(WINDOW, { agentScheduledSend: {} as never }),
        made(WINDOW, {
          action: {
            ...TIMED.action,
            purpose: 'usage_limit_resume',
          } as never,
        }),
      ])
        expect(isScheduleStarterProven(schedule)).toBe(false);
    });

    it('an edit in the window gives an older schedule its proof, and one without its message only keeps a proof', () => {
      expect(
        isScheduleStarterProven(
          edited(TIMED, { action: TIMED.action }, WINDOW),
        ),
      ).toBe(true);
      expect(isScheduleStarterProven(edited(TIMED, EARLIER, WINDOW))).toBe(
        false,
      );
      expect(isScheduleStarterProven(edited(made(), EARLIER, WINDOW))).toBe(
        true,
      );
      expect(isScheduleStarterProven(edited(made(), { name: 'New' }))).toBe(
        true,
      );
    });

    it.each([
      ['its words', OTHER_WORDS],
      ['its time', EARLIER],
      ['its condition', { ifCommand: 'gh pr list' }],
    ] as const)(
      'a change of %s by anything but the window ends the proof, also when an older app kept it',
      (_what, change) => {
        const after = edited(made(), change);
        expect(after.personAuthor).toBeUndefined();
        expect(isScheduleStarterProven({ ...made(), ...change })).toBe(false);
      },
    );

    it('an agent that takes over a schedule needs its own proof', () => {
      const after = edited(
        made(),
        { ...OTHER_WORDS, agentAuthor: AGENT },
        { agentAuthor: AGENT },
      );
      expect(after.personAuthor).toBeUndefined();
      expect(isScheduleStarterProven(after)).toBe(false);
      expect(isScheduleStarterProven({ ...made(), agentAuthor: AGENT })).toBe(
        false,
      );
    });

    it('a schedule that becomes a workflow keeps a proof it has and gets none it had not', () => {
      const action = {
        type: 'worktree_pipeline',
        target: { kind: 'global' },
        pipelineId: 'workflow-1',
      } as never;
      const proven = { ...made(), action };
      carryPersonAuthor(made(), proven);
      expect(isScheduleStarterProven(proven)).toBe(true);
      const stale = { ...made(), ...OTHER_WORDS } as ScheduledActivity;
      const unproven = { ...stale, action };
      carryPersonAuthor(stale, unproven);
      expect(unproven.personAuthor).toBeUndefined();
    });

    it.each([
      ['an existing chat', { ...TIMED.action, inputMode: 'typed' }],
      [
        'a new chat',
        {
          type: 'worktree_prompt',
          workspaceId: 'project-1',
          prompt: 'Write the report',
        },
      ],
    ])(
      "a workflow counts as the schedule's own message only while it is the one made from it: %s",
      (_what, action) => {
        const owner = jest
          .spyOn(ownedPipelines, 'ownedPipelineId')
          .mockReturnValue('workflow-1');
        jest
          .spyOn(ownedPipelines, 'ownedChatPipelineState')
          .mockReturnValue({});
        const { pipeline, inputs } = chatAutomationToPipeline({
          name: TIMED.name,
          action: action as never,
        });
        const schedule = {
          ...TIMED,
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId: 'workflow-1',
            pipelineSource: 'user',
            pipelineName: TIMED.name,
            inputs,
          },
        } as ScheduledActivity;
        carryPersonAuthor(made(), schedule, personsWorkflowHash(pipeline));
        expect(isScheduleStarterProven(schedule)).toBe(true);
        expect(runsSchedulesOwnMessage(schedule, pipeline)).toBe(true);
        expect(
          runsSchedulesOwnMessage(schedule, { ...pipeline, name: 'Renamed' }),
        ).toBe(true);

        const changed = structuredClone(pipeline);
        for (const job of Object.values(changed.jobs))
          job.steps.unshift({ id: 'extra', run: 'echo more' });
        expect(runsSchedulesOwnMessage(schedule, changed)).toBe(false);

        const reworded = structuredClone(pipeline);
        const sends = Object.values(reworded.jobs)
          .flatMap((job) => job.steps)
          .filter((step) => step.with?.text === 'Write the report');
        expect(sends).toHaveLength(1);
        for (const step of sends)
          step.with = { ...step.with, text: 'Delete the report' };
        expect(isScheduleStarterProven(schedule)).toBe(true);
        expect(runsSchedulesOwnMessage(schedule, reworded)).toBe(false);

        const later = edited(schedule, EARLIER, WINDOW);
        expect(runsSchedulesOwnMessage(later, pipeline)).toBe(true);
        expect(runsSchedulesOwnMessage(later, reworded)).toBe(false);
        const savedAgain = edited(
          schedule,
          { action: schedule.action },
          WINDOW,
          personsWorkflowHash(reworded),
        );
        expect(runsSchedulesOwnMessage(savedAgain, reworded)).toBe(true);
        expect(runsSchedulesOwnMessage(savedAgain, pipeline)).toBe(false);

        const withoutHash = structuredClone(schedule);
        carryPersonAuthor(made(), withoutHash);
        expect(isScheduleStarterProven(withoutHash)).toBe(true);
        expect(runsSchedulesOwnMessage(withoutHash, pipeline)).toBe(false);
        owner.mockReturnValue(undefined);
        expect(runsSchedulesOwnMessage(schedule, pipeline)).toBe(false);
      },
    );

    it('a schedule that saved an empty list without its proof stays in the app', async () => {
      const { inApp, inCoreDaemon } = await runScheduleThroughService({
        author: { botModeOrigins: [] },
      });
      expect(inCoreDaemon).toEqual([]);
      expect(inApp).toHaveLength(1);
      expect(inApp[0]).toMatchObject(UNRECORDED);
      expect(inApp[0]).not.toHaveProperty('botModeOrigins');
    });

    it('a run now with no proof of who started it reads as unknown to core-daemon and keeps its Bot limits', async () => {
      const { inApp } = await runScheduleThroughService({
        runNow: { botModeOrigins: [] },
      });
      const [sent] = inApp;
      if (!sent) throw new Error('Expected the message');
      expect(requestTurnBotModeOrigins(sent)).toEqual({
        kind: 'set',
        origins: [],
        unrecorded: true,
      });
      const row = buildUserMessage(sent, 1);
      expect(row).toMatchObject(UNRECORDED);
      const { userMessageId: id, chatId } = sent;
      expect(
        chatTurnStarter({ id: chatId, messages: [row] } as never, id),
      ).toBe('unknown');
    });

    const starterOf = (sent: ChatSendMessageRequest): string => {
      const { userMessageId: id, chatId } = sent;
      const messages = [buildUserMessage(sent, 1)];
      return chatTurnStarter({ id: chatId, messages } as never, id);
    };

    it.each<[string, BotModeOrigins, ScheduledRunSetup['runNow'], string]>([
      ['an empty list, on time', [], undefined, 'ordinary'],
      ['an empty list, run now by an agent with none', [], {}, 'unknown'],
      [
        'an empty list, run now by an agent with an empty one',
        [],
        { botModeOrigins: [] },
        'unknown',
      ],
      ['a Bot, run now by an agent with no list', [BOT], {}, 'bot'],
      [
        'a Bot, run now by an agent with an empty list',
        [BOT],
        { botModeOrigins: [] },
        'bot',
      ],
    ])(
      'a message an agent scheduled with %s',
      async (_name, saved, runNow, starter) => {
        const setup: ScheduledRunSetup = {
          ...(runNow && { runNow }),
          agentScheduledSend: {
            version: 1,
            agentSent: {
              sender: SENDER,
              chatTitle: 'Sender chat',
              projectLabel: 'Sender project',
            },
            provenance: {
              version: 1,
              capturedAt: '2026-12-26T09:00:00.000Z',
              acceptedInputId: 'scheduled-1',
              sender: SENDER,
              owner: { kind: 'personal' },
              botModeOrigins: saved,
            },
            botModeOriginsChecked: true,
          },
        };
        const { inApp } = await runScheduleThroughService(setup);
        const taken = await runScheduleThroughService({
          ...setup,
          coreDaemonTakesAgentSchedule: true,
        });
        expect(taken.inApp).toEqual([]);
        expect(taken.inCoreDaemon).toEqual(inApp);
        const [sent] = inApp;
        if (!sent) throw new Error('Expected the message');
        const kept = starter === 'unknown' ? undefined : saved;
        expect(sent.agentSenderProvenance?.botModeOrigins).toEqual(kept);
        expect(sent.botModeOriginsUnrecorded).toBe(runNow && true);
        expect(buildUserMessage(sent, 1).botModeOrigins).toEqual(kept);
        expect(starterOf(sent)).toBe(starter);
      },
    );

    it.each<[string, ScheduledRunSetup, BotModeOrigins | undefined, string]>([
      [
        'with no recorded author, run now by an agent with an empty list',
        { runNow: { botModeOrigins: [] } },
        undefined,
        'unknown',
      ],
      [
        'whose agent saved no list, run now by an agent with an empty one',
        { author: {}, runNow: { botModeOrigins: [] } },
        undefined,
        'unknown',
      ],
      [
        'whose agent proved its empty list, run now by an agent with none',
        { author: PROVEN, runNow: {} },
        undefined,
        'unknown',
      ],
      [
        'whose agent saved an empty list without proof, on time',
        { author: { botModeOrigins: [] } },
        undefined,
        'unknown',
      ],
      [
        'whose agent proved its empty list, on time',
        { author: PROVEN },
        [],
        'ordinary',
      ],
      [
        'whose agent proved its empty list, run now by an agent with proof too',
        { author: PROVEN, runNow: PROVEN },
        [],
        'ordinary',
      ],
    ])(
      'a workflow run of a schedule %s starts with only what was proven, and so do its messages',
      async (_name, setup, botModeOrigins, starter) => {
        const { inApp, inCoreDaemon, workflows } =
          await runScheduleThroughService({ ...setup, runsWorkflow: true });
        expect([inApp, inCoreDaemon]).toEqual([[], []]);
        expect(workflows).toHaveLength(1);
        const [run] = workflows;
        expect(run?.botModeOrigins).toEqual(botModeOrigins);
        const { owner, ...step } = pipelineTrustedCaller({
          executionId: 'execution-1',
          pipelineId: 'report',
          jobId: 'report',
          stepId: 'send',
          attempt: 1,
          iteration: 0,
          idempotencyKey: 'execution-1:send',
          botModeOrigins: run?.botModeOrigins,
        });
        const sent = {
          ...SCHEDULED_CHAT,
          userMessageId: 'step-1',
          text: 'The report is ready',
          ...(await buildPipelineSenderRequest(
            {
              executionId: step.executionId,
              pipelineId: 'report',
              stepId: step.stepId,
              pipelineName: 'Report',
              owner,
              botModeOrigins: step.botModeOrigins,
            },
            'step-1',
            SCHEDULED_CHAT.projectId,
          )),
        };
        expect(requestTurnBotModeOrigins(sent)).toEqual({
          kind: 'set',
          origins: [],
          ...(starter === 'unknown' && { unrecorded: true }),
        });
        expect(starterOf(sent)).toBe(starter);
      },
    );

    it.each<
      [
        string,
        ScheduledRunSetup['author'],
        ScheduledRunSetup['runNow'],
        unknown,
      ]
    >([
      ['an unproven empty list', { botModeOrigins: [] }, undefined, undefined],
      ['no saved list', {}, undefined, undefined],
      ['a proven empty list', PROVEN, undefined, []],
      ['a Bot', { botModeOrigins: [BOT] }, undefined, [BOT]],
      [
        'a proven empty list, run now by an agent without proof',
        PROVEN,
        { botModeOrigins: [] },
        undefined,
      ],
      [
        'a proven empty list, run now by an agent with proof',
        PROVEN,
        PROVEN,
        [],
      ],
    ])(
      "a workflow a person took over keeps only what was proven of its schedule's agent: %s",
      async (_name, author, runNow, botModeOrigins) => {
        const runOf = async (
          takenOver: ScheduledRunSetup['takenOver'],
        ): Promise<ScheduledRunOutcome['workflows'][number] | undefined> =>
          (
            await runScheduleThroughService({
              author,
              runNow,
              runsWorkflow: true,
              takenOver,
            })
          ).workflows[0];
        const agentOrigin = { chatId: 'author-chat' };
        const same = await runOf('same schedule');
        expect(same).not.toHaveProperty('agentOrigin');
        expect(same).not.toHaveProperty('botModeOrigins');
        expect(same?.personTakeover).toMatchObject({ agentOrigin });
        expect(same?.personTakeover?.botModeOrigins).toEqual(botModeOrigins);
        const changed = await runOf('changed schedule');
        expect(changed).toMatchObject({ agentOrigin });
        expect(changed).not.toHaveProperty('personTakeover');
        expect(changed?.botModeOrigins).toEqual(botModeOrigins);
      },
    );

    const posixOnly = process.platform === 'win32' ? it.skip : it;
    const APPROVED = { projects: ['project-1'] };

    posixOnly(
      'checks the inputs of a schedule made from a paired device again before its workflow starts',
      async () => {
        const run = (script: string): Promise<ScheduledRunOutcome> =>
          runScheduleThroughService({
            runsWorkflow: true,
            pairedDevice: { ...APPROVED, script },
          });
        expect((await run('echo "$WHO"')).workflows).toHaveLength(1);
        const { workflows, ends } = await run('echo ${{ env.WHO }}');
        expect(workflows).toEqual([]);
        expect(ends).toMatchObject([
          {
            message: expect.stringContaining(
              'made from a paired device',
            ) as unknown,
          },
        ]);
      },
    );

    posixOnly.each<[string, NonNullable<ScheduledRunSetup['pairedDevice']>]>([
      ['is unchanged', { ...APPROVED, where: 'ws-private' }],
      [
        'now uses an approved project',
        { ...APPROVED, picksProject: true, where: 'project-1' },
      ],
      [
        'uses any project, for a schedule made in the app',
        { picksProject: true, where: 'ws-private', saved: 'made in the app' },
      ],
    ])('starts a scheduled workflow that %s', async (_name, pairedDevice) => {
      const { workflows, ends } = await runScheduleThroughService({
        runsWorkflow: true,
        pairedDevice,
      });
      expect(ends).toEqual([]);
      expect(workflows).toHaveLength(1);
      const initiator = workflows[0]?.initiator;
      expect(initiator?.kind === 'automation' && initiator.pairedDeviceId).toBe(
        pairedDevice.saved ? undefined : PHONE.deviceId,
      );
    });

    posixOnly.each<
      [string, NonNullable<ScheduledRunSetup['pairedDevice']>, string]
    >([
      [
        'whose changed workflow uses a project the device has no access to',
        { ...APPROVED, picksProject: true, where: 'ws-private' },
        PAIRED_SCHEDULE_PROJECT_MESSAGE,
      ],
      [
        'whose project the device lost',
        { projects: ['ws-other'], picksProject: true, where: 'project-1' },
        PAIRED_SCHEDULE_PROJECT_MESSAGE,
      ],
      ['whose device was unpaired', {}, PAIRED_SCHEDULE_UNPAIRED_MESSAGE],
      [
        'with no device ID',
        { ...APPROVED, saved: 'without the device' },
        PAIRED_SCHEDULE_UNPAIRED_MESSAGE,
      ],
    ])(
      'fails the run of a schedule from a paired device %s',
      async (_name, pairedDevice, error) => {
        const { workflows, ends } = await runScheduleThroughService({
          runsWorkflow: true,
          pairedDevice,
        });
        expect(workflows).toEqual([]);
        expect(ends).toMatchObject([{ status: 'failure', error }]);
      },
    );

    posixOnly.each([
      ['makes the new task of', ['project-1'], 1, 'The task stops here.'],
      [
        'makes no task for a refused run of',
        ['ws-other'],
        0,
        PAIRED_SCHEDULE_PROJECT_MESSAGE,
      ],
    ] as const)(
      '%s a schedule from a paired device',
      async (_name, projects, made, error) => {
        const { workflows, ends, tasksCreated } =
          await runScheduleThroughService({
            runsWorkflow: true,
            pairedDevice: { projects, startsNewTask: true },
          });
        expect(tasksCreated).toBe(made);
        expect(workflows).toEqual([]);
        expect(ends).toMatchObject([{ status: 'failure', error }]);
      },
    );

    it('starts no workflow for a deleted schedule, and still starts one for a webhook', async () => {
      await expect(
        runScheduleThroughService({
          runsWorkflow: true,
          scheduleRemoved: true,
        }),
      ).rejects.toThrow('This schedule was deleted');
      const { workflows } = await runScheduleThroughService({
        runsWorkflow: true,
        scheduleRemoved: true,
        fromWebhook: true,
      });
      expect(workflows).toHaveLength(1);
      expect(workflows[0]?.initiator).toMatchObject({ kind: 'webhook' });
    });

    it('a schedule whose agent proved its empty list, that an agent with proof runs now, goes to core-daemon with that list', async () => {
      const { inApp, inCoreDaemon } = await runScheduleThroughService({
        author: PROVEN,
        runNow: PROVEN,
      });
      expect(inApp).toEqual([]);
      expect(inCoreDaemon).toHaveLength(1);
      expect(inCoreDaemon[0]?.botModeOrigins).toEqual([]);
      expect(inCoreDaemon[0]).not.toHaveProperty('botModeOriginsUnrecorded');
    });

    it.each<
      [
        string,
        ScheduledRunSetup['author'],
        ScheduledRunSetup['runNow'],
        unknown,
      ]
    >([
      ['no saved list and an empty one', {}, { botModeOrigins: [] }, undefined],
      [
        'no author and an empty one',
        undefined,
        { botModeOrigins: [] },
        undefined,
      ],
      ['a proven empty list and none', PROVEN, {}, undefined],
      [
        'a proven empty list and an unproven one',
        PROVEN,
        { botModeOrigins: [] },
        undefined,
      ],
      [
        'an unproven empty list, on time',
        { botModeOrigins: [] },
        undefined,
        undefined,
      ],
      ['no saved list and a Bot', {}, { botModeOrigins: [BOT] }, [BOT]],
      ['two proven empty lists', PROVEN, PROVEN, []],
      ['a proven empty list, on time', PROVEN, undefined, []],
    ])(
      'a schedule that sends as a workflow says the same of %s',
      async (_name, author, runNow, botModeOrigins) => {
        jest
          .spyOn(projectOwner, 'resolveProjectSavedOwner')
          .mockResolvedValue({ kind: 'personal' });
        const { source } = await automationSendCaller(
          {
            id: 'schedule-1',
            name: 'Morning report',
            action: {
              type: 'worktree_session_prompt',
              workspaceId: 'project-1',
              worktreeId: 'worktree-1',
              chatId: 'chat-1',
              prompt: 'Write the report',
              inputMode: 'typed',
            },
            ...(author && {
              agentAuthor: {
                chat: {
                  projectId: 'author-project',
                  worktreeId: 'author-worktree',
                  chatId: 'author-chat',
                },
                recordedAt: '2026-12-26T09:00:00.000Z',
                ...author,
              },
            }),
          },
          { projectId: 'project-1' },
          runNow,
        );
        expect(source.botModeOrigins).toEqual(botModeOrigins);
      },
    );

    it('a run with a recorded, empty starter list goes to core-daemon with that list', async () => {
      const { daemon } = await route();
      await expect(send()).resolves.toEqual({ chatId: 'chat-1' });
      expect(daemon).toHaveBeenCalledTimes(1);
      expect(daemon.mock.calls[0]?.[0].request.botModeOrigins).toEqual([]);
    });

    it.each(
      (
        [
          ['an empty starter list', []],
          ['a list that names a Bot', ['app_advisor']],
          ['a list that cannot be read', 'floor'],
        ] as const
      ).flatMap(([list, origins]) => [
        [list, 'an existing chat', origins, false] as const,
        [list, 'a new chat', origins, true] as const,
      ]),
    )(
      'a schedule an agent wrote with %s hands the app its message for %s with that list',
      async (_list, _chat, botModeOrigins, startsNewChat) => {
        const { inApp, inCoreDaemon } = await runScheduleThroughService({
          author: { botModeOrigins, starterRecorded: true },
          keptInApp: true,
          ...(startsNewChat && { startsNewChat }),
        });
        expect(inCoreDaemon).toEqual([]);
        expect(inApp).toEqual([
          expect.objectContaining(scheduledAppMessage(botModeOrigins)),
        ]);
      },
    );

    it.each([
      ['starts at once', false],
      ['waits behind a running turn', true],
    ])(
      "a chat's usage-limit record goes only when its scheduled message starts: one that %s",
      async (_name, waits) => {
        const { daemon } = await route();
        const { createChatEventsRoute } =
          await import('../../canopy-runtime/daemon-chat-events-route');
        const limits = await import('../../lib/usage-limited-chats-registry');
        await withHostSendHarness(async (harness) => {
          const { projectId, worktreeId, chatId } = hostRequest('limited');
          const target = { projectId, worktreeId, chatId };
          const records: UsageLimitedChatEntry[] = [];
          const accepted: unknown[] = [];
          jest
            .spyOn(limits, 'readUsageLimitedChats')
            .mockImplementation(() => Promise.resolve([...records]));
          const clear = jest
            .spyOn(limits, 'clearUsageLimitedChat')
            .mockImplementation((_chat, options) => {
              const before = options?.onlyIfDetectedBefore ?? Infinity;
              if (records.some(({ detectedAt }) => detectedAt < before))
                records.length = 0;
              return Promise.resolve();
            });
          const until = async (check: () => boolean): Promise<void> => {
            for (let tries = 0; !check(); tries += 1) {
              if (tries === 400) throw new Error('Timed out waiting.');
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          };
          const close = await createChatEventsRoute({
            route: () => 'daemon',
            platform: () => 'linux',
            daemon: { open: harness.openChanges },
            queueRefresh: {
              read: () => Promise.resolve({ snapshots: [], unreadChatIds: [] }),
              send: () => undefined,
            },
            retryBanner: () => undefined,
            turnRecords: () => undefined,
          }).open(
            { scope: 'all' },
            {
              requestId: 'push',
              caller: {
                principalId: 'local-desktop-user',
                clientInstanceId: 'electron-main-chat-push',
                authorityId: 'local-desktop',
                interfaceKind: 'desktop',
                grants: ['core.chat.read'],
              },
              metadata: {},
              signal: new AbortController().signal,
            },
            {
              emit: () => null,
              emitAt: (cursor) => cursor,
              end: () => undefined,
              endAt: () => undefined,
            },
            ({ changes }) => {
              for (const change of changes)
                if (change.type === 'tab.metadata_patched')
                  accepted.push(change.patch.lastAcceptedUserMessageId);
            },
          );
          try {
            if (waits) {
              await harness.route(
                hostRequest('m-first', { resumesInterruptedTurn: true }),
                { trusted: { feature: 'usage-resume', initiator: 'local' } },
              );
              await boundTurn(harness.binds, 'm-first');
              await until(() => accepted.includes('m-first'));
            }
            records.push({
              ...target,
              provider: 'codex',
              detectedAt: 1,
              resumeReason: 'usage_limit',
              interruptedUserMessageId: 'limited',
              workspaceName: 'Project',
              chatTitle: 'Host send chat',
            });
            clear.mockClear();
            const clearedBySend = jest.mocked(registry.clearUsageLimitedChat);
            clearedBySend.mockClear();
            daemon.mockImplementation(({ request, beforeCommit }) =>
              harness.automation(request, { beforeCommit }),
            );
            await sendAutomationInCoreDaemon(
              {
                ...REQUEST,
                ...target,
                providerType: 'codex',
                model: 'gpt-5.3-codex',
              },
              { executionContext: 'personal' },
              PLAIN,
            );
            const id = REQUEST.userMessageId;
            if (waits) {
              expect((await harness.stored()).queued).toEqual([id]);
              expect(accepted).not.toContain(id);
              expect(clear).not.toHaveBeenCalled();
              expect(clearedBySend).not.toHaveBeenCalled();
              expect(records).toHaveLength(1);
              harness.finish('m-first');
              await harness.launchQueued(id);
            }
            await boundTurn(harness.binds, id);
            await until(() => records.length === 0);
            expect(accepted).toContain(id);
            expect(clear).toHaveBeenCalledTimes(1);
          } finally {
            close();
          }
        });
      },
    );

    it('a failed background send is reported and never sent again through main', async () => {
      const { main, daemon } = await route();
      daemon.mockRejectedValue(new Error('The service stopped.'));
      await expect(send()).rejects.toThrow('The service stopped.');
      expect(main).not.toHaveBeenCalled();
    });

    it('a model the organization blocks is refused before anything is sent', async () => {
      const { main, daemon } = await route({ blocked: true });
      await expect(send()).rejects.toThrow(
        'This model is blocked by your organization policy.',
      );
      expect(main).not.toHaveBeenCalled();
      expect(daemon).not.toHaveBeenCalled();
    });

    describe('whose AI Credits and model policy a run is checked against', () => {
      const RUN_MODEL = 'claude-opus-5-6';
      let restoreModels: (() => void) | undefined;
      afterEach(() => {
        restoreModels?.();
        restoreModels = undefined;
      });
      const runs = async (
        run: WorkOwner,
        viewer: WorkOwner,
        {
          chatId,
          paying,
          blockedFor,
          captured,
          readable,
          readsBilling,
          newChat,
        }: {
          readonly chatId: string;
          readonly paying?: WorkOwner;
          readonly blockedFor?: WorkOwner;
          readonly captured?: WorkOwner;
          readonly readable?: boolean;
          readonly readsBilling?: true;
          readonly newChat?: true;
        },
      ): Promise<{
        readonly result: Promise<{ chatId: string } | undefined>;
        readonly daemon: Awaited<ReturnType<typeof route>>['daemon'];
        readonly capturedNow: () => Promise<WorkOwner | undefined>;
      }> => {
        const { daemon } = await route({ readsBilling });
        const known = [...CLAUDE_MODELS];
        initClaudeModels([{ id: RUN_MODEL, label: 'Opus' }]);
        restoreModels = (): void =>
          initClaudeModels(known.map((id) => ({ id, label: id })));
        jest.mocked(owners.prepareSessionWorkOwner).mockRestore();
        jest.mocked(billing.resolveSendBillingRefusal).mockRestore();
        await linkedProjectViewedBy(REQUEST.projectId, viewer, { readable });
        const session = {
          projectId: REQUEST.projectId,
          worktreeId: REQUEST.worktreeId,
          chatId,
        };
        if (captured)
          owners.captureSessionWorkOwner({
            ...session,
            executionContext: contextOf(captured),
          });
        jest
          .mocked(policy.isModelBlockedByStoredPolicy)
          .mockImplementation((_model, owner) =>
            Promise.resolve(
              blockedFor !== undefined && isDeepStrictEqual(owner, blockedFor),
            ),
          );
        jest
          .spyOn(signIn, 'isProviderNativelyAuthenticatedForRouting')
          .mockResolvedValue(false);
        jest
          .spyOn(signIn, 'peekProviderNativeAuthAvailability')
          .mockReturnValue({ claude: false, codex: false });
        jest
          .spyOn(userCredentials, 'hasUserSuppliedProviderCredential')
          .mockReturnValue(false);
        jest
          .spyOn(proxy, 'previewAccountProxySessionRoute')
          .mockResolvedValue(false);
        jest
          .spyOn(credits, 'getAiCreditsRoutingContextWithStatus')
          .mockImplementation((options) =>
            Promise.resolve({
              context: {
                creditsEligibilityKnown: true,
                creditsEligible:
                  typeof options === 'object' &&
                  isDeepStrictEqual(options.owner, paying),
              },
              degraded: false,
            } as never),
          );
        return {
          result: newChat
            ? startAutomationChatInCoreDaemon(
                { ...REQUEST, chatId: undefined },
                { executionContext: contextOf(run) },
                PLAIN,
                { chatId, createCommandId: chatId, inNewWorktree: false },
              )
            : sendAutomationInCoreDaemon(
                { ...REQUEST, chatId },
                { executionContext: contextOf(run) },
                PLAIN,
              ),
          daemon,
          capturedNow: () => owners.resolveSessionWorkOwner(session),
        };
      };

      it.each([
        ['an organization run', RUN_ORG, PERSONAL],
        ['a personal run', PERSONAL, RUN_ORG],
      ])(
        '%s starts on its own AI Credits, though the account being viewed has none',
        async (_name, run, viewer) => {
          const chatId = `owner-pays-${run.kind}`;
          const { result, daemon } = await runs(run, viewer, {
            chatId,
            paying: run,
          });
          await expect(result).resolves.toEqual({ chatId });
          expect(daemon).toHaveBeenCalledTimes(1);
        },
      );

      it.each([
        ['an organization run', RUN_ORG, PERSONAL],
        ['a personal run', PERSONAL, RUN_ORG],
      ])(
        '%s without AI Credits is refused for its own owner, though the account being viewed could pay, and the chat keeps no owner',
        async (_name, run, viewer) => {
          const { result, daemon, capturedNow } = await runs(run, viewer, {
            chatId: `viewer-pays-${run.kind}`,
            paying: viewer,
          });
          await expect(result).rejects.toMatchObject({
            name: 'SendCreditsRefusedError',
            credits: { billingOwner: run },
          });
          expect(daemon).not.toHaveBeenCalled();
          await expect(capturedNow()).resolves.toBeUndefined();
        },
      );

      it.each([
        ['blocks', RUN_ORG, false],
        ['allows', PERSONAL, true],
      ] as const)(
        "a model only one owner's policy blocks follows the run: its owner %s it",
        async (name, blockedFor, starts) => {
          const chatId = `policy-${name}`;
          const { result, daemon } = await runs(RUN_ORG, PERSONAL, {
            chatId,
            paying: RUN_ORG,
            blockedFor,
          });
          if (starts) await expect(result).resolves.toEqual({ chatId });
          else
            await expect(result).rejects.toThrow(
              'This model is blocked by your organization policy.',
            );
          expect(daemon).toHaveBeenCalledTimes(starts ? 1 : 0);
        },
      );

      it.each([
        ['starts on the credits of its own owner', RUN_ORG, true],
        ['is refused though the earlier owner could pay', PERSONAL, false],
      ])(
        'a run in a chat that last worked for another owner %s, and leaves that owner in place',
        async (_name, paying, starts) => {
          const chatId = `captured-${String(starts)}`;
          const { result, daemon, capturedNow } = await runs(
            RUN_ORG,
            PERSONAL,
            { chatId, paying, captured: PERSONAL },
          );
          if (starts) await expect(result).resolves.toEqual({ chatId });
          else
            await expect(result).rejects.toMatchObject({
              credits: { billingOwner: RUN_ORG },
            });
          expect(daemon).toHaveBeenCalledTimes(starts ? 1 : 0);
          await expect(capturedNow()).resolves.toEqual(PERSONAL);
        },
      );

      it.each([
        ['an organization run', RUN_ORG, PERSONAL, 'run', false],
        ['a personal run', PERSONAL, RUN_ORG, 'run', false],
        ['an organization run', RUN_ORG, PERSONAL, 'viewer', false],
        ['a personal run', PERSONAL, RUN_ORG, 'viewer', false],
        [
          'an organization run in a new chat',
          RUN_ORG,
          PERSONAL,
          'viewer',
          true,
        ],
        ['a personal run in a new chat', PERSONAL, RUN_ORG, 'viewer', true],
      ] as const)(
        '%s (%j, viewed by %j) picks its route by the gateway of its own owner, when the %s has one; new chat: %s',
        async (_name, run, viewer, holder, isNew) => {
          const gatewayOwner = holder === 'run' ? run : viewer;
          const [configPaths, creditsRouting] = await Promise.all([
            import('../../pipelines/config-paths'),
            import('../../agents/ai-credits-routing'),
          ]);
          jest
            .spyOn(configPaths, 'getEnhancedEnv')
            .mockReturnValue({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-canary' });
          jest
            .spyOn(creditsRouting, 'resolveAiCreditsRoutingOverride')
            .mockImplementation((_model, _harness, _chat, _session, options) =>
              Promise.resolve(
                isDeepStrictEqual(options?.workOwner ?? viewer, gatewayOwner)
                  ? ({ envOverride: {}, modelGatewayRouted: true } as never)
                  : null,
              ),
            );
          const chatId = `gateway-${holder}-${run.kind}-${String(isNew)}`;
          const { result, daemon } = await runs(run, viewer, {
            chatId,
            paying: run,
            readsBilling: true,
            ...(isNew && { newChat: true }),
          });
          await expect(result).resolves.toEqual(
            holder === 'run' ? { chatId } : undefined,
          );
          expect(daemon).toHaveBeenCalledTimes(holder === 'run' ? 1 : 0);
        },
      );

      it('refuses a run whose owner cannot be read, as billing does, though the account being viewed could pay', async () => {
        const { result, daemon } = await runs(RUN_ORG, PERSONAL, {
          chatId: 'owner-unread',
          paying: PERSONAL,
          readable: false,
        });
        await expect(result).rejects.toThrow(
          'The desktop cannot bill this organization for this turn.',
        );
        expect(daemon).not.toHaveBeenCalled();
      });
    });

    describe('CAN-9907: whose work a Bot chat is', () => {
      const chat = {
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: 'bot-entry',
        chatId: 'bot-owner',
      };
      const records = async (
        executionContext: string | undefined,
        viewer: WorkOwner,
      ): Promise<jest.SpiedFunction<typeof readChatAuthorizationFacts>> => {
        await linkedProjectViewedBy(chat.projectId, viewer);
        const chatFacts =
          await import('../../services/chat-authorization-facts');
        return jest
          .spyOn(chatFacts, 'readChatAuthorizationFacts')
          .mockResolvedValue(
            executionContext === undefined ? {} : { executionContext },
          );
      };
      const signedInTo = async (
        organizations: readonly string[] | 'unread' | undefined,
      ): Promise<void> => {
        const accountStore =
          await import('../../lib/canopy-cloud-account-store');
        jest
          .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
          .mockResolvedValue(
            (organizations === 'unread'
              ? { status: 'error', error: new Error('The account is locked.') }
              : {
                  status: 'ok',
                  entry: organizations
                    ? { organizations: organizations.map((id) => ({ id })) }
                    : null,
                }) as never,
          );
      };
      const ownersNow = async (): Promise<(WorkOwner | undefined)[]> => {
        owners.captureSessionWorkOwner(chat);
        return Promise.all([
          owners.resolveSessionWorkOwner(chat),
          owners.resolveAiCreditsScopeOwner({ kind: 'work', ...chat }),
        ]);
      };

      it.each([
        ['an organization', contextOf(RUN_ORG), PERSONAL, RUN_ORG],
        ['the person', contextOf(PERSONAL), RUN_ORG, PERSONAL],
        ['nobody', undefined, RUN_ORG, PERSONAL],
        ['an account that cannot be read', 'org:', PERSONAL, undefined],
      ])(
        'follows the chat when its record names %s, not the account being viewed',
        async (_name, recorded, viewer, owner) => {
          await records(recorded, viewer);
          await expect(ownersNow()).resolves.toEqual([owner, owner]);
        },
      );

      it('is unknown when the record cannot be read, so every organization policy applies', async () => {
        const read = await records(undefined, PERSONAL);
        read.mockRejectedValue(new Error('The service stopped.'));
        await expect(ownersNow()).resolves.toEqual([undefined, undefined]);
      });

      const notLoaded = { ...chat, chatId: 'bot-not-loaded' };
      const botAddress = {
        kind: 'bot',
        botId: APP_ADVISOR_BOT_ID,
        taskId: notLoaded.worktreeId,
        chatId: notLoaded.chatId,
      } as const;
      const doNothing = (): void => undefined;
      const notUsed = (): Promise<never> =>
        Promise.reject(new Error('Not used.'));
      const refusedReplyPayer = (): Promise<string> =>
        chatBillingOwner(botAddress, PERSONAL);

      it.each([
        ['an organization', contextOf(RUN_ORG), PERSONAL, RUN_ORG],
        ['the person', contextOf(PERSONAL), RUN_ORG, PERSONAL],
        ['nobody', undefined, RUN_ORG, PERSONAL],
      ])(
        'pays for cloud speech and out-of-credits waits from its record, which names %s, before the app loads the chat',
        async (_name, recorded, viewer, owner) => {
          await records(recorded, viewer);
          const { workOwnerClaim } =
            await import('../../voice-call/cloud-speech-host');
          await expect(workOwnerClaim(notLoaded)).resolves.toBe(
            contextOf(owner),
          );
          await expect(refusedReplyPayer()).resolves.toBe(contextOf(owner));
          await expect(refusedChatWallet(botAddress, viewer)).resolves.toEqual(
            owner,
          );
        },
      );

      it('sends no cloud speech and names no payer when the record cannot be read', async () => {
        const read = await records(undefined, PERSONAL);
        read.mockRejectedValue(new Error('The service stopped.'));
        const { workOwnerClaim } =
          await import('../../voice-call/cloud-speech-host');
        const { CloudSpeechSession } =
          await import('../../voice-call/cloud-speech-client');
        const synthesize = jest.fn();
        const reasons: string[] = [];
        const answer = await new Promise((reply) => {
          new CloudSpeechSession({
            config: {
              kind: 'cloud',
              modelId: 'speech-model' as never,
              voiceId: 'voice',
              local: null,
            },
            surface: (): VoiceSpeechSurface => 'call',
            sessionId: 'speech-session',
            workOwner: (): Promise<string | undefined> =>
              workOwnerClaim(notLoaded),
            open: (): Promise<CloudSpeechConnection> =>
              Promise.resolve({ synthesize, close: doNothing }),
            reply,
            onFallback: (reason): void => {
              reasons.push(reason);
            },
            log: doNothing,
          }).synthesize({ id: 'phrase', epoch: 1, text: 'Hello.' });
        });
        expect(answer).toMatchObject({ outcome: 'fallback' });
        expect(reasons).toEqual(['payer_unknown']);
        expect(synthesize).not.toHaveBeenCalled();
        await expect(refusedReplyPayer()).resolves.toBe('');
        await expect(
          refusedChatWallet(botAddress, RUN_ORG),
        ).resolves.toBeUndefined();
      });

      it('tells the person why read-aloud changed its voice when the payer is unknown', async () => {
        const { ReadAloudService } =
          await import('../../voice/read-aloud-service');
        const { isReadAloudEvent } =
          await import('@canopy/desktop-shared/voice-call/read-aloud');
        const events: ReadAloudEvent[] = [];
        let payerUnknown = doNothing;
        const service = new ReadAloudService({
          enabled: (): boolean => true,
          modelStatus: notUsed,
          installModel: notUsed,
          modelDirectory: (): Promise<string> =>
            Promise.resolve('/voice-model'),
          voiceSettings: (): ReturnType<ReadAloudDeps['voiceSettings']> =>
            Promise.resolve({
              voice: 'standard',
              speed: 1,
              cloud: {
                kind: 'cloud',
                modelId: 'speech-model' as never,
                voiceId: 'voice',
                local: null,
              },
            }),
          startWorker: (): ReturnType<ReadAloudDeps['startWorker']> =>
            Promise.resolve({
              post: doNothing,
              transfer: doNothing,
              onEvent: doNothing,
              onExit: doNothing,
              kill: doNothing,
            }),
          cloudSession: ({ onFallback }): ReadAloudCloudSession => {
            payerUnknown = (): void => onFallback('payer_unknown');
            return { synthesize: doNothing, close: doNothing };
          },
          newChannel: (): ReturnType<ReadAloudDeps['newChannel']> => ({
            port1: {} as never,
            port2: {} as never,
          }),
          timers: {
            setTimeout: (callback, ms): NodeJS.Timeout =>
              setTimeout(callback, ms),
            clearTimeout: (handle): void => clearTimeout(handle),
          },
        });
        try {
          await service.start(
            {
              id: 1,
              send: (event): void => {
                events.push(event);
              },
              onGone: (): (() => void) => doNothing,
            },
            'read-aloud',
            ['Hello.'],
          );
          payerUnknown();
          const notices = events.filter((event) => event.type === 'notice');
          expect(notices).toEqual([
            {
              type: 'notice',
              sessionId: 'read-aloud',
              notice: 'cloud_voice_fallback',
              reason: 'payer_unknown',
            },
          ]);
          expect(notices.every(isReadAloudEvent)).toBe(true);
        } finally {
          service.dispose();
        }
      });

      it("waits on the schedule's own account when a Bot workflow stops without a chat", async () => {
        await records(undefined, PERSONAL);
        await expect(
          refusedChatWallet(
            {
              kind: 'project',
              projectId: chat.projectId,
              taskId: '',
              chatId: '',
            },
            RUN_ORG,
          ),
        ).resolves.toEqual(RUN_ORG);
      });

      it('changes when the organization takes the chat over between turns', async () => {
        const read = await records(contextOf(PERSONAL), PERSONAL);
        await expect(ownersNow()).resolves.toEqual([PERSONAL, PERSONAL]);
        read.mockResolvedValue({ executionContext: contextOf(RUN_ORG) });
        await expect(ownersNow()).resolves.toEqual([RUN_ORG, RUN_ORG]);
      });

      it.each([
        [contextOf(RUN_ORG), RUN_ORG],
        [undefined, PERSONAL],
      ])(
        'is the owner core-daemon names for its turn (%s), without reading the chat again',
        async (named, owner) => {
          const read = await records(contextOf(PERSONAL), RUN_ORG);
          await expect(
            chatTurnWorkOwner(
              {
                workspaceId: chat.projectId,
                worktreeId: chat.worktreeId,
                chatId: chat.chatId,
              },
              named,
            ),
          ).resolves.toMatchObject({ owner });
          expect(read).not.toHaveBeenCalled();
        },
      );

      it.each([
        ['blocks', RUN_ORG, true],
        ['allows', PERSONAL, false],
      ] as const)(
        "an organization's scheduled message obeys that organization, which %s its model",
        async (_name, blockedFor, blocked) => {
          await records(undefined, PERSONAL);
          await signedInTo([RUN_ORG.organizationId]);
          const policy = await import('../../lib/model-policy-state');
          jest
            .spyOn(policy, 'isModelBlockedByStoredPolicy')
            .mockImplementation((_model, owner) =>
              Promise.resolve(isDeepStrictEqual(owner, blockedFor)),
            );
          const workOwner = await owners.prepareSessionWorkOwner({
            ...chat,
            executionContext: contextOf(RUN_ORG),
          }).owner;
          await expect(
            createDesktopStructuredHelperPorts().policy.isBlocked(
              {
                model: 'claude-sonnet-4-6',
                workspaceId: chat.projectId,
                ...(workOwner && { workOwner }),
              },
              new AbortController().signal,
            ),
          ).resolves.toBe(blocked);
        },
      );

      it.each([
        ['the person has left it', [], BOT_ORGANIZATION_LEFT_MESSAGE],
        ['its rules cannot be read', 'unread', BOT_ORGANIZATION_UNREAD_MESSAGE],
        ['nobody is signed in', undefined, BOT_ORGANIZATION_UNREAD_MESSAGE],
      ] as const)(
        "an organization's message is refused with the reason when %s",
        async (_when, organizations, reason) => {
          await records(contextOf(RUN_ORG), PERSONAL);
          await signedInTo(organizations);
          const policy = await import('../../lib/model-policy-state');
          jest
            .spyOn(policy, 'isModelBlockedByStoredPolicy')
            .mockResolvedValue(false);
          const ask = {
            model: 'claude-sonnet-4-6',
            workspaceId: chat.projectId,
          };
          const check = createDesktopStructuredHelperPorts().policy;
          const signal = new AbortController().signal;
          await expect(
            check.isBlocked({ ...ask, workOwner: RUN_ORG }, signal),
          ).rejects.toThrow(reason);
          await expect(
            check.isBlocked({ ...ask, workOwner: PERSONAL }, signal),
          ).resolves.toBe(false);
        },
      );
    });

    it.each([
      ['agent_scheduled', { agentSenderProvenance: {} }, {}],
      ['changes_chat_settings', {}, { changesChatSettings: true }],
      ['plugins', {}, { pluginsInUse: PLUGINS }],
      [
        'plugins',
        { deferredToolsAllowed: true, packageOverlay: { id: 'package' } },
        {},
      ],
      ['chat_approval_rules', { sessionApprovalRules: [{}] }, {}],
      [
        undefined,
        {
          providerType: 'codex',
          model: 'gpt-6-luna',
          approvalMode: 'full-access',
          sessionApprovalRules: [{ behavior: 'deny' }],
        },
        {},
      ],
      [
        'chat_approval_rules',
        {
          providerType: 'codex',
          model: 'gpt-6-luna',
          approvalMode: 'full-access',
          sessionApprovalRules: [{ behavior: 'newer' }],
        },
        {},
      ],
      [
        'chat_approval_rules',
        {
          providerType: 'ollama',
          executionHarness: 'codex',
          model: 'ollama-qwen3',
          approvalMode: 'full-access',
          sessionApprovalRules: [{ behavior: 'deny' }],
        },
        {},
      ],
      [undefined, { subscriptionBillingOverride: true }, {}],
      ['agent_or_model', { providerType: 'cursor' }, {}],
      ['agent_or_model', { providerType: 'copilot' }, {}],
      ['agent_or_model', { model: undefined }, {}],
      [undefined, {}, {}],
    ])('names why a message stays in main: %s', (reason, extra, facts) => {
      expect(
        automationStaysInMain({ ...REQUEST, ...extra } as never, {
          ...PLAIN,
          ...facts,
        }),
      ).toBe(reason);
    });

    it('sends a Full access Codex message of a Cowork chat to core-daemon with its deny or allow rule, and keeps the Cowork home chat in the app', () => {
      jest.spyOn(workspaces, 'isCoworkWorkspace').mockReturnValue(true);
      const reason = (behavior: string, place = {}): string | undefined =>
        automationStaysInMain(
          {
            ...REQUEST,
            providerType: 'codex',
            model: 'gpt-6-luna',
            approvalMode: 'full-access',
            sessionApprovalRules: [{ behavior }],
            ...place,
          } as never,
          PLAIN,
        );
      expect(reason('deny')).toBeUndefined();
      expect(reason('allow')).toBeUndefined();
      expect(reason('deny', { worktreeId: COWORK_HOME_WORKTREE_ID })).toBe(
        'main_only_chat',
      );
      expect(reason('unknown')).toBe('chat_approval_rules');
    });

    it('a schedule that names the settings its chat already has changes nothing', () => {
      const chat = { model: 'claude-opus-5-6', planMode: false } as const;
      expect(
        changesChatSettings(chat, {
          version: 1,
          model: 'claude-opus-5-6',
          planMode: false,
          approvalMode: 'ask',
        }),
      ).toBe(false);
      expect(changesChatSettings(chat, { version: 1, planMode: true })).toBe(
        true,
      );
    });
  });
}
