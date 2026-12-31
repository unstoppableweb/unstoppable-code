import {
  CODEX_HOME_REFUSAL,
  TURN_VARIABLES_UNREADABLE,
} from '@canopy/core-runtime/user-environment';
import {
  initAgentModels,
  initAiGatewayModels,
} from '@canopy/execution-engine/model-catalog';
import { initOrgGatewayModelAliases } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  CORE_CHAT_COPILOT_TURN_REVISION,
  CORE_CHAT_COWORK_AUTO_REVISION,
  CORE_CHAT_COWORK_OWED_HISTORY_REVISION,
  CORE_CHAT_HOSTED_TURN_BASE_FIELDS,
  CORE_CHAT_MESSAGE_SEND_SCHEDULE_SERVERS_REVISION,
  CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
  WORKER_AGENT_HARNESSES,
  type CoreChatCopilotTurnReason,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  TOOLS_ON_GAPS,
  toolsOnUseReason,
  type ToolsOnGaps,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import {
  SENT_UNATTENDED,
  PICKED_ROUTE,
  SENT_BY_DEVICE,
  runsLocalModel,
  toolsOnMainReason,
  type ToolsOnChat,
  type ToolsOnSend,
} from '../chat-send-route-facts';
import { isManagedDelegationAvailable } from '@canopy/core-runtime/storage';
import {
  electronMainOwnsDelegationRecords,
  managedDelegationEnabled,
} from '../../agents/delegation/gate';
import { resolveChatSendRoute } from '../daemon-chat-messaging-route';
import { runsLocalModel as coreRunsLocalModel } from '../../../../../core-daemon/src/chat-turn-provider';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EnvironmentConfigData } from '@canopy/core-runtime/user-environment';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import { formatAgentRouteModelId } from '@canopy/protocol/agents';
import type { ApprovalMode } from '@canopy/execution-engine/types/approvals';
import type * as WorkspaceRegistry from '../../lib/workspace-registry';
import type * as AgentStore from '../../agents/agent-model-store';
import type * as Paths from '../../lib/paths';
import type * as AgentVariables from '../settings-agent-variables';
import {
  APP_SENDER_GAPS,
  appSenderOf,
  type AppSender,
} from '../../lib/app-sender-gaps';
import type * as SenderGaps from '../../lib/app-sender-gaps';
import type * as HookRunner from '../../lib/hook-runner';
import type * as SplitSend from '../../canopy-tools/split-agent-daemon-send';
import type * as MainPrompts from '../../lib/main-prompt-daemon-turn';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type * as HostedTurns from '../daemon-chat-provider-event-route';
import type * as HostedTurnSettings from '../daemon-chat-hosted-turn-settings';
import type * as ToolsOnTurns from '@canopy/core-runtime/node/agent/tools-on-turns';
import type * as StoredSettings from '../../lib/stored-send-settings';
import type * as AgentSessions from '@canopy/core-runtime/node/agent/session';
import type * as ChatNeedsMain from '../../services/chat-needs-main';
import type * as ModelCatalog from '@canopy/execution-engine/model-catalog';
import type * as ModelHarnesses from '@canopy/execution-engine/model-harnesses';
import type * as MainPeer from '../daemon-chat-main-hosted-peer';
import type * as OwnResumes from '../own-usage-resume';
import type * as CloseAnswers from '../chat-close-owner-responder';
import type * as PairedWindowSends from '../paired-window-send';
import type * as RemoteSends from '../remote-chat-command-send';
import type * as RuntimeErrors from '@canopy/core-runtime/runtime/errors';
import type * as PlanSends from '../../services/plan-daemon-send';
import type * as SessionRules from '../daemon-chat-session-rule-route';
import type { LocalComposerPress } from '../local-composer-press';
import { endMock } from './end-mock';

const SEND: ToolsOnSend = {
  projectId: 'project-1',
  worktreeId: '11111111-1111-4111-8111-111111111111',
  deferredToolsAllowed: true,
  initiationSource: 'user',
};
const CHAT: ToolsOnChat = {
  agent: 'claude',
  planMode: false,
  owesHistory: false,
  unread: false,
};
const DEVICE: Partial<ToolsOnSend> = { [SENT_BY_DEVICE]: true };
const NO_PICKS = { collectionIds: [], skillRefs: [], pluginRefs: [] };
const REVIEWER = {
  id: 'agent_model_reviewer',
  name: 'Reviewer',
  baseModel: 'claude-sonnet-4-6',
  instructions: 'Review it.',
  pluginSelections: NO_PICKS,
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
};

