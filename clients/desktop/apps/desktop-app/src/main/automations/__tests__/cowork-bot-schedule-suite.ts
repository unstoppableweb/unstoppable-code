import { unsentPromptErrorId } from '@canopy/agent-transcript/lib/turn-boundary';
import { CanopyClientError } from '@canopy/core-client';
import { CANOPY_OVERLOAD_MESSAGE } from '@canopy/protocol/canopy-core';
import { narrowApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@canopy/execution-engine/types/approvals';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ChatCommandRequest,
  ChatSendMessageRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import { agentSecretsDirUnder } from '@canopy/core-runtime/node/agent/secrets';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain/defaults';
import {
  initAntigravityModels,
  initClaudeModels,
} from '@canopy/execution-engine/model-catalog';
import type { PipelinePreferenceLocator } from '@canopy/execution-engine/types/pipeline';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import {
  CORE_AGENT_SECRET_GUARD_SCHEDULES_REVISION,
  type AgentSecretGuardSnapshot,
  type WorkerAgentHarness,
  type WorkerAgentTurnCapabilities,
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
import {
  createDaemonScheduleTurnReader,
  createDaemonTurnStarterReader,
} from '../../../../../core-daemon/src/chat-turn-starter';
import { createDaemonTurnCapabilities } from '../../../../../core-daemon/src/agent-turn-capabilities';
import { createDaemonTurnMcpLeases } from '../../../../../core-daemon/src/agent-turn-mcp-leases';
import { createDaemonChatPluginBundle } from '../../../../../core-daemon/src/chat-plugins';
import { createCodexTurnBuilder } from '../../../../../core-daemon/src/codex-compat-build';
import {
  createClaudeLeftOutNotices,
  createClaudeLeftOutNoticeSaver,
  SCHEDULE_RAN_WITHOUT_SERVERS,
} from '../../../../../core-daemon/src/claude-left-out-notices';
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
import { holdStatedDaemonTurn } from '../../approvals/stated-daemon-turns';
import * as signedOut from '../../agents/no-billing-source-refusal';
import * as owners from '../../agents/work-owner';
import {
  DEFAULT_BOT_MODE_GATE_DEPS,
  type BotModeGateDeps,
} from '../../app-advisor/bot-mode-gate';
import {
  boundTurn,
  HOST_SEND_CHAT,
  request as hostRequest,
  WINDOW_CALLER,
  withHostSendHarness,
  type Harness,
  type HarnessCowork,
} from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import {
  PICKED_ROUTE,
  SENT_UNATTENDED,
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
import * as logging from '../../lib/main-process-logging';
import * as sessions from '../../lib/turn-session-reuse';
import * as approvals from '../../lib/approval-mode-resolution';
import * as policy from '../../lib/model-policy-state';
import * as paths from '../../lib/paths';
import * as worktrees from '../../lib/resolve-worktree';
import * as billing from '../../lib/send-billing-refusal';
import * as registry from '../../lib/usage-limited-chats-registry';
import * as storedSettings from '../../lib/stored-send-settings';
import { UNRUN_MESSAGE } from '../../lib/unrun-message-refusal';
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
import * as automationChatSend from '../automation-chat-send';
import { sendAutomationInCoreDaemon } from '../automation-chat-send';
import { scheduleRunBotRecord } from '../automation-send';
import { isScheduleLimitedToAsk } from '../bot-schedule-access';
import { nativeGrantContentHash as contentHash } from '../chat-automation-native-grant';
import { notePersonCreated } from '../schedule-person-author';
import * as automationStore from '../../lib/daemon-automation-store-route';
import * as automationService from '../service';
import { contextOf, PERSONAL, RUN_ORG } from './linked-project-owners';
import {
  failScheduleRun,
  pauseScheduleRun,
  type RetriedPart,
} from './paused-schedule-run';
import { startSchedule, type Maker, type Starter } from './schedule-start';
import * as secretBindings from '../../execution-secrets/bindings';
import { noteTurnContinuesRun } from '../../pipelines/browser-step-remote-runs';
import * as daemonRoutes from '../../pipelines/daemon-pipeline-route-context';
import {
  runLiveSendStep,
  type SendStep,
} from '../../pipelines/live-send-steps';
import * as daemonPipelines from '../../pipelines/daemon-pipeline-route';
import { expectDaemonPipelineHostSteps } from '../../pipelines/daemon-pipeline-owner';
import {
  rerunPipelineExecutionFromMain,
  retryMatrixJobFromMain,
  retryPipelineExecutionFromMain,
} from '../../pipelines/pipeline-handlers';
import { PipelineOwnerChildren } from '../../pipelines/pipeline-owner-children';
import * as localMetadata from '../../pipelines/pipeline-local-metadata-store';
import * as personApproval from '../../pipelines/pipeline-person-approval';
import * as resumes from '../../pipelines/pipeline-resume-service';
import {
  noteBotsBehindRun,
  noteWorkflowWriter,
} from '../../pipelines/run-bots';
import { resumePipelineExecutionFromMain } from '../../pipelines/pipeline-resume-service';
import * as workerHost from '../../pipelines/pipeline-worker-host';
import { startPipelineTransientRetries } from '../../pipelines/transient-retry-startup';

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
  readonly savesSecret?: boolean | 'in another chat';
  readonly inProject?: boolean;
  readonly chatMode?: ApprovalMode;
  readonly named?: ApprovalMode;
  readonly appAnswers?: true;
  readonly appTakesOver?: true;
  readonly unknownStarter?: true;
  readonly unreadable?: 'direct' | 'service';
  readonly timerMaker?: 'a person' | 'nobody on record';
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
  chatMode: ApprovalMode,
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
    readChatAccessMode: () => Promise.resolve(chatMode),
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

const overloaded = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'resource_exhausted',
    message: CANOPY_OVERLOAD_MESSAGE,
    retry: { kind: 'same_request', delayMs: 1 },
  });
const service = {
  busyOnceFor: undefined as string | undefined,
  readsBusy: false as boolean | number,
  asked: [] as { readonly name: string; readonly params: string }[],
};

function connectApp(
  host: Harness,
  owner: Owner,
  payers: unknown[],
  inProject: boolean,
): void {
  jest.spyOn(paths, 'getDataDir').mockReturnValue(host.dataRoot);
  jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
  const instruction = (name: string, params: unknown): Promise<unknown> => {
    service.asked.push({ name, params: JSON.stringify(params) });
    if (service.busyOnceFor === name) {
      service.busyOnceFor = undefined;
      return Promise.reject(overloaded());
    }
    return host.call(name, params, true);
  };
  jest.spyOn(chatSession, 'openDaemonChatSession').mockResolvedValue({
    runtime: { agentCustody: 'desktop' },
    manifest: { has: () => true, schemaRevisions: host.schemaRevisions },
    query: host.asDesktop,
    instruction,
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
      instruction,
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

async function saveSecret(
  { dataRoot }: Harness,
  chatId: string,
): Promise<void> {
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
  await store.put({ ...SCOPE, chatId }, { STRIPE_SECRET_KEY: SAVED });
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
  const picked = await storedSettings.withStoredSendSettings<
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
  await storedSettings.assertDaemonCanRun(picked);
  await host.route(picked, { caller: WINDOW_CALLER });
  return 'core-daemon';
}

async function sendAsAgent(
  owner: Owner,
  way: 'a workflow' | 'another agent',
  bots: readonly BotId[] | undefined,
  sentBy: 'the workflow' | 'the agent who scheduled it' = 'the workflow',
  messageId = MESSAGE_ID,
  turnOverride?: ChatSendMessageRequest['turnOverride'],
  step?: SendStep & { readonly pipelineId: string },
  appAnswers = false,
): Promise<Taken> {
  const sender = { ...WORKFLOW, ...step };
  const proven = {
    version: 1,
    capturedAt: '2026-12-28T09:00:00.000Z',
    acceptedInputId: messageId,
    owner,
    ...(bots && { botModeOrigins: bots }),
  } as const;
  const inApp = jest.spyOn(chats, 'sendWorktreeChatMessage');
  if (!appAnswers)
    inApp.mockResolvedValue({ ok: true, chatId: HOST_SEND_CHAT.chatId });
  const request: ChatCommandRequest = {
    schemaVersion: 1,
    commandId: 'send-1',
    ...SCOPE,
    command: {
      type: 'chat.send_message',
      chatId: HOST_SEND_CHAT.chatId,
      userMessageId: messageId,
      text: TEXT,
      ...(turnOverride && { turnOverride }),
      hiddenContext: { kind: 'agent-sender-context', text: 'Sent by a Bot.' },
      ...(way === 'a workflow' && sentBy === 'the workflow'
        ? {
            agentSent: { ...NOTE, sender },
            agentSenderProvenance: { ...proven, sender },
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
            ...(way === 'a workflow' && {
              automationDispatch: {
                version: 1,
                automationName: 'Morning report',
                scheduleId: WORKFLOW.automationId,
                presentation: 'background',
                executionContext: contextOf(owner),
              },
            }),
          }),
    },
  };
  const { outcome, reason } = await sendAgentChatOnDaemonRows(request);
  if (outcome !== 'applied') throw new Error(reason ?? outcome);
  return inApp.mock.calls.length > 0 ? 'the app' : 'core-daemon';
}

const parsedBots = (origins: unknown): readonly BotId[] | undefined =>
  Array.isArray(origins) ? (origins as BotId[]) : undefined;

async function savedModeOf(host: Harness): Promise<ApprovalMode> {
  const { tabsFile } = await host.repository.getState(SCOPE, { chatIds: [] });
  const tab = tabsFile.tabs.find(({ id }) => id === HOST_SEND_CHAT.chatId);
  return tab?.approvalMode ?? 'ask';
}

function readsSavedMode(host: Harness): void {
  for (const source of [approvalSources, approvals])
    jest
      .spyOn(source, 'resolvePersistedApprovalMode')
      .mockImplementation((_project, _worktree, saved) =>
        Promise.resolve(saved ?? 'ask'),
      );
  jest
    .spyOn(authority, 'resolveCommittedChatApprovalMode')
    .mockImplementation(() => savedModeOf(host));
  automationRuns.setDaemonAutomationRunSend((sent) =>
    host.automation(sent.request, {
      checksChat: true,
      savedApprovalMode: sent.savedApprovalMode,
      unnamedTakesSavedMode: sent.unnamedTakesSavedMode,
      executionContext: sent.run.executionContext,
      beforeCommit: sent.beforeCommit,
      watch: sent.watch,
    }),
  );
}

async function saveSchedule(
  maker: object | 'the record of a person' | 'deleted',
  owner: Owner = PERSONAL,
): Promise<ScheduledActivity | undefined> {
  const { agentAuthor: _agent, ...plain } = madeSchedule(owner, true);
  void _agent;
  const schedule: ScheduledActivity = {
    ...plain,
    action: { ...plain.action, purpose: undefined } as never,
    ...(typeof maker === 'object' && maker),
  };
  if (maker === 'the record of a person')
    notePersonCreated(schedule, { personEditor: true });
  jest.spyOn(automationStore, 'readAutomationState').mockResolvedValue({
    state: {
      version: 1,
      updatedAt: '2026-12-28T09:00:00.000Z',
      activities:
        maker === 'deleted' ? [] : [JSON.parse(JSON.stringify(schedule))],
      recentRuns: [],
    },
    revision: 'saved',
  } as never);
  const automations = new automationService.AutomationsService();
  jest
    .spyOn(automationService, 'getAutomationsService')
    .mockReturnValue(automations);
  const file = await automations['readFileFromDisk']();
  jest
    .spyOn(
      automations as unknown as {
        ensureFile: () => Promise<typeof file>;
      },
      'ensureFile',
    )
    .mockImplementation(() => {
      const busy = service.readsBusy;
      if (typeof busy === 'number') service.readsBusy = busy > 1 && busy - 1;
      return busy === true || busy === 1
        ? Promise.reject(overloaded())
        : Promise.resolve(file);
    });
  return file.activities[0];
}

async function withSchedule(
  {
    agent,
    owner,
    way = 'a timer',
    mode = 'autopilot',
    savesSecret = false,
    inProject = false,
    chatMode = 'ask',
    named = 'ask',
    appAnswers,
    appTakesOver,
    unknownStarter,
    unreadable,
    timerMaker,
  }: Schedule,
  run: (ran: Ran) => Promise<void>,
): Promise<void> {
  const checks: BotCheck[] = [];
  const modesRead: Ran['modesRead'] = [];
  const payers: unknown[] = [];
  const bots = botGate(owner, mode, modesRead, chatMode);
  const inApp = botGate(owner, mode, [], chatMode);
  jest
    .spyOn(DEFAULT_BOT_MODE_GATE_DEPS, 'isEnabled')
    .mockImplementation(inApp.isEnabled);
  jest
    .spyOn(DEFAULT_BOT_MODE_GATE_DEPS, 'resolveActingBot')
    .mockImplementation(inApp.resolveActingBot);
  jest
    .spyOn(DEFAULT_BOT_MODE_GATE_DEPS, 'readContext')
    .mockImplementation(inApp.readContext);
  jest
    .spyOn(DEFAULT_BOT_MODE_GATE_DEPS, 'readMode')
    .mockImplementation(inApp.readMode);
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
        approvalMode: chatMode,
        deferredToolsAllowed: true,
        executionContext: contextOf(owner),
      });
      if (chatMode !== 'ask') readsSavedMode(host);
      if (savesSecret)
        await saveSecret(
          host,
          savesSecret === true ? HOST_SEND_CHAT.chatId : 'another-chat',
        );
      if (agent === 'claude') await installUnreadablePlugin(host);
      if (appAnswers && inProject && way === 'a workflow' && !unknownStarter)
        await saveSchedule('the record of a person', owner);
      const activity = madeSchedule(owner, inProject);
      if (timerMaker) {
        delete activity.agentAuthor;
        if (timerMaker === 'a person')
          notePersonCreated(activity, { personEditor: true });
      }
      const record: Pick<ChatSendMessageRequest, 'botModeOrigins'> =
        unknownStarter
          ? {}
          : scheduleRunBotRecord(
              activity,
              unreadable ? { botModeOrigins: 'floor' } : undefined,
            );
      if (timerMaker)
        expect(record.botModeOrigins).toEqual(
          timerMaker === 'a person' ? [] : undefined,
        );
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
        approvalMode: timerMaker ? undefined : named,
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
            return sendAsAgent(
              owner,
              way,
              unknownStarter ? undefined : inProject ? [] : [BOT],
              'the workflow',
              MESSAGE_ID,
              undefined,
              undefined,
              appAnswers,
            );
          const sent = await sendAutomationInCoreDaemon(
            request,
            { executionContext: contextOf(owner) },
            {
              pluginsInUse: undefined,
              changesChatSettings: false,
              authorStarterRecorded: record.botModeOrigins !== undefined,
              ...(unreadable === 'service' && {
                asks: await isScheduleLimitedToAsk(
                  activity,
                  record.botModeOrigins,
                ),
              }),
            },
          );
          if (!sent && appTakesOver)
            await chats.sendWorktreeChatMessage(request, {
              sender: 'schedule',
              executionContext: contextOf(owner),
            });
          return sent ? 'core-daemon' : 'the app';
        },
      });
    },
    {
      mainHosted: true,
      ...(timerMaker && { savesRunEnds: true as const }),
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
        if (!timerMaker) return daemon;
        return {
          ...daemon,
          toolsOnPorts: {
            ...daemon.toolsOnPorts,
            paysOnlyInApp: (): Promise<boolean> => Promise.resolve(false),
            capabilities: (): Promise<WorkerAgentTurnCapabilities> =>
              Promise.resolve({ plugins: [], skills: [], unprepared: [] }),
          },
        };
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

function nth<T>(items: readonly T[], at: number): T {
  const item = items[at % items.length];
  if (item === undefined) throw new Error('An empty list has no rows.');
  return item;
}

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
        OWNERS.map(([whose, owner], at) => ({
          agent,
          whose,
          owner,
          way: nth(WAYS, at),
          savesSecret: agent !== 'claude' || at === 0,
        })),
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
        OWNERS.map(([whose, owner], at) => ({
          agent,
          whose,
          owner,
          way: nth(WAYS, at),
        })),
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

    it.each([
      ['codex', 'ask', 'direct', 'refuses'],
      ['codex', 'full-access', 'direct', 'runs'],
      ['codex', 'full-access', 'service', 'refuses'],
      ['claude', 'ask', 'direct', 'runs'],
    ] as const)(
      'a project timer with an unreadable list on %s in %s (%s) %s',
      async (agent, chatMode, unreadable, outcome) => {
        const timer = { agent, chatMode, named: chatMode, unreadable };
        const sent = jest.spyOn(
          automationRuns,
          'sendAutomationRunThroughDaemon',
        );
        await withSchedule(
          { ...timer, owner: PERSONAL, inProject: true },
          async ({ host, send, tools, checks }) => {
            const refused = outcome === 'refuses';
            if (refused) {
              await expect(
                send().finally(() => host.finish(MESSAGE_ID)),
              ).rejects.toThrow();
              const note = await host.message(unsentPromptErrorId(MESSAGE_ID));
              expect(note?.role).toBe('system');
              expect(note?.blocks).toEqual([
                {
                  type: 'text',
                  text: expect.stringContaining(
                    "The Bots that started this work couldn't be read, so this model can't run it. Nothing ran.",
                  ) as unknown,
                },
              ]);
            } else {
              await expect(send()).resolves.toBe('core-daemon');
              const turn = await boundTurn(host.binds, MESSAGE_ID);
              expect(turn.launch?.approval.mode).toBe(chatMode);
              if (agent === 'claude') {
                const [scope] = command();
                await expect(
                  tools.check(scope, {
                    toolName: 'Read',
                    toolInput: { file_path: 'report.md' },
                    toolUseId: 'read',
                  }),
                ).resolves.toBeNull();
                await expect(tools.check(...command())).resolves.toContain(
                  'only reads are allowed now',
                );
              }
              host.finish(MESSAGE_ID);
            }
            await host.settled();
            expect(sent).toHaveBeenCalledTimes(1);
            expect(host.binds).toHaveLength(refused ? 0 : 1);
            expect(host.consumed).toEqual(refused ? [] : [MESSAGE_ID]);
            expect((await host.message(MESSAGE_ID))?.botModeOrigins).toBe(
              'floor',
            );
            if (agent === 'codex') {
              const approvalMode = refused ? 'ask' : chatMode;
              expect(checks).toMatchObject([
                { harness: agent, turn: { kind: 'floor' }, approvalMode },
              ]);
            }
          },
        );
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
      (['a person', 'a timer', 'a workflow', 'another agent'] as const).map(
        (way, at) => ({
          way,
          inProject: at % 2 === 1,
          chat: at % 2 === 1 ? 'project' : 'Cowork',
        }),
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
            expect(host.boundWithoutSecrets).toEqual(
              way === 'a person' ? [] : [messageId],
            );
            host.finish(messageId);
            await host.settled();
          },
        );
      },
      60_000,
    );
    describe('CAN-3166: in a project chat while a secret is saved', () => {
      const HELD_BACK = ['codex', 'cursor', 'opencode'] as const;
      const runsWithoutSecret = async (
        agent: WorkerAgentHarness,
        { host, send }: Ran,
      ): Promise<void> => {
        await expect(send()).resolves.toBe('core-daemon');
        const { providerId, model } = await boundTurn(host.binds, MESSAGE_ID);
        expect({ providerId, model }).toEqual({
          providerId: agent,
          model: MODELS[agent],
        });
        expect(host.binds).toHaveLength(1);
        expect(host.boundWithoutSecrets).toEqual([MESSAGE_ID]);
        for (const seen of [
          host.binds.map(([params]) => params),
          await host.stored(),
        ])
          expect(JSON.stringify(seen)).not.toContain(SAVED);
        host.finish(MESSAGE_ID);
        await host.settled();
      };

      it.each(
        HELD_BACK.flatMap((agent, turn) =>
          ([true, 'in another chat'] as const).map((savesSecret, at) => ({
            agent,
            whose: savesSecret === true ? 'a person' : 'an organization',
            owner: savesSecret === true ? PERSONAL : RUN_ORG,
            way: nth(WAYS, turn + at),
            savesSecret,
            where: savesSecret === true ? 'in this chat' : savesSecret,
          })),
        ),
      )(
        'a schedule of $whose sent by $way on $agent runs in core-daemon without the secret saved $where',
        async ({ agent, owner, way, savesSecret }) => {
          await withSchedule(
            {
              agent,
              owner,
              way,
              inProject: true,
              savesSecret,
              appAnswers: true,
            },
            (ran) => runsWithoutSecret(agent, ran),
          );
        },
        60_000,
      );

      it.each([
        ['a person', 'immediately'],
        ['a person', 'after waiting'],
        ['nobody on record', 'immediately'],
        ['nobody on record', 'after waiting'],
      ] as const)(
        'a timer set by %s delivers once on Codex %s in the mode of its chat',
        async (timerMaker, when) => {
          await withSchedule(
            {
              agent: 'codex',
              owner: PERSONAL,
              inProject: true,
              savesSecret: true,
              chatMode: 'full-access',
              timerMaker,
              appTakesOver: true,
            },
            async ({ host, send }) => {
              if (when === 'after waiting') {
                await host.route(
                  hostRequest('m-first', { resumesInterruptedTurn: true }),
                  { trusted: { feature: 'usage-resume', initiator: 'local' } },
                );
                await boundTurn(host.binds, 'm-first');
              }
              await expect(send()).resolves.toBe('core-daemon');
              if (when === 'after waiting') {
                expect((await host.stored()).queued).toEqual([MESSAGE_ID]);
                host.finish('m-first');
                await host.settled();
                await host.launchQueued(MESSAGE_ID);
              }
              const turn = await boundTurn(host.binds, MESSAGE_ID);
              host.finish(MESSAGE_ID);
              await host.settled();
              expect(
                host.binds.filter(([run]) => run.turnId === MESSAGE_ID),
              ).toHaveLength(1);
              expect(turn.launch?.approval.mode).toBe('full-access');
              expect(host.boundWithoutSecrets).toContain(MESSAGE_ID);
              const stored = await host.stored();
              expect(JSON.stringify(turn)).not.toContain(SAVED);
              expect(stored.all).not.toContain(SAVED);
              expect(stored.queued).toEqual([]);
            },
          );
        },
        60_000,
      );

      it.each(
        [...HELD_BACK, 'copilot' as const].map((agent, at) => ({
          agent,
          way: nth(WAYS, at),
        })),
      )(
        "an organization's schedule sent by $way on $agent, whose own chat holds the secret, is refused before anything is saved",
        async ({ agent, way }) => {
          await withSchedule(
            {
              agent,
              owner: RUN_ORG,
              way,
              inProject: true,
              savesSecret: true,
              appAnswers: true,
              appTakesOver: true,
            },
            async ({ host, send }) => {
              const before = await host.stored();
              await expect(send()).rejects.toThrow(UNRUN_MESSAGE);
              expect(host.binds).toEqual([]);
              expect(await host.stored()).toEqual(before);
              expect(before.all).not.toContain(TEXT);
            },
          );
        },
        60_000,
      );

      it.each([
        ['a personal', PERSONAL],
        ["an organization's", RUN_ORG],
      ] as const)(
        'core-daemon, handed the schedule of %s Copilot chat with its own secret without the check of the app, starts only a personal one and leaves the message of the other in the chat',
        async (_whose, owner) => {
          await withSchedule(
            { agent: 'copilot', owner, inProject: true, savesSecret: true },
            async ({ host }) => {
              const sent = host.automation(
                {
                  ...HOST_SEND_CHAT,
                  userMessageId: MESSAGE_ID,
                  text: TEXT,
                  initiationSource: 'automation',
                  botModeOrigins: [],
                  providerType: 'copilot',
                  executionHarness: 'copilot',
                  model: MODELS.copilot,
                  approvalMode: 'ask',
                  deferredToolsAllowed: true,
                },
                {
                  savedApprovalMode: 'ask',
                  executionContext: contextOf(owner),
                },
              );
              if (owner === PERSONAL) {
                await expect(sent).resolves.toBeUndefined();
                await boundTurn(host.binds, MESSAGE_ID);
                expect(host.boundWithoutSecrets).toEqual([MESSAGE_ID]);
                host.finish(MESSAGE_ID);
                await host.settled();
                return;
              }
              await expect(sent).rejects.toMatchObject({
                payload: { details: { reason: 'secrets_present' } },
              });
              expect(host.binds).toEqual([]);
              expect((await host.stored()).all).toContain(TEXT);
            },
          );
        },
        60_000,
      );
    });

    describe("CAN-3166: to a project chat with an MCP server that isn't ready", () => {
      const mockPicks = (missing: boolean): void => {
        jest
          .spyOn(daemonOwner, 'coreDaemonLeavesOutPicks')
          .mockResolvedValue(true);
        jest
          .spyOn(daemonOwner, 'withTurnMcpCheck')
          .mockImplementation((check) =>
            check('33333333-3333-4333-8333-333333333333', () => {
              throw new Error('Unexpected lease request.');
            }),
          );
        if (!missing) return;
        jest
          .mocked(capabilities.capabilitiesForDaemonTurn)
          .mockImplementation((...given) =>
            Promise.resolve({
              skills: [],
              plugins: [],
              ...(given[8] === true
                ? {
                    mcpServers: [],
                    unreadyPicks: [
                      {
                        kind: 'mcp-server',
                        name: 'Tracker',
                        reason: 'Not ready.',
                      },
                    ],
                    unprepared: [],
                  }
                : { unprepared: ['Not ready.'] }),
            }),
          );
      };

      it.each(['ask', 'auto', 'full-access'] as const)(
        'runs in the same mode, with the same tool limits and secret checks, as with every item ready, in a chat on %s',
        async (chatMode) => {
          const runs = async (missing: boolean): Promise<object> => {
            let ran: object | undefined;
            await withSchedule(
              {
                agent: 'claude',
                owner: PERSONAL,
                inProject: true,
                chatMode,
                named: chatMode,
                savesSecret: true,
              },
              async ({ host, tools, checks, send }) => {
                mockPicks(missing);
                await expect(send()).resolves.toBe('core-daemon');
                const { launch } = await boundTurn(host.binds, MESSAGE_ID);
                ran = {
                  approval: { ...launch?.approval, admissionId: undefined },
                  mode: launch?.mode,
                  capabilities: launch?.capabilities,
                  instructions: launch?.instructions,
                  starter: await host.starter(MESSAGE_ID),
                  withoutSecrets: [...host.boundWithoutSecrets],
                  refusal: await tools.check(...command()),
                  checks: checks.length,
                };
                host.finish(MESSAGE_ID);
                await host.settled();
              },
            );
            if (!ran) throw new Error('The schedule did not run.');
            return ran;
          };
          const usual = await runs(false);
          expect(usual).toMatchObject({
            approval: { mode: chatMode },
            withoutSecrets: [MESSAGE_ID],
          });
          await expect(runs(true)).resolves.toEqual(usual);
        },
        90_000,
      );

      it.each(
        (['claude', 'codex', 'cursor', 'opencode', 'copilot'] as const).flatMap(
          (agent) =>
            WAYS.flatMap((way) =>
              [false, true].map((unknownStarter) => ({
                agent,
                way,
                unknownStarter,
                maker: unknownStarter ? 'nobody on record' : 'a person',
              })),
            ),
        ),
      )(
        'made by $maker and sent by $way on $agent, starts one turn',
        async ({ agent, way, unknownStarter }) => {
          await withSchedule(
            {
              agent,
              owner: PERSONAL,
              way,
              inProject: true,
              appAnswers: true,
              chatMode: 'full-access',
              named: 'full-access',
              ...(unknownStarter && { unknownStarter }),
            },
            async ({ host, send }) => {
              if (unknownStarter) {
                jest.mocked(schedules.isProvenNow).mockRestore();
                await saveSchedule({});
              }
              mockPicks(true);
              await expect(send()).resolves.toBe('core-daemon');
              const { launch } = await boundTurn(host.binds, MESSAGE_ID);
              expect(launch?.approval.mode).toBe('full-access');
              host.finish(MESSAGE_ID);
              await host.settled();
              expect(host.binds).toHaveLength(1);
              expect((await host.stored()).all.split(TEXT)).toHaveLength(2);
            },
          );
        },
        60_000,
      );
    });

    const RUN = 'runs in core-daemon without it';
    const STAY =
      'stays out of core-daemon, which starts no such turn beside its secret';
    it.each([
      { agent: 'claude', whose: 'a person', owner: PERSONAL, does: RUN },
      { agent: 'codex', whose: 'a person', owner: PERSONAL, does: RUN },
      { agent: 'copilot', whose: 'a person', owner: PERSONAL, does: RUN },
      { agent: 'claude', whose: 'an organization', owner: RUN_ORG, does: RUN },
      { agent: 'codex', whose: 'an organization', owner: RUN_ORG, does: STAY },
      {
        agent: 'copilot',
        whose: 'an organization',
        owner: RUN_ORG,
        does: STAY,
      },
    ] as const)(
      'sent by another agent on $agent to a project chat of $whose that has its own secret, $does',
      async ({ agent, owner, does }) => {
        const told = jest.spyOn(logging, 'logMainProcessInfo');
        await withSchedule(
          {
            agent,
            owner,
            way: 'another agent',
            inProject: true,
            savesSecret: true,
          },
          async ({ host, send }) => {
            const taken = await send();
            if (does === STAY) {
              expect(taken).toBe('the app');
              expect(told).toHaveBeenCalledWith(
                expect.stringMatching(/ runs in the app: secrets$/),
              );
              expect(host.binds).toEqual([]);
              return;
            }
            expect(taken).toBe('core-daemon');
            await expect(
              boundTurn(host.binds, MESSAGE_ID),
            ).resolves.toMatchObject({
              providerId: agent,
              model: MODELS[agent],
            });
            expect(host.boundWithoutSecrets).toEqual([MESSAGE_ID]);
            for (const seen of [
              host.binds.map(([params]) => params),
              await host.stored(),
            ])
              expect(JSON.stringify(seen)).not.toContain(SAVED);
            host.finish(MESSAGE_ID);
            await host.settled();
          },
        );
      },
      60_000,
    );

    describe('whose maker is or is not proven to be a person (CAN-3166)', () => {
      beforeEach(() => {
        Object.assign(service, {
          busyOnceFor: undefined,
          readsBusy: false,
          asked: [],
        });
      });
      const AT = '2026-12-28T09:00:00.000Z';
      const PERSON = { actor: { kind: 'person' }, via: 'desktop', at: AT };
      const AGENT = {
        actor: {
          kind: 'agent',
          chat: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
        },
        via: 'agent_tool',
        at: AT,
      };
      const CONVERTED = {
        change: 'schedule_changed',
        actor: { kind: 'system', reason: 'conversion' },
        via: 'desktop',
        at: AT,
      };
      const logOf = (...events: object[]): object => ({
        workflowProvenance: { events },
      });
      const MADE_BY_PERSON = { change: 'created', ...PERSON };
      const byBot = (inProject: boolean): object => ({
        agentAuthor: {
          ...madeSchedule(PERSONAL, inProject).agentAuthor,
          ...(inProject && { botModeOrigins: [BOT] }),
        },
      });
      const PROVEN: Record<string, object | 'the record of a person'> = {
        'a person, by their record': 'the record of a person',
        'a person on 1.36.1, by a complete change log': logOf(
          MADE_BY_PERSON,
          CONVERTED,
        ),
        'a person, renamed by an agent': logOf(MADE_BY_PERSON, {
          change: 'renamed',
          ...AGENT,
        }),
      };
      const UNPROVEN: Record<
        string,
        (inProject: boolean) => object | 'deleted'
      > = {
        'nobody on record': () => ({}),
        'an agent, by its record': () => ({
          agentAuthor: madeSchedule(PERSONAL, true).agentAuthor,
        }),
        'a Bot': byBot,
        'an agent, by the change log': () =>
          logOf({ change: 'created', ...AGENT }, CONVERTED),
        'a person, changed by an agent': () =>
          logOf(MADE_BY_PERSON, { change: 'schedule_changed', ...AGENT }),
        'an agent, changed by a person': () =>
          logOf(
            { change: 'created', ...AGENT },
            { change: 'schedule_changed', ...PERSON },
          ),
        'a person, from a phone': () =>
          logOf({ change: 'created', ...PERSON, via: 'remote_control' }),
        'a damaged change log': () => ({ workflowProvenance: 'damaged' }),
        'a change log that lost entries': () => ({
          workflowProvenance: { events: [MADE_BY_PERSON, 42] },
        }),
        'a damaged record of an agent': () => ({
          agentAuthor: { recordedAt: AT, chat: {} },
        }),
        'a record of a person that no longer fits': () => ({
          personAuthor: {
            recordedAt: AT,
            starterRecorded: true,
            saved: 'of another message',
          },
        }),
        'a schedule deleted since': () => 'deleted',
      };

      const PLACES = [
        { agent: 'claude', inProject: true },
        { agent: 'codex', inProject: true },
        { agent: 'claude', inProject: false },
        { agent: 'codex', inProject: false },
        { agent: 'antigravity', inProject: false },
      ] as const;
      type Sent = 'the workflow' | 'the agent who scheduled it';

      const checkBoundTurn = async (host: Harness): Promise<void> => {
        expect(host.binds).toHaveLength(1);
        expect(host.boundWithoutSecrets).toEqual(
          host.binds.map(([turn]) => turn.turnId),
        );
        expect(
          JSON.stringify([
            host.binds.map(([params]) => params),
            await host.stored(),
          ]),
        ).not.toContain(SAVED);
      };

      it('a Codex schedule in Cowork runs once without its MCP server and tells the chat once', async () => {
        await withSchedule(
          {
            agent: 'codex',
            owner: PERSONAL,
            chatMode: 'full-access',
            named: 'full-access',
            mode: 'autopilot',
            savesSecret: true,
          },
          async ({ host, send }) => {
            const ready: WorkerAgentTurnCapabilities = {
              skills: [],
              plugins: [],
              unprepared: [],
              mcpServers: [
                {
                  kind: 'route',
                  name: 'tracker',
                  url: `http://127.0.0.1:4200/canopy/mcp/proxy/${'r'.repeat(22)}`,
                  contentId: '1'.repeat(64),
                },
              ],
            };
            jest
              .mocked(capabilities.capabilitiesForDaemonTurn)
              .mockResolvedValue(ready);
            await expect(send()).resolves.toBe('core-daemon');
            const turn = await boundTurn(host.binds, MESSAGE_ID);
            expect(turn.launch?.approval.mode).toBe('full-access');
            const repository = (): Harness['repository'] => host.repository;
            const { store } = createDaemonChatPluginBundle({
              canonicalDataRoot: host.dataRoot,
              os: 'linux',
            });
            const turns = createDaemonTurnCapabilities({
              dataRoot: host.dataRoot,
              repository,
              store: () => store,
              ask: () => Promise.resolve(ready),
              buildCodex: createCodexTurnBuilder(undefined),
              mcp: {
                leases: createDaemonTurnMcpLeases({ release: jest.fn() }),
                resolveCwd: () => Promise.resolve(host.worktree),
                turnStarter: createDaemonTurnStarterReader(repository),
                runsSchedule: createDaemonScheduleTurnReader(repository),
              },
            });
            await turns.prepare(turn, AbortSignal.timeout(10000));
            try {
              expect(turns.mcpServers(turn.turnRunId)).toBeUndefined();
              expect(turns.leavesOutServers(turn.turnRunId)).toBe(true);
              const save = jest.fn(
                createClaudeLeftOutNoticeSaver(repository, (error) => {
                  throw error;
                }),
              );
              const notices = createClaudeLeftOutNotices(
                turn.scope,
                turn.turnRunId,
                save,
              );
              expect(host.consumed).toEqual([MESSAGE_ID]);
              notices.servers();
              notices.accepted();
              expect(save).toHaveBeenCalledTimes(1);
              await expect(save.mock.results[0]?.value).resolves.toBe(true);
              host.finish(MESSAGE_ID);
              await host.settled();
              expect(host.consumed).toEqual([MESSAGE_ID]);
              await checkBoundTurn(host);
              expect(
                (await host.stored()).all.split(SCHEDULE_RAN_WITHOUT_SERVERS),
              ).toHaveLength(2);
            } finally {
              turns.forget(turn.turnRunId);
            }
          },
        );
      }, 60_000);

      it('an unproven empty list on a project workflow reaches Codex once without a starter claim', async () => {
        await withSchedule(
          {
            agent: 'codex',
            owner: PERSONAL,
            inProject: true,
            chatMode: 'full-access',
            savesSecret: true,
          },
          async ({ host }) => {
            jest.mocked(schedules.isProvenNow).mockRestore();
            await saveSchedule({});
            const kept = jest.spyOn(storedSettings, 'appSendKeptBy');
            await expect(sendAsAgent(PERSONAL, 'a workflow', [])).resolves.toBe(
              'core-daemon',
            );
            const turn = await boundTurn(host.binds, MESSAGE_ID);
            expect(turn.launch?.approval.mode).toBe('full-access');
            const request = kept.mock.calls.find(
              ([sender]) => sender === 'schedule',
            )?.[1];
            expect(request && Reflect.get(request, SENT_UNATTENDED)).toEqual({
              wholeChat: true,
              starterUnread: true,
              leavesOutServers: true,
            });
            expect(request?.botModeOrigins).toBeUndefined();
            const sends = service.asked.filter(
              ({ name }) => name === 'core.chat.message.send',
            );
            expect(sends).toHaveLength(1);
            expect(sends[0]?.params).not.toContain('"botModeOrigins":');
            expect(await host.starter(MESSAGE_ID)).toBe('unknown');
            const saved = await host.message(MESSAGE_ID);
            expect(saved).not.toBeNull();
            expect(saved?.botModeOrigins).toBeUndefined();
            host.finish(MESSAGE_ID);
            await host.settled();
            await checkBoundTurn(host);
          },
        );
      }, 60_000);

      const runsIn = async (
        { agent, inProject }: Pick<Schedule, 'agent' | 'inProject'>,
        chatMode: ApprovalMode,
        maker: object | 'the record of a person' | 'deleted',
        sentBy: Sent = 'the workflow',
        botMode?: BotMode,
        whileItRuns?: (tools: DaemonProjectTurnTools) => Promise<void>,
        savesSecret = false,
        saysNoBot = false,
        deliveryProbe = false,
      ): Promise<{
        readonly mode?: string;
        readonly startedWithout?: readonly string[];
        readonly refused?: string;
        readonly text: boolean;
        readonly delivered?: number;
        readonly coreMode?: string;
      }> => {
        let ran: Awaited<ReturnType<typeof runsIn>> | undefined;
        await withSchedule(
          {
            agent,
            owner: PERSONAL,
            inProject,
            chatMode,
            savesSecret,
            ...(botMode && { mode: botMode }),
          },
          async ({ host, tools }) => {
            jest.mocked(schedules.isProvenNow).mockRestore();
            const schedule = await saveSchedule(maker);
            const inApp: (string | undefined)[] = [];
            let refused: string | undefined;
            const taken = await sendAsAgent(
              PERSONAL,
              'a workflow',
              saysNoBot
                ? []
                : schedule &&
                    parsedBots(scheduleRunBotRecord(schedule).botModeOrigins),
              sentBy,
              MESSAGE_ID,
              undefined,
              undefined,
              deliveryProbe,
            ).catch((error: unknown) => {
              refused = error instanceof Error ? error.message : String(error);
              return undefined;
            });
            if (taken === 'the app') {
              const [call] = jest.mocked(chats.sendWorktreeChatMessage).mock
                .calls;
              if (!call) throw new Error('The app was asked for nothing.');
              const asked: unknown = Reflect.get(call[0], 'approvalMode');
              const known = APPROVAL_MODES.find((each) => each === asked);
              if (known === undefined && asked !== undefined)
                throw new Error(`An unknown mode: ${JSON.stringify(asked)}`);
              inApp.push(narrowApprovalMode(chatMode, known));
            }
            for (
              let tries = 0;
              taken === 'core-daemon' && host.binds.length === 0 && tries < 250;
              tries += 1
            )
              await new Promise((resolve) => setTimeout(resolve, 10));
            const text = JSON.stringify(await host.stored()).includes(TEXT);
            const [bound] = host.binds;
            ran = {
              ...(refused !== undefined && { refused }),
              ...(inApp.length > 0 && { mode: inApp[0] }),
              ...(bound && { mode: bound[0].launch?.approval.mode }),
              ...(savesSecret && { startedWithout: host.boundWithoutSecrets }),
              text,
              ...(deliveryProbe && {
                delivered: host.binds.length,
                coreMode: bound?.[0].launch?.approval.mode,
              }),
            };
            if (savesSecret) await checkBoundTurn(host);
            else expect(host.binds.length).toBeLessThanOrEqual(1);
            if (bound) {
              await whileItRuns?.(tools);
              host.finish(bound[0].turnId);
              await host.settled();
            }
          },
        );
        if (!ran) throw new Error('The schedule was not tried.');
        return ran;
      };
      const workflowAgents = [
        'codex',
        'cursor',
        'opencode',
        'copilot',
      ] satisfies WorkerAgentHarness[];
      describe('CAN-3166 scheduled project delivery without a recorded maker', () => {
        const agents = [
          'claude',
          ...workflowAgents,
        ] satisfies WorkerAgentHarness[];
        const makers = [
          { maker: 'nobody on record', made: {} },
          {
            maker: 'an agent on 1.36.1',
            made: {
              agentAuthor: {
                chat: { ...SCOPE, chatId: 'author-chat' },
                recordedAt: AT,
                turnOrigin: 'local',
              },
            },
          },
          ...[
            'an agent, by the change log',
            'a person, changed by an agent',
            'a person, from a phone',
            'a damaged change log',
            'a change log that lost entries',
          ].map((maker) => {
            const made = UNPROVEN[maker]?.(true);
            if (typeof made !== 'object') throw new Error('No such maker.');
            return { maker, made };
          }),
        ];
        it.each(
          makers.flatMap((row) =>
            agents.flatMap((agent) =>
              ['delivery', 'mode'].map((check) => ({ ...row, agent, check })),
            ),
          ),
        )(
          '$check: $maker workflow on $agent',
          async ({ made, agent, check }) => {
            const seen = await runsIn(
              { agent, inProject: true },
              'full-access',
              made,
              'the workflow',
              undefined,
              undefined,
              false,
              false,
              true,
            );
            if (check === 'delivery')
              expect({
                delivered: seen.delivered,
                refused: seen.refused,
              }).toEqual({ delivered: 1, refused: undefined });
            else expect(seen.coreMode).toBe('full-access');
          },
          60_000,
        );
        it.each(
          agents.flatMap((agent) =>
            ['delivery', 'mode'].map((check) => ({ agent, check })),
          ),
        )(
          '$check: unrecorded timer on $agent',
          async ({ agent, check }) => {
            await withSchedule(
              {
                agent,
                owner: PERSONAL,
                inProject: true,
                chatMode: 'full-access',
                named: 'full-access',
                unknownStarter: true,
                appAnswers: true,
                appTakesOver: true,
              },
              async ({ host, send }) => {
                jest.mocked(schedules.isProvenNow).mockRestore();
                await saveSchedule({});
                let refused: string | undefined;
                const taken = await send().catch((error: unknown) => {
                  refused =
                    error instanceof Error ? error.message : String(error);
                  return undefined;
                });
                for (
                  let tries = 0;
                  taken === 'core-daemon' &&
                  host.binds.length === 0 &&
                  tries < 250;
                  tries += 1
                )
                  await new Promise((resolve) => setTimeout(resolve, 10));
                const [bound] = host.binds;
                const delivered = host.binds.length;
                if (bound) {
                  host.finish(bound[0].turnId);
                  await host.settled();
                }
                if (check === 'delivery')
                  expect({ delivered, refused, taken }).toEqual({
                    delivered: 1,
                    refused: undefined,
                    taken: 'core-daemon',
                  });
                else
                  expect(bound?.[0].launch?.approval.mode).toBe('full-access');
              },
            );
          },
          60_000,
        );
      });
      const ON = PLACES.map((place) => ({
        place,
        on: `${place.agent} in a ${place.inProject ? 'project' : 'Cowork'}`,
      }));

      it.each(
        [
          ...ON.map((row) => ({ ...row, maker: 'nobody on record' })),
          ...Object.keys(UNPROVEN).map((maker, at) => ({
            ...nth(ON, at),
            maker,
          })),
        ].flatMap((row, at) =>
          (at < 2
            ? (['full-access', 'auto'] as const)
            : (['full-access'] as const)
          ).map((chatMode) => ({ ...row, chatMode })),
        ),
      )(
        'made by $maker, runs its workflow message on $on in the mode of its chat on $chatMode',
        async ({ place, maker, chatMode }) => {
          const made = UNPROVEN[maker]?.(place.inProject);
          if (!made) throw new Error('No such maker.');
          const { mode, refused, text } = await runsIn(place, chatMode, made);
          if (mode === undefined)
            expect({ refused, text }).toEqual({
              refused: expect.stringContaining(
                'may not have started',
              ) as string,
              text: true,
            });
          else expect(mode).toBe(chatMode);
          if (place.agent === 'claude' || chatMode === 'full-access')
            expect(mode).toBe(chatMode);
        },
        60_000,
      );

      it('made by nobody on record, sends its workflow message once on Codex in the Full access mode of its project chat', async () => {
        await expect(
          runsIn(
            { agent: 'codex', inProject: true },
            'full-access',
            {},
            'the workflow',
            undefined,
            undefined,
            true,
          ),
        ).resolves.toEqual({
          mode: 'full-access',
          startedWithout: [MESSAGE_ID],
          text: true,
        });
      }, 60_000);

      it.each([
        { chatMode: 'full-access', does: 'do everything' },
        { chatMode: 'ask', does: 'only read' },
      ] as const)(
        'lets Claude $does in a chat on $chatMode when its starter is unknown',
        async ({ chatMode }) => {
          const refusals: Record<string, string | null> = {};
          await expect(
            runsIn(
              { agent: 'claude', inProject: false },
              chatMode,
              {},
              'the workflow',
              undefined,
              async (tools) => {
                const [turn] = command();
                for (const [toolName, toolInput] of [
                  ['Read', { file_path: 'report.md' }],
                  ['Edit', { file_path: 'report.md' }],
                  ['Write', { file_path: 'report.md' }],
                  ['Bash', { command: 'rm report.md' }],
                ] as const)
                  refusals[toolName] = await tools.check(
                    { ...turn, approvalMode: chatMode },
                    { toolName, toolInput, toolUseId: `call-${toolName}` },
                  );
              },
            ),
          ).resolves.toEqual({ mode: chatMode, text: true });
          const refused =
            chatMode === 'full-access'
              ? null
              : (expect.stringContaining(
                  "only reads are allowed now. The call didn't run.",
                ) as string);
          expect(refusals).toEqual({
            Read: null,
            Edit: refused,
            Write: refused,
            Bash: refused,
          });
        },
        60_000,
      );

      it.each(
        ON.filter(({ place }) => !place.inProject).flatMap((row) =>
          (['core.chat.message.send', 'core.chat.turn.launch'] as const).map(
            (step) => ({ ...row, step }),
          ),
        ),
      )(
        'starts once, in the mode of its chat, on $on when core-daemon is too busy for $step at first',
        async ({ place, step }) => {
          service.busyOnceFor = step;
          await expect(runsIn(place, 'full-access', {})).resolves.toEqual({
            mode: 'full-access',
            text: true,
          });
          const tries = service.asked.filter(({ name }) => name === step);
          expect(tries).toHaveLength(2);
        },
        60_000,
      );

      it('runs in the mode of its chat when core-daemon is too busy to say who made the schedule', async () => {
        service.readsBusy = true;
        await expect(
          runsIn(
            { agent: 'claude', inProject: false },
            'full-access',
            PROVEN['a person on 1.36.1, by a complete change log'] ?? {},
          ),
        ).resolves.toEqual({ mode: 'full-access', text: true });
      }, 60_000);

      it.each([
        { agent: 'claude', maker: 'a person, by their record', busy: true },
        { agent: 'codex', maker: 'a person, by their record', busy: true },
        ...(['claude', 'codex'] as const).map((agent) => ({
          agent,
          maker: 'a person on 1.36.1, by a complete change log',
          busy: 1,
        })),
      ] as const)(
        'starts once in Full access on $agent in a project for $maker while core-daemon is too busy to say who made the schedule (busy: $busy)',
        async ({ agent, maker, busy }) => {
          service.readsBusy = busy;
          await expect(
            runsIn(
              { agent, inProject: true },
              'full-access',
              PROVEN[maker] ?? {},
            ),
          ).resolves.toEqual({ mode: 'full-access', text: true });
        },
        60_000,
      );

      it.each(
        ['an agent, by its record', 'a Bot', 'nobody on record'].flatMap(
          (maker) =>
            ON.flatMap((row) =>
              [1, true].map((busy) => ({ ...row, maker, busy })),
            ),
        ),
      )(
        'made by $maker, runs on $on in the mode of its chat when core-daemon is too busy to say who made it (read that fails: $busy)',
        async ({ place, maker, busy }) => {
          const made = UNPROVEN[maker]?.(place.inProject);
          if (!made) throw new Error('No such maker.');
          service.readsBusy = busy;
          const { mode } = await runsIn(
            place,
            'full-access',
            made,
            'the workflow',
            undefined,
            undefined,
            false,
            true,
          );
          expect(mode).toBe('full-access');
        },
        60_000,
      );

      const WHOLE_TURN = ON.filter(
        ({ place }) => !place.inProject && place.agent !== 'claude',
      );
      const NOT_STARTED = {
        refused: expect.stringContaining('may not have started') as string,
        text: true,
      };

      it.each(WHOLE_TURN)(
        'does not start in a chat on Ask when its starter is unknown, on $on',
        async ({ place }) => {
          await expect(runsIn(place, 'ask', {})).resolves.toEqual(NOT_STARTED);
        },
        60_000,
      );

      it.each(
        WHOLE_TURN.flatMap((row) =>
          (['auto', 'full-access'] as const).map((chatMode) => ({
            ...row,
            chatMode,
          })),
        ),
      )(
        'does not start for a Bot that is Read-only, on $on in a chat on $chatMode',
        async ({ place, chatMode }) => {
          await expect(
            runsIn(place, chatMode, byBot(true), 'the workflow', 'read-only'),
          ).resolves.toEqual(NOT_STARTED);
        },
        60_000,
      );

      it.each(
        Object.entries(PROVEN).flatMap(([maker, made], turn) =>
          ON.filter((_row, at) => (turn + at) % 2 === 0).map((row, at) => ({
            ...row,
            maker,
            made,
            chatMode: at === 1 ? ('ask' as const) : ('full-access' as const),
          })),
        ),
      )(
        'made by $maker, is not limited by it on $on in a chat on $chatMode',
        async ({ place, maker, made, chatMode }) => {
          const { mode } = await runsIn(place, chatMode, made);
          const startsNothing =
            chatMode === 'ask' &&
            !place.inProject &&
            place.agent !== 'claude' &&
            maker !== 'a person, by their record';
          expect(mode).toBe(startsNothing ? undefined : chatMode);
        },
        60_000,
      );

      it.each(
        ON.map((row, at) => ({
          ...row,
          chatMode: at === 0 ? ('ask' as const) : ('full-access' as const),
        })),
      )(
        'starts nothing when the saved schedule lacks the sender of its message, on $on in a chat on $chatMode',
        async ({ place, chatMode }) => {
          const { mode, text } = await runsIn(
            place,
            chatMode,
            { agentScheduledSend: { version: 1 } },
            'the agent who scheduled it',
          );
          expect(mode).toBeUndefined();
          expect(text).toBe(false);
        },
        60_000,
      );

      describe('from its start in the schedule service', () => {
        beforeEach(() => {
          initClaudeModels([{ id: MODELS.claude, label: 'Sonnet' }]);
        });
        afterEach(() => {
          initClaudeModels([]);
        });

        const WAYS_TO_SEND = [
          'its own message',
          'its workflow',
          'a chat it opens',
        ] as const;
        const PERSONS = ['a person', 'a person on 1.36.1'] as const;
        const SPOTS = ON.flatMap((row) =>
          WAYS_TO_SEND.map((what) => ({ ...row, what })),
        );
        const spotsOf = (
          turn: number,
        ): readonly ((typeof ON)[number] & Pick<Run, 'what'>)[] =>
          ON.map((row, at) => ({ ...row, what: nth(WAYS_TO_SEND, turn + at) }));
        interface Run {
          readonly maker: Maker;
          readonly start?: Starter;
          readonly place: {
            readonly agent: WorkerAgentHarness;
            readonly inProject: boolean;
          };
          readonly what: (typeof WAYS_TO_SEND)[number];
          readonly savesSecret?: true;
          readonly chatMode?: 'ask' | 'full-access';
          readonly picked?: ApprovalMode;
          readonly botMode?: BotMode;
          readonly deleted?: true;
          readonly restarted?: true;
          readonly planMode?: true;
          readonly projectDefault?: 'unreadable';
        }

        const startAndSend = async ({
          maker,
          start = 'on time',
          place: { agent, inProject },
          what,
          chatMode = 'full-access',
          picked,
          botMode,
          deleted,
          restarted,
          planMode,
          projectDefault,
          savesSecret,
        }: Run): Promise<object> => {
          let ran: object | undefined;
          await withSchedule(
            {
              agent,
              owner: PERSONAL,
              inProject,
              chatMode,
              ...(botMode && { mode: botMode }),
              ...(savesSecret && { savesSecret }),
            },
            async ({ host }) => {
              jest.mocked(schedules.isProvenNow).mockRestore();
              readsSavedMode(host);
              if (planMode) await host.patchTab({ planMode });
              const names = picked && { approvalMode: picked };
              const send = async (): Promise<void> => {
                const { sends, timesFired, remove, appRestarts } =
                  await startSchedule({
                    maker,
                    start,
                    bot: BOT,
                    projectDefault: projectDefault ?? chatMode,
                    action:
                      what === 'a chat it opens'
                        ? {
                            type: 'worktree_prompt',
                            workspaceId: projectId,
                            existingWorktreeId: worktreeId,
                            prompt: TEXT,
                            model: MODELS[agent],
                            ...names,
                          }
                        : {
                            type: 'worktree_session_prompt',
                            workspaceId: projectId,
                            worktreeId,
                            chatId: HOST_SEND_CHAT.chatId,
                            prompt: TEXT,
                            ...(what === 'its own message' && {
                              purpose: 'scheduled_send' as const,
                            }),
                            ...names,
                          },
                    chat: {
                      providerType: agent,
                      executionHarness: agent,
                      model: MODELS[agent],
                      deferredToolsAllowed: true,
                      planMode: planMode === true,
                    },
                  });
                expect(timesFired).toBe(1);
                if (what === 'its own message') return;
                if (!sends) throw new Error('The schedule sent nothing.');
                if (restarted) appRestarts();
                if (deleted) remove();
                const { newChatSeed, fixedIds, turnOverride } = sends.options;
                if (what === 'a chat it opens') {
                  if (!newChatSeed?.approvalMode)
                    throw new Error('The new chat has no mode.');
                  await host.patchTab({
                    approvalMode: newChatSeed.approvalMode,
                  });
                }
                const taken = await sendAsAgent(
                  PERSONAL,
                  'a workflow',
                  parsedBots(sends.caller.source.botModeOrigins),
                  'the workflow',
                  fixedIds?.userMessageId,
                  turnOverride,
                );
                if (taken === 'the app')
                  throw new Error('No turn runs in the app.');
              };
              let refused = false;
              await send().catch((error: unknown) => {
                if (!isRefusal(error)) throw error;
                refused = true;
              });
              for (
                let tries = 0;
                !refused && host.binds.length === 0 && tries < 250;
                tries += 1
              )
                await new Promise((resolve) => setTimeout(resolve, 10));
              const [bound] = host.binds;
              ran = bound
                ? {
                    mode: bound[0].launch?.approval.mode,
                    ...(planMode && { plan: bound[0].launch?.mode.planMode }),
                    ...(savesSecret && {
                      agent: bound[0].providerId,
                      getsSecret: !host.boundWithoutSecrets.includes(
                        bound[0].turnId,
                      ),
                    }),
                  }
                : { refused };
              if (savesSecret) await checkBoundTurn(host);
              if (bound) {
                host.finish(bound[0].turnId);
                await host.settled();
              }
              expect(host.binds).toHaveLength(bound ? 1 : 0);
            },
          );
          if (!ran) throw new Error('The schedule was not tried.');
          return ran;
        };
        const REFUSALS =
          /can't run in the background service yet|No turn runs in the app|The turn did not start|Bot that started this work couldn't be read|which the background service cannot record yet/;
        const isRefusal = (error: unknown): boolean =>
          error instanceof Error && REFUSALS.test(error.message);

        it.each(
          [
            ...spotsOf(0).map((row) => ({
              ...row,
              start: 'on time' as const,
              then: 'stays',
            })),
            ...spotsOf(1).map((row) => ({
              ...row,
              start: 'by a person' as const,
              then: 'stays',
            })),
            ...spotsOf(2)
              .filter(({ what }) => what !== 'its own message')
              .map((row) => ({
                ...row,
                start: 'on time' as const,
                then: 'is deleted during its run',
              })),
          ].map((row, at) => ({ ...row, maker: nth(PERSONS, at) })),
        )(
          'made by $maker, started $start, sends $what once in the mode of its chat on $on when it $then',
          async ({ then, ...run }) => {
            await expect(
              startAndSend({
                ...run,
                ...(then !== 'stays' && { deleted: true }),
              }),
            ).resolves.toEqual({ mode: 'full-access' });
          },
          60_000,
        );

        it.each(
          spotsOf(0).flatMap((row, at) => [
            {
              ...row,
              picked: 'ask' as const,
              chatMode: 'full-access' as const,
            },
            ...(at === 0
              ? [{ ...row, picked: undefined, chatMode: 'ask' as const }]
              : []),
          ]),
        )(
          'made by a person with $picked picked, sends $what in Ask on $on in a chat on $chatMode',
          async ({ picked, ...run }) => {
            await expect(
              startAndSend({
                ...run,
                maker: 'a person',
                ...(picked && { picked }),
              }),
            ).resolves.toEqual({ mode: 'ask' });
          },
          60_000,
        );

        it.each(
          ON.map((row, at) => ({
            ...row,
            maker: nth(PERSONS, at),
            what: 'a chat it opens' as const,
          })),
        )(
          'made by $maker, opens its chat in Ask on $on when the default of its project cannot be read',
          async (run) => {
            await expect(
              startAndSend({ ...run, projectDefault: 'unreadable' }),
            ).resolves.toEqual({ mode: 'ask' });
          },
          60_000,
        );

        it.each(
          WAYS_TO_SEND.flatMap((what) => [
            { what, maker: 'a person' as const, mode: 'full-access' },
            { what, maker: 'an agent' as const, mode: 'full-access' },
          ]),
        )(
          'made by $maker, keeps Plan mode on for $what',
          async ({ mode, ...run }) => {
            await expect(
              startAndSend({
                ...run,
                place: { agent: 'claude', inProject: true },
                planMode: true,
              }),
            ).resolves.toEqual({ mode, plan: true });
          },
          60_000,
        );

        describe('to a project chat that holds a saved secret', () => {
          const sendsBesideSecret = (
            agent: WorkerAgentHarness,
            maker: Maker,
            chatMode: 'ask' | 'full-access',
          ): Promise<object> =>
            startAndSend({
              maker,
              chatMode,
              place: { agent, inProject: true },
              what: 'its own message',
              savesSecret: true,
            });

          it.each([
            { agent: 'codex', maker: 'a person', chatMode: 'full-access' },
            { agent: 'codex', maker: 'an agent', chatMode: 'full-access' },
            {
              agent: 'codex',
              maker: 'a person on 1.36.1',
              chatMode: 'full-access',
            },
            { agent: 'opencode', maker: 'a person on 1.36.1', chatMode: 'ask' },
            { agent: 'copilot', maker: 'a person on 1.36.1', chatMode: 'ask' },
          ] as const)(
            'made by $maker, runs on $agent in the $chatMode of its chat without the secret',
            async ({ agent, maker, chatMode }) => {
              await expect(
                sendsBesideSecret(agent, maker, chatMode),
              ).resolves.toEqual({ mode: chatMode, agent, getsSecret: false });
            },
            60_000,
          );

          it.each(['codex', 'opencode', 'copilot'] as const)(
            'whose change log names one change by an agent, sends once in Ask on %s',
            async (agent) => {
              await expect(
                sendsBesideSecret(
                  agent,
                  'a person on 1.36.1, changed by an agent',
                  'ask',
                ),
              ).resolves.toEqual({ mode: 'ask', agent, getsSecret: false });
            },
            60_000,
          );

          it('made by nobody on record, sends once on Codex in the Full access mode of its chat', async () => {
            await expect(
              sendsBesideSecret('codex', 'nobody on record', 'full-access'),
            ).resolves.toEqual({
              mode: 'full-access',
              agent: 'codex',
              getsSecret: false,
            });
          }, 60_000);
        });

        it('is refused on time in a Cursor chat before anything is saved', async () => {
          await withSchedule(
            {
              agent: 'cursor',
              owner: PERSONAL,
              inProject: true,
              savesSecret: true,
            },
            async ({ host }) => {
              readsSavedMode(host);
              const before = await host.stored();
              await expect(
                startSchedule({
                  maker: 'a person',
                  start: 'on time',
                  bot: BOT,
                  projectDefault: 'ask',
                  checksChatAgent: true,
                  action: {
                    type: 'worktree_session_prompt',
                    workspaceId: projectId,
                    worktreeId,
                    chatId: HOST_SEND_CHAT.chatId,
                    prompt: TEXT,
                    purpose: 'scheduled_send',
                  },
                  chat: {
                    providerType: 'cursor',
                    executionHarness: 'cursor',
                    model: MODELS.cursor,
                    deferredToolsAllowed: true,
                    planMode: false,
                  },
                }),
              ).rejects.toThrow(
                'Scheduled messages are not available for Cursor chats. Choose another model.',
              );
              expect(host.binds).toEqual([]);
              expect(await host.stored()).toEqual(before);
            },
          );
        }, 60_000);

        const NOT_PROVEN: readonly Pick<Run, 'maker' | 'start' | 'botMode'>[] =
          [
            ...PERSONS.flatMap((maker) =>
              (
                [
                  { start: 'by an agent' },
                  { start: 'by a Bot', botMode: 'autopilot' },
                  { start: 'by an agent with no record' },
                ] as const
              ).map((how) => ({ maker, ...how })),
            ),
            { maker: 'an agent', start: 'on time' },
            { maker: 'a Bot', start: 'on time', botMode: 'autopilot' },
            {
              maker: 'a Bot on an older version',
              start: 'on time',
              botMode: 'autopilot',
            },
            {
              maker: 'a Bot, changed by an agent',
              start: 'on time',
              botMode: 'autopilot',
            },
            { maker: 'nobody on record', start: 'on time' },
          ];
        it.each(
          NOT_PROVEN.flatMap((how, turn) =>
            spotsOf(turn)
              .filter((_row, at) => at === turn % 5 || at === (turn + 2) % 5)
              .map((row, at) => ({
                botMode: undefined,
                ...how,
                ...row,
                then:
                  row.what === 'its own message' || at % 2 === 0
                    ? 'stays'
                    : 'is deleted during its run and the app restarts',
              })),
          ),
        )(
          'made by $maker, started $start on $botMode, sends $what in the mode of its chat on $on when it $then',
          async ({ then, botMode, ...run }) => {
            const ran = await startAndSend({
              ...run,
              ...(botMode && { botMode }),
              ...(then !== 'stays' && { deleted: true }),
              ...(then.endsWith('restarts') && { restarted: true }),
            });
            expect([{ refused: true }, { mode: 'full-access' }]).toContainEqual(
              ran,
            );
            if (!run.place.inProject && run.what !== 'its own message')
              expect(ran).toEqual({ mode: 'full-access' });
          },
          60_000,
        );

        it.each(
          (
            [
              { maker: 'a Bot', botMode: 'read-only' },
              { maker: 'a Bot', botMode: 'asks-first' },
              { maker: 'a Bot', botMode: 'decides-small-things' },
              {
                maker: 'a Bot on an older version',
                botMode: 'decides-small-things',
              },
              {
                maker: 'a Bot, changed by an agent',
                botMode: 'decides-small-things',
              },
              ...PERSONS.map((maker) => ({
                maker,
                start: 'by a Bot' as const,
                botMode: 'read-only' as const,
              })),
            ] as const
          ).flatMap((how) =>
            SPOTS.flatMap((row) =>
              [
                'stays',
                'is deleted during its run',
                'is deleted during its run and the app restarts',
              ].map((then) => ({
                start: 'on time' as const,
                ...how,
                ...row,
                then,
              })),
            ).filter(
              ({ what, then }) =>
                then === 'stays' || what !== 'its own message',
            ),
          ),
        )(
          'made by $maker, started $start on $botMode, sends $what in Ask in a Full access chat on $on when it $then',
          async ({ then, ...run }) => {
            const ran = await startAndSend({
              ...run,
              ...(then !== 'stays' && { deleted: true }),
              ...(then.endsWith('restarts') && { restarted: true }),
            });
            expect([{ refused: true }, { mode: 'ask' }]).toContainEqual(ran);
            if (run.place.agent === 'claude' && !run.place.inProject)
              expect(ran).toEqual({ mode: 'ask' });
          },
          60_000,
        );

        it.each(
          PERSONS.flatMap((maker) =>
            SPOTS.filter(
              ({ place, what }) =>
                place.inProject && what !== 'its own message',
            ).map((row) => ({ ...row, maker })),
          ),
        )(
          'made by $maker, sends $what once in Full access on $on when it is deleted during its run and the app restarts',
          async (run) => {
            await expect(
              startAndSend({
                ...run,
                restarted: true,
                deleted: true,
                savesSecret: true,
              }),
            ).resolves.toEqual({
              mode: 'full-access',
              agent: run.place.agent,
              getsSecret: false,
            });
          },
          60_000,
        );

        const REPORT = {
          name: 'Report',
          on: { dispatch: {} },
          jobs: {
            main: {
              steps: [
                {
                  id: 'send',
                  uses: 'builtin/send-agent-message',
                  with: {
                    project_id: 'project-1',
                    chat_id: 'chat',
                    text: TEXT,
                  },
                },
              ],
            },
          },
        };
        type Meanwhile = (run: {
          readonly dataRoot: string;
          readonly executionId: string;
          readonly initiator: Parameters<typeof pauseScheduleRun>[2];
          readonly appRestarts: () => void;
          readonly aPersonRunsIt: () => Promise<void>;
        }) => Promise<string | void>;
        const askedOfApp = async (
          go: () => Promise<unknown>,
        ): Promise<void> => {
          const unreachable = 'No background service here.';
          const route = jest
            .spyOn(daemonRoutes, 'resolvePipelineDaemonRoute')
            .mockRejectedValue(new Error(unreachable));
          await go().then(
            () => undefined,
            (error: unknown) => {
              if (!String(error).includes(unreachable)) throw error;
            },
          );
          expect(route).toHaveBeenCalled();
        };
        const CONTINUES: Readonly<Record<string, Meanwhile>> = {
          'an agent resumes it in the app': async ({
            dataRoot,
            executionId,
            initiator,
          }) => {
            const paused = await pauseScheduleRun(
              dataRoot,
              executionId,
              initiator,
            );
            await paused.remove();
            await askedOfApp(() =>
              resumePipelineExecutionFromMain({
                executionId,
                initiationSource: 'automation',
                persistInitiationSource: true,
                getWindow: () => null,
              }),
            );
          },
          'it is retried in the app': async ({
            dataRoot,
            executionId,
            initiator,
          }) => {
            const paused = await pauseScheduleRun(
              dataRoot,
              executionId,
              initiator,
            );
            await paused.remove();
            await askedOfApp(() =>
              retryPipelineExecutionFromMain({
                executionId,
                getWindow: () => null,
              }),
            );
          },
          'it is resumed outside the app': async ({
            dataRoot,
            executionId,
            initiator,
          }) => {
            const paused = await pauseScheduleRun(
              dataRoot,
              executionId,
              initiator,
            );
            await paused.resume('an agent');
          },
        };

        const isPersonsRun = (
          executionId: string,
          initiator: Parameters<typeof pauseScheduleRun>[2],
        ): Promise<boolean> => {
          if (initiator.kind !== 'automation')
            throw new Error('No schedule started this run.');
          return automationService
            .getAutomationsService()
            .startedForPerson(initiator.automationId, executionId);
        };
        let personsRun: boolean | undefined;

        type Delivery = {
          delivered: number;
          mode?: string;
          refused?: string;
          saved: number;
        };
        const sendsAfter = async (
          { agent, inProject }: Pick<Schedule, 'agent' | 'inProject'>,
          meanwhile?: Meanwhile,
          deleted = false,
          {
            maker = 'a person',
            start = 'on time',
            botMode,
            picked,
            savedSince = false,
            observes,
          }: Pick<Run, 'start' | 'botMode' | 'picked'> & {
            readonly maker?: Maker;
            readonly savedSince?: boolean;
            readonly observes?: (seen: Delivery) => void;
          } = {},
        ): Promise<string | undefined> => {
          const bots: readonly BotId[] | undefined =
            start === 'by a Bot' || (maker === 'a Bot' && !savedSince)
              ? [BOT]
              : start === 'by an agent with no record' ||
                  maker === 'nobody on record'
                ? undefined
                : [];
          let mode: string | undefined;
          await withSchedule(
            {
              agent,
              owner: PERSONAL,
              inProject,
              chatMode: 'full-access',
              ...(botMode && { mode: botMode }),
            },
            async ({ host }) => {
              jest.mocked(schedules.isProvenNow).mockRestore();
              readsSavedMode(host);
              jest
                .spyOn(secretBindings, 'buildPipelineSecretBindings')
                .mockResolvedValue([]);
              jest
                .spyOn(localMetadata, 'readPipelineLocalMetadata')
                .mockReturnValue(
                  observes || savedSince
                    ? { ...BY_PERSON, personAuthoredAt: LATER }
                    : {},
                );
              jest
                .spyOn(personApproval, 'storedUserPipeline')
                .mockReturnValue({ revision: 1, content: REPORT });
              const run = (how: Starter): ReturnType<typeof startSchedule> =>
                startSchedule({
                  maker,
                  start: how,
                  bot: BOT,
                  projectDefault: 'full-access',
                  pipeline: REPORT,
                  action: {
                    type: 'worktree_pipeline',
                    target: { kind: 'global' },
                    pipelineId: 'report',
                    pipelineSource: 'user',
                  },
                  chat: {
                    providerType: agent,
                    executionHarness: agent,
                    model: MODELS[agent],
                    deferredToolsAllowed: true,
                    planMode: false,
                  },
                });
              const { workflow, remove, appRestarts } = await run(start);
              const { executionId: startedId = 'execution-1', initiator } =
                workflow ?? {};
              if (!initiator) throw new Error('No workflow run was started.');
              const startedBy = observes
                ? parsedBots(
                    workflow?.botModeOrigins ??
                      (workflow?.sendsPersonsMessage?.(REPORT)
                        ? []
                        : undefined),
                  )
                : bots;
              await noteBotsBehindRun(startedId, workflow?.scheduleBots);
              const executionId =
                (await meanwhile?.({
                  dataRoot: host.dataRoot,
                  executionId: startedId,
                  initiator,
                  appRestarts,
                  aPersonRunsIt: async () => {
                    await run('by a person');
                  },
                })) ?? startedId;
              if (deleted) remove();
              personsRun = await isPersonsRun(executionId, initiator);
              const step = {
                executionId,
                pipelineId: 'report',
                stepId: 'send',
              };
              let refused: string | undefined;
              await runLiveSendStep(
                step,
                new AbortController().signal,
                async () => {
                  const taken = await sendAsAgent(
                    PERSONAL,
                    'a workflow',
                    startedBy,
                    'the workflow',
                    MESSAGE_ID,
                    picked && { version: 1, approvalMode: picked },
                    step,
                    observes !== undefined,
                  );
                  if (!observes && taken === 'the app')
                    throw new Error('No turn runs in the app.');
                },
              ).catch((error: unknown) => {
                if (!observes && !isRefusal(error)) throw error;
                refused =
                  error instanceof Error ? error.message : String(error);
              });
              for (
                let tries = 0;
                !refused && host.binds.length === 0 && tries < 250;
                tries += 1
              )
                await new Promise((resolve) => setTimeout(resolve, 10));
              const [bound] = host.binds;
              expect(host.binds).toHaveLength(bound ? 1 : 0);
              observes?.({
                delivered: host.binds.length,
                mode: bound?.[0].launch?.approval.mode,
                refused,
                saved: (await host.stored()).all.split(TEXT).length - 1,
              });
              if (bound) {
                mode = bound[0].launch?.approval.mode;
                host.finish(bound[0].turnId);
                await host.settled();
              }
            },
          );
          return mode;
        };

        it.each(ON)(
          'sends nothing on $on when the sender loses its permission right before it is sent',
          async ({ place }) => {
            const sent = jest.spyOn(
              automationChatSend,
              'sendAutomationInCoreDaemon',
            );
            let readsPlugins = 0;
            await expect(
              sendsAfter(place, () => {
                jest
                  .mocked(plugins.resolveBackgroundChatPluginSelections)
                  .mockImplementation(() => {
                    readsPlugins += 1;
                    return Promise.resolve(undefined);
                  });
                jest
                  .mocked(senders.revalidateAgentSenderRequest)
                  .mockImplementation(() =>
                    readsPlugins === 0
                      ? Promise.resolve()
                      : Promise.reject(
                          new senders.AgentSenderContextError(
                            'owner_boundary',
                            'The sender may not write to this chat any more.',
                          ),
                        ),
                  );
                return Promise.resolve();
              }),
            ).rejects.toThrow(
              'The sender may not write to this chat any more.',
            );
            expect(readsPlugins).toBe(1);
            expect(sent).not.toHaveBeenCalled();
          },
          60_000,
        );

        it.each(
          Object.keys(CONTINUES).map((what, at) => ({ ...nth(ON, at), what })),
        )(
          'sends in the mode of its chat on $on after its workflow run stopped and $what',
          async ({ place, what }) => {
            await expect(sendsAfter(place, CONTINUES[what])).resolves.toBe(
              'full-access',
            );
          },
          60_000,
        );

        it.each(
          Object.keys(CONTINUES).map((what, at) => ({
            ...nth(
              ON.filter(({ place }) => place.inProject),
              at,
            ),
            what,
          })),
        )(
          'sends once in Full access on $on after its run stopped, $what and the schedule is deleted',
          async ({ place, what }) => {
            await expect(
              sendsAfter(place, CONTINUES[what], true),
            ).resolves.toBe('full-access');
          },
          60_000,
        );

        const FORGETS: Readonly<Record<string, Meanwhile>> = {
          'the app restarts': ({ appRestarts }) => {
            appRestarts();
            return Promise.resolve();
          },
          'the app restarts and a person runs the schedule': ({
            aPersonRunsIt,
          }) => aPersonRunsIt(),
        };
        const PICKS = [undefined, 'full-access'] as const;

        it.each(
          (
            [
              { maker: 'an agent', start: 'on time' },
              { maker: 'a Bot', start: 'on time', botMode: 'autopilot' },
              { maker: 'nobody on record', start: 'on time' },
              { maker: 'a person', start: 'on time' },
              { maker: 'a person', start: 'by an agent' },
            ] satisfies readonly Pick<Run, 'maker' | 'start' | 'botMode'>[]
          ).flatMap((how) =>
            ON.flatMap((row) =>
              PICKS.flatMap((picked) =>
                Object.keys(FORGETS).map((what) => ({
                  botMode: undefined,
                  ...how,
                  ...row,
                  picked,
                  what,
                })),
              ),
            ),
          ),
        )(
          'made by $maker, started $start on $botMode, its workflow run sends once in the mode of its chat on $on with $picked picked after $what',
          async ({ maker, start, botMode, place, picked, what }) => {
            const mode = await sendsAfter(place, FORGETS[what], false, {
              maker,
              start,
              picked,
              ...(botMode && { botMode }),
            });
            expect(mode).toBe('full-access');
          },
          60_000,
        );

        const CHILD_ID = '00000000-0000-4000-8000-000000003166';
        const INNER_ID = '00000000-0000-4000-8000-000000003168';
        const LATER = '2026-12-27T09:00:00.000Z';
        const event = (change: string, by: object): object => ({
          change,
          ...by,
          at: LATER,
        });
        const BY_PERSON = { personAuthoredContentHash: contentHash(REPORT) };
        const WRITTEN: Readonly<Record<string, object>> = {
          'a person wrote': BY_PERSON,
          'an agent wrote': {
            agentAuthor: {
              chat: AGENT.actor.chat,
              recordedAt: LATER,
              botModeOrigins: [],
            },
          },
          'a person wrote and an agent edited last': {
            workflowProvenance: {
              events: [event('created', PERSON), event('edited', AGENT)],
            },
          },
          'an agent edited and a person saved again': {
            ...BY_PERSON,
            workflowProvenance: {
              events: [event('edited', AGENT), event('edited', PERSON)],
            },
          },
        };
        describe('CAN-3166 scheduled project delivery from a handwritten workflow', () => {
          it.each(
            PERSONS.flatMap((maker) =>
              workflowAgents.flatMap((agent) =>
                [undefined, 'ask', 'full-access'].flatMap((picked) =>
                  ['delivery', 'mode'].map((check) => ({
                    maker,
                    agent,
                    picked,
                    check,
                  })),
                ),
              ),
            ),
          )(
            '$check: $maker handwritten workflow on $agent picks $picked',
            async ({ maker, agent, picked, check }) => {
              const selected = APPROVAL_MODES.find((mode) => mode === picked);
              let seen: Delivery | undefined;
              await sendsAfter({ agent, inProject: true }, undefined, false, {
                maker,
                picked: selected,
                observes: (observed) => {
                  seen = observed;
                },
              });
              if (check === 'delivery')
                expect({
                  delivered: seen?.delivered,
                  refused: seen?.refused,
                  saved: seen?.saved,
                }).toEqual({ delivered: 1, refused: undefined, saved: 1 });
              else expect(seen?.mode).toBe(selected ?? 'full-access');
            },
            60_000,
          );
        });
        const calls =
          (
            workflows: readonly {
              readonly id: string;
              readonly written?: string;
              readonly locator?: PipelinePreferenceLocator;
            }[],
            startsAgain?: string,
          ): Meanwhile =>
          async ({ dataRoot, executionId, initiator }) => {
            jest
              .spyOn(daemonPipelines, 'resolveChildWorkflowCapabilities')
              .mockResolvedValue({
                modelAliases: {},
                agentAliases: new Set(),
                pluginCollections: {},
              });
            let written = new Map(
              workflows.map((workflow, at) => [
                `called-${at}`,
                WRITTEN[workflow.written ?? ''] ?? {},
              ]),
            );
            jest
              .mocked(localMetadata.readPipelineLocalMetadata)
              .mockImplementation(({ value }) => written.get(value) ?? {});
            const executionsDir = join(dataRoot, 'pipeline-executions');
            const children = new PipelineOwnerChildren(executionId, () =>
              Promise.resolve({ executionsDir } as never),
            );
            const release = expectDaemonPipelineHostSteps(executionId, {
              executionsDir,
              hostSteps: {
                context: {
                  pipelineId: 'report',
                  executionContext: 'personal',
                  initiator,
                },
                actions: {
                  run: () =>
                    Promise.reject(new Error('No host step runs here.')),
                },
              },
            });
            let caller: string | null = null;
            const start = async (
              { id, locator }: (typeof workflows)[number],
              at: number,
              from: string | null,
            ): Promise<void> => {
              await children.answer(
                {
                  ask: 'start',
                  childExecutionId: id,
                  pipelineId: `called-${at}`,
                  locator: locator ?? {
                    type: 'stored',
                    source: 'user',
                    value: `called-${at}`,
                  },
                  document: JSON.stringify(REPORT),
                },
                { childExecutionId: from },
                { ...SCOPE, executionContext: 'personal', folder: dataRoot },
              );
              expect(children.has(id)).toBe(true);
            };
            try {
              for (const [at, workflow] of workflows.entries()) {
                await start(workflow, at, caller);
                caller = workflow.id;
              }
              const [first] = workflows;
              if (startsAgain !== undefined && first) {
                await pauseScheduleRun(dataRoot, first.id, initiator);
                const path = join(executionsDir, `${first.id}.json`);
                const state = JSON.parse(
                  await readFile(path, 'utf8'),
                ) as object;
                await writeFile(
                  path,
                  JSON.stringify({
                    ...state,
                    parent_execution_id: executionId,
                    execution_context: 'personal',
                  }),
                );
                written = new Map([['called-0', WRITTEN[startsAgain] ?? {}]]);
                await start(first, 0, null);
              }
            } finally {
              children.close();
              release();
            }
            return caller ?? undefined;
          };
        const callsAnotherWorkflow = calls([
          { id: CHILD_ID, written: 'a person wrote' },
        ]);
        const RERUN_ID = '00000000-0000-4000-8000-000000003167';
        const isRunAgain: Meanwhile = async ({
          dataRoot,
          executionId,
          initiator,
        }) => {
          await pauseScheduleRun(dataRoot, executionId, initiator);
          await askedOfApp(() =>
            rerunPipelineExecutionFromMain({
              executionId,
              rerunExecutionId: RERUN_ID,
              getWindow: () => null,
            }),
          );
          return RERUN_ID;
        };

        const BOT_CHAT = {
          projectId: projectIdForCustomBotId(BOT),
          worktreeId: 'bot-task',
          chatId: 'bot-chat',
        };
        const resumedByBot: Meanwhile = async ({
          dataRoot,
          executionId,
          initiator,
        }) => {
          const paused = await pauseScheduleRun(
            dataRoot,
            executionId,
            initiator,
          );
          await noteTurnContinuesRun(executionId, BOT_CHAT);
          await paused.resume('a Bot');
        };
        const BEHIND: Readonly<Record<string, Meanwhile>> = {
          'the Bot resumed it': resumedByBot,
          'the Bot resumed the run that called it': async (run) => {
            await resumedByBot(run);
            const called = await pauseScheduleRun(
              run.dataRoot,
              CHILD_ID,
              run.initiator,
            );
            await called.isCalledBy(run.executionId, { stopped: true });
            return CHILD_ID;
          },
          'the Bot started it over': async ({
            dataRoot,
            executionId,
            initiator,
          }) => {
            const paused = await pauseScheduleRun(
              dataRoot,
              executionId,
              initiator,
            );
            const route = jest
              .spyOn(daemonRoutes, 'resolvePipelineDaemonRoute')
              .mockImplementation(async () => {
                await paused.startOver(RERUN_ID);
                throw new Error('It runs there.');
              });
            await rerunPipelineExecutionFromMain({
              executionId,
              rerunExecutionId: RERUN_ID,
              turnChat: BOT_CHAT,
              getWindow: () => null,
            });
            expect(route).toHaveBeenCalled();
            return RERUN_ID;
          },
          'the Bot last wrote its workflow': async ({
            dataRoot,
            executionId,
            initiator,
          }) => {
            jest
              .mocked(localMetadata.readPipelineLocalMetadata)
              .mockReturnValue({
                agentAuthor: {
                  chat: BOT_CHAT,
                  recordedAt: LATER,
                  botModeOrigins: [BOT],
                },
              });
            await pauseScheduleRun(dataRoot, executionId, initiator);
          },
          'the Bot wrote its workflow, which is deleted during the run':
            async ({ dataRoot, executionId, initiator }) => {
              const metadata = jest
                .mocked(localMetadata.readPipelineLocalMetadata)
                .mockReturnValue({
                  agentAuthor: {
                    chat: BOT_CHAT,
                    recordedAt: LATER,
                    botModeOrigins: [BOT],
                  },
                });
              await noteWorkflowWriter(executionId, 'report');
              metadata.mockReturnValue({});
              jest
                .mocked(personApproval.storedUserPipeline)
                .mockReturnValue(undefined);
              await pauseScheduleRun(dataRoot, executionId, initiator);
            },
          "the Bot's own schedule resumed it": async ({
            dataRoot,
            executionId,
            initiator,
          }) => {
            const paused = await pauseScheduleRun(
              dataRoot,
              executionId,
              initiator,
            );
            const resumed = jest
              .spyOn(resumes, 'resumePipelineExecutionFromMain')
              .mockImplementation(async () => {
                await paused.resume('a Bot');
                return {
                  status: 'started',
                  state: { id: executionId },
                } as never;
              });
            await automationService.getAutomationsService()['executeAction']({
              version: 1,
              id: 'resume-schedule',
              name: 'Resume the report',
              enabled: true,
              executionContext: 'personal',
              schedule: { kind: 'one_time', runAt: LATER, timezone: 'local' },
              action: {
                type: 'pipeline_execution_resume',
                executionId,
                statusReasonIds: [],
                provider: 'claude',
                purpose: 'usage_limit_resume',
                pipelineName: 'Report',
              },
              agentAuthor: {
                chat: BOT_CHAT,
                recordedAt: LATER,
                botModeOrigins: [BOT],
              },
              createdAt: LATER,
              updatedAt: LATER,
              failureCount: 0,
            });
            expect(resumed).toHaveBeenCalled();
          },
        };
        it.each(
          (
            [
              { botMode: 'decides-small-things', runs: 'ask' },
              { botMode: 'autopilot', runs: 'full-access' },
            ] as const
          ).flatMap((mode) =>
            ON.flatMap((row) =>
              Object.keys(BEHIND).map((what) => ({ ...row, ...mode, what })),
            ),
          ),
        )(
          'its workflow run sends in $runs in a Full access chat on $on when $what on $botMode',
          async ({ place, botMode, runs, what }) => {
            const endTurn = holdStatedDaemonTurn(BOT_CHAT, 'full-access', {
              kind: 'set',
              origins: [BOT],
            });
            try {
              await expect(
                sendsAfter(place, BEHIND[what], false, {
                  maker: 'an agent',
                  botMode,
                }),
              ).resolves.toBe(runs);
            } finally {
              endTurn();
            }
          },
          60_000,
        );

        it.each(
          (
            [
              { botMode: 'decides-small-things', runs: 'ask' },
              { botMode: 'autopilot', runs: 'full-access' },
            ] as const
          ).flatMap((mode) =>
            ON.flatMap((row) =>
              (['a Bot', 'a Bot, changed by an agent'] as const).flatMap(
                (maker) =>
                  ['stays', 'is deleted', "can't be read"].map((then) => ({
                    ...row,
                    ...mode,
                    maker,
                    then,
                    sent:
                      row.place.inProject ||
                      mode.runs === 'full-access' ||
                      row.place.agent === 'claude'
                        ? mode.runs
                        : undefined,
                  })),
              ),
            ),
          ),
        )(
          'made by $maker on $botMode, its workflow run may send in $runs and sends in $sent in a Full access chat on $on after a person saved the workflow when the schedule $then during the run',
          async ({ place, maker, botMode, sent, then }) => {
            const mode = await sendsAfter(
              place,
              () => {
                if (then === "can't be read")
                  jest
                    .spyOn(
                      automationService.getAutomationsService(),
                      'savedSchedule',
                    )
                    .mockRejectedValue(new Error('It cannot be read.'));
                return Promise.resolve();
              },
              then === 'is deleted',
              { maker, botMode, savedSince: true },
            );
            expect(mode).toBe(sent);
          },
          60_000,
        );

        const UNREAD: Readonly<Record<string, Meanwhile>> = {
          "the workflow's record can't be read": async ({
            dataRoot,
            executionId,
            initiator,
          }) => {
            await pauseScheduleRun(dataRoot, executionId, initiator);
            jest
              .spyOn(localMetadata, 'isPipelineLocalMetadataReadable')
              .mockReturnValue(false);
          },
          'a person started it over and its record of Bots is damaged': async ({
            dataRoot,
            executionId,
            initiator,
          }) => {
            const paused = await pauseScheduleRun(
              dataRoot,
              executionId,
              initiator,
            );
            await noteBotsBehindRun(executionId, [BOT]);
            const folder =
              await workerHost.pipelineExecutionFolder(executionId);
            await appendFile(join(folder, 'host', 'bots-behind'), '["bot_');
            jest
              .spyOn(daemonRoutes, 'resolvePipelineDaemonRoute')
              .mockImplementation(async () => {
                await paused.startOver(RERUN_ID);
                throw new Error('It runs there.');
              });
            await rerunPipelineExecutionFromMain({
              executionId,
              rerunExecutionId: RERUN_ID,
              getWindow: () => null,
            });
            return RERUN_ID;
          },
        };
        it.each(
          ON.flatMap((row) =>
            Object.keys(UNREAD).map((what) => ({ ...row, what })),
          ),
        )(
          'its workflow run sends in ask in a Full access chat on $on when $what',
          async ({ place, what }) => {
            await expect(sendsAfter(place, UNREAD[what])).resolves.toBe('ask');
          },
          60_000,
        );

        const agentWrote = 'an agent wrote';
        const personWrote = 'a person wrote';
        const CALLED: readonly {
          readonly what: string;
          readonly meanwhile: Meanwhile;
        }[] = [
          ...Object.keys(WRITTEN).map((written) => ({
            what: `that ${written}`,
            meanwhile: calls([{ id: CHILD_ID, written }]),
          })),
          {
            what: 'that an agent wrote and a called workflow calls',
            meanwhile: calls([
              { id: CHILD_ID, written: personWrote },
              { id: INNER_ID, written: agentWrote },
            ]),
          },
          {
            what: 'that a person wrote and a workflow of an agent calls',
            meanwhile: calls([
              { id: CHILD_ID, written: agentWrote },
              { id: INNER_ID, written: personWrote },
            ]),
          },
          {
            what: 'that comes with the app',
            meanwhile: calls([
              {
                id: CHILD_ID,
                locator: {
                  type: 'stored',
                  source: 'bundled',
                  value: 'called-0',
                },
              },
            ]),
          },
          {
            what: 'from a file of the project',
            meanwhile: calls([
              {
                id: CHILD_ID,
                locator: { type: 'file', value: '/repo/pipelines/report.yaml' },
              },
            ]),
          },
          {
            what: 'that an agent wrote, starts again and is a workflow of a person by now',
            meanwhile: calls(
              [{ id: CHILD_ID, written: agentWrote }],
              personWrote,
            ),
          },
          {
            what: 'that a person wrote and that starts again',
            meanwhile: calls(
              [{ id: CHILD_ID, written: personWrote }],
              personWrote,
            ),
          },
        ];
        it.each(
          CALLED.flatMap((called, turn) =>
            PICKS.map((picked, at) => ({
              ...nth(ON, turn + at * 2),
              ...called,
              picked,
            })),
          ),
        )(
          'on $on with $picked picked, a called workflow $what sends in the mode of its chat',
          async ({ place, picked, meanwhile }) => {
            await expect(
              sendsAfter(place, meanwhile, false, { picked }),
            ).resolves.toBe('full-access');
          },
          60_000,
        );

        const COPIES: readonly {
          readonly what: string;
          readonly start: Starter;
          readonly meanwhile: Meanwhile;
        }[] = [
          {
            what: 'a workflow that a run of an agent calls',
            start: 'by an agent',
            meanwhile: callsAnotherWorkflow,
          },
          {
            what: 'a workflow that its run calls after a restart',
            start: 'on time',
            meanwhile: (run) => {
              run.appRestarts();
              return callsAnotherWorkflow(run);
            },
          },
          {
            what: 'its run when an agent runs it again',
            start: 'on time',
            meanwhile: isRunAgain,
          },
          {
            what: 'a run of an agent when a person runs it again',
            start: 'by an agent',
            meanwhile: isRunAgain,
          },
          {
            what: 'its run when a person runs it again after a restart',
            start: 'on time',
            meanwhile: (run) => {
              run.appRestarts();
              return isRunAgain(run);
            },
          },
        ];
        it.each(COPIES.map((copy, at) => ({ ...nth(ON, at), ...copy })))(
          'sends in the mode of its chat on $on with full-access picked from $what',
          async ({ place, start, meanwhile }) => {
            await expect(
              sendsAfter(place, meanwhile, false, {
                start,
                picked: 'full-access',
              }),
            ).resolves.toBe('full-access');
          },
          60_000,
        );

        describe('through a workflow run that stops and goes on', () => {
          type Between =
            | 'nothing'
            | 'the app restarts'
            | 'a person resumes it'
            | 'a person resumes it after a restart'
            | 'an agent resumes it'
            | 'an agent resumes it after a restart'
            | 'an agent resumes it in an older core-daemon after a restart'
            | 'a person resumes it twice after a restart'
            | 'an older core-daemon resumes it after a restart'
            | 'an older core-daemon resumes it after a restart and loses its starter'
            | 'a person and then an older core-daemon resume it after a restart'
            | 'an older core-daemon resumes it after a restart and then its owner does'
            | 'an agent and then a person resume it after a restart'
            | 'a person resumes it after a restart with a changed workflow'
            | 'a person resumes it after a restart with a changed called workflow'
            | 'a person resumes it after a restart with a changed schedule'
            | 'an older core-daemon resumes it while the app is closed'
            | 'an older core-daemon resumes it while the app is closed and loses its starter'
            | 'an older core-daemon resumes it while the app is closed and then its owner does'
            | 'a Bot resumes it'
            | 'a Bot resumes it after a restart'
            | 'a person resumes it with no record of its start'
            | 'a person resumes it after a restart with no record of its start'
            | 'a person resumes it after a restart with a damaged record'
            | 'a person resumes it after a restart with the record of another run'
            | 'a person resumes it and its saved run cannot be read';
          const KEEPS: readonly Between[] = [
            'nothing',
            'the app restarts',
            'a person resumes it',
            'a person resumes it after a restart',
            'a person resumes it twice after a restart',
          ];
          const LOSES: readonly Between[] = [
            'an agent resumes it',
            'an agent resumes it after a restart',
            'an agent resumes it in an older core-daemon after a restart',
            'an older core-daemon resumes it after a restart',
            'an older core-daemon resumes it after a restart and loses its starter',
            'a person and then an older core-daemon resume it after a restart',
            'an older core-daemon resumes it after a restart and then its owner does',
            'an agent and then a person resume it after a restart',
            'a person resumes it after a restart with a changed workflow',
            'a person resumes it after a restart with a changed called workflow',
            'a person resumes it after a restart with a changed schedule',
            'an older core-daemon resumes it while the app is closed',
            'an older core-daemon resumes it while the app is closed and loses its starter',
            'an older core-daemon resumes it while the app is closed and then its owner does',
            'a Bot resumes it',
            'a Bot resumes it after a restart',
            'a person resumes it with no record of its start',
            'a person resumes it after a restart with no record of its start',
            'a person resumes it after a restart with a damaged record',
            'a person resumes it after a restart with the record of another run',
            'a person resumes it and its saved run cannot be read',
          ];
          const workflowOf = (...steps: readonly object[]): object => ({
            name: 'Report',
            on: { dispatch: {} },
            jobs: { main: { steps } },
          });
          const SEND = {
            id: 'send',
            uses: 'builtin/send-agent-message',
            with: { project_id: 'project-1', chat_id: 'chat', text: TEXT },
          };
          const CALL = {
            id: 'call',
            uses: 'builtin/run-pipeline',
            with: { pipeline: 'called' },
          };

          const goesOnAndSends = async ({
            place: { agent, inProject },
            start,
            claims,
            between,
            picked,
          }: {
            readonly place: (typeof PLACES)[number];
            readonly start: Starter;
            readonly claims: boolean;
            readonly between: Between;
            readonly picked: 'full-access' | undefined;
          }): Promise<{
            readonly mode: string | undefined;
            readonly forPerson: boolean;
          }> => {
            let ran: Awaited<ReturnType<typeof goesOnAndSends>> | undefined;
            const stored = new Map([
              ['report', workflowOf(CALL, SEND)],
              ['called', workflowOf(SEND)],
            ]);
            await withSchedule(
              { agent, owner: PERSONAL, inProject, chatMode: 'full-access' },
              async ({ host }) => {
                jest.mocked(schedules.isProvenNow).mockRestore();
                readsSavedMode(host);
                jest
                  .spyOn(secretBindings, 'buildPipelineSecretBindings')
                  .mockResolvedValue([]);
                jest
                  .spyOn(localMetadata, 'readPipelineLocalMetadata')
                  .mockReturnValue({});
                jest
                  .spyOn(personApproval, 'storedUserPipeline')
                  .mockImplementation((id) => {
                    const content = stored.get(id);
                    return (content && { revision: 1, content }) as never;
                  });
                const { workflow, appRestarts, change } = await startSchedule({
                  maker: 'a person',
                  start,
                  bot: BOT,
                  projectDefault: 'full-access',
                  pipeline: stored.get('report'),
                  action: {
                    type: 'worktree_pipeline',
                    target: { kind: 'global' },
                    pipelineId: 'report',
                    pipelineSource: 'user',
                  },
                  chat: {
                    providerType: agent,
                    executionHarness: agent,
                    model: MODELS[agent],
                    deferredToolsAllowed: true,
                    planMode: false,
                  },
                });
                if (!workflow?.initiator || workflow.executionId === undefined)
                  throw new Error('The schedule started no workflow.');
                const { executionId, initiator } = workflow;
                const paused = await pauseScheduleRun(
                  host.dataRoot,
                  executionId,
                  initiator,
                );
                const appWasClosed = between.includes(
                  'while the app is closed',
                );
                if (appWasClosed || between.includes('restart')) appRestarts();
                if (between.endsWith('changed workflow'))
                  stored.set('report', workflowOf(SEND, CALL));
                if (between.endsWith('changed called workflow'))
                  stored.set('called', workflowOf(SEND, SEND));
                if (between.endsWith('changed schedule')) change();
                if (between.endsWith('no record of its start'))
                  await paused.change({ startedWithoutAgent: undefined });
                if (between.endsWith('damaged record'))
                  await paused.change({ startedWithoutAgent: true });
                if (between.endsWith('record of another run'))
                  await paused.change({ startedWithoutAgent: 'f'.repeat(64) });
                if (between.includes('older core-daemon') && !appWasClosed) {
                  const route = jest
                    .spyOn(daemonRoutes, 'resolvePipelineDaemonRoute')
                    .mockRejectedValue(new Error('It resumes there.'));
                  await expect(
                    resumePipelineExecutionFromMain({
                      executionId,
                      initiationSource: 'automation',
                      persistInitiationSource: true,
                      getWindow: () => null,
                    }),
                  ).rejects.toThrow('It resumes there.');
                  expect(route).toHaveBeenCalled();
                } else if (between.startsWith('an agent'))
                  await paused.resume('an agent');
                else if (between.startsWith('a Bot'))
                  await paused.resume('a Bot');
                if (between.includes('a person'))
                  await paused.resume('a person');
                if (between.includes('twice')) await paused.resume('a person');
                if (between.includes('an older core-daemon resume'))
                  await paused.resumedByOlderDaemon(
                    between.endsWith('loses its starter') ? 'lost' : 'kept',
                  );
                if (between.endsWith('its owner does'))
                  await paused.resume('a person');
                if (between.endsWith('cannot be read')) await paused.damage();
                const forPerson = await isPersonsRun(executionId, initiator);
                const step = {
                  executionId,
                  pipelineId: 'report',
                  stepId: 'send',
                };
                let refused = false;
                await runLiveSendStep(
                  { executionId, stepId: 'send' },
                  new AbortController().signal,
                  () =>
                    sendAsAgent(
                      PERSONAL,
                      'a workflow',
                      claims ? [] : undefined,
                      'the workflow',
                      MESSAGE_ID,
                      picked && { version: 1, approvalMode: picked },
                      step,
                    ),
                ).catch((error: unknown) => {
                  if (!isRefusal(error)) throw error;
                  refused = true;
                });
                for (
                  let tries = 0;
                  !refused && host.binds.length === 0 && tries < 250;
                  tries += 1
                )
                  await new Promise((resolve) => setTimeout(resolve, 10));
                const [bound] = host.binds;
                ran = { mode: bound?.[0].launch?.approval.mode, forPerson };
                if (bound) {
                  host.finish(bound[0].turnId);
                  await host.settled();
                }
              },
            );
            if (!ran) throw new Error('The schedule was not tried.');
            return ran;
          };
          const RUNS = ON.flatMap((row) =>
            [true, false]
              .filter(
                (claims) =>
                  claims ||
                  row.place.agent === 'claude' ||
                  !row.place.inProject,
              )
              .flatMap((claims) =>
                (claims ? PICKS : [undefined]).map((picked) => ({
                  ...row,
                  claims,
                  picked,
                })),
              ),
          );

          it.each(
            RUNS.flatMap((row) =>
              KEEPS.map((between) => ({ ...row, between })),
            ),
          )(
            "started by a person, sends in the mode of its chat on $on with $picked picked and stays a person's run after $between (says that no Bot is behind it: $claims)",
            async (run) => {
              await expect(
                goesOnAndSends({ ...run, start: 'on time' }),
              ).resolves.toEqual({ mode: 'full-access', forPerson: true });
            },
            60_000,
          );

          it.each([
            ...RUNS.flatMap((row) =>
              LOSES.map((between) => ({
                ...row,
                between,
                start: 'on time' as const,
                mode: !between.endsWith('cannot be read')
                  ? 'full-access'
                  : row.claims || row.place.agent === 'claude'
                    ? 'ask'
                    : undefined,
              })),
            ),
            ...RUNS.flatMap((row) =>
              KEEPS.map((between) => ({
                ...row,
                between,
                start: 'by an agent' as const,
                mode: 'full-access',
              })),
            ),
          ])(
            "started $start, its message in a Full access chat gets the mode $mode on $on with $picked picked and isn't a person's run after $between (says that no Bot is behind it: $claims)",
            async ({ mode, ...run }) => {
              await expect(goesOnAndSends(run)).resolves.toEqual({
                mode,
                forPerson: false,
              });
            },
            60_000,
          );
        });

        type Retrier = 'a person' | 'an agent';
        const pressRetry = (
          by: Retrier,
          part: RetriedPart,
          executionId: string,
        ): Promise<void> => {
          const asked = {
            ...(by === 'a person' && { keepsStarter: true as const }),
            getWindow: (): null => null,
          };
          return askedOfApp(() =>
            part === 'the run'
              ? retryPipelineExecutionFromMain({ executionId, ...asked })
              : retryMatrixJobFromMain({
                  request: { executionId, jobId: 'main', mode: 'failed' },
                  ...asked,
                }),
          );
        };
        const isRetried =
          (
            by: Retrier,
            part: RetriedPart,
            {
              restart = false,
              first,
              inOlderDaemon = false,
              resumed,
              then,
            }: {
              readonly restart?: boolean;
              readonly first?: (
                run: Awaited<ReturnType<typeof failScheduleRun>>,
              ) => Promise<void> | void;
              readonly inOlderDaemon?: boolean;
              readonly resumed?: 'now' | 'after a restart';
              readonly then?: Meanwhile;
            } = {},
          ): Meanwhile =>
          async (run) => {
            const { dataRoot, executionId, initiator, appRestarts } = run;
            const failed = await failScheduleRun(
              dataRoot,
              executionId,
              initiator,
            );
            if (restart) appRestarts();
            await first?.(failed);
            await pressRetry(by, part, executionId);
            await failed.retry(
              inOlderDaemon ? 'an older core-daemon' : by,
              part,
            );
            if (resumed === 'after a restart') appRestarts();
            if (resumed) await failed.resume('a person');
            return then?.(run);
          };
        const PARTS = ['the run', 'its matrix job'] as const;
        const RETRY_KEEPS: readonly {
          readonly what: string;
          readonly meanwhile: Meanwhile;
        }[] = PARTS.flatMap((part) => [
          {
            what: `a person retries ${part}`,
            meanwhile: isRetried('a person', part),
          },
          {
            what: `a person retries ${part} after a restart`,
            meanwhile: isRetried('a person', part, { restart: true }),
          },
          {
            what: `a person retries ${part} and the app restarts`,
            meanwhile: isRetried('a person', part, {
              then: ({ appRestarts }) => {
                appRestarts();
                return Promise.resolve();
              },
            }),
          },
          {
            what: `a person retries ${part} and resumes it`,
            meanwhile: isRetried('a person', part, { resumed: 'now' }),
          },
          {
            what: `a person retries ${part} and resumes it after a restart`,
            meanwhile: isRetried('a person', part, {
              resumed: 'after a restart',
            }),
          },
          {
            what: `a person retries ${part} and it calls a workflow`,
            meanwhile: isRetried('a person', part, {
              then: (run) => callsAnotherWorkflow(run),
            }),
          },
        ]);
        const changesWorkflow = (): void => {
          jest.mocked(personApproval.storedUserPipeline).mockReturnValue({
            revision: 2,
            content: {
              ...REPORT,
              jobs: {
                main: {
                  steps: [
                    ...REPORT.jobs.main.steps,
                    { id: 'added', run: 'true' },
                  ],
                },
              },
            },
          });
        };
        const RETRY_LOSES: typeof RETRY_KEEPS = PARTS.flatMap((part) => [
          ...[false, true].flatMap((restart) => {
            const when = restart ? ' after a restart' : '';
            return [
              {
                what: `an agent retries ${part}${when}`,
                meanwhile: isRetried('an agent', part, { restart }),
              },
              {
                what: `an agent retries ${part}${when} and then a person resumes it`,
                meanwhile: isRetried('an agent', part, {
                  restart,
                  resumed: 'now',
                }),
              },
              {
                what: `a person retries ${part}${when}, which an agent resumed before`,
                meanwhile: isRetried('a person', part, {
                  restart,
                  first: (run) => run.change({ startedWithoutAgent: false }),
                }),
              },
              {
                what: `a person retries ${part}${when}, which an older core-daemon resumed before`,
                meanwhile: isRetried('a person', part, {
                  restart,
                  first: (run) => run.resumedByOlderDaemon('kept'),
                }),
              },
              {
                what: `a person retries ${part}${when} with no record of its start`,
                meanwhile: isRetried('a person', part, {
                  restart,
                  first: (run) =>
                    run.change({ startedWithoutAgent: undefined }),
                }),
              },
            ];
          }),
          {
            what: `a person retries ${part} in an older core-daemon after a restart`,
            meanwhile: isRetried('a person', part, {
              restart: true,
              inOlderDaemon: true,
            }),
          },
          {
            what: `a person retries ${part} after a restart with a damaged record`,
            meanwhile: isRetried('a person', part, {
              restart: true,
              first: (run) => run.change({ startedWithoutAgent: true }),
            }),
          },
          {
            what: `a person retries ${part} after a restart with the record of another run`,
            meanwhile: isRetried('a person', part, {
              restart: true,
              first: (run) =>
                run.change({ startedWithoutAgent: 'f'.repeat(64) }),
            }),
          },
          {
            what: `a person retries ${part} after a restart with a changed workflow`,
            meanwhile: isRetried('a person', part, {
              restart: true,
              first: changesWorkflow,
            }),
          },
          {
            what: `an agent retries ${part} and it calls a workflow`,
            meanwhile: isRetried('an agent', part, {
              then: (run) => callsAnotherWorkflow(run),
            }),
          },
          {
            what: `a person retries ${part} after a restart and it calls a workflow`,
            meanwhile: isRetried('a person', part, {
              restart: true,
              then: (run) => callsAnotherWorkflow(run),
            }),
          },
        ]);
        const isTriedAgainByTheApp: Meanwhile = async ({
          dataRoot,
          executionId,
          initiator,
          appRestarts,
        }) => {
          const paused = await pauseScheduleRun(
            dataRoot,
            executionId,
            initiator,
          );
          appRestarts();
          jest
            .spyOn(workerHost, 'sendUnsentPipelineCancels')
            .mockResolvedValue(undefined);
          type Runtime = Parameters<typeof startPipelineTransientRetries>[0];
          const start: jest.MockedFunction<
            Runtime['pipelineTransientRetries']['start']
          > = jest.fn();
          startPipelineTransientRetries(
            { pipelineTransientRetries: { start } } as unknown as Runtime,
            () => null,
          );
          const [retries] = start.mock.calls[0] ?? [];
          if (!retries) throw new Error('The automatic retries did not start.');
          await askedOfApp(() =>
            retries.resume({
              executionId,
              initiationSource: 'automation',
              persistInitiationSource: true,
              getWindow: () => null,
            }),
          );
          await paused.resume('a person');
        };

        it.each(
          ON.flatMap((row) =>
            RETRY_KEEPS.flatMap((retry) =>
              PICKS.map((picked) => ({ ...row, ...retry, picked })),
            ),
          ),
        )(
          'once its run failed, sends in the mode of its chat on $on with $picked picked after $what',
          async ({ place, picked, meanwhile }) => {
            await expect(
              sendsAfter(place, meanwhile, false, { picked }),
            ).resolves.toBe('full-access');
            expect(personsRun).toBe(false);
          },
          60_000,
        );

        it.each(
          ON.filter(({ place }) => place.agent === 'claude').flatMap((row) =>
            RETRY_LOSES.flatMap((retry) =>
              PICKS.map((picked) => ({ ...row, ...retry, picked })),
            ),
          ),
        )(
          'once its run failed, still sends in the mode of its chat on $on with $picked picked after $what',
          async ({ place, picked, meanwhile }) => {
            await expect(
              sendsAfter(place, meanwhile, false, { picked }),
            ).resolves.toBe('full-access');
            expect(personsRun).toBe(false);
          },
          60_000,
        );

        it.each(
          ON.filter(({ place }) => place.agent === 'claude').flatMap((row) =>
            RETRY_KEEPS.map((retry) => ({ ...row, ...retry })),
          ),
        )(
          'once its run failed, sends in the mode of its chat on $on after $what when an agent started it',
          async ({ place, meanwhile }) => {
            await expect(
              sendsAfter(place, meanwhile, false, {
                start: 'by an agent',
                picked: 'full-access',
              }),
            ).resolves.toBe('full-access');
            expect(personsRun).toBe(false);
          },
          60_000,
        );

        it.each(
          ON.flatMap((row) =>
            PICKS.flatMap((picked) =>
              (['on time', 'by an agent'] as const).map((start) => ({
                ...row,
                picked,
                start,
              })),
            ),
          ),
        )(
          'started $start, sends in the mode of its chat on $on with $picked picked after the app tries it again by itself after a restart',
          async ({ place, picked, start }) => {
            await expect(
              sendsAfter(place, isTriedAgainByTheApp, false, {
                start,
                picked,
              }),
            ).resolves.toBe('full-access');
            expect(personsRun).toBe(start === 'on time');
          },
          60_000,
        );

        const savedCall =
          (
            by: 'nobody' | 'a person' | 'an agent',
            again?: 'and starts again',
          ): Meanwhile =>
          async (run) => {
            const { dataRoot, executionId, initiator } = run;
            if (by !== 'nobody')
              await (
                await pauseScheduleRun(dataRoot, executionId, initiator)
              ).resume(by);
            const callerFile = join(
              dataRoot,
              'pipeline-executions',
              `${executionId}.json`,
            );
            const now =
              by === 'nobody'
                ? initiator
                : (
                    JSON.parse(await readFile(callerFile, 'utf8')) as {
                      initiator: typeof initiator;
                    }
                  ).initiator;
            await callsAnotherWorkflow(run);
            const child = await pauseScheduleRun(dataRoot, CHILD_ID, now);
            await child.isCalledBy(executionId, {
              stopped: again !== undefined,
            });
            if (again) {
              await child.change({ startedWithoutAgent: false });
              await calls([{ id: CHILD_ID, written: 'a person wrote' }])(run);
            }
            return CHILD_ID;
          };
        const savedRerun =
          (
            by: 'nobody' | 'an agent',
            then?: 'a person resumes it' | 'a person runs it once more',
          ): Meanwhile =>
          async ({ dataRoot, executionId, initiator }) => {
            const paused = await pauseScheduleRun(
              dataRoot,
              executionId,
              initiator,
            );
            if (by !== 'nobody') await paused.resume(by);
            for (const rerunExecutionId of then === 'a person runs it once more'
              ? [INNER_ID, RERUN_ID]
              : [RERUN_ID])
              await askedOfApp(() =>
                rerunPipelineExecutionFromMain({
                  executionId,
                  rerunExecutionId,
                  getWindow: () => null,
                }),
              );
            const again = await paused.startOver(RERUN_ID);
            if (then === 'a person resumes it') await again.resume('a person');
            return RERUN_ID;
          };
        const SAVED_COPIES: readonly {
          readonly what: string;
          readonly meanwhile: Meanwhile;
          readonly forPerson: boolean;
        }[] = [
          {
            what: 'a workflow it calls, while it never stopped',
            meanwhile: savedCall('nobody'),
            forPerson: true,
          },
          {
            what: 'a workflow it calls after a person resumed it',
            meanwhile: savedCall('a person'),
            forPerson: false,
          },
          {
            what: 'a workflow it calls that starts again after a person resumed it',
            meanwhile: savedCall('a person', 'and starts again'),
            forPerson: false,
          },
          {
            what: 'a workflow it calls after an agent resumed it outside the app',
            meanwhile: savedCall('an agent'),
            forPerson: false,
          },
          {
            what: 'its rerun by a person',
            meanwhile: savedRerun('nobody'),
            forPerson: false,
          },
          {
            what: 'its second rerun by a person',
            meanwhile: savedRerun('nobody', 'a person runs it once more'),
            forPerson: false,
          },
          {
            what: 'its rerun by a person after an agent resumed it outside the app',
            meanwhile: savedRerun('an agent'),
            forPerson: false,
          },
          {
            what: 'its rerun by a person that stopped and has no record of its own',
            meanwhile: savedRerun('nobody', 'a person resumes it'),
            forPerson: false,
          },
        ];
        it.each(
          ON.flatMap((row) =>
            SAVED_COPIES.flatMap((copy) =>
              PICKS.map((picked) => ({
                ...row,
                ...copy,
                picked,
              })),
            ),
          ),
        )(
          "as core-daemon saves it, on $on with $picked picked, $what sends in the mode of its chat (is a person's run: $forPerson)",
          async ({ place, picked, meanwhile, forPerson }) => {
            await expect(
              sendsAfter(place, meanwhile, false, { picked }),
            ).resolves.toBe('full-access');
            expect(personsRun).toBe(forPerson);
          },
          60_000,
        );
      });
    });
  });
}
