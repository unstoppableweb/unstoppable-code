import { join } from 'node:path';
import type {
  ChatCommandRequest,
  ChatSendMessageRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import { agentSecretsDirUnder } from '@canopy/core-runtime/node/agent/secrets';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain/defaults';
import { initAntigravityModels } from '@canopy/execution-engine/model-catalog';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import {
  CORE_AGENT_SECRET_GUARD_SCHEDULES_REVISION,
  type AgentSecretGuardSnapshot,
  type WorkerAgentHarness,
} from '@canopy/protocol/canopy-core';
import {
  botIdForProjectId,
  projectIdForCustomBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { installClaudePlugin } from '../../../../../core-daemon/src/__tests__/claude-turn-fixtures';
import {
  createDaemonSecretGuard,
  type DaemonSecretGuard,
} from '../../../../../core-daemon/src/agent-secret-guard';
import { hideInTurnEvents } from '../../../../../core-daemon/src/agent-secret-turn-guard';
import { createDaemonChatTurnFacts } from '../../../../../core-daemon/src/chat-turn-facts';
import { createDaemonTurnStarterReader } from '../../../../../core-daemon/src/chat-turn-starter';
import { createClaudeSetupCheck } from '../../../../../core-daemon/src/claude-setup-check';
import {
  createDaemonProjectTurnTools,
  type DaemonProjectTurnTools,
} from '../../../../../core-daemon/src/project-turn-tools';
import {
  ChatSecretStore,
  setChatSecretStoreForTests,
} from '../../agent-secrets/chat-secret-store';
import {
  daemonHidesSavedSecrets,
  startChatSecretGuardFeed,
} from '../../agent-secrets/daemon-guard-feed';
import * as senders from '../../agent-messaging/sender-context';
import * as workers from '../../agent-runs/turn-runs';
import * as approvalSources from '../../approvals/approval-rule-sources';
import * as signedOut from '../../agents/no-billing-source-refusal';
import * as owners from '../../agents/work-owner';
import {
  DEFAULT_BOT_MODE_GATE_DEPS,
  type BotModeGateDeps,
} from '../../app-advisor/bot-mode-gate';
import {
  boundTurn,
  HOST_SEND_CHAT,
  WINDOW_CALLER,
  withHostSendHarness,
  type Harness,
  type HarnessCowork,
} from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import {
  PICKED_ROUTE,
  type ChatSendRouteFacts,
} from '../../canopy-runtime/chat-send-route-facts';
import * as automationRuns from '../../canopy-runtime/daemon-automation-run-send';
import * as titles from '../../canopy-runtime/daemon-chat-initial-title';
import { runAsVerifiedAgentSend } from '../../canopy-runtime/daemon-host-send-trust';
import { daemonChatSnapshot } from '../../canopy-runtime/daemon-chat-view';
import * as chatSession from '../../canopy-runtime/daemon-chat-session';
import * as capabilities from '../../canopy-runtime/daemon-turn-capabilities';
import {
  checkHarnessForDaemonTurn,
  checkToolForDaemonTurn,
  type DaemonTurnHarnessCheckRequest,
  type DaemonTurnToolCheckRequest,
} from '../../canopy-runtime/daemon-turn-tool-check';
import * as connection from '../../canopy-runtime/electron-daemon-connection';
import * as daemonOwner from '../../canopy-runtime/electron-daemon-owner';
import * as authority from '../../lib/chat-turn-approval-authority';
import * as sessions from '../../lib/turn-session-reuse';
import * as approvals from '../../lib/approval-mode-resolution';
import * as policy from '../../lib/model-policy-state';
import * as paths from '../../lib/paths';
import * as worktrees from '../../lib/resolve-worktree';
import * as billing from '../../lib/send-billing-refusal';
import * as registry from '../../lib/usage-limited-chats-registry';
import {
  assertDaemonCanRun,
  withStoredSendSettings,
} from '../../lib/stored-send-settings';
import * as environmentStore from '../../lib/user-environment-store';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../../lib/workspace-registry';
import * as plugins from '../../plugins/global-plugin-overlay';
import { serveAgentSends } from '../../services/agent-chat-daemon-send';
import {
  resetAgentChatHostedSendsForTests,
  sendAgentChatOnDaemonRows,
} from '../../services/agent-chat-hosted-send';
import * as facts from '../../services/chat-authorization-facts';
import * as chats from '../../services/chat-service';
import * as gate from '../../services/chat-state-construction-gate';
import * as schedules from '../../services/schedule-message-daemon-send';
import * as reads from '../../services/session-chat-scope-reads';
import { resetUnconfirmedAgentSendsForTests } from '../../services/unconfirmed-agent-sends';
import { sendAutomationInCoreDaemon } from '../automation-chat-send';
import { scheduleRunBotRecord } from '../automation-send';
import { contextOf, PERSONAL, RUN_ORG } from './linked-project-owners';

const { projectId, worktreeId } = HOST_SEND_CHAT;
const SCOPE = { projectId, worktreeId };
const BOT = 'bot_00000000000000000000000001';
const GOOGLE = 'antigravity:gemini-4-neon';
const SAVED = 'sk_test_saved_for_this_chat';
const MODELS = {
  claude: 'claude-sonnet-4-6',
  codex: 'gpt-5.5',
  cursor: 'cursor-default',
  copilot: 'copilot:gpt-test',
  opencode: 'opencode:fixture%2Fmodel',
  antigravity: GOOGLE,
} as const satisfies Record<WorkerAgentHarness, string>;
const AGENTS = Object.keys(MODELS) as readonly WorkerAgentHarness[];
const OWNERS = [
  ['a personal Bot', PERSONAL],
  ["an organization's Bot", RUN_ORG],
] as const;
type Owner = (typeof OWNERS)[number][1];
const WAYS = ['a timer', 'a workflow'] as const;
type Way = (typeof WAYS)[number] | 'another agent' | 'a person';
type Taken = 'core-daemon' | 'the app';

type BotCheck = DaemonTurnHarnessCheckRequest | DaemonTurnToolCheckRequest;

interface Schedule {
  readonly agent: WorkerAgentHarness;
  readonly owner: Owner;
  readonly way?: Way;
  readonly mode?: BotMode;
  readonly savesSecret?: boolean;
  readonly inProject?: boolean;
}

interface Ran {
  readonly host: Harness;
  readonly tools: DaemonProjectTurnTools;
  readonly checks: BotCheck[];
  readonly modesRead: (readonly [BotId, WorkspaceContext])[];
  readonly payers: unknown[];
  readonly send: () => Promise<Taken>;
}

const MESSAGE_ID = 'automation-run-1';
const TYPED_ID = 'typed-1';
const TEXT = 'Write the report';

let secretGuard: DaemonSecretGuard | undefined;

const claudeHome = (dataRoot: string): string => join(dataRoot, 'claude-home');

async function installUnreadablePlugin({ dataRoot }: Harness): Promise<void> {
  await installClaudePlugin(claudeHome(dataRoot), {
    files: { '.mcp.json': '{' },
  });
}

function madeSchedule(owner: Owner, inProject: boolean): ScheduledActivity {
  const at = '2026-12-28T09:00:00.000Z';
  return {
    version: 1,
    id: 'schedule-1',
    name: 'Morning report',
    enabled: true,
    executionContext: contextOf(owner),
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action: {
      type: 'worktree_session_prompt',
      workspaceId: projectId,
      worktreeId,
      chatId: HOST_SEND_CHAT.chatId,
      prompt: TEXT,
      purpose: 'scheduled_send',
    },
    agentAuthor: {
      chat: inProject
        ? { ...SCOPE, chatId: 'author-chat' }
        : {
            projectId: projectIdForCustomBotId(BOT),
            worktreeId: 'bot-task',
            chatId: 'bot-chat',
          },
      recordedAt: at,
      botModeOrigins: [],
      starterRecorded: true,
    },
    createdAt: at,
    updatedAt: at,
    failureCount: 0,
  };
}

function botGate(
  owner: Owner,
  mode: BotMode,
  modesRead: Ran['modesRead'],
): BotModeGateDeps {
  return {
    ...DEFAULT_BOT_MODE_GATE_DEPS,
    isEnabled: () => true,
    isShellEnabled: () => true,
    resolveActingBot: (project) => {
      const bot = botIdForProjectId(project);
      return bot
        ? Promise.resolve(bot)
        : Promise.reject(new Error('This project belongs to no Bot.'));
    },
    readContext: () => Promise.resolve(owner),
    readMode: (bot, context) => {
      modesRead.push([bot, context]);
      return Promise.resolve({
        mode,
        source: 'bot',
        cappedByOrg: false,
        orgMaxMode: null,
      });
    },
    readTabHoldsEgress: () => Promise.resolve(false),
    readChatAccessMode: () => Promise.resolve('ask'),
    isFullAccessUnconfirmed: () => Promise.resolve(false),
  };
}

function coworkDaemon(
  { dataRoot, getRepository }: CoworkDaemonInput,
  answer: (request: BotCheck) => Promise<string | null>,
  inProject: boolean,
): HarnessCowork & { readonly tools: DaemonProjectTurnTools } {
  const guard = createDaemonSecretGuard(dataRoot);
  secretGuard = guard;
  const tools = createDaemonProjectTurnTools({
    owner: () =>
      ({
        ownerSubscribed: () => true,
        broker: {
          servesOwner: () => true,
          raiseOwner: async ({ request }: { request: BotCheck }) => ({
            result: {
              status: 'owner',
              value: {
                kind: request.action.slice('owner.'.length),
                refusal: await answer(request),
              },
            },
          }),
        },
      }) as never,
    getRepository,
    turnStarter: createDaemonTurnStarterReader(getRepository),
    toolsNamespace: 'canopy',
  });
  const { noSecrets, ambient } = createDaemonChatTurnFacts({
    dataRoot,
    environment: () => ({}),
    getRepository,
    preferences: () => Promise.resolve({ aiCreditsRoutingMode: 'off' }),
    providerAuth: () => undefined,
    secretGuard: guard,
    codexSecrets: () => true,
    codexAmbient: () => true,
    acpSecrets: () => true,
    copilotSecrets: () => true,
    primeProjectEnvironment: () => Promise.resolve(),
  });
  return {
    ...(inProject && { inProject: true as const }),
    tools,
    wholeTurnLimit: tools.wholeTurnLimit,
    facts: { noSecrets, ambient },
    toolsOnPorts: {
      claudeSetupNeedsMain: createClaudeSetupCheck({
        resolveCwd: () => Promise.resolve(dataRoot),
        environment: { HOME: claudeHome(dataRoot) },
        readPreferences: () => Promise.resolve(DEFAULT_PREFERENCES),
        capabilities: { trialClaudePicks: () => Promise.resolve([]) },
        appChecksOwnPlugins: () => true,
        onError: (error) => {
          throw error;
        },
        limitMs: 50_000,
      }),
      canLimitWholeTurn: tools.canLimitWholeTurn,
      appServesCoworkCopilot: () => true,
      copilotTurn: () => Promise.resolve({ kind: 'available' }),
    },
  };
}
type CoworkDaemonInput = Parameters<
  NonNullable<NonNullable<Parameters<typeof withHostSendHarness>[1]>['cowork']>
>[0];

function connectApp(
  host: Harness,
  owner: Owner,
  payers: unknown[],
  inProject: boolean,
): void {
  jest.spyOn(paths, 'getDataDir').mockReturnValue(host.dataRoot);
  jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
  jest.spyOn(chatSession, 'openDaemonChatSession').mockResolvedValue({
    runtime: { agentCustody: 'desktop' },
    manifest: { has: () => true, schemaRevisions: host.schemaRevisions },
    query: host.asDesktop,
    instruction: (name: string, params: unknown) =>
      host.call(name, params, true),
  } as never);
  const { createElectronDaemonRouteSessions: open } = connection;
  jest
    .spyOn(connection, 'createElectronDaemonRouteSessions')
    .mockImplementation((options) =>
      options.clientInstanceId === 'electron-main:agent-secrets'
        ? ({
            run: (_operation: string, call: SecretCall) =>
              call(
                {
                  manifest: {
                    schemaRevisions: new Map([
                      [
                        'core.agent.secretGuard.sync',
                        CORE_AGENT_SECRET_GUARD_SCHEDULES_REVISION,
                      ],
                    ]),
                  },
                  instruction: (_name, snapshot) => {
                    secretGuard?.sync(snapshot, 'app');
                    return Promise.resolve({});
                  },
                },
                {},
              ),
          } as never)
        : open(options),
    );
  jest.spyOn(reads, 'readSessionChatScope').mockImplementation(async () => {
    const snapshot = await host.asDesktop('core.chat.snapshot.get', {
      scope: { workspaceId: projectId, worktreeId },
    });
    return { tabsFile: daemonChatSnapshot(snapshot as never).tabsFile };
  });
  jest
    .spyOn(capabilities, 'capabilitiesForDaemonTurn')
    .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
  jest.spyOn(environmentStore, 'readEnvironmentConfig').mockResolvedValue({
    data: createDefaultEnvironmentConfig('2026-01-01T00:00:00Z'),
    encryptionAvailable: true,
  });
  jest
    .spyOn(plugins, 'resolveEffectiveChatPluginSelections')
    .mockResolvedValue({ collectionIds: [], skillRefs: [], pluginRefs: [] });
  jest
    .spyOn(signedOut, 'isNoBillingSourceRefusalCached')
    .mockReturnValue(false);
  jest
    .spyOn(daemonOwner, 'unservedTurnBilling')
    .mockImplementation((_agent, send) => {
      payers.push(send.workOwner);
      return Promise.resolve(undefined);
    });
  jest
    .spyOn(billing, 'resolveSendBillingRefusal')
    .mockImplementation(({ credentialScope }) => {
      payers.push(credentialScope.workOwner);
      return Promise.resolve(null);
    });
  jest
    .spyOn(approvalSources, 'resolvePersistedApprovalMode')
    .mockResolvedValue('ask');
  jest.spyOn(sessions, 'sendStopsBackgroundWork').mockResolvedValue(false);
  jest
    .spyOn(paths, 'getUnconfirmedAgentSendsFilePath')
    .mockReturnValue(join(host.dataRoot, 'unconfirmed-agent-sends.json'));
  jest.spyOn(policy, 'isModelBlockedByStoredPolicy').mockResolvedValue(false);
  jest.spyOn(owners, 'prepareSessionWorkOwner').mockImplementation((run) => ({
    owner: Promise.resolve(
      run.executionContext === contextOf(owner) ? owner : undefined,
    ),
    commit: (): boolean => true,
  }));
  jest
    .spyOn(chats, 'assertWorktreeChatSendNotSplitLocked')
    .mockReturnValue(SCOPE);
  jest
    .spyOn(approvals, 'resolvePersistedApprovalMode')
    .mockResolvedValue('ask');
  jest.spyOn(registry, 'clearUsageLimitedChat').mockResolvedValue(undefined);
  jest
    .spyOn(senders, 'withAgentSenderAuthority')
    .mockImplementation((message, send) =>
      runAsVerifiedAgentSend(message, send),
    );
  jest.spyOn(senders, 'revalidateAgentSenderRequest').mockResolvedValue();
  jest.spyOn(schedules, 'isProvenNow').mockResolvedValue(inProject);
  jest.spyOn(facts, 'readChatAuthorizationFacts').mockResolvedValue({
    executionContext: contextOf(owner),
  });
  jest.spyOn(workers, 'findWorkerRoot').mockResolvedValue({
    id: inProject ? 'root-a' : COWORK_WORKSPACE_FILE_ROOT_ID,
  } as never);
  jest.spyOn(worktrees, 'resolveWorktreeCwd').mockReturnValue(host.worktree);
  jest
    .spyOn(authority, 'resolveCommittedChatApprovalMode')
    .mockResolvedValue('ask');
  jest.spyOn(titles, 'scheduleDaemonChatTitle').mockReturnValue(undefined);
  serveAgentSends(() =>
    Promise.resolve({
      runtime: { agentCustody: 'desktop' },
      manifest: { schemaRevisions: host.schemaRevisions },
      instruction: (name: string, params: unknown) =>
        host.call(name, params, true),
    } as never),
  );
  automationRuns.setDaemonAutomationRunSend((sent) =>
    host.automation(sent.request, {
      checksChat: true,
      savedApprovalMode: 'ask',
      executionContext: sent.run.executionContext,
      beforeCommit: sent.beforeCommit,
      watch: sent.watch,
    }),
  );
}
type SecretCall = (
  session: {
    readonly manifest: { readonly schemaRevisions: Map<string, number> };
    readonly instruction: (
      name: string,
      snapshot: AgentSecretGuardSnapshot,
    ) => Promise<unknown>;
  },
  options: object,
) => Promise<unknown>;

async function saveSecret({ dataRoot }: Harness): Promise<void> {
  const secrets = agentSecretsDirUnder(dataRoot);
  const store = new ChatSecretStore({
    dataRoot: (): string => dataRoot,
    filePath: (): string => join(secrets, 'chat-secrets.json'),
    auditFilePath: (): string => join(secrets, 'audit.jsonl'),
    encryption: {
      available: (): boolean => true,
      encrypt: (text): Buffer => Buffer.from(text),
      decrypt: (ciphertext): string => ciphertext.toString(),
    },
  });
  setChatSecretStoreForTests(store);
  await store.put(HOST_SEND_CHAT, { STRIPE_SECRET_KEY: SAVED });
  startChatSecretGuardFeed();
  await expect(daemonHidesSavedSecrets(SCOPE)).resolves.toBe(true);
  await expect(
    automationRuns.savedSecretsKeepInMain(HOST_SEND_CHAT),
  ).resolves.toBe('secrets_present');
}

const NOTE = { chatTitle: 'Morning report', projectLabel: 'Reports' };
const WORKFLOW = { kind: 'pipeline', automationId: 'schedule-1' } as const;
const OTHER_AGENT = {
  kind: 'project',
  projectType: 'code',
  projectId: 'sender-project',
  taskId: 'sender-task',
  chatId: 'sender-chat',
} as const;

async function sendAsPerson(host: Harness): Promise<Taken> {
  const picked = await withStoredSendSettings<
    ChatSendMessageRequest & ChatSendRouteFacts
  >({
    ...HOST_SEND_CHAT,
    userMessageId: TYPED_ID,
    text: TEXT,
    initiationSource: 'user',
    providerType: 'copilot',
    executionHarness: 'copilot',
    model: MODELS.copilot,
    approvalMode: 'ask',
    deferredToolsAllowed: true,
  });
  if (picked[PICKED_ROUTE] !== 'daemon') return 'the app';
  await assertDaemonCanRun(picked);
  await host.route(picked, { caller: WINDOW_CALLER });
  return 'core-daemon';
}

async function sendAsAgent(
  owner: Owner,
  way: 'a workflow' | 'another agent',
  bots: readonly BotId[],
): Promise<Taken> {
  const proven = {
    version: 1,
    capturedAt: '2026-12-28T09:00:00.000Z',
    acceptedInputId: MESSAGE_ID,
    owner,
    botModeOrigins: bots,
  } as const;
  const inApp = jest
    .spyOn(chats, 'sendWorktreeChatMessage')
    .mockResolvedValue({ ok: true, chatId: HOST_SEND_CHAT.chatId });
  const request: ChatCommandRequest = {
    schemaVersion: 1,
    commandId: 'send-1',
    ...SCOPE,
    command: {
      type: 'chat.send_message',
      chatId: HOST_SEND_CHAT.chatId,
      userMessageId: MESSAGE_ID,
      text: TEXT,
      hiddenContext: { kind: 'agent-sender-context', text: 'Sent by a Bot.' },
      ...(way === 'a workflow'
        ? {
            agentSent: { ...NOTE, sender: WORKFLOW },
            agentSenderProvenance: { ...proven, sender: WORKFLOW },
            automationDispatch: {
              version: 1,
              automationName: 'Morning report',
              presentation: 'background',
              executionContext: contextOf(owner),
            },
          }
        : {
            agentSent: { ...NOTE, sender: OTHER_AGENT },
            agentSenderProvenance: { ...proven, sender: OTHER_AGENT },
          }),
    },
  };
  const { outcome, reason } = await sendAgentChatOnDaemonRows(request);
  if (outcome !== 'applied') throw new Error(reason ?? outcome);
  return inApp.mock.calls.length > 0 ? 'the app' : 'core-daemon';
}

async function withSchedule(
  {
    agent,
    owner,
    way = 'a timer',
    mode = 'autopilot',
    savesSecret = false,
    inProject = false,
  }: Schedule,
  run: (ran: Ran) => Promise<void>,
): Promise<void> {
  const checks: BotCheck[] = [];
  const modesRead: Ran['modesRead'] = [];
  const payers: unknown[] = [];
  const bots = botGate(owner, mode, modesRead);
  if (inProject) registerWorkspaceTypes(new Map([[projectId, 'single-repo']]));
  let tools: DaemonProjectTurnTools | undefined;
  await withHostSendHarness(
    async (host) => {
      if (!tools) throw new Error('Expected the tools of the turn.');
      connectApp(host, owner, payers, inProject);
      await host.patchTab({
        providerType: agent,
        executionHarness: agent,
        model: MODELS[agent],
        approvalMode: 'ask',
        deferredToolsAllowed: true,
        executionContext: contextOf(owner),
      });
      if (savesSecret) await saveSecret(host);
      if (agent === 'claude') await installUnreadablePlugin(host);
      const activity = madeSchedule(owner, inProject);
      const record = scheduleRunBotRecord(activity);
      const request = {
        ...HOST_SEND_CHAT,
        userMessageId: MESSAGE_ID,
        text: TEXT,
        initiationSource: 'automation',
        ...record,
        nativeAutomationRunInputId: MESSAGE_ID,
        nativeAutomationScheduleId: activity.id,
        automationName: activity.name,
        preserveActiveTab: true,
        inputMode: 'typed',
        providerType: agent,
        executionHarness: agent,
        model: MODELS[agent],
        approvalMode: 'ask',
        deferredToolsAllowed: true,
        planMode: false,
      } satisfies ChatSendMessageRequest & {
        readonly nativeAutomationScheduleId: string;
      };
      await run({
        host,
        tools,
        checks,
        modesRead,
        payers,
        send: async () => {
          if (way === 'a person') return sendAsPerson(host);
          if (way !== 'a timer')
            return sendAsAgent(owner, way, inProject ? [] : [BOT]);
          const sent = await sendAutomationInCoreDaemon(
            request,
            { executionContext: contextOf(owner) },
            {
              pluginsInUse: undefined,
              changesChatSettings: false,
              authorStarterRecorded: record.botModeOrigins !== undefined,
            },
          );
          return sent ? 'core-daemon' : 'the app';
        },
      });
    },
    {
      mainHosted: true,
      cowork: (input) => {
        const daemon = coworkDaemon(
          input,
          (request) => {
            checks.push(request);
            return request.action === 'owner.bots.turnHarnessCheck'
              ? checkHarnessForDaemonTurn(request, bots)
              : checkToolForDaemonTurn(request, bots);
          },
          inProject,
        );
        ({ tools } = daemon);
        return daemon;
      },
    },
  );
}

const command = (): Parameters<DaemonProjectTurnTools['check']> => [
  {
    scope: {
      workspaceId: projectId,
      worktreeId,
      chatId: HOST_SEND_CHAT.chatId,
    },
    messageId: MESSAGE_ID,
    approvalMode: 'ask',
  },
  {
    toolName: 'Bash',
    toolInput: { command: 'rm report.md' },
    toolUseId: 'call-1',
  },
];

const limitsWholeTurn = (agent: WorkerAgentHarness): boolean =>
  agent === 'codex' || agent === 'antigravity';

export function registerCoworkBotScheduleSuite(): void {
  describe('CAN-9909: a schedule a Bot made for a Cowork chat', () => {
    beforeAll(() => withHostSendHarness(() => Promise.resolve()), 180_000);

    beforeEach(() => {
      registerWorkspaceTypes(new Map([[projectId, 'cowork']]));
      initAntigravityModels([
        {
          id: GOOGLE,
          rawModelId: 'gemini-4-neon',
          label: 'Gemini',
          supportedThinkingLevels: [],
        },
      ]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      automationRuns.setDaemonAutomationRunSend(undefined);
      serveAgentSends(undefined);
      resetAgentChatHostedSendsForTests();
      resetUnconfirmedAgentSendsForTests();
      setChatSecretStoreForTests(null);
      secretGuard = undefined;
      resetWorkspaceRegistry();
      initAntigravityModels([]);
    });

    it.each(
      AGENTS.flatMap((agent) =>
        OWNERS.flatMap(([whose, owner]) =>
          WAYS.flatMap((way) =>
            [false, true].map((savesSecret) => ({
              agent,
              whose,
              owner,
              way,
              savesSecret,
            })),
          ),
        ),
      ),
    )(
      'sent by $way on $agent for $whose, runs in core-daemon with the limits, owner and payer of that Bot and no saved secret (one is saved: $savesSecret)',
      async (schedule) => {
        const { agent, owner } = schedule;
        await withSchedule(schedule, async (ran) => {
          const { host, tools, checks, modesRead, payers } = ran;
          await expect(ran.send()).resolves.toBe('core-daemon');
          const { providerId, model, launch } = await boundTurn(
            host.binds,
            MESSAGE_ID,
          );
          expect({ providerId, model }).toEqual({
            providerId: agent,
            model: MODELS[agent],
          });
          expect(launch).toMatchObject({ executionContext: contextOf(owner) });
          expect(host.boundWithoutSecrets).toEqual([MESSAGE_ID]);
          expect(await host.message(MESSAGE_ID)).toMatchObject({
            botModeOrigins: [BOT],
          });
          await expect(host.starter(MESSAGE_ID)).resolves.toBe('bot');
          expect(
            JSON.stringify(host.binds.map(([params]) => params)),
          ).not.toContain(SAVED);
          expect(new Set(payers.filter(Boolean))).toEqual(new Set([owner]));
          const ofTheBot = { kind: 'set', origins: [BOT] };
          if (limitsWholeTurn(agent))
            expect(checks).toMatchObject([
              { harness: agent, turn: ofTheBot, approvalMode: 'ask' },
            ]);
          else {
            expect(checks).toEqual([]);
            await expect(tools.check(...command())).resolves.toBeNull();
            expect(checks).toMatchObject([
              { toolName: 'Bash', turn: ofTheBot, approvalMode: 'ask' },
            ]);
          }
          expect(modesRead[0]).toEqual([BOT, owner]);
          host.finish(MESSAGE_ID);
          await host.settled();
        });
      },
      60_000,
    );

    it.each(
      (['claude', 'codex'] as const).flatMap((agent) =>
        OWNERS.flatMap(([whose, owner]) =>
          WAYS.map((way) => ({ agent, whose, owner, way })),
        ),
      ),
    )(
      'sent by $way on $agent, keeps $whose on Read-only to reading',
      async (schedule) => {
        const { agent } = schedule;
        await withSchedule({ ...schedule, mode: 'read-only' }, async (ran) => {
          const { host, tools } = ran;
          const limited: unknown = expect.stringContaining(
            'limited to Read-only',
          );
          if (limitsWholeTurn(agent)) {
            await ran.send().catch(() => undefined);
            expect(host.binds).toEqual([]);
            expect((await host.stored()).all).toEqual(limited);
            return;
          }
          await expect(ran.send()).resolves.toBe('core-daemon');
          await boundTurn(host.binds, MESSAGE_ID);
          await expect(tools.check(...command())).resolves.toEqual(limited);
          host.finish(MESSAGE_ID);
          await host.settled();
        });
      },
      60_000,
    );

    it.each(['cursor', 'copilot'] as const)(
      'lets a message of another agent start on %s too while a secret is saved, and gives it none',
      async (agent) => {
        await withSchedule(
          { agent, owner: PERSONAL, way: 'another agent', savesSecret: true },
          async ({ host, send }) => {
            await expect(send()).resolves.toBe('core-daemon');
            await boundTurn(host.binds, MESSAGE_ID);
            expect(host.boundWithoutSecrets).toEqual([MESSAGE_ID]);
            await expect(host.starter(MESSAGE_ID)).resolves.toBe('bot');
            host.finish(MESSAGE_ID);
            await host.settled();
          },
        );
      },
      60_000,
    );

    it.each(
      ([false, true] as const).flatMap((inProject) =>
        (['a person', 'a timer', 'a workflow', 'another agent'] as const).map(
          (way) => ({ way, inProject, chat: inProject ? 'project' : 'Cowork' }),
        ),
      ),
    )(
      'sent by $way to a Copilot $chat chat that holds a secret, runs in core-daemon, which hides the value and never passes it on',
      async ({ way, inProject }) => {
        const messageId = way === 'a person' ? TYPED_ID : MESSAGE_ID;
        await withSchedule(
          {
            agent: 'copilot',
            owner: PERSONAL,
            way,
            inProject,
            savesSecret: true,
          },
          async ({ host, send }) => {
            await expect(send()).resolves.toBe('core-daemon');
            await expect(
              boundTurn(host.binds, messageId),
            ).resolves.toMatchObject({
              providerId: 'copilot',
              model: MODELS.copilot,
            });
            if (!secretGuard) throw new Error('Expected the values to hide.');
            const shown = hideInTurnEvents(
              { guard: secretGuard, app: {} as never },
              HOST_SEND_CHAT,
              host.worktree,
            ).next({
              type: 'assistant',
              provider: 'copilot',
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: `The key is ${SAVED}.` }],
              },
            });
            expect(JSON.stringify(shown)).toContain('The key is');
            for (const seen of [
              shown,
              host.binds.map(([params]) => params),
              await host.stored(),
            ])
              expect(JSON.stringify(seen)).not.toContain(SAVED);
            const personMayGiveOne =
              way === 'a person' || (inProject && way === 'another agent');
            expect(host.boundWithoutSecrets).toEqual(
              personMayGiveOne ? [] : [messageId],
            );
            host.finish(messageId);
            await host.settled();
          },
        );
      },
      60_000,
    );
  });
}
