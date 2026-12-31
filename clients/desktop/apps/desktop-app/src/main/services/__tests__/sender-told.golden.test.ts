import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  readChatTurnLaunchAttemptLedger,
  type ChatTurnLaunchAttemptRecord,
} from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';
import { STEER_REQUEUED_REASON } from '@canopy/core-runtime/node/chat/host/queue/receipt-reasons';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import type {
  AutoResumeReason,
  ChatCommandRequest,
  ChatCommandResult,
  ChatSendMessageRequest,
  PersistedChatMessage,
  PersistedChatTab,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  CoreChatMessageSendResultSchema,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';
import { ChatTurnLaunchAttemptsView } from '../../../../../core-daemon/src/chat-host-ports';
import type * as Credentials from '../../../../../core-daemon/src/chat-turn-credentials';
import type * as Handoffs from '../../../../../core-daemon/src/chat-turn-handoff';
import type * as Launches from '../../../../../core-daemon/src/chat-turn-launch';
import type * as MainHosted from '../../../../../core-daemon/src/chat-turn-main-hosted';
import { refusalReason } from '../../agent-messaging/passing-refusals';
import { isAgentChatSendError } from '../../agent-messaging/send-orchestration';
import * as senders from '../../agent-messaging/sender-context';
import { dispatchAgentChatSteer } from '../../agent-messaging/steer-orchestration';
import * as workers from '../../agent-runs/turn-runs';
import * as signedOut from '../../agents/no-billing-source-refusal';
import * as credentials from '../../agents/user-supplied-credential';
import * as owners from '../../agents/work-owner';
import * as approvalSources from '../../approvals/approval-rule-sources';
import * as auth from '../../auth/provider-auth-state';
import { sendAutomationInCoreDaemon } from '../../automations/automation-chat-send';
import { notePersonCreated } from '../../automations/schedule-person-author';
import { getAutomationsService } from '../../automations/service';
import {
  HOST_SEND_CHAT,
  WINDOW_CALLER,
  withHostSendHarness,
  type Harness,
} from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../../canopy-runtime/core-chat-command-adapter';
import { dispatchTrustedChatQueueForce } from '../../canopy-runtime/core-chat-queue-dispatch';
import {
  createDaemonAutomationRunSend,
  setDaemonAutomationRunSend,
} from '../../canopy-runtime/daemon-automation-run-send';
import { launchBuiltinGhChatOnDaemon } from '../../canopy-runtime/daemon-builtin-gh-chat-route';
import * as titles from '../../canopy-runtime/daemon-chat-initial-title';
import {
  resolveChatSendRoute,
  routeChatMessagingInstructions,
} from '../../canopy-runtime/daemon-chat-messaging-route';
import {
  replayNotSentKind,
  routeChatSendToDaemon,
} from '../../canopy-runtime/daemon-chat-send-launch';
import * as chatSession from '../../canopy-runtime/daemon-chat-session';
import {
  createDaemonHostChatSend,
  withPinnedUsageResumeSend,
} from '../../canopy-runtime/daemon-host-chat-send';
import { runAsVerifiedAgentSend } from '../../canopy-runtime/daemon-host-send-trust';
import * as capabilities from '../../canopy-runtime/daemon-turn-capabilities';
import * as desktopRuntime from '../../canopy-runtime/desktop-runtime';
import * as runtimeAccess from '../../canopy-runtime/desktop-runtime-access';
import * as daemonOwner from '../../canopy-runtime/electron-daemon-owner';
import { resetMainHostedTurnsForTests } from '../../canopy-runtime/daemon-chat-provider-event-route';
import { withRetrySend } from '../../canopy-runtime/main-hosted-retries';
import {
  asOwnRetry,
  asOwnUsageResume,
} from '../../canopy-runtime/own-usage-resume';
import {
  sendSplitThroughDaemon,
  SPLIT_RETRY_WAIT,
} from '../../canopy-tools/split-agent-daemon-send';
import * as chatState from '../../ipc/chat-state';
import type { AppSender } from '../../lib/app-sender-gaps';
import * as approvals from '../../lib/approval-mode-resolution';
import { builtinGhChatRouteFacts } from '../../lib/builtin-gh-chat';
import * as authority from '../../lib/chat-turn-approval-authority';
import {
  admitMainPromptChat,
  mainPromptFeatureCaller,
} from '../../lib/main-prompt-chat';
import * as policy from '../../lib/model-policy-state';
import * as paths from '../../lib/paths';
import * as worktrees from '../../lib/resolve-worktree';
import * as billing from '../../lib/send-billing-refusal';
import { withStoredSendSettings } from '../../lib/stored-send-settings';
import * as sessions from '../../lib/turn-session-reuse';
import * as registry from '../../lib/usage-limited-chats-registry';
import * as environmentStore from '../../lib/user-environment-store';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../../lib/workspace-registry';
import * as plugins from '../../plugins/global-plugin-overlay';
import * as discovery from '../../project-discovery/chat-target';
import { serveAgentSends } from '../agent-chat-daemon-send';
import {
  resetAgentChatHostedSendsForTests,
  sendAgentChatOnDaemonRows,
} from '../agent-chat-hosted-send';
import * as chatFacts from '../chat-authorization-facts';
import {
  dispatchLocalWorktreeChatMessage,
  setDaemonHostChatSend,
} from '../chat-service';
import * as gate from '../chat-state-construction-gate';
import * as pinnedResume from '../pinned-usage-resume';
import { resetUnconfirmedAgentSendsForTests } from '../unconfirmed-agent-sends';
import { deliverWatcherMessageToChat } from '../watcher-chat-delivery';

const mockAgentProcess: { mayStop: Promise<void> | undefined } = {
  mayStop: undefined,
};

const mockAccount = 'me@example.com';

const mockLaunches: {
  attempts?: Launches.DaemonChatTurnAttempts;
  wentOnAs?: typeof Launches.wentOnAs;
  readonly ends: { chatId: string; answer: Launches.DaemonChatTurnRunEnd }[];
} = { ends: [] };

function mockDaemonPart<Options, Part = unknown>(
  path: string,
  make: string,
  wire: (options: Options) => Options,
  made: (part: Part) => Part = (part) => part,
): object {
  const actual =
    jest.requireActual<Record<string, (options: Options) => Part>>(path);
  return {
    ...actual,
    [make]: (options: Options): Part => {
      const create = actual[make];
      if (!create) throw new Error(`core-daemon has no ${make}.`);
      return made(create(wire(options)));
    },
  };
}

jest.mock('../../../../../core-daemon/src/chat-turn-main-hosted', () =>
  mockDaemonPart<Parameters<typeof MainHosted.createDaemonChatMainHosted>[0]>(
    '../../../../../core-daemon/src/chat-turn-main-hosted',
    'createDaemonChatMainHosted',
    (options) => ({ ...options, offersServed: false }),
  ),
);

jest.mock('../../../../../core-daemon/src/chat-turn-launch', () => {
  const launch = jest.requireActual<typeof Launches>(
    '../../../../../core-daemon/src/chat-turn-launch',
  );
  return mockDaemonPart<
    Launches.DaemonChatTurnAttemptsOptions,
    Launches.DaemonChatTurnAttempts
  >(
    '../../../../../core-daemon/src/chat-turn-launch',
    'createDaemonChatTurnAttempts',
    (options) => ({
      ...options,
      facts: {
        ...options.facts,
        paysOnlyInApp: (): Promise<false> => Promise.resolve(false),
      },
      toolsOnPorts: {
        capabilities: (): Promise<{
          skills: [];
          plugins: [];
          unprepared: [];
        }> => Promise.resolve({ skills: [], plugins: [], unprepared: [] }),
      },
    }),
    (attempts) => {
      Object.assign(mockLaunches, { attempts, wentOnAs: launch.wentOnAs });
      return attempts;
    },
  );
});

jest.mock('../../../../../core-daemon/src/chat-turn-credentials', () =>
  mockDaemonPart<Parameters<typeof Credentials.createDaemonTurnCredentials>[0]>(
    '../../../../../core-daemon/src/chat-turn-credentials',
    'createDaemonTurnCredentials',
    (options) => ({
      ...options,
      signedInAccount: (provider): Promise<string> =>
        Promise.resolve(`${provider}:${mockAccount}`),
    }),
  ),
);

jest.mock('../../../../../core-daemon/src/chat-turn-handoff', () => {
  type Options = Handoffs.DaemonChatTurnHandoffsOptions;
  type Worker = NonNullable<ReturnType<Options['worker']>>;
  const slowToStop = (worker: Worker): Worker => ({
    ...worker,
    bindTurn: async (...args) => {
      const run = await worker.bindTurn(...args);
      return {
        ...run,
        revoke: (...cause) => {
          const { mayStop } = mockAgentProcess;
          if (!mayStop) return run.revoke(...cause);
          void mayStop.then(() => run.revoke(...cause));
          return { consumed: true };
        },
      };
    },
  });
  const settleRun = async (
    ...[run, outcome]: Parameters<Launches.DaemonChatTurnAttempts['settleRun']>
  ): Promise<Launches.DaemonChatTurnRunEnd> => {
    const { attempts, ends } = mockLaunches;
    if (!attempts) throw new Error('No launches to end a turn in.');
    const answer = await attempts.settleRun(run, outcome);
    ends.push({ chatId: run.chatId, answer });
    return answer;
  };
  return mockDaemonPart<Options, Handoffs.DaemonChatTurnHandoffs>(
    '../../../../../core-daemon/src/chat-turn-handoff',
    'createDaemonChatTurnHandoffs',
    (options) => ({
      ...options,
      worker: (): Worker | undefined => {
        const worker = options.worker();
        return worker && slowToStop(worker);
      },
    }),
    (handoffs) => ({
      ...handoffs,
      handoff: (
        wiring,
      ): ReturnType<Handoffs.DaemonChatTurnHandoffs['handoff']> =>
        handoffs.handoff({
          ...wiring,
          offersServed: false,
          settleRun,
          onReleased: (chat) => mockLaunches.attempts?.foregroundReleased(chat),
        }),
    }),
  );
});

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;
type SendDeps = Parameters<typeof createDaemonHostChatSend>[0];

const { projectId, worktreeId } = HOST_SEND_CHAT;
const SCOPE = { projectId, worktreeId };
const SEND = 'core.chat.message.send';
const MODELS = { claude: 'claude-sonnet-4-6', codex: 'gpt-5.5' } as const;
const MODEL = MODELS.claude;
const PROXY = 'proxy-1';
const AT = '2026-12-21T00:00:00.000Z';
const PERSONAL = { kind: 'personal' } as const;
const APP_GRANTS = ['core.chat.write', 'core.chat.agentSend'];

type Sender = AppSender | 'person' | 'hook';
type State =
  | 'idle'
  | 'running'
  | 'already queued'
  | 'stopping'
  | 'busy only once the send has begun';
type Asks = 'queue' | 'start now' | 'steer' | 'interrupt';
type Told =
  | 'started'
  | 'queued'
  | 'taken'
  | 'already there'
  | 'steered'
  | 'steer refused: still queued'
  | 'interrupt refused: still queued'
  | 'refused: the chat is busy'
  | 'refused: that message never ran';

interface Saved {
  readonly inChat: number;
  readonly queued: number;
  readonly turns: number;
}

const STARTED: Saved = { inChat: 1, queued: 0, turns: 1 };
const WAITS: Saved = { inChat: 0, queued: 1, turns: 0 };
const NOWHERE: Saved = { inChat: 0, queued: 0, turns: 0 };
const MEANS: Readonly<Record<Told, Saved>> = {
  started: STARTED,
  queued: WAITS,
  taken: WAITS,
  'already there': WAITS,
  steered: { inChat: 1, queued: 0, turns: 0 },
  'steer refused: still queued': WAITS,
  'interrupt refused: still queued': WAITS,
  'refused: the chat is busy': NOWHERE,
  'refused: that message never ran': NOWHERE,
};

interface Chat {
  readonly chatId: string;
  readonly cutOff: string;
  readonly running?: string;
  readonly waiting?: string;
  readonly others: string[];
}

interface Message {
  readonly chatId: string;
  readonly text: string;
  readonly press: () => Promise<Told>;
}

interface Row {
  readonly state: State;
  readonly asks: Asks;
  readonly told: Told;
  readonly again?: Told | readonly Told[];
}

const meantBy = (
  told: Told,
  { state, asks }: Pick<Row, 'state' | 'asks'>,
): readonly Saved[] => {
  const mayStart =
    state === 'idle' || asks === 'interrupt' || asks === 'start now';
  return mayStart && (told === 'taken' || told === 'already there')
    ? [WAITS, STARTED]
    : [MEANS[told]];
};

let host: Harness;
let made = 0;
let letAgentStop: () => void = () => undefined;
let losesAnswerTo: string | undefined;
let agent: keyof typeof MODELS = 'claude';
let asItIsSent: (() => Promise<unknown>) | undefined;

const payer: NonNullable<
  NonNullable<Parameters<typeof withHostSendHarness>[1]>['payer']
> = {
  preferences: { aiCreditsRoutingMode: 'off' },
  now: () => Date.parse('2026-12-11T15:00:00.000Z'),
  asked: [],
  vouch: ({ binding, requiredAccountProxyConnectionId: connection }) => ({
    status: 'turnCredential.attested',
    attestation: {
      attestationId: randomUUID(),
      binding,
      profile: 'default',
      ...(connection !== undefined && {
        claudeRouting: {
          route: 'account_proxy',
          quota: 'clear',
          userCredential: false,
          nativeAccountChangedAtMs: null,
          modAdmission: false,
          modSurface: false,
        },
        lease: {
          leaseId: randomUUID(),
          accountProxyConnectionId: connection,
          envOverride: {
            ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'c'.repeat(48)}`,
            ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
            ANTHROPIC_API_KEY: '',
          },
        },
      }),
    },
  }),
};
const setProxy = (on: boolean): void => {
  Object.assign(payer.preferences, {
    accountProxyEnabled: on,
    accountProxyConnection: on ? { id: PROXY } : undefined,
  });
};

const queuedOnWire = new Map<string, boolean>();

const next = (name: string): string => {
  made += 1;
  return `${name}-${made}`;
};
const textOf = (id: string): string => `Text of ${id}.`;

const PORT = {} as never;

const sessionOf = (
  clientInstanceId: string,
  grants: readonly string[],
): Awaited<ReturnType<typeof chatSession.openDaemonChatSession>> =>
  ({
    runtime: { agentCustody: 'desktop' },
    signal: new AbortController().signal,
    manifest: { has: () => true, schemaRevisions: host.schemaRevisions },
    query: host.asDesktop,
    instruction: (name: string, params: Record<string, unknown>) =>
      grants.includes('core.chat.ingest')
        ? host.leased(name, params)
        : host.call(
            name,
            params,
            grants.includes('core.chat.agentSend'),
            clientInstanceId,
          ),
  }) as never;

function desktop(): ReturnType<typeof runtimeAccess.getDesktopCanopyRuntime> {
  const sends = routeChatMessagingInstructions(
    { [SEND]: () => Promise.reject(new Error('The app stores no chats.')) },
    (_scope, run) => run(),
  );
  const send = async (
    params: SendParams,
    options: Parameters<SendDeps['send']>[1],
  ): Promise<SendResult> => {
    const change = asItIsSent;
    asItIsSent = undefined;
    await change?.();
    const sent = CoreChatMessageSendResultSchema.parse(
      await sends[SEND](params, {
        requestId: params.commandId,
        signal: new AbortController().signal,
        ...options,
      }),
    );
    if (sent.outcome === 'applied')
      queuedOnWire.set(params.messageId, sent.queued === true);
    if (losesAnswerTo === params.chatId) {
      losesAnswerTo = undefined;
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The connection closed.',
        retry: { kind: 'same_request', delayMs: 1 },
      });
    }
    return sent;
  };
  return {
    state: 'accepting',
    isShuttingDown: () => false,
    daemonChatStatePort: PORT,
    query: host.asDesktop,
    instruction: (name: string, params: SendParams, options: never) =>
      name === SEND
        ? send(params, options)
        : sessionOf('electron-main:chat-lifecycle', APP_GRANTS).instruction(
            name as never,
            params as never,
          ),
  } as never;
}

const appSends = (): SendDeps => ({
  hasRuntime: () => true,
  send: (params, options) =>
    runtimeAccess.getDesktopCanopyRuntime().instruction(SEND, params, options),
  findWorkerRoot: workers.findWorkerRoot,
  resolveCwd: worktrees.resolveWorktreeCwd,
  approvalRevision: () => 0,
});

function fakeAccountAndMachine(): void {
  jest.spyOn(auth, 'getCachedClaudeAuthStatusObserved').mockResolvedValue({
    authenticated: true,
    accountEmail: mockAccount,
    accountKind: 'subscription',
    accountLabel: null,
    detail: null,
    error: null,
  });
  jest
    .spyOn(credentials, 'hasUserSuppliedProviderCredential')
    .mockReturnValue(false);
  jest
    .spyOn(signedOut, 'isNoBillingSourceRefusalCached')
    .mockReturnValue(false);
  jest.spyOn(daemonOwner, 'unservedTurnBilling').mockResolvedValue(undefined);
  jest.spyOn(daemonOwner, 'chatTurnPayer').mockResolvedValue('subscription');
  jest.spyOn(billing, 'resolveSendBillingRefusal').mockResolvedValue(null);
  jest.spyOn(pinnedResume, 'pinnedResumeRefusal').mockResolvedValue(undefined);
  jest.spyOn(policy, 'isModelBlockedByStoredPolicy').mockResolvedValue(false);
  jest.spyOn(owners, 'prepareSessionWorkOwner').mockReturnValue({
    owner: Promise.resolve(PERSONAL),
    commit: () => true,
  });
  jest.spyOn(chatFacts, 'readChatAuthorizationFacts').mockResolvedValue({
    executionContext: 'personal',
  });
  jest
    .spyOn(approvalSources, 'resolvePersistedApprovalMode')
    .mockResolvedValue('ask');
  jest
    .spyOn(approvals, 'resolvePersistedApprovalMode')
    .mockResolvedValue('ask');
  jest
    .spyOn(authority, 'resolveCommittedChatApprovalMode')
    .mockResolvedValue('ask');
  jest.spyOn(environmentStore, 'readEnvironmentConfig').mockResolvedValue({
    data: createDefaultEnvironmentConfig(AT),
    encryptionAvailable: true,
  });
  jest
    .spyOn(capabilities, 'capabilitiesForDaemonTurn')
    .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
  jest
    .spyOn(plugins, 'resolveEffectiveChatPluginSelections')
    .mockResolvedValue({ collectionIds: [], skillRefs: [], pluginRefs: [] });
  jest.spyOn(sessions, 'sendStopsBackgroundWork').mockResolvedValue(false);
  jest.spyOn(registry, 'clearUsageLimitedChat').mockResolvedValue(undefined);
  jest.spyOn(titles, 'scheduleDaemonChatTitle').mockReturnValue(undefined);
  jest.spyOn(paths, 'getDataDir').mockReturnValue(host.dataRoot);
  jest
    .spyOn(paths, 'getUnconfirmedAgentSendsFilePath')
    .mockReturnValue(join(host.dataRoot, 'unconfirmed-agent-sends.json'));
  jest
    .spyOn(workers, 'findWorkerRoot')
    .mockResolvedValue({ id: 'root-a' } as never);
  jest.spyOn(worktrees, 'resolveWorktreeCwd').mockReturnValue(host.worktree);
}

function connectApp(): void {
  jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
  jest
    .spyOn(chatSession, 'openDaemonChatSession')
    .mockImplementation((client, grants) =>
      Promise.resolve(sessionOf(client, grants)),
    );
  const runtime = desktop();
  jest.spyOn(runtimeAccess, 'getDesktopCanopyRuntime').mockReturnValue(runtime);
  jest
    .spyOn(desktopRuntime, 'getActiveDesktopRuntime')
    .mockReturnValue(runtime);
  jest
    .spyOn(desktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
    .mockReturnValue(runtime);
  jest.spyOn(chatState, 'getChatStateCommandPort').mockReturnValue(PORT);
  jest
    .spyOn(senders, 'withAgentSenderAuthority')
    .mockImplementation((message, send) =>
      runAsVerifiedAgentSend(message, send),
    );
  jest.spyOn(senders, 'revalidateAgentSenderRequest').mockResolvedValue();
  serveAgentSends(() =>
    Promise.resolve(sessionOf('electron-main:agent-sends', APP_GRANTS)),
  );
  setDaemonHostChatSend(createDaemonHostChatSend(appSends()));
  setDaemonAutomationRunSend(createDaemonAutomationRunSend(appSends()));
}

const requestOf = (chatId: string, id: string): ChatSendMessageRequest => ({
  ...SCOPE,
  chatId,
  userMessageId: id,
  text: textOf(id),
  providerType: agent,
  executionHarness: agent,
  model: MODELS[agent],
  approvalMode: 'ask',
  deferredToolsAllowed: true,
});

async function fromWindow(request: ChatSendMessageRequest): Promise<Told> {
  const picked = await withStoredSendSettings({
    ...request,
    initiationSource: 'user',
  });
  expect(resolveChatSendRoute()(picked)).toBe('daemon');
  const { hasRuntime: _runtime, ...sends } = appSends();
  void _runtime;
  const routed = await routeChatSendToDaemon(picked, {
    ...sends,
    caller: () => WINDOW_CALLER,
  });
  if (routed?.disposition === 'already_accepted') return 'already there';
  expect(routed).toEqual({ disposition: 'dispatched' });
  return queuedOnWire.get(request.userMessageId) ? 'queued' : 'started';
}

const chatOf = async (
  chatId: string,
): Promise<{
  readonly messages: readonly PersistedChatMessage[];
  readonly waiting: readonly { id: string; request: ChatSendMessageRequest }[];
}> => {
  const { tabsFile, runtimeByChatId } = await host.repository.getState(SCOPE, {
    chatIds: [chatId],
    fullTranscript: true,
  });
  return {
    messages: tabsFile.tabs.find(({ id }) => id === chatId)?.messages ?? [],
    waiting: runtimeByChatId[chatId]?.queuedMessages ?? [],
  };
};

async function savedOf(
  { chatId, text }: Message,
  { others }: Chat,
): Promise<Saved> {
  const { messages, waiting } = await chatOf(chatId);
  const inChat = messages.filter(({ role, blocks }) =>
    role === 'user'
      ? blocks.some((block) => block.type === 'text' && block.text === text)
      : false,
  );
  const queued = waiting.filter(({ request }) => request.text === text);
  const turns = host.binds.filter(
    ([{ scope, turnId }]) =>
      scope.chatId === chatId &&
      !others.some((id) => id === turnId && textOf(id) !== text),
  );
  return {
    inChat: inChat.length,
    queued: queued.length,
    turns: turns.length,
  };
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function until(
  holds: () => boolean | Promise<boolean>,
  tries = 200,
): Promise<void> {
  for (let left = tries; left > 0 && !(await holds()); left -= 1)
    await pause(10);
}

async function pressStop(chatId: string, id: string): Promise<void> {
  const attempt = new ChatTurnLaunchAttemptsView(
    await host.repository.getTurnLaunchAttempts(SCOPE),
    0,
  ).forMessage(chatId, id);
  await expect(
    host.call(
      'core.chat.turn.cancel',
      {
        chatId,
        reason: 'user',
        attempt: {
          scope: { workspaceId: projectId, worktreeId },
          messageId: id,
          eventNamespace: 'initial',
          attemptRef: attempt?.attemptRef,
          admissionGeneration: attempt?.admissionGeneration,
          turnRunId: attempt?.claim?.turnRunId,
          stopRequestId: `stop-${id}`,
        },
      },
      true,
    ),
  ).resolves.toMatchObject({ attemptStop: 'stopped' });
}

const waitBehind = async ({
  chatId,
  others,
}: Pick<Chat, 'chatId' | 'others'>): Promise<string> => {
  const id = next('waiting');
  others.push(id);
  await expect(fromWindow(requestOf(chatId, id))).resolves.toBe('queued');
  return id;
};

const keepBusy = async ({
  chatId,
  others,
}: Pick<Chat, 'chatId' | 'others'>): Promise<string> => {
  const id = next('running');
  others.push(id);
  await expect(fromWindow(requestOf(chatId, id))).resolves.toBe('started');
  return id;
};

async function openChat(state: State): Promise<Chat> {
  const chatId = next('chat');
  const cutOff = `${chatId}-cut-off`;
  const tab: PersistedChatTab = {
    id: chatId,
    title: 'Chat',
    createdAt: AT,
    providerType: agent,
    executionHarness: agent,
    model: MODELS[agent],
    approvalMode: 'ask',
    deferredToolsAllowed: true,
    interruptedTurns: { [cutOff]: {} },
    messages: [
      {
        id: cutOff,
        role: 'user',
        timestamp: 1,
        userMessageSource: 'human',
        blocks: [{ type: 'text', text: 'An earlier question' }],
      },
    ],
  };
  await host.repository.transact(SCOPE, [{ type: 'tab.created', tab: tab }], {
    source: 'automation',
    chatIds: [chatId],
  });
  mockAgentProcess.mayStop = undefined;
  setProxy(false);
  const chat: Chat = { chatId, cutOff, others: [] };
  if (state === 'idle' || state === 'busy only once the send has begun')
    return chat;
  if (state === 'stopping')
    mockAgentProcess.mayStop = new Promise((resolve) => {
      letAgentStop = resolve;
    });
  const running = await keepBusy(chat);
  if (state === 'stopping') await pressStop(chatId, running);
  return {
    ...chat,
    running,
    ...(state === 'already queued' && { waiting: await waitBehind(chat) }),
  };
}

const rowIdOf = async (chatId: string, id: string): Promise<string> => {
  const row = (await chatOf(chatId)).waiting.find(
    ({ request }) => request.userMessageId === id,
  );
  if (!row) throw new Error(`${id} is not in the queue.`);
  return row.id;
};

const QUEUE_COMMANDS = {
  steer: {
    type: 'chat.steer_queued_message',
    done: 'steered',
    refused: 'steer refused: still queued',
  },
  interrupt: {
    type: 'chat.force_queued_message',
    done: 'started',
    refused: 'interrupt refused: still queued',
  },
} as const;

function commandFromWindow(
  request: ChatCommandRequest,
): Promise<ChatCommandResult> {
  const dispatcher = runtimeAccess.getDesktopCanopyRuntime();
  return request.command.type === 'chat.force_queued_message'
    ? dispatchTrustedChatQueueForce(request, {
        port: PORT,
        dispatcher,
        caller: WINDOW_CALLER,
      })
    : dispatchTrustedChatCommand(
        request,
        createChatCommandDispatchOptions(PORT, dispatcher, WINDOW_CALLER),
      );
}

async function pressOnQueued(
  asks: keyof typeof QUEUE_COMMANDS,
  chat: Chat,
): Promise<Message> {
  const { chatId } = chat;
  const { type, done, refused } = QUEUE_COMMANDS[asks];
  const id = chat.waiting ?? (await waitBehind(chat));
  const request: ChatCommandRequest = {
    schemaVersion: 1,
    commandId: next('command'),
    ...SCOPE,
    command: { type, chatId, queuedMessageId: await rowIdOf(chatId, id) },
  };
  return {
    chatId,
    text: textOf(id),
    press: async () => {
      try {
        const { outcome } = await commandFromWindow(request);
        return outcome === 'applied' || outcome === 'already_applied'
          ? done
          : refused;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('Steering is unavailable')
        )
          return refused;
        throw error;
      }
    },
  };
}

const busyOr = async (send: () => Promise<unknown>): Promise<Told> => {
  try {
    await send();
    return 'started';
  } catch (error) {
    if (
      (error instanceof Error && error.name === 'ChatTurnBusyError') ||
      refusalReason(error) === 'pinned_resume_queue_unserved'
    )
      return 'refused: the chat is busy';
    if (replayNotSentKind(error) === 'never_ran')
      return 'refused: that message never ran';
    throw error;
  }
};

const resumeOf = (
  { chatId, cutOff }: Chat,
  reason: AutoResumeReason,
): ChatSendMessageRequest => ({
  ...requestOf(chatId, next(reason.replaceAll('_', '-'))),
  initiationSource: 'automation',
  resumesInterruptedTurn: true,
  autoResume: {
    reason,
    resumesUserMessageId: cutOff,
    resendsUserMessage: false,
  },
});

const modesOf = async (
  chatId: string,
): Promise<Pick<PersistedChatTab, 'planMode' | 'approvalMode'>> => {
  const { tabsFile } = await host.repository.getState(SCOPE, {
    chatIds: [chatId],
  });
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  return { planMode: tab?.planMode, approvalMode: tab?.approvalMode };
};

const resumesAfter =
  (reason: AutoResumeReason) =>
  (chat: Chat): Message => {
    const request = resumeOf(chat, reason);
    return {
      chatId: chat.chatId,
      text: request.text,
      press: () =>
        busyOr(async () =>
          dispatchLocalWorktreeChatMessage(
            asOwnUsageResume(
              { ...request, ...(await modesOf(chat.chatId)) },
              mockAccount,
            ),
            undefined,
            false,
            undefined,
            'usage-resume',
          ),
        ),
    };
  };

const newTab = (
  chatId: string,
  banner: Record<string, unknown>,
): PersistedChatTab => ({
  id: chatId,
  title: 'New chat',
  createdAt: AT,
  providerType: 'claude',
  executionHarness: 'claude',
  model: MODEL,
  approvalMode: 'ask',
  deferredToolsAllowed: true,
  messages: [
    {
      id: `${chatId}-banner`,
      role: 'system',
      timestamp: 1,
      blocks: [{ timestamp: 1, ...banner } as never],
    },
  ],
});

const startsNewChat =
  (
    source: 'hook' | 'person',
    feature: string,
    banner: Record<string, unknown>,
  ) =>
  (): Message => {
    const id = next(source);
    const chat = {
      ...SCOPE,
      tab: newTab(`chat-of-${id}`, banner),
      userMessageId: id,
      text: textOf(id),
    };
    let sentBefore = false;
    return {
      chatId: chat.tab.id,
      text: chat.text,
      press: async () => {
        const { start } = await admitMainPromptChat(chat, {
          caller: mainPromptFeatureCaller(feature),
          getWindow: () => null,
          requiresWindow: false,
          activateTab: false,
          source,
        });
        const outcome = await start(sentBefore ? chat : undefined);
        sentBefore = true;
        expect(outcome).toBe('started');
        return 'started';
      },
    };
  };

const OTHER_AGENT = {
  kind: 'project',
  projectType: 'code',
  projectId: 'sender-project',
  taskId: 'sender-task',
  chatId: 'sender-chat',
} as const;

type SendCommand = Extract<
  ChatCommandRequest['command'],
  { type: 'chat.send_message' }
>;

const provenanceOf = (
  acceptedInputId: string,
  sender: NonNullable<SendCommand['agentSenderProvenance']>['sender'],
): SendCommand['agentSenderProvenance'] =>
  ({
    version: 1,
    capturedAt: AT,
    acceptedInputId,
    owner: PERSONAL,
    botModeOrigins: [],
    sender,
  }) as never;

function sentByCommand(
  chatId: string,
  id: string,
  sender: Partial<SendCommand>,
): Message {
  const request: ChatCommandRequest = {
    schemaVersion: 1,
    commandId: `send-${id}`,
    ...SCOPE,
    command: {
      type: 'chat.send_message',
      chatId,
      userMessageId: id,
      text: textOf(id),
      hiddenContext: { kind: 'agent-sender-context', text: 'Not typed here.' },
      ...sender,
    },
  };
  return {
    chatId,
    text: textOf(id),
    press: async () => {
      let told: Told | undefined;
      const { outcome, reason } = await sendAgentChatOnDaemonRows(request, {
        onAgentSendAccepted: ({ disposition }) => {
          told = disposition;
        },
      });
      expect({ outcome, reason }).toEqual({
        outcome: expect.stringMatching(/^(already_)?applied$/) as unknown,
        reason: undefined,
      });
      if (!told) throw new Error('The sender was told nothing.');
      return told;
    },
  };
}

function fromAgent({ chatId }: Chat): Message {
  const id = next('agent');
  return sentByCommand(chatId, id, {
    agentSent: {
      chatTitle: 'Sender',
      projectLabel: 'Project',
      sender: OTHER_AGENT,
    },
    agentSenderProvenance: provenanceOf(id, OTHER_AGENT),
  });
}

function fromWorkflow(chat: Chat): Message {
  const { chatId } = chat;
  const id = next('workflow');
  const schedule: ScheduledActivity = {
    version: 1,
    id: 'schedule-1',
    name: 'Morning report',
    enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action: {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId: 'workflow-1',
      pipelineSource: 'user',
      pipelineName: 'Morning report',
    },
    createdAt: AT,
    updatedAt: AT,
    failureCount: 0,
  };
  notePersonCreated(schedule, { personEditor: true });
  jest
    .spyOn(getAutomationsService(), 'allActivities')
    .mockResolvedValue([schedule]);
  jest
    .spyOn(senders, 'revalidateAgentSenderRequest')
    .mockImplementationOnce(async () => {
      await keepBusy(chat);
    });
  const sender = { kind: 'pipeline', automationId: schedule.id } as const;
  return sentByCommand(chatId, id, {
    agentSent: {
      chatTitle: schedule.name,
      projectLabel: 'Reports',
      sender,
    },
    agentSenderProvenance: provenanceOf(id, sender),
    automationDispatch: {
      version: 1,
      automationName: schedule.name,
      presentation: 'background',
      executionContext: 'personal',
    },
  });
}

async function steeredByAgent({
  chatId,
  waiting = '',
}: Chat): Promise<Message> {
  const address = { projectId, taskId: worktreeId, chatId };
  jest.spyOn(discovery, 'resolveAuthorizedChatTarget').mockResolvedValue({
    address,
    projectType: 'code',
    scope: { workspaceId: projectId, worktreeId, chatId },
    title: 'Chat',
    acceptsInput: true,
  } as never);
  jest
    .spyOn(senders, 'resolveAgentSenderIdentity')
    .mockResolvedValue(OTHER_AGENT);
  const queuedMessageId = await rowIdOf(chatId, waiting);
  const steerCommandId = next('command');
  return {
    chatId,
    text: textOf(waiting),
    press: async () => {
      try {
        const { disposition } = await dispatchAgentChatSteer(
          {
            type: 'projects.steer_queued_message',
            ...address,
            queuedMessageId,
          },
          {
            caller: {
              kind: 'project_root',
              source: { ...SCOPE, chatId: 'sender-chat' },
            },
            fixedIds: { steerCommandId },
          },
        );
        return disposition;
      } catch (error) {
        if (
          isAgentChatSendError(error) &&
          error.code === 'missing_capability' &&
          (error.message === STEER_REQUEUED_REASON ||
            error.message.includes('It stays queued.'))
        )
          return 'steer refused: still queued';
        throw error;
      }
    },
  };
}

const NEVER_ASKED = (): never => {
  throw new Error('The product has no way to ask for this.');
};

const SENDS: Readonly<
  Record<Sender, (chat: Chat, asks: Asks) => Message | Promise<Message>>
> = {
  person: (chat, asks) => {
    const { chatId, cutOff, running, waiting } = chat;
    if (asks === 'interrupt' || (asks === 'steer' && waiting))
      return pressOnQueued(asks, chat);
    const request: ChatSendMessageRequest = {
      ...requestOf(chatId, next('person')),
      ...(asks === 'steer' && {
        sendWhileRunning: 'steer',
        steerTurnId: running ?? cutOff,
      }),
    };
    return { chatId, text: request.text, press: () => fromWindow(request) };
  },
  hook: startsNewChat('hook', 'hook-chat', {
    type: 'hook_info',
    triggerName: 'pr_opened',
  }),
  new_chat: startsNewChat('person', 'rebase-conflict-chat', {
    type: 'rebase_resolution_info',
    kind: 'rebase_conflict',
    repoName: 'repo',
    branchName: 'main',
  }),
  merge_or_ci_chat: () => {
    const id = next('merge');
    const text = textOf(id);
    const tab = newTab(`chat-of-${id}`, {
      type: 'builtin_gh_chat_info',
      kind: 'merge_conflict',
      repoName: 'repo',
    });
    const place = { ...SCOPE, botModeOrigins: [] };
    const plan = {
      chatId: tab.id,
      userMessageId: id,
      tab,
      promptText: text,
    };
    return {
      chatId: tab.id,
      text,
      press: async () => {
        await launchBuiltinGhChatOnDaemon(
          {
            ...place,
            ...plan,
            turnSource: 'person',
            routeFacts: await builtinGhChatRouteFacts(place, plan),
          },
          {
            ...appSends(),
            caller: WINDOW_CALLER,
            create: (params, options) =>
              runtimeAccess
                .getDesktopCanopyRuntime()
                .instruction('core.chat.create', params, options),
            hasWindow: () => true,
            notifyTabStarted: () => undefined,
            notifyFailed: () => undefined,
            admitMainHosted: NEVER_ASKED,
            sendMainHosted: NEVER_ASKED,
          },
        );
        return 'started';
      },
    };
  },
  split_chat: ({ chatId }) => {
    const id = next('split');
    let pressed = false;
    return {
      chatId,
      text: textOf(id),
      press: async () => {
        if (pressed) return 'started';
        pressed = true;
        losesAnswerTo = chatId;
        let accepted = false;
        const { userMessageId: _id, ...request } = requestOf(chatId, id);
        void _id;
        await sendSplitThroughDaemon(
          { ...request, botModeOrigins: [] },
          {
            signal: undefined,
            onTurnAccepted: () => {
              accepted = true;
            },
          },
          ({ commandId }) =>
            Promise.resolve({ commandId, revision: 1, outcome: 'applied' }),
        );
        expect({ accepted, losesAnswerTo }).toEqual({
          accepted: true,
          losesAnswerTo: undefined,
        });
        return 'started';
      },
    };
  },
  schedule: (chat, asks) => {
    if (asks === 'start now') return fromWorkflow(chat);
    const { chatId } = chat;
    const id = next('schedule');
    return {
      chatId,
      text: textOf(id),
      press: async () => {
        const sent = await sendAutomationInCoreDaemon(
          {
            ...requestOf(chatId, id),
            initiationSource: 'automation',
            botModeOrigins: [],
            nativeAutomationRunInputId: id,
            nativeAutomationScheduleId: 'schedule-1',
            automationName: 'Morning report',
          },
          { executionContext: 'personal' },
          {
            pluginsInUse: undefined,
            changesChatSettings: false,
            authorStarterRecorded: true,
          },
        );
        expect(sent).toEqual({ chatId });
        return 'taken';
      },
    };
  },
  watcher: ({ chatId }) => {
    const deliveryId = next('watcher');
    return {
      chatId,
      text: textOf(deliveryId),
      press: async () => {
        const told = await deliverWatcherMessageToChat({
          ...SCOPE,
          chatId,
          watcherId: 'watcher',
          deliveryId,
          text: textOf(deliveryId),
          hiddenContextText: 'log lines',
          watcherFired: { kind: 'ci' },
          botModeOrigins: [],
        });
        if (told === 'already_delivered') return 'already there';
        expect(told).toBe('submitted');
        return 'taken';
      },
    };
  },
  agent_message: (chat, asks) =>
    asks === 'steer' ? steeredByAgent(chat) : fromAgent(chat),
  usage_resume: resumesAfter('usage_limit'),
  restart_resume: resumesAfter('app_shutdown'),
  sign_in_resume: resumesAfter('authentication'),
  tool_sign_in_resume: resumesAfter('auth_recovery'),
  stop_resume: NEVER_ASKED,
  pinned_resume: (chat) => {
    setProxy(true);
    const request = resumeOf(chat, 'usage_limit');
    return {
      chatId: chat.chatId,
      text: request.text,
      press: () =>
        busyOr(() =>
          withPinnedUsageResumeSend(request, () =>
            dispatchLocalWorktreeChatMessage(
              request,
              undefined,
              false,
              true,
              'usage-resume',
              undefined,
              PROXY,
            ),
          ),
        ),
    };
  },
  automatic_retry: ({ chatId }) => {
    const id = next('retry');
    return {
      chatId,
      text: textOf(id),
      press: () => {
        const request = asOwnRetry(
          {
            ...requestOf(chatId, id),
            initiationSource: 'automation',
            botModeOrigins: [],
          },
          mockAccount,
        );
        return busyOr(() =>
          withRetrySend(
            request,
            () => true,
            () =>
              dispatchLocalWorktreeChatMessage(request, undefined, false, true),
          ),
        );
      },
    };
  },
};

const STARTS_FIRST_TURN: readonly Row[] = [
  { state: 'idle', asks: 'queue', told: 'started' },
];

const STARTS_NOW_OR_NEVER: readonly Row[] = [
  { state: 'idle', asks: 'start now', told: 'started' },
  ...(['running', 'already queued', 'stopping'] as const).map((state): Row => ({
    state,
    asks: 'start now',
    told: 'refused: the chat is busy',
  })),
];

const ROWS: Readonly<Record<Sender, readonly Row[]>> = {
  person: [
    {
      state: 'idle',
      asks: 'queue',
      told: 'started',
      again: 'already there',
    },
    ...(['running', 'already queued', 'stopping'] as const).map(
      (state): Row => ({
        state,
        asks: 'queue',
        told: 'queued',
        again: 'already there',
      }),
    ),
    { state: 'idle', asks: 'steer', told: 'started', again: 'already there' },
    { state: 'running', asks: 'steer', told: 'queued', again: 'already there' },
    {
      state: 'already queued',
      asks: 'steer',
      told: 'steer refused: still queued',
    },
    {
      state: 'stopping',
      asks: 'steer',
      told: 'queued',
      again: 'already there',
    },
    { state: 'running', asks: 'interrupt', told: 'started' },
    { state: 'already queued', asks: 'interrupt', told: 'started' },
    {
      state: 'stopping',
      asks: 'interrupt',
      told: 'interrupt refused: still queued',
    },
  ],
  hook: STARTS_FIRST_TURN,
  new_chat: STARTS_FIRST_TURN,
  merge_or_ci_chat: STARTS_FIRST_TURN,
  split_chat: STARTS_FIRST_TURN,
  schedule: [
    ...(['idle', 'running', 'already queued', 'stopping'] as const).map(
      (state): Row => ({ state, asks: 'queue', told: 'taken' }),
    ),
    {
      state: 'busy only once the send has begun',
      asks: 'start now',
      told: 'queued',
    },
  ],
  watcher: (['idle', 'running', 'already queued', 'stopping'] as const).map(
    (state): Row => ({
      state,
      asks: 'queue',
      told: 'taken',
      again: state === 'idle' ? ['already there', 'taken'] : 'already there',
    }),
  ),
  agent_message: [
    { state: 'idle', asks: 'queue', told: 'started' },
    {
      state: 'already queued',
      asks: 'steer',
      told: 'steer refused: still queued',
    },
  ],
  usage_resume: STARTS_NOW_OR_NEVER,
  restart_resume: STARTS_NOW_OR_NEVER,
  sign_in_resume: STARTS_NOW_OR_NEVER,
  tool_sign_in_resume: STARTS_NOW_OR_NEVER,
  pinned_resume: STARTS_NOW_OR_NEVER.map((row) =>
    row.told === 'started'
      ? row
      : { ...row, again: 'refused: that message never ran' },
  ),
  automatic_retry: STARTS_NOW_OR_NEVER,
  stop_resume: [],
};

const OPEN: ReadonlySet<string> = new Set([
  'admitted',
  'parked',
  'claimed',
  'accepted',
]);

async function readLaunches(): Promise<ChatTurnLaunchAttemptsView> {
  const saved = await host.repository.getTurnLaunchAttempts(SCOPE);
  if (!readChatTurnLaunchAttemptLedger(saved))
    throw new Error('The launch records could not be read.');
  return new ChatTurnLaunchAttemptsView(saved, 0);
}

const launchesIn = (
  view: ChatTurnLaunchAttemptsView,
  chatId: string,
): readonly ChatTurnLaunchAttemptRecord[] =>
  view.toLedger().records.filter((each) => each.chatId === chatId);

async function openLaunchesIn(
  chatId: string,
): Promise<readonly ChatTurnLaunchAttemptRecord[]> {
  const { wentOnAs } = mockLaunches;
  if (!wentOnAs) throw new Error('No launches to read.');
  const view = await readLaunches();
  return launchesIn(view, chatId).filter(
    (each) =>
      OPEN.has(each.state) &&
      !(each.state === 'parked' && wentOnAs(view, each)),
  );
}

async function letEveryTurnEnd(chatId: string): Promise<void> {
  letAgentStop();
  setProxy(false);
  const left = async (): Promise<string[]> => {
    const { waiting } = await chatOf(chatId);
    return [
      ...waiting.map(({ request }) => `${request.userMessageId} is queued`),
      ...(await openLaunchesIn(chatId)).map(
        ({ messageId, state }) => `${messageId} is ${state}`,
      ),
    ];
  };
  await until(async () => {
    for (const [{ scope, turnId }] of host.binds)
      if (scope.chatId === chatId) host.finish(turnId);
    return (await left()).length === 0;
  });
  const stuck = await left();
  if (stuck.length === 0) return;
  const answers = mockLaunches.ends
    .filter((each) => each.chatId === chatId)
    .map(({ answer }) => answer);
  throw new Error(
    `Every turn has ended, but ${stuck.join(' and ')}. Saving the ends answered: ${answers.join(', ') || 'nothing'}. Launch records: ${JSON.stringify(launchesIn(await readLaunches(), chatId))}`,
  );
}

async function expectEnd(
  message: Message,
  chat: Chat,
  expected: Saved,
): Promise<void> {
  const saved = await savedOf(message, chat);
  if (JSON.stringify(saved) === JSON.stringify(expected)) return;
  const launches = launchesIn(await readLaunches(), message.chatId);
  throw new Error(
    `At the end "${message.text}" should be ${JSON.stringify(expected)}, but is ${JSON.stringify(saved)}. Launch records: ${JSON.stringify(launches)}`,
  );
}

async function expectTruth(
  message: Message,
  chat: Chat,
  told: Told,
  row: Pick<Row, 'state' | 'asks'>,
): Promise<void> {
  const meant = meantBy(told, row);
  const fits = (saved: Saved): boolean =>
    meant.some((each) => JSON.stringify(each) === JSON.stringify(saved));
  await until(async () => fits(await savedOf(message, chat)), 500);
  const saved = await savedOf(message, chat);
  expect({ told, saved, true: fits(saved) }).toEqual({
    told,
    saved: expect.anything() as unknown,
    true: true,
  });
}

const LOOKS = 20;

async function expectStillWaits(message: Message, chat: Chat): Promise<void> {
  for (let look = 0; look < LOOKS; look += 1) {
    await pause(10);
    expect(await savedOf(message, chat)).toEqual(WAITS);
  }
}

describe('whoever sends a message to a chat is told what became of it', () => {
  let close: () => void = () => undefined;
  let closed: Promise<void> = Promise.resolve();

  beforeEach(() => {
    agent = 'claude';
    asItIsSent = undefined;
  });

  beforeAll(async () => {
    registerWorkspaceTypes(new Map([[projectId, 'single-repo']]));
    SPLIT_RETRY_WAIT.ms = 1;
    await new Promise<void>((ready, failed) => {
      closed = withHostSendHarness(
        async (opened) => {
          host = opened;
          fakeAccountAndMachine();
          connectApp();
          ready();
          await new Promise<void>((resolve) => {
            close = resolve;
          });
        },
        {
          mainHosted: true,
          stoppable: true,
          providerType: 'claude',
          payer,
        },
      );
      closed.catch(failed);
    });
  }, 180_000);

  afterAll(async () => {
    letAgentStop();
    close();
    await closed;
    serveAgentSends(undefined);
    setDaemonHostChatSend(undefined);
    setDaemonAutomationRunSend(undefined);
    resetAgentChatHostedSendsForTests();
    resetUnconfirmedAgentSendsForTests();
    resetWorkspaceRegistry();
    jest.restoreAllMocks();
  }, 60_000);

  it.each(
    Object.entries(ROWS).flatMap(([sender, rows]) =>
      rows.map((row) => ({ sender: sender as Sender, ...row })),
    ),
  )(
    '$sender, asking to $asks in a chat that is $state, is told "$told", and a repeat changes nothing',
    async ({ sender, state, asks, told, again = told }) => {
      const chat = await openChat(state);
      const message = await SENDS[sender](chat, asks);
      await expect(message.press()).resolves.toBe(told);
      await expectTruth(message, chat, told, { state, asks });

      const repeat = await message.press();
      expect([again].flat()).toContain(repeat);
      await expectTruth(message, chat, repeat, { state, asks });
      if (meantBy(repeat, { state, asks }).every((each) => each === WAITS))
        await expectStillWaits(message, chat);

      await letEveryTurnEnd(message.chatId);
      await expectEnd(
        message,
        chat,
        told.startsWith('refused') ? NOWHERE : STARTED,
      );
      if (Array.isArray(again))
        expect({
          messages: (await chatOf(chat.chatId)).messages
            .filter(({ role }) => role === 'user')
            .map(({ id }) => id),
          turns: host.binds.filter(
            ([{ scope }]) => scope.chatId === chat.chatId,
          ).length,
        }).toEqual({
          messages: [chat.cutOff, expect.any(String)],
          turns: 1,
        });
    },
    30_000,
  );

  const PLANS = [
    { state: 'idle', approvalMode: 'ask', plan: [true], when: 'is on' },
    { state: 'idle', approvalMode: 'full-access', plan: [true], when: 'is on' },
    {
      state: 'idle',
      approvalMode: 'ask',
      plan: [false, true],
      when: 'was turned on just before',
    },
    {
      state: 'idle',
      approvalMode: 'full-access',
      plan: [true, false],
      when: 'was turned off just before',
    },
    {
      state: 'running',
      approvalMode: 'full-access',
      plan: [true],
      when: 'is on',
    },
    {
      state: 'running',
      approvalMode: 'ask',
      plan: [false],
      waiting: true,
      when: 'is turned on while it waits',
    },
    {
      state: 'running',
      approvalMode: 'ask',
      plan: [true],
      waiting: false,
      when: 'is turned off while it waits',
    },
    {
      state: 'idle',
      approvalMode: 'ask',
      plan: [false],
      sending: true,
      when: 'is turned on as it is sent',
    },
  ] as const;
  const mayBe = {
    watcher: PLANS.filter((row) => !('sending' in row)),
    agent_message: PLANS.filter(({ state }) => state === 'idle').filter(
      (row) => !('sending' in row),
    ),
    usage_resume: PLANS.filter(({ state }) => state === 'idle'),
    restart_resume: PLANS.filter(({ state }) => state === 'idle'),
    sign_in_resume: PLANS.slice(0, 1),
    tool_sign_in_resume: PLANS.slice(0, 1),
    pinned_resume: PLANS.slice(0, 1),
  } as const;

  it.each(
    Object.entries(mayBe).flatMap(([sender, plans]) =>
      (['claude', 'codex'] as const)
        .filter(
          (on) =>
            on === 'claude' ||
            ![
              'sign_in_resume',
              'tool_sign_in_resume',
              'pinned_resume',
            ].includes(sender),
        )
        .flatMap((on) =>
          plans.map((row) => ({ ...row, on, sender: sender as Sender })),
        ),
    ),
  )(
    '$sender on $on, in a chat that is $state, with $approvalMode, runs once and in the mode the chat has then, when Plan mode $when',
    async (row) => {
      const { state, approvalMode, plan, sender } = row;
      agent = row.on;
      const chat = await openChat(state);
      const { chatId } = chat;
      const setPlan = (planMode: boolean): Promise<unknown> =>
        host.repository.transact(
          SCOPE,
          [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: { planMode, approvalMode },
            },
          ],
          { source: 'automation', chatIds: [chatId] },
        );
      for (const on of plan) await setPlan(on);
      const committed = [
        jest.spyOn(authority, 'resolveCommittedChatApprovalMode'),
        jest.spyOn(approvals, 'resolvePersistedApprovalMode'),
        jest.spyOn(approvalSources, 'resolvePersistedApprovalMode'),
      ];
      for (const mode of committed) mode.mockResolvedValue(approvalMode);
      const asks = sender.endsWith('resume') ? 'start now' : 'queue';
      const told = sender === 'watcher' ? 'taken' : 'started';
      const message = await SENDS[sender](chat, asks);
      if ('sending' in row)
        asItIsSent = (): Promise<unknown> => setPlan(row.sending === true);
      await expect(message.press()).resolves.toBe(told);
      if ('waiting' in row) {
        await expect(savedOf(message, chat)).resolves.toEqual(WAITS);
        await setPlan(row.waiting === true);
      }
      await expectTruth(message, chat, told, { state, asks });
      await letEveryTurnEnd(chatId);
      await expectEnd(message, chat, STARTED);
      await message.press();
      agent = 'claude';
      await letEveryTurnEnd(chatId);
      await expectEnd(message, chat, STARTED);
      for (const mode of committed) mode.mockResolvedValue('ask');

      const planMode =
        'waiting' in row
          ? row.waiting
          : 'sending' in row
            ? row.sending
            : plan.at(-1);
      const { tabsFile } = await host.repository.getState(SCOPE, {
        chatIds: [chatId],
      });
      expect(tabsFile.tabs.find(({ id }) => id === chatId)).toMatchObject({
        planMode,
        approvalMode,
      });
      expect(
        host.binds.flatMap(([{ scope, turnId, launch }]) =>
          scope.chatId === chatId && !chat.others.includes(turnId)
            ? [{ plan: launch?.mode.planMode, asks: launch?.approval.mode }]
            : [],
        ),
      ).toEqual([{ plan: planMode, asks: approvalMode }]);
    },
    30_000,
  );

  it.each(
    (
      ['watcher', 'agent_message', 'usage_resume', 'restart_resume'] as const
    ).flatMap((sender) =>
      (
        [
          'before it was sent',
          'while its turn runs',
          'after its turn ended',
        ] as const
      ).map((quits) => ({ sender, quits })),
    ),
  )(
    '$sender runs once, in Plan mode, when the app and core-daemon stop $quits and start again',
    async ({ sender, quits }) => {
      const chat = await openChat('idle');
      const { chatId } = chat;
      await host.repository.transact(
        SCOPE,
        [
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: { planMode: true },
          },
        ],
        { source: 'automation', chatIds: [chatId] },
      );
      const turns = (): unknown[] =>
        host.binds.flatMap(([{ scope, launch }]) =>
          scope.chatId === chatId ? [launch?.mode.planMode] : [],
        );
      const message = await SENDS[sender](
        chat,
        sender.endsWith('resume') ? 'start now' : 'queue',
      );
      if (quits !== 'before it was sent') {
        await message.press();
        await until(() => turns().length > 0);
      }
      if (quits === 'after its turn ended') await letEveryTurnEnd(chatId);

      resetMainHostedTurnsForTests();
      resetAgentChatHostedSendsForTests();
      resetUnconfirmedAgentSendsForTests();
      await host.restart();
      await message.press();
      await until(() => turns().length > 0);
      await pause(LOOKS * 10);
      expect(turns()).toEqual([true]);
      await expectEnd(message, chat, STARTED);
    },
    30_000,
  );
});
