import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import * as approvalAuthority from '../lib/chat-turn-approval-authority';
import { CoreChatMessageSendParamsSchema } from '@canopy/protocol/canopy-core';
import { withDaemonBotHarness } from './daemon-bot-send-suite';
import { UNRUN_MESSAGE } from '../lib/unrun-message-refusal';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import type * as SessionModule from '@canopy/core-runtime/node/agent/session';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type * as TurnRunsModule from '../agent-runs/turn-runs';
import type * as ProviderAuthState from '../auth/provider-auth-state';
import type * as ResolveWorktreeModule from '../lib/resolve-worktree';
import type * as DispatchAuthorizationModule from '../services/chat-dispatch-authorization';
import type * as AppAdvisorChatServiceModule from '../app-advisor/chat-service';
import type * as ApprovalModeResolutionModule from '../lib/approval-mode-resolution';
import { sendToWindowDetailed } from '../lib/window-send';
import type * as ChatTabsReaderModule from '../lib/chat-tabs-reader';
import * as liveModes from '../approvals/live-approval-modes';
import * as agentHostRoute from '@canopy/desktop-shared/node/agent-host-route/selector';
import { installPreferencesNormalizationEnvironment } from '@canopy/desktop-shared/node/preferences/normalization-environment';
import { ELECTRON_PREFERENCES_MODEL_FACTS } from '../lib/preferences-model-facts';
import {
  IPC_CHANNELS,
  initModelHarnessAssignments,
  type AppAdvisorRendererToolRequest,
  type ChatSendMessageRequest,
  type PersistedChatTab,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  markModelHarnessAssignmentsRead,
  markModelHarnessAssignmentsUnread,
  resetModelHarnessReadStateForTests,
  setModelHarnessAssignmentsReader,
} from '../models/model-harness-read-state';
import { registerIpcHandler } from '../ipc/register';
import { registerChatHandlers } from '../ipc/chat';
import {
  registerAppAdvisorHandlers,
  setRemoteAppAdvisorWindowHostResolver,
} from '../ipc/app-advisor';
import { isRemoteTurn } from '../remote-control/host/remote-turn';
import { turnBotModeOrigins } from '../bots/bot-mode-origins';
import * as accountPreflight from '../automations/automation-account-preflight';
import { chatTurnApprovalRevision } from '../agent-runs/turn-approval-revision';
import { getBotRegistryStore } from '../bots/store-runtime';
import * as daemonBotsRoute from '../lib/daemon-bots-route';
import * as senderContext from '../agent-messaging/sender-context';
import * as sendOrchestration from '../agent-messaging/send-orchestration';
import { runAsHostedBotDelivery } from '../app-advisor/hosted-bot-turn';
import * as hostedBotWatcher from '../app-advisor/hosted-bot-watcher';
import { projectHostedTurnSettings } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { type BotId } from '@canopy/protocol/chat-targets';
import {
  CORE_CHAT_HOSTED_TURN_BILLING_REVISION,
  CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
  CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION,
  CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION,
  CoreChatHostedTurnSettingsGetResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  dispatchRemoteChatSend,
  REMOTE_SEND_REVOKED_REASON,
  REMOTE_SEND_UNCONFIRMED_REASON,
} from '../canopy-runtime/remote-chat-command-send';
import { buildLaunchIntent } from '../canopy-runtime/daemon-chat-send-launch';
import { resetComposerAttemptsForTests } from '../canopy-runtime/local-composer-press';
import * as globalPluginOverlay from '../plugins/global-plugin-overlay';
import * as discovery from '../project-discovery/runtime-state';
import { AUTOMATION_CHAT_WAIT } from '../services/automation-chat-turns';
import * as ingress from '../services/active-chat-input';
import { deliverWatcherMessageToChat } from '../services/watcher-chat-delivery';
import {
  closeMainHostedTurn,
  installMainHostedTurnDaemonClient,
  openMainHostedTurn,
  resetMainHostedTurnsForTests,
  runningMainHostedTurn,
  type MainHostedTurnClaimFields,
  type MainHostedTurnDaemonClient,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import * as chatSession from '../canopy-runtime/daemon-chat-session';
import { createTurnOriginDaemon } from '../remote-control/__tests__/helpers/turn-origin-daemon';
import * as messageLookup from '../canopy-runtime/daemon-chat-message-lookup';
import * as hostedPeer from '../canopy-runtime/daemon-chat-main-hosted-peer';
import * as pairedMessage from '../canopy-runtime/paired-message-in-chat';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { desktopRunId } from '../lib/workspace-startup';
import { drainActivationJourneyWrites } from '../notifications/campaigns/journey-state';
import type * as TransientRetryModule from '../lib/transient-error-retry-service';
import { LEGACY_PERSISTENT_EFFORT_REFUSAL } from '../remote-control/host/persistent-effort-compatibility';
import type * as BridgeWindowModule from '../remote-control/host/bridge-window';
import { daemonChatSnapshot } from '../canopy-runtime/daemon-chat-view';
import * as construction from '../services/chat-state-construction-gate';
import * as chatState from '../services/chat-state-service';
import * as chatQueue from '../services/chat-queue-service';
import * as chatScope from '../services/session-chat-scope-reads';
import type * as HostedSettingsModule from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import type { HostedTurnField } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import * as daemonChatRoute from '../canopy-runtime/daemon-chat-route';
import * as chatStatePort from '../ipc/chat-state';
import { runSendAgentMessageHostAction } from '../pipelines/host-send-agent-message';

const CREATED_AT = '2026-12-21T00:00:00.000Z';
const CHAT = 'chat-bot-hosted';
const BOT = `bot--${'0'.repeat(25)}1`;
const OTHER_BOT = `bot--${'0'.repeat(25)}2`;
const DEFAULT_BOT = 'app-advisor';
const ENTRY = '1a5c0b3e-1d2f-4e6a-8b9c-0d1e2f3a4b5c';
const PRIMARY = 'home';
const TEXT = 'What is on my list today?';
const MEMORY_BLOCK = '<bot_memory>The person ships on Fridays.</bot_memory>';
const BOT_CHAT = { projectId: BOT, worktreeId: ENTRY, chatId: CHAT };
const MODEL = 'claude-sonnet-4-6';
const ARCHIVED = { archive: { state: 'archived', since: CREATED_AT } };
const SESSION = '@canopy/core-runtime/node/agent/session';
const HOSTED_SETTINGS = '../canopy-runtime/daemon-chat-hosted-turn-settings';
const SENDER_BOT = OTHER_BOT.replace('--', '_') as BotId;
const OUTSIDE_AGENT = {
  kind: 'external_agent',
  connectionId: '0b9f3c2e-7d41-4c55-9a7e-2f1e6d8b4a10',
  clientName: 'Slack',
  verified: true,
  userId: '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
} as const;

type Accessors = Parameters<typeof registerChatHandlers>[0];
type Runtime = NonNullable<Parameters<typeof registerChatHandlers>[1]>;
type Dispatch =
  typeof AppAdvisorChatServiceModule.dispatchAppAdvisorChatMessage;

export interface MainHostedBotSendHost {
  readonly makeSession: () => AgentSession;
  readonly makePreferences: (
    overrides: Partial<PreferencesData>,
  ) => PreferencesData;
  readonly makeAccessors: (
    getMainWindow: Accessors['getMainWindow'],
  ) => Accessors;
  readonly setPreferences: (preferences: PreferencesData) => void;
  readonly setBotDispatcher: (dispatch: Dispatch) => void;
  readonly useRealTabReads: (reader: typeof ChatTabsReaderModule) => void;
  readonly resetTabReads: () => void;
}

const unreachable = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message: 'The desktop daemon is not reachable now.',
    details: { reason: 'host_unavailable' },
    retry: { kind: 'same_request', delayMs: 1 },
  });

const launchRefused = (reason: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.turn.launch.refused',
    message: 'The turn could not start.',
    details: { reason },
    retry: { kind: 'never' },
  });

const waitsItsTurn = (reason: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    code: 'core.chat.turn.launch.refused',
    message: 'The turn could not start.',
    details: { reason },
    retry: { kind: 'never' },
  });

const launchIntent = (
  request: ChatSendMessageRequest,
): ReturnType<typeof buildLaunchIntent> =>
  buildLaunchIntent(
    request,
    { workspaceId: request.projectId, worktreeId: request.worktreeId },
    {
      findWorkerRoot: () => Promise.resolve({ id: 'root' }),
      resolveCwd: () => '/bot',
      approvalRevision: chatTurnApprovalRevision,
      committedApprovalMode: () => Promise.resolve('full-access'),
    },
  );

export interface OwnPeer {
  readonly sends: Record<string, unknown>[];
  readonly restore: () => void;
}

