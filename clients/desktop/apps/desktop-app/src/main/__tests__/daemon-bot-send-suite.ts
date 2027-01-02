import { randomUUID } from 'node:crypto';
import * as appErrorPolicy from '../ipc/app-error-policy';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type * as SessionModule from '@canopy/core-runtime/node/agent/session';
import type * as DispatchAuthorizationModule from '../services/chat-dispatch-authorization';
import type * as AppAdvisorChatServiceModule from '../app-advisor/chat-service';
import type * as ApprovalModeResolutionModule from '../lib/approval-mode-resolution';
import type * as ChatTabsReaderModule from '../lib/chat-tabs-reader';
import * as liveModes from '../approvals/live-approval-modes';
import * as agentHostRoute from '@canopy/desktop-shared/node/agent-host-route/selector';
import { installPreferencesNormalizationEnvironment } from '@canopy/desktop-shared/node/preferences/normalization-environment';
import { isDeepStrictEqual } from 'node:util';
import { ELECTRON_PREFERENCES_MODEL_FACTS } from '../lib/preferences-model-facts';
import {
  IPC_CHANNELS,
  type ApprovalMode,
  type ChatSendMessageRequest,
  type PersistedChatTab,
  type ChatTabPluginSelections,
  type ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import { registerIpcHandler } from '../ipc/register';
import { registerChatHandlers } from '../ipc/chat';
import { turnBotModeOrigins } from '../bots/bot-mode-origins';
import { getBotRegistryStore } from '../bots/store-runtime';
import { createCoreBotsModule } from '@canopy/core-runtime/node/bots/module';
import * as botSettings from '../bots/bot-settings';
import { capabilitiesForDaemonTurn } from '../canopy-runtime/daemon-turn-capabilities';
import { endDaemonSendWaits } from '../canopy-runtime/daemon-chat-send-launch';
import * as pluginOverlay from '../plugins/global-plugin-overlay';
import { runSendAgentMessageHostAction } from '../pipelines/host-send-agent-message';
import { workflowBotChatRead } from '../agent-messaging/workflow-bot-chat-read';
import * as daemonBotsRoute from '../lib/daemon-bots-route';
import * as senderContext from '../agent-messaging/sender-context';
import * as sendOrchestration from '../agent-messaging/send-orchestration';
import { runLiveAgentSend } from '../agent-messaging/live-agent-sends';
import * as turnOverrides from '../agent-messaging/turn-override';
import {
  assertHostedBotSend,
  runAsHostedBotDelivery,
} from '../app-advisor/hosted-bot-turn';
import { initAiGatewayModels } from '@canopy/execution-engine/model-catalog';
import { projectHostedTurnSettings } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { botTriggerWatcherKind } from '@canopy/protocol/bots/bot-triggers';
import { type BotId } from '@canopy/protocol/chat-targets';
import {
  BOT_DECISION_WATCHER_KIND,
  CORE_CHAT_HOSTED_TURN_BILLING_REVISION,
  CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
  CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION,
  CORE_CHAT_SEND_SUPERSEDE_OUTCOME_REVISION,
  CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
  CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_REVISION,
  CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION,
  CoreChatHostedTurnSettingsGetResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  dispatchRemoteChatSend,
  REMOTE_SEND_REVOKED_REASON,
  REMOTE_SEND_UNCONFIRMED_REASON,
} from '../canopy-runtime/remote-chat-command-send';
import { resetComposerAttemptsForTests } from '../canopy-runtime/local-composer-press';
import * as discovery from '../project-discovery/runtime-state';
import * as ingress from '../services/active-chat-input';
import {
  deliverGeneratedWatcherMessageToChat,
  deliverWatcherMessageToChat,
} from '../services/watcher-chat-delivery';
import {
  resetMainHostedTurnsForTests,
  type MainHostedTurnTarget,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import * as chatSession from '../canopy-runtime/daemon-chat-session';
import { isPassingRefusal } from '../agent-messaging/passing-refusals';
import * as messageLookup from '../canopy-runtime/daemon-chat-message-lookup';
import * as pairedMessage from '../canopy-runtime/paired-message-in-chat';
import * as advisorPresentation from '../app-advisor/advisor-presentation';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { desktopRunId } from '../lib/workspace-startup';
import { drainActivationJourneyWrites } from '../notifications/campaigns/journey-state';
import { getPlanFileSyncService } from '../lib/plan-file-sync';
import * as voiceBridge from '../voice/voice-bridge';
import { LEGACY_PERSISTENT_EFFORT_REFUSAL } from '../remote-control/host/persistent-effort-compatibility';
import type * as BridgeWindowModule from '../remote-control/host/bridge-window';
import { setRemoteControllerNameResolver } from '../remote-control/host/remote-sender-label';
import { daemonChatSnapshot } from '../canopy-runtime/daemon-chat-view';
import * as construction from '../services/chat-state-construction-gate';
import * as chatState from '../services/chat-state-service';
import * as chatQueue from '../services/chat-queue-service';
import * as chatScope from '../services/session-chat-scope-reads';
import type * as HostedSettingsModule from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import type { HostedTurnField } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import * as daemonChatRoute from '../canopy-runtime/daemon-chat-route';
import * as chatStatePort from '../ipc/chat-state';
import { SEND_JOURNAL_FILE } from '../pipelines/host-send-agent-message-state';
import { runLiveSendStep } from '../pipelines/live-send-steps';

import { SLACK_AMBIENT_UNAVAILABLE_REFUSAL } from '@canopy/protocol/remote-control/channels';
import * as approvalAuthority from '../lib/chat-turn-approval-authority';
import { SERVICE_ANSWER_WAIT } from '../lib/stored-send-settings';
import {
  BOT_TURN_PAYER_NEEDS_APP,
  BOT_TURN_VARIABLES_NEED_APP,
  botTurnContextForDaemon,
} from '../bots/turn-context';
import { BOT_BILLING_CHOICE_DAMAGED } from '../bots/bot-payer';
import { AUTOMATION_OWNER_DIFFERS } from '../app-advisor/bot-automation-owner';
import { AUTOMATION_CHAT_WAIT } from '../services/automation-chat-turns';
import { unsentPromptErrorId } from '@canopy/agent-transcript/lib/turn-boundary';
import { setDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { ScopedGlobalInstruction } from '@canopy/protocol/global-instructions';
import type * as TurnRunsModule from '../agent-runs/turn-runs';
import {
  SAVED_PREFERENCES,
  savePreferenceFiles,
} from './damaged-preferences-memory-suite';
import type * as ResolveWorktreeModule from '../lib/resolve-worktree';
import type { MainHostedBotSendHost } from './main-hosted-bot-send-suite';
import { coreDaemonPayerOf } from './bot-payer-check';

const CREATED_AT = '2026-12-21T00:00:00.000Z';
const CHAT = 'chat-bot-hosted';
const BOT = `bot--${'0'.repeat(25)}1`;
const OTHER_BOT = `bot--${'0'.repeat(25)}2`;
const DEFAULT_BOT = 'app-advisor';
const ENTRY = '1a5c0b3e-1d2f-4e6a-8b9c-0d1e2f3a4b5c';
const PRIMARY = 'home';
const TEXT = 'What is on my list today?';
const MEMORY_BLOCK = '<bot_memory>The person ships on Fridays.</bot_memory>';
const DEVICE_SENDER = 4216;
const DEVICE_ID = 'controller-device';
const DEVICE_LABEL = 'Studio Mac';
const BOT_CHAT = { projectId: BOT, worktreeId: ENTRY, chatId: CHAT };
const MODEL = 'claude-sonnet-4-6';
const ARCHIVED = { archive: { state: 'archived', since: CREATED_AT } };
const SESSION = '@canopy/core-runtime/node/agent/session';
const HOSTED_SETTINGS = '../canopy-runtime/daemon-chat-hosted-turn-settings';
const SENDER_BOT = OTHER_BOT.replace('--', '_') as BotId;
const DELEGATE = {
  initiationSource: 'automation',
  internalRow: {
    kind: 'delegation-request',
    delegationId: 'delegation-1',
    displayLine: 'Delegate: Reviewer',
  },
  agentSent: {
    kind: 'managed_delegate',
    delegationId: 'delegation-1',
    title: 'Reviewer',
  },
} as const satisfies Partial<ChatSendMessageRequest>;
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

export type DaemonBotSendHost = MainHostedBotSendHost;
const unreachable = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message: 'The desktop daemon is not reachable now.',
    details: { reason: 'host_unavailable' },
    retry: { kind: 'same_request', delayMs: 1 },
  });

interface Save {
  readonly scope?: object;
  readonly messageId: string;
  readonly text: string;
  readonly launchIntent?: {
    readonly approval: { readonly mode: ApprovalMode };
    readonly harness?: object;
    readonly model?: object;
    readonly cwdRootId?: string;
  };
  readonly agentSend?: object;
  readonly hostSend?: Readonly<Record<string, unknown>>;
  readonly remoteBridge?: object;
  readonly [field: string]: unknown;
}

class CoreDaemon {
  prepareLaunch: ((id: string) => Promise<void>) | undefined;
  readonly launches: Record<string, unknown>[] = [];
  readonly asked: Save[] = [];
  readonly saved = new Map<string, Save>();
  readonly started: string[] = [];
  readonly stopped: string[] = [];
  onConnect: (() => void) | undefined;
  afterSave: (() => void) | undefined;
  queued: boolean | undefined;
  refusal: { readonly reason: string; readonly shown?: string } | undefined;
  launchError: Error | undefined;
  endAnswer: 'ended' | 'started' | undefined;
  launchRevision: number = CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION;
  readonly ended: string[] = [];
  running: string | undefined;
  losesLaunch = false;
  sendRevision = 1;
  refusesSaveOnce: Error | undefined;
  private lostReplies = 0;
  private readonly refused = new Map<
    string,
    { readonly reason: string; readonly shown?: string }
  >();

  loseSaveReply(times = 1): void {
    this.lostReplies = times;
  }

  finish(): void {
    this.running = undefined;
  }

  stopBeforeStart(): void {
    this.afterSave = (): void => {
      this.afterSave = undefined;
      endDaemonSendWaits(BOT_CHAT);
      this.stopped.push(...this.saved.keys());
    };
  }

  only(): Save {
    const [save, ...others] = this.saved.values();
    if (!save || others.length > 0) throw new Error('Expected one message.');
    return save;
  }

  readonly instruction = (
    name: string,
    params: Record<string, unknown>,
  ): Promise<unknown> =>
    Promise.resolve().then(() => {
      if (name === 'core.chat.message.send') return this.save(params as never);
      if (name === 'core.chat.turn.launch') {
        this.launches.push(params);
        const id = String(params.messageId);
        return Promise.resolve(this.prepareLaunch?.(id)).then(() =>
          this.launch(id, params.intent),
        );
      }
      if (name === 'core.chat.send.supersede' && this.endAnswer) {
        const { messageId } = params.endUnstarted as { messageId: string };
        const applied = {
          outcome: 'applied',
          commandId: params.commandId,
          entityId: params.chatId,
          messageId,
        };
        if (this.endAnswer === 'started')
          return {
            ...applied,
            unstarted: 'unchanged',
            unchangedOutcome: 'started',
          };
        this.ended.push(messageId);
        return { ...applied, unstarted: 'ended' };
      }
      if (name === 'core.chat.turn.cancel') {
        const { messageId } = params.attempt as { messageId: string };
        this.stopped.push(messageId);
        return { attemptStop: 'stopped' };
      }
      throw new Error(`Unexpected ${name}`);
    });

  readonly query = (): Promise<unknown> =>
    Promise.resolve({
      messages: [...this.refused].flatMap(([id, { shown }]) =>
        shown
          ? [
              {
                id: unsentPromptErrorId(id),
                blocks: [{ type: 'error', text: shown }],
              },
            ]
          : [],
      ),
    });

  readonly open = (): Promise<unknown> => {
    this.onConnect?.();
    return Promise.resolve({
      runtime: { agentCustody: 'desktop' },
      instruction: this.instruction,
      query: this.query,
      signal: new AbortController().signal,
      manifest: {
        schemaRevisions: new Map([
          [
            'core.chat.message.send',
            CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_REVISION,
          ],
          ['core.chat.turn.launch', this.launchRevision],
          ['core.chat.message.send', this.sendRevision],
          [
            'core.chat.send.supersede',
            this.endAnswer ? CORE_CHAT_SEND_SUPERSEDE_OUTCOME_REVISION : 1,
          ],
        ]),
      },
    });
  };

  private readonly receiptOf = (
    id: string,
  ): { attemptRef: string; admissionGeneration: number } => ({
    attemptRef: `attempt:${id}`,
    admissionGeneration: 1,
  });

  private save(params: Save & { readonly commandId: string }): object {
    const { commandId, messageId } = params;
    this.asked.push(params);
    const refusal = this.refusesSaveOnce;
    this.refusesSaveOnce = undefined;
    if (refusal) throw refusal;
    const fresh = !this.saved.has(messageId);
    if (fresh) this.saved.set(messageId, params);
    this.afterSave?.();
    if (this.lostReplies > 0) {
      this.lostReplies -= 1;
      throw unreachable();
    }
    return {
      commandId,
      messageId,
      revision: 1,
      outcome: fresh ? 'applied' : 'already_applied',
      launchReceipt: this.receiptOf(messageId),
      ...(this.queued !== undefined && { queued: this.queued }),
      ...(params.agentSend && {
        agentSendAcceptance: {
          acceptedInputId: messageId,
          disposition: 'started',
          acceptedAt: CREATED_AT,
        },
      }),
    };
  }

  private launch(id: string, intent: unknown): object {
    if (this.losesLaunch) throw unreachable();
    if (this.launchError) throw this.launchError;
    const binding = {
      ...this.receiptOf(id),
      turnRunId: `run:${id}`,
      durableRevision: 1,
    };
    if (this.stopped.includes(id))
      return {
        disposition: 'stopped',
        ...binding,
        reason: 'stopped_before_handoff',
      };
    if (this.started.includes(id))
      return { disposition: 'accepted', ...binding };
    if (this.refusal && !this.refused.has(id))
      this.refused.set(id, this.refusal);
    const refused = this.refused.get(id);
    if (refused)
      return { disposition: 'rejected', ...binding, reason: refused.reason };
    const { launchIntent } = this.saved.get(id) ?? {};
    if (launchIntent && !isDeepStrictEqual(launchIntent, intent))
      throw new CanopyOperationError({
        kind: 'conflict',
        code: 'core.chat.turn.launch.refused',
        message: 'The launch settings changed.',
        details: { reason: 'intent_changed' },
        retry: { kind: 'never' },
      });
    this.started.push(id);
    this.running = id;
    return { disposition: 'accepted', ...binding };
  }
}

interface Harness {
  readonly daemon: CoreDaemon;
  readonly homeOf: (projectId: string) => string;
  readonly saveBot: (fields: Record<string, unknown>) => Promise<void>;
  readonly setMode: (mode: BotMode) => void;
  readonly send: (fields: Partial<ChatSendMessageRequest>) => Promise<unknown>;
  readonly sendFromDevice: (
    fields: Partial<ChatSendMessageRequest>,
    paired: () => boolean,
  ) => Promise<unknown>;
  readonly onScopeRead: (run: (() => void) | undefined) => void;
  readonly dispatchBot: (
    request: ChatSendMessageRequest,
    options?: Partial<Parameters<Dispatch>[1]>,
  ) => Promise<unknown>;
  readonly appSessions: jest.SpyInstance;
  readonly mainWrites: () => number;
  readonly setRow: (next: typeof row) => void;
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
  readonly providerId?: 'codex' | 'ollama' | 'cursor' | 'opencode';
  readonly executionHarness?: 'claude' | 'codex';
  readonly thinkingLevel?: string;
  readonly speed?: string;
  readonly messageCount?: number;
  readonly closed?: boolean;
  readonly readOnly?: boolean;
} = {};
let choices: Partial<PersistedChatTab> | 'unread' = {};
let unreadable: readonly HostedTurnField[] = [];
let unanswered: () => Error = unreachable;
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
          throw unanswered();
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

const stub = <T extends object>(
  module: T,
  answers: Partial<Record<keyof T, () => unknown>>,
): void => {
  type Fakes = Record<string, () => unknown>;
  const target = module as unknown as Fakes;
  for (const [name, answer] of Object.entries(answers as unknown as Fakes))
    stand(jest.spyOn(target, name)).mockImplementation(answer);
};

export async function withDaemonBotHarness(
  host: DaemonBotSendHost,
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
    const saveBot: Harness['saveBot'] = (fields) =>
      json('bots.json', {
        version: 1,
        bots: [
          record('app_advisor', { name: 'Orchestrator' }),
          record(BOT.replace('--', '_'), fields),
          record(SENDER_BOT),
        ],
      });
    installPreferencesNormalizationEnvironment(
      ELECTRON_PREFERENCES_MODEL_FACTS,
    );
    await saveBot({});
    for (const projectId of [BOT, OTHER_BOT, DEFAULT_BOT]) {
      await mkdir(homeOf(projectId), { recursive: true });
      const entries = projectId === OTHER_BOT ? [] : [ENTRY, 'global'];
      await json(`app-workspaces/${projectId}/work-entries.json`, {
        version: 1,
        entries: entries.map((id) => ({ id, createdAt: CREATED_AT })),
      });
    }

    let mode: BotMode = 'autopilot';
    const storedMode = (): Promise<object> =>
      Promise.resolve({
        mode,
        source: 'bot',
        cappedByOrg: false,
        orgMaximum: null,
      });
    stub(await import('../bots/gate'), { isBotsExperimentEnabled: () => true });
    stub(await import('../bots/bot-owner-scope'), {
      readBotModeContext: () => Promise.resolve({ kind: 'personal' }),
      readBotModeNoLift: storedMode,
      readBotTurnMode: storedMode,
    });
    stub(await import('../memory/local/prepare'), {
      prepareBotMemoryContext: () =>
        Promise.resolve({ renderedBlock: MEMORY_BLOCK }),
    });
    stub(getPlanFileSyncService(), {
      beginTurn: () => ({ end: jest.fn() }),
    });
    stub(await import('../lib/daemon-app-advisor-route'), {
      scaffoldAppAdvisorHomeInDaemon: () => Promise.resolve(),
    });
    stub(await import('../app-advisor/runtime'), {
      createAppAdvisorToolRuntime: () => ({}),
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
    stub(await import('../resource-monitor'), {
      getResourceMonitorService: () => ({
        reserveChatTurnStart: (): Promise<object> =>
          Promise.resolve({ release: jest.fn() }),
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

    const appSessions = stand(
      jest.spyOn(sessions, 'getOrCreateRoutedSession'),
    ).mockRejectedValue(new Error('The app runs no turn of these Bots.'));
    stub(sessions, { getLiveRoutedSession: () => undefined });
    jest.mocked(sessions.getSession).mockReturnValue(undefined);
    jest.mocked(sessions.destroySession).mockResolvedValue(undefined);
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
    stub(approvalAuthority, {
      resolveCommittedChatApprovalMode: () => Promise.resolve('full-access'),
    });
    const { handlers } = createCoreBotsModule({
      dataRoot,
      isEnabled: () => true,
      projectExists: () => Promise.resolve(true),
      log: () => undefined,
    }).module;
    stub(await import('../app-advisor/bot-chat-needs-app'), {
      botChatNeedsApp: () => Promise.resolve(false),
    });
    stub(await import('../canopy-runtime/electron-daemon-owner'), {
      unservedTurnBilling: () => Promise.resolve(undefined),
      chatTurnPayer: () => Promise.resolve('subscription'),
      getDaemonPipelineOwnerClient: () =>
        Promise.resolve({
          instruction: (
            name: 'core.bots.home.prepare',
            params: { readonly botId: BotId },
          ): unknown => handlers.instructions[name]?.(params, {} as never),
        }),
    });
    stub(await import('../services/chat-authorization-facts'), {
      readChatAuthorizationFacts: () => Promise.resolve({}),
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

    const daemon = new CoreDaemon();
    stand(jest.spyOn(chatSession, 'openDaemonChatSession')).mockImplementation(
      (() => daemon.open()) as never,
    );
    stand(jest.spyOn(chatSession, 'daemonChatRouteSession')).mockImplementation(
      (() => daemon.open()) as never,
    );
    setDesktopCanopyRuntime({
      instruction: daemon.instruction,
    } as unknown as DesktopCanopyDispatcher);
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
          items: row.closed
            ? []
            : [
                {
                  chatId: CHAT,
                  readOnly: row.readOnly,
                  title: 'Bot chat',
                  kind: 'chat',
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
                },
              ],
        },
        archives: [],
        queue: [],
        runtimeByChatId: {},
      } as unknown as Parameters<typeof daemonChatSnapshot>[0]).tabsFile;

    const scopeNow = (): NonNullable<
      Awaited<ReturnType<typeof chatScope.readSessionChatScope>>['daemon']
    > => ({
      runtimeByChatId: {
        [CHAT]: {
          status: daemon.running ? 'streaming' : 'idle',
          queuedMessageIds: [],
        },
      },
      queue: [],
      turnByChatId: {},
      runningMessageIds: daemon.running ? { [CHAT]: daemon.running } : {},
      staleChatIds: new Set<string>(),
      archivedChatIds: new Set<string>(),
    });
    let devicePaired: (() => boolean) | undefined;
    const isDevice = (from?: { id?: number }): boolean =>
      devicePaired !== undefined && from?.id === DEVICE_SENDER;
    const bridge = jest.requireMock<typeof BridgeWindowModule>(
      '../remote-control/host/bridge-window',
    );
    stand(jest.spyOn(bridge, 'resolveRemoteBridgeSender')).mockImplementation(
      (from) => (isDevice(from) ? DEVICE_ID : null),
    );
    stand(jest.spyOn(bridge, 'isRemoteBridgeSender')).mockImplementation(
      isDevice,
    );
    stand(jest.spyOn(bridge, 'remoteBridgeCommitGuard')).mockImplementation(
      (from) =>
        isDevice(from) ? (): boolean => devicePaired?.() === true : undefined,
    );
    setRemoteControllerNameResolver((deviceId) =>
      deviceId === DEVICE_ID ? DEVICE_LABEL : null,
    );
    const { remoteBridgeCaller } =
      await import('../canopy-runtime/desktop-ipc-caller');
    const grants = ['core.chat.read', 'core.chat.write'] as const;
    const deviceCaller = remoteBridgeCaller(
      { controllerDeviceId: DEVICE_ID, bridgeId: DEVICE_SENDER },
      [...grants],
    );
    stand(jest.spyOn(voiceBridge, 'voiceBridgeFor'));
    stand(jest.spyOn(advisorPresentation, 'requestAppAdvisorPresentation'));
    let scopeRead: (() => void) | undefined;
    const runtime = {
      resolveCaller: ({ sender }: { sender?: { id?: number } }): unknown => {
        if (isDevice(sender)) return deviceCaller;
        if (sender?.id !== 7) return undefined;
        return {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:7',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants,
        };
      },
      dispatcher: { instruction: daemon.instruction },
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
      (projectId, worktreeId) => {
        scopeRead?.();
        return Promise.resolve({
          tabsFile: chatFile(projectId, worktreeId),
          daemon: scopeNow(),
        });
      },
    );
    stand(jest.spyOn(chatScope, 'readSessionChatIds')).mockImplementation(
      (projectId, worktreeId) => {
        scopeRead?.();
        return Promise.resolve({
          live: chatFile(projectId, worktreeId).tabs,
          archived: new Set<string>(),
        });
      },
    );
    stub(chatScope, { isSessionChatArchived: () => Promise.resolve(false) });
    host.useRealTabReads(
      jest.requireActual<typeof ChatTabsReaderModule>(
        '../lib/chat-tabs-reader',
      ),
    );
    mainService.mockClear();

    await run({
      daemon,
      appSessions,
      homeOf,
      saveBot,
      setMode: (next) => {
        mode = next;
      },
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
      sendFromDevice: (fields, paired) => {
        if (!jest.isMockFunction(pairedMessage.pairedMessageInChat))
          stand(
            jest.spyOn(pairedMessage, 'pairedMessageInChat'),
          ).mockImplementation(({ userMessageId }) => {
            const held = daemon.saved.has(userMessageId);
            return Promise.resolve(held ? 'held' : 'absent');
          });
        devicePaired = paired;
        const device = { ...sender, id: DEVICE_SENDER };
        return call(
          IPC_CHANNELS.chatSendMessage,
          { sender: device },
          composerRequest(fields),
        );
      },
      onScopeRead: (read) => {
        scopeRead = read;
      },
      dispatchBot: (request, options) =>
        dispatchAppAdvisorChatMessage(request, {
          daemon: {},
          ...options,
        }),
      mainWrites: () => mainService.mock.calls.length,
      setRow: (next) => {
        row = next;
      },
    });
  } finally {
    await drainActivationJourneyWrites();
    setDesktopCanopyRuntime(null);
    resetMainHostedTurnsForTests();
    resetComposerAttemptsForTests();
    setRemoteControllerNameResolver(() => null);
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

const plugins = (...ids: string[]): ChatTabPluginSelections => ({
  collectionIds: ids,
  skillRefs: [],
  pluginRefs: [],
});

const keepSavedMode = (fallback: ApprovalMode = 'full-access'): void => {
  stand(
    jest.spyOn(
      jest.requireMock<typeof ApprovalModeResolutionModule>(
        '../lib/approval-mode-resolution',
      ),
      'resolvePersistedApprovalMode',
    ),
  ).mockImplementation((_project, _worktree, saved) =>
    Promise.resolve(saved ?? fallback),
  );
};

function expectNothingSaved({
  daemon,
  appSessions,
  mainWrites,
}: Harness): void {
  expect(daemon.asked).toEqual([]);
  expect(daemon.started).toEqual([]);
  expect(appSessions).not.toHaveBeenCalled();
  expect(mainWrites()).toBe(0);
}

function expectOneTurn({ daemon, appSessions, mainWrites }: Harness): void {
  expect(daemon.saved.size).toBe(1);
  expect(daemon.started).toEqual([...daemon.saved.keys()]);
  expect(appSessions).not.toHaveBeenCalled();
  expect(mainWrites()).toBe(0);
}

const settled = async (run: Promise<unknown>): Promise<string> =>
  run.then(
    (value) => JSON.stringify(value),
    (error: unknown) =>
      error instanceof Error ? error.message : JSON.stringify(error),
  );

export function registerDaemonBotSendSuite(host: DaemonBotSendHost): void {
  describe("a Bot chat's send once core-daemon runs the turn (CAN-9905)", () => {
    const withBot = (
      run: (harness: Harness) => Promise<void>,
      stored: typeof row = {},
    ): Promise<void> => withDaemonBotHarness(host, run, stored);
    const beforeSave = (run: () => void): void =>
      stub(approvalAuthority, {
        resolveCommittedChatApprovalMode: () => {
          run();
          return Promise.resolve('full-access');
        },
      });

    const realWait = { ...SERVICE_ANSWER_WAIT };
    beforeEach(() => {
      choices = {};
      unreadable = [];
      unanswered = unreachable;
      Object.assign(SERVICE_ANSWER_WAIT, { everyMs: 1, limitMs: 20 });
      liveModes.clearLiveApprovalMode(BOT, ENTRY, CHAT);
      answerStoredSettings();
    });
    afterEach(() => {
      Object.assign(SERVICE_ANSWER_WAIT, realWait);
      for (const each of spies.splice(0).reverse()) each.mockRestore();
    });

    describe('a message from the composer', () => {
      it('is saved once and starts one turn in core-daemon, never in the app', () =>
        withBot(async (harness) => {
          const { daemon, send } = harness;
          await expect(send({})).resolves.toMatchObject({
            disposition: 'dispatched',
          });
          expectOneTurn(harness);
          expect(daemon.only()).toMatchObject({
            messageId: 'message-1',
            text: TEXT,
            launchIntent: {
              harness: { providerType: 'claude', executionHarness: 'claude' },
            },
          });
          expect(daemon.only()).not.toHaveProperty('hostSend');
          expect(daemon.only()).not.toHaveProperty('agentSend');
          await expect(send({})).resolves.toMatchObject({
            disposition: 'already_accepted',
          });
          daemon.finish();
          await expect(send({})).resolves.toMatchObject({
            disposition: 'already_accepted',
          });
          expectOneTurn(harness);
        }));

      it('ends the session the app kept from an earlier turn, and only once core-daemon has the message', () =>
        withBot(async (harness) => {
          const sessions = jest.requireMock<typeof SessionModule>(SESSION);
          const ended = jest.mocked(sessions.destroySession).mockClear();
          await harness.send({});
          expect(ended).not.toHaveBeenCalled();
          harness.daemon.finish();
          stub(sessions, { getLiveRoutedSession: () => host.makeSession() });
          await expect(
            harness.send({ projectId: OTHER_BOT }),
          ).resolves.toMatchObject({
            refusedSend: { code: 'workflow_chat_send_refused' },
          });
          expect(ended).not.toHaveBeenCalled();
          await harness.send({ userMessageId: 'message-2' });
          expect(ended).toHaveBeenCalledTimes(1);
          expect(ended).toHaveBeenCalledWith(BOT, ENTRY, CHAT, {
            retainDelegations: true,
          });
        }));

      it.each(['claude', 'codex'] as const)(
        'for a Bot on an Ollama model starts its turn in core-daemon, on the agent the chat saved, %s',
        (executionHarness) => {
          const model = 'ollama-llama3.2:latest';
          choices = { executionHarness };
          return withBot(
            async (harness) => {
              await harness.send({ model, providerType: 'ollama' });
              expectOneTurn(harness);
              expect(harness.daemon.only().launchIntent).toMatchObject({
                model: { selectedModelId: model },
                harness: { providerType: 'ollama', executionHarness },
              });
            },
            {
              model,
              providerId: 'ollama',
              executionHarness,
              messageCount: 2,
            },
          );
        },
      );

      it("for a Codex Bot takes Persistent effort only from the chat's stored settings, as the app's own Bot turns do", () =>
        withBot(
          async (harness) => {
            await expect(
              harness.send({
                userMessageId: randomUUID(),
                model: 'gpt-5.5',
                providerType: 'codex',
                thinkingLevel: 'persistent',
              }),
            ).resolves.toMatchObject({
              refusedSend: { code: 'workflow_chat_send_refused' },
            });
            expectNothingSaved(harness);
            await harness.send({ model: undefined, providerType: undefined });
            expectOneTurn(harness);
            expect(harness.daemon.only().launchIntent).toMatchObject({
              model: {
                selectedModelId: 'gpt-5.5',
                thinkingLevel: 'persistent',
                persistent: {
                  model: 'gpt-5.5',
                  harness: 'codex',
                  route: 'codex-native',
                },
              },
              harness: { providerType: 'codex', executionHarness: 'codex' },
            });
          },
          {
            model: 'gpt-5.5',
            providerId: 'codex',
            thinkingLevel: 'persistent',
          },
        ));

      const HOMELESS = [
        ['a custom Bot whose home could not be made before', BOT, PRIMARY],
        ['the built-in Bot before its first home', DEFAULT_BOT, ENTRY],
      ] as const;
      const removeHome = async (
        { homeOf }: Harness,
        projectId: string,
      ): Promise<string> => {
        await rm(homeOf(projectId), { recursive: true });
        stub(await import('../lib/daemon-app-advisor-route'), {
          scaffoldAppAdvisorHomeInDaemon: async (): Promise<void> => {
            await mkdir(homeOf(DEFAULT_BOT), { recursive: true });
          },
        });
        return homeOf(projectId);
      };
      const rootOf = (projectId: string): object => ({
        cwdRootId: `app-managed:bot-home:${projectId}`,
      });

      it.each(HOMELESS)(
        'to %s makes the home and runs there',
        (_name, projectId, worktreeId) =>
          withBot(async (harness) => {
            const home = await removeHome(harness, projectId);
            await expect(
              harness.send({ projectId, worktreeId }),
            ).resolves.toMatchObject({ disposition: 'dispatched' });
            expect(harness.daemon.only().launchIntent).toMatchObject(
              rootOf(projectId),
            );
            const files = await readdir(home);
            if (projectId === BOT) expect(files).toContain('AGENTS.md');
          }),
      );

      it('to an archived Bot is refused, and makes no home for it', () =>
        withBot(async (harness) => {
          const home = await removeHome(harness, BOT);
          await harness.saveBot(ARCHIVED);
          for (const worktreeId of [PRIMARY, ENTRY]) {
            await expect(
              settled(harness.send({ worktreeId })),
            ).resolves.toMatch('This Bot is archived.');
            const { desktopPeer } =
              await import('../canopy-runtime/daemon-chat-main-hosted-peer');
            await expect(
              desktopPeer.intent(composerRequest({ worktreeId })),
            ).rejects.toThrow('This chat has no folder to run in.');
          }
          expectNothingSaved(harness);
          await expect(readdir(home)).rejects.toMatchObject({ code: 'ENOENT' });
        }));

      const launchRefusal = (reason: string, message: string): Error =>
        new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.chat.turn.launch.refused',
          message,
          details: { reason },
          retry: { kind: 'never' },
        });

      it.each([
        [
          'first',
          'model_policy_unavailable',
          "Couldn't verify who owned this work when the message was sent. Send the message again.",
          [],
        ],
        [
          'later',
          'model_policy_unavailable',
          "Couldn't verify who owned this work when the message was sent. Send the message again.",
          ['message-0'],
        ],
        ['first', 'secrets_present', 'This chat has secrets.', []],
        ['later', 'secrets_present', 'This chat has secrets.', ['message-0']],
      ])(
        'that core-daemon refused after saving it ends as failed with the reason, and the next one runs: a %s message, %s',
        (_which, reason, message, earlier) =>
          withBot(async ({ daemon, send }) => {
            for (const userMessageId of earlier) {
              await send({ userMessageId });
              daemon.finish();
            }
            daemon.endAnswer = 'ended';
            daemon.launchError = launchRefusal(reason, message);
            await expect(send({})).resolves.toEqual({
              refusedSend: {
                code: 'background_service_unavailable',
                message,
                saved: true,
              },
            });
            expect(daemon.ended).toEqual(['message-1']);
            expect(daemon.saved.get('message-1')).toMatchObject({ text: TEXT });
            daemon.launchError = undefined;
            await send({ userMessageId: 'message-2', text: 'And tomorrow?' });
            expect(daemon.started).toEqual([...earlier, 'message-2']);
          }),
      );

      it('whose turn another attempt already started is not shown as failed', () =>
        withBot(async ({ daemon, send }) => {
          daemon.endAnswer = 'started';
          daemon.launchError = launchRefusal(
            'secrets_present',
            'This chat has secrets.',
          );
          await expect(send({})).rejects.toThrow('This chat has secrets.');
          expect(daemon.ended).toEqual([]);
        }));

      it("tells why core-daemon didn't start it, each time it is sent, also after a restart", () =>
        withBot(async (harness) => {
          const { daemon, send } = harness;
          daemon.refusal = {
            reason: 'harness_unavailable',
            shown: 'This Bot is archived.',
          };
          for (const restarted of [false, true]) {
            if (restarted) {
              daemon.refusal = undefined;
              resetMainHostedTurnsForTests();
              resetComposerAttemptsForTests();
            }
            await expect(settled(send({}))).resolves.toContain(
              'This Bot is archived.',
            );
          }
          expect(daemon.saved.size).toBe(1);
          expect(daemon.started).toEqual([]);
          expect(harness.appSessions).not.toHaveBeenCalled();
        }));

      it('stopped before its turn starts stays in the chat, and the next one runs', () =>
        withBot(async (harness) => {
          const { daemon, send } = harness;
          daemon.stopBeforeStart();
          await expect(send({})).resolves.toMatchObject({
            disposition: 'already_accepted',
          });
          expect(daemon.started).toEqual([]);
          await send({ userMessageId: 'message-2', text: 'And tomorrow?' });
          expect([...daemon.saved.keys()]).toEqual(['message-1', 'message-2']);
          expect(daemon.started).toEqual(['message-2']);
          expect(harness.appSessions).not.toHaveBeenCalled();
        }));

      it('leaves two sends at once to core-daemon, and starts nothing in the app', () =>
        withBot(async (harness) => {
          const { daemon, send } = harness;
          await Promise.allSettled([
            send({}),
            send({
              userMessageId: 'message-2',
              text: 'And tomorrow?',
              sendWhileRunning: 'queue',
            }),
          ]);
          expect([...daemon.saved.keys()].sort()).toEqual([
            'message-1',
            'message-2',
          ]);
          expect(harness.appSessions).not.toHaveBeenCalled();
          expect(harness.mainWrites()).toBe(0);
        }));

      it("saves nothing while the chat's approval rules or settings can't be read", () =>
        withBot(async (harness) => {
          const unsent = { userMessageId: 'message-unread' };
          unreadable = ['sessionApprovalRules'];
          await expect(settled(harness.send(unsent))).resolves.toMatch(
            /(could not|cannot|can't) be read/,
          );
          expectNothingSaved(harness);
          unreadable = [];
          choices = 'unread';
          await expect(harness.send(unsent)).resolves.toEqual({
            refusedSend: {
              code: 'background_service_unavailable',
              message: "The background service isn't running. Try again.",
            },
          });
          expectNothingSaved(harness);
          choices = {};
          await harness.send(unsent);
          expectOneTurn(harness);
        }));

      const notReady = (): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'deadline_exceeded',
          message: 'The daemon chat state host is not ready.',
          retry: { kind: 'never' },
        });

      it.each([
        ['is not connected yet', unreachable],
        ['does not answer yet', notReady],
      ])(
        'waits while core-daemon %s, then is saved once and runs',
        (_state, error) =>
          withBot(async (harness) => {
            SERVICE_ANSWER_WAIT.limitMs = 30_000;
            let reads = 0;
            choices = 'unread';
            unanswered = (): Error => {
              reads += 1;
              if (reads === 3) choices = {};
              return error();
            };
            await expect(harness.send({})).resolves.toMatchObject({
              disposition: 'dispatched',
            });
            expect(reads).toBe(3);
            expectOneTurn(harness);
          }),
      );

      it('is given back unsaved when core-daemon does not answer in time', () =>
        withBot(async (harness) => {
          choices = 'unread';
          unanswered = notReady;
          await expect(harness.send({})).resolves.toEqual({
            refusedSend: {
              code: 'workflow_chat_send_refused',
              message: 'This chat has settings that cannot be read here yet.',
            },
          });
          expectNothingSaved(harness);
        }));

      it('that no turn can run is given back unsaved, while an automatic one keeps the refusal its sender waits on', () =>
        withBot(async (harness) => {
          const [settings, { UNRUN_MESSAGE }, { withMainHostedChatReads }] =
            await Promise.all([
              import('../canopy-runtime/settings-agent-variables'),
              import('../lib/unrun-message-refusal'),
              import('../lib/chat-tabs-reader'),
            ]);
          const unrun = { userMessageId: 'message-unrun' };
          const automatic = composerRequest(unrun);
          stand(jest.spyOn(settings, 'variablesNeedApp')).mockResolvedValue(
            true,
          );
          await expect(harness.send(unrun)).resolves.toEqual({
            refusedSend: {
              code: 'background_service_unavailable',
              message: UNRUN_MESSAGE,
            },
          });
          await expect(
            withMainHostedChatReads(automatic, () =>
              harness.dispatchBot(automatic, {}),
            ),
          ).rejects.toMatchObject({
            payload: { kind: 'capability_unavailable' },
          });
          expectNothingSaved(harness);
        }));
    });

    describe('a refused send leaves nothing behind', () => {
      type Refusal = [
        name: string,
        fields: Partial<ChatSendMessageRequest>,
        cause: string | RegExp,
        arrange: ((harness: Harness) => Promise<void> | void) | undefined,
      ];
      const REFUSALS: readonly Refusal[] = [
        [
          "the default Bot's legacy global scope",
          { projectId: DEFAULT_BOT, worktreeId: 'global' },
          'App Advisor legacy global chats are read-only.',
          undefined,
        ],
        [
          'an archived Bot',
          {},
          'This Bot is archived.',
          ({ saveBot }) => saveBot(ARCHIVED),
        ],
        [
          'a Bot being archived',
          {},
          'This Bot is archived.',
          ({ saveBot }) =>
            saveBot({ archive: { state: 'archiving', since: CREATED_AT } }),
        ],
        [
          'a deleted Bot',
          {},
          "This Bot doesn't exist or was deleted.",
          ({ saveBot }) => saveBot({ deletedAt: CREATED_AT }),
        ],
        [
          'Bots off in Labs',
          {},
          "Bots aren't available.",
          async () => {
            const { isBotsExperimentEnabled } = await import('../bots/gate');
            jest.mocked(isBotsExperimentEnabled).mockReturnValue(false);
          },
        ],
        [
          "another Bot's Work Entry",
          { projectId: OTHER_BOT },
          `Unknown App Advisor Work Entry ${ENTRY}.`,
          undefined,
        ],
        [
          'a Codex Bot outside Autopilot',
          { model: 'gpt-5.5', providerType: 'codex' },
          /With this model a Bot runs only on Autopilot/,
          ({ setMode }) => setMode('asks-first'),
        ],
      ];
      it.each(REFUSALS)(
        '%s, from the composer',
        (_name, fields, cause, arrange) =>
          withBot(async (harness) => {
            await arrange?.(harness);
            await expect(
              harness.send({ ...fields, userMessageId: randomUUID() }),
            ).resolves.toEqual({
              refusedSend: {
                code: 'workflow_chat_send_refused',
                message:
                  typeof cause === 'string'
                    ? cause
                    : (expect.stringMatching(cause) as string),
              },
            });
            expectNothingSaved(harness);
          }),
      );

      it.each(
        REFUSALS.filter(([name]) =>
          ['an archived Bot', 'a Codex Bot outside Autopilot'].includes(name),
        ),
      )(
        '%s, from the composer, says why in a public build too, and stays unconfirmed when the message was sent before',
        (_name, fields, cause, arrange) =>
          withBot(async (harness) => {
            const detail = jest
              .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
              .mockReturnValue(false);
            try {
              const sent = { userMessageId: randomUUID() };
              await harness.send(sent);
              await arrange?.(harness);
              await expect(
                harness.send({ ...fields, userMessageId: randomUUID() }),
              ).resolves.toMatchObject({
                refusedSend: {
                  message: expect.stringMatching(cause) as string,
                },
              });
              await expect(
                harness.send({ ...fields, ...sent }),
              ).rejects.toThrow();
            } finally {
              detail.mockRestore();
            }
          }),
      );

      const canCommit = (): boolean => true;
      const remoteBridge = {
        controllerDeviceId: DEVICE_ID,
        bridgeId: DEVICE_SENDER,
        ownerInstance: '00000000-0000-4000-8000-000000000216',
      };
      it.each<
        [
          string,
          Partial<ChatSendMessageRequest>,
          {
            canCommit?: () => boolean;
            remoteBridge?: MainHostedTurnTarget['remoteBridge'];
          },
        ]
      >([
        ['a paired computer', {}, { canCommit }],
        ["another computer's input", { remoteInput: true }, {}],
        [
          "a paired computer's input whose bridge main did not resolve",
          { remoteInput: true },
          { canCommit },
        ],
        [
          "another computer's input with a bridge but no pairing check",
          { remoteInput: true },
          { remoteBridge },
        ],
        [
          'a bridge with a pairing check, on a send not marked as remote',
          {},
          { canCommit, remoteBridge },
        ],
        ['an automation', { initiationSource: 'automation' }, {}],
        ['a hook', { initiationSource: 'hook' }, {}],
      ])(
        'a send the daemon would record as the person’s stays refused from %s',
        (_name, fields, options) =>
          withBot(async (harness) => {
            await expect(
              harness.dispatchBot(composerRequest(fields), options),
            ).rejects.toMatchObject({
              payload: { kind: 'capability_unavailable' },
            });
            expectNothingSaved(harness);
          }),
      );
    });

    describe('a paired device', () => {
      it('names itself beside the message, and the app starts nothing', () =>
        withBot(async (harness) => {
          await expect(
            harness.sendFromDevice({}, () => true),
          ).resolves.toMatchObject({ disposition: 'dispatched' });
          expectOneTurn(harness);
          expect(harness.daemon.only()).toMatchObject({
            remoteBridge: {
              controllerDeviceId: DEVICE_ID,
              bridgeId: DEVICE_SENDER,
            },
            text: TEXT,
          });
          expect(harness.daemon.only()).not.toHaveProperty('agentSend');
        }));

      it('is not believed from a window of this computer', () =>
        withBot(async (harness) => {
          await expect(harness.send({ remoteInput: true })).rejects.toThrow(
            'Untrusted chat input cannot contain the "remoteInput" field.',
          );
          expect(voiceBridge.voiceBridgeFor).not.toHaveBeenCalled();
          expectNothingSaved(harness);
        }));

      it('cannot speak for an outside agent', () =>
        withBot(async (harness) => {
          await expect(
            harness.sendFromDevice({ agentSent: OUTSIDE_AGENT }, () => true),
          ).rejects.toThrow();
          expectNothingSaved(harness);
        }));

      it('that knows no Persistent effort is refused in a chat on it', () =>
        withBot(
          async (harness) => {
            stub(
              jest.requireMock<typeof BridgeWindowModule>(
                '../remote-control/host/bridge-window',
              ),
              { remoteBridgeHasLegacyEffort: () => true },
            );
            for (const fields of [
              {
                model: 'gpt-5.5',
                providerType: 'codex' as const,
                thinkingLevel: 'high' as const,
              },
              {
                model: undefined,
                providerType: undefined,
                assistantMode: undefined,
                initiationSource: undefined,
              },
            ])
              await expect(
                harness.sendFromDevice(fields, () => true),
              ).rejects.toThrow(LEGACY_PERSISTENT_EFFORT_REFUSAL);
            expectNothingSaved(harness);
          },
          {
            model: 'gpt-5.5',
            providerId: 'codex',
            thinkingLevel: 'persistent',
          },
        ));
    });

    describe("CAN-9909: core-daemon's own check of who pays for a Claude Bot", () => {
      const TEAM_MODEL = 'team-sonnet@11111111-1111-4111-8111-111111111111';
      const CREDITS = {
        aiCreditsRouting: {
          active: true,
          scope: 'persistent',
          activatedAt: 1_790_000_000_000,
        },
      } as const;
      const DEFAULT = { kind: 'default' } as const;
      const PAYERS = [
        {
          what: "the person's own sign-in",
          route: 'native',
          displayed: 'subscription',
          stored: {},
          choice: DEFAULT,
          preferences: {},
          model: MODEL,
        },
        {
          what: 'AI Credits',
          route: 'aiCredits',
          displayed: 'ai_credits',
          stored: CREDITS,
          choice: {
            kind: 'ai_credits',
            scope: 'persistent',
            activatedAt: CREDITS.aiCreditsRouting.activatedAt,
          },
          preferences: {},
          model: MODEL,
        },
        {
          what: 'the account proxy',
          route: 'accountProxy',
          displayed: 'account_proxy',
          stored: {},
          choice: DEFAULT,
          preferences: {
            accountProxyEnabled: true,
            accountProxyConnection: { id: 'conn' },
          },
          model: MODEL,
        },
        {
          what: 'a gateway',
          route: 'modelGateway',
          displayed: 'model_gateway',
          stored: {},
          choice: DEFAULT,
          preferences: {},
          model: TEAM_MODEL,
        },
      ] as const;
      beforeEach(() => {
        const entry = {
          recommendedHarness: 'claude' as const,
          contextWindow: 200_000,
          supportsPromptCaching: true,
          supportedThinkingLevels: [],
          toolSchemaProfile: 'standard' as const,
        };
        initAiGatewayModels(
          [{ ...entry, id: TEAM_MODEL, label: 'Team Sonnet' }],
          [
            {
              ...entry,
              modelId: TEAM_MODEL,
              gatewayId: 'vendor/team-sonnet',
              family: 'custom',
              gatewayOnly: true,
              origin: 'org-gateway',
            },
          ],
        );
      });
      afterEach(() => initAiGatewayModels([], []));

      it.each(
        PAYERS.flatMap((payer) =>
          (['window', 'paired device'] as const).map((from) => ({
            ...payer,
            from,
          })),
        ),
      )(
        'takes a message from a $from that $what pays for',
        ({ from, route, displayed, stored, choice, preferences, model }) =>
          withBot(
            async (harness) => {
              const { daemon } = harness;
              const owner =
                await import('../canopy-runtime/electron-daemon-owner');
              stand(jest.spyOn(owner, 'chatTurnPayer')).mockResolvedValue(
                displayed,
              );
              daemon.launchRevision = CORE_CHAT_TURN_LAUNCH_BILLING_REVISION;
              choices = stored;
              const sent =
                from === 'window'
                  ? harness.send({
                      ...stored,
                      model,
                      billing: { from: 'composer', displayed, choice },
                    })
                  : harness.sendFromDevice({ model }, () => true);
              await expect(sent).resolves.toMatchObject({
                disposition: 'dispatched',
              });
              expectOneTurn(harness);
              const answer = await coreDaemonPayerOf({
                chat: BOT_CHAT,
                tab: { model, ...stored },
                intent: daemon.only().launchIntent,
                preferences,
                dataRoot: harness.homeOf(BOT),
              });
              expect(answer).not.toHaveProperty('billingRefusal');
              expect(answer).toMatchObject({
                equivalentCredentials: true,
                attestedBilling: { route },
              });
            },
            { model },
          ),
      );
    });

    describe('what the app tells core-daemon about the Bot', () => {
      const context = (
        projectId: string,
        worktreeId: string,
        fields: Partial<Parameters<typeof botTurnContextForDaemon>[0]> = {},
      ): ReturnType<typeof botTurnContextForDaemon> =>
        botTurnContextForDaemon({
          chat: { projectId, worktreeId, chatId: CHAT },
          messageId: 'message-1',
          harness: 'claude',
          model: MODEL,
          providerSessionId: null,
          startedByPerson: true,
          ambient: false,
          origins: { kind: 'set', origins: [] },
          userText: TEXT,
          ...fields,
        });

      it.each<
        [
          string,
          Readonly<Record<string, string>>,
          string | undefined,
          { readonly lendsClaudeCredential?: () => unknown }?,
        ]
      >([
        [
          'the address of another Claude service',
          { ANTHROPIC_BASE_URL: 'https://claude.example.test' },
          BOT_TURN_VARIABLES_NEED_APP,
        ],
        [
          'Foundry',
          { CLAUDE_CODE_USE_FOUNDRY: '1' },
          BOT_TURN_VARIABLES_NEED_APP,
        ],
        [
          'a Claude key and its address, which the app lends',
          {
            ANTHROPIC_API_KEY: 'sk-ant-test',
            ANTHROPIC_BASE_URL: 'https://claude.example.test',
          },
          undefined,
          {
            lendsClaudeCredential: (): Promise<boolean> =>
              Promise.resolve(true),
          },
        ],
        [
          'a Claude key that the app lends without its address, whose name is in lower case',
          {
            ANTHROPIC_API_KEY: 'sk-ant-test',
            anthropic_base_url: 'https://claude.example.test',
          },
          BOT_TURN_VARIABLES_NEED_APP,
          {
            lendsClaudeCredential: (): Promise<boolean> =>
              Promise.resolve(true),
          },
        ],
        [
          'a Claude key that the app cannot lend',
          { ANTHROPIC_API_KEY: 'sk-ant-test' },
          BOT_TURN_VARIABLES_NEED_APP,
          {
            lendsClaudeCredential: (): Promise<boolean> =>
              Promise.resolve(false),
          },
        ],
        ['a variable that core-daemon passes on', { OTHER: 'set' }, undefined],
      ])(
        'CAN-9905: %s, saved in Settings while a message waits, is looked at when its turn starts',
        async (_what, variables, refusal, owner = {}) =>
          withBot(async () => {
            const [store, environment, daemonOwner, configPaths] =
              await Promise.all([
                import('../lib/user-environment-store'),
                import('@canopy/desktop-shared/lib/user-environment'),
                import('../canopy-runtime/electron-daemon-owner'),
                import('../pipelines/config-paths'),
              ]);
            await expect(context(BOT, PRIMARY)).resolves.not.toHaveProperty(
              'refusal',
            );
            const data = environment.createDefaultEnvironmentConfig(CREATED_AT);
            stub(store, {
              readEnvironmentConfig: () =>
                Promise.resolve({
                  encryptionAvailable: true,
                  data: {
                    ...data,
                    environments: data.environments.map((each) => ({
                      ...each,
                      variables:
                        each.defaultKind === 'agent'
                          ? Object.entries(variables).map(([key, value]) => ({
                              key,
                              value,
                            }))
                          : [],
                    })),
                  },
                }),
            });
            stub(configPaths, { getEnhancedEnv: () => variables });
            stub(chatSession, {
              openDaemonChatSession: () =>
                Promise.resolve({
                  manifest: {
                    schemaRevisions: new Map([
                      ['core.chat.message.send', 1_000],
                    ]),
                  },
                }),
            });
            stub(daemonOwner, owner);
            for (const startedByPerson of [true, false]) {
              const answer = await context(BOT, PRIMARY, { startedByPerson });
              if (refusal) expect(answer).toEqual({ refusal });
              else expect(answer).not.toHaveProperty('refusal');
            }
            const [{ daemonBotTurnSelection }, { withMainHostedChatReads }] =
              await Promise.all([
                import('../app-advisor/daemon-bot-turn'),
                import('../lib/chat-tabs-reader'),
              ]);
            for (const sender of [
              {},
              { watcherFired: { kind: 'ci' }, botModeOrigins: [] },
            ]) {
              const request = {
                projectId: BOT,
                worktreeId: PRIMARY,
                chatId: CHAT,
                userMessageId: 'message-2',
                text: TEXT,
                model: MODEL,
                providerType: 'claude' as const,
                ...sender,
              };
              const sent = await withMainHostedChatReads(request, () =>
                daemonBotTurnSelection(request),
              );
              expect(sent !== undefined).toBe(refusal === undefined);
            }
            await expect(
              context(BOT, PRIMARY, { harness: 'codex', model: 'gpt-5.5' }),
            ).resolves.not.toHaveProperty('refusal');
          }),
      );

      it.each([
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['cursor', 'cursor-default'],
      ] as const)(
        'CAN-9905: refuses a turn on %s that starts later once a Settings variable needs the app',
        (harness, model) =>
          withBot(async () => {
            const settings =
              await import('../canopy-runtime/settings-agent-variables');
            const variables = stand(
              jest.spyOn(settings, 'variablesNeedApp'),
            ).mockResolvedValue(false);
            const fields = { harness, model };
            await expect(
              context(BOT, PRIMARY, fields),
            ).resolves.not.toHaveProperty('refusal');
            variables.mockResolvedValue(true);
            await expect(context(BOT, PRIMARY, fields)).resolves.toEqual({
              refusal: BOT_TURN_VARIABLES_NEED_APP,
            });
            expect(variables).toHaveBeenLastCalledWith(
              BOT,
              harness,
              expect.anything(),
            );
          }),
      );

      it.each([
        ['claude-opus-5-6', true],
        ['ollama-qwen3', false],
      ])(
        "counts on the app's Claude key for a later turn on %s: %s",
        (model, ownKeyIsLent) =>
          withBot(async () => {
            const settings =
              await import('../canopy-runtime/settings-agent-variables');
            const variables = stand(
              jest.spyOn(settings, 'variablesNeedApp'),
            ).mockResolvedValue(true);
            await expect(
              context(BOT, PRIMARY, { harness: 'claude', model }),
            ).resolves.toEqual({ refusal: BOT_TURN_VARIABLES_NEED_APP });
            expect(variables).toHaveBeenLastCalledWith(BOT, 'claude', {
              ownKeyIsLent,
            });
          }),
      );

      it('CAN-9905: refuses a Codex turn that starts later once its payer or a Settings variable needs the app', () =>
        withBot(async () => {
          const [owner, settings] = await Promise.all([
            import('../canopy-runtime/electron-daemon-owner'),
            import('../canopy-runtime/settings-agent-variables'),
          ]);
          const codex = (
            model = 'gpt-5.5',
          ): ReturnType<typeof botTurnContextForDaemon> =>
            context(BOT, PRIMARY, { harness: 'codex', model });
          const payer = stand(
            jest.spyOn(owner, 'unservedTurnBilling'),
          ).mockResolvedValue(undefined);
          const variables = stand(
            jest.spyOn(settings, 'variablesNeedApp'),
          ).mockResolvedValue(false);
          await expect(codex()).resolves.not.toHaveProperty('refusal');
          expect(payer).toHaveBeenCalledWith(
            'codex',
            expect.objectContaining({ projectId: BOT, worktreeId: PRIMARY }),
            'gpt-5.5',
          );
          const refused = { refusal: BOT_TURN_PAYER_NEEDS_APP };
          for (const route of ['own_key', 'billed_route'] as const) {
            payer.mockResolvedValue(route);
            await expect(codex()).resolves.toEqual(refused);
          }
          payer.mockRejectedValue(new Error('Unread.'));
          await expect(codex()).resolves.toEqual(refused);
          await expect(codex('ollama-qwen3')).resolves.not.toHaveProperty(
            'refusal',
          );
          await expect(context(BOT, PRIMARY)).resolves.not.toHaveProperty(
            'refusal',
          );
          payer.mockResolvedValue(undefined);
          variables.mockImplementation((_project, agent) =>
            Promise.resolve(agent === 'codex'),
          );
          await expect(codex()).resolves.toEqual({
            refusal: BOT_TURN_VARIABLES_NEED_APP,
          });
        }));

      it('CAN-9905: starts a Codex turn on the payer its chat chose, and refuses it once the chat chooses AI Credits', () =>
        withBot(
          async (harness) => {
            const owner =
              await import('../canopy-runtime/electron-daemon-owner');
            const payer = stand(
              jest.spyOn(owner, 'unservedTurnBilling'),
            ).mockImplementation((_provider, chat) =>
              Promise.resolve(
                chat.subscriptionBillingOverride === true
                  ? undefined
                  : 'billed_route',
              ),
            );
            const start = (): ReturnType<typeof botTurnContextForDaemon> =>
              context(BOT, ENTRY, { harness: 'codex', model: 'gpt-5.5' });
            choices = { subscriptionBillingOverride: true };
            await harness.send({
              model: 'gpt-5.5',
              providerType: 'codex',
              subscriptionBillingOverride: true,
            });
            expectOneTurn(harness);
            await expect(start()).resolves.not.toHaveProperty('refusal');
            const aiCreditsRouting = {
              active: true,
              scope: 'session',
              activatedAt: Date.now(),
            } as const;
            choices = { aiCreditsRouting };
            const refused = { refusal: BOT_TURN_PAYER_NEEDS_APP };
            await expect(start()).resolves.toEqual(refused);
            expect(payer).toHaveBeenLastCalledWith(
              'codex',
              expect.objectContaining({ aiCreditsRouting }),
              'gpt-5.5',
            );
            payer.mockClear();
            choices = { subscriptionBillingOverride: true };
            unreadable = ['subscriptionBillingOverride'];
            await expect(start()).resolves.toEqual({
              refusal: BOT_BILLING_CHOICE_DAMAGED,
            });
            choices = 'unread';
            await expect(start()).resolves.toEqual(refused);
            expect(payer).not.toHaveBeenCalled();
          },
          { model: 'gpt-5.5', providerId: 'codex' },
        ));

      describe('CAN-9905: a Codex message refused at its start over who pays, sent again', () => {
        const SUBSCRIPTION = { subscriptionBillingOverride: true };
        const refusedAtStart = async (
          harness: Harness,
          stored: Partial<PersistedChatTab>,
        ): Promise<unknown> => {
          const owner = await import('../canopy-runtime/electron-daemon-owner');
          stand(jest.spyOn(owner, 'unservedTurnBilling')).mockImplementation(
            (_provider, chat) =>
              Promise.resolve(
                chat.subscriptionBillingOverride === true
                  ? undefined
                  : 'billed_route',
              ),
          );
          choices = SUBSCRIPTION;
          await expect(harness.send(message(1))).resolves.toMatchObject({
            disposition: 'dispatched',
          });
          expectOneTurn(harness);
          choices = stored;
          const told = await start();
          harness.daemon.finish();
          return told;
        };
        const message = (each: number): Partial<ChatSendMessageRequest> => ({
          userMessageId: `payer-${each}`,
          model: 'gpt-5.5',
          providerType: 'codex',
          ...SUBSCRIPTION,
        });
        const start = (): ReturnType<typeof botTurnContextForDaemon> =>
          context(BOT, ENTRY, { harness: 'codex', model: 'gpt-5.5' });
        const CODEX = { model: 'gpt-5.5', providerId: 'codex' } as const;

        it('CAN-9909: refuses a message that no turn can run, and saves nothing', () =>
          withBot(async (harness) => {
            await refusedAtStart(harness, {});
            const [{ withMainHostedChatReads }, { UNRUN_MESSAGE }] =
              await Promise.all([
                import('../lib/chat-tabs-reader'),
                import('../lib/unrun-message-refusal'),
              ]);
            const kept = composerRequest(message(2));
            const { size } = harness.daemon.saved;
            await expect(
              withMainHostedChatReads(kept, () =>
                harness.dispatchBot(kept, {}),
              ),
            ).rejects.toThrow(UNRUN_MESSAGE);
            expect(harness.daemon.saved.size).toBe(size);
          }, CODEX));

        it('says what to change when the stored choice is damaged, saves nothing, and runs once the person chose again', () =>
          withBot(async (harness) => {
            const damaged = {
              aiCreditsRouting: { active: true, scope: 'weekly' },
            } as unknown as Partial<PersistedChatTab>;
            await expect(refusedAtStart(harness, damaged)).resolves.toEqual({
              refusal: BOT_BILLING_CHOICE_DAMAGED,
            });
            await expect(harness.send(message(2))).resolves.toMatchObject({
              refusedSend: { message: BOT_BILLING_CHOICE_DAMAGED },
            });
            expectOneTurn(harness);
            choices = SUBSCRIPTION;
            await expect(harness.send(message(3))).resolves.toMatchObject({
              disposition: 'dispatched',
            });
            expect(harness.daemon.started).toEqual(['payer-1', 'payer-3']);
            await expect(start()).resolves.not.toHaveProperty('refusal');
          }, CODEX));
      });

      it.each([
        ["a custom Bot's Primary", BOT, PRIMARY],
        ["the default Bot's Work Entry", DEFAULT_BOT, ENTRY],
      ] as const)(
        '%s keeps its prompt, identity, memory and mode',
        (_name, projectId, worktreeId) =>
          withBot(async ({ setMode }) => {
            setMode('asks-first');
            const [
              { APP_ADVISOR_SYSTEM_PROMPT },
              { BOT_IDENTITY_SYSTEM_PROMPT },
              { BOT_MEMORY_PROMPT },
              { botModeBlockLines },
              { markLocalPersonBotMessage },
            ] = await Promise.all([
              import('../app-advisor/system-prompt'),
              import('../bots/identity-block'),
              import('../bots/memory-prompt'),
              import('../bots/bot-mode-instructions'),
              import('../bots/memory-session'),
            ]);
            const unmarked = await context(projectId, worktreeId, {
              messageId: 'typed-elsewhere',
            });
            markLocalPersonBotMessage({
              projectId,
              chatId: CHAT,
              userMessageId: 'typed-here',
            });
            const typed = await context(projectId, worktreeId, {
              messageId: 'typed-here',
            });
            if ('refusal' in typed || 'refusal' in unmarked)
              throw new Error('Expected instructions.');
            for (const part of [
              APP_ADVISOR_SYSTEM_PROMPT,
              BOT_IDENTITY_SYSTEM_PROMPT,
              BOT_MEMORY_PROMPT,
            ])
              expect(typed.systemPromptAppend).toContain(part);
            const botId =
              projectId === BOT ? BOT.replace('--', '_') : 'app_advisor';
            for (const part of [
              '<bot_identity>',
              `"${botId}"`,
              ...botModeBlockLines('asks-first'),
            ])
              expect(typed.turnBlock).toContain(part);
            expect(typed.memory).toBe(MEMORY_BLOCK);
            expect(unmarked.memory).toBeNull();
          }),
      );

      const memoryPrompt = async (
        providerSessionId: string | null = null,
      ): Promise<'on' | 'off' | undefined> => {
        const { BOT_MEMORY_OFF_PROMPT, BOT_MEMORY_PROMPT } =
          await import('../bots/memory-prompt');
        const told = await context(BOT, ENTRY, { providerSessionId });
        if ('refusal' in told) throw new Error('Expected instructions.');
        const prompt = told.systemPromptAppend;
        const on = prompt.includes(BOT_MEMORY_PROMPT);
        if (on === prompt.includes(BOT_MEMORY_OFF_PROMPT)) return undefined;
        return on ? 'on' : 'off';
      };

      it.each(SAVED_PREFERENCES)(
        'tells the Bot whether its memory is on when %s (CAN-9908)',
        (_state, files, on) =>
          withBot(async () => {
            await savePreferenceFiles(files);
            await expect(memoryPrompt()).resolves.toBe(on ? 'on' : 'off');
          }),
      );

      it('tells a Bot whose chat began with memory on that it is off once the saved preferences are damaged (CAN-9908)', () =>
        withBot(async () => {
          await expect(memoryPrompt()).resolves.toBe('on');
          await expect(memoryPrompt('session-1')).resolves.toBe('on');
          await savePreferenceFiles({ first: '{', lastGood: '{' });
          await expect(memoryPrompt('session-1')).resolves.toBe('off');
        }));

      it('offers a Bot on each agent the tools it has in the app: no memory, decision or Feed tool on OpenCode and Cursor, and no fork or load on Cursor', () =>
        withBot(async ({ setMode }) => {
          setMode('asks-first');
          const keysOn = async (
            harness: 'claude' | 'opencode' | 'cursor',
          ): Promise<string[]> => {
            const given = await context(DEFAULT_BOT, ENTRY, {
              harness,
              model: harness === 'claude' ? MODEL : `${harness}:any`,
            });
            if ('refusal' in given) throw new Error(given.refusal);
            if (harness !== 'claude') expect(given.memory).toBeNull();
            return given.tools.map(({ key }) => key).sort();
          };
          const claude = await keysOn('claude');
          const openCode = await keysOn('opencode');
          const cursor = await keysOn('cursor');
          const only = (of: string[], than: string[]): string[] =>
            of.filter((key) => !than.includes(key));
          expect(only(openCode, claude)).toEqual([]);
          expect(only(claude, openCode)).toEqual([
            'add_ledger_entry',
            'read_memory',
            'record_decision',
            'run_approved_action',
            'save_memory',
            'search_ledger_entries',
            'search_memory',
            'update_ledger_entry',
          ]);
          expect(only(openCode, cursor)).toEqual([
            'load_deferred_tools',
            'search_deferred_tools',
            'start_forked_agent',
          ]);
          expect(only(cursor, openCode)).toEqual([]);
        }));

      it('refuses a Codex Bot below Autopilot by its real mode, and takes it on Autopilot', () =>
        withBot(async ({ setMode }) => {
          setMode('asks-first');
          await expect(
            context(BOT, ENTRY, { harness: 'codex', model: 'gpt-5.5' }),
          ).resolves.toEqual({
            refusal: expect.stringContaining(
              'With this model a Bot runs only on Autopilot',
            ) as unknown,
          });
          setMode('autopilot');
          await expect(
            context(BOT, ENTRY, { harness: 'codex', model: 'gpt-5.5' }),
          ).resolves.not.toHaveProperty('refusal');
        }));

      it.each(['claude', 'codex'] as const)(
        'gives a Bot on an Ollama model through %s the instructions the person limited to Ollama, not those for the agent',
        (harness) =>
          withBot(async () => {
            const only = (
              limitedTo: 'claude' | 'codex' | 'ollama',
            ): ScopedGlobalInstruction => ({
              id: limitedTo,
              text: `For ${limitedTo}.`,
              mode: 'append',
              harnesses: [limitedTo],
              models: [],
              workspaceTypes: [],
            });
            const chats = {
              overall: 'For all.',
              scoped: [only('claude'), only('codex'), only('ollama')],
            };
            host.setPreferences(
              host.makePreferences({
                globalInstructions: {
                  chats,
                  pipelines: { overall: '', scoped: [] },
                },
              }),
            );
            const blockOn = async (model: string): Promise<unknown> => {
              const given = await context(BOT, ENTRY, { harness, model });
              return 'refusal' in given
                ? given.refusal
                : given.globalInstructionsBlock;
            };
            const block = (name: string): string =>
              `# User Overall Preferences\n\nFor all.\n\nFor ${name}.`;
            await expect(blockOn('ollama-llama3.2:latest')).resolves.toBe(
              block('ollama'),
            );
            await expect(
              blockOn(harness === 'claude' ? MODEL : 'gpt-5.5'),
            ).resolves.toBe(block(harness));
          }),
      );

      it('answers for no archived Bot, and no message of a teammate on Codex', () =>
        withBot(async ({ saveBot }) => {
          await expect(
            context(BOT, ENTRY, { harness: 'codex', ambient: true }),
          ).resolves.toEqual({ refusal: SLACK_AMBIENT_UNAVAILABLE_REFUSAL });
          await saveBot(ARCHIVED);
          await expect(context(BOT, ENTRY)).rejects.toThrow(
            'This Bot is archived.',
          );
        }));
    });

    it("gives a turn in core-daemon the plugins its chat stores, and the Bot's own when the chat stores none", () =>
      withBot(async () => {
        stub(botSettings, {
          readBotTurnPluginSelections: () =>
            Promise.resolve(plugins('connector', 'notes')),
        });
        const asked = stand(
          jest.spyOn(pluginOverlay, 'resolveEffectiveChatPluginContext'),
        ).mockRejectedValue(new Error('Read far enough.'));
        for (const ids of [['notes'], undefined])
          await capabilitiesForDaemonTurn(
            {
              kind: 'owner.turn.capabilities',
              ...BOT_CHAT,
              provider: 'claude',
              ...(ids && {
                selections: {
                  collectionIds: ids,
                  skillRefs: [],
                  pluginRefs: [],
                },
              }),
              inheritsProjectDefaults: false,
            },
            new AbortController().signal,
          );
        expect(asked.mock.calls.map(([chosen]): unknown => chosen)).toEqual([
          plugins('notes'),
          plugins('connector', 'notes'),
        ]);
      }));

    describe('a watcher', () => {
      type Delivery = Parameters<typeof deliverWatcherMessageToChat>[0];
      const wake = (
        fields: Partial<Delivery> = {},
      ): ReturnType<typeof deliverWatcherMessageToChat> =>
        deliverWatcherMessageToChat({
          ...BOT_CHAT,
          watcherId: 'watcher',
          deliveryId: 'delivery-1',
          text: 'The build is red',
          hiddenContextText: 'log lines',
          watcherFired: { kind: 'ci' },
          botModeOrigins: [SENDER_BOT],
          ...fields,
        });
      type Notice = Parameters<typeof deliverGeneratedWatcherMessageToChat>[0];
      const notify = (
        fields: Partial<Notice> & Pick<Notice, 'watcherFired'>,
      ): ReturnType<typeof deliverGeneratedWatcherMessageToChat> =>
        deliverGeneratedWatcherMessageToChat({
          ...BOT_CHAT,
          userMessageId: 'notice-1',
          text: 'Something happened',
          hiddenContextText: 'log lines',
          ...fields,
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

      it("starts one turn, stored as the watcher's and limited by the Bots that armed it", () =>
        withBot(async (harness) => {
          await expect(wake()).resolves.toBe('submitted');
          expectOneTurn(harness);
          expect(harness.daemon.only()).toMatchObject({
            messageId: 'watcher-delivery-1',
            text: 'The build is red',
            hostSend: {
              feature: 'watcher-delivery',
              watcherFired: { kind: 'ci' },
              botModeOrigins: [SENDER_BOT],
            },
          });
        }));

      it.each([
        ['on a paired phone', { remoteInput: true }, true],
        ['nobody knows where', {}, true],
        ['in the window', { remoteInput: false }, undefined],
      ])(
        "starts one turn for a decision answered %s, marked as another device's only when it may be",
        (_where, origin, remoteInput) =>
          withBot(async (harness) => {
            await expect(
              notify({
                watcherFired: { kind: BOT_DECISION_WATCHER_KIND },
                ...origin,
              }),
            ).resolves.toBe('submitted');
            expectOneTurn(harness);
            const { hostSend } = harness.daemon.only();
            expect(hostSend).toMatchObject({
              feature: 'watcher-delivery',
              watcherFired: { kind: BOT_DECISION_WATCHER_KIND },
            });
            expect(hostSend?.remoteInput).toBe(remoteInput);
          }),
      );

      it("takes another device's input from no other watcher", () =>
        withBot(async (harness) => {
          await expect(
            notify({ watcherFired: { kind: 'ci' }, remoteInput: true }),
          ).rejects.toThrow();
          expectNothingSaved(harness);
        }));

      it.each<[string, () => Promise<unknown>]>([
        [
          'a set nobody can read',
          (): Promise<unknown> =>
            wake({ botModeOrigins: ['not-a-bot'] as never }),
        ],
        [
          'a Gmail event that names no Bots',
          (): Promise<unknown> =>
            notify({
              watcherFired: { kind: botTriggerWatcherKind('gmail', false) },
            }),
        ],
        [
          "a teammate's Slack message that names no Bots",
          (): Promise<unknown> =>
            notify({
              userMessageId: 'ambient-1',
              watcherFired: { kind: 'ci' },
            }),
        ],
      ])(
        'stores %s so that its turn runs at the lowest mode',
        (_name, deliver) =>
          withBot(async ({ daemon }) => {
            await expect(deliver()).resolves.toBe('submitted');
            const { messageId, text, hostSend } = daemon.only();
            const message = buildUserMessage(
              {
                userMessageId: messageId,
                text,
                watcherFired: hostSend?.watcherFired as never,
                botModeOrigins: hostSend?.botModeOrigins as never,
              },
              1,
            );
            expect(message.userMessageSource).toBe('watcher');
            expect(
              turnBotModeOrigins(
                { activeTurn: { userMessageId: messageId, startedAt: 1 } },
                { id: CHAT, messages: [message] } as never,
              ).kind,
            ).not.toBe('set');
          }),
      );

      it('waits while the Bot works on something else, then starts one turn however often it is tried', () =>
        withBot(async (harness) => {
          const BUSY = heldFor('This chat is busy with another turn.');
          const { daemon, send } = harness;
          await send({});
          await expect(wake()).rejects.toMatchObject(BUSY);
          await expect(wake()).rejects.toMatchObject(BUSY);
          expect(daemon.saved.size).toBe(1);
          daemon.finish();
          await expect(wake()).resolves.toBe('submitted');
          await expect(wake()).resolves.toBe('submitted');
          daemon.finish();
          await expect(wake()).resolves.toBe('submitted');
          expect(daemon.started).toEqual(['message-1', 'watcher-delivery-1']);
        }));

      describe('a message saved without its turn', () => {
        const UNSENT = { outcome: 'unconfirmed' };
        const savedBeforeARestart = async ({
          daemon,
        }: Harness): Promise<void> => {
          forgetSessions();
          keepSavedMode('ask');
          daemon.losesLaunch = true;
          await expect(wake()).rejects.toMatchObject(UNSENT);
          expect(daemon.saved.size).toBe(1);
          expect(daemon.started).toEqual([]);
          daemon.losesLaunch = false;
          resetMainHostedTurnsForTests();
        };

        it('starts its one turn after the app restarted', () =>
          withBot(async (harness) => {
            await savedBeforeARestart(harness);
            await expect(wake()).resolves.toBe('submitted');
            harness.daemon.finish();
            await expect(wake()).resolves.toBe('submitted');
            expectOneTurn(harness);
          }));

        it('is reported as not sent when the approval rules moved over a restart', () =>
          withBot(async (harness) => {
            await savedBeforeARestart(harness);
            liveModes.markGlobalApprovalRulesChanged();
            await expect(wake()).rejects.toMatchObject(UNSENT);
            expect(harness.daemon.started).toEqual([]);
            expect(harness.appSessions).not.toHaveBeenCalled();
          }));

        it('is reported as not sent, each time, when core-daemon refused its turn', () =>
          withBot(async (harness) => {
            const { daemon } = harness;
            daemon.refusal = { reason: 'harness_unavailable' };
            await expect(wake()).rejects.toMatchObject(UNSENT);
            daemon.refusal = undefined;
            await expect(wake()).rejects.toMatchObject(UNSENT);
            expect(daemon.saved.size).toBe(1);
            expect(daemon.started).toEqual([]);
          }));

        it('stays in the chat, stopped, when the person stops it before its turn starts', () =>
          withBot(async (harness) => {
            const { daemon } = harness;
            daemon.stopBeforeStart();
            await expect(wake()).rejects.toMatchObject(UNSENT);
            await expect(wake()).rejects.toMatchObject(UNSENT);
            expect([...daemon.saved.keys()]).toEqual(['watcher-delivery-1']);
            expect(daemon.started).toEqual([]);
            expect(harness.appSessions).not.toHaveBeenCalled();
          }));
      });

      it('leaves the plugins and who pays to what the chat stores in core-daemon', () =>
        withBot(async ({ daemon }) => {
          stub(botSettings, {
            readBotTurnPluginSelections: () =>
              Promise.resolve(plugins('connector', 'notes')),
          });
          choices = {
            pluginSelections: plugins('notes'),
            billingExplicitlyChosen: true,
            subscriptionBillingOverride: true,
            deferredToolsAllowed: false,
          };
          await expect(wake()).resolves.toBe('submitted');
          const save = daemon.only();
          for (const field of [
            'pluginSelections',
            'subscriptionBillingOverride',
            'aiCreditsRouting',
          ])
            expect(save).not.toHaveProperty(field);
          expect(JSON.stringify(save)).not.toContain('connector');
          expect(save.launchIntent).toMatchObject({
            capabilities: { deferredToolsAllowed: false },
          });
        }));

      it("names the chat's mode, and never a wider one than its live one", () =>
        withBot(async ({ daemon }) => {
          keepSavedMode('ask');
          await expect(wake()).resolves.toBe('submitted');
          expect(
            daemon.saved.get('watcher-delivery-1')?.launchIntent?.approval.mode,
          ).toBe('full-access');
          daemon.finish();
          liveModes.setLiveApprovalMode(BOT, ENTRY, CHAT, 'ask');
          await expect(wake({ deliveryId: 'delivery-2' })).resolves.toBe(
            'submitted',
          );
          expect(
            daemon.saved.get('watcher-delivery-2')?.launchIntent?.approval.mode,
          ).toBe('ask');
        }));

      it("is held while the chat's settings can't be read, then sent", () =>
        withBot(async (harness) => {
          choices = 'unread';
          await expect(wake()).rejects.toMatchObject({ outcome: 'held' });
          expectNothingSaved(harness);
          choices = {};
          await expect(wake()).resolves.toBe('submitted');
          expectOneTurn(harness);
        }));
    });

    describe("a workflow's or an agent's own message into a Bot chat", () => {
      const withSends = (
        run: (harness: Harness) => Promise<void>,
        chat: typeof row = { model: MODEL },
      ): Promise<void> =>
        withBot(async (harness) => {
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

      describe("a workflow's message", () => {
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

        describe('CAN-9909: that an automation started, when core-daemon refuses it for its owner', () => {
          const pausesMs = [...AUTOMATION_CHAT_WAIT.pausesMs];
          beforeEach(async () => {
            AUTOMATION_CHAT_WAIT.pausesMs = [5];
            stub(await import('../automations/automation-account-preflight'), {
              assertAutomationAccountsReady: () => Promise.resolve(),
            });
            stub(await import('../plugins/global-plugin-overlay'), {
              resolveBackgroundChatPluginSelections: () =>
                Promise.resolve(undefined),
            });
          });
          afterEach(() => {
            AUTOMATION_CHAT_WAIT.pausesMs = pausesMs;
          });
          const expectRefusedOnce = ({
            daemon,
            appSessions,
          }: Harness): void => {
            expect(daemon.asked).toHaveLength(1);
            expect(daemon.saved.size).toBe(0);
            expect(daemon.started).toEqual([]);
            expect(appSessions).not.toHaveBeenCalled();
          };
          const CORE_DAEMON_WORDS = 'What core-daemon says.';
          const refusedFor = async (
            harness: Harness,
            reason: string,
            kind: 'failed_precondition' | 'conflict' = 'failed_precondition',
          ): Promise<unknown> => {
            harness.daemon.sendRevision =
              CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION;
            harness.daemon.refusesSaveOnce = new CanopyClientError({
              kind,
              message: CORE_DAEMON_WORDS,
              details: { reason, effects: 'none' },
              retry: { kind: 'never' },
            });
            return sendStep(`refused-${reason}`, {}, new AbortController(), {
              kind: 'automation',
              automationId: 'schedule-1',
              automationName: 'Morning report',
              background: true,
            });
          };
          const REASONS = [
            ['automation_owner_differs', AUTOMATION_OWNER_DIFFERS],
            ['automation_owner_unread', CORE_DAEMON_WORDS],
            ['bot_owner_unread', CORE_DAEMON_WORDS],
          ] as const;

          it.each(REASONS)(
            'records %s as not sent, and neither runs it in the app nor sends it again',
            (reason, error) =>
              withSends(async (harness) => {
                await expect(
                  refusedFor(harness, reason),
                ).resolves.toMatchObject({
                  status: 'failure',
                  error,
                  outputs: { state: 'not_sent' },
                });
                expectRefusedOnce(harness);
              }),
          );

          it.each(['approval_widened', 'approval_unavailable'])(
            'does not wait to send again after a refused approval mode while another turn runs in the chat: %s',
            (reason) =>
              withSends(async (harness) => {
                let checks = 0;
                stub(await import('../services/automation-chat-turns'), {
                  runsAnotherTurn: () => (checks += 1) < 3,
                });
                await expect(
                  refusedFor(harness, reason, 'conflict'),
                ).resolves.toMatchObject({
                  status: 'failure',
                  error: CORE_DAEMON_WORDS,
                  outputs: { state: 'not_sent' },
                });
                expectRefusedOnce(harness);
              }),
          );
        });

        it('sent again by a step after a restart makes no second copy', () =>
          withSends(async (harness) => {
            await sendStep('step-again');
            harness.daemon.finish();
            const journal = join(
              process.env.CANOPY_DATA_DIR ?? '',
              'step-again',
              SEND_JOURNAL_FILE,
            );
            const { result: _done, ...record } = JSON.parse(
              await readFile(journal, 'utf8'),
            ) as Record<string, unknown>;
            void _done;
            await writeFile(
              journal,
              JSON.stringify({ ...record, phase: 'sending' }),
            );
            await expect(sendStep('step-again')).resolves.toMatchObject({
              status: 'success',
            });
            expectOneTurn(harness);
          }));

        it.each<[string, ApprovalMode, ApprovalMode | undefined, ApprovalMode]>(
          [
            ["the chat's own", 'full-access', undefined, 'full-access'],
            ["a step's stricter one", 'full-access', 'ask', 'ask'],
            [
              "the chat's, when a step asks for more",
              'ask',
              'full-access',
              'ask',
            ],
          ],
        )('runs at %s mode', (_name, chat, asked, runs) =>
          withSends(async ({ daemon }) => {
            liveModes.setLiveApprovalMode(BOT, ENTRY, CHAT, chat);
            stub(turnOverrides, {
              resolveChatTurnOverride: () =>
                Promise.resolve({
                  version: 1,
                  ...(asked && { approvalMode: asked }),
                }),
            });
            await expect(
              sendStep(`${chat}-${asked}`, { approvalMode: asked }),
            ).resolves.toMatchObject({ status: 'success' });
            expect(daemon.only().launchIntent?.approval.mode).toBe(runs);
          }),
        );

        describe('CAN-3166: from a schedule', () => {
          beforeEach(async () => {
            stub(await import('../automations/automation-account-preflight'), {
              assertAutomationAccountsReady: () => Promise.resolve(),
            });
            stub(await import('../plugins/global-plugin-overlay'), {
              resolveBackgroundChatPluginSelections: () =>
                Promise.resolve(undefined),
            });
            stub(turnOverrides, {
              resolveChatTurnOverride: () => Promise.resolve({ version: 1 }),
            });
          });

          it.each<
            [
              'nobody' | 'a person' | 'a Bot',
              BotMode,
              ApprovalMode,
              ApprovalMode,
            ]
          >([
            ['nobody', 'autopilot', 'full-access', 'full-access'],
            ['nobody', 'autopilot', 'auto', 'auto'],
            ['nobody', 'read-only', 'full-access', 'full-access'],
            ['a person', 'autopilot', 'full-access', 'full-access'],
            ['a Bot', 'autopilot', 'full-access', 'full-access'],
            ['a Bot', 'decides-small-things', 'full-access', 'ask'],
          ])(
            'made by %s, for a Bot on %s in its chat on %s, runs in %s',
            (maker, botMode, chatMode, runs) =>
              withSends(async (harness) => {
                const { getAutomationsService } =
                  await import('../automations/service');
                const { notePersonCreated } =
                  await import('../automations/schedule-person-author');
                const schedule: ScheduledActivity = {
                  version: 1,
                  id: 'schedule-1',
                  name: 'Morning report',
                  enabled: true,
                  schedule: {
                    kind: 'cron',
                    expression: '0 9 * * *',
                    timezone: 'local',
                  },
                  action: {
                    type: 'worktree_pipeline',
                    target: { kind: 'global' },
                    pipelineId: 'pipeline-1',
                    pipelineName: 'Release',
                  },
                  createdAt: CREATED_AT,
                  updatedAt: CREATED_AT,
                  failureCount: 0,
                  ...(maker === 'a Bot' && {
                    agentAuthor: {
                      chat: {
                        projectId: BOT,
                        worktreeId: ENTRY,
                        chatId: 'author-chat',
                      },
                      recordedAt: CREATED_AT,
                    },
                  }),
                };
                if (maker === 'a person')
                  notePersonCreated(schedule, { personEditor: true });
                stub(
                  getAutomationsService() as unknown as {
                    ensureFile: () => Promise<object>;
                  },
                  {
                    ensureFile: () =>
                      Promise.resolve({
                        activities: [schedule],
                        recentRuns: [],
                      }),
                  },
                );
                harness.setMode(botMode);
                harness.daemon.sendRevision =
                  CORE_CHAT_MESSAGE_SEND_BOT_AUTOMATION_OWNER_REVISION;
                liveModes.setLiveApprovalMode(BOT, ENTRY, CHAT, chatMode);
                await expect(
                  sendStep(
                    `schedule-${botMode}-${chatMode}-${maker.replace(' ', '-')}`,
                    {},
                    new AbortController(),
                    {
                      kind: 'automation',
                      automationId: 'schedule-1',
                      automationName: 'Morning report',
                      background: true,
                    },
                  ),
                ).resolves.toMatchObject({ status: 'success' });
                expect(harness.daemon.only().launchIntent?.approval.mode).toBe(
                  runs,
                );
              }),
          );
        });

        const CHANGES =
          "This step changes the chat's model, effort or plan mode, which cannot be saved with a message on the background service yet. Nothing was sent.";
        it("cannot read the Bot chat's settings without a live step", async () => {
          const source = {
            executionId: 'execution-1',
            pipelineId: 'pipeline-1',
            stepId: 'send',
            pipelineName: 'Release',
            owner: { kind: 'personal' },
            botModeOrigins: undefined,
          } as const;
          expect(workflowBotChatRead(source)).toEqual({});
          await runLiveSendStep(source, new AbortController().signal, () => {
            expect(workflowBotChatRead(source)).not.toEqual({});
            expect(workflowBotChatRead({ ...source, stepId: 'other' })).toEqual(
              {},
            );
            expect(workflowBotChatRead(undefined)).toEqual({});
            return Promise.resolve();
          });
          expect(workflowBotChatRead(source)).toEqual({});
        });

        it.each<[string, Step['settings'], string]>([
          ['effort', { thinkingEffort: 'low' }, CHANGES],
          ['speed', { speed: 'standard' }, CHANGES],
          [
            'model',
            { model: 'claude-sonnet-4-6' },
            'Orchestrator chats accept only thinking effort, fast mode, plan mode and approval mode.',
          ],
        ])('is refused when it changes the %s', (name, settings, error) =>
          withSends(
            async (harness) => {
              store(
                {
                  providerType: 'codex',
                  modelConfig: { thinkingLevel: 'high', fastMode: true },
                },
                'gpt-5.5',
              );
              await expect(
                sendStep(`changes-${name}`, settings),
              ).resolves.toMatchObject({ status: 'failure', error });
              expectNothingSaved(harness);
            },
            { model: 'gpt-5.5', providerId: 'codex', speed: 'fast' },
          ),
        );

        it.each<[string, Partial<Read['stored']>]>([
          ['turned its tools off', { deferredToolsAllowed: false }],
          ['changed its plugins', { pluginSelections: plugins('notes') }],
        ])(
          'is not sent to a chat whose person %s right before the save',
          (_name, changed) =>
            withSends(async (harness) => {
              beforeSave(() =>
                store({ providerType: 'claude', ...changed }, MODEL),
              );
              await expect(sendStep('chat-changed')).resolves.toMatchObject({
                status: 'failure',
                error:
                  "This chat's tools or plugins were changed just now. Nothing was sent.",
              });
              expectNothingSaved(harness);
            }),
        );

        it('of a run that ended before the save leaves nothing', () =>
          withSends(async (harness) => {
            const run = new AbortController();
            beforeSave(() => run.abort());
            await expect(
              sendStep('ended-before-save', {}, run),
            ).rejects.toThrow();
            expect(run.signal.aborted).toBe(true);
            expectNothingSaved(harness);
          }));

        it('of a run that ended between the save and the start is taken back', () =>
          withSends(async ({ daemon }) => {
            const run = new AbortController();
            daemon.afterSave = (): void => run.abort();
            await expect(
              sendStep('ended-before-start', {}, run),
            ).rejects.toThrow();
            for (let i = 0; i < 200 && daemon.stopped.length === 0; i += 1)
              await new Promise((resolve) => setTimeout(resolve, 5));
            expect(daemon.stopped).toEqual([daemon.only().messageId]);
            expect(daemon.started).toEqual([]);
          }));
      });

      describe("an agent's own message", () => {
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

        it("reaches the Bot once, as the sending Bot's", () =>
          withSends(async (harness) => {
            const receipt = await agentSend();
            expectOneTurn(harness);
            const { messageId, text, agentSend: sent } = harness.daemon.only();
            expect(receipt).toMatchObject({ messageId });
            expect(harness.daemon.only().initiationSource).not.toBe('user');
            expect(text).toBe(WORDS);
            expect(sent).toMatchObject({
              agentSent: {
                sender: { kind: 'bot', botId: SENDER_BOT, chatId: CHAT },
              },
              provenance: {
                acceptedInputId: messageId,
                botModeOrigins: [SENDER_BOT],
              },
              hiddenContext: { kind: 'agent-sender-context' },
            });
          }));

        it('is not saved when the person took a plugin away while it was prepared', () =>
          withSends(async (harness) => {
            beforeSave(() => {
              choices = { pluginSelections: plugins('notes') };
            });
            const refusal = await agentSend().then(
              () => undefined,
              (error: unknown) => error,
            );
            expect(refusal).toMatchObject({
              name: 'AgentChatSendError',
              code: 'target_not_ready',
              message: expect.stringContaining(
                'tools or plugins were changed',
              ) as unknown,
            });
            expect(
              isPassingRefusal(
                refusal as Parameters<typeof isPassingRefusal>[0],
              ),
            ).toBe(true);
            expectNothingSaved(harness);
          }));

        it('is told when the maximum number of chats is running, saves nothing, and may go again later', () =>
          withSends(async (harness) => {
            const message =
              'This computer is running the maximum number of active chats. Nothing was sent.';
            harness.daemon.refusesSaveOnce = new CanopyClientError({
              kind: 'capability_unavailable',
              message,
              details: {
                reason: 'agent_send_queue_unserved',
                limit: 'active_chats',
              },
              retry: { kind: 'never' },
            });
            const refusal = await agentSend().then(
              () => undefined,
              (error: unknown) => error,
            );
            expect(refusal).toMatchObject({
              name: 'AgentChatSendError',
              code: 'target_not_ready',
              message,
            });
            expect(
              isPassingRefusal(
                refusal as Parameters<typeof isPassingRefusal>[0],
              ),
            ).toBe(true);
            expect(harness.daemon.saved.size).toBe(0);
            expect(harness.daemon.started).toEqual([]);
            await agentSend();
            expectOneTurn(harness);
          }));

        it('is refused when its sender may not send any more once it is checked again', () =>
          withSends(async (harness) => {
            const check = senderContext.revalidateAgentSenderRequest;
            let checks = 0;
            stand(
              jest.spyOn(senderContext, 'revalidateAgentSenderRequest'),
            ).mockImplementation((request, options) => {
              checks += 1;
              return checks === 1
                ? check(request, options)
                : Promise.reject(
                    new senderContext.AgentSenderContextError(
                      'advisor_access_disabled',
                      'The sender may not contact this Bot now.',
                    ),
                  );
            });
            await expect(agentSend()).rejects.toMatchObject({
              code: 'advisor_access_disabled',
            });
            expect(checks).toBe(2);
            expectNothingSaved(harness);
          }));

        it('leaves nothing when the account it was admitted under is signed out before the save', () =>
          withSends(async (harness) => {
            let signedOut = false;
            beforeSave(() => {
              signedOut = true;
              const context = getWorkspaceContextService();
              const epoch = context.accountEpoch();
              stub(context, { accountEpoch: () => epoch + 1 });
            });
            await expect(agentSend()).rejects.toMatchObject({
              name: 'AgentChatSendError',
            });
            expect(signedOut).toBe(true);
            expectNothingSaved(harness);
          }));

        it('goes again when the answer to its save was lost, and runs once', () =>
          withSends(async (harness) => {
            harness.daemon.loseSaveReply();
            await expect(agentSend()).resolves.toBeDefined();
            expect(harness.daemon.asked).toHaveLength(2);
            expectOneTurn(harness);
          }));

        it('does not run when a person stopped it while the answer to its save was lost', () =>
          withSends(async (harness) => {
            const { daemon } = harness;
            daemon.stopBeforeStart();
            daemon.loseSaveReply();
            await expect(agentSend()).rejects.toThrow();
            expect(daemon.saved.size).toBe(1);
            expect(daemon.started).toEqual([]);
            expect(harness.appSessions).not.toHaveBeenCalled();
          }));

        it('is not told as refused once the chat may hold it', () =>
          withSends(async ({ daemon }) => {
            daemon.loseSaveReply(2);
            await expect(agentSend()).rejects.toThrow(
              'Whether the Bot chat took this message could not be confirmed.',
            );
            expect(daemon.started).toEqual([]);
          }));

        it("asks the caller's own last check once more on the open connection, and an agent hears its words", () =>
          withSends(async (harness) => {
            let holds = true;
            beforeSave(() => {
              harness.daemon.onConnect = (): void => {
                holds = false;
              };
            });
            await expect(
              agentSend({
                beforeCommit: (): void => {
                  if (!holds) throw new Error('Held back.');
                },
              }),
            ).rejects.toThrow('Held back.');
            expect(holds).toBe(false);
            expectNothingSaved(harness);
          }));
      });
    });

    describe('a Slack or Telegram message', () => {
      const ID = 'slack-message-1';
      let paired: boolean;
      const agentSends = (
        agentSent: unknown = OUTSIDE_AGENT,
        clientInstanceId = 'hosted-session:session-1',
      ): Promise<{ outcome: string; reason?: string }> =>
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
              agentSent: agentSent as never,
            },
          },
          {
            caller: {
              principalId: 'remote-device:hosted-root',
              clientInstanceId,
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
      const run = (each: (harness: Harness) => Promise<void>): Promise<void> =>
        withBot(each, { model: MODEL });
      beforeEach(() => {
        paired = true;
        keepSavedMode();
      });

      it('starts one turn, as the agent’s and with no paired device', () =>
        run(async (harness) => {
          await expect(agentSends()).resolves.toMatchObject({
            outcome: 'applied',
          });
          expectOneTurn(harness);
          expect(harness.daemon.only()).toMatchObject({
            messageId: ID,
            text: 'Which branch?',
            agentSend: { version: 1, agentSent: OUTSIDE_AGENT },
          });
          expect(harness.daemon.only()).not.toHaveProperty('remoteBridge');
          expect(JSON.stringify(harness.daemon.only())).not.toContain(
            MEMORY_BLOCK,
          );
          expect(voiceBridge.voiceBridgeFor).not.toHaveBeenCalled();
        }));

      it('answers the same message already sent, while it runs, after it and after a restart, and runs it once', () =>
        run(async (harness) => {
          const again = { outcome: 'already_applied' };
          await expect(agentSends()).resolves.toMatchObject({
            outcome: 'applied',
          });
          await expect(agentSends()).resolves.toMatchObject(again);
          harness.daemon.finish();
          await expect(agentSends()).resolves.toMatchObject(again);
          resetMainHostedTurnsForTests();
          await expect(agentSends()).resolves.toMatchObject(again);
          expectOneTurn(harness);
        }));

      it.each<[string, (harness: Harness, lose: () => void) => void]>([
        ['before the save', (_harness, lose): void => beforeSave(lose)],
        [
          'between the save and the start',
          ({ daemon }, lose): void => {
            daemon.afterSave = lose;
          },
        ],
      ])(
        'gives the Bot nothing when its session loses its pairing %s',
        (_stage, when) =>
          run(async (harness) => {
            when(harness, () => {
              paired = false;
            });
            await expect(agentSends()).resolves.toMatchObject({
              outcome: 'rejected',
              reason: REMOTE_SEND_REVOKED_REASON,
            });
            expect(harness.daemon.started).toEqual([]);
          }),
      );

      it("is told core-daemon's reason when the session lost its access there", () =>
        run(async ({ daemon }) => {
          daemon.refusal = {
            reason: 'pairing_revoked',
            shown: 'This session no longer has access.',
          };
          await expect(agentSends()).resolves.toMatchObject({
            outcome: 'rejected',
            reason: 'This session no longer has access.',
          });
        }));

      it('is never called unsent when core-daemon may hold it', () =>
        run(async ({ daemon }) => {
          daemon.loseSaveReply();
          await expect(agentSends()).rejects.toThrow(
            REMOTE_SEND_UNCONFIRMED_REASON,
          );
          expect(daemon.started).toEqual([]);
        }));

      it('hears an error of unknown text in our own words alone', () =>
        run(async (harness) => {
          beforeSave(() => {
            throw new Error('ENOENT /Users/someone/secret key=s3');
          });
          await expect(agentSends()).resolves.toMatchObject({
            outcome: 'rejected',
            reason: 'This Bot cannot take a message now. Nothing was sent.',
          });
          expectNothingSaved(harness);
        }));

      it('is refused from a paired device, and from a session that names another sender', () =>
        run(async (harness) => {
          const claims: Parameters<typeof agentSends>[] = [
            [OUTSIDE_AGENT, 'remote-bridge:4216'],
            [DELEGATE.agentSent],
            [{ chatId: 'chat-2', title: 'Other' }],
            [{ ...OUTSIDE_AGENT, admin: true }],
          ];
          for (const claim of claims)
            await expect(agentSends(...claim)).resolves.toMatchObject({
              outcome: 'rejected',
            });
          expectNothingSaved(harness);
        }));
    });

    describe("the Bot's own check of a message the app delivers", () => {
      type Kind = Parameters<typeof runAsHostedBotDelivery>[0];
      const ID = 'delivered-1';
      const STEP = { executionId: 'execution-1', stepId: 'send' };
      const REFUSED = { payload: { kind: 'capability_unavailable' } };
      const fromAgent = (sender: object): object => ({
        initiationSource: undefined,
        agentSent: { sender, chatTitle: 'Release', projectLabel: '' },
        agentSenderProvenance: {
          version: 1,
          capturedAt: CREATED_AT,
          acceptedInputId: ID,
          botModeOrigins: [SENDER_BOT],
          sender,
          owner: { kind: 'personal' },
        },
        hiddenContext: { kind: 'agent-sender-context', text: 'From an agent.' },
      });
      const FACTS: Readonly<Record<Kind, object>> = {
        watcher: { watcherFired: { kind: 'ci' }, botModeOrigins: [SENDER_BOT] },
        workflow: fromAgent({
          kind: 'pipeline',
          pipelineId: 'pipeline-1',
          ...STEP,
        }),
        agent: { agentSent: OUTSIDE_AGENT, remoteInput: true },
        'canopy-agent': fromAgent({
          kind: 'bot',
          botId: SENDER_BOT,
          taskId: PRIMARY,
          chatId: CHAT,
        }),
      };
      const message = (kind: Kind): ChatSendMessageRequest => ({
        ...composerRequest({ userMessageId: ID }),
        ...FACTS[kind],
      });
      let paired = true;
      const canCommit = (): boolean => paired;
      const check = (kind: Kind, sent: ChatSendMessageRequest): void =>
        assertHostedBotSend(sent, kind === 'agent' ? canCommit : undefined);
      const during = (
        kind: Kind,
        started: ChatSendMessageRequest,
        run: () => void,
      ): Promise<void> =>
        runAsHostedBotDelivery(
          kind,
          started,
          () => Promise.resolve().then(run),
          undefined,
          undefined,
          kind === 'agent' ? canCommit : undefined,
        );
      const delivered = (
        kind: Kind,
        sent: ChatSendMessageRequest,
        started = sent,
      ): Promise<void> =>
        runLiveSendStep(STEP, new AbortController().signal, () =>
          runLiveAgentSend(started, () =>
            during(kind, started, () => check(kind, sent)),
          ),
        );
      beforeEach(() => {
        paired = true;
      });

      it.each(Object.keys(FACTS) as Kind[])(
        'takes the message of a %s as main sent it, and not outside its delivery',
        async (kind) => {
          await expect(delivered(kind, message(kind))).resolves.toBeUndefined();
          await expect(
            Promise.resolve().then(() => check(kind, message(kind))),
          ).rejects.toMatchObject(REFUSED);
        },
      );

      type Change = (it: ChatSendMessageRequest) => object;
      const anotherEvidence: Change = ({
        agentSenderProvenance: evidence,
      }) => ({
        agentSenderProvenance: { ...evidence, acceptedInputId: 'another' },
      });
      const anotherSender: Change = ({ agentSent }) => ({
        agentSent: { ...agentSent, sender: { kind: 'bot', botId: 'other' } },
      });
      const watcherFacts: Change = () => ({ watcherFired: { kind: 'ci' } });
      const FORGED: readonly (readonly [Kind, string, Change])[] = [
        ['watcher', 'no watcher', () => ({ watcherFired: undefined })],
        ['watcher', 'another device', () => ({ remoteInput: true })],
        ['workflow', "another message's evidence", anotherEvidence],
        ['workflow', 'another sender than its evidence', anotherSender],
        ['workflow', "a watcher's facts", watcherFacts],
        [
          'workflow',
          'an automation, for a run none started',
          () => ({ automationDispatch: { version: 1 } }),
        ],
        ['canopy-agent', "another message's evidence", anotherEvidence],
        ['canopy-agent', 'another sender than its evidence', anotherSender],
        ['canopy-agent', "a watcher's facts", watcherFacts],
        ['canopy-agent', 'the person', () => ({ initiationSource: 'user' })],
        ['canopy-agent', 'another device', () => ({ remoteInput: true })],
        [
          'canopy-agent',
          'no hidden context',
          () => ({ hiddenContext: undefined }),
        ],
        [
          'canopy-agent',
          'no Bots that started it',
          ({ agentSenderProvenance: evidence }) => ({
            agentSenderProvenance: { ...evidence, botModeOrigins: undefined },
          }),
        ],
        [
          'agent',
          'a field of its own',
          () => ({ agentSent: { ...OUTSIDE_AGENT, admin: true } }),
        ],
      ];
      it.each(FORGED)(
        'refuses a forged message of a %s that names %s',
        async (kind, _what, change) => {
          const honest = message(kind);
          await expect(
            delivered(kind, { ...honest, ...change(honest) }),
          ).rejects.toMatchObject(REFUSED);
        },
      );

      const CHANGED: readonly (readonly [Kind, string, object])[] = [
        ['watcher', 'no Bots that armed it', { botModeOrigins: undefined }],
        ['agent', 'another chat', { chatId: 'chat-2' }],
        ['agent', 'another Bot', { projectId: OTHER_BOT }],
        ['agent', 'another message ID', { userMessageId: 'other' }],
        ['agent', 'other words', { text: 'Something else' }],
        ['agent', 'no sender', { agentSent: undefined }],
      ];
      it.each(CHANGED)(
        'refuses the message of a %s that arrives with %s',
        async (kind, _what, changed) => {
          const started = message(kind);
          await expect(
            delivered(kind, { ...started, ...changed }, started),
          ).rejects.toMatchObject(REFUSED);
        },
      );

      it.each(['workflow', 'canopy-agent'] as const)(
        'refuses the message of a %s that is over, or that main did not check',
        async (kind) => {
          await expect(
            during(kind, message(kind), () => check(kind, message(kind))),
          ).rejects.toMatchObject(REFUSED);
        },
      );

      it("refuses an outside agent's with another pairing check, a device's bridge or a lost pairing", async () => {
        const request = message('agent');
        await expect(
          during('agent', request, () =>
            assertHostedBotSend(request, () => true),
          ),
        ).rejects.toMatchObject(REFUSED);
        await expect(
          during('agent', request, () =>
            assertHostedBotSend(request, canCommit, {
              bridgeId: DEVICE_SENDER,
            } as never),
          ),
        ).rejects.toMatchObject(REFUSED);
        paired = false;
        await expect(delivered('agent', request)).rejects.toMatchObject(
          REFUSED,
        );
      });

      it('refuses it once the delivery has ended', async () => {
        const request = message('agent');
        let end = (): void => undefined;
        const ended = new Promise<void>((resolve) => {
          end = resolve;
        });
        let later: Promise<void> = Promise.resolve();
        await during('agent', request, () => {
          later = ended.then(() => check('agent', request));
        });
        end();
        await expect(later).rejects.toMatchObject(REFUSED);
      });
    });
  });
}