export function registerToolsOnRouteSuite(): void {
  describe('CAN-9912 where a chat with its tools on runs', () => {
    it('keeps every chat of an agent in the app while a piece all its chats need is missing', () => {
      for (const agent of WORKER_AGENT_HARNESSES)
        expect(toolsOnMainReason(SEND, { ...CHAT, agent })).toBe(
          TOOLS_ON_GAPS[agent].everyChat[0],
        );
      const gaps: ToolsOnGaps['everyChat'] = [
        'senders_only_in_app',
        'turns_in_core_daemon',
      ];
      for (const [index, gap] of gaps.entries())
        expect(
          toolsOnMainReason(SEND, CHAT, {
            claude: { everyChat: gaps.slice(index) },
          }),
        ).toBe(gap);
      for (const agent of [undefined, '', 'ollama', 'toString'])
        expect(toolsOnMainReason(SEND, { ...CHAT, agent })).toBe(
          'agent_unknown',
        );
    });

    it('lets agent messages start in core-daemon only for the agents whose turns it runs for them', () => {
      expect(
        WORKER_AGENT_HARNESSES.filter(
          (agent) =>
            !TOOLS_ON_GAPS[agent].everyChat.includes(
              'agent_messages_only_in_app',
            ),
        ).sort(),
      ).toEqual([
        'antigravity',
        'claude',
        'codex',
        'copilot',
        'cursor',
        'opencode',
      ]);
    });

    it.each([
      'app_run_tools',
      'workflow_and_watcher_tools',
      'load_more_tools',
      'base_branch_tool',
      'visual_tools',
      'auto_delete_tool',
      'home_mcp_servers',
    ])(
      'no longer keeps a Claude chat in the app for %s, which core-daemon has',
      (landed) => {
        expect(TOOLS_ON_GAPS.claude.everyChat).not.toContain(landed);
        expect(toolsOnMainReason(SEND, CHAT)).toBeUndefined();
      },
    );

    it('lets a Claude chat with its tools on leave the app, since core-daemon has every piece it needs', () => {
      expect(TOOLS_ON_GAPS.claude.everyChat).toEqual([]);
      expect(toolsOnMainReason(SEND, CHAT)).toBeUndefined();
    });

    it.each([
      'claude',
      'codex',
      'cursor',
      'copilot',
      'opencode',
      'antigravity',
    ] as const)(
      'CAN-9909: a %s chat loses no delegates in core-daemon, because the app has none of its own to offer',
      (agent) => {
        expect(electronMainOwnsDelegationRecords()).toBe(false);
        expect(isManagedDelegationAvailable()).toBe(false);
        const { everyChat }: { readonly everyChat: readonly string[] } =
          TOOLS_ON_GAPS[agent];
        expect(everyChat).not.toContain('delegation');
      },
    );

    it('names no piece that a Codex chat would lose in core-daemon, so one with its tools on leaves the app', () => {
      expect(TOOLS_ON_GAPS.codex).toEqual({ everyChat: [] });
      expect(
        toolsOnMainReason(SEND, { ...CHAT, agent: 'codex' }),
      ).toBeUndefined();
    });

    it.each(WORKER_AGENT_HARNESSES)(
      'CAN-9909: plan mode alone never keeps a %s chat in the app',
      (agent) => {
        expect(
          toolsOnMainReason(
            SEND,
            { ...CHAT, agent, planMode: true },
            { [agent]: { everyChat: [] } },
          ),
        ).toBeUndefined();
      },
    );

    it('allows a plan to proceed to the server check', () => {
      expect(
        toolsOnMainReason(SEND, { ...CHAT, agent: 'codex', planMode: true }),
      ).toBeUndefined();
    });

    it.each(['cursor', 'copilot', 'opencode', 'antigravity'] as const)(
      'CAN-9907: a %s chat loses no tool in core-daemon',
      (agent) => {
        const senders: readonly string[] = [
          'agent_messages_only_in_app',
          'senders_only_in_app',
        ];
        expect(
          TOOLS_ON_GAPS[agent].everyChat.filter(
            (gap) => !senders.includes(gap),
          ),
        ).toEqual([]);
      },
    );

    it('moves only agents with no remaining gaps', () => {
      expect(
        WORKER_AGENT_HARNESSES.filter(
          (agent) => toolsOnMainReason(SEND, { ...CHAT, agent }) === undefined,
        ),
      ).toEqual([
        'claude',
        'codex',
        'cursor',
        'copilot',
        'opencode',
        'antigravity',
      ]);
    });

    it.each<[string, Partial<ToolsOnSend>, Partial<ToolsOnChat>]>([
      ['other_chat_kind', { projectId: PIPELINE_EDITOR_PROJECT_ID }, {}],
      ['other_chat_kind', { worktreeId: COWORK_HOME_WORKTREE_ID }, {}],
      ['settings_unread', {}, { unread: true }],
      ['not_a_persons_message', { initiationSource: 'automation' }, {}],
      ['not_a_persons_message', { watcherDeliveryId: 'delivery-1' }, {}],
      ['paired_device', { remoteInput: true }, {}],
      ['paired_device', { [SENT_BY_DEVICE]: true }, {}],
      ['persistent_effort', { thinkingLevel: 'persistent' }, {}],
    ])('keeps a chat of a ready agent in the app: %s', (why, send, chat) => {
      expect(
        toolsOnMainReason({ ...SEND, ...send }, { ...CHAT, ...chat }),
      ).toBe(why);
    });

    describe('on a gateway model (CAN-9909)', () => {
      const ORG = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
      const entry = {
        recommendedHarness: 'claude' as const,
        contextWindow: 200_000,
        supportsPromptCaching: true,
        supportedThinkingLevels: [],
        toolSchemaProfile: 'standard' as const,
      };
      const setRoutes = (ids: readonly string[]): void =>
        initAiGatewayModels(
          ids.map((id) => ({ ...entry, id, label: id })),
          ids.map((id) => ({
            ...entry,
            modelId: id,
            gatewayId: `vendor/${id}`,
            family: 'custom',
            gatewayOnly: true,
          })),
        );
      const reasonFor = (model: string): string | undefined =>
        toolsOnMainReason({ ...SEND, model }, CHAT);
      beforeEach(() => {
        setRoutes([`team-sonnet@${ORG}`, 'hosted-only', 'taken-away']);
        setRoutes([`team-sonnet@${ORG}`, 'hosted-only']);
        initOrgGatewayModelAliases({
          'team-sonnet': { [ORG]: `team-sonnet@${ORG}` },
        });
      });
      afterEach(() => {
        initOrgGatewayModelAliases({});
        initAiGatewayModels([], []);
        initAgentModels([]);
      });

      it.each([
        `team-sonnet@${ORG}`,
        'team-sonnet',
        'hosted-only',
        `${REVIEWER.id}@claude-sonnet-4-6`,
      ])('no longer keeps a chat on %s in the app', (model) => {
        expect(reasonFor(model)).toBeUndefined();
      });

      it.each(['taken-away', `gone@${ORG}`])(
        'still keeps a chat on %s in the app',
        (model) => {
          expect(reasonFor(model)).toBe('model_only_in_app');
        },
      );
    });

    it.each(['claude', 'codex'] as const)(
      'CAN-9909: routing direct sends on %s keeps the other reasons and accepts supported starts',
      (agent) => {
        const ready = { [agent]: { ...TOOLS_ON_GAPS[agent], everyChat: [] } };
        const chat = { ...CHAT, agent };
        expect(
          toolsOnMainReason(
            { ...SEND, modelSelectionMode: 'auto' },
            chat,
            ready,
          ),
        ).toBeUndefined();
        expect(
          toolsOnMainReason(SEND, { ...chat, owesHistory: true }, ready),
        ).toBeUndefined();
        expect(
          toolsOnMainReason(
            { ...SEND, thinkingLevel: 'persistent' },
            chat,
            ready,
          ),
        ).toBe(agent === 'codex' ? undefined : 'persistent_effort');
        expect(
          toolsOnMainReason(
            { ...SEND, modelSelectionMode: 'auto', remoteInput: true },
            chat,
            ready,
          ),
        ).toBe('paired_device');
      },
    );

    it('only routes a saved secret to a supported guard and still checks billing', () => {
      const why = (
        use: Partial<Parameters<typeof toolsOnUseReason>[1]>,
      ): string | undefined =>
        toolsOnUseReason('claude', {
          paidInApp: false,
          secrets: 'absent',
          settingsVariables: false,
          ...use,
        });
      expect(why({})).toBeUndefined();
      expect(why({ paidInApp: true })).toBe('billing');
      expect(why({ secrets: 'present' })).toBe('secrets_present');
      expect(why({ secrets: 'present', checksSecrets: true })).toBeUndefined();
      expect(
        why({ secrets: 'present', checksSecrets: true, paidInApp: true }),
      ).toBe('billing');
      expect(why({ secrets: 'unknown', checksSecrets: true })).toBe(
        'secrets_unread',
      );
      expect(why({ secrets: 'unknown' })).toBe('secrets_unread');
      expect(why({ settingsVariables: true })).toBe('settings_environment');
      for (const agent of WORKER_AGENT_HARNESSES)
        expect(
          toolsOnUseReason(agent, {
            paidInApp: false,
            secrets: 'present',
            checksSecrets: agent !== 'claude',
            settingsVariables: false,
          }),
        ).toBe(agent === 'claude' ? 'secrets_present' : undefined);
    });

    it('sends a chat with its tools on to core-daemon only when that was picked', () => {
      const route = resolveChatSendRoute({
        route: () => 'daemon',
        platform: () => 'win32',
      });
      expect(route(SEND)).toBe('in_process');
      expect(route({ ...SEND, [PICKED_ROUTE]: 'main' })).toBe('in_process');
      expect(route({ ...SEND, [PICKED_ROUTE]: 'daemon' })).toBe('daemon');
      expect(route({ ...SEND, deferredToolsAllowed: false })).toBe('daemon');
    });

    describe('a hook chat', () => {
      const launchHookChat = jest.fn();
      let runner: typeof HookRunner;
      beforeEach(() => {
        launchHookChat
          .mockReset()
          .mockResolvedValue({ status: 'queued', chatId: 'chat-1' });
        jest.doMock('../../lib/hook-chat', () => ({ launchHookChat }));
        jest.isolateModules(() => {
          runner = jest.requireActual('../../lib/hook-runner');
        });
      });
      afterEach(() => {
        endMock('../../lib/hook-chat');
      });

      it.each([
        ['a person ran by hand names no Bot', true, []],
        ['anything else ran says nothing', undefined, undefined],
      ] as const)('that %s', async (_who, startedByPerson, origins) => {
        await runner.launchDaemonHookAction(
          {
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            hook: {
              hookKey: 'hook-1',
              triggerName: 'pr:create',
              target: 'project',
              actions: [{ type: 'chat', prompt: 'Review' }],
            },
            cwd: '/repo',
            invocation: 'manual',
            pause: 'bypass',
            startedByPerson,
            getWindow: () => null,
          } as never,
          {
            operationId: 'run-1',
            recordGate: () => undefined,
            recordArtifact: () => undefined,
          } as never,
          0,
        );
        expect(launchHookChat).toHaveBeenCalledTimes(1);
        expect(
          (launchHookChat.mock.calls[0] as [{ botModeOrigins?: unknown }])[0]
            .botModeOrigins,
        ).toEqual(origins);
      });
    });

    describe('asking core-daemon whether it can run a Copilot turn (CAN-9913)', () => {
      const ask = async (
        revision: number,
        answer: object,
        options: { readonly checkCopilotTurn?: true } = {
          checkCopilotTurn: true,
        },
      ): Promise<{ readonly sent: unknown; readonly read: unknown }> => {
        const { readHostedTurnSettings } = jest.requireActual<
          typeof HostedTurnSettings
        >('../daemon-chat-hosted-turn-settings');
        const query = jest
          .fn<Promise<unknown>, [string, unknown]>()
          .mockResolvedValue({ chat: null, ...answer });
        const read = await readHostedTurnSettings(
          {
            projectId: 'project-1',
            worktreeId: '11111111-1111-4111-8111-111111111111',
            chatId: 'chat-1',
          },
          {
            ...options,
            route: () => 'daemon',
            session: () =>
              Promise.resolve({
                manifest: {
                  schemaRevisions: new Map([
                    ['core.chat.hostedTurnSettings.get', revision],
                  ]),
                },
                query,
              } as never),
          },
        );
        return { sent: query.mock.calls[0]?.[1], read };
      };

      it.each([
        { kind: 'available' },
        { kind: 'unavailable', reasons: ['signed_out', 'runner_not_ready'] },
      ])(
        'passes on its answer for the first message of a chat too (%j)',
        async (copilotTurn) => {
          const { sent, read } = await ask(CORE_CHAT_COPILOT_TURN_REVISION, {
            copilotTurn,
          });
          expect(sent).toMatchObject({ checkCopilotTurn: true });
          expect(read).toEqual({ status: 'missing', copilotTurn });
        },
      );

      it('never asks an older service, and counts it as unable', async () => {
        const { sent, read } = await ask(
          CORE_CHAT_COPILOT_TURN_REVISION - 1,
          {},
        );
        expect(sent).not.toHaveProperty('checkCopilotTurn');
        expect(read).toEqual({
          status: 'missing',
          copilotTurn: { kind: 'unavailable', reasons: ['runner_not_ready'] },
        });
      });

      it.each([
        [8, undefined],
        [14, undefined],
        [15, undefined],
        [16, undefined],
        [17, true],
      ])(
        'CAN-9909: counts on a service at revision %s to bring Copilot the earlier messages: %s',
        async (revision, brings) => {
          const { read } = await ask(revision, {
            chat: {
              settings: { providerSwitchSeedPending: true },
              answered: [],
              unreadable: [],
              model: null,
            },
            copilotTurn: { kind: 'available' },
          });
          expect(read).toMatchObject({ status: 'read' });
          expect(Reflect.get(Object(read), 'bringsCopilotHistory')).toBe(
            brings,
          );
        },
      );

      it.each([
        [8, undefined],
        [14, undefined],
        [15, undefined],
        [16, undefined],
        [17, true],
      ])(
        "CAN-9909: counts on a service at revision %s to hide saved secrets in Copilot's turns and to know when AI Credits end, also in a new chat: %s",
        async (revision, hides) => {
          const copilotTurn = { kind: 'available' };
          for (const chat of [
            null,
            { settings: {}, answered: [], unreadable: [], model: null },
          ]) {
            const { read } = await ask(revision, { chat, copilotTurn });
            expect(read).toMatchObject({ copilotTurn });
            for (const field of ['hidesCopilotSecrets', 'readsCreditsPeriod'])
              expect(Reflect.get(Object(read), field)).toBe(hides);
          }
        },
      );

      it('asks only when the caller does', async () => {
        const { sent, read } = await ask(
          CORE_CHAT_COPILOT_TURN_REVISION,
          {},
          {},
        );
        expect(sent).not.toHaveProperty('checkCopilotTurn');
        expect(read).toEqual({ status: 'missing' });
      });
    });

    describe('picking the route of a send', () => {
      const capabilities = jest.fn();
      const billing = jest.fn();
      const lends = jest.fn();
      const folder = jest.fn();
      const codexVariables = jest.fn();
      const stored = jest.fn();
      const row = jest.fn();
      const signedIn = jest.fn();
      const inherited = jest.fn();
      const modelDefault = jest.fn();
      const session = jest.fn();
      const background = jest.fn();
      const hidesSecrets = jest.fn();
      let watcher: typeof ChatNeedsMain;
      let list: typeof TOOLS_ON_GAPS;
      let replaced: { restore: () => void } | undefined;
      const missing = (everyChat: ToolsOnGaps['everyChat']): void => {
        replaced?.restore();
        replaced = jest.replaceProperty(list, 'claude', {
          ...list.claude,
          everyChat,
        });
      };
      const environment = jest.fn();
      const warned = jest.fn();
      const daemonSession = jest.fn();
      const serving = (revision: number): object => ({
        manifest: {
          schemaRevisions: new Map([['core.chat.message.send', revision]]),
        },
      });
      const withVariables = (
        variables: { key: string; value: string; secret: boolean }[],
      ): { data: EnvironmentConfigData } => {
        const config = createDefaultEnvironmentConfig('2026-01-01T00:00:00Z');
        const id = config.globalRuntimes.agent;
        return {
          data: {
            ...config,
            environments: config.environments.map((each) =>
              each.id === id ? { ...each, variables } : each,
            ),
          },
        };
      };
      const agentStore = jest.fn();
      const agentAllowed = jest.fn();
      const blocked = jest.fn();
      let dataDir = '';
      let settings: typeof StoredSettings;
      let senders: typeof SenderGaps;
      let prompts: typeof MainPrompts;
      let split: typeof SplitSend;
      let own: typeof OwnResumes;
      let closeAnswers: typeof CloseAnswers;
      let sessionRules: typeof SessionRules;
      let mainPeer: typeof MainPeer;
      let hosted: typeof HostedTurns;
      let plans: typeof PlanSends;
      let pairedWindow: typeof PairedWindowSends;
      let remoteSends: typeof RemoteSends;
      let runtimeErrors: typeof RuntimeErrors;
      let catalog: typeof ModelCatalog;
      let registry: typeof WorkspaceRegistry;
      let harnesses: typeof ModelHarnesses;
      const offerModels = (): void => {
        catalog.initClaudeModels([
          { id: REVIEWER.baseModel, label: 'Sonnet 4.6' },
        ]);
        catalog.initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
      };
      const forgetModels = (): void => {
        catalog.initClaudeModels([]);
        catalog.initCodexModels([]);
      };
      let agentVariables: typeof AgentVariables;
      let mainStarts = true;
      let peerSpy: jest.SpyInstance | undefined;
      const hideMainPeer = (): void => {
        peerSpy = jest
          .spyOn(mainPeer, 'hasMainHostedPeer')
          .mockReturnValue(false);
      };
      const signedOut = jest.fn(() => false);
      const signedInNow = jest.fn(() => Promise.resolve(false));
      const MOCKS: Record<string, () => unknown> = {
        '../../agents/no-billing-source-refusal': () => ({
          isNoBillingSourceRefusalCached: signedOut,
        }),
        '../../auth/provider-auth-state': () => ({
          ...jest.requireActual<object>('../../auth/provider-auth-state'),
          peekProviderNativeAuthAvailability: signedIn,
          isProviderNativelyAuthenticatedBeforeRefusal: signedInNow,
        }),
        '@canopy/core-runtime/node/agent/session': () => ({
          ...jest.requireActual<typeof AgentSessions>(
            '@canopy/core-runtime/node/agent/session',
          ),
          getSession: session,
          chatHasNativeBackgroundWork: background,
        }),
        '../../services/chat-state-construction-gate': () => ({
          isChatStateConstructionAdmitted: () => false,
        }),
        '../../lib/instruction-saves': () => ({
          instructionSavesSettled: (send: unknown) => Promise.resolve(send),
        }),
        '../../lib/user-environment-store': () => ({
          readEnvironmentConfig: environment,
        }),
        '../../lib/main-process-logging': () => ({
          ...jest.requireActual<object>('../../lib/main-process-logging'),
          logMainProcessWarn: warned,
        }),
        '../daemon-chat-hosted-turn-settings': () => ({
          readHostedTurnSettings: stored,
        }),
        '../../agent-secrets/daemon-guard-feed': () => ({
          daemonHidesSavedSecrets: hidesSecrets,
        }),
        '../../services/session-chat-scope-reads': () => ({
          readSessionChatScope: async () => ({
            tabsFile: { tabs: [await row()] },
          }),
        }),
        '../../agents/agent-model-store': () => ({
          __esModule: true,
          ...jest.requireActual<typeof AgentStore>(
            '../../agents/agent-model-store',
          ),
          getAgentModel: agentStore,
        }),
        '../../organization-capabilities/agent-gate': () => ({
          organizationAgentGateAllows: agentAllowed,
        }),
        '../../lib/model-policy-state': () => ({
          isModelBlockedByStoredPolicy: blocked,
        }),
        '../../lib/paths': () => ({
          ...jest.requireActual<typeof Paths>('../../lib/paths'),
          getDataDir: () => dataDir,
        }),
        '../electron-daemon-owner': () => ({
          unservedTurnBilling: billing,
          lendsClaudeCredential: lends,
          givesCodexSettingsVariables: codexVariables,
          claudeFolderOf: folder,
          withTurnMcpCheck: (
            check: (leaseId: string, leases: () => object) => unknown,
          ) => check('33333333-3333-4333-8333-333333333333', () => ({})),
        }),
        '../../lib/resolve-worktree': () => ({
          resolveWorktreeCwd: () => '/repo',
        }),
        '@canopy/execution-engine/canopy-paths': () => ({
          ...jest.requireActual<object>(
            '@canopy/execution-engine/canopy-paths',
          ),
          getLegacyEnvironmentConfigFilePath: () =>
            join(dataDir, 'environments.json'),
          getEnvironmentConfigFilePath: () =>
            join(dataDir, 'secure', 'environments.json'),
        }),
        '../daemon-chat-session': () => ({
          ...jest.requireActual<object>('../daemon-chat-session'),
          openDaemonChatSession: daemonSession,
        }),
        '../daemon-model-default': () => ({
          answerDaemonModelDefault: async (request: unknown) => ({
            status: 'model.default',
            selection: await (modelDefault(request) as Promise<unknown>),
          }),
        }),
        '../daemon-turn-capabilities': () => ({
          capabilitiesForDaemonTurn: capabilities,
        }),
        '../daemon-chat-provider-event-route': (): unknown =>
          Object.create(
            jest.requireActual<typeof HostedTurns>(
              '../daemon-chat-provider-event-route',
            ),
            { mainHostedTurnsAvailable: { value: () => mainStarts } },
          ),
        '../../pipelines/config-paths': () => ({
          ...jest.requireActual<object>('../../pipelines/config-paths'),
          getEnhancedEnv: () => ({ XDG_CONFIG_HOME: dataDir }),
        }),
        '../../plugins/global-plugin-overlay': () => ({
          resolveEffectiveChatPluginSelections: inherited,
        }),
      };

      beforeAll(() => {
        jest.resetModules();
        for (const [path, make] of Object.entries(MOCKS))
          jest.doMock(path, make);
        jest.isolateModules(() => {
          settings = jest.requireActual('../../lib/stored-send-settings');
          registry = jest.requireActual('../../lib/workspace-registry');
          senders = jest.requireActual('../../lib/app-sender-gaps');
          own = jest.requireActual('../own-usage-resume');
          closeAnswers = jest.requireActual('../chat-close-owner-responder');
          sessionRules = jest.requireActual(
            '../daemon-chat-session-rule-route',
          );
          split = jest.requireActual(
            '../../canopy-tools/split-agent-daemon-send',
          );
          watcher = jest.requireActual('../../services/chat-needs-main');
          prompts = jest.requireActual('../../lib/main-prompt-daemon-turn');
          plans = jest.requireActual('../../services/plan-daemon-send');
          pairedWindow = jest.requireActual('../paired-window-send');
          remoteSends = jest.requireActual('../remote-chat-command-send');
          runtimeErrors = jest.requireActual(
            '@canopy/core-runtime/runtime/errors',
          );
          list = jest.requireActual<typeof ToolsOnTurns>(
            '@canopy/core-runtime/node/agent/tools-on-turns',
          ).TOOLS_ON_GAPS;
          mainPeer = jest.requireActual('../daemon-chat-main-hosted-peer');
          hosted = jest.requireMock('../daemon-chat-provider-event-route');
          agentVariables = jest.requireActual('../settings-agent-variables');
          catalog = jest.requireActual(
            '@canopy/execution-engine/model-catalog',
          );
          harnesses = jest.requireActual(
            '@canopy/execution-engine/model-harnesses',
          );
        });
      });
      afterAll(() => {
        for (const path of Object.keys(MOCKS)) endMock(path);
      });

      beforeEach(() => {
        mainStarts = true;
        dataDir = mkdtempSync(join(tmpdir(), 'tools-on-'));
        inherited.mockReset().mockResolvedValue({});
        modelDefault.mockReset().mockResolvedValue(null);
        session.mockReset();
        background.mockReset().mockReturnValue(false);
        hidesSecrets.mockReset().mockResolvedValue(false);
        billing.mockReset().mockResolvedValue(undefined);
        lends.mockReset().mockResolvedValue(false);
        codexVariables.mockReset().mockReturnValue(false);
        folder.mockReset().mockResolvedValue({ followed: false });
        row.mockReset().mockResolvedValue({ id: 'chat-1' });
        signedIn.mockReset().mockReturnValue({ ollama: true });
        environment.mockReset().mockResolvedValue(withVariables([]));
        warned.mockReset();
        daemonSession.mockReset().mockResolvedValue(serving(6));
        agentStore.mockReset().mockResolvedValue(REVIEWER);
        agentAllowed.mockReset().mockResolvedValue(true);
        blocked.mockReset().mockResolvedValue(false);
        capabilities.mockReset().mockResolvedValue({
          skills: [],
          plugins: [],
          unprepared: [],
        });
        stored.mockReset().mockResolvedValue({
          status: 'read',
          stored: { providerType: 'claude' },
          unreadable: [],
          answered: [],
        });
      });
      afterEach(() => {
        replaced?.restore();
        replaced = undefined;
        peerSpy?.mockRestore();
        peerSpy = undefined;
        rmSync(dataDir, { recursive: true, force: true });
      });

      const routed = (
        send: Partial<ToolsOnSend> &
          Pick<
            Partial<ChatSendMessageRequest>,
            | 'providerType'
            | 'sendWhileRunning'
            | 'approvalMode'
            | 'aiCreditsRouting'
            | 'subscriptionBillingOverride'
            | 'billing'
            | 'attachmentPaths'
            | 'fileReferences'
            | 'claudeForkSession'
            | 'claudeForkResumeAt'
          > = {},
      ): ReturnType<typeof settings.withStoredSendSettings> =>
        settings.withStoredSendSettings({
          projectId: 'project-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          deferredToolsAllowed: true,
          providerType: 'claude',
          ...send,
        } as Parameters<typeof settings.withStoredSendSettings>[0]);
      const MESSAGE_FOR_SCHEDULE = {
        projectId: 'project-1',
        worktreeId: '11111111-1111-4111-8111-111111111111',
        chatId: 'chat-1',
        userMessageId: 'message-1',
        text: 'Triage.',
        deferredToolsAllowed: true,
        botModeOrigins: [],
      };
      const pick = async (
        send?: Parameters<typeof routed>[0],
      ): Promise<unknown> => (await routed(send))[PICKED_ROUTE];

      it('keeps the viewed plan revision on the worker route and rejects it for steering', async () => {
        const activePlan = { planId: 'plan-1', viewedRevisionNumber: 3 };
        const request: ChatSendMessageRequest = {
          projectId: 'project-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          providerType: 'claude',
          text: 'Review the plan.',
          deferredToolsAllowed: true,
          activePlan,
        };
        const planned = await routed(request);
        expect(planned.activePlan).toEqual(activePlan);
        expect(planned[PICKED_ROUTE]).toBe('daemon');
        const { assertDaemonCarriesFollowUp } =
          await import('../daemon-chat-send-launch');
        expect(() => assertDaemonCarriesFollowUp(request)).toThrow();
        await expect(
          pick({ ...request, sendWhileRunning: 'steer' }),
        ).resolves.toBe('daemon');
        mainStarts = false;
        await expect(pick(request)).resolves.toBe('daemon');
      });

      describe('CAN-9913: a Copilot chat', () => {
        const COPILOT = {
          providerType: 'copilot',
          model: 'copilot:gpt-5',
        } as const;
        const answers = (copilotTurn?: object): void =>
          void stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'copilot' },
            personalTurn: true,
            unreadable: [],
            answered: [],
            ...(copilotTurn && { copilotTurn }),
          });

        it('stays in the app while a gap is listed, whatever core-daemon answers', async () => {
          replaced?.restore();
          replaced = jest.replaceProperty(list, 'copilot', {
            everyChat: ['turns_in_core_daemon'],
          });
          answers({ kind: 'available' });
          await expect(pick(COPILOT)).resolves.toBe('main');
        });

        it('runs in core-daemon once core-daemon says it can run it', async () => {
          answers({ kind: 'available' });
          await expect(pick(COPILOT)).resolves.toBe('daemon');
          expect(stored).toHaveBeenLastCalledWith(expect.anything(), {
            checkCopilotTurn: true,
          });
        });

        it.each([
          { kind: 'unavailable', reasons: ['sign_in_in_app'] },
          { kind: 'unavailable', reasons: ['runner_not_ready'] },
          undefined,
        ])('stays in the app on any other answer (%j)', async (answer) => {
          answers(answer);
          await expect(pick(COPILOT)).resolves.toBe('main');
        });

        it.each([true, false])(
          'CAN-9909: gets the earlier messages it owes only from a core-daemon that brings them, with tools %s',
          async (deferredToolsAllowed) => {
            const owes = (more: object = {}): void =>
              void stored.mockResolvedValue({
                status: 'read',
                stored: {
                  providerType: 'copilot',
                  providerSwitchSeedPending: true,
                },
                personalTurn: true,
                unreadable: [],
                answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
                copilotTurn: { kind: 'available' },
                ...more,
              });
            const send = { ...COPILOT, deferredToolsAllowed };
            owes({ bringsCopilotHistory: true });
            const sent = await routed(send);
            expect(sent[PICKED_ROUTE]).toBe('daemon');
            await expect(
              settings.assertDaemonCanRun(sent),
            ).resolves.toBeUndefined();
            owes();
            await expect(pick(COPILOT)).resolves.toBe('main');
            await expect(
              settings.assertDaemonCanRun(sent),
            ).rejects.toMatchObject({
              payload: { details: { reason: 'history_owed' } },
            });
          },
        );

        it('CAN-9909: runs a fork in core-daemon, also in one that brings no owed messages', async () => {
          stored.mockResolvedValue({
            status: 'read',
            stored: {
              providerType: 'copilot',
              forkedFrom: { projectId: 'p', worktreeId: 'w', chatId: 'source' },
            },
            personalTurn: true,
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            copilotTurn: { kind: 'available' },
          });
          await expect(pick(COPILOT)).resolves.toBe('daemon');
        });

        const savesSecret = (chatId: string): void => {
          mkdirSync(join(dataDir, 'agent-secrets'));
          writeFileSync(
            join(dataDir, 'agent-secrets', 'chat-secrets.json'),
            JSON.stringify({
              version: 1,
              chats: [
                {
                  scope: {
                    projectId: 'project-1',
                    worktreeId: '11111111-1111-4111-8111-111111111111',
                    chatId,
                  },
                  secrets: { MY_API_KEY: {} },
                },
              ],
            }),
          );
        };
        const runs = (more: object = {}): object => ({
          status: 'read',
          stored: { providerType: 'copilot' },
          personalTurn: true,
          unreadable: [],
          answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          copilotTurn: { kind: 'available' },
          hidesCopilotSecrets: true,
          ...more,
        });
        beforeEach(() => void hidesSecrets.mockResolvedValue(true));

        it.each(
          (['chat-1', 'another-chat'] as const).flatMap((holder) =>
            (['ask', 'auto', 'full-access'] as const).map(
              (approvalMode) => [holder, approvalMode] as const,
            ),
          ),
        )(
          'CAN-9909: runs in core-daemon while %s keeps a secret, in %s',
          async (holder, approvalMode) => {
            savesSecret(holder);
            stored.mockResolvedValue(runs());
            await expect(pick({ ...COPILOT, approvalMode })).resolves.toBe(
              'daemon',
            );
            stored.mockResolvedValue({
              status: 'missing',
              copilotTurn: { kind: 'available' },
              hidesCopilotSecrets: true,
            });
            await expect(pick({ ...COPILOT, approvalMode })).resolves.toBe(
              'daemon',
            );
          },
        );

        it('CAN-9909: stays in the app with a saved secret when core-daemon is older, or cannot hide every value now', async () => {
          savesSecret('chat-1');
          stored.mockResolvedValue(runs({ hidesCopilotSecrets: undefined }));
          await expect(pick(COPILOT)).resolves.toBe('main');
          expect(hidesSecrets).not.toHaveBeenCalled();
          stored.mockResolvedValue(runs());
          hidesSecrets.mockResolvedValueOnce(false);
          await expect(pick(COPILOT)).resolves.toBe('main');
          expect(hidesSecrets).toHaveBeenCalledWith(
            expect.objectContaining({
              projectId: 'project-1',
              worktreeId: '11111111-1111-4111-8111-111111111111',
            }),
          );
          hidesSecrets.mockRejectedValueOnce(new Error('sk_live_canary'));
          await expect(pick(COPILOT)).resolves.toBe('main');
          expect(JSON.stringify(warned.mock.calls)).not.toContain(
            'sk_live_canary',
          );
        });

        it("CAN-9909: keeps an organization's chat with a secret of its own in the app", async () => {
          savesSecret('chat-1');
          stored.mockResolvedValue(runs());
          row.mockResolvedValue({
            id: 'chat-1',
            executionContext: 'org:0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
          });
          await expect(pick(COPILOT)).resolves.toBe('main');
        });

        it.each([true, false])(
          'CAN-9909: sends no message or plan of a paired device to core-daemon while a secret is saved, but does without one (tools on: %s)',
          async (deferredToolsAllowed) => {
            stored.mockResolvedValue(runs());
            const send: ChatSendMessageRequest = {
              projectId: 'project-1',
              worktreeId: '11111111-1111-4111-8111-111111111111',
              chatId: 'chat-1',
              userMessageId: 'message-1',
              text: 'Go on',
              initiationSource: 'user',
              deferredToolsAllowed,
              ...COPILOT,
            };
            const routes = async (): Promise<unknown[]> => [
              (
                await plans.pairedMessageRoutedToDaemon({
                  ...send,
                  remoteInput: true as const,
                  [SENT_BY_DEVICE]: true as const,
                } as never)
              )?.[PICKED_ROUTE],
              (await plans.planRoutedToDaemon({ ...send }, true))?.[
                PICKED_ROUTE
              ],
              (await plans.planRoutedToDaemon({ ...send }))?.[PICKED_ROUTE],
            ];
            await expect(routes()).resolves.toEqual([
              'daemon',
              'daemon',
              'daemon',
            ]);
            savesSecret('another-chat');
            await expect(routes()).resolves.toEqual([
              undefined,
              undefined,
              'daemon',
            ]);
          },
        );

        describe('CAN-9909: set to AI Credits', () => {
          const CREDITS = {
            active: true,
            scope: 'persistent' as const,
            activatedAt: 1,
          };
          const BY_COMPOSER = {
            from: 'composer',
            displayed: 'subscription',
            choice: { kind: 'default' },
          } as const;
          const checked = async (
            send: Parameters<typeof routed>[0],
          ): Promise<void> => {
            const sent = await routed({ ...COPILOT, ...send });
            await settings.checkStoredChat(sent);
          };
          const paidBy = (aiCreditsRouting?: object): object =>
            runs({ stored: { providerType: 'copilot', aiCreditsRouting } });

          it.each([true, false])(
            'refuses a message before anything is saved and says why, with tools %s',
            async (deferredToolsAllowed) => {
              const words = /Copilot can't use them\. Nothing was sent\./;
              stored.mockResolvedValue(paidBy(CREDITS));
              await expect(checked({ deferredToolsAllowed })).rejects.toThrow(
                words,
              );
              for (const read of [
                paidBy(),
                {
                  status: 'missing',
                  copilotTurn: { kind: 'available' },
                },
              ]) {
                stored.mockResolvedValue(read);
                await expect(
                  checked({ deferredToolsAllowed, aiCreditsRouting: CREDITS }),
                ).rejects.toThrow(words);
              }
            },
          );

          it('refuses it on the way to core-daemon and while a turn runs too', async () => {
            stored.mockResolvedValue(paidBy(CREDITS));
            await expect(
              settings.assertDaemonCanRun({
                ...(await routed(COPILOT)),
                [PICKED_ROUTE]: 'daemon',
              }),
            ).rejects.toMatchObject({ name: 'MessageRefusedBeforeSaveError' });
          });

          it.each<[string, object | undefined, Parameters<typeof routed>[0]]>([
            ['has run out', { ...CREDITS, scope: 'session', resetsAt: 2 }, {}],
            ['the window just turned off', CREDITS, { billing: BY_COMPOSER }],
            ['is off', { ...CREDITS, active: false }, {}],
            ['is not there', undefined, {}],
          ])(
            'sends the message when that choice %s',
            async (_why, choice, send) => {
              stored.mockResolvedValue(paidBy(choice));
              await expect(checked(send)).resolves.toBeUndefined();
            },
          );

          it.each([
            ['claude', 'claude-sonnet-4-6'],
            ['cursor', 'cursor-default'],
          ] as const)(
            'says nothing new to a chat on %s',
            async (agent, model) => {
              stored.mockResolvedValue({
                ...runs(),
                stored: { providerType: agent, aiCreditsRouting: CREDITS },
              });
              await expect(
                checked({ providerType: agent, model }),
              ).resolves.toBeUndefined();
            },
          );
        });

        it("is refused on another agent's model, also when core-daemon can run Copilot", async () => {
          answers({ kind: 'available' });
          await expect(
            pick({ ...COPILOT, model: 'claude-sonnet-4-6' }),
          ).rejects.toThrow(
            'This chat runs on Copilot, but its model belongs to another agent. Choose a Copilot model, then send again.',
          );
        });
      });

      describe('CAN-9907: a chat with nobody signed in and no other payer', () => {
        beforeEach(() => signedOut.mockReturnValue(true));
        afterEach(() => {
          signedOut.mockReturnValue(false);
          signedInNow.mockResolvedValue(false);
        });

        it.each([
          ['claude', 'claude-sonnet-4-6', "You're signed out of Claude."],
          ['codex', 'gpt-5.5', "You're signed out of Codex."],
        ] as const)(
          'gives a typed %s message back before it is saved',
          async (providerType, model, said) => {
            await expect(pick({ providerType, model })).rejects.toThrow(said);
            expect(signedOut).toHaveBeenLastCalledWith(
              expect.objectContaining({ model }),
              providerType,
            );
          },
        );

        it('sends the message when the person has signed in since', async () => {
          signedInNow.mockResolvedValue(true);
          await expect(pick({ model: 'claude-sonnet-4-6' })).resolves.toBe(
            'daemon',
          );
        });

        it("leaves the app's own message where it was", async () => {
          await expect(
            pick({
              model: 'claude-sonnet-4-6',
              initiationSource: 'app_advisor',
            }),
          ).resolves.toBe('main');
        });

        const LOCAL = 'ollama-llama3.2';
        const PAID = { claude: 'claude-sonnet-4-6', codex: 'gpt-5.5' } as const;
        const NATIVE = ['claude', 'codex'] as const;
        const AUTOMATIC = [
          'usage_resume',
          'sign_in_resume',
          'restart_resume',
          'tool_sign_in_resume',
          'automatic_retry',
          'watcher',
          'agent_message',
          'split_chat',
          'schedule',
          'merge_or_ci_chat',
          'new_chat',
        ] as const satisfies readonly AppSender[];

        it.each([
          { sender: 'pinned_resume' as const, agent: 'claude' as const },
          ...AUTOMATIC.flatMap((sender) =>
            NATIVE.map((agent) => ({ sender, agent })),
          ),
        ])(
          'local model without a sign-in: a $sender runs on $agent, and a paid model marked as local does not (CAN-3166)',
          async ({ sender, agent }) => {
            const kept = async (model: string): Promise<string> =>
              (await settings.appSendKeptBy(
                sender,
                (sender === 'tool_sign_in_resume'
                  ? own.asOwnUsageResume
                  : own.asOwnRetry)(
                  {
                    ...MESSAGE_FOR_SCHEDULE,
                    initiationSource: 'automation',
                    providerType:
                      sender === 'pinned_resume' ||
                      sender === 'tool_sign_in_resume'
                        ? agent
                        : 'ollama',
                    executionHarness: agent,
                    model,
                  },
                  'me@example.com',
                ),
              )) ?? 'runs';
            expect({
              local: await kept(LOCAL),
              paid: await kept(PAID[agent]),
            }).toEqual({ local: 'runs', paid: 'billing' });
          },
        );

        it.each(
          NATIVE.flatMap((agent) =>
            (
              [
                'a queued message',
                'a steering message',
                'a message with tools off',
                'a message from a phone',
              ] as const
            ).map((what) => ({ agent, what })),
          ),
        )(
          'local model without a sign-in: $what runs on $agent, and a paid model or an automatic choice does not (CAN-3166)',
          async ({ agent, what }) => {
            stored.mockResolvedValue({
              status: 'read',
              stored: { providerType: agent },
              unreadable: [],
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });
            const route = async (
              model: string,
              more: { modelSelectionMode?: 'auto' } = {},
            ): Promise<unknown> => {
              const send = {
                providerType: agent,
                executionHarness: agent,
                model,
                ...more,
              } as const;
              if (what === 'a message from a phone')
                return (
                  (
                    await plans.pairedMessageRoutedToDaemon({
                      ...MESSAGE_FOR_SCHEDULE,
                      botModeOrigins: undefined,
                      initiationSource: 'user',
                      remoteInput: true,
                      ...send,
                    })
                  )?.[PICKED_ROUTE] ?? 'main'
                );
              return pick({
                ...send,
                ...(what === 'a queued message' && {
                  sendWhileRunning: 'queue' as const,
                }),
                ...(what === 'a steering message' && {
                  sendWhileRunning: 'steer' as const,
                }),
                ...(what === 'a message with tools off' && {
                  deferredToolsAllowed: false,
                }),
              });
            };
            const said = (each: Promise<unknown>): Promise<unknown> =>
              each.catch((error: unknown) => (error as Error).message);
            const signedOutOf = expect.stringContaining(
              `You're signed out of ${agent === 'claude' ? 'Claude' : 'Codex'}.`,
            ) as string;
            expect({
              automatic: await said(
                route(LOCAL, { modelSelectionMode: 'auto' }),
              ),
              local: await said(route(LOCAL)),
              paid: await said(route(PAID[agent])),
            }).toEqual({
              automatic: 'main',
              local: 'daemon',
              paid: signedOutOf,
            });
          },
        );
      });

      describe('ollama agent: a local model with the tools off (CAN-3166)', () => {
        const LOCAL = 'ollama-llama3.2';
        const saved = (
          providerType: 'claude' | 'codex' | 'ollama',
          executionHarness: 'claude' | 'codex',
        ): object => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType },
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          const chat = {
            id: 'chat-1',
            model: LOCAL,
            providerType,
            executionHarness,
          };
          row.mockResolvedValue(chat);
          return chat;
        };
        const sent = (
          providerType: 'claude' | 'codex' | 'ollama',
          executionHarness: 'claude' | 'codex',
        ): Promise<unknown> => {
          const message = {
            providerType,
            executionHarness,
            model: LOCAL,
            deferredToolsAllowed: false,
          };
          return pick(message).catch(
            (error: unknown) => (error as Error).message,
          );
        };

        it.each(['claude', 'codex'] as const)(
          'runs on %s, the agent the chat was saved with',
          async (agent) => {
            saved('ollama', agent);
            await expect(sent('ollama', agent)).resolves.toBe('daemon');
          },
        );

        it.each([
          ['claude', 'codex'],
          ['codex', 'claude'],
        ] as const)('does not move a chat from %s to %s', async (from, to) => {
          saved('ollama', from);
          await expect(sent('ollama', to)).resolves.toMatch(
            /^This chat runs on another agent/,
          );
        });

        it('does not trust the mark while the saved agent cannot be read again', async () => {
          const chat = saved('ollama', 'claude');
          row
            .mockReset()
            .mockResolvedValueOnce(chat)
            .mockRejectedValue(new Error('unread'));
          await expect(sent('ollama', 'claude')).resolves.toMatch(
            /^This chat runs on another agent/,
          );
        });

        it('refuses a message that names another provider than its agent', async () => {
          saved('ollama', 'claude');
          await expect(sent('codex', 'claude')).resolves.toBe(
            'This chat cannot run on the background service yet.',
          );
        });

        it('does not take the mark of the message for a chat saved as another one', async () => {
          saved('claude', 'claude');
          await expect(sent('ollama', 'claude')).resolves.toBe(
            'This chat cannot run on the background service yet.',
          );
        });
      });

      describe('ollama ids: the local-model rules of the app and of core-daemon (CAN-3166)', () => {
        const ORG = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
        const hosted = (
          modelId: string,
        ): Parameters<typeof initAiGatewayModels>[1][number] => ({
          modelId,
          gatewayId: `vendor/${modelId}`,
          family: 'custom',
          gatewayOnly: true,
          recommendedHarness: 'claude',
          contextWindow: 200_000,
          supportsPromptCaching: true,
          supportedThinkingLevels: [],
          toolSchemaProfile: 'standard',
        });
        beforeEach(() => {
          initAiGatewayModels([], [hosted('ollama-gone')]);
          initAiGatewayModels(
            [],
            [hosted('hosted-only'), hosted('ollama-hosted')],
          );
          initOrgGatewayModelAliases({
            'team-sonnet': { [ORG]: `team-sonnet@${ORG}` },
            'ollama-named': { [ORG]: `ollama-named@${ORG}` },
          });
        });
        afterEach(() => {
          initOrgGatewayModelAliases({});
          initAiGatewayModels([], []);
        });
        const both = (model: string): { app: boolean; core: boolean } => ({
          app: runsLocalModel({}, model),
          core: coreRunsLocalModel(model),
        });

        it.each([
          ['ollama-llama3.2', true],
          ['ollama-llama3.2:latest', true],
          ['ollama-qwen3-coder', true],
          ['claude-sonnet-4-6', false],
          ['gpt-5.5', false],
          ['hosted-only', false],
          ['team-sonnet', false],
          [`team-sonnet@${ORG}`, false],
          [`ollama-team@${ORG}`, false],
          ['ollama-team@local', false],
          [`${REVIEWER.id}@claude-sonnet-4-6`, false],
          [REVIEWER.id, false],
        ])('agree on %s: local %s', (model, local) => {
          expect(both(model)).toEqual({ app: local, core: local });
        });

        it.each([
          ['gateway-only', 'ollama-hosted'],
          ['removed', 'ollama-gone'],
          ["an organization's", 'ollama-named'],
        ])(
          'known difference: core-daemon, which runs such a name only on the local Ollama server, cannot tell %s model %s',
          (_what, model) => {
            expect(both(model)).toEqual({ app: false, core: true });
          },
        );
      });

      describe('CAN-3166: the app resumes an Ollama chat after a tool sign-in', () => {
        const resumeOf = (
          agent: 'claude' | 'codex',
          providerType: 'claude' | 'codex' | 'ollama',
          model: string,
          account?: string,
        ): ChatSendMessageRequest =>
          own.asOwnUsageResume(
            {
              ...MESSAGE_FOR_SCHEDULE,
              initiationSource: 'automation',
              autoResume: {
                reason: 'auth_recovery',
                resendsUserMessage: false,
              },
              resumesInterruptedTurn: true,
              providerType,
              executionHarness: agent,
              model,
            },
            account,
          );
        const PAID = { claude: 'claude-sonnet-4-6', codex: 'gpt-5.5' } as const;
        const AGENTS = ['claude', 'codex'] as const;
        beforeEach(() => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'ollama' },
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
        });

        it.each(AGENTS)(
          'ollama resume: a local model on %s needs no account',
          async (agent) => {
            const request = resumeOf(agent, 'ollama', 'ollama-llama3.2');
            const answer = await own.ownResumeSend(request);
            expect({
              route:
                (await settings.appSendKeptBy(
                  'tool_sign_in_resume',
                  request,
                )) ?? 'runs',
              refusal: 'refusal' in answer ? answer.refusal : 'none',
            }).toEqual({ route: 'runs', refusal: 'none' });
          },
        );

        it.each(
          AGENTS.flatMap((agent) =>
            [
              PAID[agent],
              'team-model@0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
              'ollama-team@0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
            ].map((model) => ({ agent, model })),
          ),
        )(
          'ollama resume: the mark alone never resumes $model on $agent',
          async ({ agent, model }) => {
            const request = resumeOf(agent, 'ollama', model, 'me@example.com');
            const answer = await own.ownResumeSend(request);
            expect({
              route: await settings.appSendKeptBy(
                'tool_sign_in_resume',
                request,
              ),
              refusal: 'refusal' in answer ? answer.refusal : 'none',
            }).toEqual({
              route: 'account_not_named',
              refusal: CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
            });
          },
        );

        it.each(AGENTS)(
          'ollama resume: a local model on %s still has to name its account on Auto',
          async (agent) => {
            const request: ChatSendMessageRequest = {
              ...resumeOf(agent, 'ollama', 'ollama-llama3.2'),
              modelSelectionMode: 'auto',
            };
            own.asOwnUsageResume(request);
            const answer = await own.ownResumeSend(request);
            expect({
              route: await settings.appSendKeptBy(
                'tool_sign_in_resume',
                request,
              ),
              refusal: 'refusal' in answer ? answer.refusal : 'none',
            }).toEqual({
              route: 'account_not_named',
              refusal: CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
            });
          },
        );

        it.each(AGENTS)(
          'ollama resume: an automatic retry on %s keeps its own account rule',
          async (agent) => {
            const request = own.asOwnRetry(
              resumeOf(agent, 'ollama', 'ollama-llama3.2'),
              undefined,
            );
            await expect(own.ownResumeSend(request)).resolves.toEqual({
              refusal: own.OWN_RETRY_ACCOUNT_UNKNOWN,
            });
          },
        );

        it.each(AGENTS)(
          'ollama resume: a paid chat on %s that names no account stays refused',
          async (agent) => {
            const request = resumeOf(agent, agent, PAID[agent]);
            const answer = await own.ownResumeSend(request);
            expect({
              route: await settings.appSendKeptBy(
                'tool_sign_in_resume',
                request,
              ),
              refusal: 'refusal' in answer ? answer.refusal : 'none',
            }).toEqual({
              route: 'account_not_named',
              refusal: CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
            });
          },
        );
      });

      describe('CAN-9910: a chat with MCP servers', () => {
        const SERVER = {
          kind: 'route',
          name: 'tracker',
          url: 'http://127.0.0.1:4200/mcp/proxy/one',
          contentId: '1'.repeat(64),
        } as const;
        const needsRoutes = (): void => {
          capabilities.mockImplementation((request: { mcp?: object }) =>
            Promise.resolve(
              request.mcp
                ? {
                    skills: [],
                    plugins: [],
                    mcpServers: [SERVER],
                    unprepared: [],
                  }
                : {
                    skills: [],
                    plugins: [],
                    unprepared: ["tracker can't be used yet."],
                  },
            ),
          );
        };
        const expectChecked = (mcp: unknown): void =>
          expect((capabilities.mock.lastCall as unknown[]).slice(0, 3)).toEqual(
            [
              expect.objectContaining({ mcp }),
              expect.anything(),
              expect.anything(),
            ],
          );
        const scheduled = (
          providerType:
            | 'claude'
            | 'codex'
            | 'cursor'
            | 'opencode'
            | 'antigravity',
          model?: string,
        ): ReturnType<typeof settings.appSendKeptBy> =>
          settings.appSendKeptBy('schedule', {
            projectId: 'project-1',
            worktreeId: '11111111-1111-4111-8111-111111111111',
            chatId: 'chat-1',
            userMessageId: 'message-1',
            text: 'Triage.',
            deferredToolsAllowed: true,
            botModeOrigins: [],
            providerType,
            ...(model && { model }),
          });

        it.each([
          ['cursor', 'cursor-default'],
          ['opencode', 'opencode:fixture%2Fmodel'],
          ['antigravity', 'antigravity:gemini-4-neon'],
        ] as const)(
          "CAN-9909: runs a person's message and a schedule's on %s in core-daemon with their servers",
          async (providerType, model) => {
            needsRoutes();
            stored.mockResolvedValue({
              status: 'read',
              stored: { providerType },
              personalTurn: true,
              unreadable: [],
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });
            await expect(pick({ providerType, model })).resolves.toBe('daemon');
            expectChecked(expect.objectContaining({ attended: true }));
            await expect(
              scheduled(providerType, model),
            ).resolves.toBeUndefined();
            expectChecked(expect.objectContaining({ attended: false }));
          },
        );

        it("runs a person's message in core-daemon with its servers", async () => {
          needsRoutes();
          await expect(pick()).resolves.toBe('daemon');
          expectChecked({
            leaseId: '33333333-3333-4333-8333-333333333333',
            cwd: '/repo',
            attended: true,
          });
        });

        it("runs a schedule's message on Claude there too, without a person's accounts", async () => {
          needsRoutes();
          await expect(scheduled('claude')).resolves.toBeUndefined();
          expectChecked(expect.objectContaining({ attended: false }));
        });

        const servesSchedules = (served = true): void =>
          void daemonSession.mockResolvedValue(
            serving(
              CORE_CHAT_MESSAGE_SEND_SCHEDULE_SERVERS_REVISION -
                (served ? 0 : 1),
            ),
          );

        it("runs a schedule's message on Codex there too, once core-daemon gives such a schedule its servers", async () => {
          needsRoutes();
          servesSchedules(false);
          await expect(scheduled('codex')).resolves.toBe('picks_not_ready');
          servesSchedules();
          await expect(scheduled('codex')).resolves.toBeUndefined();
          expectChecked(expect.objectContaining({ attended: false }));
        });

        it.each([
          ['a Bot set up', { botModeOrigins: ['app_advisor'] }],
          ['names no list', { botModeOrigins: undefined }],
          ['has no record', { botModeOriginsUnrecorded: true }],
        ] as const)(
          'keeps a schedule on Codex that %s in the app',
          async (_what, record) => {
            needsRoutes();
            servesSchedules();
            await expect(
              settings.appSendKeptBy('schedule', {
                ...MESSAGE_FOR_SCHEDULE,
                providerType: 'codex',
                ...record,
              }),
            ).resolves.toBe('starter_unknown');
          },
        );

        it('keeps a schedule on Codex in plan mode in the app, where core-daemon runs no plan with servers', async () => {
          needsRoutes();
          servesSchedules();
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'codex', planMode: true },
            unreadable: [],
            answered: [],
          });
          await expect(scheduled('codex')).resolves.toBe('plan_mode');
        });

        const deletedFrom = (place: string): object => ({
          unprepared: [],
          skippedPicks: [{ from: [{ place }] }],
        });
        it.each([
          [
            'one of its servers is not ready',
            { unprepared: ["tracker isn't ready."] },
            'picks_not_ready',
            2,
          ],
          [
            'a skill it was given is deleted',
            deletedFrom('chat'),
            'picks_not_ready',
            1,
          ],
          [
            'only a project default is deleted',
            deletedFrom('project'),
            undefined,
            1,
          ],
        ])(
          'decides where a schedule runs while %s',
          async (_what, found, kept, asked) => {
            capabilities.mockResolvedValue({
              skills: [],
              plugins: [],
              ...found,
            });
            await expect(scheduled('claude')).resolves.toBe(kept);
            expect(capabilities).toHaveBeenCalledTimes(asked);
          },
        );

        it('leaves to core-daemon whether a resumed turn needs a deleted skill', async () => {
          capabilities.mockResolvedValue({
            skills: [],
            plugins: [],
            ...deletedFrom('chat'),
          });
          await expect(
            settings.appSendKeptBy('usage_resume', {
              ...MESSAGE_FOR_SCHEDULE,
              providerType: 'claude',
            }),
          ).resolves.toBeUndefined();
        });
      });

      it.each([
        ['plans', { planMode: true }, 'claude', 'plan_mode', undefined],
        [
          'owes its new agent the earlier messages',
          { providerSwitchSeedPending: true },
          'codex',
          'earlier_messages_owed',
          undefined,
        ],
        [
          'owes Cursor the earlier messages',
          { providerSwitchSeedPending: true },
          'cursor',
          'earlier_messages_owed',
          undefined,
        ],
      ] as const)(
        "CAN-9910: runs an automation's message in core-daemon in a chat that %s, like a person's",
        async (_what, fields, providerType, others, whole) => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType, ...fields },
            unreadable: [],
            answered: [],
          });
          const message = {
            projectId: 'project-1',
            worktreeId: '11111111-1111-4111-8111-111111111111',
            chatId: 'chat-1',
            userMessageId: 'message-1',
            text: 'Triage.',
            deferredToolsAllowed: true,
            botModeOrigins: [],
            providerType,
            ...(providerType === 'cursor' && { model: 'cursor-default' }),
          };
          await expect(
            settings.appSendKeptBy('schedule', message),
          ).resolves.toBe(others);
          await expect(
            settings.appSendKeptBy('schedule', {
              ...message,
              [SENT_UNATTENDED]: { wholeChat: true },
            } as ChatSendMessageRequest),
          ).resolves.toBe(whole);
        },
      );

      it('says that the tools are on when core-daemon runs a chat that never set them', async () => {
        await expect(
          routed({ deferredToolsAllowed: undefined }),
        ).resolves.toMatchObject({
          [PICKED_ROUTE]: 'daemon',
          deferredToolsAllowed: true,
        });
        missing(['senders_only_in_app']);
        const kept = await routed({ deferredToolsAllowed: undefined });
        expect(kept[PICKED_ROUTE]).toBe('main');
        expect(kept.deferredToolsAllowed).toBeUndefined();
      });

      it.each([
        ['cursor', 'cursor-default'],
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['antigravity', 'antigravity:gemini-4-neon'],
      ] as const)(
        'CAN-9912 keeps a %s chat in the app that core-daemon does not take, and takes a chat on Auto',
        async (providerType, model) => {
          const send = { providerType, model };
          const chat = {
            status: 'read',
            stored: { providerType },
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          };
          stored.mockResolvedValue({ ...chat, personalTurn: false });
          await expect(
            pick({ ...send, deferredToolsAllowed: false }),
          ).resolves.toBe('main');
          await expect(pick(send)).resolves.toBe('main');
          stored.mockResolvedValue({ ...chat, personalTurn: true });
          row.mockResolvedValue({ id: 'chat-1', modelSelectionMode: 'auto' });
          await expect(pick(send)).resolves.toBe('daemon');
          for (const deferredToolsAllowed of [true, false])
            await expect(
              pick({
                ...send,
                modelSelectionMode: 'auto',
                deferredToolsAllowed,
              }),
            ).resolves.toBe('daemon');
          row.mockResolvedValue({ id: 'chat-1', interfaceMode: 'claude-code' });
          await expect(pick(send)).resolves.toBe('daemon');
          await expect(
            pick({ ...send, interfaceMode: 'claude-code' }),
          ).resolves.toBe('daemon');
          row.mockResolvedValue({ id: 'chat-1' });
          await expect(pick({ providerType })).resolves.toBe('main');
          await expect(
            pick({ ...send, deferredToolsAllowed: false }),
          ).resolves.toBe('daemon');
        },
      );

      it.each([
        ['cursor', 'cursor-default'],
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['antigravity', 'antigravity:gemini-4-neon'],
      ] as const)(
        "CAN-9909: takes an organization's %s chat, and refuses it before the save when the rules block its model",
        async (providerType, model) => {
          const organizationId = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType },
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            personalTurn: true,
          });
          row.mockResolvedValue({
            id: 'chat-1',
            executionContext: `org:${organizationId}`,
          });
          for (const deferredToolsAllowed of [true, false]) {
            const send = { providerType, model, deferredToolsAllowed };
            blocked.mockResolvedValue(false);
            await expect(pick(send)).resolves.toBe('daemon');
            expect(blocked).toHaveBeenLastCalledWith(model, {
              kind: 'organization',
              organizationId,
            });
            blocked.mockResolvedValue(true);
            await expect(pick(send)).rejects.toThrow(
              'This model is blocked by your organization policy.',
            );
          }
          row.mockResolvedValue({ id: 'chat-1', executionContext: 'org:lost' });
          await expect(pick({ providerType, model })).rejects.toThrow(
            /settings/,
          );
        },
      );

      it.each([
        ['cursor', 'cursor-default', 'claude'],
        ['opencode', 'opencode:fixture%2Fmodel', 'opencode'],
        ['antigravity', 'antigravity:gemini-4-neon', 'claude'],
      ] as const)(
        'checks the selected tools and model of a %s project turn',
        async (providerType, model, provider) => {
          expect(list[providerType].everyChat).toEqual([]);
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType },
            unreadable: [],
            answered: [],
          });
          const send = { providerType, model, planMode: true };
          await expect(pick(send)).resolves.toBe('daemon');
          expect(capabilities).toHaveBeenLastCalledWith(
            expect.objectContaining({ provider }),
            expect.anything(),
            undefined,
            false,
            undefined,
            true,
          );
          const notAvailable = {
            skills: [],
            plugins: [],
            unprepared: ['Server not available'],
          };
          capabilities
            .mockResolvedValueOnce(notAvailable)
            .mockResolvedValueOnce(notAvailable);
          await expect(pick(send)).rejects.toThrow(/skills or plugins/);
          await expect(
            pick({ ...send, model: 'claude-sonnet-4-6' }),
          ).rejects.toThrow(/its model belongs to another agent/);
          await expect(
            pick({
              ...send,
              aiCreditsRouting: {
                active: true,
                scope: 'session',
                activatedAt: 1,
              },
            }),
          ).resolves.toBe('main');
          await expect(
            pick({ ...send, subscriptionBillingOverride: true }),
          ).resolves.toBe('daemon');
          expect(billing).not.toHaveBeenCalled();
        },
      );

      it('CAN-9909: refuses a chat whose session is gone before it is saved, in the words the chat shows', async () => {
        row.mockResolvedValue({ id: 'chat-1', staleSessionDetected: {} });
        for (const deferredToolsAllowed of [true, false])
          await expect(pick({ deferredToolsAllowed })).rejects.toThrow(
            /can no longer be resumed\. Continue in a new chat/,
          );
        expect(capabilities).not.toHaveBeenCalled();
      });

      it('CAN-9909: refuses a model that was taken away, and leaves one the app does not list to core-daemon once the payer is named', async () => {
        const entry = {
          modelId: 'taken-away',
          gatewayId: 'vendor/taken-away',
          family: 'custom',
          gatewayOnly: true,
          recommendedHarness: 'claude' as const,
          contextWindow: 200_000,
          supportsPromptCaching: true,
          supportedThinkingLevels: [],
          toolSchemaProfile: 'standard' as const,
        };
        const billed = {
          billing: {
            from: 'composer',
            displayed: 'subscription',
            choice: { kind: 'default' },
          },
        } as const;
        catalog.initAiGatewayModels([], [entry]);
        catalog.initAiGatewayModels([], []);
        for (const more of [{}, billed])
          await expect(pick({ model: 'taken-away', ...more })).rejects.toThrow(
            /no longer available\. Pick another model/,
          );
        row.mockResolvedValue({ id: 'chat-1', model: 'taken-away' });
        await expect(pick()).rejects.toThrow(/no longer available/);
        row.mockResolvedValue({ id: 'chat-1' });
        const unlisted = 'some-model@some-gateway';
        await expect(pick({ model: unlisted })).resolves.toBe('main');
        await expect(pick({ model: unlisted, ...billed })).resolves.toBe(
          'daemon',
        );
      });

      it.each([
        ['cursor', 'opencode:fixture%2Fmodel', 'Cursor', 'a Cursor'],
        ['opencode', 'cursor-default', 'OpenCode', 'an OpenCode'],
        ['antigravity', 'claude-sonnet-4-6', 'Google', 'a Google'],
        ['copilot', 'claude-sonnet-4-6', 'Copilot', 'a Copilot'],
      ] as const)(
        'CAN-9909: refuses a %s chat whose model %s belongs to another agent, and names its own agent',
        async (providerType, model, name, one) => {
          const words = `This chat runs on ${name}, but its model belongs to another agent. Choose ${one} model, then send again.`;
          if (providerType === 'copilot')
            stored.mockResolvedValue({
              status: 'read',
              stored: { providerType },
              personalTurn: true,
              unreadable: [],
              answered: [],
              copilotTurn: { kind: 'available' },
            });
          await expect(pick({ providerType, model })).rejects.toThrow(words);
          row.mockResolvedValue({ id: 'chat-1', model });
          await expect(pick({ providerType })).rejects.toThrow(words);
          await expect(
            settings.appSendKeptBy('schedule', {
              ...MESSAGE_FOR_SCHEDULE,
              providerType,
              model,
            }),
          ).resolves.toBe('model_of_another_agent');
          expect(capabilities).not.toHaveBeenCalled();
        },
      );

      it('CAN-9909: leaves an OpenCode chat on a gateway model where it is', async () => {
        await expect(
          pick({ providerType: 'opencode', model: 'some-model@some-gateway' }),
        ).resolves.toBe('main');
      });

      it.each([
        ['cursor', 'cursor-default'],
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['antigravity', 'antigravity:gemini-4-neon'],
      ] as const)(
        "CAN-9909: runs a %s chat without a model on the person's default",
        async (providerType, model) => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType },
            personalTurn: true,
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          modelDefault.mockResolvedValue({ model, provider: providerType });
          for (const deferredToolsAllowed of [true, false]) {
            const sent = { providerType, deferredToolsAllowed };
            await expect(pick(sent)).resolves.toBe('daemon');
            await expect(
              routed(sent).then((send) => settings.assertDaemonCanRun(send)),
            ).resolves.toBeUndefined();
          }
          expect(modelDefault).toHaveBeenLastCalledWith(
            expect.objectContaining({
              provider: providerType,
              workspaceId: 'project-1',
            }),
          );
          modelDefault.mockRejectedValue(new Error('no answer'));
          await expect(pick({ providerType })).resolves.toBe('main');
        },
      );

      it.each(['cursor', 'opencode', 'antigravity'] as const)(
        "CAN-9909: runs a %s chat without a model in core-daemon on another agent's default, with each check made for that agent",
        async (providerType) => {
          const saves = (more: object = {}): void =>
            void stored.mockResolvedValue({
              status: 'read',
              stored: { providerType, ...more },
              personalTurn: true,
              unreadable: [],
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });
          const defaultsTo = (provider: string, model: string): void =>
            void modelDefault.mockResolvedValue({ model, provider });
          const codex = jest.replaceProperty(list, 'codex', { everyChat: [] });
          try {
            saves();
            defaultsTo('claude', 'claude-sonnet-4-6');
            for (const deferredToolsAllowed of [true, false]) {
              const sent = { providerType, deferredToolsAllowed };
              await expect(
                routed(sent).then((send) => [
                  send.providerType,
                  send.model,
                  send[PICKED_ROUTE],
                ]),
              ).resolves.toEqual([providerType, undefined, 'daemon']);
              await expect(
                routed(sent).then((send) => settings.assertDaemonCanRun(send)),
              ).resolves.toBeUndefined();
              expect(capabilities).toHaveBeenLastCalledWith(
                expect.objectContaining({ provider: 'claude' }),
                expect.anything(),
                undefined,
                false,
                undefined,
                true,
              );
              const [paid, , model] = billing.mock.lastCall as unknown[];
              expect([paid, model]).toEqual(['claude', 'claude-sonnet-4-6']);
            }
            await expect(
              settings.sendAsItRuns(await routed({ providerType })),
            ).resolves.toMatchObject({ executionHarness: 'claude' });
            billing.mockResolvedValue('own_key');
            for (const deferredToolsAllowed of [true, false])
              await expect(
                pick({ providerType, deferredToolsAllowed }),
              ).resolves.toBe('main');
            billing.mockReset().mockResolvedValue(undefined);
            saves({ providerSwitchSeedPending: true });
            await expect(pick({ providerType })).resolves.toBe('main');
            saves();
            mkdirSync(join(dataDir, 'agent-secrets'));
            writeFileSync(
              join(dataDir, 'agent-secrets', 'chat-secrets.json'),
              JSON.stringify({ version: 1, chats: [] }),
            );
            writeFileSync(
              join(dataDir, 'agent-secrets', 'secret-file-paths.json'),
              JSON.stringify({ version: 1, files: ['/x/.env'] }),
            );
            await expect(pick({ providerType })).resolves.toBe('daemon');
            defaultsTo('codex', 'gpt-5.5');
            await expect(pick({ providerType })).resolves.toBe('main');
          } finally {
            codex.restore();
          }
        },
      );

      it('CAN-9909: starts an older chat on a local model on the agent chosen for that model, and says which', async () => {
        const model = 'ollama-llama3.2';
        catalog.initOllamaModels([
          {
            id: model,
            rawModelId: 'llama3.2',
            label: 'Llama 3.2',
            show: { capabilities: ['completion', 'tools'] },
          },
        ]);
        harnesses.initModelHarnessAssignments({
          revision: 1,
          assignments: [
            {
              modelId: model,
              source: 'ollama',
              harness: 'claude',
              defaultHarness: 'codex',
              configurable: true,
              overridden: true,
              availableHarnesses: ['claude', 'codex'],
              chatHarnesses: ['claude', 'codex'],
            },
          ],
        });
        try {
          for (const providerType of ['ollama', undefined] as const) {
            stored.mockResolvedValue({
              status: 'read',
              stored: { providerType },
              unreadable: [],
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });
            for (const session of [{}, { sdkSessionId: 'session-1' }]) {
              row.mockResolvedValue({
                id: 'chat-1',
                model,
                providerType,
                ...session,
              });
              await expect(routed({ providerType })).resolves.toMatchObject({
                executionHarness: 'claude',
                [PICKED_ROUTE]: 'daemon',
              });
            }
          }
        } finally {
          catalog.initOllamaModels([]);
          harnesses.initModelHarnessAssignments({
            revision: 0,
            assignments: [],
          });
        }
      });

      it.each([
        ['cursor', 'cursor-default'],
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['antigravity', 'antigravity:gemini-4-neon'],
      ] as const)(
        'CAN-9909: gives a chat that changed to %s its earlier messages in core-daemon',
        async (providerType, model) => {
          const chat = (more: object = {}): void => {
            stored.mockResolvedValue({
              status: 'read',
              stored: {
                providerType,
                providerSwitchSeedPending: true,
                ...more,
              },
              personalTurn: true,
              unreadable: [],
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });
          };
          chat();
          const send = { providerType, model };
          const sent = await routed(send);
          expect(sent[PICKED_ROUTE]).toBe('daemon');
          await expect(
            settings.assertDaemonCanRun(sent),
          ).resolves.toBeUndefined();
          await expect(
            pick({ ...send, deferredToolsAllowed: false }),
          ).resolves.toBe('daemon');
          chat({
            forkedFrom: { projectId: 'p', worktreeId: 'w', chatId: 'source' },
          });
          await expect(pick(send)).resolves.toBe('daemon');
        },
      );

      it('leaves a chat to the app, which picks its agent, when nothing names one that core-daemon runs', async () => {
        for (const [chat, providerType] of [
          [{ status: 'missing' }, undefined],
          [
            { status: 'read', stored: {}, unreadable: [], answered: [] },
            undefined,
          ],
          [{ status: 'missing' }, 'ollama'],
          [
            {
              status: 'read',
              stored: { providerType: 'ollama' },
              unreadable: [],
              answered: [],
            },
            undefined,
          ],
        ] as const) {
          stored.mockResolvedValue(chat);
          await expect(pick({ providerType })).resolves.toBe('main');
        }
        expect(capabilities).not.toHaveBeenCalled();
      });

      describe("CAN-9910: typed in the app's own window in a chat that saved no agent or model", () => {
        const COMPOSER = {
          disconnected: (): void => undefined,
          assertFresh: (): void => undefined,
        } as unknown as LocalComposerPress;
        const NEW_CHAT = {
          status: 'read',
          model: null,
          stored: {},
          unreadable: [],
          answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
        };
        const typed = (
          send: Partial<ChatSendMessageRequest> = {},
          options: Parameters<typeof settings.withStoredSendSettings>[1] = {
            localComposer: COMPOSER,
          },
        ): ReturnType<typeof settings.withStoredSendSettings> =>
          settings.withStoredSendSettings(
            {
              projectId: 'project-1',
              worktreeId: '11111111-1111-4111-8111-111111111111',
              chatId: 'chat-1',
              userMessageId: 'message-1',
              ...send,
            },
            options,
          );

        beforeEach(() => {
          stored.mockResolvedValue(NEW_CHAT);
          modelDefault.mockResolvedValue({
            provider: 'claude',
            model: 'claude-sonnet-4-6',
          });
        });

        it.each([
          ['claude', 'claude-sonnet-4-6'],
          ['codex', 'gpt-5.5'],
        ])(
          'runs in core-daemon on %s when the default model is one of its own',
          async (provider, model) => {
            modelDefault.mockResolvedValue({ provider, model });
            const sent = await typed();
            expect(sent).toMatchObject({
              providerType: provider,
              [PICKED_ROUTE]: 'daemon',
            });
            expect(sent.model).toBeUndefined();
            expect(modelDefault).toHaveBeenCalledWith({
              kind: 'owner.model.default',
              workspaceId: 'project-1',
              anyProvider: true,
            });
          },
        );

        it.each<[string, () => void]>([
          [
            'no default is available',
            (): void => void modelDefault.mockResolvedValue(null),
          ],
          [
            'the default cannot be read',
            (): void =>
              void modelDefault.mockRejectedValue(new Error('Unread.')),
          ],
          [
            'the chat itself cannot be read',
            (): void => void row.mockRejectedValue(new Error('Unread.')),
          ],
        ])(
          'goes where it went before, and is not refused here, when %s',
          async (_why, lose) => {
            lose();
            const sent = await typed();
            expect(sent).toMatchObject({ [PICKED_ROUTE]: 'main' });
            expect(sent.providerType).toBeUndefined();
          },
        );

        it.each<
          [
            string,
            Partial<ChatSendMessageRequest>,
            (() => void) | undefined,
            string,
          ]
        >([
          ['it names an agent', { providerType: 'codex' }, undefined, 'daemon'],
          [
            'it names a model',
            { model: 'claude-sonnet-4-6' },
            undefined,
            'main',
          ],
          [
            'it asks for Auto',
            { modelSelectionMode: 'auto' },
            undefined,
            'main',
          ],
          [
            'the chat is on Auto',
            {},
            (): void => {
              row.mockResolvedValue({
                id: 'chat-1',
                modelSelectionMode: 'auto',
              });
            },
            'main',
          ],
          [
            'the chat saved an agent',
            {},
            (): void => {
              stored.mockResolvedValue({
                ...NEW_CHAT,
                stored: { providerType: 'codex' },
              });
            },
            'daemon',
          ],
          [
            'the chat saved a model',
            {},
            (): void => {
              stored.mockResolvedValue({
                ...NEW_CHAT,
                model: 'claude-sonnet-4-6',
              });
            },
            'main',
          ],
          [
            'the chat still has a session',
            {},
            (): void => {
              stored.mockResolvedValue({
                ...NEW_CHAT,
                stored: { sdkSessionId: 'session-1' },
              });
            },
            'main',
          ],
          [
            'an older core-daemon cannot say which agent the chat saved',
            {},
            (): void => {
              stored.mockResolvedValue({ ...NEW_CHAT, answered: [] });
            },
            'main',
          ],
          [
            'the chat is a Bot chat',
            { projectId: APP_ADVISOR_PROJECT_ID },
            undefined,
            'main',
          ],
          [
            'the chat is in a Cowork project',
            {},
            (): void => {
              registry.registerWorkspaceTypes(
                new Map([['project-1', 'cowork']]),
              );
            },
            'main',
          ],
        ])(
          'looks up no default when %s',
          async (_why, send, prepare, route) => {
            prepare?.();
            try {
              const sent = await typed(send);
              expect(sent).toMatchObject({ ...send, [PICKED_ROUTE]: route });
              expect(sent.providerType).toBe(send.providerType);
              expect(modelDefault).not.toHaveBeenCalled();
            } finally {
              registry.resetWorkspaceRegistry();
            }
          },
        );

        it('leaves a chat with its tools off as it was', async () => {
          const sent = await typed({ deferredToolsAllowed: false });
          expect(sent.providerType).toBeUndefined();
          expect(modelDefault).not.toHaveBeenCalled();
        });

        it.each<
          [string, Parameters<typeof settings.withStoredSendSettings>[1]]
        >([
          ['from a paired device', { fromDevice: true }],
          ['by the app itself', {}],
        ])(
          'looks up no default for a message sent %s',
          async (_how, options) => {
            await expect(typed({}, options)).resolves.toMatchObject({
              [PICKED_ROUTE]: 'main',
            });
            expect(modelDefault).not.toHaveBeenCalled();
          },
        );
      });

      it('refuses a send that names no agent while the saved one cannot be read', async () => {
        stored.mockResolvedValue({
          status: 'read',
          stored: {},
          unreadable: ['providerType'],
          answered: [],
        });
        await expect(pick({ providerType: undefined })).rejects.toThrow(
          /read this chat.s settings/,
        );
        expect(capabilities).not.toHaveBeenCalled();
      });

      it('checks a plan for incompatible servers before choosing a host', async () => {
        stored.mockResolvedValue({
          status: 'read',
          stored: { providerType: 'codex', planMode: true },
          unreadable: [],
          answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
        });
        const plan = (): ReturnType<typeof settings.withStoredSendSettings> =>
          settings.withStoredSendSettings({
            projectId: 'project-1',
            worktreeId: '11111111-1111-4111-8111-111111111111',
            chatId: 'chat-1',
            userMessageId: 'message-1',
            providerType: 'codex',
            model: 'gpt-5.4',
            planMode: true,
            deferredToolsAllowed: true,
          });
        capabilities.mockResolvedValueOnce({
          skills: [],
          plugins: [],
          mcpServers: [{ name: 'remote' }],
          unprepared: [],
        });
        expect((await plan())[PICKED_ROUTE]).toBe('main');
        expect((await plan())[PICKED_ROUTE]).toBe('daemon');
      });

      it("keeps a plan on Auto in the app when Codex, which Auto may pick, couldn't use its MCP servers", async () => {
        let servers: object[] = [{ name: 'remote' }];
        capabilities.mockImplementation(
          ({ provider }: { readonly provider: string }) =>
            Promise.resolve({
              skills: [],
              plugins: [],
              unprepared: [],
              mcpServers: provider === 'codex' ? servers : [],
            }),
        );
        const plan = {
          model: 'claude-sonnet-4-6',
          modelSelectionMode: 'auto',
          planMode: true,
        } as const;
        await expect(pick(plan)).resolves.toBe('main');
        await expect(pick({ ...plan, planMode: false })).resolves.toBe(
          'daemon',
        );
        await expect(
          pick({ ...plan, modelSelectionMode: undefined }),
        ).resolves.toBe('daemon');
        servers = [];
        await expect(pick(plan)).resolves.toBe('daemon');
      });

      it('sends a native message from a terminal tab through the daemon', async () => {
        await expect(pick({ interfaceMode: 'claude-code' })).resolves.toBe(
          'daemon',
        );
        await expect(
          pick({ interfaceMode: 'claude-code', remoteInput: true }),
        ).resolves.toBe('main');
      });

      describe('CAN-9909: a message that a phone or a paired window sends to a project chat', () => {
        const PICKS = { ...NO_PICKS, collectionIds: ['collection-1'] };
        const DENY = {
          id: 'deny-1',
          behavior: 'deny' as const,
          target: { kind: 'command' as const, pattern: 'git push*' },
          createdAt: '2026-12-28T00:00:00.000Z',
          origin: 'prompt' as const,
        };
        const NOTE = { id: 'note-1', text: 'Use the new branch.' };
        const MESSAGE: ChatSendMessageRequest & ToolsOnSend = {
          projectId: 'project-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          clientUserMessageId: 'message-1',
          text: 'Go on',
          initiationSource: 'user',
          deferredToolsAllowed: true,
          providerType: 'claude',
          model: 'claude-sonnet-4-6',
          remoteInput: true,
          [SENT_BY_DEVICE]: true,
        };
        const SAVED = {
          status: 'read' as const,
          stored: {
            providerType: 'claude' as const,
            pluginSelections: PICKS,
            sessionApprovalRules: [DENY],
            pendingSystemInstructions: [NOTE],
          },
          unreadable: [],
          answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
        };
        const PAYER = {
          from: 'composer' as const,
          displayed: 'subscription' as const,
          choice: { kind: 'default' as const },
        };
        const BRIDGE = {
          controllerDeviceId: 'device-1',
          bridgeId: 7,
          ownerInstance: '00000000-0000-4000-8000-000000009909',
        };

        it.each<[string, Partial<ChatSendMessageRequest>]>([
          ['names the plugins of the chat', { pluginSelections: PICKS }],
          [
            'mentions a file',
            {
              fileReferences: [
                { displayPath: '@a.ts', absolutePath: '/repo/a.ts' },
              ],
            },
          ],
          ['is in a chat on Auto', { modelSelectionMode: 'auto' }],
        ])('can run in core-daemon when it %s', async (_what, fields) => {
          const { clientUserMessageId: _same, ...sent } = MESSAGE;
          void _same;
          const send = await plans.pairedMessageRoutedToDaemon({
            ...sent,
            ...fields,
          });
          expect(send).toMatchObject({ ...fields, [PICKED_ROUTE]: 'daemon' });
          expect(send).not.toHaveProperty('remoteInput');
        });

        it('CAN-9909: goes by the agent of the default when the chat saved no model, for its rules and for who is shown to pay', async () => {
          const { TOOLS_ON_GAPS: gaps } =
            await import('@canopy/core-runtime/node/agent/tools-on-turns');
          const codex = jest.replaceProperty(gaps, 'codex', { everyChat: [] });
          const newer = { ...DENY, behavior: 'newer' };
          const approvals =
            await import('../../lib/chat-turn-approval-authority');
          const mode = jest
            .spyOn(approvals, 'resolveCommittedChatApprovalMode')
            .mockResolvedValue('full-access');
          try {
            const {
              model: _model,
              clientUserMessageId: _same,
              ...sent
            } = MESSAGE;
            void [_model, _same];
            const press = {
              ...sent,
              providerType: 'cursor' as const,
              approvalMode: 'full-access' as const,
            };
            const routedOn = async (
              provider: string,
              model: string,
              rule: object = newer,
            ): Promise<object | undefined> => {
              stored.mockResolvedValue({
                ...SAVED,
                stored: {
                  providerType: 'cursor',
                  sessionApprovalRules: [rule],
                },
                personalTurn: true,
              });
              modelDefault.mockResolvedValue({ provider, model });
              return plans.pairedMessageRoutedToDaemon(press);
            };
            await expect(
              routedOn('claude', 'claude-sonnet-4-6'),
            ).resolves.toMatchObject({ [PICKED_ROUTE]: 'daemon' });
            await expect(
              routedOn('codex', 'gpt-5.5', DENY),
            ).resolves.toMatchObject({ [PICKED_ROUTE]: 'daemon' });
            await expect(routedOn('codex', 'gpt-5.5')).resolves.toBeUndefined();
            await expect(
              routedOn('codex', 'ollama-qwen3', DENY),
            ).resolves.toBeUndefined();
            const own = await routedOn('cursor', 'cursor-default');
            expect(own).toMatchObject({ [PICKED_ROUTE]: 'daemon' });
            await plans.daemonPairedMessage(own as never);
            expect(modelDefault).toHaveBeenLastCalledWith(
              expect.objectContaining({
                anyProvider: true,
                provider: 'cursor',
              }),
            );
          } finally {
            codex.restore();
            mode.mockRestore();
          }
        });

        type Steps = PairedWindowSends.PairedWindowSendSteps;
        interface Sending {
          readonly pairing: { holds: boolean };
          readonly reached: string[];
          readonly saved: ChatSendMessageRequest[];
          readonly start: jest.Mock<
            ReturnType<Steps['start']>,
            Parameters<Steps['start']>
          >;
          readonly send: (
            fields?: Partial<ChatSendMessageRequest>,
          ) => ReturnType<typeof PairedWindowSends.startPairedWindowSend>;
        }
        const sending = (
          over: Partial<Steps> = {},
          unpairsAt?: string,
        ): Sending => {
          const pairing = { holds: true };
          const reached: string[] = [];
          const saved: ChatSendMessageRequest[] = [];
          const start = jest.fn<
            ReturnType<Steps['start']>,
            Parameters<Steps['start']>
          >(async (send, device) => {
            await device.beforeSave();
            saved.push(send);
            return { disposition: 'dispatched' };
          });
          const steps: Steps = {
            assertFiles: () => Promise.resolve(),
            alreadyLaunched: () => Promise.resolve(false),
            memoryHeld: () => Promise.resolve(false),
            readSettings: () => Promise.resolve(SAVED),
            assertFree: () => Promise.resolve(),
            route: (send) => Promise.resolve(send),
            prepare: (send) => Promise.resolve({ ...send, billing: PAYER }),
            assertMayStart: () => Promise.resolve(),
            start,
            definiteReason: () => Promise.resolve(null),
            ...over,
          };
          const watched = new Proxy(steps, {
            get:
              (all, name: keyof Steps) =>
              (...given: unknown[]): unknown => {
                reached.push(name);
                if (name === unpairsAt) pairing.holds = false;
                return Reflect.apply(all[name], all, given) as unknown;
              },
          });
          return {
            pairing,
            reached,
            saved,
            start,
            send: (fields = {}): ReturnType<Sending['send']> =>
              pairedWindow.startPairedWindowSend(
                { ...MESSAGE, ...fields },
                { bridge: BRIDGE, canCommit: () => pairing.holds },
                watched,
              ),
          };
        };

        it('starts in core-daemon for that device, with what the chat has saved', async () => {
          const { send, saved, start } = sending();
          await expect(
            send({
              pluginSelections: PICKS,
              sessionApprovalRules: [DENY],
              pendingSystemInstructions: [NOTE],
              interfaceMode: 'claude-code',
              billing: PAYER,
            }),
          ).resolves.toEqual({ disposition: 'dispatched' });
          const device = start.mock.calls[0]?.[1];
          expect(device?.bridge).toEqual(BRIDGE);
          expect(device?.canCommit()).toBe(true);
          expect(saved).toEqual([
            expect.objectContaining({
              userMessageId: 'message-1',
              interfaceMode: 'canopy',
              billing: PAYER,
            }),
          ]);
          expect(saved[0]).not.toHaveProperty('clientUserMessageId');
        });

        it.each<[string, Partial<ChatSendMessageRequest>, Partial<Steps>]>([
          [
            'names plugins the chat has not saved',
            { pluginSelections: NO_PICKS },
            {},
          ],
          [
            'blocks a tool that no saved rule blocks',
            {
              sessionApprovalRules: [
                { ...DENY, target: { kind: 'command', pattern: 'rm *' } },
              ],
            },
            {},
          ],
          [
            'carries an instruction the chat does not hold',
            {
              pendingSystemInstructions: [{ ...NOTE, text: 'Something else' }],
            },
            {},
          ],
          [
            'showed another payer',
            { billing: { ...PAYER, displayed: 'ai_credits' } },
            {},
          ],
          ['joins a running turn', { sendWhileRunning: 'steer' }, {}],
          [
            'cannot have its settings read',
            { pluginSelections: PICKS },
            {
              readSettings: (): ReturnType<Steps['readSettings']> =>
                Promise.resolve({ status: 'unread' }),
            },
          ],
          [
            'needs something only the app has',
            {},
            {
              route: (): ReturnType<Steps['route']> =>
                Promise.resolve(undefined),
            },
          ],
          [
            'cannot be checked before it is saved',
            {},
            {
              assertMayStart: (): ReturnType<Steps['assertMayStart']> =>
                Promise.reject(new Error('Busy.')),
            },
          ],
        ])('stays in the app when it %s', async (_what, fields, over) => {
          const { send, saved } = sending(over);
          await expect(send(fields)).resolves.toBeUndefined();
          expect(saved).toEqual([]);
        });

        it.each<[string, keyof Steps | undefined, Partial<Steps>]>([
          ['before anything is checked', undefined, {}],
          [
            'while a message that already runs is looked up',
            'alreadyLaunched',
            {
              alreadyLaunched: (): Promise<boolean> => Promise.resolve(true),
            },
          ],
          ['before the message is prepared', 'route', {}],
          ['while the message is prepared', 'prepare', {}],
          ['just before it is saved', 'assertMayStart', {}],
        ])(
          'sends nothing, here or in the app, once the device is no longer paired: %s',
          async (_when, unpairsAt, over) => {
            const { pairing, reached, saved, send } = sending(over, unpairsAt);
            if (!unpairsAt) pairing.holds = false;
            await expect(send()).rejects.toMatchObject({
              name: 'ChatSendAuthorizationRevokedError',
            });
            expect(reached.at(-1)).toBe(unpairsAt);
            expect(saved).toEqual([]);
          },
        );

        it("refuses a file outside the chat's folder before anything else, also for a message that already runs", async () => {
          const { reached, saved, send } = sending({
            assertFiles: () => Promise.reject(new Error('Outside.')),
            alreadyLaunched: () => Promise.resolve(true),
          });
          await expect(send()).rejects.toThrow('Outside.');
          expect(reached).toEqual(['assertFiles']);
          expect(saved).toEqual([]);
        });

        it('never gives the app a message core-daemon was asked to save', async () => {
          const lost: Partial<Steps> = {
            start: async (_send, device) => {
              await device.beforeSave();
              throw new Error('No answer.');
            },
          };
          await expect(sending(lost).send()).rejects.toThrow(
            /may have reached the computer/,
          );
          await expect(
            sending({
              ...lost,
              definiteReason: () => Promise.resolve('The chat is busy.'),
            }).send(),
          ).rejects.toMatchObject({
            name: 'MessageRefusedBeforeSaveError',
            message: 'The chat is busy.',
          });
          const conflict = (more: object): Promise<unknown> =>
            sending({
              start: async (_send, device) => {
                await device.beforeSave();
                throw new runtimeErrors.CanopyOperationError({
                  kind: 'conflict',
                  message: 'Another request holds this key.',
                  retry: { kind: 'never' },
                  ...more,
                });
              },
              definiteReason: (error) =>
                Promise.resolve(remoteSends.definiteRefusalOf(error)),
            }).send();
          await expect(conflict({})).rejects.toThrow(
            /may have reached the computer/,
          );
          await expect(
            conflict({
              code: 'core.chat.turn.launch.refused',
              details: { reason: 'not_admitted' },
            }),
          ).rejects.toMatchObject({ name: 'MessageRefusedBeforeSaveError' });
          const again = sending({
            alreadyLaunched: () => Promise.resolve(true),
          });
          await expect(again.send()).resolves.toEqual({
            disposition: 'already_accepted',
          });
          expect(again.saved).toEqual([]);
        });
      });

      it('CAN-9909: routing direct sends rechecks the payer before a switched chat on Auto can move', async () => {
        stored.mockResolvedValue({
          status: 'read',
          stored: { providerType: 'claude', providerSwitchSeedPending: true },
          unreadable: [],
          answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
        });
        const auto = { modelSelectionMode: 'auto' } as const;
        billing.mockResolvedValueOnce('own_key');
        await expect(pick(auto)).resolves.toBe('main');
        const sent = await routed(auto);
        expect(sent[PICKED_ROUTE]).toBe('daemon');
        await expect(
          settings.assertDaemonCanRun(sent),
        ).resolves.toBeUndefined();
      });

      it('picks core-daemon once it has everything the chat uses', async () => {
        await expect(pick()).resolves.toBe('daemon');
        missing(['senders_only_in_app']);
        await expect(pick()).resolves.toBe('main');
      });

      it('CAN-9909: keeps a chat in the app while a turn that ran there left work running', async () => {
        background.mockReturnValue(true);
        await expect(pick()).resolves.toBe('main');
        expect(background).toHaveBeenCalledWith(
          'project-1',
          '11111111-1111-4111-8111-111111111111',
          'chat-1',
        );
        background.mockReturnValue(false);
        await expect(pick()).resolves.toBe('daemon');
      });

      it.each([true, false])(
        'CAN-9909: tells core-daemon that a chat has work running: %s',
        async (running) => {
          background.mockReturnValue(running);
          const chat = {
            projectId: 'project-1',
            worktreeId: '11111111-1111-4111-8111-111111111111',
            chatId: 'chat-1',
          };
          const { answerChatCloseOwnerRequest } = closeAnswers;
          await expect(
            answerChatCloseOwnerRequest(
              {
                request: { action: 'owner.chat.backgroundWork.read', ...chat },
              },
              {} as never,
            ),
          ).resolves.toEqual({
            result: {
              status: 'owner',
              value: { kind: 'chat.backgroundWork.read', running },
            },
          });
          expect(background).toHaveBeenCalledWith(...Object.values(chat));
        },
      );

      it('refuses a send when its skills, plugins or MCP servers are not ready there', async () => {
        capabilities.mockResolvedValue({
          skills: [],
          plugins: [],
          unprepared: ["An MCP server can't be used yet."],
        });
        await expect(pick()).rejects.toThrow(/skills or plugins/);
        expect(capabilities).toHaveBeenCalledTimes(2);
        capabilities.mockRejectedValueOnce(new Error('no answer'));
        await expect(pick()).rejects.toThrow(/skills or plugins/);
      });

      it.each([
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['antigravity', 'antigravity:gemini-4-neon'],
      ] as const)(
        'CAN-9912 carries a project file reference on a %s send',
        async (providerType, model) => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType },
            personalTurn: true,
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          const fileReferences = [
            { displayPath: '@a.ts', absolutePath: '/repo/a.ts' },
          ];
          for (const deferredToolsAllowed of [true, false]) {
            const send = await routed({
              providerType,
              model,
              fileReferences,
              deferredToolsAllowed,
            });
            expect(send).toMatchObject({
              fileReferences,
              [PICKED_ROUTE]: 'daemon',
            });
          }
        },
      );

      it.each([
        { attachmentPaths: ['/a.txt'] },
        {
          fileReferences: [
            { displayPath: '@a.ts', absolutePath: '/repo/a.ts' },
          ],
        },
      ])('picks core-daemon for a message with files: %j', async (files) => {
        const send = await routed(files);
        expect(send).toMatchObject({ ...files, [PICKED_ROUTE]: 'daemon' });
      });

      it.each([
        [
          'another chat holds a secret',
          'chat-secrets.json',
          {
            version: 1,
            chats: [
              {
                scope: { projectId: 'p', worktreeId: 'w', chatId: 'other' },
                secrets: { KEY: {} },
              },
            ],
          },
          'daemon',
        ],
        [
          'a secrets file exists',
          'secret-file-paths.json',
          { version: 1, files: ['/x/.env'] },
          'daemon',
        ],

        [
          'no chat holds one',
          'chat-secrets.json',
          { version: 1, chats: [] },
          'daemon',
        ],
      ])('when %s', async (_what, name, content, route) => {
        mkdirSync(join(dataDir, 'agent-secrets'));
        writeFileSync(
          join(dataDir, 'agent-secrets', 'chat-secrets.json'),
          JSON.stringify({ version: 1, chats: [] }),
        );
        writeFileSync(
          join(dataDir, 'agent-secrets', name),
          typeof content === 'string' ? content : JSON.stringify(content),
        );
        await expect(pick()).resolves.toBe(route);
        expect(capabilities).toHaveBeenCalledTimes(route === 'daemon' ? 1 : 0);
        if (_what === 'another chat holds a secret')
          await expect(pick({ model: 'ollama-llama3.2' })).resolves.toBe(
            'main',
          );
      });

      it.each([
        ['cursor', 'cursor-default', 'auto', 'daemon'],
        ['opencode', 'opencode:fixture%2Fmodel', 'ask', 'daemon'],
        ['cursor', 'cursor-default', 'full-access', 'daemon'],
        ['opencode', 'opencode:fixture%2Fmodel', 'full-access', 'daemon'],
        ['antigravity', 'antigravity:gemini-4-neon', 'ask', 'daemon'],
        ['antigravity', 'antigravity:gemini-4-neon', 'full-access', 'daemon'],
      ] as const)(
        'CAN-9909: a %s chat on %s with a saved secret, in %s mode, runs in: %s',
        async (providerType, model, approvalMode, route) => {
          mkdirSync(join(dataDir, 'agent-secrets'));
          writeFileSync(
            join(dataDir, 'agent-secrets', 'chat-secrets.json'),
            JSON.stringify({
              version: 1,
              chats: [
                {
                  scope: {
                    projectId: 'project-1',
                    worktreeId: '11111111-1111-4111-8111-111111111111',
                    chatId: 'chat-1',
                  },
                  secrets: { MY_API_KEY: {} },
                },
              ],
            }),
          );
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType },
            personalTurn: true,
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          await expect(
            pick({ providerType, model, approvalMode }),
          ).resolves.toBe(route);
          row.mockResolvedValue({
            id: 'chat-1',
            executionContext: 'org:0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
          });
          await expect(
            pick({ providerType, model, approvalMode }),
          ).resolves.toBe(providerType === 'antigravity' ? route : 'main');
        },
      );

      it('does not send if the saved secrets cannot be checked', async () => {
        mkdirSync(join(dataDir, 'agent-secrets'));
        writeFileSync(join(dataDir, 'agent-secrets', 'chat-secrets.json'), '{');
        await expect(pick()).rejects.toThrow(/check saved secrets/);
        expect(capabilities).not.toHaveBeenCalled();
      });

      it('CAN-10964: does not send if the saved secrets are gone and only their file list is left', async () => {
        mkdirSync(join(dataDir, 'agent-secrets'));
        writeFileSync(
          join(dataDir, 'agent-secrets', 'secret-file-paths.json'),
          JSON.stringify({ version: 1, files: [] }),
        );
        await expect(pick()).rejects.toThrow(/check saved secrets/);
        expect(capabilities).not.toHaveBeenCalled();
      });

      it('retries an unread chat once before using its settings or refusing', async () => {
        row.mockRejectedValueOnce(new Error('no answer'));
        await expect(pick()).resolves.toBe('daemon');
        expect(row).toHaveBeenCalledTimes(2);
        row.mockClear().mockRejectedValue(new Error('no answer'));
        await expect(pick()).rejects.toThrow(/read this chat.s settings/);
        expect(row).toHaveBeenCalledTimes(2);
      });

      it('uses the second settings read when the first one was incomplete', async () => {
        stored.mockResolvedValueOnce({ status: 'unread' });
        await expect(pick()).resolves.toBe('daemon');
        expect(stored).toHaveBeenCalledTimes(2);
      });

      it.each<[string, () => Promise<unknown>]>([
        [
          'has a model only the app can run',
          (): Promise<unknown> =>
            Promise.resolve({ id: 'chat-1', model: 'some-model@some-gateway' }),
        ],
      ])('keeps a stored chat in the app that %s', async (_what, read) => {
        row.mockImplementation(read);
        await expect(pick()).resolves.toBe('main');
        expect(capabilities).not.toHaveBeenCalled();
      });

      it.each<[string, object, string | undefined, 'main' | 'daemon']>([
        ['has its session', { sdkSessionId: 's' }, undefined, 'daemon'],
        [
          'stops at a saved message',
          {
            sdkSessionId: 's',
            forkedFrom: { resumePointRequired: true },
          },
          'entry-1',
          'daemon',
        ],
        [
          'has lost the message to stop at',
          {
            sdkSessionId: 's',
            forkedFrom: { resumePointRequired: true },
          },
          undefined,
          'daemon',
        ],
        ['has no session', {}, undefined, 'daemon'],
      ])(
        'routes the first message of a fork that %s',
        async (_what, fork, claudeForkResumeAt, route) => {
          stored.mockResolvedValue({
            status: 'read',
            stored: {
              providerType: 'claude',
              claudeForkSessionOnNextSend: true,
              ...fork,
            },
            ...(claudeForkResumeAt && { claudeForkResumeAt }),
            unreadable: [],
            answered: [],
          });
          const send = await routed({
            claudeForkSession: true,
            claudeForkResumeAt: 'entry-1',
          });
          expect(send[PICKED_ROUTE]).toBe(route);
          expect(send).not.toHaveProperty('claudeForkSession');
          expect(send).not.toHaveProperty('claudeForkResumeAt');
          missing(['load_more_tools']);
          stored.mockResolvedValue({
            ...((await stored()) as object),
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          await expect(
            pick({ deferredToolsAllowed: false, model: 'claude-sonnet-4-6' }),
          ).resolves.toBe('daemon');
        },
      );

      const CREDITS = {
        active: true,
        scope: 'persistent' as const,
        activatedAt: 1_700_000_000_000,
        modelId: 'credits-model',
      };
      it.each([
        [
          'AI Credits',
          { aiCreditsRouting: CREDITS },
          {
            from: 'composer',
            displayed: 'ai_credits',
            choice: {
              kind: 'ai_credits',
              scope: 'persistent',
              activatedAt: CREDITS.activatedAt,
              modelId: CREDITS.modelId,
            },
          },
        ],
        [
          'the subscription',
          { subscriptionBillingOverride: true },
          {
            from: 'composer',
            displayed: 'subscription',
            choice: { kind: 'subscription' },
          },
        ],
      ] as const)(
        'CAN-9911: moves a chat set to %s once the app confirms that payer, and sends nothing when it changes first',
        async (_payer, chosen, statement) => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'claude', ...chosen },
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          await pick();
          expect(billing).toHaveBeenLastCalledWith(
            'claude',
            expect.objectContaining({ ...chosen, ownSignInOnly: true }),
            '',
          );
          const sent = await routed({ billing: statement });
          expect(sent[PICKED_ROUTE]).toBe('daemon');
          expect(billing).toHaveBeenLastCalledWith(
            'claude',
            expect.objectContaining({ ...chosen, ownSignInOnly: false }),
            '',
          );
          const { billing: _stated, ...launched } = sent;
          void _stated;
          await expect(
            settings.assertDaemonCanRun(launched, { statesPayer: true }),
          ).resolves.toBeUndefined();
          expect(billing).toHaveBeenLastCalledWith(
            'claude',
            expect.objectContaining({ ownSignInOnly: false }),
            '',
          );
          billing.mockResolvedValue('billed_route');
          await expect(settings.assertDaemonCanRun(sent)).rejects.toThrow(
            /could not be read|nothing was sent|try again/i,
          );
          await expect(pick({ billing: statement })).resolves.toBe('main');
        },
      );

      it.each([
        ['Auto', { modelSelectionMode: 'auto' }],
        ['Persistent effort', { thinkingLevel: 'persistent' }],
      ] as const)(
        "CAN-9911: leaves it to core-daemon to check a payer the message states, also when it isn't the person's own: %s",
        async (_what, choice) => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'codex' },
            unreadable: [],
            answered: [],
          });
          await expect(
            pick({
              ...choice,
              providerType: 'codex',
              model: 'gpt-5.5',
              billing: {
                from: 'composer',
                displayed: 'subscription',
                choice: { kind: 'default' },
              },
            }),
          ).resolves.toBe('daemon');
          expect(billing).toHaveBeenLastCalledWith(
            'codex',
            expect.objectContaining({ ownSignInOnly: false }),
            'gpt-5.5',
          );
        },
      );

      it.each(['own_key', 'app_token', 'billed_route'])(
        'keeps a chat in the app while nothing confirms that core-daemon can use its payer: %s',
        async (unserved) => {
          billing.mockResolvedValueOnce(unserved);
          await expect(pick()).resolves.toBe('main');
          expect(capabilities).not.toHaveBeenCalled();
          await expect(pick()).resolves.toBe('daemon');
        },
      );

      it.each([true, false])(
        "CAN-9909: keeps a person's message in the app when nobody can read who pays for it, after one more try, tools on: %s",
        async (deferredToolsAllowed) => {
          const send = { deferredToolsAllowed, model: 'claude-sonnet-4-6' };
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'claude' },
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          billing.mockRejectedValueOnce(new Error('no answer'));
          await expect(pick(send)).resolves.toBe('daemon');
          billing.mockRejectedValue(new Error('no answer for sk-secret'));
          await expect(pick(send)).resolves.toBe('main');
          expect(JSON.stringify(warned.mock.calls)).not.toContain('sk-secret');
        },
      );

      it.each([
        { deferredToolsAllowed: true },
        { deferredToolsAllowed: false, model: 'claude-sonnet-4-6' },
      ])(
        "CAN-9909: gives a person's message back when the AI Credits of its chat can't pay: %j",
        async (send) => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'claude', aiCreditsRouting: CREDITS },
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          billing.mockResolvedValue('credits_cannot_pay');
          await expect(pick(send)).rejects.toThrow(
            /AI Credits can't pay.*choose another provider/,
          );
        },
      );

      it.each([
        ['nobody can read who pays for it', 'billing'],
        ["AI Credits can't pay for it", 'credits_cannot_pay'],
      ])(
        "CAN-9909: keeps the app's own message in the app while %s",
        async (_when, reason) => {
          if (reason === 'billing')
            billing.mockRejectedValue(new Error('no answer'));
          else billing.mockResolvedValue(reason);
          await expect(
            settings.appSendKeptBy('merge_or_ci_chat', {
              projectId: 'project-1',
              worktreeId: '11111111-1111-4111-8111-111111111111',
              chatId: 'chat-1',
              userMessageId: 'message-1',
              text: 'Go on',
              deferredToolsAllowed: true,
              providerType: 'claude',
              model: 'claude-sonnet-4-6',
              botModeOrigins: [],
            }),
          ).resolves.toBe(reason);
        },
      );

      it('CAN-9909: leaves AI Credits chosen for Cursor to core-daemon, which refuses them as the app does', async () => {
        const cursor = jest.replaceProperty(list, 'cursor', { everyChat: [] });
        try {
          stored.mockResolvedValue({
            status: 'read',
            personalTurn: true,
            stored: { providerType: 'cursor' },
            unreadable: [],
            answered: [],
          });
          await expect(
            pick({
              providerType: 'cursor',
              model: 'cursor-default',
              aiCreditsRouting: {
                active: true,
                scope: 'persistent',
                activatedAt: 1,
              },
            }),
          ).resolves.toBe('daemon');
        } finally {
          cursor.restore();
        }
      });

      describe('with its tools off', () => {
        const OFF = {
          deferredToolsAllowed: false,
          model: 'claude-sonnet-4-6',
        } as const;
        const chat = (over: object = {}, answered?: string[]): void => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'claude', ...over },
            unreadable: [],
            answered: answered ?? [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
        };
        beforeEach(() => chat());

        it('starts a saved plan with its tools off and an explicit plan with them on', async () => {
          chat({ planMode: true });
          await expect(routed(OFF)).resolves.toMatchObject({
            planMode: true,
            [PICKED_ROUTE]: 'daemon',
          });
          chat();
          await expect(pick({ planMode: true })).resolves.toBe('daemon');
        });

        it('moves once core-daemon has all but the tools it may not load', async () => {
          missing(['senders_only_in_app']);
          await expect(pick(OFF)).resolves.toBe('main');
          expect(capabilities).not.toHaveBeenCalled();
          missing(['load_more_tools']);
          await expect(pick()).resolves.toBe('main');
          await expect(pick(OFF)).resolves.toBe('daemon');
          missing(['base_branch_tool']);
          await expect(pick(OFF)).resolves.toBe('main');
        });

        it.each(['saved', 'inherited', 'older service'])(
          'preserves the daemon refusal for %s settings',
          async (kind) => {
            if (kind === 'saved')
              chat({ pluginSelections: { pluginRefs: ['a'] } });
            if (kind === 'inherited')
              inherited.mockResolvedValue({ pluginRefs: ['a'] });
            if (kind === 'older service') chat({}, []);
            await expect(pick(OFF)).rejects.toThrow(
              kind === 'older service' ? /older version/ : /plugins/,
            );
          },
        );
        it.each<[string, () => void, Partial<ToolsOnSend>?]>([
          [
            'pays with its own key',
            (): void => {
              billing.mockResolvedValue('own_key');
            },
          ],
          ['came from another device', (): void => undefined, DEVICE],
        ])('stays in the app when it %s', async (_what, given, send = {}) => {
          given();
          await expect(pick({ ...OFF, ...send })).resolves.toBe('main');
        });
      });

      describe('sent by the app itself', () => {
        const SENT: ChatSendMessageRequest = {
          projectId: 'project-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          text: 'Go on',
          initiationSource: 'automation',
          deferredToolsAllowed: true,
          providerType: 'claude',
          model: 'claude-sonnet-4-6',
          botModeOrigins: [],
        };
        const closed: { restore: () => void }[] = [];
        const closeGap = (sender: AppSender): void => {
          closed.push(
            jest.replaceProperty(senders.APP_SENDER_GAPS, sender, []),
          );
        };
        afterEach(() => {
          for (const each of closed.splice(0)) each.restore();
        });
        const route = async (
          sender: AppSender,
          request: Partial<ChatSendMessageRequest> = {},
        ): Promise<unknown> => {
          const send = { ...SENT, ...request };
          return (await settings.storedRouteFacts(send, sender, send))[
            PICKED_ROUTE
          ];
        };

        it.each([['stop_resume', 'resumes_only_main_turns']] as const)(
          'a %s stays in the app because of %s, and follows its chat once that is closed',
          async (sender, gap) => {
            expect(APP_SENDER_GAPS[sender]).toEqual([gap]);
            await expect(settings.appSendKeptBy(sender, SENT)).resolves.toBe(
              gap,
            );
            await expect(route(sender)).resolves.toBe('main');
            expect(stored).not.toHaveBeenCalled();
            closeGap(sender);
            await expect(route(sender)).resolves.toBe('daemon');
            missing(['senders_only_in_app']);
            await expect(route(sender)).resolves.toBe('main');
          },
        );

        const STILL_IN_APP = {
          stop_resume: 'resumes_only_main_turns',
        } as const;
        const isStillInApp = (
          sender: string,
        ): sender is keyof typeof STILL_IN_APP =>
          Object.hasOwn(STILL_IN_APP, sender);

        it.each(Object.keys(APP_SENDER_GAPS) as AppSender[])(
          "CAN-9909: a %s keeps only its own turn in the app, and never a person's",
          async (sender) => {
            const send = own.asOwnRetry({ ...SENT }, 'me@example.com');
            await expect(settings.appSendKeptBy(sender, send)).resolves.toBe(
              isStillInApp(sender) ? STILL_IN_APP[sender] : undefined,
            );
            await expect(pick()).resolves.toBe('daemon');
          },
        );

        it.each<[string, Partial<ChatSendMessageRequest>, () => void, string]>([
          [
            'nobody says who started it',
            { botModeOrigins: undefined },
            (): void => undefined,
            'starter_unknown',
          ],
          [
            'it does not say whether tools are on',
            { deferredToolsAllowed: undefined },
            (): void => undefined,
            'tools_not_stated',
          ],
          [
            'the app pays for it',
            {},
            (): void => {
              billing.mockResolvedValue('own_key');
            },
            'billing',
          ],
          [
            'its chat is in plan mode',
            { planMode: true },
            (): void => undefined,
            'plan_mode',
          ],
          [
            'a part of it came from an email',
            {
              watcherFired: {
                kind: 'combined',
                combinedWatchers: [
                  { kind: 'ci', text: 'The build is red' },
                  { kind: 'bot-trigger:v1:gmail:live', text: 'An email' },
                ],
              },
            },
            (): void => undefined,
            'starter_unknown',
          ],
        ])('stays in the app when %s', async (_what, request, given, why) => {
          given();
          await expect(
            settings.appSendKeptBy('merge_or_ci_chat', { ...SENT, ...request }),
          ).resolves.toBe(why);
        });

        it('routes a split from its source settings and verified starter, including a branch', async () => {
          const source = {
            projectId: SENT.projectId,
            worktreeId: SENT.worktreeId,
            chatId: SENT.chatId,
          };
          const options = {
            providerType: SENT.providerType,
            model: 'claude-sonnet-4-6',
            deferredToolsAllowed: true,
          } satisfies Parameters<typeof split.splitRouteOf>[1];
          const pickSplit = (): Promise<SplitSend.SplitRoute> =>
            split.splitRouteOf(source, options, []);
          await expect(pickSplit()).resolves.toBe('daemon');
          await expect(
            split.splitRouteOf(source, options, undefined),
          ).resolves.toBe('main');
          await expect(
            split.splitRouteOf(source, options, 'floor'),
          ).resolves.toBe('main');
          await expect(
            split.splitRouteOf(
              source,
              { ...options, deferredToolsAllowed: undefined },
              [],
            ),
          ).resolves.toBe('main');
          billing.mockResolvedValue('own_key');
          await expect(pickSplit()).resolves.toBe('main');
          billing.mockResolvedValue(undefined);
          missing(['base_branch_tool']);
          await expect(pickSplit()).resolves.toBe('main');
        });

        describe("a watcher's message", () => {
          const WOKEN: ChatSendMessageRequest = {
            ...SENT,
            initiationSource: 'user',
            deferredToolsAllowed: undefined,
            watcherFired: { kind: 'ci' },
            watcherDeliveryId: 'delivery-1',
            hiddenContext: { kind: 'canopy-watcher-event', text: 'log lines' },
          };
          const keeps = (chat: object, unreadable: string[] = []): void =>
            void stored.mockResolvedValue({
              status: 'read',
              stored: { providerType: 'claude', ...chat },
              unreadable,
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });

          it.each([
            ['opencode', 'opencode:fixture%2Fmodel'],
            ['antigravity', 'antigravity:gemini-4-neon'],
          ] as const)(
            'CAN-9912 routes %s watchers and paired sends with both tool settings',
            async (providerType, model) => {
              for (const deferredToolsAllowed of [true, false]) {
                keeps({ providerType, deferredToolsAllowed });
                row.mockResolvedValue({ id: 'chat-1', model });
                const send = { ...WOKEN, providerType, model };
                await expect(watcher.watcherSendOf(send)).resolves.toEqual({
                  send: { ...send, deferredToolsAllowed },
                  needsMain: false,
                });
                await expect(
                  pick({
                    providerType,
                    model,
                    deferredToolsAllowed,
                    remoteInput: true,
                  }),
                ).resolves.toBe('main');
              }
            },
          );

          it.each([
            ['on, when its chat never set them', undefined, true],
            ['on', true, true],
            ['off', false, false],
          ])(
            'goes to core-daemon and says that its tools are %s',
            async (_what, deferredToolsAllowed, stated) => {
              keeps({ deferredToolsAllowed });
              await expect(watcher.watcherSendOf(WOKEN)).resolves.toEqual({
                send: { ...WOKEN, deferredToolsAllowed: stated },
                needsMain: false,
              });
            },
          );

          it.each(['claude', 'codex'] as const)(
            'goes to core-daemon from a chat in plan mode on %s, and leaves the mode to the chat',
            async (providerType) => {
              keeps({ providerType, planMode: true });
              const { send, needsMain } = await watcher.watcherSendOf({
                ...WOKEN,
                providerType,
                planMode: true,
              });
              expect({ plans: send.planMode, needsMain }).toEqual({
                plans: undefined,
                needsMain: false,
              });
            },
          );

          it.each<[string, Partial<ChatSendMessageRequest>, () => void]>([
            [
              'its agent still lacks something there',
              {},
              (): void => missing(['delegation']),
            ],
            [
              'nobody says who started it',
              { botModeOrigins: undefined },
              (): void => undefined,
            ],
            [
              'core-daemon does not run its agent',
              { providerType: 'cursor' },
              (): void => undefined,
            ],
            [
              'it uses Persistent effort',
              { thinkingLevel: 'persistent' },
              (): void => undefined,
            ],
            [
              'the app pays for it',
              {},
              (): void => void billing.mockResolvedValue('own_key'),
            ],
            [
              "the app holds its chat's session",
              {},
              (): void => void session.mockReturnValue({}),
            ],
            [
              "its chat's settings cannot be read",
              {},
              (): void => void stored.mockResolvedValue({ status: 'unread' }),
            ],
            [
              "its chat's settings are read only in part",
              {},
              (): void => keeps({}, ['modelConfig']),
            ],
            [
              'nobody can read whether its chat is in plan mode',
              {},
              (): void => keeps({}, ['planMode']),
            ],
            [
              'its chat plans on Codex with an MCP server',
              { providerType: 'codex', planMode: true },
              (): void =>
                void capabilities.mockResolvedValue({
                  skills: [],
                  plugins: [],
                  mcpServers: [{ name: 'tracker' }],
                  unprepared: [],
                }),
            ],
            [
              'its new agent is owed the earlier messages',
              {},
              (): void => keeps({ providerSwitchSeedPending: true }),
            ],
            [
              'an MCP server is not served',
              {},
              (): void =>
                void capabilities.mockResolvedValue({
                  skills: [],
                  plugins: [],
                  unprepared: ['An MCP server is not served.'],
                }),
            ],
            [
              'nobody can say what it uses',
              {},
              (): void => void capabilities.mockRejectedValue(new Error('No')),
            ],
          ])('stays with the app when %s', async (_why, request, given) => {
            given();
            const send = { ...WOKEN, ...request };
            await expect(watcher.watcherSendOf(send)).resolves.toEqual({
              send,
              needsMain: true,
            });
          });

          describe('held to its Bots', () => {
            const LIMITED: readonly [
              string,
              Partial<ChatSendMessageRequest>,
              Partial<ChatSendMessageRequest>?,
            ][] = [
              ['nobody recorded who started it', { botModeOrigins: undefined }],
              ['a Bot is behind it', { botModeOrigins: ['app_advisor'] }],
              ['its Bots cannot be read', { botModeOrigins: 'floor' }],
            ];
            const EMAIL: Partial<ChatSendMessageRequest> = {
              watcherFired: {
                kind: 'combined',
                combinedWatchers: [
                  { kind: 'ci', text: 'The build is red' },
                  { kind: 'bot-trigger:v1:gmail:live', text: 'An email' },
                ],
              },
            };

            it.each([...LIMITED, ['a part of it is an email', EMAIL] as const])(
              'goes to a core-daemon that can hold it to them, with its record, when %s',
              async (_what, request) => {
                for (const deferredToolsAllowed of [true, false]) {
                  keeps({ deferredToolsAllowed });
                  const send = { ...WOKEN, ...request };
                  const stated = { ...send, deferredToolsAllowed };
                  daemonSession.mockResolvedValue(serving(17));
                  await expect(watcher.watcherSendOf(send)).resolves.toEqual({
                    send,
                    needsMain: true,
                  });
                  await expect(route('watcher', stated)).resolves.toBe('main');
                  daemonSession.mockResolvedValue(serving(18));
                  await expect(watcher.watcherSendOf(send)).resolves.toEqual({
                    send: stated,
                    needsMain: false,
                  });
                  await expect(route('watcher', stated)).resolves.toBe(
                    'daemon',
                  );
                }
              },
            );

            it.each(LIMITED)(
              "sends an agent's message there too, also to a chat in plan mode unless it is on Codex with an MCP server, when %s",
              async (_what, request) => {
                const kept = (
                  chat: Partial<ChatSendMessageRequest> = {},
                ): Promise<unknown> =>
                  settings.appSendKeptBy('agent_message', {
                    ...SENT,
                    ...request,
                    ...chat,
                  });
                await expect(kept()).resolves.toBe('starter_unknown');
                daemonSession.mockResolvedValue(serving(18));
                await expect(kept()).resolves.toBeUndefined();
                keeps({ planMode: true });
                await expect(kept({ planMode: true })).resolves.toBeUndefined();
                const codex = {
                  providerType: 'codex',
                  model: 'gpt-5.5',
                  planMode: true,
                } as const;
                keeps(codex);
                await expect(kept(codex)).resolves.toBeUndefined();
                capabilities.mockResolvedValue({
                  skills: [],
                  plugins: [],
                  mcpServers: [{ name: 'tracker' }],
                  unprepared: [],
                });
                await expect(kept(codex)).resolves.toBe('plan_mode');
              },
            );

            it('stays with the app when its record is damaged or no watcher is named, and so does every other sender', async () => {
              daemonSession.mockResolvedValue(serving(18));
              const bots: Partial<ChatSendMessageRequest> = {
                botModeOrigins: ['app_advisor'],
              };
              for (const [sender, request] of [
                ['watcher', { ...bots, watcherFired: undefined }],
                ['watcher', { botModeOriginsUnrecorded: true }],
                ['agent_message', { botModeOriginsUnrecorded: true }],
                ['schedule', bots],
                ['automatic_retry', bots],
                ['merge_or_ci_chat', bots],
                ['split_chat', bots],
                ['new_chat', bots],
              ] satisfies [
                Parameters<typeof settings.appSendKeptBy>[0],
                Partial<ChatSendMessageRequest>,
              ][])
                await expect(
                  settings.appSendKeptBy(
                    sender,
                    own.asOwnRetry(
                      {
                        ...WOKEN,
                        deferredToolsAllowed: true,
                        ...request,
                      },
                      'me@example.com',
                    ),
                  ),
                ).resolves.toBe('starter_unknown');
            });

            const COPILOT = {
              providerType: 'copilot',
              model: 'copilot:gpt-5',
            } as const;
            const onCopilot = (chat: object): void =>
              void stored.mockResolvedValue({
                status: 'read',
                stored: { ...COPILOT, ...chat },
                unreadable: [],
                answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
                personalTurn: true,
                copilotTurn: { kind: 'available' },
                bringsCopilotHistory: true,
                hidesCopilotSecrets: true,
              });

            it.each(LIMITED)(
              'goes to core-daemon from a chat in plan mode too, and leaves the mode to the chat, when %s',
              async (_what, request) => {
                daemonSession.mockResolvedValue(serving(18));
                keeps({ planMode: true });
                const { send, needsMain } = await watcher.watcherSendOf({
                  ...WOKEN,
                  ...request,
                  planMode: true,
                });
                expect({ plans: send.planMode, needsMain }).toEqual({
                  plans: undefined,
                  needsMain: false,
                });
              },
            );

            it('stays with the app on Auto or Persistent, and while earlier messages are owed', async () => {
              daemonSession.mockResolvedValue(serving(18));
              const kept = (
                more: Partial<ChatSendMessageRequest> = {},
              ): Promise<unknown> =>
                settings.appSendKeptBy('watcher', {
                  ...WOKEN,
                  botModeOrigins: undefined,
                  ...more,
                });
              await expect(kept({ modelSelectionMode: 'auto' })).resolves.toBe(
                'auto_model',
              );
              await expect(kept({ thinkingLevel: 'persistent' })).resolves.toBe(
                'persistent_effort',
              );
              keeps({ providerSwitchSeedPending: true });
              await expect(kept()).resolves.toBe('earlier_messages_owed');
              onCopilot({ providerSwitchSeedPending: true });
              await expect(kept(COPILOT)).resolves.toBe(
                'earlier_messages_owed',
              );
            });

            it.each([
              ['Claude', true],
              ['Claude', false],
              ['Copilot', true],
              ['Copilot', false],
              ['a default that moved to Claude', true],
              ['a default that moved to Claude', false],
            ] as const)(
              'never gets a saved secret on %s, so it waits for a core-daemon that hides them (tools on: %s)',
              async (agent, deferredToolsAllowed) => {
                daemonSession.mockResolvedValue(serving(18));
                const moved = agent === 'a default that moved to Claude';
                if (agent === 'Claude') keeps({ deferredToolsAllowed });
                else onCopilot({ deferredToolsAllowed });
                if (moved)
                  modelDefault.mockResolvedValue({
                    provider: 'claude',
                    model: 'claude-sonnet-4-6',
                  });
                mkdirSync(join(dataDir, 'agent-secrets'));
                writeFileSync(
                  join(dataDir, 'agent-secrets', 'chat-secrets.json'),
                  JSON.stringify({
                    version: 1,
                    chats: [
                      {
                        scope: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
                        secrets: { KEY: {} },
                      },
                    ],
                  }),
                );
                for (const sender of ['watcher', 'agent_message'] as const) {
                  const kept = (): Promise<unknown> =>
                    settings.appSendKeptBy(sender, {
                      ...WOKEN,
                      ...(agent !== 'Claude' && COPILOT),
                      ...(moved && { model: undefined }),
                      deferredToolsAllowed,
                      botModeOrigins: undefined,
                    });
                  hidesSecrets.mockResolvedValue(false);
                  await expect(kept()).resolves.toBe('secrets_present');
                  hidesSecrets.mockResolvedValue(true);
                  await expect(kept()).resolves.toBeUndefined();
                }
              },
            );
          });
        });

        it('follows the chat of a merge or CI message that says no Bot is behind it', async () => {
          expect(APP_SENDER_GAPS.merge_or_ci_chat).toEqual([]);
          await expect(route('merge_or_ci_chat')).resolves.toBe('daemon');
          for (const botModeOrigins of [undefined, ['app-advisor']] as const)
            await expect(
              settings.appSendKeptBy('merge_or_ci_chat', {
                ...SENT,
                botModeOrigins,
              } as never),
            ).resolves.toBe('starter_unknown');
          missing(['senders_only_in_app']);
          await expect(route('merge_or_ci_chat')).resolves.toBe('main');
        });

        it.each([
          ['auto_model', { modelSelectionMode: 'auto' as const }, {}],
          ['persistent_effort', { thinkingLevel: 'persistent' as const }, {}],
          ['earlier_messages_owed', {}, { providerSwitchSeedPending: true }],
        ])(
          'keeps a chat that the app itself starts in the app: %s',
          async (why, send, chat) => {
            stored.mockResolvedValue({
              status: 'read',
              stored: { providerType: 'claude', ...chat },
              unreadable: [],
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });
            for (const sender of [
              'split_chat',
              'merge_or_ci_chat',
              'usage_resume',
              'watcher',
              'schedule',
            ] as const)
              await expect(
                settings.appSendKeptBy(sender, { ...SENT, ...send }),
              ).resolves.toBe(why);
          },
        );

        it.each<[string, object, string | undefined]>([
          [
            'the subscription',
            { subscriptionBillingOverride: true },
            undefined,
          ],
          ['AI Credits', { aiCreditsRouting: CREDITS }, undefined],
          [
            'AI Credits for this session only, which a new chat never gets',
            { aiCreditsRouting: { ...CREDITS, scope: 'session' } },
            'billing',
          ],
        ])(
          'CAN-9909: decides where a split chat runs that pays with %s',
          async (_what, choice, why) => {
            stored.mockResolvedValue({
              status: 'read',
              stored: { providerType: 'claude', ...choice },
              unreadable: [],
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });
            await expect(
              settings.appSendKeptBy('split_chat', { ...SENT, ...choice }),
            ).resolves.toBe(why);
            if (why === undefined)
              expect(billing).toHaveBeenLastCalledWith(
                'claude',
                expect.objectContaining({ ...choice, ownSignInOnly: false }),
                SENT.model,
              );
          },
        );

        it('keeps the first decision for an already checked send, even if its settings have changed', async () => {
          for (const picked of ['main', 'daemon'] as const) {
            const send = { ...SENT, [PICKED_ROUTE]: picked };
            const facts = await settings.storedRouteFacts(
              send,
              senders.appSenderOf(send, 'hook-chat'),
              send,
            );
            expect(facts[PICKED_ROUTE]).toBe(picked);
          }
          expect(stored).not.toHaveBeenCalled();
        });

        it("follows its chat with the app's own usage-limit resume, which core-daemon takes", async () => {
          expect(APP_SENDER_GAPS.usage_resume).toEqual([]);
          await expect(route('usage_resume')).resolves.toBe('daemon');
          await expect(
            route('usage_resume', {
              botModeOrigins: undefined,
              deferredToolsAllowed: undefined,
            }),
          ).resolves.toBe('daemon');
          billing.mockResolvedValueOnce('own_key');
          await expect(route('usage_resume')).resolves.toBe('main');
          missing(['senders_only_in_app']);
          await expect(route('usage_resume')).resolves.toBe('main');
        });

        it('follows its chat with a resume after a sign-in to the agent, which core-daemon takes', async () => {
          expect(APP_SENDER_GAPS.sign_in_resume).toEqual([]);
          await expect(
            route('sign_in_resume', {
              botModeOrigins: undefined,
              deferredToolsAllowed: undefined,
            }),
          ).resolves.toBe('daemon');
          missing(['senders_only_in_app']);
          await expect(route('sign_in_resume')).resolves.toBe('main');
        });

        it("follows its chat with the app's own resume after a restart, which core-daemon takes", async () => {
          expect(APP_SENDER_GAPS.restart_resume).toEqual([]);
          const unsaid = {
            botModeOrigins: undefined,
            deferredToolsAllowed: undefined,
          };
          await expect(route('restart_resume', unsaid)).resolves.toBe('daemon');
          billing.mockResolvedValueOnce('own_key');
          await expect(route('restart_resume', unsaid)).resolves.toBe('main');
          missing(['senders_only_in_app']);
          await expect(route('restart_resume', unsaid)).resolves.toBe('main');
        });

        it('CAN-9909: follows its chat with a resume after a tool sign-in that names the account of the stopped turn', async () => {
          expect(APP_SENDER_GAPS.tool_sign_in_resume).toEqual([]);
          const kept = (
            account: string | undefined,
            request: Partial<ChatSendMessageRequest> = {},
          ): Promise<unknown> =>
            settings.appSendKeptBy(
              'tool_sign_in_resume',
              own.asOwnUsageResume({ ...SENT, ...request }, account),
            );
          await expect(kept('me@example.com')).resolves.toBeUndefined();
          await expect(
            kept('me@example.com', { deferredToolsAllowed: undefined }),
          ).resolves.toBeUndefined();
          await expect(kept(undefined)).resolves.toBe('account_not_named');
          await expect(
            kept('me@example.com', { providerType: 'cursor' }),
          ).resolves.toBe('account_not_named');
          await expect(route('tool_sign_in_resume')).resolves.toBe('main');
          missing(['senders_only_in_app']);
          await expect(kept('me@example.com')).resolves.toBe(
            'senders_only_in_app',
          );
        });

        it('follows its chat with an automatic retry that names its account and its starter', async () => {
          expect(APP_SENDER_GAPS.automatic_retry).toEqual([]);
          const kept = (
            request: Partial<ChatSendMessageRequest> = {},
            account: string | undefined = 'me@example.com',
          ): Promise<unknown> =>
            settings.appSendKeptBy(
              'automatic_retry',
              own.asOwnRetry({ ...SENT, ...request }, account),
            );
          await expect(kept()).resolves.toBeUndefined();
          await expect(
            kept({ deferredToolsAllowed: undefined }),
          ).resolves.toBeUndefined();
          await expect(route('automatic_retry')).resolves.toBe('main');
          await expect(
            settings.appSendKeptBy(
              'automatic_retry',
              own.asOwnRetry({ ...SENT }, undefined),
            ),
          ).resolves.toBe('account_not_named');
          await expect(kept({ botModeOrigins: undefined })).resolves.toBe(
            'starter_unknown',
          );
          await expect(kept({ botModeOrigins: 'floor' })).resolves.toBe(
            'starter_unknown',
          );
          await expect(
            kept({
              hiddenContext: {
                kind: 'file-comment-instructions',
                text: 'Line 4: rename this',
              },
            }),
          ).resolves.toBe('refused_in_core_daemon');
          missing(['senders_only_in_app']);
          await expect(kept()).resolves.toBe('senders_only_in_app');
        });

        it('moves a resume that must stay on one connection only for Claude, whose turns core-daemon can hold to it', async () => {
          expect(APP_SENDER_GAPS.pinned_resume).toEqual([]);
          const pinned = { deferredToolsAllowed: undefined };
          await expect(route('pinned_resume', pinned)).resolves.toBe('daemon');
          for (const providerType of ['codex', 'cursor', undefined] as const)
            await expect(
              settings.appSendKeptBy('pinned_resume', {
                ...SENT,
                providerType,
              }),
            ).resolves.toBe('pinned_agent');
          missing(['senders_only_in_app']);
          await expect(route('pinned_resume', pinned)).resolves.toBe('main');
        });

        it("moves the app's own message in a chat with approval rules, but not in a Codex chat with one it can't apply", async () => {
          const withRules = (
            providerType: 'claude' | 'codex',
            behavior = 'deny',
          ): void =>
            void stored.mockResolvedValue({
              status: 'read',
              stored: {
                providerType,
                sessionApprovalRules: [
                  {
                    id: 'deny-1',
                    behavior,
                    target: { kind: 'command', pattern: 'git push*' },
                    createdAt: '2026-12-26T00:00:00.000Z',
                    origin: 'prompt',
                  },
                ],
              },
              unreadable: [],
              answered: [],
            });
          withRules('claude');
          await expect(route('usage_resume')).resolves.toBe('daemon');
          await expect(
            settings.assertDaemonRunsAppSend(SENT),
          ).resolves.toBeUndefined();
          const codex = {
            providerType: 'codex',
            model: 'gpt-5.5',
          } as const;
          withRules('codex');
          await expect(route('usage_resume', codex)).resolves.toBe('daemon');
          await expect(
            settings.assertDaemonRunsAppSend({ ...SENT, ...codex }),
          ).resolves.toBeUndefined();
          withRules('codex', 'newer');
          await expect(route('usage_resume', codex)).resolves.toBe('main');
          await expect(
            settings.assertDaemonRunsAppSend({ ...SENT, ...codex }),
          ).rejects.toMatchObject({
            payload: { details: { reason: 'host_state_unwired' } },
          });
        });

        it('CAN-9911: never counts a message whose Bots nobody recorded as one with a known starter', () => {
          const known = (more: object): boolean =>
            senders.isKnownStarter('watcher', { botModeOrigins: [], ...more });
          expect(known({})).toBe(true);
          expect(known({ botModeOriginsUnrecorded: true })).toBe(false);
        });

        it('follows its chat when an agent sends it and says no Bot is behind it', async () => {
          expect(APP_SENDER_GAPS.agent_message).toEqual([]);
          await expect(
            settings.appSendKeptBy('agent_message', SENT),
          ).resolves.toBeUndefined();
          await expect(
            settings.appSendKeptBy('agent_message', {
              ...SENT,
              botModeOrigins: undefined,
            }),
          ).resolves.toBe('starter_unknown');
          missing(['senders_only_in_app']);
          await expect(
            settings.appSendKeptBy('agent_message', SENT),
          ).resolves.toBe('senders_only_in_app');
        });

        it.each([true, false])(
          "main itself runs an agent's or an automation's message that was left with it (tools on: %s)",
          async (deferredToolsAllowed) => {
            const facts = await settings.storedRouteFacts(
              { ...SENT, deferredToolsAllowed },
              'agent_message',
            );
            expect(facts[PICKED_ROUTE]).toBe('main');
            expect(
              resolveChatSendRoute({
                route: () => 'daemon',
                platform: () => 'win32',
              })(facts),
            ).toBe('in_process');
          },
        );

        describe('a schedule asks its own entry, not the one of a person', () => {
          const scheduled = (
            request: Partial<ChatSendMessageRequest> = {},
            sender: AppSender | undefined = 'schedule',
          ): ReturnType<typeof settings.withStoredSendSettings> =>
            settings.withStoredSendSettings(
              { ...SENT, ...request },
              sender && { sender },
            );

          it('goes to core-daemon with its tools on, and says so', async () => {
            expect(APP_SENDER_GAPS.schedule).toEqual([]);
            const send = await scheduled({ deferredToolsAllowed: undefined });
            expect(send).toMatchObject({
              [PICKED_ROUTE]: 'daemon',
              deferredToolsAllowed: true,
              initiationSource: 'automation',
              botModeOrigins: [],
            });
            await expect(
              settings.assertDaemonCanRun(send, { sender: 'schedule' }),
            ).resolves.toBeUndefined();
            await expect(
              settings.assertDaemonCanRun(await scheduled()),
            ).rejects.toThrow();
          });

          it.each<[string, () => Promise<unknown>]>([
            [
              'nobody says who started it',
              (): Promise<unknown> => scheduled({ botModeOrigins: undefined }),
            ],
            [
              'a Bot started it',
              (): Promise<unknown> =>
                scheduled({ botModeOrigins: ['app_advisor'] }),
            ],
            [
              'core-daemon lacks something its chat needs',
              (): Promise<unknown> => {
                missing(['base_branch_tool']);
                return scheduled();
              },
            ],
            [
              'its model is picked automatically',
              (): Promise<unknown> => scheduled({ modelSelectionMode: 'auto' }),
            ],
            [
              'it uses Persistent effort',
              (): Promise<unknown> =>
                scheduled({ thinkingLevel: 'persistent' }),
            ],
            [
              'its new agent is owed the earlier messages',
              (): Promise<unknown> => {
                stored.mockResolvedValue({
                  status: 'read',
                  stored: {
                    providerType: 'claude',
                    providerSwitchSeedPending: true,
                  },
                  unreadable: [],
                  answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
                });
                return scheduled();
              },
            ],
            [
              'its own entry is open',
              (): Promise<unknown> => {
                closed.push(
                  jest.replaceProperty(senders.APP_SENDER_GAPS, 'schedule', [
                    'way_to_core_daemon',
                  ]),
                );
                return scheduled();
              },
            ],
          ])('stays in the app when %s', async (_what, pickOne) => {
            await expect(pickOne()).resolves.toMatchObject({
              [PICKED_ROUTE]: 'main',
            });
          });

          const chatHas = (chat: object): void => {
            stored.mockResolvedValue({
              status: 'read',
              stored: { providerType: 'claude', ...chat },
              unreadable: [],
              answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
            });
            row.mockResolvedValue({ id: 'chat-1', model: 'claude-sonnet-4-6' });
          };
          const PICKS = {
            collectionIds: [],
            skillRefs: [{ sourceId: 'source-1', skillName: 'report' }],
            pluginRefs: [],
          };
          const OFF = {
            deferredToolsAllowed: false,
            model: 'claude-sonnet-4-6',
          } as const;

          it.each([
            ['with its tools on', {}],
            ['with its tools off', OFF],
          ])('keeps plan mode in core-daemon %s', async (_which, tools) => {
            chatHas({ planMode: true });
            await expect(
              scheduled({ ...tools, planMode: true }),
            ).resolves.toMatchObject({
              [PICKED_ROUTE]: 'daemon',
              planMode: true,
            });
          });

          it.each<
            [string, 'main' | 'daemon', object, Partial<ChatSendMessageRequest>]
          >([
            [
              'the plugins its chat has',
              'daemon',
              { pluginSelections: PICKS },
              { pluginSelections: PICKS },
            ],
            [
              'other plugins than its chat has',
              'main',
              {},
              { pluginSelections: PICKS },
            ],
            [
              'plugins while the tools are off',
              'main',
              { pluginSelections: PICKS },
              { ...OFF, pluginSelections: PICKS },
            ],
            [
              'the payer its chat chose, with the tools off',
              'daemon',
              { subscriptionBillingOverride: true },
              { ...OFF, subscriptionBillingOverride: true },
            ],
            [
              'another payer than its chat chose',
              'main',
              {},
              { ...OFF, subscriptionBillingOverride: true },
            ],
          ])('with %s goes to %s', async (_what, goesTo, chat, request) => {
            chatHas(chat);
            await expect(scheduled(request)).resolves.toMatchObject({
              [PICKED_ROUTE]: goesTo,
            });
          });

          it('CAN-9911: runs on the payer its chat chose with the tools on, only once the app confirms it', async () => {
            const chosen = { subscriptionBillingOverride: true };
            chatHas(chosen);
            await expect(scheduled(chosen)).resolves.toMatchObject({
              [PICKED_ROUTE]: 'daemon',
            });
            expect(billing).toHaveBeenLastCalledWith(
              'claude',
              expect.objectContaining({ ...chosen, ownSignInOnly: false }),
              'claude-sonnet-4-6',
            );
            billing.mockResolvedValue('billed_route');
            await expect(scheduled(chosen)).resolves.toMatchObject({
              [PICKED_ROUTE]: 'main',
            });
          });

          it('goes to core-daemon from a Codex chat with approval rules of its own, like a message a person sends', async () => {
            chatHas({
              providerType: 'codex',
              sessionApprovalRules: [
                { id: 'rule-1', behavior: 'deny', toolName: 'Bash' },
              ],
            });
            row.mockResolvedValue({ id: 'chat-1', model: 'gpt-5.5' });
            const codex = {
              deferredToolsAllowed: false,
              providerType: 'codex',
              model: 'gpt-5.5',
            } as const;
            await expect(scheduled(codex)).resolves.toMatchObject({
              [PICKED_ROUTE]: 'daemon',
            });
            await expect(pick(codex)).resolves.toBe('daemon');
          });

          it.each([
            ['cursor', 'cursor-default', 'daemon'],
            ['opencode', 'opencode:fixture%2Fmodel', 'daemon'],
            ['antigravity', 'antigravity:gemini-4-neon', 'daemon'],
          ] as const)(
            'checks a %s schedule with its own selection and both tool settings',
            async (providerType, model, route) => {
              chatHas({ providerType });
              row.mockResolvedValue({ id: 'chat-1', model });
              for (const deferredToolsAllowed of [true, false]) {
                await expect(
                  scheduled({ providerType, model, deferredToolsAllowed }),
                ).resolves.toMatchObject({ [PICKED_ROUTE]: route });
              }
            },
          );
        });

        it('knows the sender from how the app sends it', () => {
          const resumeFor = (reason: string): AppSender | undefined =>
            appSenderOf(
              {
                autoResume: { reason, resendsUserMessage: false },
              } as never,
              'usage-resume',
            );
          expect(appSenderOf({}, undefined)).toBeUndefined();
          expect(appSenderOf({}, undefined, { startNowOnly: true })).toBe(
            'automatic_retry',
          );
          expect(
            appSenderOf({}, 'usage-resume', {
              startNowOnly: true,
              pinned: true,
            }),
          ).toBe('pinned_resume');
          expect(appSenderOf({}, 'watcher-delivery', { pinned: true })).toBe(
            'watcher',
          );
          expect(appSenderOf({}, 'hook-chat')).toBeUndefined();
          expect(appSenderOf({}, 'watcher-delivery')).toBe('watcher');
          expect(appSenderOf({}, 'managed-delegation')).toBeUndefined();
          expect(resumeFor('usage_limit')).toBe('usage_resume');
          expect(resumeFor('authentication')).toBe('sign_in_resume');
          expect(resumeFor('provider_sign_in')).toBe('sign_in_resume');
          expect(resumeFor('auth_recovery')).toBe('tool_sign_in_resume');
          expect(resumeFor('app_shutdown')).toBe('restart_resume');
          expect(resumeFor('anything_newer')).toBe('restart_resume');
          expect(appSenderOf({}, 'usage-resume')).toBe('stop_resume');
        });
      });

      it('keeps a new rebase chat for the first shared gap or its own payer', async () => {
        const reason = (): Promise<unknown> =>
          prompts.mainPromptMainReason(
            {
              projectId: 'project-1',
              worktreeId: 'w',
              tab: {
                id: 'chat-1',
                createdAt: '2026-12-26T00:00:00.000Z',
                title: 'Rebase',
                messages: [],
                model: 'claude-sonnet-4-6',
                providerType: 'claude',
                executionHarness: 'claude',
              },
            },
            'person',
          );
        missing(['base_branch_tool', 'delegation']);
        await expect(reason()).resolves.toBe('base_branch_tool');
        missing(['delegation']);
        await expect(reason()).resolves.toBe('delegation');
        missing([]);
        await expect(reason()).resolves.toBeUndefined();
        billing.mockResolvedValue('own_key');
        await expect(reason()).resolves.toBe('billing');
      });

      it('routes a hook with tools on when core-daemon knows outside events, no Bot is named and nothing is missing', async () => {
        const reason = (
          botModeOrigins?: ChatSendMessageRequest['botModeOrigins'],
        ): Promise<unknown> =>
          prompts.mainPromptMainReason(
            {
              projectId: 'project-1',
              worktreeId: 'w',
              botModeOrigins,
              tab: {
                id: 'chat-1',
                createdAt: '2026-12-26T00:00:00.000Z',
                title: 'Hook',
                messages: [],
                model: 'claude-sonnet-4-6',
                providerType: 'claude',
                executionHarness: 'claude',
                deferredToolsAllowed: true,
              },
            },
            'hook',
          );
        await expect(reason()).resolves.toBe('starter_unknown');
        daemonSession.mockResolvedValue(serving(9));
        await expect(reason()).resolves.toBe('starter_unknown');
        daemonSession.mockResolvedValue(serving(10));
        await expect(reason()).resolves.toBeUndefined();
        await expect(reason('floor')).resolves.toBe('starter_unknown');
        missing(['load_more_tools']);
        await expect(reason([])).resolves.toBe('load_more_tools');
        missing([]);
        await expect(reason([])).resolves.toBeUndefined();
        inherited.mockResolvedValue({ pluginRefs: ['a'] });
        await expect(reason([])).resolves.toBe('plugins');
      });

      it('keeps a hook chat in the app while a Bot is named or something is missing', async () => {
        const reason = (botModeOrigins?: unknown): Promise<unknown> =>
          prompts.mainPromptMainReason(
            {
              projectId: 'project-1',
              worktreeId: '11111111-1111-4111-8111-111111111111',
              tab: {
                id: 'chat-1',
                deferredToolsAllowed: false,
                executionHarness: 'claude',
                providerType: 'claude',
                model: 'claude-sonnet-4-6',
                planMode: true,
                messages: [],
              },
              botModeOrigins,
            } as never,
            'hook',
          );
        missing(['base_branch_tool']);
        await expect(reason()).resolves.toBe('base_branch_tool');
        await expect(reason(['app-advisor'])).resolves.toBe('starter_unknown');
        await expect(reason([])).resolves.toBe('base_branch_tool');
        missing(['load_more_tools']);
        await expect(reason([])).resolves.toBe('plan_mode');
      });

      it.each([
        { aiCreditsRouting: { active: true, scope: 'persistent' } },
        { subscriptionBillingOverride: true },
        {},
      ])(
        "reads who pays for the app's own prompt by the choice of its chat: %j",
        async (chosen) => {
          const chat = {
            projectId: 'project-1',
            worktreeId: '11111111-1111-4111-8111-111111111111',
          };
          billing.mockResolvedValue('app_token');
          await expect(
            prompts.mainPromptMainReason(
              {
                ...chat,
                tab: {
                  id: 'chat-1',
                  deferredToolsAllowed: false,
                  executionHarness: 'claude',
                  providerType: 'claude',
                  model: 'claude-sonnet-4-6',
                  messages: [],
                  ...chosen,
                },
              } as never,
              'person',
            ),
          ).resolves.toBe('billing');
          expect(billing.mock.calls).toEqual([
            [
              'claude',
              expect.objectContaining({ ...chat, chatId: 'chat-1', ...chosen }),
              'claude-sonnet-4-6',
            ],
          ]);
        },
      );

      it.each([
        ['a hook, whose sender core-daemon knows', 'hook'],
        ["the person's own prompt, whose payer the app names", 'person'],
      ] as const)(
        'CAN-9909: lets any payer core-daemon can use pay for %s',
        async (_what, starter) => {
          missing([]);
          await expect(
            prompts.mainPromptMainReason(
              {
                projectId: 'project-1',
                worktreeId: '11111111-1111-4111-8111-111111111111',
                botModeOrigins: [],
                tab: {
                  id: 'chat-1',
                  executionHarness: 'claude',
                  providerType: 'claude',
                  model: 'claude-sonnet-4-6',
                  messages: [],
                  aiCreditsRouting: CREDITS,
                },
              } as never,
              starter,
            ),
          ).resolves.toBeUndefined();
          expect(billing).toHaveBeenLastCalledWith(
            'claude',
            expect.objectContaining({ aiCreditsRouting: CREDITS }),
            'claude-sonnet-4-6',
          );
          expect(billing.mock.lastCall).not.toHaveProperty('1.ownSignInOnly');
        },
      );

      describe('while the background service that answers with its own logins is connected (CAN-9909)', () => {
        const PLACE = {
          projectId: 'project-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
        };
        const connects = (agentCustody?: 'daemon' | 'desktop'): void =>
          void daemonSession.mockResolvedValue({
            ...serving(6),
            runtime: { ...(agentCustody && { agentCustody }) },
          });
        const stores = (choices: object): void =>
          void stored.mockResolvedValue({
            status: 'read',
            stored: choices,
            unreadable: [],
            answered: CORE_CHAT_HOSTED_TURN_BASE_FIELDS,
          });
        const FROM_APP: ChatSendMessageRequest = {
          ...PLACE,
          chatId: 'chat-1',
          userMessageId: 'message-1',
          text: 'Go on',
          initiationSource: 'automation',
          deferredToolsAllowed: true,
          providerType: 'claude',
          model: 'claude-sonnet-4-6',
          botModeOrigins: [],
        };
        const pickedIn = (send: object): unknown =>
          Reflect.get(send, PICKED_ROUTE);
        const schedule = async (
          request: Partial<ChatSendMessageRequest> = {},
        ): Promise<unknown> =>
          pickedIn(
            await settings.withStoredSendSettings(
              { ...FROM_APP, ...request },
              { sender: 'schedule' },
            ),
          );
        const ownPrompt = (): Promise<unknown> =>
          prompts.mainPromptMainReason(
            {
              ...PLACE,
              tab: {
                id: 'chat-1',
                executionHarness: 'claude',
                providerType: 'claude',
                model: 'claude-sonnet-4-6',
                messages: [],
              },
            } as never,
            'person',
          );
        beforeEach(() => {
          offerModels();
          connects('daemon');
        });
        afterEach(forgetModels);

        const CHATS: [string, () => Promise<unknown>][] = [
          [
            'a Claude chat of an organization',
            (): Promise<unknown> => {
              stores({ providerType: 'claude', executionContext: 'org-1' });
              return pick();
            },
          ],
          ...(['an API key', 'a gateway route'] as const).map(
            (login): [string, () => Promise<unknown>] => [
              `a Claude chat on ${login} that only the app can lease`,
              async (): Promise<unknown> => {
                const model = 'claude-sonnet-4-6';
                const route = await pick({ model });
                if (route === 'daemon')
                  expect(billing).toHaveBeenCalledWith(
                    'claude',
                    expect.objectContaining({ chatId: 'chat-1' }),
                    model,
                  );
                else expect(billing).not.toHaveBeenCalled();
                return route;
              },
            ],
          ),
          [
            'a Codex chat',
            (): Promise<unknown> => {
              stores({ providerType: 'codex' });
              return pick({ providerType: 'codex', model: 'gpt-5.5' });
            },
          ],
          [
            'a Claude chat with its tools off',
            (): Promise<unknown> => {
              stores({ providerType: 'claude', deferredToolsAllowed: false });
              return pick({
                deferredToolsAllowed: false,
                model: 'claude-sonnet-4-6',
              });
            },
          ],
          [
            'a Codex chat with its tools off',
            (): Promise<unknown> => {
              stores({ providerType: 'codex', deferredToolsAllowed: false });
              return pick({
                deferredToolsAllowed: false,
                providerType: 'codex',
                model: 'gpt-5.5',
              });
            },
          ],
          ['a schedule', (): Promise<unknown> => schedule()],
          [
            'a schedule with its tools off',
            (): Promise<unknown> => {
              stores({ providerType: 'claude', deferredToolsAllowed: false });
              return schedule({ deferredToolsAllowed: false });
            },
          ],
          [
            'a resume with its tools off that names no sender',
            async (): Promise<unknown> => {
              stores({ providerType: 'claude', deferredToolsAllowed: false });
              return pickedIn(
                await settings.withStoredSendSettings({
                  ...FROM_APP,
                  deferredToolsAllowed: false,
                  resumesInterruptedTurn: true,
                }),
              );
            },
          ],
        ];

        it.each(CHATS)('runs %s in the app', async (_what, routeOf) => {
          await expect(routeOf()).resolves.toBe('main');
        });

        it.each(CHATS)(
          'still runs %s in the core-daemon the app started',
          async (_what, routeOf) => {
            connects('desktop');
            await expect(routeOf()).resolves.toBe('daemon');
            connects();
            await expect(routeOf()).resolves.toBe('daemon');
          },
        );

        it("keeps the app's own turns, with the reason, only while that service is connected", async () => {
          const kept = (
            [
              'merge_or_ci_chat',
              'agent_message',
              'watcher',
              'usage_resume',
              'restart_resume',
              'automatic_retry',
            ] as const
          ).map((sender) => [
            (): Promise<unknown> =>
              settings.appSendKeptBy(
                sender,
                own.asOwnRetry({ ...FROM_APP }, 'me@example.com'),
              ),
            sender,
          ]) as [() => Promise<unknown>, AppSender][];
          for (const [ask] of kept)
            await expect(ask()).resolves.toBe('service_uses_own_login');
          await expect(settings.chatKeptInApp(FROM_APP)).resolves.toBe(
            'service_uses_own_login',
          );
          await expect(ownPrompt()).resolves.toBe('service_uses_own_login');
          connects('desktop');
          for (const [ask] of kept)
            await expect(ask()).resolves.toBeUndefined();
          await expect(
            settings.chatKeptInApp(FROM_APP),
          ).resolves.toBeUndefined();
          await expect(ownPrompt()).resolves.not.toBe('service_uses_own_login');
        });

        it('does not refuse a chat for skills or secrets only core-daemon would miss, since the app runs it', async () => {
          capabilities.mockResolvedValue({
            skills: [],
            plugins: [],
            unprepared: ['skill-1'],
          });
          await expect(pick()).resolves.toBe('main');
        });

        it('waits for a connection that is still being made before it picks', async () => {
          let connect: (client: object) => void = () => undefined;
          daemonSession.mockReturnValue(
            new Promise<object>((resolve) => {
              connect = resolve;
            }),
          );
          let picked: unknown;
          const picking = pick().then((route) => {
            picked = route;
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(picked).toBeUndefined();
          connect({ ...serving(6), runtime: { agentCustody: 'daemon' } });
          await picking;
          expect(picked).toBe('main');
        });

        it('follows the daemon connected now while the service is installed and removed', async () => {
          connects('desktop');
          const before = await routed();
          expect(before[PICKED_ROUTE]).toBe('daemon');
          await expect(
            settings.assertDaemonCanRun(before),
          ).resolves.toBeUndefined();
          connects('daemon');
          await expect(settings.assertDaemonCanRun(before)).rejects.toThrow();
          await expect(pick()).resolves.toBe('main');
          await expect(schedule()).resolves.toBe('main');
          await expect(ownPrompt()).resolves.toBe('service_uses_own_login');
          connects('desktop');
          await expect(pick()).resolves.toBe('daemon');
          await expect(schedule()).resolves.toBe('daemon');
        });

        it('keeps a chat in the app when it cannot learn which kind is connected', async () => {
          daemonSession.mockRejectedValue(new Error('not connected'));
          await expect(pick()).resolves.toBe('main');
          await expect(settings.chatKeptInApp(FROM_APP)).resolves.toBe(
            'service_kind_unread',
          );
          await expect(ownPrompt()).resolves.toBe('service_kind_unread');
        });
      });

      describe('while the Settings hold variables', () => {
        const given = { key: 'TRACKER_TOKEN', value: 'v-secret', secret: true };
        const kept = { ...given, key: 'anthropic_api_key' };

        it.each<
          [
            string,
            'main' | 'daemon',
            {
              readonly variables?: (typeof given)[];
              readonly revision?: number | 'unknown';
              readonly oldFile?: true;
            },
          ]
        >([
          ['core-daemon gives them all to its agent', 'daemon', {}],
          [
            'core-daemon keeps one from its agent',
            'main',
            { variables: [given, kept] },
          ],
          ['core-daemon may drop them unsaid', 'main', { revision: 5 }],
          [
            'the version of core-daemon is not known',
            'main',
            { revision: 'unknown' },
          ],
          ['they are only in the old file', 'main', { oldFile: true }],
        ])('when %s: %s', async (_what, route, setup) => {
          environment.mockResolvedValue(
            withVariables(setup.variables ?? [given]),
          );
          if (setup.revision === 'unknown')
            daemonSession.mockRejectedValue(new Error('bad v-secret'));
          else if (setup.revision !== undefined)
            daemonSession.mockResolvedValue(serving(setup.revision));
          if (setup.oldFile)
            writeFileSync(join(dataDir, 'user-environment.json'), '{}');
          await expect(pick()).resolves.toBe(route);
          expect(capabilities).toHaveBeenCalledTimes(
            route === 'daemon' ? 1 : 0,
          );
          expect(JSON.stringify(warned.mock.calls)).not.toMatch(
            /TRACKER_TOKEN|anthropic_api_key|v-secret/i,
          );
        });

        it('CAN-9909: takes a chat whose Settings name a Claude folder only when core-daemon follows it', async () => {
          environment.mockResolvedValue(
            withVariables([
              given,
              {
                key: 'CLAUDE_CONFIG_DIR',
                value: '/work/claude',
                secret: false,
              },
            ]),
          );
          await expect(pick()).resolves.toBe('main');
          folder.mockResolvedValue({ path: '/work/claude', followed: true });
          await expect(pick()).resolves.toBe('daemon');
          environment.mockResolvedValue(
            withVariables([
              {
                key: 'CLAUDE_CONFIG_DIR',
                value: '/work/claude',
                secret: false,
              },
              { ...given, key: 'ANTHROPIC_API_KEY' },
            ]),
          );
          await expect(pick()).resolves.toBe('main');
          lends.mockResolvedValue(true);
          await expect(pick()).resolves.toBe('daemon');
        });

        it.each([
          ['its version is not known', 'unknown', given, 'older_service'],
          ['it gives them to project chats only', 7, given, 'older_service'],
          ['it gives them', 8, given, 'given'],
          ['it keeps one from the agent', 8, kept, 'withheld'],
          ['there are none', 5, undefined, 'given'],
        ] as const)(
          'says what core-daemon does with them in a Workflow Assistant chat when %s (CAN-9908)',
          async (_when, revision, variable, answer) => {
            environment.mockResolvedValue(
              withVariables(variable ? [variable] : []),
            );
            if (revision === 'unknown')
              daemonSession.mockRejectedValue(new Error('bad v-secret'));
            else daemonSession.mockResolvedValue(serving(revision));
            await expect(
              agentVariables.daemonTurnVariables(
                PIPELINE_EDITOR_PROJECT_ID,
                'claude',
              ),
            ).resolves.toBe(answer);
            expect(JSON.stringify(warned.mock.calls)).not.toContain('v-secret');
          },
        );

        it.each([
          ['claude', 'HOME', undefined, 'given'],
          ['claude', 'HOME', { followed: false }, 'withheld'],
          ['claude', 'HOME', { path: '{}', followed: true }, 'given'],
          ['claude', 'CLAUDE_CODE_PLUGIN_DIRS', undefined, 'given'],
          ['codex', 'OPENAI_API_KEY', undefined, 'given'],
          ['codex', 'CODEX_HOME', undefined, 'home_for_codex'],
        ] as const)(
          'CAN-9909: says what a %s turn does with %s (%j): %s',
          async (agent, key, place, answer) => {
            environment.mockResolvedValue(withVariables([{ ...given, key }]));
            folder.mockResolvedValue(place);
            codexVariables.mockReturnValue(true);
            const asked = (): Promise<unknown> =>
              agentVariables.daemonTurnVariables('project-1', agent, {
                ownKeyIsLent: true,
              });
            await expect(asked()).resolves.toBe(answer);
            codexVariables.mockReturnValue(false);
            if (agent === 'codex')
              await expect(asked()).resolves.toBe('withheld');
          },
        );

        it('CAN-9909: gives a typed message back when Settings give Codex a home folder, which it cannot start with', async () => {
          environment.mockResolvedValue(
            withVariables([{ ...given, key: 'HOME' }]),
          );
          codexVariables.mockReturnValue(true);
          await expect(
            pick({ providerType: 'codex', model: 'gpt-5.5' }),
          ).rejects.toThrow(CODEX_HOME_REFUSAL);
        });

        it('gives a typed message back when they cannot be read, and logs none of them', async () => {
          environment.mockRejectedValue(
            new Error('bad TRACKER_TOKEN v-secret'),
          );
          await expect(pick()).rejects.toThrow(TURN_VARIABLES_UNREADABLE);
          expect(capabilities).not.toHaveBeenCalled();
          expect(JSON.stringify(warned.mock.calls)).not.toMatch(
            /TRACKER_TOKEN|v-secret/,
          );
        });
      });

      it.each([
        ['cursor', 'cursor-default', 'TRACKER_TOKEN', 'daemon'],
        ['cursor', 'cursor-default', 'CURSOR_API_KEY', 'daemon'],
        ['cursor', 'cursor-default', 'Path', 'main'],
        ['cursor', 'cursor-default', 'BASH_ENV', 'main'],
        ['cursor', 'cursor-default', 'LD_LIBRARY_PATH', 'main'],
        ['opencode', 'opencode:fixture%2Fmodel', 'TRACKER_TOKEN', 'daemon'],
        ['opencode', 'opencode:fixture%2Fmodel', 'MY_MODEL_KEY', 'main'],
        ['opencode', 'opencode:fixture%2Fmodel', 'OPENAI_BASE_URL', 'main'],
        ['antigravity', 'antigravity:gemini-4-neon', 'TRACKER_TOKEN', 'daemon'],
        ['antigravity', 'antigravity:gemini-4-neon', 'Path', 'daemon'],
      ] as const)(
        'CAN-9909: a %s chat on %s with %s in the Settings runs in: %s',
        async (providerType, model, key, route) => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType },
            personalTurn: true,
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          environment.mockResolvedValue(
            withVariables([{ key, value: 'v', secret: false }]),
          );
          mkdirSync(join(dataDir, 'opencode'));
          writeFileSync(
            join(dataDir, 'opencode', 'opencode.json'),
            JSON.stringify({
              provider: {
                mine: { options: { apiKey: '{env:MY_MODEL_KEY}' } },
              },
            }),
          );
          await expect(pick({ providerType, model })).resolves.toBe(route);
        },
      );

      it('keeps a chat with its tools off, and one the app writes to itself, in the app while core-daemon would miss a variable', async () => {
        const send: ChatSendMessageRequest = {
          projectId: 'project-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          text: 'Go on',
          deferredToolsAllowed: false,
          providerType: 'claude',
          model: 'claude-sonnet-4-6',
          botModeOrigins: [],
        };
        stored.mockResolvedValue({
          status: 'read',
          stored: { providerType: 'claude' },
          unreadable: [],
          answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
        });
        const kept = (): Promise<unknown>[] => [
          settings.appSendKeptBy('merge_or_ci_chat', send),
          settings.appSendKeptBy('merge_or_ci_chat', {
            ...send,
            deferredToolsAllowed: true,
          }),
        ];
        const off = { deferredToolsAllowed: false, model: send.model } as const;
        await expect(pick(off)).resolves.toBe('daemon');
        await expect(Promise.all(kept())).resolves.toEqual([
          undefined,
          undefined,
        ]);
        environment.mockResolvedValue(
          withVariables([
            { key: 'ANTHROPIC_API_KEY', value: 'secret-value', secret: true },
          ]),
        );
        await expect(pick(off)).resolves.toBe('main');
        await expect(Promise.all(kept())).resolves.toEqual([
          'settings_environment',
          'settings_environment',
        ]);
        lends.mockResolvedValue(true);
        await expect(pick(off)).resolves.toBe('daemon');
        await expect(Promise.all(kept())).resolves.toEqual([
          undefined,
          undefined,
        ]);
        await expect(
          pick({ ...off, model: 'ollama-llama3.2:latest' }),
        ).resolves.toBe('main');
        environment.mockResolvedValue(
          withVariables([
            { key: 'ANTHROPIC_API_KEY', value: 'secret-value', secret: true },
            { key: 'CLAUDE_CODE_USE_FOUNDRY', value: '1', secret: false },
          ]),
        );
        await expect(pick(off)).resolves.toBe('main');
      });

      it('refuses a send that only core-daemon could run while it would miss a variable of the Settings', async () => {
        mainStarts = false;
        hideMainPeer();
        const refusal = async (): Promise<string> => {
          const send = {
            projectId: 'project-1',
            worktreeId: '11111111-1111-4111-8111-111111111111',
            chatId: 'chat-1',
            userMessageId: 'message-1',
            deferredToolsAllowed: false,
            providerType: 'claude',
            [PICKED_ROUTE]: 'daemon',
          } as Parameters<typeof settings.assertDaemonCanRun>[0];
          return settings.assertDaemonCanRun(send).then(
            () => 'runs',
            (error: unknown) => (error instanceof Error ? error.message : ''),
          );
        };
        const about = 'The environment variables from your Settings';
        await expect(refusal()).resolves.not.toContain(about);
        environment.mockResolvedValueOnce(
          withVariables([
            { key: 'TRACKER_TOKEN', value: 'secret-value', secret: true },
          ]),
        );
        await expect(refusal()).resolves.not.toContain(about);
        environment.mockResolvedValueOnce(
          withVariables([
            { key: 'ANTHROPIC_API_KEY', value: 'secret-value', secret: true },
          ]),
        );
        const set = await refusal();
        expect(set).toContain(about);
        expect(set).not.toMatch(/ANTHROPIC_API_KEY|secret-value/);
        environment.mockRejectedValueOnce(new Error('unreadable'));
        await expect(refusal()).resolves.toContain(about);
      }, 30_000);

      describe('as an Agent (CAN-9909)', () => {
        const runsAgent = (id = REVIEWER.id): void =>
          void row.mockResolvedValue({ id: 'chat-1', model: id });
        beforeEach(offerModels);
        afterEach(forgetModels);

        describe('CAN-9912 Cowork worktree routing', () => {
          const projectId = 'cowork-1';
          const google = 'antigravity:gemini-4-neon';
          beforeEach(() => {
            registry.registerWorkspaceTypes(new Map([[projectId, 'cowork']]));
            catalog.initAntigravityModels([
              {
                id: google,
                rawModelId: 'gemini-4-neon',
                label: 'Gemini',
                supportedThinkingLevels: [],
              },
            ]);
          });
          afterEach(() => {
            registry.resetWorkspaceRegistry();
            catalog.initAntigravityModels([]);
          });
          it.each([
            ['claude', REVIEWER.baseModel],
            ['codex', 'gpt-5.5'],
            ['cursor', 'cursor-default'],
            ['copilot', 'copilot:gpt-test'],
            ['opencode', 'opencode:fixture%2Fmodel'],
            ['antigravity', google],
          ] as const)(
            'checks the saved Agent and its skills for %s before handing off',
            async (providerType, baseModel) => {
              const skill = { sourceId: 'mine', skillName: 'review' };
              const pluginSelections = { ...NO_PICKS, skillRefs: [skill] };
              const override = providerType === 'antigravity';
              agentStore.mockResolvedValue({
                ...REVIEWER,
                baseModel: override ? 'default' : baseModel,
                pluginSelections,
              });
              const read = {
                status: 'read',
                stored: { providerType },
                unreadable: [],
                answered: [],
                personalTurn: true,
                coworkTurnHost: 'worker',
                ...(providerType === 'copilot' && {
                  copilotTurn: { kind: 'available' },
                }),
              };
              stored.mockResolvedValue(read);
              const model = override
                ? formatAgentRouteModelId(REVIEWER.id, baseModel)
                : REVIEWER.id;
              const send = {
                projectId,
                providerType,
                model,
                deferredToolsAllowed: false,
              };
              expect(
                managedDelegationEnabled({
                  providerType,
                  projectId,
                  worktreeId: '11111111-1111-4111-8111-111111111111',
                  chatId: 'chat-1',
                  cwd: dataDir,
                  managedDelegationMode: 'proactive',
                  managedDelegationSurface: 'cowork-chat',
                }),
              ).toBe(false);
              await expect(pick(send)).resolves.toBe('daemon');
              expect(agentStore).toHaveBeenCalledWith(REVIEWER.id, projectId);
              const selections: unknown =
                expect.objectContaining(pluginSelections);
              expect(capabilities).toHaveBeenCalledWith(
                expect.objectContaining({ projectId, selections }),
                expect.anything(),
                undefined,
                false,
                undefined,
                true,
              );
              runsAgent(model);
              await expect(pick({ ...send, model: undefined })).resolves.toBe(
                'daemon',
              );
              agentAllowed.mockResolvedValue(false);
              await expect(pick(send)).resolves.toBe('main');
              agentAllowed.mockResolvedValue(true);
              capabilities.mockResolvedValue({
                skills: [],
                plugins: [],
                unprepared: ['Missing skill'],
              });
              await expect(pick(send)).resolves.toBe('main');
              capabilities.mockResolvedValue({
                skills: [],
                plugins: [],
                unprepared: [],
              });
              stored.mockResolvedValue({ ...read, coworkTurnHost: 'main' });
              await expect(pick(send)).resolves.toBe('main');
            },
          );

          it.each<[object | undefined, string, string]>([
            [{ kind: 'available' }, 'worker', 'daemon'],
            [{ kind: 'available' }, 'main', 'main'],
            [
              { kind: 'unavailable', reasons: ['sign_in_in_app'] },
              'worker',
              'main',
            ],
            [undefined, 'worker', 'main'],
          ])(
            'CAN-9909: a Copilot Cowork chat goes by both answers of core-daemon (%j, %s)',
            async (copilotTurn, coworkTurnHost, route) => {
              const providerType = 'copilot';
              stored.mockResolvedValue({
                status: 'read',
                stored: { providerType },
                unreadable: [],
                answered: [],
                personalTurn: true,
                coworkTurnHost,
                ...(copilotTurn && { copilotTurn }),
              });
              await expect(
                pick({ projectId, providerType, model: 'copilot:gpt-test' }),
              ).resolves.toBe(route);
              expect(stored).toHaveBeenLastCalledWith(expect.anything(), {
                coworkTurn: { agent: 'copilot' },
                checkCopilotTurn: true,
              });
            },
          );

          it.each([
            ['claude', 'claude-sonnet-4-6'],
            ['codex', 'gpt-5.5'],
          ] as const)(
            'CAN-9909: leaves the saved secrets of a %s Cowork chat to core-daemon, for a message a person types here only',
            async (providerType, model) => {
              mkdirSync(join(dataDir, 'agent-secrets'));
              writeFileSync(
                join(dataDir, 'agent-secrets', 'chat-secrets.json'),
                JSON.stringify({
                  version: 1,
                  chats: [
                    {
                      scope: {
                        projectId,
                        worktreeId: '11111111-1111-4111-8111-111111111111',
                        chatId: 'chat-1',
                      },
                      secrets: { KEY: {} },
                    },
                  ],
                }),
              );
              const read = {
                status: 'read',
                stored: { providerType },
                unreadable: [],
                answered: [],
                coworkTurnHost: 'worker',
              };
              stored.mockResolvedValue(read);
              const send = { projectId, providerType, model };
              await expect(pick(send)).resolves.toBe('daemon');
              await expect(
                pick({ ...send, initiationSource: 'automation' }),
              ).resolves.toBe('main');
              stored.mockResolvedValue({ ...read, coworkTurnHost: 'main' });
              await expect(pick(send)).resolves.toBe('main');
            },
          );

          it.each([
            ['claude', 'claude-sonnet-4-6', {}, 'main'],
            ['codex', 'gpt-5.5', {}, 'daemon'],
            ['codex', 'gpt-5.5', { modelSelectionMode: 'auto' }, 'main'],
            ['cursor', 'cursor-default', {}, 'daemon'],
          ] as const)(
            'CAN-9909: a scheduled message in a %s Cowork chat on %s (%j) goes to %s, where it keeps the variables of the shell',
            async (providerType, model, choices, route) => {
              const coreDaemonKeepsUnattended = providerType === 'claude';
              stored.mockImplementation(
                (
                  _chat: unknown,
                  asked?: { coworkTurn?: { unattended?: true } },
                ) =>
                  Promise.resolve({
                    status: 'read',
                    stored: { providerType },
                    unreadable: [],
                    answered: [],
                    personalTurn: true,
                    coworkTurnHost:
                      coreDaemonKeepsUnattended && asked?.coworkTurn?.unattended
                        ? 'main'
                        : 'worker',
                  }),
              );
              const send: ChatSendMessageRequest = {
                projectId,
                worktreeId: '11111111-1111-4111-8111-111111111111',
                chatId: 'chat-1',
                userMessageId: 'message-1',
                text: 'Report',
                deferredToolsAllowed: true,
                initiationSource: 'automation',
                botModeOrigins: [],
                providerType,
                model,
                ...choices,
              };
              await expect(
                settings.withStoredSendSettings(send, { sender: 'schedule' }),
              ).resolves.toMatchObject({ [PICKED_ROUTE]: route });
            },
          );

          it.each([
            ['claude', 'claude-sonnet-4-6'],
            ['codex', 'gpt-5.5'],
            ['cursor', 'cursor-default'],
            ['copilot', 'copilot:gpt-test'],
            ['opencode', 'opencode:fixture%2Fmodel'],
            ['antigravity', google],
          ] as const)(
            'CAN-9909: a Cowork message on Auto in a %s chat runs in core-daemon only when it says it can choose the model',
            async (providerType, model) => {
              let host: string | undefined = 'worker';
              const asked: unknown[] = [];
              stored.mockImplementation((_chat: unknown, options: unknown) => {
                asked.push(options);
                return Promise.resolve({
                  status: 'read',
                  stored: { providerType },
                  unreadable: [],
                  answered: [],
                  personalTurn: true,
                  ...(host && { coworkTurnHost: host }),
                  ...(providerType === 'copilot' && {
                    copilotTurn: { kind: 'available' },
                  }),
                });
              });
              const send = {
                projectId,
                providerType,
                model,
                modelSelectionMode: 'auto',
              } as const;
              for (const deferredToolsAllowed of [true, false])
                await expect(
                  pick({ ...send, deferredToolsAllowed }),
                ).resolves.toBe('daemon');
              expect(asked[0]).toMatchObject({
                coworkTurn: { agent: providerType, automatic: true },
              });
              const sent = await routed(send);
              expect(sent.modelSelectionMode).toBe('auto');
              await expect(
                settings.assertDaemonCanRun(sent),
              ).resolves.toBeUndefined();
              await expect(
                pick({ ...send, thinkingLevel: 'persistent' }),
              ).resolves.toBe('main');
              billing.mockResolvedValue('billed_route');
              if (providerType === 'claude' || providerType === 'codex')
                await expect(pick(send)).resolves.toBe('main');
              billing.mockResolvedValue(undefined);
              for (host of ['main', undefined])
                await expect(pick(send)).resolves.toBe('main');
            },
          );

          it('CAN-9909: takes the next message of a Codex Cowork chat after Allow for this chat', async () => {
            const rule = (behavior: string): never =>
              ({
                id: `${behavior}-1`,
                behavior,
                target: { kind: 'command', pattern: 'git push*' },
                createdAt: '2026-12-28T00:00:00.000Z',
                origin: 'prompt',
              }) as never;
            const chat = {
              projectId,
              worktreeId: '11111111-1111-4111-8111-111111111111',
              chatId: 'chat-1',
              providerType: 'codex',
            } as const;
            for (const behavior of ['allow', 'deny']) {
              const sessionApprovalRules = [rule(behavior)];
              stored.mockResolvedValue({
                status: 'read',
                stored: { providerType: 'codex', sessionApprovalRules },
                unreadable: [],
                answered: ['sessionApprovalRules'],
                coworkTurnHost: 'worker',
              });
              const send = await routed({ ...chat, model: 'gpt-5.5' });
              expect(send[PICKED_ROUTE]).toBe('daemon');
              await expect(
                settings.assertDaemonCanRun(send),
              ).resolves.toBeUndefined();
              await expect(
                sessionRules.assertDaemonAppliesSessionRules({
                  ...chat,
                  text: 'Go on',
                  userMessageId: 'message-1',
                  sessionApprovalRules,
                }),
              ).resolves.toBeUndefined();
            }
            await expect(
              sessionRules.assertDaemonAppliesSessionRules({
                ...chat,
                text: 'Go on',
                userMessageId: 'message-1',
                sessionApprovalRules: [rule('newer')],
              }),
            ).rejects.toThrow(/approval rules/);
          });

          describe('CAN-9909: sent by the app itself', () => {
            const SENT: ChatSendMessageRequest = {
              projectId,
              worktreeId: '11111111-1111-4111-8111-111111111111',
              chatId: 'chat-1',
              userMessageId: 'message-1',
              text: 'Go on',
              initiationSource: 'automation',
              deferredToolsAllowed: true,
              providerType: 'claude',
              model: 'claude-sonnet-4-6',
              botModeOrigins: [],
            };
            const hostedBy = (
              coworkTurnHost: 'worker' | 'main' | undefined,
              chat: object = {},
              read: object = {},
            ): void =>
              void stored.mockResolvedValue({
                status: 'read',
                stored: { providerType: 'claude', ...chat },
                unreadable: [],
                answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
                personalTurn: true,
                coworkTurnHost,
                ...read,
              });

            it.each([
              'usage_resume',
              'pinned_resume',
              'restart_resume',
              'sign_in_resume',
              'tool_sign_in_resume',
              'automatic_retry',
              'watcher',
              'agent_message',
              'schedule',
            ] as const)(
              'a %s runs in core-daemon once core-daemon runs the chat',
              async (sender) => {
                const send = own.asOwnRetry({ ...SENT }, 'me@example.com');
                hostedBy('worker');
                await expect(
                  settings.appSendKeptBy(sender, send),
                ).resolves.toBeUndefined();
                await expect(
                  settings.storedRouteFacts(send, sender, send),
                ).resolves.toMatchObject({ [PICKED_ROUTE]: 'daemon' });
                hostedBy('main');
                await expect(
                  settings.appSendKeptBy(sender, send),
                ).resolves.toBe('other_chat_kind');
                await expect(
                  settings.storedRouteFacts(send, sender, send),
                ).resolves.toMatchObject({ [PICKED_ROUTE]: 'main' });
              },
            );

            it('checks the chat again when it hands the message over, whatever route it was given before', async () => {
              const before = {
                ...SENT,
                [PICKED_ROUTE]: 'main' as const,
              };
              hostedBy('worker');
              await expect(
                settings.assertDaemonRunsAppSend(before),
              ).resolves.toBeUndefined();
              hostedBy('main');
              await expect(
                settings.assertDaemonRunsAppSend({
                  ...SENT,
                  [PICKED_ROUTE]: 'daemon',
                }),
              ).rejects.toThrow('cannot run on the background service yet');
            });

            it.each([undefined, ['app-advisor'], 'floor'] as const)(
              'keeps a message with no watcher in it in the app as a watcher, and sends it as an agent message, while it says %j about its Bots',
              async (botModeOrigins) => {
                hostedBy('worker');
                const send = { ...SENT, botModeOrigins } as never;
                await expect(
                  settings.appSendKeptBy('watcher', send),
                ).resolves.toBe('starter_unknown');
                stored.mockClear();
                await expect(
                  settings.appSendKeptBy('agent_message', send),
                ).resolves.toBeUndefined();
                expect(stored).toHaveBeenCalledWith(
                  expect.objectContaining({ projectId }),
                  {
                    coworkTurn: {
                      agent: 'claude',
                      startedBy: { kind: 'watcher' },
                    },
                  },
                );
              },
            );

            const BOT = `bot_${'0'.repeat(26)}` as const;
            const WOKEN = { watcherFired: { kind: 'ci' } };

            it.each([
              [
                "a watcher's message that a Bot is behind",
                'watcher',
                { ...WOKEN, botModeOrigins: [BOT] },
                { kind: 'bot', botModeOrigins: [BOT] },
              ],
              [
                "a watcher's message that nobody recorded a Bot for",
                'watcher',
                { ...WOKEN, botModeOrigins: undefined },
                { kind: 'watcher' },
              ],
              [
                "a watcher's message whose Bots cannot be read",
                'watcher',
                { ...WOKEN, botModeOrigins: 'floor' },
                { kind: 'watcher' },
              ],
              [
                "an email's message",
                'watcher',
                {
                  watcherFired: { kind: 'bot-trigger:v1:gmail:live' },
                  botModeOrigins: [],
                },
                { kind: 'watcher' },
              ],
              [
                "a Bot's message",
                'agent_message',
                { botModeOrigins: [BOT] },
                { kind: 'bot', botModeOrigins: [BOT] },
              ],
              [
                "a Bot's schedule",
                'schedule',
                { botModeOrigins: [BOT] },
                { kind: 'bot', botModeOrigins: [BOT] },
              ],
              [
                'a schedule whose Bots cannot be read',
                'schedule',
                { botModeOrigins: 'floor' },
                { kind: 'watcher' },
              ],
              [
                'a schedule that nobody recorded a Bot for',
                'schedule',
                { botModeOrigins: undefined },
                { kind: 'watcher' },
              ],
              [
                "a retry of a Bot's message",
                'automatic_retry',
                { botModeOrigins: [BOT] },
                { kind: 'bot', botModeOrigins: [BOT] },
              ],
              [
                'a retry whose Bots cannot be read',
                'automatic_retry',
                { botModeOrigins: 'floor' },
                { kind: 'watcher' },
              ],
            ] as const)(
              'names the starter of %s to core-daemon, and follows its answer',
              async (_what, sender, marked, startedBy) => {
                const send: ChatSendMessageRequest = {
                  ...SENT,
                  ...marked,
                  botModeOrigins:
                    typeof marked.botModeOrigins === 'object'
                      ? [...marked.botModeOrigins]
                      : marked.botModeOrigins,
                };
                const kept = (
                  over: Partial<ChatSendMessageRequest> = {},
                ): Promise<unknown> =>
                  settings.appSendKeptBy(
                    sender,
                    own.asOwnRetry({ ...send, ...over }, 'me@example.com'),
                  );
                hostedBy('worker');
                stored.mockClear();
                await expect(kept()).resolves.toBeUndefined();
                const asked = {
                  coworkTurn: {
                    agent: 'claude',
                    startedBy,
                    ...(sender === 'schedule' && { unattended: true }),
                  },
                };
                expect(stored).toHaveBeenCalledWith(
                  expect.objectContaining({ projectId }),
                  asked,
                );
                if (sender === 'schedule') {
                  stored.mockClear();
                  await expect(
                    settings.withStoredSendSettings({ ...send }, { sender }),
                  ).resolves.toMatchObject({ [PICKED_ROUTE]: 'daemon' });
                  expect(stored).toHaveBeenNthCalledWith(
                    1,
                    expect.objectContaining({ projectId }),
                    asked,
                  );
                }
                hostedBy('main');
                await expect(kept()).resolves.toBe('other_chat_kind');
                hostedBy(undefined);
                await expect(kept()).resolves.toBe('other_chat_kind');
                hostedBy('worker');
                await expect(kept({ projectId: 'project-1' })).resolves.toBe(
                  'starter_unknown',
                );
                await expect(
                  kept({ botModeOriginsUnrecorded: true }),
                ).resolves.toBe('starter_unknown');
              },
            );

            it.each(['watcher', 'agent_message', 'schedule'] as const)(
              'while a secret is saved, a %s runs in core-daemon only once core-daemon hides it',
              async (sender) => {
                mkdirSync(join(dataDir, 'agent-secrets'));
                const file = join(
                  dataDir,
                  'agent-secrets',
                  'chat-secrets.json',
                );
                writeFileSync(
                  file,
                  JSON.stringify({
                    version: 1,
                    chats: [
                      {
                        scope: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
                        secrets: { KEY: {} },
                      },
                    ],
                  }),
                );
                const kept = (
                  over: Partial<ChatSendMessageRequest> = {},
                ): Promise<unknown> =>
                  settings.appSendKeptBy(sender, { ...SENT, ...over });
                hostedBy('worker');
                await expect(kept()).resolves.toBe('secrets_present');
                hidesSecrets.mockRejectedValue(new Error('sk_live_canary'));
                await expect(kept()).resolves.toBe('secrets_present');
                expect(warned).toHaveBeenCalled();
                expect(JSON.stringify(warned.mock.calls)).not.toContain(
                  'sk_live_canary',
                );
                hidesSecrets.mockResolvedValue(true);
                await expect(kept()).resolves.toBeUndefined();
                await expect(
                  settings.storedRouteFacts({ ...SENT }, 'schedule', {
                    ...SENT,
                  }),
                ).resolves.toMatchObject({ [PICKED_ROUTE]: 'daemon' });
                await expect(kept({ model: 'ollama-llama3.2' })).resolves.toBe(
                  'secrets_present',
                );
                hidesSecrets.mockClear();
                await expect(
                  settings.appSendKeptBy(
                    'automatic_retry',
                    own.asOwnRetry({ ...SENT }, 'me@example.com'),
                  ),
                ).resolves.toBe('secrets_present');
                expect(hidesSecrets).not.toHaveBeenCalled();
                writeFileSync(file, '{');
                await expect(kept()).resolves.toBe('secrets_unread');
              },
            );

            it('CAN-9909: runs a Copilot message, typed or not, only once core-daemon hides the saved secrets', async () => {
              const COPILOT = {
                providerType: 'copilot',
                model: 'copilot:gpt-5',
              } as const;
              mkdirSync(join(dataDir, 'agent-secrets'), { recursive: true });
              writeFileSync(
                join(dataDir, 'agent-secrets', 'chat-secrets.json'),
                JSON.stringify({
                  version: 1,
                  chats: [
                    {
                      scope: {
                        projectId,
                        worktreeId: SENT.worktreeId,
                        chatId: SENT.chatId,
                      },
                      secrets: { KEY: {} },
                    },
                  ],
                }),
              );
              const { initiationSource: _source, ...typed } = {
                ...SENT,
                ...COPILOT,
                botModeOrigins: undefined,
              };
              void _source;
              const routes = async (): Promise<unknown[]> => [
                (await routed(typed))[PICKED_ROUTE],
                await settings.appSendKeptBy('agent_message', {
                  ...SENT,
                  ...COPILOT,
                }),
                await settings.appSendKeptBy('schedule', {
                  ...SENT,
                  ...COPILOT,
                }),
              ];
              const serves = (more: object = {}): void =>
                hostedBy(
                  'worker',
                  { providerType: 'copilot' },
                  { copilotTurn: { kind: 'available' }, ...more },
                );
              const kept = ['main', 'secrets_present', 'secrets_present'];
              serves({ hidesCopilotSecrets: true });
              hidesSecrets.mockResolvedValue(true);
              await expect(routes()).resolves.toEqual([
                'daemon',
                undefined,
                undefined,
              ]);
              hidesSecrets.mockResolvedValue(false);
              await expect(routes()).resolves.toEqual(kept);
              hidesSecrets.mockResolvedValue(true);
              serves();
              await expect(routes()).resolves.toEqual(kept);
            });

            it('asks core-daemon about no starter it cannot check by itself', async () => {
              hostedBy('worker');
              stored.mockClear();
              for (const [sender, marked] of [
                ['automatic_retry', { botModeOrigins: undefined }],
                ['merge_or_ci_chat', { botModeOrigins: [BOT] }],
                ['schedule', { botModeOriginsUnrecorded: true as const }],
                ['watcher', { botModeOrigins: undefined }],
              ] as const)
                await expect(
                  settings.appSendKeptBy(sender, {
                    ...SENT,
                    ...marked,
                  }),
                ).resolves.toBe('starter_unknown');
              expect(stored).not.toHaveBeenCalled();
            });

            it('says that nobody is there for a schedule, a watcher and an agent, and not for a resume or a retry', async () => {
              hostedBy('worker');
              const askedFor = (): unknown => {
                const [first] = stored.mock.calls as unknown[][];
                return first?.[1];
              };
              for (const [sender, unattended] of [
                ['schedule', true],
                ['watcher', true],
                ['agent_message', true],
                ['usage_resume', undefined],
                ['automatic_retry', undefined],
              ] as const) {
                stored.mockClear();
                await settings.appSendKeptBy(
                  sender,
                  own.asOwnRetry({ ...SENT }, 'me@example.com'),
                );
                expect(askedFor()).toEqual({
                  coworkTurn: {
                    agent: 'claude',
                    ...(unattended && { unattended }),
                  },
                });
              }
              stored.mockClear();
              await settings.withStoredSendSettings(
                { ...SENT },
                { sender: 'schedule' },
              );
              expect(askedFor()).toEqual({
                coworkTurn: { agent: 'claude', unattended: true },
              });
            });

            it.each([
              [8, { startedBy: { kind: 'watcher' } }, false],
              [9, { startedBy: { kind: 'watcher' } }, true],
              [8, { unattended: true }, false],
              [9, { unattended: true }, true],
              [8, {}, true],
              [CORE_CHAT_COWORK_AUTO_REVISION - 1, { automatic: true }, false],
              [CORE_CHAT_COWORK_AUTO_REVISION, { automatic: true }, true],
            ] as const)(
              'asks a core-daemon at revision %s about a turn with %j only when it can answer',
              async (revision, turn, asked) => {
                const { readHostedTurnSettings } = jest.requireActual<
                  typeof HostedTurnSettings
                >('../daemon-chat-hosted-turn-settings');
                const query = jest.fn(() => Promise.resolve({ chat: null }));
                await expect(
                  readHostedTurnSettings(
                    {
                      projectId,
                      worktreeId: SENT.worktreeId,
                      chatId: SENT.chatId,
                    },
                    {
                      route: () => 'daemon',
                      session: () =>
                        Promise.resolve({
                          query,
                          manifest: {
                            schemaRevisions: new Map([
                              ['core.chat.hostedTurnSettings.get', revision],
                            ]),
                          },
                        } as never),
                      coworkTurn: { agent: 'claude', ...turn },
                    },
                  ),
                ).resolves.toEqual({ status: 'missing' });
                const [, params] = query.mock.calls[0] as unknown as [
                  string,
                  Record<string, unknown>,
                ];
                expect(params.coworkTurn).toEqual(
                  asked
                    ? {
                        agent: 'claude',
                        ...turn,
                        ...(revision >=
                          CORE_CHAT_COWORK_OWED_HISTORY_REVISION && {
                          leavesOwedHistory: true,
                        }),
                      }
                    : undefined,
                );
              },
            );

            it.each([
              ['the usual folder', undefined, { claudeFolder: null }],
              [
                'another folder',
                { path: '/work/claude', followed: true },
                { claudeFolder: '/work/claude' },
              ],
              ['a folder core-daemon cannot use', { followed: false }, {}],
            ] as const)(
              'CAN-9907: tells core-daemon at revision 15 which Claude folder the chat uses: %s',
              async (_what, place, named) => {
                folder.mockResolvedValueOnce(place);
                const { readHostedTurnSettings } = jest.requireActual<
                  typeof HostedTurnSettings
                >('../daemon-chat-hosted-turn-settings');
                const query = jest.fn(() => Promise.resolve({ chat: null }));
                await readHostedTurnSettings(
                  {
                    projectId,
                    worktreeId: SENT.worktreeId,
                    chatId: SENT.chatId,
                  },
                  {
                    route: () => 'daemon',
                    session: () =>
                      Promise.resolve({
                        query,
                        manifest: {
                          schemaRevisions: new Map([
                            ['core.chat.hostedTurnSettings.get', 15],
                          ]),
                        },
                      } as never),
                    coworkTurn: { agent: 'claude' },
                  },
                );
                expect(query).toHaveBeenCalledWith(
                  'core.chat.hostedTurnSettings.get',
                  expect.objectContaining({
                    coworkTurn: {
                      agent: 'claude',
                      leavesOwedHistory: true,
                      ...named,
                    },
                  }),
                );
              },
            );

            it.each([
              [
                'brings files',
                {
                  attachmentPaths: ['/tmp/a.png'],
                  fileReferences: [
                    { displayPath: '@a.ts', absolutePath: '/repo/a.ts' },
                  ],
                },
                {},
              ],
              [
                'goes on in a copied chat',
                { claudeForkSession: true, claudeForkResumeAt: 'entry-1' },
                { claudeForkSessionOnNextSend: true },
              ],
              [
                'is the first one after a change of agent',
                {},
                { providerSwitchSeedPending: true },
              ],
            ] as const)(
              'runs a message in core-daemon that %s, whoever sent it',
              async (_what, sent, chat) => {
                for (const providerType of ['claude', 'codex'] as const) {
                  const send = {
                    ...SENT,
                    ...sent,
                    providerType,
                    ...(providerType === 'codex' && { model: 'gpt-5.5' }),
                  } as unknown as ChatSendMessageRequest;
                  hostedBy('worker', { providerType, ...chat });
                  for (const sender of [
                    'usage_resume',
                    'watcher',
                    'agent_message',
                    'schedule',
                  ] as const)
                    await expect(
                      settings.appSendKeptBy(sender, send),
                    ).resolves.toBeUndefined();
                  const typed = {
                    ...send,
                    initiationSource: 'user' as const,
                    botModeOrigins: undefined,
                  };
                  await expect(routed(typed)).resolves.toMatchObject({
                    [PICKED_ROUTE]: 'daemon',
                  });
                  hostedBy('main', { providerType, ...chat });
                  await expect(routed(typed)).resolves.toMatchObject({
                    [PICKED_ROUTE]: 'main',
                  });
                }
              },
            );

            it.each([
              ['cursor', 'cursor-default', undefined],
              ['opencode', 'opencode:fixture%2Fmodel', undefined],
              ['copilot', 'copilot:gpt-test', 'earlier_messages_owed'],
            ] as const)(
              'sends the first message after a change to %s where the agent gets the earlier ones',
              async (providerType, model, keptBy) => {
                hostedBy(
                  'worker',
                  { providerType, providerSwitchSeedPending: true },
                  { bringsOwedHistory: true },
                );
                await expect(
                  settings.appSendKeptBy('watcher', {
                    ...SENT,
                    providerType,
                    model,
                  }),
                ).resolves.toBe(keptBy);
              },
            );

            describe.each([
              ['cursor', 'cursor-default'],
              ['opencode', 'opencode:fixture%2Fmodel'],
              ['antigravity', google],
            ] as const)(
              'CAN-9912: the first message after a change to %s',
              (providerType, model) => {
                const sent = {
                  ...SENT,
                  providerType,
                  model,
                } satisfies ChatSendMessageRequest;
                const typed = {
                  ...sent,
                  initiationSource: 'user',
                  botModeOrigins: undefined,
                } satisfies ChatSendMessageRequest;
                const owes = (
                  bringsOwedHistory = true,
                  coworkTurnHost: 'worker' | 'main' = 'worker',
                  chat: object = {},
                ): void =>
                  void stored.mockResolvedValue({
                    status: 'read',
                    stored: {
                      providerType,
                      providerSwitchSeedPending: true,
                      ...chat,
                    },
                    unreadable: [],
                    answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
                    personalTurn: true,
                    coworkTurnHost,
                    ...(bringsOwedHistory && { bringsOwedHistory }),
                  });

                it.each<[string, Partial<ChatSendMessageRequest>]>([
                  ['typed', {}],
                  ['typed with the tools off', { deferredToolsAllowed: false }],
                  ['queued', { sendWhileRunning: 'queue' }],
                ])(
                  'runs in core-daemon when it is %s, and in the app while core-daemon is older',
                  async (_how, over) => {
                    owes();
                    const routedThere = await routed({ ...typed, ...over });
                    expect(routedThere[PICKED_ROUTE]).toBe('daemon');
                    await expect(
                      settings.assertDaemonCanRun(routedThere),
                    ).resolves.toBeUndefined();
                    owes(false);
                    await expect(pick({ ...typed, ...over })).resolves.toBe(
                      'main',
                    );
                    owes(true, 'main');
                    await expect(pick({ ...typed, ...over })).resolves.toBe(
                      'main',
                    );
                  },
                );

                it.each([
                  ['usage_resume', {}],
                  ['restart_resume', {}],
                  ['sign_in_resume', {}],
                  ['automatic_retry', {}],
                  ['automatic_retry', { botModeOrigins: [BOT] }],
                  ['watcher', {}],
                  ['watcher', { ...WOKEN, botModeOrigins: [BOT] }],
                  ['agent_message', {}],
                  ['agent_message', { botModeOrigins: [BOT] }],
                  ['schedule', {}],
                  ['schedule', { botModeOrigins: [BOT] }],
                ] as const)(
                  'runs in core-daemon for a %s with %j, and in the app while core-daemon is older',
                  async (sender, marked) => {
                    const send = own.asOwnRetry(
                      {
                        ...sent,
                        ...marked,
                        botModeOrigins:
                          'botModeOrigins' in marked
                            ? [...marked.botModeOrigins]
                            : [],
                      },
                      'me@example.com',
                    );
                    owes();
                    await expect(
                      settings.appSendKeptBy(sender, send),
                    ).resolves.toBeUndefined();
                    await expect(
                      settings.storedRouteFacts(send, sender, send),
                    ).resolves.toMatchObject({ [PICKED_ROUTE]: 'daemon' });
                    await expect(
                      settings.assertDaemonRunsAppSend(send),
                    ).resolves.toBeUndefined();
                    owes(false);
                    await expect(
                      settings.appSendKeptBy(sender, send),
                    ).resolves.toBe('other_chat_kind');
                    await expect(
                      settings.storedRouteFacts(send, sender, send),
                    ).resolves.toMatchObject({ [PICKED_ROUTE]: 'main' });
                    await expect(
                      settings.assertDaemonRunsAppSend(send),
                    ).rejects.toThrow(
                      'cannot run on the background service yet',
                    );
                  },
                );

                it("passes the checks made as an automation's message is handed over", async () => {
                  owes();
                  const send = await settings.withStoredSendSettings(
                    { ...sent },
                    { sender: 'schedule' },
                  );
                  expect(send).toMatchObject({ [PICKED_ROUTE]: 'daemon' });
                  await expect(
                    settings.assertDaemonCanRun(send, { sender: 'schedule' }),
                  ).resolves.toBeUndefined();
                });

                it('is not sent there when the messages it needs cannot be read', async () => {
                  stored.mockResolvedValue({
                    status: 'read',
                    stored: { providerType },
                    unreadable: ['providerSwitchSeedPending'],
                    answered: [],
                    personalTurn: true,
                    coworkTurnHost: 'worker',
                    bringsOwedHistory: true,
                  });
                  await expect(pick(typed)).resolves.toBe('main');
                  await expect(
                    settings.appSendKeptBy('watcher', sent),
                  ).resolves.toBe('settings_unread');
                });

                it('stays in the app from a paired device, and on the default of another agent', async () => {
                  owes();
                  await expect(
                    pick({ ...typed, remoteInput: true }),
                  ).resolves.toBe('main');
                  modelDefault.mockResolvedValue({
                    model: 'claude-sonnet-4-6',
                    provider: 'claude',
                  });
                  for (const send of [typed, sent])
                    await expect(
                      settings
                        .withStoredSendSettings(
                          { ...send, model: undefined },
                          { ...(send === sent && { sender: 'schedule' }) },
                        )
                        .then((picked): unknown =>
                          Reflect.get(picked, PICKED_ROUTE),
                        ),
                    ).resolves.toBe('main');
                });

                it('goes on in the app that tried it first, and after a restart where core-daemon says', async () => {
                  owes();
                  const { projectId, worktreeId, chatId } = typed;
                  const first = hosted.openMainHostedTurn({
                    projectId,
                    worktreeId,
                    chatId,
                    userMessageId: typed.userMessageId,
                  });
                  try {
                    expect(
                      hosted.mainHostedTurnFor(typed, typed.userMessageId),
                    ).toBe(first);
                    await expect(pick(typed)).resolves.toBe('main');
                    for (const sender of [
                      'watcher',
                      'automatic_retry',
                    ] as const)
                      await expect(
                        settings.appSendKeptBy(
                          sender,
                          own.asOwnRetry({ ...sent }, 'me@example.com'),
                        ),
                      ).resolves.toBe('other_chat_kind');
                  } finally {
                    hosted.resetMainHostedTurnsForTests();
                  }
                  await expect(pick(typed)).resolves.toBe('daemon');
                  owes(false);
                  await expect(pick(typed)).resolves.toBe('main');
                });
              },
            );

            it.each([
              ['claude', 'claude-sonnet-4-6', 'daemon'],
              ['codex', 'gpt-5.5', 'daemon'],
              ['copilot', 'copilot:gpt-test', 'main'],
            ] as const)(
              'CAN-9912: the first message after a change to %s on %s goes to %s as before, whatever the age of core-daemon',
              async (providerType, model, route) => {
                const send = { ...SENT, providerType, model };
                for (const bringsOwedHistory of [true, undefined]) {
                  stored.mockResolvedValue({
                    status: 'read',
                    stored: { providerType, providerSwitchSeedPending: true },
                    unreadable: [],
                    answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
                    personalTurn: true,
                    coworkTurnHost: 'worker',
                    bringsOwedHistory,
                    copilotTurn: { kind: 'available' },
                  });
                  await expect(
                    pick({
                      ...send,
                      initiationSource: 'user',
                      botModeOrigins: undefined,
                    } as never),
                  ).resolves.toBe(route);
                  await expect(
                    settings.appSendKeptBy('watcher', send),
                  ).resolves.toBe(
                    route === 'daemon' ? undefined : 'earlier_messages_owed',
                  );
                  if (route === 'main') continue;
                  const scheduled = await settings.withStoredSendSettings(
                    { ...send },
                    { sender: 'schedule' },
                  );
                  await expect(
                    settings.assertDaemonCanRun(scheduled, {
                      sender: 'schedule',
                    }),
                  ).resolves.toBeUndefined();
                }
              },
            );

            it.each([0, 1])(
              'CAN-9912: takes earlier messages to core-daemon from its revision on, and says so when it asks (%s)',
              async (newer) => {
                const { readHostedTurnSettings } = jest.requireActual<
                  typeof HostedTurnSettings
                >('../daemon-chat-hosted-turn-settings');
                const query = jest.fn(() =>
                  Promise.resolve({
                    chat: {
                      settings: {
                        providerType: 'cursor',
                        providerSwitchSeedPending: true,
                      },
                      answered: [],
                      unreadable: [],
                      model: null,
                    },
                    coworkTurnHost: 'worker',
                  }),
                );
                const read = await readHostedTurnSettings(
                  {
                    projectId,
                    worktreeId: SENT.worktreeId,
                    chatId: SENT.chatId,
                  },
                  {
                    route: () => 'daemon',
                    session: () =>
                      Promise.resolve({
                        query,
                        manifest: {
                          schemaRevisions: new Map([
                            [
                              'core.chat.hostedTurnSettings.get',
                              CORE_CHAT_COWORK_OWED_HISTORY_REVISION -
                                1 +
                                newer,
                            ],
                          ]),
                        },
                      } as never),
                    coworkTurn: { agent: 'cursor' },
                  },
                );
                const [, params] = query.mock.calls[0] as unknown as [
                  string,
                  Record<string, unknown>,
                ];
                expect(params.coworkTurn).toEqual({
                  agent: 'cursor',
                  ...(newer && { leavesOwedHistory: true }),
                });
                expect(Reflect.get(read, 'bringsOwedHistory')).toBe(
                  newer ? true : undefined,
                );
              },
            );

            it("names a watcher's tools as its chat has them", async () => {
              const woken: ChatSendMessageRequest = {
                ...SENT,
                initiationSource: 'user',
                deferredToolsAllowed: undefined,
                watcherFired: { kind: 'ci' },
                watcherDeliveryId: 'delivery-1',
              };
              hostedBy('worker', { deferredToolsAllowed: false });
              await expect(watcher.watcherSendOf(woken)).resolves.toEqual({
                send: { ...woken, deferredToolsAllowed: false },
                needsMain: false,
              });
              hostedBy('main');
              await expect(watcher.watcherSendOf(woken)).resolves.toEqual({
                send: woken,
                needsMain: true,
              });
            });
          });

          it('CAN-9909: refuses a message or plan of a paired device that may run on Codex only in Full access, while its own chat holds a secret', async () => {
            const chat = {
              projectId,
              worktreeId: '11111111-1111-4111-8111-111111111111',
              chatId: 'chat-1',
            };
            const ofPlans = await import('../../lib/workspace-registry');
            ofPlans.registerWorkspaceTypes(new Map([[projectId, 'cowork']]));
            const planRoutes: unknown[] = [];
            const saveIn = (chatId: string): void => {
              mkdirSync(join(dataDir, 'agent-secrets'), { recursive: true });
              writeFileSync(
                join(dataDir, 'agent-secrets', 'chat-secrets.json'),
                JSON.stringify({
                  version: 1,
                  chats: [{ scope: { ...chat, chatId }, secrets: { KEY: {} } }],
                }),
              );
            };
            const routes = async (
              approvalMode: ApprovalMode,
              agent: Pick<
                ChatSendMessageRequest,
                'providerType' | 'model' | 'modelSelectionMode'
              > = { providerType: 'codex', model: 'gpt-5.5' },
            ): Promise<unknown[]> => {
              stored.mockResolvedValue({
                status: 'read',
                stored: { providerType: agent.providerType, approvalMode },
                unreadable: [],
                answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
                coworkTurnHost: 'worker',
              });
              const send: ChatSendMessageRequest & ToolsOnSend = {
                ...chat,
                userMessageId: 'message-1',
                text: 'Go on',
                ...agent,
                deferredToolsAllowed: true,
              };
              const routeFor = async (
                startsForDevice: boolean,
              ): Promise<unknown> =>
                (
                  await settings.withStoredSendSettings(
                    { ...send },
                    { startsForDevice },
                  )
                )[PICKED_ROUTE];
              for (const startsForDevice of [true, false]) {
                const plan = await plans.planStartRoutedToDaemon(
                  { ...send },
                  startsForDevice,
                );
                planRoutes.push(plan?.[PICKED_ROUTE]);
                expect(plan ?? {}).not.toHaveProperty('modelSelectionMode');
              }
              return [await routeFor(true), await routeFor(false)];
            };
            saveIn('another-chat');
            await expect(routes('full-access')).resolves.toEqual([
              'daemon',
              'daemon',
            ]);
            saveIn(chat.chatId);
            await expect(routes('ask')).resolves.toEqual(['daemon', 'daemon']);
            await expect(routes('full-access')).resolves.toEqual([
              'main',
              'daemon',
            ]);
            expect(planRoutes.splice(0)).toEqual([
              'daemon',
              'daemon',
              'daemon',
              'daemon',
              undefined,
              'daemon',
            ]);
            const claude = {
              providerType: 'claude',
              model: 'claude-sonnet-4-6',
            } as const;
            const onAuto = { ...claude, modelSelectionMode: 'auto' } as const;
            await expect(routes('full-access', claude)).resolves.toEqual([
              'daemon',
              'daemon',
            ]);
            const chat1 = { id: 'chat-1', title: 'Chat', createdAt: '' };
            const earlier = {
              id: 'message-0',
              role: 'user',
              timestamp: 1,
              blocks: [{ type: 'text', text: 'Hello' }],
            };
            const onClaude = { ...chat1, model: claude.model };
            const onCodex = { ...chat1, model: 'gpt-5.5' };
            for (const [saved, available, device] of [
              [{ ...onClaude, messages: [] }, true, 'daemon'],
              [{ ...onClaude, messages: [] }, false, 'main'],
              [{ ...onClaude, messages: [] }, undefined, 'main'],
              [{ ...onClaude, messages: [earlier] }, false, 'daemon'],
              [{ ...onCodex, messages: [earlier] }, true, 'main'],
              [{ ...onClaude, id: 'another-chat', messages: [] }, true, 'main'],
            ] as const) {
              signedIn.mockReturnValue({
                ollama: true,
                codex: true,
                ...(available !== undefined && { claude: available }),
              });
              row.mockResolvedValue(saved);
              await expect(routes('full-access', onAuto)).resolves.toEqual([
                device,
                'daemon',
              ]);
            }
            row.mockResolvedValue({ ...onClaude, messages: [] });
            await expect(
              routes('full-access', {
                providerType: 'codex',
                model: 'gpt-5.5',
                modelSelectionMode: 'auto',
              }),
            ).resolves.toEqual(['main', 'daemon']);
            planRoutes.splice(0);
            await expect(routes('ask', onAuto)).resolves.toEqual([
              'daemon',
              'daemon',
            ]);
            expect(planRoutes).toEqual(['daemon', 'daemon']);
          });

          it('keeps a Google Agent in the app without an explicit, available override', async () => {
            const providerType = 'antigravity';
            stored.mockResolvedValue({
              status: 'read',
              stored: { providerType },
              unreadable: [],
              answered: [],
              personalTurn: true,
              coworkTurnHost: 'worker',
            });
            agentStore.mockResolvedValue({ ...REVIEWER, baseModel: google });
            await expect(
              pick({ projectId, providerType, model: REVIEWER.id }),
            ).resolves.toBe('main');
            catalog.initAntigravityModels([]);
            await expect(
              pick({
                projectId,
                providerType,
                model: formatAgentRouteModelId(REVIEWER.id, google),
              }),
            ).resolves.toBe('main');
            expect(capabilities).not.toHaveBeenCalled();
          });
        });

        it("picks core-daemon, and checks the Agent's skills and plugins beside the chat's own", async () => {
          runsAgent();
          await expect(pick()).resolves.toBe('daemon');
          const own = { sourceId: 'mine', skillName: 'own' };
          const brought = { sourceId: 'mine', skillName: 'review' };
          stored.mockResolvedValue({
            status: 'read',
            stored: {
              providerType: 'claude',
              pluginSelections: { ...NO_PICKS, skillRefs: [own] },
            },
            unreadable: [],
            answered: [],
          });
          agentStore.mockResolvedValue({
            ...REVIEWER,
            pluginSelections: { ...NO_PICKS, skillRefs: [brought] },
          });
          await expect(pick()).resolves.toBe('daemon');
          expect(capabilities).toHaveBeenLastCalledWith(
            expect.objectContaining({
              selections: expect.objectContaining({
                ...NO_PICKS,
                skillRefs: [own, brought],
              }) as unknown,
            }),
            expect.anything(),
            undefined,
            false,
            undefined,
            true,
          );
          expect(agentStore).toHaveBeenCalledWith(REVIEWER.id, 'project-1');
        });

        it('runs one that was moved to a model of this chat', async () => {
          runsAgent(`${REVIEWER.id}@claude-sonnet-4-6`);
          agentStore.mockResolvedValue({ ...REVIEWER, baseModel: 'gpt-5.5' });
          await expect(pick()).resolves.toBe('daemon');
        });

        it.each<[string, () => unknown]>([
          [
            'is not on this computer',
            (): unknown => agentStore.mockResolvedValue(null),
          ],
          [
            'cannot be read',
            (): unknown => agentStore.mockRejectedValue(new Error('no answer')),
          ],
          [
            'its organization does not allow in this project',
            (): unknown => agentAllowed.mockResolvedValue(false),
          ],
          [
            'cannot be checked for this project',
            (): unknown =>
              agentAllowed.mockRejectedValue(new Error('no answer')),
          ],
          [
            'has no model of its own',
            (): unknown =>
              agentStore.mockResolvedValue({
                ...REVIEWER,
                baseModel: 'default',
              }),
          ],
          [
            'runs on neither Claude nor Codex',
            (): unknown =>
              agentStore.mockResolvedValue({
                ...REVIEWER,
                baseModel: 'cursor:auto',
              }),
          ],
          [
            'runs on an Ollama model',
            (): unknown =>
              agentStore.mockResolvedValue({
                ...REVIEWER,
                baseModel: 'ollama-llama3.2:latest',
              }),
          ],
          [
            'runs on a gateway model that is gone',
            (): unknown =>
              agentStore.mockResolvedValue({
                ...REVIEWER,
                baseModel: 'some-model@some-gateway',
              }),
          ],
          [
            'was moved to a gateway model that is gone',
            (): unknown => runsAgent(`${REVIEWER.id}@some-model@some-gateway`),
          ],
          [
            "now runs on another agent than this chat's",
            (): unknown =>
              agentStore.mockResolvedValue({
                ...REVIEWER,
                baseModel: 'gpt-5.5',
              }),
          ],
        ])('stays in the app with an Agent that %s', async (_what, given) => {
          runsAgent();
          given();
          await expect(pick()).resolves.toBe('main');
        });

        it.each<[string, () => unknown]>([
          [
            'has older picks that are not installed',
            (): unknown =>
              agentStore.mockResolvedValue({
                ...REVIEWER,
                pluginSelections: { ...NO_PICKS, bundleIds: ['old'] },
              }),
          ],
          [
            "needs an MCP server that this chat's turns cannot use there yet",
            (): unknown => {
              capabilities.mockImplementation(
                ({
                  selections,
                }: {
                  readonly selections?: { readonly mcpServerRefs?: unknown[] };
                }) =>
                  Promise.resolve({
                    skills: [],
                    plugins: [],
                    unprepared: selections?.mcpServerRefs?.length
                      ? ["An MCP server can't be used yet."]
                      : [],
                  }),
              );
              return agentStore.mockResolvedValue({
                ...REVIEWER,
                pluginSelections: {
                  ...NO_PICKS,
                  mcpServerRefs: [{ serverId: 's', configId: 'c' }],
                },
              });
            },
          ],
        ])('refuses a send to an Agent that %s', async (_what, given) => {
          runsAgent();
          given();
          await expect(pick()).rejects.toThrow(/skills or plugins/);
        });
      });

      describe('with its tools off, while only core-daemon can run it', () => {
        const target = {
          projectId: 'project-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          chatId: 'chat-1',
          userMessageId: 'message-1',
        };
        const stores = (choices: object): void =>
          void stored.mockResolvedValue({
            status: 'read',
            stored: { deferredToolsAllowed: false, ...choices },
            unreadable: [],
            answered: CORE_CHAT_HOSTED_TURN_BASE_FIELDS,
          });
        const send = async (
          providerType: 'claude' | 'codex',
          fromDevice = false,
          model = providerType === 'claude' ? 'claude-sonnet-4-6' : 'gpt-5.5',
          billsChoice = false,
        ): Promise<void> =>
          settings.assertDaemonCanRun(
            await settings.withStoredSendSettings({
              ...target,
              providerType,
              model,
              deferredToolsAllowed: false,
            }),
            { fromDevice, payer: billsChoice ? {} : undefined },
          );
        beforeEach(() => {
          mainStarts = false;
          hideMainPeer();
        });
        afterEach(forgetModels);

        it.each([
          ['claude', 'own_key', 'Your own API key'],
          ['claude', 'app_token', 'The Claude sign-in token this app'],
          ['codex', 'billed_route', "Couldn't confirm that"],
        ] as const)(
          'says what cannot pay for a %s message: %s',
          async (provider, unserved, words) => {
            stores({ providerType: provider });
            billing.mockResolvedValue(unserved);
            await expect(send(provider)).rejects.toThrow(words);
          },
        );

        it.each([
          [
            'a saved chat',
            {
              status: 'read',
              stored: { providerType: 'copilot', deferredToolsAllowed: false },
              personalTurn: true,
              unreadable: [],
              answered: CORE_CHAT_HOSTED_TURN_BASE_FIELDS,
            },
          ],
          ['a new chat', { status: 'missing' }],
        ])(
          'sends a Copilot message in %s only once core-daemon says it can run it, and otherwise says why',
          async (_which, read) => {
            const sends = async (copilotTurn?: object): Promise<void> => {
              stored.mockResolvedValue({
                ...read,
                ...(copilotTurn && { copilotTurn }),
              });
              await settings.assertDaemonCanRun(
                await settings.withStoredSendSettings({
                  ...target,
                  providerType: 'copilot',
                  model: 'copilot:gpt-5',
                  deferredToolsAllowed: false,
                }),
              );
            };
            await expect(sends({ kind: 'available' })).resolves.toBeUndefined();
            const refused: [CoreChatCopilotTurnReason[] | undefined, RegExp][] =
              [
                [undefined, /isn't ready to run Copilot/],
                [['runner_not_ready'], /isn't ready to run Copilot/],
                [['sign_in_in_app'], /sign-in is kept by the desktop app/],
                [['sign_in_pending'], /setup is in progress/],
                [['sign_in_expired'], /login expired.*Reconnect Copilot/],
                [['sign_in_unread'], /sign-in couldn't be read/],
                [['signed_out'], /Connect Copilot in Settings/],
                [['agent_not_installed'], /isn't installed/],
                [['signed_out', 'other_payer'], /your personal account/],
                [['signed_out', 'surface_not_served'], /in this chat yet/],
              ];
            for (const [reasons, why] of refused) {
              const refusal = await sends(
                reasons && { kind: 'unavailable', reasons },
              ).catch((error: unknown) => error);
              expect(refusal).toMatchObject({
                message: expect.stringMatching(why) as string,
                payload: {
                  kind: 'capability_unavailable',
                  details: { reason: 'host_state_unwired', effects: 'none' },
                  retry: { kind: 'never' },
                },
              });
              expect(refusal).toMatchObject({
                message: expect.stringMatching(/nothing was sent/i) as string,
              });
            }
          },
        );

        const RULES = [
          {
            id: 'deny-1',
            behavior: 'deny',
            target: { kind: 'command', pattern: 'git push*' },
            createdAt: '2026-12-22T00:00:00.000Z',
            origin: 'prompt',
          },
        ];

        it('CAN-9909: routing direct sends keeps saved Persistent effort with its model or stops', async () => {
          stores({
            providerType: 'codex',
            modelConfig: { thinkingLevel: 'persistent' },
          });
          const request = {
            ...target,
            providerType: 'codex',
            deferredToolsAllowed: false,
          } as const;
          row.mockResolvedValue({ id: 'chat-1', model: 'gpt-6-sol' });
          const sent = await settings.withStoredSendSettings(request);
          expect(sent).toMatchObject({
            [PICKED_ROUTE]: 'daemon',
            model: 'gpt-6-sol',
            modelConfig: { thinkingLevel: 'persistent' },
          });
          await expect(
            settings.assertDaemonCanRun(sent),
          ).resolves.toBeUndefined();
          row.mockResolvedValue({ id: 'chat-1' });
          await expect(
            settings.withStoredSendSettings(request),
          ).rejects.toThrow();
        });

        it.each(['claude', 'codex'] as const)(
          'CAN-9909: routing direct sends lets %s carry earlier messages when tools are off',
          async (providerType) => {
            stores({ providerType });
            await expect(send(providerType, true)).resolves.toBeUndefined();
            stores({ providerType, providerSwitchSeedPending: true });
            await expect(send(providerType)).resolves.toBeUndefined();
            await expect(send(providerType, true)).rejects.toMatchObject({
              payload: {
                code: 'core.chat.send.historyOwed',
                details: { reason: 'history_owed', effects: 'none' },
              },
            });
          },
        );

        it.each(['cursor', 'opencode', 'antigravity', 'codex'] as const)(
          'CAN-9907: a %s chat goes on after an answer kept for this chat',
          async (providerType) => {
            const { daemonAppliesSessionRules } =
              await import('../daemon-chat-session-rule-route');
            const kept = [{ ...RULES[0], behavior: 'allow' }];
            const applies = (sessionApprovalRules: unknown): boolean =>
              daemonAppliesSessionRules({
                ...target,
                providerType,
                sessionApprovalRules,
              } as unknown as Parameters<typeof daemonAppliesSessionRules>[0]);
            expect(applies(kept)).toBe(true);
            expect(applies(RULES)).toBe(true);
            if (providerType !== 'codex') return;
            stores({ providerType, sessionApprovalRules: kept });
            await expect(send(providerType, true)).resolves.toBeUndefined();
          },
        );

        it('CAN-9907: a Codex chat whose window names no saved rule is still read before its message goes', async () => {
          const { assertDaemonAppliesSessionRules } =
            await import('../daemon-chat-session-rule-route');
          const check = (behavior: string): Promise<void> => {
            stores({
              providerType: 'codex',
              sessionApprovalRules: [{ ...RULES[0], behavior }],
            });
            return assertDaemonAppliesSessionRules({
              ...target,
              providerType: 'codex',
            } as unknown as Parameters<
              typeof assertDaemonAppliesSessionRules
            >[0]);
          };
          await expect(check('deny')).resolves.toBeUndefined();
          expect(stored).toHaveBeenCalledTimes(1);
          await expect(check('newer')).rejects.toThrow('approval rules');
        });

        it("takes the chat's own approval rules, and refuses one that Codex can't apply", async () => {
          for (const providerType of ['claude', 'codex'] as const) {
            stores({ providerType, sessionApprovalRules: RULES });
            await expect(send(providerType, true)).resolves.toBeUndefined();
          }
          stores({
            providerType: 'codex',
            sessionApprovalRules: [{ ...RULES[0], behavior: 'newer' }],
          });
          await expect(send('codex', true)).rejects.toMatchObject({
            payload: { details: { reason: 'host_state_unwired' } },
          });
        });

        it('takes a chat that runs as an Agent, but not one whose Agent brings plugins or is missing', async () => {
          offerModels();
          stores({ providerType: 'claude' });
          await expect(
            send('claude', true, REVIEWER.id),
          ).resolves.toBeUndefined();
          agentStore.mockResolvedValue({ ...REVIEWER, baseModel: 'gpt-5.5' });
          await expect(
            send('claude', true, `${REVIEWER.id}@${REVIEWER.baseModel}`),
          ).resolves.toBeUndefined();
          agentStore.mockResolvedValue({
            ...REVIEWER,
            pluginSelections: {
              ...NO_PICKS,
              skillRefs: [{ sourceId: 'mine', skillName: 'review' }],
            },
          });
          await expect(send('claude', true, REVIEWER.id)).rejects.toThrow(
            "This Agent's skills and plugins cannot be used",
          );
          agentStore.mockResolvedValue(null);
          await expect(send('claude', true, REVIEWER.id)).rejects.toThrow(
            'This Agent cannot be used',
          );
        });

        it('takes a model the app does not list when the send says who pays, but never one that was taken away', async () => {
          const ORG = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
          const refused = 'This model cannot be used';
          stores({ providerType: 'claude' });
          for (const model of [`team-sonnet@${ORG}`, 'ollama-team@local']) {
            await expect(send('claude', true, model)).rejects.toThrow(refused);
            await expect(
              send('claude', true, model, true),
            ).resolves.toBeUndefined();
          }
          const gone = `taken-away@${ORG}`;
          catalog.initAiGatewayModels(
            [],
            [
              {
                modelId: gone,
                gatewayId: 'vendor/taken-away',
                family: 'custom',
                gatewayOnly: true,
                recommendedHarness: 'claude',
                contextWindow: 200_000,
                supportsPromptCaching: true,
                supportedThinkingLevels: [],
                toolSchemaProfile: 'standard',
              },
            ],
          );
          catalog.initAiGatewayModels([], []);
          await expect(send('claude', true, gone, true)).rejects.toThrow(
            refused,
          );
        });

        it('takes a Bot chat with owed messages and approval rules, which core-daemon gives its turn', async () => {
          stores({
            providerType: 'codex',
            providerSwitchSeedPending: true,
            sessionApprovalRules: RULES,
          });
          await expect(
            settings.assertDaemonRunsBotChat({
              ...target,
              projectId: APP_ADVISOR_PROJECT_ID,
            }),
          ).resolves.toBeUndefined();
        });
      });

      describe('CAN-9909: who may send to a Codex chat that core-daemon runs', () => {
        const CODEX = { providerType: 'codex', model: 'gpt-5.5' } as const;
        const MESSAGE: ChatSendMessageRequest = {
          projectId: 'project-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          chatId: 'chat-1',
          userMessageId: 'message-1',
          text: 'Go on',
          deferredToolsAllowed: true,
          ...CODEX,
        };
        const FROM_APP: ChatSendMessageRequest = {
          ...MESSAGE,
          initiationSource: 'automation',
          botModeOrigins: [],
        };
        const rule = (behavior: string): never =>
          ({
            id: `${behavior}-1`,
            behavior,
            target: { kind: 'command', pattern: 'git push*' },
            createdAt: '2026-12-28T00:00:00.000Z',
            origin: 'prompt',
          }) as never;
        const holds = (chat: object = {}): void => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'codex', ...chat },
            unreadable: [],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          row.mockResolvedValue({ id: 'chat-1', model: CODEX.model });
        };
        const keptBy = (
          sender: AppSender,
          request: Partial<ChatSendMessageRequest> = {},
        ): Promise<unknown> =>
          settings.appSendKeptBy(
            sender,
            own.asOwnRetry({ ...FROM_APP, ...request }, 'me@example.com'),
          );
        const MOVED = (Object.keys(APP_SENDER_GAPS) as AppSender[]).filter(
          (sender) => sender !== 'stop_resume' && sender !== 'pinned_resume',
        );
        beforeEach(() => holds());

        it.each([true, false])(
          'runs a message a person types, with its files, plan and choices (tools on: %s)',
          async (deferredToolsAllowed) => {
            const messages: NonNullable<Parameters<typeof routed>[0]>[] = [
              {},
              { planMode: true },
              { modelSelectionMode: 'auto' },
              { thinkingLevel: 'persistent' },
              {
                fileReferences: [
                  { displayPath: '@a.ts', absolutePath: '/repo/a.ts' },
                ],
              },
            ];
            for (const more of messages) {
              const send = await routed({
                ...CODEX,
                deferredToolsAllowed,
                ...more,
              });
              expect(send).toMatchObject({ ...more, [PICKED_ROUTE]: 'daemon' });
              await expect(
                settings.assertDaemonCanRun(send),
              ).resolves.toBeUndefined();
            }
          },
        );

        it.each([true, false])(
          'takes the next message after Allow for this chat, and each other rule it can apply (tools on: %s)',
          async (deferredToolsAllowed) => {
            for (const behavior of ['allow', 'deny']) {
              const sessionApprovalRules = [rule(behavior)];
              holds({ sessionApprovalRules });
              const send = await routed({ ...CODEX, deferredToolsAllowed });
              expect(send[PICKED_ROUTE]).toBe('daemon');
              await expect(
                settings.assertDaemonCanRun(send),
              ).resolves.toBeUndefined();
              for (const carried of [{ sessionApprovalRules }, {}])
                if (behavior === 'allow' || carried.sessionApprovalRules)
                  await expect(
                    sessionRules.assertDaemonAppliesSessionRules({
                      ...MESSAGE,
                      deferredToolsAllowed,
                      ...carried,
                    }),
                  ).resolves.toBeUndefined();
            }
            await expect(
              sessionRules.assertDaemonAppliesSessionRules({
                ...MESSAGE,
                sessionApprovalRules: [rule('newer')],
              }),
            ).rejects.toThrow(/approval rules/);
          },
        );

        it.each<[string, Partial<ChatSendMessageRequest>, string?]>([
          ['a Cowork chat', { worktreeId: COWORK_HOME_WORKTREE_ID }],
          ['a Bot chat', { projectId: APP_ADVISOR_PROJECT_ID }],
          ['an Ollama chat on Codex', { providerType: 'ollama' }],
          ['a chat with an Ollama model', { model: 'ollama-qwen3' }],
          [
            'a chat saved as an Ollama one',
            { providerType: undefined },
            'ollama',
          ],
        ])(
          'takes a message to %s with an allow rule, and none with a deny or an unknown one, whether or not the window knows it',
          async (_which, chat, providerType = 'codex') => {
            const check = (behavior: string, known: boolean): Promise<void> => {
              const sessionApprovalRules = [rule(behavior)];
              holds({ providerType, sessionApprovalRules });
              return sessionRules.assertDaemonAppliesSessionRules({
                ...MESSAGE,
                executionHarness: 'codex',
                ...(known && { sessionApprovalRules }),
                ...chat,
              });
            };
            for (const known of [true, false]) {
              await expect(check('allow', known)).resolves.toBeUndefined();
              for (const behavior of ['deny', 'newer'])
                await expect(check(behavior, known)).rejects.toThrow(
                  /approval rules/,
                );
            }
          },
        );

        it("takes no message with rules while the chat's saved ones can't be read", async () => {
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'codex' },
            unreadable: ['sessionApprovalRules'],
            answered: [...CORE_CHAT_HOSTED_TURN_BASE_FIELDS],
          });
          await expect(
            settings.assertDaemonRunsAppSend(MESSAGE),
          ).rejects.toThrow(/approval rules/);
          for (const behavior of ['allow', 'deny'])
            await expect(
              sessionRules.assertDaemonAppliesSessionRules({
                ...MESSAGE,
                sessionApprovalRules: [rule(behavior)],
              }),
            ).rejects.toThrow(/couldn't be checked/);
        });

        it.each(MOVED)(
          'runs a %s, also in a chat with rules of its own',
          async (sender) => {
            await expect(keptBy(sender)).resolves.toBeUndefined();
            holds({ sessionApprovalRules: [rule('allow'), rule('deny')] });
            await expect(keptBy(sender)).resolves.toBeUndefined();
            holds({ sessionApprovalRules: [rule('newer')] });
            await expect(keptBy(sender)).resolves.toBe(
              'refused_in_core_daemon',
            );
          },
        );

        it.each([...MOVED, undefined])(
          'keeps the payer: a %s stays in the app when core-daemon cannot use it, and names the choice of its chat',
          async (sender) => {
            for (const unserved of ['own_key', 'billed_route']) {
              billing.mockResolvedValue(unserved);
              if (sender) await expect(keptBy(sender)).resolves.toBe('billing');
              else await expect(pick(CODEX)).resolves.toBe('main');
            }
            billing.mockReset().mockResolvedValue(undefined);
            const aiCreditsRouting = {
              active: true,
              scope: 'persistent',
              activatedAt: 1,
            };
            holds({ aiCreditsRouting });
            if (sender) await keptBy(sender);
            else await pick(CODEX);
            expect(billing).toHaveBeenCalledWith(
              'codex',
              expect.objectContaining({ chatId: 'chat-1', aiCreditsRouting }),
              CODEX.model,
            );
          },
        );

        const keepSecrets = (
          names: readonly string[],
          chatId: string = MESSAGE.chatId,
        ): void => {
          mkdirSync(join(dataDir, 'agent-secrets'), { recursive: true });
          writeFileSync(
            join(dataDir, 'agent-secrets', 'chat-secrets.json'),
            JSON.stringify({
              version: 1,
              chats: [
                {
                  scope: {
                    projectId: MESSAGE.projectId,
                    worktreeId: MESSAGE.worktreeId,
                    chatId,
                  },
                  secrets: Object.fromEntries(names.map((name) => [name, {}])),
                },
              ],
            }),
          );
        };
        const SAVED: readonly (() => void)[] = [
          (): void => keepSecrets(['STRIPE_SECRET_KEY']),
          (): void => keepSecrets(['HTTPS_PROXY'], 'another-chat'),
          (): void => {
            keepSecrets([]);
            writeFileSync(
              join(dataDir, 'agent-secrets', 'secret-file-paths.json'),
              JSON.stringify({ version: 1, files: ['/x/.env'] }),
            );
          },
        ];
        const typedRoute = (
          approvalMode: ApprovalMode = 'full-access',
        ): Promise<unknown> => pick({ ...CODEX, approvalMode });

        it('runs a typed message while a secret is saved in its chat, in another one or as a file, only once core-daemon hides it', async () => {
          holds({ approvalMode: 'full-access' });
          for (const save of SAVED) {
            save();
            hidesSecrets.mockResolvedValue(false);
            await expect(typedRoute()).resolves.toBe('main');
            hidesSecrets.mockRejectedValue(new Error('sk_live_canary'));
            await expect(typedRoute()).resolves.toBe('main');
            hidesSecrets.mockResolvedValue(true);
            await expect(typedRoute()).resolves.toBe('daemon');
          }
          expect(JSON.stringify(warned.mock.calls)).not.toContain(
            'sk_live_canary',
          );
        });

        it.each(MOVED)(
          'keeps a %s in the app while any secret is saved, also once core-daemon hides it and with its tools off',
          async (sender) => {
            hidesSecrets.mockResolvedValue(true);
            for (const approvalMode of ['ask', 'full-access'] as const) {
              holds({ approvalMode });
              for (const save of SAVED) {
                save();
                for (const deferredToolsAllowed of [true, false])
                  await expect(
                    keptBy(sender, { approvalMode, deferredToolsAllowed }),
                  ).resolves.toBe('secrets_present');
              }
            }
          },
        );

        it('never routes a message or a plan of a paired device to core-daemon while a secret is saved, but does without one', async () => {
          hidesSecrets.mockResolvedValue(true);
          const { initiationSource: _source, ...typed } = {
            ...MESSAGE,
            initiationSource: 'user' as const,
            approvalMode: 'full-access' as const,
          };
          void _source;
          for (const deferredToolsAllowed of [true, false]) {
            const send = { ...typed, deferredToolsAllowed };
            const sent = {
              ...send,
              remoteInput: true as const,
              [SENT_BY_DEVICE]: true as const,
            };
            const routes = async (): Promise<unknown[]> => [
              (await plans.pairedMessageRoutedToDaemon({ ...sent }))?.[
                PICKED_ROUTE
              ],
              (await plans.planRoutedToDaemon({ ...send }, true))?.[
                PICKED_ROUTE
              ],
              (await plans.planRoutedToDaemon({ ...send }))?.[PICKED_ROUTE],
            ];
            rmSync(join(dataDir, 'agent-secrets'), {
              recursive: true,
              force: true,
            });
            holds({ approvalMode: 'full-access' });
            await expect(routes()).resolves.toEqual([
              'daemon',
              'daemon',
              'daemon',
            ]);
            for (const save of SAVED) {
              save();
              await expect(routes()).resolves.toEqual([
                undefined,
                undefined,
                'daemon',
              ]);
            }
          }
        });

        it("sends a paired device's message on Auto in a Claude chat to core-daemon in Full access while the chat holds a secret", async () => {
          hidesSecrets.mockResolvedValue(true);
          keepSecrets(['STRIPE_SECRET_KEY']);
          holds({ providerType: 'claude', approvalMode: 'full-access' });
          row.mockResolvedValue({ id: 'chat-1', model: 'claude-sonnet-4-6' });
          await expect(
            plans.pairedMessageRoutedToDaemon({
              ...MESSAGE,
              providerType: 'claude',
              model: 'claude-sonnet-4-6',
              modelSelectionMode: 'auto',
              approvalMode: 'full-access',
              remoteInput: true,
            }),
          ).resolves.toMatchObject({
            [PICKED_ROUTE]: 'daemon',
            modelSelectionMode: 'auto',
          });
        });

        it('keeps a typed message in the app in Full access while its chat holds a name that may not enter Codex itself', async () => {
          hidesSecrets.mockResolvedValue(true);
          for (const name of ['HTTPS_PROXY', 'LD_SDK_KEY']) {
            keepSecrets(['STRIPE_SECRET_KEY', name]);
            holds({ approvalMode: 'full-access' });
            await expect(typedRoute()).resolves.toBe('main');
            await expect(typedRoute('ask')).resolves.toBe('daemon');
            holds({ approvalMode: 'ask' });
            await expect(typedRoute()).resolves.toBe('daemon');
          }
          stored.mockResolvedValue({
            status: 'read',
            stored: { providerType: 'codex' },
            unreadable: [],
            answered: CORE_CHAT_HOSTED_TURN_BASE_FIELDS.filter(
              (field) => field !== 'approvalMode',
            ),
          });
          await expect(typedRoute()).resolves.toBe('main');
        });

        it("keeps an organization's chat with a secret of its own in the app, and no other one", async () => {
          hidesSecrets.mockResolvedValue(true);
          holds({ approvalMode: 'ask' });
          row.mockResolvedValue({
            id: 'chat-1',
            model: CODEX.model,
            executionContext: 'org:0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
          });
          keepSecrets(['STRIPE_SECRET_KEY']);
          await expect(typedRoute()).resolves.toBe('main');
          keepSecrets(['STRIPE_SECRET_KEY'], 'another-chat');
          await expect(typedRoute()).resolves.toBe('daemon');
        });

        it('refuses a typed message while the saved secrets cannot be read, before it is saved', async () => {
          hidesSecrets.mockResolvedValue(true);
          keepSecrets([]);
          writeFileSync(
            join(dataDir, 'agent-secrets', 'chat-secrets.json'),
            '{',
          );
          await expect(pick(CODEX)).rejects.toThrow(/check saved secrets/);
          for (const sender of MOVED)
            await expect(keptBy(sender)).resolves.toBe('secrets_unread');
        });

        it('starts a hook chat, a rebase chat and a split there', async () => {
          daemonSession.mockResolvedValue(serving(10));
          const { projectId, worktreeId, chatId } = MESSAGE;
          for (const starter of ['hook', 'person'] as const)
            await expect(
              prompts.mainPromptMainReason(
                {
                  projectId,
                  worktreeId,
                  tab: {
                    id: chatId,
                    title: 'Started by the app',
                    createdAt: '2026-12-28T00:00:00.000Z',
                    messages: [],
                    ...CODEX,
                    executionHarness: 'codex',
                    deferredToolsAllowed: true,
                  },
                },
                starter,
              ),
            ).resolves.toBeUndefined();
          const sessionApprovalRules = [rule('allow')];
          holds({ sessionApprovalRules });
          await expect(
            split.splitRouteOf(
              { projectId, worktreeId, chatId },
              { ...CODEX, deferredToolsAllowed: true, sessionApprovalRules },
              [],
            ),
          ).resolves.toBe('daemon');
        });

        it('names what still keeps a resume in the app', async () => {
          await expect(keptBy('stop_resume')).resolves.toBe(
            'resumes_only_main_turns',
          );
          await expect(keptBy('pinned_resume')).resolves.toBe('pinned_agent');
          capabilities.mockResolvedValue({
            skills: [],
            plugins: [],
            mcpServers: [{ name: 'tracker' }],
            unprepared: [],
          });
          for (const sender of ['usage_resume', 'schedule'] as const)
            await expect(keptBy(sender)).resolves.toBe('picks_not_ready');
          daemonSession.mockResolvedValue(
            serving(CORE_CHAT_MESSAGE_SEND_SCHEDULE_SERVERS_REVISION),
          );
          await expect(keptBy('schedule')).resolves.toBeUndefined();
          for (const sender of ['usage_resume', 'restart_resume'] as const)
            await expect(keptBy(sender)).resolves.toBe('picks_not_ready');
          for (const sender of ['watcher', 'agent_message'] as const)
            await expect(keptBy(sender)).resolves.toBeUndefined();
          await expect(pick(CODEX)).resolves.toBe('daemon');
        });
      });

      it('asks nothing for an agent that is not ready', async () => {
        missing(['senders_only_in_app']);
        await expect(pick()).resolves.toBe('main');
        expect(capabilities).not.toHaveBeenCalled();
      });
    });
  });
}