export function serveOwnPeer(): OwnPeer {
  const sends: Record<string, unknown>[] = [];
  const receipt = { attemptRef: 'attempt', admissionGeneration: 1 };
  const instruction = (
    name: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    if (name === 'core.chat.message.send') {
      sends.push(params);
      return Promise.resolve({
        commandId: params.commandId,
        messageId: params.messageId,
        revision: 1,
        outcome: 'applied',
        launchReceipt: receipt,
      });
    }
    if (name === 'core.chat.turn.launch')
      return Promise.resolve({
        ...receipt,
        disposition: 'main_hosted',
        turnRunId: 'host-run',
        durableRevision: 1,
      });
    if (name === 'core.chat.turn.endInProcess')
      return Promise.resolve({ disposition: 'ended' });
    return Promise.resolve({ outcome: 'applied' });
  };
  const spies = [
    jest.spyOn(hostedPeer, 'hasMainHostedPeer').mockReturnValue(true),
    jest.spyOn(hostedPeer, 'pairedSendsWait').mockReturnValue(true),
    jest
      .spyOn(pairedMessage, 'pairedMessageInChat')
      .mockResolvedValue('absent'),
    jest.spyOn(hostedPeer.desktopPeer, 'connect').mockResolvedValue({
      instruction,
      manifest: {
        schemaRevisions: new Map([
          [
            'core.chat.turn.launch',
            CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION,
          ],
        ]),
      },
    }),
    jest
      .spyOn(hostedPeer.desktopPeer, 'intent')
      .mockImplementation(launchIntent),
    jest
      .spyOn(hostedPeer.desktopPeer, 'receipt')
      .mockImplementation(({ userMessageId }) =>
        Promise.resolve(
          sends.some(({ messageId }) => messageId === userMessageId)
            ? 'matched'
            : 'missing',
        ),
      ),
    jest
      .spyOn(hostedPeer.desktopPeer, 'queues')
      .mockImplementation(({ projectId, worktreeId }, chatId = '') =>
        Promise.resolve([{ projectId, worktreeId, chatId, queue: [] }]),
      ),
  ];
  installMainHostedTurnDaemonClient(undefined);
  return {
    sends,
    restore: (): void => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

class DaemonRows {
  readonly messages: { id: string; text: string }[] = [];
  readonly queue: { id: string; text: string }[] = [];
  readonly claims: MainHostedTurnClaimFields[] = [];
  readonly opens: string[] = [];
  running: string | undefined;

  readonly client: MainHostedTurnDaemonClient = {
    open: (_target, { userMessageId: id, text }) => {
      this.opens.push(id);
      this.messages.push({ id, text });
      return Promise.resolve({ alreadyAccepted: false });
    },
    claim: ({ userMessageId }, fields) => {
      this.claims.push(fields);
      this.running = userMessageId;
      return Promise.resolve({ turnRunId: `run:${userMessageId}` });
    },
    ingest: () => Promise.resolve({ outcome: 'applied' as const }),
    promptStart: () => Promise.resolve({ disposition: 'skipped' as const }),
    settle: () => {
      this.running = undefined;
      return Promise.resolve({ disposition: 'ended' as const });
    },
    deliverInput: (_target, { request: { userMessageId: id, text } }) => {
      this.queue.push({ id, text });
      return Promise.resolve({ outcome: 'accepted' as const });
    },
    terminalInput: () => Promise.resolve({ outcome: 'not-applied' as const }),
    recordOrgMemory: () => Promise.resolve({ outcome: 'applied' as const }),
    openPlanReview: () =>
      Promise.reject(new Error('This suite opens no plan review.')),
    withdrawPlanReview: () =>
      Promise.reject(new Error('This suite opens no plan review.')),
    observeInputDelivery: () => Promise.resolve({ observed: true }),
  };
}

interface Provider {
  readonly sent: jest.Mock<void, [string, unknown?]>;
}

interface Harness {
  readonly rows: DaemonRows;
  readonly providers: Provider[];
  readonly send: (fields: Partial<ChatSendMessageRequest>) => Promise<unknown>;
  readonly daemonRun: jest.Mock;
  readonly mainWrites: () => number;
}

const composerRequest = (
  fields: Partial<ChatSendMessageRequest>,
): ChatSendMessageRequest => ({
  projectId: BOT,
  worktreeId: ENTRY,
  chatId: CHAT,
  userMessageId: 'message-1',
  text: TEXT,
  model: MODEL,
  providerType: 'claude',
  assistantMode: 'app-advisor',
  initiationSource: 'user',
  ...fields,
});

let row: {
  readonly model?: string;
  readonly providerId?: 'codex' | 'opencode' | 'cursor' | 'ollama';
  readonly executionHarness?: 'claude' | 'codex';
  readonly thinkingLevel?: string;
  readonly speed?: string;
  readonly messageCount?: number;
  readonly closed?: true;
  readonly readOnly?: true;
} = {};
let choices: Partial<PersistedChatTab> | 'unread' = {};
let recordedOwner: string | undefined;
let unreadable: readonly HostedTurnField[] = [];
const spies: jest.SpyInstance[] = [];
const stand = <T extends jest.SpyInstance>(spy: T): T => {
  spies.push(spy);
  return spy;
};

function answerStoredSettings(): void {
  stand(
    jest
      .spyOn(
        jest.requireMock<typeof HostedSettingsModule>(HOSTED_SETTINGS),
        'readHostedTurnSettings',
      )
      .mockImplementation(
        jest.requireActual<typeof HostedSettingsModule>(HOSTED_SETTINGS)
          .readHostedTurnSettings,
      ),
  );
  stand(
    jest.spyOn(daemonChatRoute, 'daemonSession').mockResolvedValue({
      manifest: {
        schemaRevisions: new Map([
          [
            'core.chat.hostedTurnSettings.get',
            CORE_CHAT_HOSTED_TURN_BILLING_REVISION,
          ],
        ]),
      },
      query: async (
        operation: string,
        params?: { readonly includeBillingChoice?: boolean },
      ) => {
        const settings = choices;
        await Promise.resolve();
        if (
          operation !== 'core.chat.hostedTurnSettings.get' ||
          settings === 'unread'
        )
          throw unreachable();
        const chat = projectHostedTurnSettings(
          {
            id: CHAT,
            title: 'Bot chat',
            messages: [],
            createdAt: CREATED_AT,
            approvalMode: 'full-access',
            planMode: false,
            ...(row.model && {
              providerType: row.providerId ?? 'claude',
              model: row.model,
              ...(row.executionHarness && {
                executionHarness: row.executionHarness,
              }),
            }),
            ...settings,
          },
          { includeBillingChoice: params?.includeBillingChoice === true },
        );
        return CoreChatHostedTurnSettingsGetResultSchema.parse({
          chat: {
            ...chat,
            unreadable: [...chat.unreadable, ...unreadable],
            answered: chat.answered.filter(
              (field) => !unreadable.includes(field),
            ),
          },
        });
      },
    } as never),
  );
}

async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 400 && !done(); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

const stub = <T extends object>(
  module: T,
  answers: Partial<Record<keyof T, () => unknown>>,
): void => {
  type Fakes = Record<string, () => unknown>;
  const target = module as unknown as Fakes;
  for (const [name, answer] of Object.entries(answers as unknown as Fakes))
    stand(jest.spyOn(target, name)).mockImplementation(answer);
};

async function withHarness(
  host: MainHostedBotSendHost,
  run: (harness: Harness) => Promise<void>,
  stored: typeof row,
): Promise<void> {
  row = stored;
  const before = spies.length;
  const dataRoot = await realpath(
    await mkdtemp(join(tmpdir(), 'canopy-bot-hosted-')),
  );
  const dataDirBefore = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataRoot;
  const json = async (file: string, document: unknown): Promise<void> => {
    const target = join(dataRoot, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(document));
  };
  const homeOf = (projectId: string): string =>
    join(dataRoot, 'app-workspaces', projectId, 'home');
  const { resolveWorktreeCwd } = jest.requireMock<typeof ResolveWorktreeModule>(
    '../lib/resolve-worktree',
  );
  const worktreeCwd = jest.mocked(resolveWorktreeCwd);
  const worktreeCwdBefore = worktreeCwd.getMockImplementation();
  const sessions = jest.requireMock<typeof SessionModule>(SESSION);
  try {
    const record = (botId: string, fields: object = {}): object => ({
      botId,
      kind: botId === 'app_advisor' ? 'default' : 'custom',
      name: `Helper ${botId.slice(-1)}`,
      description: null,
      glyph: { kind: 'default' },
      pins: [],
      showInSidebar: true,
      pinnedToTop: false,
      primaryChatId: CHAT,
      primaryRevision: 1,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      revision: 0,
      deletedAt: null,
      ...fields,
    });
    installPreferencesNormalizationEnvironment(
      ELECTRON_PREFERENCES_MODEL_FACTS,
    );
    await json('bots.json', {
      version: 1,
      bots: [
        record('app_advisor', { name: 'Orchestrator' }),
        record(BOT.replace('--', '_')),
        record(SENDER_BOT),
      ],
    });
    for (const projectId of [BOT, OTHER_BOT, DEFAULT_BOT]) {
      await mkdir(homeOf(projectId), { recursive: true });
      const entries = projectId === OTHER_BOT ? [] : [ENTRY, 'global'];
      await json(`app-workspaces/${projectId}/work-entries.json`, {
        version: 1,
        entries: entries.map((id) => ({ id, createdAt: CREATED_AT })),
      });
    }

    const storedMode = (): Promise<object> =>
      Promise.resolve({
        mode: 'autopilot',
        source: 'bot',
        cappedByOrg: false,
        orgMaximum: null,
      });
    stub(await import('../bots/gate'), { isBotsExperimentEnabled: () => true });
    stub(await import('../bots/bot-owner-scope'), {
      readBotModeContext: () => Promise.resolve({}),
      readBotModeNoLift: storedMode,
      readBotTurnMode: storedMode,
    });
    stub(await import('../lib/daemon-app-advisor-route'), {
      scaffoldAppAdvisorHomeInDaemon: () => Promise.resolve(),
    });
    stub(await import('../observability/ingest'), {
      getExecutionObservabilityIngest: () => ({
        startChatTurn: jest.fn(),
        completeChatTurn: jest.fn(),
        observeChatEvent: jest.fn(),
        recordInjectedPromptForOpenChatTurn: jest.fn(),
        recordSessionDiagnostic: jest.fn(),
        pauseChatTurn: jest.fn(),
        resumeChatTurn: jest.fn(),
        startObservedTask: jest.fn(),
        finalizeObservedTask: jest.fn(),
      }),
    });
    stand(
      jest.spyOn(
        await import('../agents/agent-model-runtime'),
        'resolveAgentModelRuntime',
      ),
    ).mockImplementation(({ model, providerType, executionHarness }) =>
      Promise.resolve({
        runtimeModel: model,
        providerType,
        executionHarness,
      } as never),
    );
    stub(await import('../lib/model-gateway-turn'), {
      assertTurnModelGatewayRoute: () => Promise.resolve(),
    });

    const providers: Provider[] = [];
    let live: AgentSession | undefined;
    stand(jest.spyOn(sessions, 'getOrCreateRoutedSession')).mockImplementation(
      (): Promise<AgentSession> => {
        const sent = jest.fn<void, [string, unknown?]>();
        live = { ...host.makeSession(), sendMessage: sent };
        providers.push({ sent });
        return Promise.resolve(live);
      },
    );
    stub(sessions, { getLiveRoutedSession: () => live });
    jest.mocked(sessions.getSession).mockImplementation(() => live);
    jest.mocked(sessions.destroySession).mockImplementation(() => {
      live = undefined;
      return Promise.resolve();
    });

    const actualRuns = jest.requireActual<typeof TurnRunsModule>(
      '../agent-runs/turn-runs',
    );
    stand(
      jest.spyOn(
        jest.requireMock<typeof TurnRunsModule>('../agent-runs/turn-runs'),
        'findWorkerRoot',
      ),
    ).mockImplementation(actualRuns.findWorkerRoot);
    worktreeCwd.mockImplementation(homeOf);
    stub(await import('../canopy-runtime/electron-daemon-owner'), {
      unservedTurnBilling: () => Promise.resolve('own_key'),
    });
    recordedOwner = undefined;
    stub(await import('../services/chat-authorization-facts'), {
      readChatAuthorizationFacts: () =>
        Promise.resolve({ executionContext: recordedOwner }),
    });

    host.setPreferences(
      host.makePreferences({
        localMemoryEnabled: true,
        appAdvisorModel: MODEL,
        appAdvisorThinkingLevel: 'high',
      }),
    );
    const { dispatchAppAdvisorChatMessage } = jest.requireActual<
      typeof AppAdvisorChatServiceModule
    >('../app-advisor/chat-service');
    host.setBotDispatcher(dispatchAppAdvisorChatMessage);

    const rows = new DaemonRows();
    const chatFile = (
      projectId: string,
      worktreeId: string,
    ): ReturnType<typeof daemonChatSnapshot>['tabsFile'] =>
      daemonChatSnapshot({
        workspaceId: projectId,
        worktreeId,
        revision: 1,
        tabs: {
          activeTabId: CHAT,
          items: (row.closed ? [] : [CHAT]).map((chatId) => ({
            chatId,
            title: 'Bot chat',
            kind: 'chat',
            readOnly: row.readOnly,
            createdAt: CREATED_AT,
            settings: {
              model: row.model ?? null,
              providerId: row.model ? (row.providerId ?? 'claude') : null,
              executionHarness: row.executionHarness ?? null,
              modelSelectionMode: 'manual',
              thinkingLevel: row.thinkingLevel ?? null,
              speed: row.speed ?? null,
              planMode: false,
              approvalMode: 'full-access',
              interfaceMode: null,
              customTitle: null,
            },
            facts: {
              messageCount: row.messageCount ?? 0,
              hasProviderSession: false,
            },
          })),
        },
        archives: [],
        queue: [],
        runtimeByChatId: {},
      } as unknown as Parameters<typeof daemonChatSnapshot>[0]).tabsFile;

    const daemonRun = jest.fn(() =>
      Promise.reject(new Error('The scripted daemon runs no turn itself.')),
    );
    stub(
      jest.requireMock<typeof BridgeWindowModule>(
        '../remote-control/host/bridge-window',
      ),
      {
        resolveRemoteBridgeSender: () => null,
        isRemoteBridgeSender: () => false,
        remoteBridgeCommitGuard: () => undefined,
      },
    );
    const runtime = {
      resolveCaller: ({ sender }: { sender?: { id?: number } }): unknown => {
        if (sender?.id !== 7) return undefined;
        return {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:7',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.chat.read', 'core.chat.write'],
        };
      },
      dispatcher: { instruction: daemonRun },
    } as unknown as Runtime;
    const sender = { id: 7, mainFrame: {}, isDestroyed: (): boolean => false };
    const window = { isDestroyed: (): boolean => false, webContents: sender };
    const registered = jest.mocked(registerIpcHandler);
    const known = registered.mock.calls.length;
    registerChatHandlers(
      host.makeAccessors(
        (() => window) as unknown as Accessors['getMainWindow'],
      ),
      runtime,
    );
    const call = async (
      channel: string,
      event: object,
      request: object,
    ): Promise<unknown> => {
      const found = registered.mock.calls
        .slice(known)
        .find(([name]) => name === channel);
      if (!found) throw new Error(`No handler registered for ${channel}`);
      await Promise.resolve();
      return Reflect.apply(found[1], undefined, [event, request]) as unknown;
    };
    const mainService = jest.fn((): never => {
      throw new Error('daemon_owned');
    });
    stub(agentHostRoute, { selectAgentHostRoute: () => 'daemon' });
    stub(construction, { isChatStateConstructionAdmitted: () => false });
    stub(chatState, {
      getAdmittedChatStateService: () => null,
      getChatStateService: mainService,
    });
    stub(chatQueue, { getChatQueueService: mainService });
    const AUTHORIZATION = '../services/chat-dispatch-authorization';
    stand(
      jest.spyOn(
        jest.requireMock<typeof DispatchAuthorizationModule>(AUTHORIZATION),
        'consumeDispatchAuthorization',
      ),
    ).mockImplementation(
      jest.requireActual<typeof DispatchAuthorizationModule>(AUTHORIZATION)
        .consumeDispatchAuthorization,
    );
    stand(jest.spyOn(chatScope, 'readSessionChatScope')).mockImplementation(
      (projectId, worktreeId) =>
        Promise.resolve({ tabsFile: chatFile(projectId, worktreeId) }),
    );
    stand(jest.spyOn(chatScope, 'readSessionChatIds')).mockImplementation(
      (projectId, worktreeId) =>
        Promise.resolve({
          live: chatFile(projectId, worktreeId).tabs,
          archived: new Set<string>(),
        }),
    );
    stub(chatScope, { isSessionChatArchived: () => Promise.resolve(false) });
    host.useRealTabReads(
      jest.requireActual<typeof ChatTabsReaderModule>(
        '../lib/chat-tabs-reader',
      ),
    );
    installMainHostedTurnDaemonClient(rows.client);
    mainService.mockClear();

    await run({
      rows,
      providers,
      send: (fields) =>
        call(
          IPC_CHANNELS.chatSendMessage,
          { sender, senderFrame: sender.mainFrame },
          {
            composerOwner: getWorkspaceContextService().identityGeneration(),
            composerRunId: desktopRunId,
            ...composerRequest(fields),
          },
        ),
      daemonRun,
      mainWrites: () => mainService.mock.calls.length,
    });
  } finally {
    await drainActivationJourneyWrites();
    resetMainHostedTurnsForTests();
    resetComposerAttemptsForTests();
    host.resetTabReads();
    if (worktreeCwdBefore) worktreeCwd.mockImplementation(worktreeCwdBefore);
    for (const each of spies.splice(before).reverse()) each.mockRestore();
    jest.mocked(sessions.getSession).mockReset();
    jest
      .mocked(sessions.destroySession)
      .mockReset()
      .mockResolvedValue(undefined);
    if (dataDirBefore === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = dataDirBefore;
    await rm(dataRoot, { recursive: true, force: true });
  }
}

const reasonOf = (sent: PromiseSettledResult<unknown>): string =>
  sent.status === 'rejected' ? String(sent.reason) : '';

const prompts = ({ providers }: Harness): string[] =>
  providers.flatMap(({ sent }) => sent.mock.calls.map(([text]) => text));

const heldTurn = (chat = BOT_CHAT): ReturnType<typeof runningMainHostedTurn> =>
  runningMainHostedTurn(chat, { includePending: true });

const keepSavedMode = (): void => {
  stand(
    jest.spyOn(
      jest.requireMock<typeof ApprovalModeResolutionModule>(
        '../lib/approval-mode-resolution',
      ),
      'resolvePersistedApprovalMode',
    ),
  ).mockImplementation((_project, _worktree, saved) =>
    Promise.resolve(saved ?? 'full-access'),
  );
};

function expectNothingLeft(harness: Harness, chat = BOT_CHAT): void {
  const { rows } = harness;
  expect(rows.messages).toEqual([]);
  expect(rows.queue).toEqual([]);
  expect(rows.claims).toEqual([]);
  expect(rows.running).toBeUndefined();
  expect(prompts(harness)).toEqual([]);
  expect(heldTurn(chat)).toBeUndefined();
}

export function registerMainHostedBotSendSuite(
  host: MainHostedBotSendHost,
): void {
  describe("a Bot chat's send while core-daemon owns the chat rows (CAN-9911)", () => {
    const withBot = (
      run: (harness: Harness) => Promise<void>,
      stored: typeof row = {},
    ): Promise<void> => withHarness(host, run, stored);

    type Worker = Parameters<Parameters<typeof withDaemonBotHarness>[1]>[0];
    const workerBot = (
      run: (h: Worker) => Promise<void>,
      stored: typeof row = {},
    ): Promise<void> => {
      row = stored;
      return withDaemonBotHarness(
        host,
        async (harness) => {
          await run(harness);
          expect(harness.appSessions).not.toHaveBeenCalled();
          expect(harness.mainWrites()).toBe(0);
          expect(heldTurn()).toBeUndefined();
        },
        stored,
      );
    };
    const beforeSave = (run: () => void): void =>
      stub(approvalAuthority, {
        resolveCommittedChatApprovalMode: () => {
          run();
          return Promise.resolve('full-access');
        },
      });

    const noSave = ({ daemon, appSessions }: Worker): void => {
      expect(daemon.asked).toEqual([]);
      expect(daemon.started).toEqual([]);
      expect(appSessions).not.toHaveBeenCalled();
    };
    beforeEach(() => {
      choices = {};
      unreadable = [];
      liveModes.clearLiveApprovalMode(BOT, ENTRY, CHAT);
      answerStoredSettings();
    });
    afterEach(() => {
      for (const each of spies.splice(0).reverse()) each.mockRestore();
    });

    describe('B: the Bot turn core-daemon takes', () => {
      it.each([
        ["a custom Bot's Primary", BOT, PRIMARY, true],
        ["the default Bot's Work Entry", DEFAULT_BOT, ENTRY, false],
      ] as const)(
        '%s starts its turn with the tools on or off as the message says',
        (_name, projectId, worktreeId, deferredToolsAllowed) =>
          workerBot(async ({ send, daemon }) => {
            await send({ projectId, worktreeId, deferredToolsAllowed });
            expect(daemon.started).toEqual(['message-1']);
            expect(daemon.only()).toMatchObject({
              scope: { workspaceId: projectId, worktreeId },
              text: TEXT,
              launchIntent: { capabilities: { deferredToolsAllowed } },
            });
          }),
      );
      it.each([
        ['the default', undefined],
        ["the chat's own", 'claude-haiku-4-5-20251001'],
      ] as const)('opens a message with no model on %s', (_name, model) =>
        workerBot(
          async ({ send, daemon }) => {
            await send({ model: undefined, providerType: undefined });
            expect(daemon.only().launchIntent?.model).toMatchObject({
              selectedModelId: model ?? MODEL,
            });
            expect(daemon.started).toEqual(['message-1']);
          },
          { model },
        ),
      );
      const defaults = (): void =>
        host.setPreferences(
          host.makePreferences({
            localMemoryEnabled: true,
            appAdvisorModel: MODEL,
            appAdvisorThinkingLevel: 'high',
            defaultBotProvider: 'claude',
            defaultBotModelByProvider: {
              claude: { model: MODEL, thinkingLevel: 'low' },
              codex: { model: 'gpt-5.5', thinkingLevel: 'medium' },
              ollama: null,
            },
          }),
        );
      it("keeps the Bot's default thinking level on the next message", () =>
        workerBot(async ({ send, daemon, setRow }) => {
          defaults();
          await send({ model: undefined, providerType: undefined });
          expect(daemon.only().launchIntent?.model).toMatchObject({
            selectedModelId: MODEL,
            thinkingLevel: 'low',
          });
          daemon.finish();
          row = { model: MODEL, thinkingLevel: 'low', messageCount: 2 };
          setRow(row);
          await send({
            userMessageId: 'message-2',
            text: 'And tomorrow?',
            model: undefined,
            providerType: undefined,
          });
          expect(daemon.started).toEqual(['message-1', 'message-2']);
          expect(
            daemon.saved.get('message-2')?.launchIntent?.model,
          ).toMatchObject({ selectedModelId: MODEL, thinkingLevel: 'low' });
        }));
      it("uses the named agent's Bot default model and level", () =>
        workerBot(async ({ send, daemon }) => {
          defaults();
          await send({ model: undefined, providerType: 'codex' });
          expect(daemon.only().launchIntent).toMatchObject({
            model: { selectedModelId: 'gpt-5.5', thinkingLevel: 'medium' },
            harness: { providerType: 'codex' },
          });
        }));
      it("starts on the level saved for the agent it moves to when the default's login is missing", () =>
        workerBot(async ({ send, daemon }) => {
          defaults();
          const logins = { claude: false, codex: true };
          const auth = jest.requireMock<typeof ProviderAuthState>(
            '../auth/provider-auth-state',
          );
          const before = { ...auth };
          Object.assign(auth, {
            isProviderNativelyAuthenticatedForRouting: (
              provider: keyof typeof logins,
            ) => Promise.resolve(logins[provider]),
            peekProviderNativeAuthAvailability: () => logins,
            peekFreshProviderNativeAuthAvailability: () => logins,
            peekClaudeAuthInconclusiveWithoutSignIn: () => false,
          });
          try {
            await send({ model: undefined, providerType: undefined });
          } finally {
            for (const name of Object.keys(auth))
              if (!(name in before)) Reflect.deleteProperty(auth, name);
            Object.assign(auth, before);
          }
          expect(daemon.only().launchIntent).toMatchObject({
            model: { selectedModelId: 'gpt-5.5', thinkingLevel: 'medium' },
            harness: { providerType: 'codex' },
          });
        }));
      it("holds the Bot's message when its saved approval rules cannot be read, then starts at Ask", () =>
        workerBot(async (h) => {
          unreadable = ['sessionApprovalRules'];
          const first = await Promise.allSettled([
            h.send({
              userMessageId: 'unread-rules',
              approvalMode: 'full-access',
            }),
          ]);
          expect(JSON.stringify(first) + reasonOf(first[0])).toMatch(
            /(could not|cannot|can't) be read/,
          );
          noSave(h);
          unreadable = [];
          choices = { approvalMode: 'ask' };
          await h.send({ approvalMode: 'ask' });
          expect(h.daemon.only().launchIntent?.approval.mode).toBe('ask');
        }));

      it('waits until main has read the harness a person chose for its model, and runs on it (CAN-10446)', async () => {
        const model = 'ollama-qwen3-coder';
        let asked = 0;
        markModelHarnessAssignmentsUnread();
        setModelHarnessAssignmentsReader(() => {
          asked += 1;
        });
        try {
          await workerBot(
            async ({ send, daemon, appSessions }) => {
              let answer: unknown;
              const sent = send({
                model,
                providerType: 'ollama',
                executionHarness: 'codex',
              }).then((result) => {
                answer = result;
              });
              void sent.catch(() => undefined);
              await until(() => asked > 0);
              await new Promise((resolve) => setTimeout(resolve, 50));
              expect(answer).toBeUndefined();
              expect(daemon.asked).toEqual([]);
              expect(appSessions).not.toHaveBeenCalled();
              initModelHarnessAssignments({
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
              markModelHarnessAssignmentsRead();
              await sent;
              expect(answer).toEqual({ disposition: 'dispatched' });
              expect(daemon.started).toEqual(['message-1']);
              expect(daemon.only().launchIntent?.harness).toMatchObject({
                executionHarness: 'claude',
              });
            },
            { model, providerId: 'ollama' },
          );
        } finally {
          resetModelHarnessReadStateForTests();
          initModelHarnessAssignments({ revision: 0, assignments: [] });
        }
      });
    });

    describe('C: a refused send leaves nothing behind', () => {
      it('CAN-9909: a model of another agent goes back to the message box, and a paired device hears why', () =>
        workerBot(async (harness) => {
          const message =
            'This chat runs on Cursor, but its model belongs to another agent. Choose a Cursor model, then send again.';
          const fields = { model: MODEL, providerType: 'cursor' } as const;
          await expect(harness.send(fields)).resolves.toMatchObject({
            refusedSend: { message },
          });
          await expect(
            harness.sendFromDevice(fields, () => true),
          ).rejects.toThrow(message);
          noSave(harness);
        }));
    });

    describe("H: a paired device's message into a Bot chat (row 216)", () => {
      it('a retry with the same id starts no second turn', () =>
        workerBot(async ({ sendFromDevice, daemon }) => {
          const press = (): Promise<unknown> => sendFromDevice({}, () => true);
          await press();
          await expect(press()).resolves.toMatchObject({
            disposition: 'already_accepted',
          });
          daemon.finish();
          await expect(press()).resolves.toMatchObject({
            disposition: 'already_accepted',
          });
          expect(daemon.saved.size).toBe(1);
          expect(daemon.started).toEqual(['message-1']);
        }));
      it('never sends a second prompt for a saved device message after the Bot was archived', () =>
        workerBot(async ({ sendFromDevice, daemon, saveBot }) => {
          await sendFromDevice({}, () => true);
          await saveBot(ARCHIVED);
          await expect(sendFromDevice({}, () => true)).resolves.toEqual({
            disposition: 'already_accepted',
          });
          await expect(
            sendFromDevice({ userMessageId: 'after-archive' }, () => true),
          ).rejects.toThrow('archived');
          expect(daemon.started).toEqual(['message-1']);
        }));
      it.each(['before the save', 'on connection', 'after saving'] as const)(
        'rechecks pairing %s',
        (stage) =>
          workerBot(async (h) => {
            let paired = true;
            const revoke = (): void => {
              paired = false;
            };
            if (stage === 'before the save') h.onScopeRead(revoke);
            else if (stage === 'on connection') h.daemon.onConnect = revoke;
            else h.daemon.afterSave = revoke;
            await expect(h.sendFromDevice({}, () => paired)).rejects.toThrow(
              /paired|authoriz|pairing|no longer has access/i,
            );
            expect(paired).toBe(false);
            expect(h.daemon.saved.size).toBe(stage === 'after saving' ? 1 : 0);
            expect(h.daemon.started).toEqual([]);
          }),
      );
      it("a phone's message into a chat on Persistent is refused before the save, and an earlier retry stays", async () => {
        const retries = jest.requireMock<typeof TransientRetryModule>(
          '../lib/transient-error-retry-service',
        );
        const cancel = stand(
          jest.spyOn(retries, 'cancelTransientRetryForChat'),
        );
        const hold = retries.holdTransientRetryForPairedSend;
        const released = jest.fn();
        const holds = stand(
          jest.spyOn(retries, 'holdTransientRetryForPairedSend'),
        ).mockImplementation((target) => {
          const release = hold(target);
          return (): void => {
            released();
            release();
          };
        });
        await workerBot(
          async (harness) => {
            stub(
              jest.requireMock<typeof BridgeWindowModule>(
                '../remote-control/host/bridge-window',
              ),
              { remoteBridgeHasLegacyEffort: () => true },
            );
            const sends: readonly Partial<ChatSendMessageRequest>[] = [
              {
                model: 'gpt-5.5',
                providerType: 'codex',
                thinkingLevel: 'high',
              },
              {
                model: undefined,
                providerType: undefined,
                assistantMode: undefined,
                initiationSource: undefined,
              },
            ];
            for (const fields of sends)
              await expect(
                harness.sendFromDevice(fields, () => true),
              ).rejects.toThrow(LEGACY_PERSISTENT_EFFORT_REFUSAL);
            noSave(harness);
            expect(holds).toHaveBeenCalledTimes(2);
            expect(released).toHaveBeenCalledTimes(2);
            expect(cancel).not.toHaveBeenCalled();
          },
          {
            model: 'gpt-5.5',
            providerId: 'codex',
            thinkingLevel: 'persistent',
          },
        );
      });
    });

    describe('E: nothing is lost, sent twice or left running', () => {
      const next = {
        userMessageId: 'message-2',
        text: 'And tomorrow?',
        sdkSessionId: 'provider-session',
      };

      it('queues a follow-up on the daemon and does not run it twice after the original turn ends', () =>
        workerBot(async ({ send, daemon }) => {
          await send({});
          const follow = { ...next, sendWhileRunning: 'queue' as const };
          await send(follow);
          expect(daemon.saved.get(next.userMessageId)).toMatchObject({
            text: next.text,
            sendWhileRunning: 'queue',
          });
          daemon.finish();
          await send(follow);
          expect(daemon.saved.size).toBe(2);
          expect(
            daemon.started.filter((id) => id === next.userMessageId),
          ).toHaveLength(1);
        }));

      it.each([
        [
          'OpenCode',
          { model: 'opencode:fixture%2Fmodel', providerId: 'opencode' },
        ],
        ['Cursor', { model: 'cursor-default', providerId: 'cursor' }],
        [
          "Ollama through Claude's agent",
          {
            model: 'ollama-llama3.2:latest',
            providerId: 'ollama',
            executionHarness: 'claude',
          },
        ],
        [
          "Ollama through Codex's agent",
          {
            model: 'ollama-llama3.2:latest',
            providerId: 'ollama',
            executionHarness: 'codex',
          },
        ],
      ] as const)(
        'a Bot on %s and its follow-up fail closed when the chat needs the app',
        (_name, chat) =>
          withBot(async (harness) => {
            const { rows, daemonRun } = harness;
            const send = (fields: Partial<ChatSendMessageRequest>): unknown =>
              harness.send({
                model: chat.model,
                providerType: chat.providerId,
                ...fields,
              });
            stub(await import('../app-advisor/bot-chat-needs-app'), {
              botChatNeedsApp: () => Promise.resolve(true),
            });
            await expect(send({})).rejects.toThrow(UNRUN_MESSAGE);
            await expect(send(next)).rejects.toThrow(UNRUN_MESSAGE);
            expectNothingLeft(harness);
            expect(rows.opens).toEqual([]);
            expect(daemonRun).not.toHaveBeenCalled();
          }, chat),
      );

      it('CAN-9905: a Codex Bot cannot override the stored payer when AI Credits pay for every chat', () =>
        withBot(
          async (harness) => {
            const { rows, daemonRun } = harness;
            const owner =
              await import('../canopy-runtime/electron-daemon-owner');
            stand(jest.spyOn(owner, 'unservedTurnBilling')).mockImplementation(
              (_provider, chat) =>
                Promise.resolve(
                  chat.subscriptionBillingOverride === true
                    ? undefined
                    : 'billed_route',
                ),
            );
            stand(
              jest.spyOn(chatSession, 'openDaemonChatSession'),
            ).mockResolvedValue({
              runtime: { agentCustody: 'desktop' },
              manifest: { schemaRevisions: new Map() },
            } as never);
            await expect(
              harness.send({
                model: 'gpt-5.5',
                providerType: 'codex',
                subscriptionBillingOverride: true,
              }),
            ).rejects.toThrow(UNRUN_MESSAGE);
            expectNothingLeft(harness);
            expect(rows.opens).toEqual([]);
            expect(daemonRun).not.toHaveBeenCalled();
          },
          { model: 'gpt-5.5', providerId: 'codex' },
        ));

      it('leaves concurrent sends to the daemon without duplicating either one', () =>
        workerBot(async ({ send, daemon }) => {
          await Promise.all([
            send({}),
            send({ ...next, sendWhileRunning: 'queue' }),
          ]);
          expect([...daemon.saved.keys()].sort()).toEqual([
            'message-1',
            'message-2',
          ]);
          expect(new Set(daemon.started).size).toBe(daemon.started.length);
        }));
      it('does not claim the prompt was unsent when the handoff reply is lost', () =>
        workerBot(async ({ send, daemon }) => {
          daemon.losesLaunch = true;
          await expect(send({})).rejects.toThrow();
          expect(daemon.saved.size).toBe(1);
          expect(daemon.ended).toEqual([]);
          daemon.losesLaunch = false;
          await send({});
          expect(daemon.saved.size).toBe(1);
          expect(daemon.started).toEqual(['message-1']);
        }));

      it.each([
        ['still in the queue', true, 'stopped', 'model_policy_blocked'],
        ['in no queue', false, 'not_found', 'model_policy_blocked'],
        [
          'in no queue as its model rules are unread',
          false,
          'not_found',
          'model_policy_unavailable',
        ],
      ] as const)(
        'a message core-daemon saved and then refused to run, %s, tells the window so, and the next one runs',
        (_where, queues, _stop, reason) =>
          workerBot(async ({ send, daemon }) => {
            daemon.queued = queues;
            daemon.launchError = launchRefused(reason);
            daemon.endAnswer = 'ended';
            if (queues)
              await expect(send({})).rejects.toMatchObject({
                payload: { details: { reason } },
              });
            else
              await expect(send({})).resolves.toEqual({
                refusedSend: {
                  code: 'background_service_unavailable',
                  message: 'The turn could not start.',
                  saved: true,
                },
              });
            expect(daemon.started).toEqual([]);
            expect(daemon.ended).toEqual(queues ? [] : ['message-1']);
            daemon.launchError = undefined;
            daemon.queued = false;
            await send(next);
            expect(daemon.started).toEqual(['message-2']);
          }),
      );

      it.each([
        [
          'told to wait behind a running turn, that core-daemon took from its queue',
          { launchError: waitsItsTurn('foreground_held'), queuedAtSend: true },
        ],
        [
          'told to wait behind another message, that core-daemon took from its queue',
          { launchError: waitsItsTurn('not_first'), queuedAtSend: true },
        ],
        [
          'whose queue cannot be read',
          {
            launchError: launchRefused('model_policy_unavailable'),
            attemptStop: 'not_found',
            queueUnread: true,
          },
        ],
        [
          'sent again after it was saved',
          {
            launchError: launchRefused('model_policy_unavailable'),
            attemptStop: 'not_found',
            savedBefore: true,
          },
        ],
      ] as const)(
        'a message that may still run is not shown as refused: one %s',
        (_which, answers) =>
          workerBot(async ({ daemon, send }) => {
            if ('savedBefore' in answers) {
              daemon.losesLaunch = true;
              await expect(send({})).rejects.toThrow();
              daemon.losesLaunch = false;
            }
            daemon.queued =
              'queuedAtSend' in answers ? answers.queuedAtSend : undefined;
            daemon.endAnswer = 'queueUnread' in answers ? undefined : 'started';
            daemon.launchError = answers.launchError;
            const [attempt] = await Promise.allSettled([send({})]);
            expect(daemon.saved.size).toBe(1);
            expect(JSON.stringify(attempt)).not.toContain('refusedSend');
            expect(daemon.ended).toEqual([]);
            expect(daemon.started).toEqual([]);
          }),
      );
      it('propagates contention without declaring the message unsent', () =>
        workerBot(async ({ send, daemon }) => {
          daemon.queued = false;
          daemon.launchError = waitsItsTurn('foreground_held');
          daemon.endAnswer = 'ended';
          await expect(send({})).rejects.toMatchObject({
            payload: {
              kind: 'conflict',
              details: { reason: 'foreground_held' },
            },
          });
          expect(daemon.ended).toEqual([]);
          expect(daemon.started).toEqual([]);
        }));
      it('keeps the previous session when the Bot registry is unreadable', () =>
        workerBot(async (h) => {
          const sessions = jest.requireMock<typeof SessionModule>(SESSION);
          const destroy = jest.mocked(sessions.destroySession).mockClear();
          stub(sessions, { getLiveRoutedSession: () => host.makeSession() });
          await writeFile(
            join(process.env.CANOPY_DATA_DIR ?? '', 'bots.json'),
            '{',
          );
          const [attempt] = await Promise.allSettled([h.send({})]);
          expect(attempt.status).toBe('rejected');
          expect(reasonOf(attempt)).not.toMatch(/doesn't exist|archived/i);
          noSave(h);
          expect(destroy).not.toHaveBeenCalled();
        }));
      it('reconnects after losing a daemon response without delivering a duplicate prompt', () =>
        workerBot(async ({ send, daemon }) => {
          daemon.loseSaveReply(2);
          await expect(send({})).rejects.toThrow();
          expect(daemon.saved.size).toBe(1);
          daemon.loseSaveReply(0);
          await send({});
          daemon.finish();
          await send(next);
          expect([...daemon.saved.keys()]).toEqual(['message-1', 'message-2']);
          expect(daemon.started).toEqual(['message-1', 'message-2']);
          expect(daemon.running).toBe('message-2');
        }));
    });

    const answerFromAnotherComputer = async (saves: boolean): Promise<void> => {
      const RECORD = 'core.chat.remoteAnswer.record';
      const { projectId, worktreeId } = BOT_CHAT;
      const { createAppAdvisorToolRuntime } =
        await import('../app-advisor/runtime');
      const origin = createTurnOriginDaemon(
        { projectId, worktreeId },
        jest.requireActual<typeof StorageModule>('@canopy/core-runtime/storage')
          .STORAGE_OWNERSHIP,
      );
      origin.live = [{ id: CHAT }];
      const writes: { operation: string; params: unknown }[] = [];
      let save = (): void => undefined;
      const notSaved = new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.chat.scope.deleting',
        message: 'scripted_save_failed',
        retry: { kind: 'never' },
      });
      stand(
        jest.spyOn(chatSession, 'openDaemonChatSession'),
      ).mockImplementation(
        async (clientInstanceId, grants) =>
          ({
            ...(await origin.open(clientInstanceId, grants)),
            runtime: {},
            manifest: { has: () => false, schemaRevisions: new Map() },
            instruction: (operation: string, params: unknown) => {
              writes.push({ operation, params });
              return operation === RECORD
                ? new Promise((resolve, reject) => {
                    save = (): void =>
                      saves ? resolve({ recorded: true }) : reject(notSaved);
                  })
                : Promise.resolve({ committed: true, recorded: true });
            },
          }) as never,
      );
      const shown = jest.mocked(sendToWindowDetailed);
      const cancelled = new AbortController();
      await withBot(async ({ mainWrites }) => {
        shown.mockReturnValue({ delivered: true } as never).mockClear();
        setRemoteAppAdvisorWindowHostResolver(({ id }) =>
          id === 71 ? ({ routeKey: 'other-computer' } as never) : null,
        );
        const registered = jest.mocked(registerIpcHandler);
        const before = registered.mock.calls.length;
        registerAppAdvisorHandlers({} as never);
        const respond = registered.mock.calls
          .slice(before)
          .find(([name]) => name === IPC_CHANNELS.appAdvisorToolResponse)?.[1];
        if (!respond) throw new Error('No handler takes a window answer');
        const request = composerRequest({});
        const previous = openMainHostedTurn(request);
        await previous.open(request);
        await previous.claim();
        previous.runBegan();
        previous.promptLeaves();
        previous.notePromptHandedOver();
        expect(await isRemoteTurn(BOT_CHAT)).toBe(false);
        let settled = false;
        const answers = createAppAdvisorToolRuntime(
          {
            getMainWindow: () => null,
            getAppAdvisorWindow: () => ({
              isDestroyed: (): boolean => false,
              webContents: {},
            }),
            ensureAppAdvisorWindow: () => Promise.resolve(),
          } as never,
          BOT_CHAT,
        ).requestUserAnswers(
          [{ question: 'Which list?', options: ['Work', 'Home'] }],
          { signal: cancelled.signal },
        );
        void answers.then(
          () => (settled = true),
          () => (settled = true),
        );
        const asked = (): string[] =>
          shown.mock.calls.flatMap(([, name, payload]) => {
            const request = payload as AppAdvisorRendererToolRequest;
            return name === IPC_CHANNELS.appAdvisorToolRequest &&
              request.kind === 'ask_user_question'
              ? [request.requestId]
              : [];
          });
        await until(() => asked().length > 0 || settled);
        const [requestId = ''] = asked();
        Reflect.apply(respond, undefined, [
          { sender: { id: 71 } },
          {
            requestId,
            originChatId: CHAT,
            ok: true,
            answer: { question: 'Which list?', selectedOptions: ['Home'] },
          },
        ]);
        const recorded = (): unknown =>
          writes.find(({ operation }) => operation === RECORD)?.params;
        await until(() => recorded() !== undefined || settled);
        expect(settled).toBe(false);
        expect(await isRemoteTurn(BOT_CHAT)).toBe(true);
        expect(recorded()).toEqual({
          scope: { projectId, worktreeId },
          chatId: CHAT,
          requestId,
          _meta: { idempotencyKey: `remote-answer:${CHAT}:${requestId}` },
        });
        save();
        if (saves)
          await expect(answers).resolves.toMatchObject([
            { selectedOptions: ['Home'] },
          ]);
        else {
          await expect(answers).rejects.toThrow('scripted_save_failed');
          expect(
            writes.filter(({ operation }) => operation === RECORD),
          ).toHaveLength(1);
        }
        expect(await isRemoteTurn(BOT_CHAT)).toBe(true);
        expect(mainWrites()).toBe(0);
      }).finally(() => {
        cancelled.abort();
        setRemoteAppAdvisorWindowHostResolver(null);
        shown.mockReset();
      });
    };
    it('G: another computer’s answer to a question is saved, and the turn is that computer’s, before the turn gets it (CAN-9913)', () =>
      answerFromAnotherComputer(true));
    it('G: another computer’s answer to a question that can’t be saved fails the question (CAN-9913)', () =>
      answerFromAnotherComputer(false));

    describe('G: a watcher wakes a Bot chat (row 187)', () => {
      const wake = (): ReturnType<typeof deliverWatcherMessageToChat> =>
        deliverWatcherMessageToChat({
          ...BOT_CHAT,
          watcherId: 'watcher',
          deliveryId: 'delivery-1',
          text: 'The build is red',
          hiddenContextText: 'log lines',
          watcherFired: { kind: 'ci' },
          botModeOrigins: [SENDER_BOT],
        });
      const heldFor = (message: string): Record<string, string> => ({
        name: 'WatcherRecipientNotReadyError',
        outcome: 'held',
        message: `The chat cannot take the watcher's message yet. ${message}`,
      });
      const forgetSessions = (): void => {
        const sessions = jest.requireMock<typeof SessionModule>(SESSION);
        jest.mocked(sessions.getSessionTurnSettings).mockReset();
        jest.mocked(sessions.getSessionAiCreditsRoutedState).mockReset();
      };
      beforeEach(() => {
        const sessions = jest.requireMock<typeof SessionModule>(SESSION);
        stub(ingress, {
          checkWatcherDeliveryIngress: () => Promise.resolve({ allowed: true }),
        });
        stub(discovery, {
          routeTaskChatSettingsRead: () =>
            Promise.resolve({ kind: 'settings_unserved' }),
          readTaskWatcherChats: () => Promise.resolve([]),
        });
        jest.mocked(sessions.getSessionTurnSettings).mockReturnValue({
          providerType: 'claude',
          executionHarness: 'claude',
          model: MODEL,
          approvalMode: 'full-access',
        });
        jest
          .mocked(sessions.getSessionAiCreditsRoutedState)
          .mockReturnValue(false);
      });
      afterEach(forgetSessions);

      const watcherOrigins = (
        save: unknown,
      ): ReturnType<typeof turnBotModeOrigins> => {
        const { messageId, text, hostSend } =
          CoreChatMessageSendParamsSchema.parse(save);
        const message = buildUserMessage(
          {
            userMessageId: messageId,
            text,
            watcherFired: hostSend?.watcherFired,
            botModeOrigins: unionStoredBotModeOrigins(hostSend?.botModeOrigins),
          },
          1,
        );
        expect(message.userMessageSource).toBe('watcher');
        const tab: PersistedChatTab = {
          id: CHAT,
          title: 'Bot',
          createdAt: CREATED_AT,
          messages: [message],
        };
        return turnBotModeOrigins(
          { activeTurn: { userMessageId: messageId, startedAt: 1 } },
          tab,
        );
      };
      it("starts one Bot turn, stored as the watcher's and limited by the Bots that armed it", () =>
        workerBot(async ({ send, daemon }) => {
          await send({});
          daemon.finish();
          await expect(wake()).resolves.toBe('submitted');
          expect(daemon.started).toEqual(['message-1', 'watcher-delivery-1']);
          expect(daemon.saved.get('message-1')?.hostSend).toBeUndefined();
          const saved = daemon.saved.get('watcher-delivery-1');
          expect(saved).toMatchObject({
            messageId: 'watcher-delivery-1',
            text: 'The build is red',
            hostSend: {
              feature: 'watcher-delivery',
              watcherFired: { kind: 'ci' },
              botModeOrigins: [SENDER_BOT],
            },
          });
          expect(JSON.stringify(saved)).toContain('log lines');
          expect(JSON.stringify(saved)).not.toContain(MEMORY_BLOCK);
          expect(watcherOrigins(saved)).toEqual({
            kind: 'set',
            origins: [SENDER_BOT],
          });
        }));

      it('waits while the Bot replies, then starts one turn however often it is tried', () =>
        workerBot(async (harness) => {
          const BUSY = heldFor('This chat is busy with another turn.');
          const { send, daemon } = harness;
          await send({});
          const shown = jest.mocked(sendToWindowDetailed);
          shown.mockClear();
          await expect(wake()).rejects.toMatchObject(BUSY);
          await expect(wake()).rejects.toMatchObject(BUSY);
          expect(daemon.saved.size).toBe(1);
          expect(daemon.running).toBe('message-1');
          expect(daemon.stopped).toEqual([]);
          expect(
            JSON.stringify(shown.mock.calls.map((call) => call.slice(1))),
          ).not.toContain('"error"');
          harness.daemon.finish();

          await expect(wake()).resolves.toBe('submitted');
          await expect(wake()).resolves.toBe('submitted');
          harness.daemon.finish();
          await expect(wake()).resolves.toBe('submitted');
          expect([...daemon.saved.keys()]).toEqual([
            'message-1',
            'watcher-delivery-1',
          ]);
          expect(daemon.started).toEqual([...daemon.saved.keys()]);
          expect(daemon.running).toBeUndefined();
        }));
    });

    describe("a workflow's or an agent's own message into a Bot chat (row 224, CAN-9911)", () => {
      const withSends = (
        run: (harness: Worker) => Promise<void>,
        chat: typeof row = { model: MODEL },
      ): Promise<void> =>
        workerBot(async (harness) => {
          harness.daemon.sendRevision =
            CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION;
          stand(
            jest.spyOn(messageLookup, 'findDaemonChatMessage'),
          ).mockImplementation((_target, id) =>
            Promise.resolve(
              harness.daemon.saved.has(id) ? { kind: 'saved' } : undefined,
            ),
          );
          await getBotRegistryStore().load();
          await run(harness);
        }, chat);
      beforeEach(() => {
        keepSavedMode();
        stub(discovery, {
          readTaskRuntimeSnapshot: () =>
            Promise.resolve({
              tabsFile: { tabs: [{ id: CHAT, title: 'Bot chat' }] },
            }),
        });
        stand(
          jest.spyOn(daemonBotsRoute, 'setBotPrimaryInDaemon'),
        ).mockImplementation(({ botId }) =>
          Promise.resolve(
            getBotRegistryStore()
              .snapshot()
              .find((bot) => bot.botId === botId) as never,
          ),
        );
        const state = {
          tabsFile: { tabs: [{ id: CHAT, messages: [] }] },
          runtimeByChatId: {},
        };
        stub(chatStatePort, {
          getChatStateCommandPort: () => ({
            getState: (): Promise<object> => Promise.resolve(state),
          }),
        });
      });

      describe("J: a workflow's message", () => {
        type Step = Parameters<typeof runSendAgentMessageHostAction>[0];
        const sendStep = (
          key: string,
          settings: Step['settings'] = {},
          { signal } = new AbortController(),
          initiator?: Parameters<
            typeof runSendAgentMessageHostAction
          >[1]['initiator'],
        ): ReturnType<typeof runSendAgentMessageHostAction> =>
          runSendAgentMessageHostAction(
            {
              target: {
                kind: 'bot',
                botId: BOT.replace('--', '_'),
                taskId: ENTRY,
                chatId: CHAT,
              },
              text: 'Post the release notes.',
              mode: 'queue',
              settings,
            },
            {
              executionId: 'execution-1',
              pipelineId: 'pipeline-1',
              pipelineName: 'Release',
              jobId: 'job',
              stepId: 'send',
              attempt: 0,
              iteration: 0,
              idempotencyKey: key,
              executionContext: 'personal',
              ...(initiator && { initiator }),
            },
            { assertTargetOwner: () => Promise.resolve() },
            signal,
            {
              deadlineAt: Date.now() + 60_000,
              artifactsDir: join(process.env.CANOPY_DATA_DIR ?? '', key),
              registerTimeoutFinalizer: () => undefined,
            },
          );
        type Read = Extract<
          HostedSettingsModule.HostedTurnSettings,
          { status: 'read' }
        >;
        const store = (stored: Read['stored'], model: string): void => {
          jest
            .mocked(
              jest.requireMock<typeof HostedSettingsModule>(HOSTED_SETTINGS)
                .readHostedTurnSettings,
            )
            .mockResolvedValue({
              status: 'read',
              stored,
              answered: CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
              unreadable: [],
              model,
            });
        };
        beforeEach(() => {
          stub(senderContext, {
            revalidateAgentSenderRequest: () => Promise.resolve(),
          });
          stub(discovery, {
            routeTaskChatSettingsRead: () =>
              Promise.resolve({ kind: 'settings_unserved' }),
            readTaskTabs: () =>
              Promise.resolve([
                { chatId: CHAT, kind: 'chat', readOnly: false },
              ]),
          });
          jest.mocked(daemonChatRoute.daemonSession).mockRestore();
          store({ providerType: 'claude' }, MODEL);
        });

        it('a step that names no model runs with the stored one', () =>
          withSends(async ({ daemon }) => {
            store({ providerType: 'claude' }, MODEL);
            await expect(sendStep('no-model')).resolves.toMatchObject({
              status: 'success',
            });
            expect(daemon.only().launchIntent).toMatchObject({
              model: { selectedModelId: MODEL },
            });
            expect(daemon.started).toEqual([daemon.only().messageId]);
          }));

        describe('that an automation started (CAN-9908)', () => {
          const pausesMs = [...AUTOMATION_CHAT_WAIT.pausesMs];
          const sendForSchedule = (
            key: string,
          ): ReturnType<typeof runSendAgentMessageHostAction> =>
            sendStep(key, {}, new AbortController(), {
              kind: 'automation',
              automationId: 'schedule-1',
              automationName: 'Morning report',
              background: true,
            });
          beforeEach(() => {
            AUTOMATION_CHAT_WAIT.pausesMs = [5];
            stub(accountPreflight, {
              assertAutomationAccountsReady: () => Promise.resolve(),
            });
            stub(globalPluginOverlay, {
              resolveBackgroundChatPluginSelections: () =>
                Promise.resolve(undefined),
            });
          });
          afterEach(() => {
            AUTOMATION_CHAT_WAIT.pausesMs = pausesMs;
          });

          it('waits while the Bot replies, then runs once with its notice and owner', () =>
            withSends(async (harness) => {
              const { daemon, send } = harness;
              await send({});
              let done = false;
              const sent = sendForSchedule('schedule-busy').finally(() => {
                done = true;
              });
              await new Promise((resolve) => setTimeout(resolve, 50));
              expect(done).toBe(false);
              expect(daemon.saved.size).toBe(1);
              harness.daemon.finish();
              await expect(sent).resolves.toMatchObject({ status: 'success' });
              expect(daemon.started).toEqual([...daemon.saved.keys()]);
              expect(daemon.saved.size).toBe(2);
              expect(daemon.asked[1]).toMatchObject({
                agentSend: {
                  automationDispatch: {
                    automationName: 'Morning report',
                    executionContext: 'personal',
                  },
                },
              });
            }));

          it.each([
            ['starts its turn', undefined, { status: 'success' }],
            [
              'saves it but starts no turn',
              new Error('The turn did not start.'),
              {
                status: 'failure',
                chatSend: { address: { kind: 'bot' }, state: 'sent' },
              },
            ],
          ])(
            'CAN-9909: goes to core-daemon with its notice for a Bot whose other turns it runs, and says so when core-daemon %s',
            (_what, refusal, recorded) =>
              withSends(async (harness) => {
                stub(await import('../canopy-runtime/electron-daemon-owner'), {
                  unservedTurnBilling: () => Promise.resolve(undefined),
                });
                stub(await import('../canopy-runtime/own-plugins-need-app'), {
                  ownPluginsNeedApp: () => Promise.resolve(false),
                });
                stand(
                  jest.spyOn(chatSession, 'openDaemonChatSession'),
                ).mockResolvedValue({
                  runtime: { agentCustody: 'desktop' },
                  manifest: {
                    schemaRevisions: new Map([
                      [
                        'core.chat.message.send',
                        CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION,
                      ],
                    ]),
                  },
                } as never);
                const handed: ChatSendMessageRequest[] = [];
                stand(
                  jest.spyOn(
                    await import('../app-advisor/daemon-bot-turn'),
                    'sendBotTurnToDaemon',
                  ),
                ).mockImplementation(
                  async (request, _selection, _send, checks) => {
                    handed.push(request);
                    await checks.beforeSave();
                    checks.onSave?.('asked');
                    checks.onSave?.('saved');
                    if (refusal) throw refusal;
                    return 'dispatched';
                  },
                );
                await expect(
                  sendForSchedule('schedule-served-bot'),
                ).resolves.toMatchObject(recorded);
                expect(handed).toMatchObject([
                  {
                    automationDispatch: {
                      automationName: 'Morning report',
                      executionContext: 'personal',
                    },
                  },
                ]);
                expect(harness.daemon.started).toEqual([]);
                expect(harness.daemon.asked).toEqual([]);
              }),
          );

          it("CAN-9909: is refused, not run, when the Bot's chat changes its owner while the message waits", () =>
            withSends(async (harness) => {
              recordedOwner = undefined;
              stub(await import('../services/chat-authorization-facts'), {
                readChatAuthorizationFacts: () =>
                  Promise.resolve({ executionContext: recordedOwner }),
              });
              const { daemon, send } = harness;
              await send({});
              const sent = sendForSchedule('schedule-owner-moves');
              await new Promise((resolve) => setTimeout(resolve, 50));
              recordedOwner = 'org:0b9f3c2e-7d41-4c55-9a7e-2f1e6d8b4a10';
              daemon.finish();
              await expect(sent).resolves.toMatchObject({
                status: 'failure',
                outputs: { state: 'not_sent' },
              });
              expect(daemon.saved.size).toBe(1);
              expect(daemon.started).toHaveLength(1);
            }));

          it('CAN-9909: goes to core-daemon again when the answer to its save is lost, also if the app would now run it', () =>
            withSends(async (harness) => {
              const owner =
                await import('../canopy-runtime/electron-daemon-owner');
              const payer = stand(
                jest.spyOn(owner, 'unservedTurnBilling'),
              ).mockResolvedValue(undefined);
              stub(await import('../canopy-runtime/own-plugins-need-app'), {
                ownPluginsNeedApp: () => Promise.resolve(false),
              });
              stand(
                jest.spyOn(chatSession, 'openDaemonChatSession'),
              ).mockResolvedValue({
                runtime: { agentCustody: 'desktop' },
                manifest: {
                  schemaRevisions: new Map([
                    [
                      'core.chat.message.send',
                      CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION,
                    ],
                  ]),
                },
              } as never);
              const handed: string[] = [];
              stand(
                jest.spyOn(
                  await import('../app-advisor/daemon-bot-turn'),
                  'sendBotTurnToDaemon',
                ),
              ).mockImplementation(
                async ({ userMessageId }, _selection, _send, checks) => {
                  handed.push(userMessageId);
                  await checks.beforeSave();
                  checks.onSave?.('asked');
                  if (handed.length === 1) {
                    checks.onSave?.('unanswered');
                    payer.mockResolvedValue('own_key');
                    throw unreachable();
                  }
                  checks.onSave?.('saved');
                  return 'already_accepted';
                },
              );
              await expect(
                sendForSchedule('schedule-lost-answer'),
              ).resolves.toMatchObject({ status: 'success' });
              expect(handed).toHaveLength(2);
              expect(new Set(handed).size).toBe(1);
              expect(harness.daemon.started).toEqual([]);
              expect(harness.daemon.asked).toEqual([]);
            }));

          it('hands core-daemon its sender beside its notice', () =>
            withSends(async (harness) => {
              const { asked, launches: launched } = harness.daemon;
              await expect(
                sendForSchedule('schedule-own-peer'),
              ).resolves.toMatchObject({ status: 'success' });
              expect(asked).toHaveLength(1);
              expect(asked[0]).toMatchObject({
                text: 'Post the release notes.',
                agentSend: {
                  automationDispatch: {
                    automationName: 'Morning report',
                    executionContext: 'personal',
                    presentation: 'background',
                  },
                  agentSent: { sender: { automationId: 'schedule-1' } },
                },
              });
              expect(asked[0]).not.toHaveProperty('automationDispatch');
              expect(launched).toHaveLength(1);
              expect(launched[0]).toMatchObject({
                messageId: asked[0]?.messageId,
              });
              expect(harness.daemon.started).toEqual([asked[0]?.messageId]);
            }));

          it.each([
            [
              'was refused as not sent',
              (daemon: Worker['daemon']): void => {
                daemon.onConnect = (): void => {
                  throw launchRefused('not_admitted');
                };
              },
              { outputs: { state: 'not_sent', message_id: '' } },
            ],
            [
              'got no answer as one the Bot may have',
              (daemon: Worker['daemon']): void => {
                daemon.loseSaveReply(4);
                jest
                  .mocked(messageLookup.findDaemonChatMessage)
                  .mockResolvedValue(undefined);
              },
              { outputs: { state: 'unconfirmed' } },
            ],
            [
              'is in the chat without its turn as sent',
              (daemon: Worker['daemon']): void => {
                daemon.launchError = launchRefused('model_policy_blocked');
              },
              { chatSend: { address: { kind: 'bot' }, state: 'sent' } },
            ],
          ] as const)('records a message that %s', (_what, fail, recorded) =>
            withSends(async (harness) => {
              const { daemon } = harness;
              fail(daemon);
              const failed = await sendForSchedule('schedule-failed');
              expect(failed).toMatchObject({ status: 'failure', ...recorded });
              if (failed.outputs.state !== 'not_sent') {
                const id = daemon.only().messageId;
                expect(failed.outputs.message_id).toBe(id);
                if (failed.chatSend)
                  expect(failed.chatSend.userMessageId).toBe(id);
              } else expect(daemon.saved.size).toBe(0);
              expect(daemon.started).toEqual([]);
            }),
          );
        });
      });

      describe("K: an agent's own message", () => {
        const WORDS = 'Please prepare the release notes.';
        const SOURCE = {
          projectId: OTHER_BOT,
          worktreeId: PRIMARY,
          chatId: CHAT,
        };
        const agentSend = (
          context: object = {},
        ): ReturnType<typeof sendOrchestration.dispatchAgentChatSend> =>
          sendOrchestration.dispatchAgentChatSend(
            {
              type: 'bots.send_message',
              botId: BOT.replace('--', '_'),
              taskId: ENTRY,
              chatId: CHAT,
              text: WORDS,
            },
            { caller: { kind: 'app_advisor', source: SOURCE }, ...context },
          );
        beforeEach(() => {
          stub(senderContext, {
            sendingTurnBotModeOrigins: () => Promise.resolve([]),
            sendingTurnBotRecord: () => Promise.resolve([]),
          });
        });

        describe("over main's own connection to core-daemon", () => {
          it("hands over an agent's message with its sender and the Bots that started it", () =>
            withSends(async (harness) => {
              const { asked } = harness.daemon;
              const userMessageId = 'agent-message-1';
              await expect(
                agentSend({
                  fixedIds: { commandId: 'command-1', userMessageId },
                }),
              ).resolves.toMatchObject({
                disposition: 'started',
                messageId: userMessageId,
              });
              expect(asked).toHaveLength(1);
              expect(asked[0]).toMatchObject({
                messageId: userMessageId,
                text: WORDS,
                agentSend: {
                  version: 1,
                  agentSent: { sender: { kind: 'bot', botId: SENDER_BOT } },
                  provenance: {
                    acceptedInputId: userMessageId,
                    botModeOrigins: [SENDER_BOT],
                  },
                  hiddenContext: { kind: 'agent-sender-context' },
                },
              });
              expect(asked[0]).not.toHaveProperty('mainHosted');
              expect(harness.daemon.started).toEqual([
                harness.daemon.only().messageId,
              ]);
              expect(harness.daemon.only().text).toBe(WORDS);
            }));

          it("stays refused by the connection for a sender main didn't open a send for", () =>
            withSends(async ({ send, daemon }) => {
              const { asked } = daemon;
              const request: ChatSendMessageRequest = {
                ...composerRequest({
                  userMessageId: 'claimed-9',
                  initiationSource: undefined,
                }),
                ...(await senderContext.buildAgentSenderRequest(
                  SOURCE,
                  'claimed-9',
                  BOT,
                  [],
                )),
              };
              await expect(send(request)).rejects.toThrow(
                'Untrusted chat input',
              );
              await expect(
                runAsHostedBotDelivery('canopy-agent', request, () =>
                  hostedBotWatcher.deliverHostedBotMessage(request),
                ),
              ).rejects.toThrow();
              const attempt = openMainHostedTurn(request);
              await expect(attempt.open(request)).rejects.toMatchObject({
                payload: { kind: 'capability_unavailable' },
              });
              expect(asked).toEqual([]);
              await closeMainHostedTurn(attempt, 'withdrawn');
            }));
        });
      });
    });

    describe('L: a Bot chat that owes its agent the earlier conversation (CAN-9908)', () => {
      const EARLIER = 'Person: ship on Friday. Bot: noted.';
      const serveHistory = async (
        { daemon }: Worker,
        readable = true,
      ): Promise<{
        prompts: string[];
        read: jest.Mock;
        patches: unknown[];
        stored: Partial<PersistedChatTab>;
      }> => {
        const { buildDaemonTurnRunParams } =
          await import('../../../../core-daemon/src/chat-turn-launch-builder');
        const { createClaudeSessionSaver } =
          await import('../../../../core-daemon/src/chat-turn-claude-session');
        const prompts: string[] = [];
        const read = jest.fn();
        const patches: unknown[] = [];
        const stored: Partial<PersistedChatTab> = {
          providerSwitchSeedPending: true,
        };
        choices = stored;
        daemon.prepareLaunch = async (id): Promise<void> => {
          const { text, launchIntent: intent } =
            CoreChatMessageSendParamsSchema.parse(daemon.saved.get(id));
          if (!intent) throw new Error('Missing Bot launch intent');
          const tab: PersistedChatTab = {
            id: CHAT,
            title: 'Bot',
            createdAt: CREATED_AT,
            providerType: 'claude',
            approvalMode: 'full-access',
            ...stored,
            messages: [buildUserMessage({ userMessageId: id, text }, 2)],
          };
          const state: Awaited<
            ReturnType<
              Parameters<typeof buildDaemonTurnRunParams>[1]['getState']
            >
          > = {
            tabsFile: { version: 1, tabs: [tab], activeTabId: CHAT },
            archivesFile: { version: 1, archived: [] },
            runtimeByChatId: {},
          };
          const getState = (): Promise<typeof state> => Promise.resolve(state);
          const turnRunId = 'run:' + id;
          const built = await buildDaemonTurnRunParams(
            {
              key: {
                scope: { projectId: BOT, worktreeId: ENTRY },
                chatId: CHAT,
                messageId: id,
                eventNamespace: 'initial',
                admissionGeneration: 1,
              },
              turnRunId,
              intent,
              setup: {
                instructions: () => Promise.resolve(undefined),
                memory: () => Promise.resolve(undefined),
                bot: () =>
                  Promise.resolve({
                    systemPromptAppend: 'You are a Bot.',
                    globalInstructionsBlock: null,
                    opening: [],
                    memory: null,
                  }),
              },
            },
            {
              getState,
              getTurnLaunchAttempts: jest
                .fn()
                .mockResolvedValue({ version: 1, floor: 0, records: [] }),
              consumeTranscript: async (_scope, chatId, _full, consume) => {
                read(chatId);
                if (!readable) throw unreachable();
                return consume(
                  (async function* (): AsyncGenerator<
                    ReturnType<typeof buildUserMessage>
                  > {
                    yield buildUserMessage(
                      { userMessageId: 'earlier', text: EARLIER },
                      1,
                    );
                    yield {
                      id: 'reply',
                      role: 'assistant',
                      timestamp: 2,
                      blocks: [{ type: 'text', text: 'Understood.' }],
                    };
                    yield* (await getState()).tabsFile.tabs[0].messages;
                  })(),
                );
              },
            },
            {
              revision: () => intent.approval.policyRevision,
              revisionKey: () => '1',
            },
          );
          if (!built.ok) throw launchRefused(built.refusal);
          prompts.push(JSON.stringify(built.params.launch?.prompt.blocks));
          const saver = createClaudeSessionSaver({
            chatId: CHAT,
            attemptRef: 'attempt:' + id,
            turnRunId,
            stored: built.storedSession,
            seeded: built.seeded,
          });
          saver.namesData({
            type: 'assistant',
            session_id: 'provider-session',
          });
          const { ChatTurnLaunchAttemptsView } =
            await import('../../../../core-daemon/src/chat-host-ports');
          const attempts = new ChatTurnLaunchAttemptsView(undefined, 1);
          attempts.put({
            attemptRef: 'attempt:' + id,
            admissionGeneration: 1,
            chatId: CHAT,
            messageId: id,
            eventNamespace: 'initial',
            state: 'claimed',
            claim: {
              turnRunId,
              launchRequestId: 'launch:' + id,
              intentDigest: 'digest',
            },
          });
          await saver.save(async (build) => {
            const changes = build(await getState(), attempts);
            patches.push(...changes);
            for (const change of changes) {
              if (change.type !== 'tab.metadata_patched') continue;
              if (change.patch.providerSwitchSeedPending === null)
                delete stored.providerSwitchSeedPending;
              if (change.patch.sdkSessionId)
                stored.sdkSessionId = change.patch.sdkSessionId;
            }
          });
        };
        return { prompts, read, patches, stored };
      };

      it('gives it to an agent that has no session of its own yet, once, and the chat then owes nothing', () =>
        workerBot(
          async (h) => {
            const { prompts, read, patches, stored } = await serveHistory(h);
            await h.send({ deferredToolsAllowed: true });
            expect(h.daemon.only().text).toBe(TEXT);
            expect(prompts[0]).toContain(EARLIER);
            expect(prompts[0]).toContain(TEXT);
            expect(prompts[0].indexOf(EARLIER)).toBeLessThan(
              prompts[0].indexOf(TEXT),
            );
            expect(patches).toMatchObject([
              {
                tabId: CHAT,
                patch: {
                  providerSwitchSeedPending: null,
                  sdkSessionId: 'provider-session',
                },
              },
            ]);
            expect(stored.providerSwitchSeedPending).toBeUndefined();
            h.daemon.finish();
            await h.send({
              userMessageId: 'message-2',
              sdkSessionId: 'provider-session',
            });
            expect(h.daemon.started).toEqual(['message-1', 'message-2']);
            expect(prompts[1]).not.toContain(EARLIER);
            expect(read.mock.calls).toEqual([[CHAT]]);
          },
          { messageCount: 4 },
        ));

      it('sends nothing without it, and the chat still owes it', () =>
        workerBot(
          async (h) => {
            const { prompts, read, patches, stored } = await serveHistory(
              h,
              false,
            );
            await expect(h.send({})).rejects.toMatchObject({
              payload: { details: { reason: 'owed_history' } },
            });
            expect(read).toHaveBeenCalledWith(CHAT);
            expect(prompts).toEqual([]);
            expect(patches).toEqual([]);
            expect(stored.providerSwitchSeedPending).toBe(true);
            expect(h.daemon.started).toEqual([]);
          },
          { messageCount: 4 },
        ));
    });

    describe('K: a Slack or Telegram message to a Bot (CAN-9910)', () => {
      const ID = 'slack-message-1';
      let paired: boolean;
      const agentSends = (): Promise<{ outcome: string; reason?: string }> =>
        dispatchRemoteChatSend(
          {
            schemaVersion: 1,
            commandId: `send-${ID}`,
            projectId: BOT,
            worktreeId: ENTRY,
            origin: 'portal',
            command: {
              type: 'chat.send_message',
              chatId: CHAT,
              userMessageId: ID,
              text: 'Which branch?',
              agentSent: OUTSIDE_AGENT as never,
            },
          },
          {
            caller: {
              principalId: 'remote-device:hosted-root',
              clientInstanceId: 'hosted-session:session-1',
              authorityId: 'local-desktop',
              interfaceKind: 'desktop',
              grants: ['core.chat.write'],
            },
            executionOptions: {
              remoteInput: true,
              legacyCodexEffort: true,
              canCommitSend: () => paired,
            },
            releaseAdmission: () => undefined,
          } as unknown as Parameters<typeof dispatchRemoteChatSend>[1],
        );
      const run = (each: (harness: Worker) => Promise<void>): Promise<void> =>
        workerBot(each, { model: MODEL });
      const nothingRan = ({ daemon }: Worker): void => {
        expect(daemon.started).toEqual([]);
        expect(daemon.running).toBeUndefined();
      };
      beforeEach(() => {
        paired = true;
        keepSavedMode();
      });

      it('answers a message to a chat closed right before the send reads it as not found, and to a read-only one as refused (CAN-9911)', () =>
        run(async (harness) => {
          harness.setRow({ model: MODEL, closed: true });
          await expect(agentSends()).resolves.toMatchObject({
            outcome: 'not_found',
          });
          harness.setRow({ model: MODEL, readOnly: true });
          await expect(agentSends()).resolves.toMatchObject({
            outcome: 'rejected',
            reason: 'This chat cannot take a message now. Nothing was sent.',
          });
          expect(harness.daemon.asked).toEqual([]);
          nothingRan(harness);
        }));

      it.each(['before the save', 'on connection', 'after saving'] as const)(
        'gives the Bot nothing when its session loses its pairing %s',
        (stage) =>
          run(async (harness) => {
            const revoke = (): void => {
              paired = false;
            };
            if (stage === 'before the save') beforeSave(revoke);
            else if (stage === 'on connection')
              harness.daemon.onConnect = revoke;
            else harness.daemon.afterSave = revoke;
            await expect(agentSends()).resolves.toMatchObject({
              outcome: 'rejected',
              reason: REMOTE_SEND_REVOKED_REASON,
            });
            expect(harness.daemon.started).toEqual([]);
            await until(() => harness.daemon.running === undefined);
          }),
      );

      it('says the same when that message is sent again, and runs nothing', () =>
        run(async (harness) => {
          harness.daemon.losesLaunch = true;
          await expect(agentSends()).rejects.toThrow(
            REMOTE_SEND_UNCONFIRMED_REASON,
          );
          expect(harness.daemon.only().messageId).toBe(ID);
          await expect(agentSends()).rejects.toThrow(
            REMOTE_SEND_UNCONFIRMED_REASON,
          );
          expect(harness.daemon.started).toEqual([]);
        }));
    });
  });
}
