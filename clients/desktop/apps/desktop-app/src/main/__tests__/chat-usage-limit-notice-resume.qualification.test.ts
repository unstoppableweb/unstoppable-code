import type * as UsageLockRoute from '../agents/daemon-usage-lock-route';
import * as usageAuthority from './helpers/provider-usage-authority';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ElectronDaemonPreferenceSessions } from '../canopy-runtime/electron-daemon-access';
import type {
  AutomationCreateRequest,
  ChatSendMessageRequest,
  ChatTabsFile,
  PersistedChatTab,
  ProviderRateLimitSnapshot,
  ProviderUsageSummary,
  ResumeUsageLimitedChatsRequest,
  ScheduledActivity,
  ScheduledActivityRun,
  UsageLimitedChatEntry,
  UsageLimitedChatTarget,
  UsageLimitResumeInterruption,
} from '@canopy/desktop-shared/types';
import type { ReactElement, ReactNode, RefObject } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import {
  botIdForProjectId,
  CODE_REVIEW_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { RETIRED_CODE_REVIEW_CHAT_MESSAGE } from '@canopy/protocol/retired-chat-scopes';
import { parseClaudeUsageDetails } from '@canopy/desktop-shared/lib/provider-usage-parsers';
import { USAGE_LIMIT_RESUME_CONTINUE_PROMPT } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import {
  USAGE_RESUME_FRESHNESS_MS,
  USAGE_RESUME_REFUSAL_MESSAGES,
  USAGE_RESUME_UNCHECKABLE,
} from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import {
  USAGE_RESUME_INELIGIBLE,
  type UsageResumeCheck,
  type UsageResumeQualification,
} from '../automations/usage-limit-resume-gate';
import type * as ResumeModule from '../ipc/usage-limited-chats';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';
import { usageLimitDaemon } from './helpers/usage-limit-daemon';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import type * as AutomationsModule from '../automations/service';
import type * as PathsModule from '../lib/paths';
import type * as RunArchiveModule from '@canopy/core-runtime/node/automation/run-archive';
import type * as LockModuleNamespace from '../agents/provider-usage-lock';
import type * as GateModule from '../automations/usage-limit-resume-gate';
import type {
  NativeUsageReader,
  UsageLockProbeResult,
} from '../agents/provider-usage-lock';
import type * as LatchModuleNamespace from '../agents/ai-credits-quota-state';
import type * as NativeAccountModuleNamespace from '../agents/native-account-change';
import type { ConfirmedProviderAuthEvent } from '../auth/provider-auth-state';
import type * as PipelineQuotaLatchModuleNamespace from '../pipelines/pipeline-quota-latch';
import type * as ConfigPathsModuleNamespace from '../pipelines/config-paths';
import type * as ClaudeLimitLoginModuleNamespace from '../agents/claude-limit-login';
import type { BotRunUsageResumeDeps } from '../pipelines/bot-run-usage-resume';
import type {
  ExecutionState,
  PipelineStatusReason,
} from '@canopy/execution-engine/types/pipeline';
import type * as MemorySessionModule from '../bots/memory-session';
import type * as BannerStoreModule from '../../renderer/src/stores/aiCreditsBannerStore';
import type * as TabUtilsModule from '../../renderer/src/stores/chat/tab-utils';
import type {
  ChatTab,
  QueuedChatMessage,
} from '../../renderer/src/stores/chat/types';
import type * as PlanModule from '../../renderer/src/lib/usageLimitResumePlan';
import {
  isSameUsageLimitClickDecision,
  keepsShownUsageLimitInterruption,
  planUsageLimitResume,
  usageLimitNoticeResume,
  usageLimitResumeClickReply,
  usageLimitResumeQueuesBehindTurn,
  usageLimitResumeReadReply,
  usageLimitResumeScheduleRequest,
  type UsageLimitClickDecision,
  type UsageLimitNoticeIdentity,
  type UsageLimitNoticeOffer,
  type UsageLimitResumeClickReply,
  type UsageLimitResumePlan,
  useUsageLimitClickMount,
} from '../../renderer/src/lib/usageLimitResumePlan';
import {
  SIGN_IN_HOLD_MESSAGE,
  SIGN_IN_HOLD_STALL,
  useSignInQueueHold,
} from '../../renderer/src/hooks/useSignInQueueHold';
import {
  sessionResumeReadiness,
  type SessionResumeReadiness,
} from '../../renderer/src/lib/usage-limit/resume-availability';
import {
  createQueueHarness,
  queuedRequest,
  type QueueHarness,
} from '../services/__tests__/helpers/queue-harness';
import type * as QueueModule from '../services/chat-queue-service';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import {
  findPendingUsageLimitResume,
  isUsageLimitResumeCheck,
} from '../../renderer/src/lib/scheduledUsageLimitResume';
import type * as AutomationDaemon from './helpers/automation-daemon';
import type * as StoreRoute from '../lib/daemon-automation-store-route';

const emptyModule = (): object => ({});

function forgetDoMock(path: string): void {
  jest.doMock(path, emptyModule);
  jest.dontMock(path);
}

const mockBots: { experimentOn: boolean; records: Record<string, unknown>[] } =
  { experimentOn: true, records: [] };
const mockTaskProjects: { items: { id: string; type: string }[] | null } = {
  items: null,
};
jest.mock('../agents/daemon-usage-lock-route', () =>
  jest
    .requireActual<typeof usageAuthority>('./helpers/provider-usage-authority')
    .usageLockTransport(),
);

jest.mock('../project-discovery/sources', () =>
  mockPartially('../project-discovery/sources', {
    readProjectInventory: (): Promise<unknown> =>
      mockTaskProjects.items
        ? Promise.resolve({
            items: mockTaskProjects.items,
            authority: 'authoritative',
            indexAuthority: 'authoritative',
            ownerMalformed: false,
          })
        : jest
            .requireActual<{
              readProjectInventory: () => Promise<unknown>;
            }>('../project-discovery/sources')
            .readProjectInventory(),
  }),
);
jest.mock('../lib/daemon-automation-store-route', () =>
  jest.requireActual<typeof AutomationDaemon>('./helpers/automation-daemon'),
);
jest.mock('../lib/daemon-automation-run-route', () =>
  jest.requireActual<typeof AutomationDaemon>('./helpers/automation-daemon'),
);

jest.mock('../bots/gate', () => ({
  isBotsExperimentEnabled: (): boolean => mockBots.experimentOn,
}));
const mockHosted: { orgProjects: boolean | undefined } = {
  orgProjects: undefined,
};
jest.mock('../local-only/hosted-features', () =>
  mockPartially('../local-only/hosted-features', {
    organizationProjectsAvailable: (): boolean =>
      mockHosted.orgProjects ??
      jest
        .requireActual<{
          organizationProjectsAvailable: () => boolean;
        }>('../local-only/hosted-features')
        .organizationProjectsAvailable(),
  }),
);
jest.mock('../bots/store-runtime', () => ({
  getBotRegistryStore: (): unknown => ({
    load: (): Promise<void> => Promise.resolve(),
    loadForRead: (): Promise<void> => Promise.resolve(),
    snapshot: (): readonly unknown[] => mockBots.records,
  }),
}));

const mockChat: {
  tab: PersistedChatTab | undefined;
  sent: { target: UsageLimitedChatTarget; userMessageId: string }[];
  usageClear: boolean;
  usageReads: number;
  composerSends: { request: ChatSendMessageRequest }[];
  personMarked: string[];
  bannerClears: number;
  acceptedMutations: string[];
  onRecover: (() => void) | undefined;
  duringUsageRead: (() => Promise<void>) | undefined;
  duringTabPageRead: (() => Promise<void>) | undefined;
  afterSend: ((request: ChatSendMessageRequest) => Promise<void>) | undefined;
  terminalTurns: Set<string>;
  activeSessions: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    turnActive: boolean;
  }[];
  worktreeSessions: readonly object[] | undefined;
} = {
  tab: undefined,
  sent: [],
  usageClear: true,
  usageReads: 0,
  composerSends: [],
  personMarked: [],
  bannerClears: 0,
  acceptedMutations: [],
  onRecover: undefined,
  duringUsageRead: undefined,
  duringTabPageRead: undefined,
  afterSend: undefined,
  terminalTurns: new Set(),
  activeSessions: [],
  worktreeSessions: undefined,
};
const mockQueue: {
  harness: QueueHarness | undefined;
  busyError: unknown;
} = { harness: undefined, busyError: undefined };

function mockPartially(
  path: string,
  overrides: Record<string, unknown>,
): object {
  return new Proxy(overrides, {
    get: (target, property): unknown =>
      typeof property === 'string' && property in target
        ? target[property]
        : jest.requireActual<Record<string | symbol, unknown>>(path)[property],
    has: (target, property): boolean =>
      property in target ||
      property in jest.requireActual<Record<string | symbol, unknown>>(path),
  });
}

jest.mock('../services/attention-tracker', () => ({
  getAttentionTracker: (): { mark: () => void; clear: () => void } => ({
    mark: (): void => undefined,
    clear: (): void => undefined,
  }),
}));

jest.mock('../lib/chat-tabs-reader', () =>
  mockPartially('../lib/chat-tabs-reader', {
    readChatTabsFile: async (
      _projectId: string,
      _worktreeId: string,
      options?: { pageOnly?: boolean },
    ): Promise<ChatTabsFile> => {
      const file: ChatTabsFile = {
        version: 1,
        tabs: mockChat.tab ? [mockChat.tab] : [],
        activeTabId: mockChat.tab?.id ?? '',
      };
      const during = options?.pageOnly ? mockChat.duringTabPageRead : undefined;
      if (during) {
        mockChat.duringTabPageRead = undefined;
        await during();
      }
      return file;
    },
  }),
);

jest.mock('../canopy-runtime/electron-daemon-access', () =>
  mockPartially('../canopy-runtime/electron-daemon-access', {
    getElectronDaemonPreferenceSessions:
      (): ElectronDaemonPreferenceSessions => ({
        client: () => null,
        ownerClient: (): Promise<never> =>
          Promise.reject(
            new Error('No preference daemon in this simulated process.'),
          ),
        isAnotherBuild: () => false,
        attempted: Promise.resolve(),
        onReached: () => (): void => undefined,
      }),
  }),
);

jest.mock('../lib/daemon-automation-run-route', () => {
  const { readAutomationRunArchivePage } = jest.requireActual<
    typeof RunArchiveModule
  >('@canopy/core-runtime/node/automation/run-archive');
  const { getDataDir } = jest.requireActual<typeof PathsModule>('../lib/paths');
  return mockPartially('../lib/daemon-automation-run-route', {
    listAutomationRunsInDaemon: (
      params: Parameters<typeof readAutomationRunArchivePage>[1],
    ): ReturnType<typeof readAutomationRunArchivePage> =>
      readAutomationRunArchivePage(getDataDir(), params),
  });
});

jest.mock('../observability/ingest', () =>
  mockPartially('../observability/ingest', {
    getExecutionObservabilityIngest: (): object =>
      new Proxy({}, { get: (): (() => void) => (): void => undefined }),
  }),
);

jest.mock('../lib/chat-usage-limit-cleanup', () => ({
  capturePersistedUsageLimitBannerSnapshot: (): object => ({}),
  clearPersistedUsageLimitBanner: (): Promise<void> => {
    mockChat.bannerClears += 1;
    return Promise.resolve();
  },
}));

jest.mock('../automations/usage-limit-resume-gate', () =>
  mockPartially('../automations/usage-limit-resume-gate', {
    usageStillClear: async (): Promise<boolean> => {
      mockChat.usageReads += 1;
      await mockChat.duringUsageRead?.();
      return mockChat.usageClear;
    },
    qualifyUsageResumeChecks: (
      checks: UsageResumeCheck[],
    ): Promise<UsageResumeQualification[]> =>
      Promise.resolve(
        checks.map((check) => ({
          check,
          entry: undefined,
          checkedRegistry: false,
          decision: { kind: 'dispatch' },
        })),
      ),
  }),
);

jest.mock('@canopy/core-runtime/node/agent/session', () =>
  mockPartially('@canopy/core-runtime/node/agent/session', {
    getAllActiveSessionInfos: (): readonly object[] => mockChat.activeSessions,
    getActiveSessionInfos: (...args: unknown[]): readonly object[] =>
      mockChat.worktreeSessions ??
      jest
        .requireActual<{
          getActiveSessionInfos: (...a: unknown[]) => readonly object[];
        }>('@canopy/core-runtime/node/agent/session')
        .getActiveSessionInfos(...args),
  }),
);

jest.mock('../bots/memory-session', () =>
  mockPartially('../bots/memory-session', {
    markLocalPersonBotMessage: (options: {
      projectId: string;
      chatId: string;
      userMessageId: string;
    }): void => {
      mockChat.personMarked.push(options.userMessageId);
      jest
        .requireActual<typeof MemorySessionModule>('../bots/memory-session')
        .markLocalPersonBotMessage(options);
    },
  }),
);

jest.mock('../services/chat-state-service', () =>
  mockPartially('../services/chat-state-service', {
    getChatStateService: (): object => ({
      hasMutation: (_scope: unknown, mutationId: string): Promise<boolean> =>
        Promise.resolve(mockChat.acceptedMutations.includes(mutationId)),
      recoverHostRuntime: (): Promise<object> => {
        mockChat.onRecover?.();
        mockChat.onRecover = undefined;
        return Promise.resolve({ tabs: [] });
      },
    }),
  }),
);

jest.mock('../services/chat-queue-service', () =>
  mockPartially('../services/chat-queue-service', {
    getChatQueueService: (): unknown => {
      if (!mockQueue.harness) throw new Error('No chat queue.');
      return mockQueue.harness.service;
    },
    get ChatTurnBusyError(): unknown {
      return mockQueue.busyError;
    },
  }),
);

jest.mock('../services/chat-service', () =>
  mockPartially('../services/chat-service', {
    buildExistingTabDispatchOptions: (): Promise<object> =>
      Promise.resolve({
        ...(mockChat.tab?.interfaceMode
          ? { interfaceMode: mockChat.tab.interfaceMode }
          : {}),
        ...(mockChat.tab?.executionHarness
          ? { executionHarness: mockChat.tab.executionHarness }
          : {}),
      }),
    dispatchLocalWorktreeChatMessage: async (
      request: ChatSendMessageRequest,
      _canCommit?: unknown,
      _remoteSend?: boolean,
      startNowOnly?: true,
    ): Promise<void> => {
      mockChat.composerSends.push({ request });
      if (!mockQueue.harness) throw new Error('No chat queue.');
      await mockQueue.harness.service.submit(
        request,
        'desktop',
        undefined,
        startNowOnly ? { startNowOnly } : undefined,
      );
      await mockChat.afterSend?.(request);
    },
    sendWorktreeChatMessage: (request: {
      projectId: string;
      worktreeId: string;
      chatId: string;
      userMessageId: string;
    }): Promise<{ ok: true; chatId: string }> => {
      mockChat.sent.push({
        target: {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        },
        userMessageId: request.userMessageId,
      });
      return Promise.resolve({ ok: true, chatId: request.chatId });
    },
  }),
);

jest.mock('../lib/terminal-driven-chat', () =>
  mockPartially('../lib/terminal-driven-chat', {
    claudeTerminalTurnStates: (): Promise<
      (chat: { chatId: string }) => 'running' | undefined
    > =>
      Promise.resolve((chat) =>
        mockChat.terminalTurns.has(chat.chatId) ? 'running' : undefined,
      ),
  }),
);

jest.setTimeout(60_000);
mockQueue.busyError = jest.requireActual<typeof QueueModule>(
  '../services/chat-queue-service',
).ChatTurnBusyError;

const ORCHESTRATOR = {
  projectId: 'app-advisor',
  worktreeId: 'orchestrator-task',
  chatId: 'orchestrator-chat',
};
const BOT = {
  projectId: 'bot--0123456789abcdefghjkmnpqrs',
  worktreeId: 'bot-task',
  chatId: 'bot-chat',
};
const LEGACY_ORCHESTRATOR = {
  projectId: 'app-advisor',
  worktreeId: 'global',
  chatId: 'legacy-chat',
};
const WATCHER_TURN = 'watcher-1f2e3d';
const LOCAL_WINDOW = { remote: false } as const;
const PAIRED_CONTROLLER = { remote: true } as const;
const ACCOUNT = 'person@example.test';
const RESETS_AT = Date.UTC(2026, 10, 30, 15, 0, 0);

let root: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;
const servicesToStop: Array<{ stop(): void }> = [];
const AUTOMATION_DAEMON_CALLS = Symbol.for(
  'canopy.test.automation-daemon.calls',
);
const QUIET_BUDGET_MS = 15_000;
const QUIET_WINDOW_MS = 100;
const realSetTimeout = globalThis.setTimeout;
const realNow = Date.now.bind(Date);

function settlementsOf(service: object): {
  queued: Map<unknown, unknown>;
  running: Iterable<unknown>;
} {
  const queued: unknown = Reflect.get(service, 'settlementRetries');
  const running: unknown = Reflect.get(service, 'settlementRetrying');
  if (!(queued instanceof Map) || !(running instanceof Map))
    throw new Error(
      'CAN-8505: AutomationsService no longer keeps its owed settlements in ' +
        'settlementRetries/settlementRetrying Maps; update this teardown.',
    );
  return { queued, running: running.keys() };
}

function liveRunsOf(service: object): () => readonly string[] {
  return () =>
    (Reflect.get(service, 'liveRunIds') as () => string[]).call(service);
}

function automationWorkPending(services: object[]): string[] {
  const calls = Reflect.get(globalThis, AUTOMATION_DAEMON_CALLS) as
    | { running: Map<Promise<unknown>, string> }
    | undefined;
  const pending = [...(calls?.running.values() ?? [])].map(
    (operation) => `store call ${operation}`,
  );
  for (const service of services) {
    const { queued, running } = settlementsOf(service);
    for (const key of queued.keys())
      pending.push(`owed settlement ${String(key)}`);
    for (const key of running)
      pending.push(`retrying settlement ${String(key)}`);
  }
  return pending;
}

function disposeSchedulers(services: Array<{ stop(): void }>): void {
  for (const service of services) {
    service.stop();
    settlementsOf(service).queued.clear();
  }
}

async function automationStoreQuiet(
  services: Array<{ stop(): void }>,
): Promise<string[]> {
  const calls = Reflect.get(globalThis, AUTOMATION_DAEMON_CALLS) as
    | { running: Map<Promise<unknown>, string>; started: number }
    | undefined;
  const deadline = realNow() + QUIET_BUDGET_MS;
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => realSetTimeout(resolve, Math.max(0, ms)));
  for (;;) {
    disposeSchedulers(services);
    let pending = automationWorkPending(services);
    if (pending.length === 0) {
      const started = calls?.started ?? 0;
      await sleep(QUIET_WINDOW_MS);
      disposeSchedulers(services);
      pending = automationWorkPending(services);
      const startedMeanwhile = (calls?.started ?? 0) - started;
      if (pending.length === 0 && startedMeanwhile === 0) return [];
      if (pending.length === 0)
        pending = [
          `${startedMeanwhile} store call(s) started within the quiet window`,
        ];
    } else {
      const inFlight = calls ? [...calls.running.keys()] : [];
      const windowEnd = sleep(Math.min(QUIET_WINDOW_MS, deadline - realNow()));
      await (inFlight.length > 0
        ? Promise.race([Promise.all(inFlight), windowEnd])
        : windowEnd);
    }
    if (realNow() >= deadline) return pending;
  }
}

let processOpened = false;
let storeCallsBeforeCase = 0;

function storeCallsStarted(): number {
  const calls = Reflect.get(globalThis, AUTOMATION_DAEMON_CALLS) as
    | { started: number }
    | undefined;
  return calls?.started ?? 0;
}

function caseUsedAutomationStore(services: object[]): boolean {
  return (
    processOpened ||
    services.length > 0 ||
    storeCallsStarted() !== storeCallsBeforeCase ||
    automationWorkPending(services).length > 0
  );
}

async function writeBotSettings(text: string | null): Promise<void> {
  const file = join(root, 'app-workspaces', BOT.projectId, 'settings.json');
  if (text === null) return rm(file, { force: true });
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

function dateThatNeverStepsBack(WallDate: DateConstructor): DateConstructor {
  const startedAt = WallDate.now() - performance.now();
  const now = (): number => Math.floor(startedAt + performance.now());
  return new Proxy(WallDate, {
    construct: (target, args, newTarget): Date => {
      const given = args.length > 0 ? args : [now()];
      const date: unknown = Reflect.construct(target, given, newTarget);
      if (!(date instanceof target)) throw new Error('Expected a date.');
      return date;
    },
    get: (target, key): unknown =>
      key === 'now' ? now : Reflect.get(target, key),
  });
}

const wallDate = globalThis.Date;

beforeEach(() => {
  globalThis.Date = dateThatNeverStepsBack(wallDate);
});

beforeEach(async () => {
  processOpened = false;
  storeCallsBeforeCase = storeCallsStarted();
  root = await mkdtemp(join(tmpdir(), 'usage-limit-notice-resume-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
  mockChat.sent = [];
  mockChat.usageClear = true;
  mockChat.usageReads = 0;
  mockChat.composerSends = [];
  mockChat.personMarked = [];
  mockChat.bannerClears = 0;
  mockChat.acceptedMutations = [];
  mockChat.onRecover = undefined;
  mockChat.duringUsageRead = undefined;
  mockChat.duringTabPageRead = undefined;
  mockChat.afterSend = undefined;
  mockChat.terminalTurns = new Set();
  mockChat.activeSessions = [];
  mockChat.worktreeSessions = undefined;
  mockQueue.harness = createQueueHarness();
  mockHosted.orgProjects = undefined;
  await writeBotSettings(
    JSON.stringify({ version: 1, resumeAfterUsageLimits: false }),
  );
  mockBots.experimentOn = true;
  mockBots.records = [
    {
      botId: botIdForProjectId(BOT.projectId),
      kind: 'custom',
      deletedAt: null,
    },
  ];
});

afterEach(async () => {
  const scratch = root;
  const services = servicesToStop.splice(0);
  const pending = caseUsedAutomationStore(services)
    ? await automationStoreQuiet(services)
    : [];
  await endDiagnostics();
  if (process.env.CANOPY_DATA_DIR === scratch) {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
  }
  if (pending.length > 0) {
    throw new Error(
      `CAN-8505: the automation store did not go quiet within ${QUIET_BUDGET_MS} ms; ` +
        `left ${scratch} in place. Still pending: ${pending.join(', ')}`,
    );
  }
  await rm(scratch, { recursive: true, force: true });
});

afterEach(() => {
  globalThis.Date = wallDate;
});

interface App {
  resume: typeof ResumeModule;
  registry: typeof RegistryModule;
  automations: typeof AutomationsModule;
}

async function writeWorkEntries(paths: typeof PathsModule): Promise<void> {
  for (const target of [ORCHESTRATOR, BOT]) {
    const file = paths.getWorkspaceWorkEntriesFilePath(target.projectId);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        entries: [
          { id: target.worktreeId, createdAt: new Date().toISOString() },
        ],
      }),
    );
  }
}

interface SimulatedProcess {
  readonly schedulers: Set<{ dispose(): Promise<void> }>;
  quit: boolean;
}

let runningProcess: SimulatedProcess | null = null;

function quitDuringRead(): Promise<never> {
  if (runningProcess) runningProcess.quit = true;
  return new Promise<never>(() => undefined);
}

async function endProcess(simulated: SimulatedProcess): Promise<void> {
  if (!simulated.quit)
    for (const scheduler of simulated.schedulers) await scheduler.dispose();
  await endDiagnostics();
}

async function endDiagnostics(): Promise<void> {
  const diagnostics = await import('../observability/chat-wait-diagnostics');
  await diagnostics.settleLocalSessionDiagnostics();
  const { peekObservabilityService } = await import('../observability');
  await peekObservabilityService()?.dispose();
}

async function inProcess<T>(run: (app: App) => Promise<T>): Promise<T> {
  processOpened = true;
  let outcome: { value: T } | undefined;
  await jest.isolateModulesAsync(async () => {
    jest.doMock('@canopy/core-runtime/storage', () => {
      const actual = jest.requireActual<typeof StorageModule>(
        '@canopy/core-runtime/storage',
      );
      let inProcessRows: readonly StorageOwnershipRow[] | undefined;
      return {
        __esModule: true,
        ...actual,
        get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
          if (!inProcessRows) {
            const chatWriters: ReadonlySet<string> = new Set(
              jest.requireActual<typeof HostingModule>(
                '@canopy/core-runtime/node/agent/hosting',
              ).CHAT_STORAGE_WRITER_NAMESPACES,
            );
            inProcessRows = actual.STORAGE_OWNERSHIP.filter(
              (row) => !chatWriters.has(row.id),
            );
          }
          return inProcessRows;
        },
      };
    });
    const paths = await import('../lib/paths');
    const uninstallRowSource = paths.installDesktopWorktreeRowSource();
    const simulated: SimulatedProcess = { schedulers: new Set(), quit: false };
    runningProcess = simulated;
    try {
      await writeWorkEntries(paths);
      const automations = await import('../automations/service');
      class ProcessScheduler extends automations.AutomationsService {
        constructor() {
          super();
          simulated.schedulers.add(this);
        }
      }
      const value = await run({
        resume: await import('../ipc/usage-limited-chats'),
        registry: await import('../lib/usage-limited-chats-registry'),
        automations: { ...automations, AutomationsService: ProcessScheduler },
      });
      await endProcess(simulated);
      outcome = { value };
    } finally {
      runningProcess = null;
      uninstallRowSource();
      jest.dontMock('@canopy/core-runtime/storage');
    }
  });
  if (!outcome) throw new Error('The app process returned no result.');
  return outcome.value;
}

function limitedEntry(target: UsageLimitedChatTarget): UsageLimitedChatEntry {
  return {
    ...target,
    provider: 'claude',
    detectedAt: Date.now() - 60_000,
    resetsAt: RESETS_AT,
    resumeReason: 'usage_limit',
    interruptedUserMessageId: WATCHER_TURN,
    usageResumeAccountEmail: ACCOUNT,
    workspaceName: '',
    chatTitle: '',
  };
}

function chatTab(chatId: string): PersistedChatTab {
  return {
    id: chatId,
    title: 'Chat',
    providerType: 'claude',
    lastAcceptedUserMessageId: WATCHER_TURN,
    messages: [
      {
        id: WATCHER_TURN,
        role: 'user',
        timestamp: Date.now() - 120_000,
        blocks: [{ type: 'text', text: 'A watched pull request changed.' }],
      },
    ],
  } as unknown as PersistedChatTab;
}

async function shownInterruptionOf(
  target: UsageLimitedChatTarget,
  resume: App['resume'],
  provider: 'claude' | 'codex' = 'claude',
): Promise<UsageLimitResumeInterruption> {
  const [chat] = (
    await resume.handleListUsageLimitedIdleChats({
      provider,
      includeUsageResumeInterruption: true,
      target,
    })
  ).flatMap((group) => group.chats);
  const interruption = chat?.usageResumeInterruption;
  if (!interruption) throw new Error('No interruption was read.');
  return interruption;
}

const queue = (): QueueHarness => {
  if (!mockQueue.harness) throw new Error('No chat queue.');
  return mockQueue.harness;
};

const scheduledRun = (
  interruption: UsageLimitResumeInterruption,
  runId: string,
): {
  scheduledInputId: string;
  gate: {
    interruption: UsageLimitResumeInterruption;
    requireClearUsage: boolean;
  };
} => ({
  scheduledInputId: runId,
  gate: { interruption, requireClearUsage: true },
});

const scheduler = (
  automations: App['automations'],
): InstanceType<App['automations']['AutomationsService']> => {
  const service = new automations.AutomationsService();
  service.configure({
    getMainWindow: () => null,
    ensureAppAdvisorWindow: () =>
      Promise.reject(new Error('No App Advisor window.')),
    sendAppAdvisorWindowCommand: () => undefined,
  });
  servicesToStop.push(service);
  return service;
};

describe.each([
  ['an Orchestrator chat', ORCHESTRATOR],
  ['a Bot chat', BOT],
])('CAN-8413 Resume on the usage-limit notice in %s', (_label, target) => {
  const shownInterruption = (
    resume: App['resume'],
    provider?: 'claude' | 'codex',
  ): Promise<UsageLimitResumeInterruption> =>
    shownInterruptionOf(target, resume, provider);
  it('reads the chat’s own interruption and reset by target', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);

      expect(
        await resume.handleListUsageLimitedIdleChats({
          provider: 'claude',
          includeUsageResumeInterruption: true,
        }),
      ).toEqual([]);

      const groups = await resume.handleListUsageLimitedIdleChats({
        provider: 'claude',
        includeUsageResumeInterruption: true,
        target,
      });
      const chats = groups.flatMap((group) => group.chats);
      expect(chats).toHaveLength(1);
      const [chat] = chats;
      expect(chat).toMatchObject({ ...target, resetsAt: RESETS_AT });
      const interruption = chat?.usageResumeInterruption;
      expect(interruption).toEqual({
        provider: 'claude',
        accountEmail: ACCOUNT,
        detectedAt: entry.detectedAt,
        userMessageId: WATCHER_TURN,
      });
      if (!interruption) throw new Error('No interruption was read.');

      expect(
        await resume.handleListUsageLimitedIdleChats({
          provider: 'codex',
          includeUsageResumeInterruption: true,
          target,
        }),
      ).toEqual([]);
    });
  });

  it('CAN-8505 creates a usage check bound to the interruption, never a plain timed resume', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry, automations }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const [confirmed] = (
        await resume.handleListUsageLimitedIdleChats({
          provider: 'claude',
          includeUsageResumeInterruption: true,
          target,
        })
      ).flatMap((group) => group.chats);
      const interruption = confirmed?.usageResumeInterruption;
      if (!interruption) throw new Error('No interruption was read.');

      const service = new automations.AutomationsService();
      const action = {
        type: 'worktree_session_prompt',
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        prompt: 'Continue',
        inputMode: 'typed',
        purpose: 'usage_limit_resume',
      } as const;
      const schedule = {
        kind: 'one_time',
        runAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        timezone: 'local',
      } as const;
      expect(
        await service.create({
          name: 'Resume chat after Claude usage reset',
          schedule,
          action: {
            ...action,
            resumeWhen: 'provider_usage_clear',
            usageResumeInterruption: interruption,
          },
        }),
      ).toMatchObject({ ok: true });
      expect(
        await service.create({
          name: 'Resume chat after Claude usage reset',
          schedule,
          action,
        }),
      ).toEqual({ ok: false, error: USAGE_RESUME_INELIGIBLE });
      const activities = await service.allActivities();
      expect(activities).toHaveLength(1);
      expect(activities[0]).toMatchObject({
        enabled: true,
        action: {
          resumeWhen: 'provider_usage_clear',
          usageResumeInterruption: interruption,
        },
      });
    });
  });

  it('CAN-9862 an editor save keeps a usage check’s chat and binding, and a save that changes its chat is refused', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry, automations }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      const [confirmed] = (
        await resume.handleListUsageLimitedIdleChats({
          provider: 'claude',
          includeUsageResumeInterruption: true,
          target,
        })
      ).flatMap((group) => group.chats);
      const interruption = confirmed?.usageResumeInterruption;
      if (!interruption) throw new Error('No interruption was read.');
      const service = new automations.AutomationsService();
      const schedule = {
        kind: 'one_time',
        runAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        timezone: 'local',
      } as const;
      const action = {
        type: 'worktree_session_prompt',
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        prompt: 'Continue',
        inputMode: 'typed',
        purpose: 'usage_limit_resume',
        resumeWhen: 'provider_usage_clear',
        usageResumeInterruption: interruption,
        chatTitle: 'Release notes',
      } as const;
      const created = await service.create({
        name: 'Resume chat when Claude is back',
        schedule,
        action,
      });
      if (!created.ok || !created.activity)
        throw new Error('The usage check was not created.');
      const id = created.activity.id;
      const kept = {
        enabled: false,
        action: {
          workspaceId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
          purpose: 'usage_limit_resume',
          resumeWhen: 'provider_usage_clear',
          usageResumeInterruption: interruption,
        },
      };

      expect(await service.update({ id, enabled: false })).toMatchObject({
        ok: true,
        activity: kept,
      });
      const formSave = {
        id,
        name: 'Resume chat when Claude is back',
        schedule,
        action,
        targetRequirement: null,
        enabled: false,
        ifCommand: '',
      };
      expect(await service.update(formSave)).toMatchObject({
        ok: true,
        activity: kept,
      });
      expect(
        await service.update({
          ...formSave,
          action: {
            type: 'worktree_session_prompt',
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
            prompt: 'Continue',
            inputMode: 'typed',
            chatTitle: 'Release notes',
          },
        }),
      ).toMatchObject({ ok: true, activity: kept });

      const other = target === ORCHESTRATOR ? BOT : ORCHESTRATOR;
      for (const retarget of [
        { chatId: 'another-chat' },
        { worktreeId: 'another-task' },
        { workspaceId: other.projectId, worktreeId: other.worktreeId },
      ])
        expect(
          await service.update({
            ...formSave,
            action: { ...action, ...retarget },
          }),
        ).toEqual({
          ok: false,
          error:
            'A pending usage check cannot change its chat or become another kind of schedule.',
        });
      const stored = await service.allActivities();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ id, ...kept });
    });
  });

  it('CAN-8505 the notice’s Resume creates that usage check, at a known reset too, once, and shows it as pending', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry, automations }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      const interruption = await shownInterruption(resume);
      const service = new automations.AutomationsService();
      const now = Date.now();
      const resetAhead = new Date(now + 2 * 60 * 60_000).toISOString();
      const schedule = planUsageLimitResume({
        interruption,
        usage: {
          updatedAt: new Date(now).toISOString(),
          providers: [
            {
              provider: 'claude',
              authState: 'authenticated',
              hasRemainingLimits: false,
              accountEmail: ACCOUNT,
              rateLimits: [
                {
                  limitId: 'five_hour',
                  primary: { usedPercent: 100, resetsAt: resetAhead },
                },
              ],
              lastUpdatedAt: new Date(now).toISOString(),
            },
          ],
        },
        refreshFailed: false,
        bannerResetAt: undefined,
        now,
      });
      expect(schedule).toEqual({ kind: 'schedule', runAt: resetAhead });
      const check = planUsageLimitResume({
        interruption,
        usage: undefined,
        refreshFailed: true,
        bannerResetAt: undefined,
        now,
      });
      if (check.kind !== 'check') throw new Error(`Got ${check.kind}.`);
      const chatKey = {
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      };
      if (schedule.kind !== 'schedule') throw new Error('No reset.');
      for (const plan of [schedule, check]) {
        expect(
          usageLimitResumeClickReply(target, plan, undefined, now),
        ).toBeUndefined();
        expect(
          usageLimitResumeClickReply(target, plan, undefined, now, true),
        ).toBeDefined();
        const request = usageLimitResumeScheduleRequest({
          target,
          plan,
          interruption,
          providerName: 'Claude',
          prompt: computeUsageLimitResumePrompt([]),
          displayFields: { chatTitle: 'Watcher chat' },
        });
        const created = await service.create(request);
        expect(created).toMatchObject({ ok: true, created: true });
        expect(await service.create(request)).toMatchObject({
          ok: true,
          created: false,
        });
        const activities = await service.allActivities();
        expect(activities).toHaveLength(1);
        expect(activities[0]).toMatchObject({
          enabled: true,
          name: 'Resume chat when Claude is back',
          schedule: { kind: 'one_time', runAt: plan.runAt },
          action: {
            resumeWhen: 'provider_usage_clear',
            usageResumeInterruption: interruption,
          },
        });
        const pending = findPendingUsageLimitResume(
          activities,
          chatKey,
          Date.now(),
        );
        expect(pending?.id).toBe(activities[0]?.id);
        expect(pending && isUsageLimitResumeCheck(pending)).toBe(true);
        const id = activities[0]?.id;
        if (id === undefined) throw new Error('No check was created.');
        await service.delete({ id, pendingUsageLimitResumeOnly: true });
        expect(await service.allActivities()).toEqual([]);
      }
    });
  });

  it('CAN-8555 starts an idle chat’s resume now through the composer’s send and clears the record', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      const interruption = await shownInterruption(resume);

      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
          undefined,
          LOCAL_WINDOW,
        ),
      ).toEqual({ resumedCount: 1, failedTargets: [] });
      await queue().flush();

      expect(mockChat.sent).toEqual([]);
      expect(mockChat.composerSends).toHaveLength(1);
      const [send] = mockChat.composerSends;
      expect(send?.request).toMatchObject({
        ...target,
        resumesInterruptedTurn: true,
        autoResume: { resumesUserMessageId: WATCHER_TURN },
      });
      expect(queue().dispatches).toEqual([
        expect.objectContaining({ origin: 'desktop', fromQueue: false }),
      ]);
      expect(queue().dispatches[0]?.request.userMessageId).toBe(
        send?.request.userMessageId,
      );
      expect(mockChat.usageReads).toBe(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
    });
  });

  it('CAN-8555 queues a busy chat’s resume behind its turn, clears the record on acceptance, and runs it after the turn', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      mockChat.activeSessions = [{ ...target, turnActive: true }];
      const interruption = await shownInterruption(resume);
      queue().setProviderTurnActive(target, true);

      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
        ),
      ).toEqual({ resumedCount: 1, failedTargets: [] });
      await queue().flush();
      expect(queue().dispatches).toEqual([]);
      const queued = queue()
        .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
        .flatMap((snapshot) => snapshot.queue);
      expect(queued).toHaveLength(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);

      queue().setProviderTurnActive(target, false);
      queue().finishTurn(target);
      await queue().flush();
      expect(queue().dispatches).toEqual([
        expect.objectContaining({ fromQueue: true }),
      ]);
      expect(queue().dispatches[0]?.request).toMatchObject({
        ...target,
        resumesInterruptedTurn: true,
      });
    });
  });

  it('CAN-8555 refuses an unbound, changed, Remote Control or terminal-backed resume and keeps the record', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const interruption = await shownInterruption(resume);
      const refused = { resumedCount: 0, failedTargets: [target] };
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
        ),
      ).toEqual(refused);
      expect(
        await resume.handleResumeUsageLimitedChats(
          {
            targets: [target],
            requireClearUsageFor: {
              ...interruption,
              detectedAt: interruption.detectedAt - 1,
            },
          },
          () => null,
        ),
      ).toEqual(refused);
      mockChat.usageClear = false;
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
        ),
      ).toEqual(refused);
      mockChat.usageClear = true;
      mockChat.usageReads = 0;
      const drivers = await import('../remote-control/host/chat-drivers');
      drivers.noteChatDriver(target.chatId, 'controller-desk');
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
          undefined,
          PAIRED_CONTROLLER,
        ),
      ).toEqual(refused);
      expect(drivers.chatDriver(target.chatId)).toBe('controller-desk');
      mockChat.tab = {
        ...chatTab(target.chatId),
        interfaceMode: 'claude-code',
      };
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
        ),
      ).toEqual(refused);
      expect(mockChat.usageReads).toBe(0);

      expect(mockChat.composerSends).toEqual([]);
      expect(mockChat.sent).toEqual([]);
      expect(mockChat.personMarked).toEqual([]);
      expect(mockChat.bannerClears).toBe(0);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
    });
  });

  it('CAN-8505 a usage check starts an idle chat’s resume now, as an automation run’s turn, and clears the record', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      const interruption = await shownInterruption(resume);

      const result = await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        scheduledRun(interruption, 'automation-run-1'),
      );
      await queue().flush();

      expect(mockChat.composerSends).toHaveLength(1);
      const sent = mockChat.composerSends[0]?.request;
      expect(sent?.userMessageId).not.toBe('automation-run-1');
      expect(result).toEqual({
        resumedCount: 1,
        failedTargets: [],
        resumeMessageId: sent?.userMessageId,
      });
      expect(sent).toMatchObject({
        ...target,
        resumesInterruptedTurn: true,
        nativeAutomationRunInputId: sent?.userMessageId,
        autoResume: { resumesUserMessageId: WATCHER_TURN },
      });
      expect(queue().dispatches).toEqual([
        expect.objectContaining({ fromQueue: false }),
      ]);
      expect(mockChat.usageReads).toBe(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
    });
  });
});

describe('CAN-3166 a saved schedule into an old code review chat', () => {
  it('ends a timed Continue with the reason and turns it off', async () => {
    mockChat.tab = chatTab(ORCHESTRATOR.chatId);
    await inProcess(async ({ automations }) => {
      const service = scheduler(automations);
      const created = await service.create({
        name: 'Every hour',
        schedule: {
          kind: 'cron',
          expression: '0 * * * *',
          timezone: 'local',
        },
        action: {
          type: 'worktree_session_prompt',
          workspaceId: ORCHESTRATOR.projectId,
          worktreeId: ORCHESTRATOR.worktreeId,
          chatId: ORCHESTRATOR.chatId,
          prompt: 'Look again',
          inputMode: 'typed',
        },
      });
      if (!created.ok || !created.activity)
        throw new Error(`Not created: ${JSON.stringify(created)}`);
      const { id } = created.activity;
      const ensureFile = Reflect.get(service, 'ensureFile') as () => Promise<{
        activities: ScheduledActivity[];
      }>;
      const file = await ensureFile.call(service);
      const saved = file.activities.find((activity) => activity.id === id);
      if (saved?.action.type !== 'worktree_session_prompt')
        throw new Error('The schedule was not saved.');
      saved.action = {
        ...saved.action,
        workspaceId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: 'cr2-1review-1wt',
        purpose: 'usage_limit_resume',
      };
      expect(await service.runNow({ id })).toMatchObject({
        ok: true,
        run: { status: 'failure', error: RETIRED_CODE_REVIEW_CHAT_MESSAGE },
      });
      const [after] = await service.allActivities();
      expect(after).toMatchObject({ id, enabled: false });
      expect(after?.nextRunAt).toBeUndefined();
    });
  });
});

describe('CAN-8413 Resume on the usage-limit notice in a Bot chat', () => {
  const target = BOT;
  const shownInterruption = (
    resume: App['resume'],
    provider?: 'claude' | 'codex',
  ): Promise<UsageLimitResumeInterruption> =>
    shownInterruptionOf(target, resume, provider);

  const backgroundRun = (
    interruption: UsageLimitResumeInterruption,
    runId: string,
  ): ReturnType<typeof scheduledRun> & {
    gate: { followAccount: boolean };
  } => ({
    scheduledInputId: runId,
    gate: { interruption, requireClearUsage: true, followAccount: true },
  });

  it('CAN-9878 a background usage check whose usage is not clear at its send waits, sending nothing, then resumes once', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const interruption = await shownInterruption(resume);

      mockChat.usageClear = false;
      const waiting = await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        backgroundRun(interruption, 'automation-run-1'),
      );
      expect(waiting).toEqual({
        resumedCount: 0,
        failedTargets: [],
        busyTargets: [target],
      });
      expect(mockChat.composerSends).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);

      mockChat.usageClear = true;
      const resumed = await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        backgroundRun(interruption, 'automation-run-2'),
      );
      await queue().flush();
      expect(resumed).toMatchObject({ resumedCount: 1, failedTargets: [] });
      expect(mockChat.composerSends).toHaveLength(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
    });
  });

  it('CAN-9878 a refused background resume shows a fixed reason in the chat’s notice, never the refusal’s own text', async () => {
    mockChat.tab = { ...chatTab(target.chatId), providerType: 'codex' };
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      mockChat.tab = chatTab(target.chatId);
      const interruption = await shownInterruption(resume);
      mockChat.tab = { ...chatTab(target.chatId), providerType: 'codex' };

      const refused = await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        backgroundRun(interruption, 'automation-run-1'),
      );
      expect(refused).toEqual({
        resumedCount: 0,
        failedTargets: [target],
        refusal: 'ineligible',
      });
      expect(mockChat.composerSends).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);

      const stopped = (message: string): ScheduledActivity =>
        ({
          id: 'check',
          enabled: false,
          action: {
            type: 'worktree_session_prompt',
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
            prompt: 'continue',
            resumeWhen: 'provider_usage_clear',
            usageResumeInterruption: interruption,
          },
          lastResult: {
            status: 'failure',
            message,
            completedAt: new Date().toISOString(),
          },
        }) as unknown as ScheduledActivity;
      const key = {
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      };
      const { findStoppedUsageLimitCheck } =
        await import('../../renderer/src/lib/scheduledUsageLimitResume');
      for (const refusal of ['ineligible', 'not_accepted'] as const)
        expect(
          findStoppedUsageLimitCheck(
            [stopped(USAGE_RESUME_REFUSAL_MESSAGES[refusal])],
            key,
            interruption,
          ),
        ).toBe('refused');
      expect(
        findStoppedUsageLimitCheck(
          [stopped('The scheduled resume could not be dispatched.')],
          key,
          interruption,
        ),
      ).toBeNull();
    });
  });

  it('CAN-9878 a send that went through is never reported as refused, even when its record clear fails', async () => {
    await inProcess(async ({ resume }) => {
      const refusalOf = jest.fn(() => 'not_accepted' as const);
      const clearFailed = await resume.resumeUsageLimitedChatsWith(
        { targets: [target] },
        {
          dispatchContinue: () => Promise.resolve(),
          clearRegistryAndBanner: () => Promise.reject(new Error('disk full')),
          refusalOf,
        },
      );
      expect(clearFailed).toEqual({ resumedCount: 0, failedTargets: [target] });
      expect(refusalOf).not.toHaveBeenCalled();
      const sendRefused = await resume.resumeUsageLimitedChatsWith(
        { targets: [target] },
        {
          dispatchContinue: () =>
            Promise.reject(new Error('person typed this')),
          clearRegistryAndBanner: () => Promise.resolve(),
          refusalOf,
        },
      );
      expect(sendRefused).toEqual({
        resumedCount: 0,
        failedTargets: [target],
        refusal: 'not_accepted',
      });
    });
  });

  it.each([
    ['provider turn runs', 'provider'],
    ['managed terminal runs a turn', 'terminal'],
  ] as const)(
    'CAN-8505 a usage check of a chat whose %s sends and queues nothing, keeps the record, and its retry sends one prompt',
    async (_label, busy) => {
      mockChat.tab = chatTab(target.chatId);
      await inProcess(async ({ resume, registry }) => {
        const entry = limitedEntry(target);
        await registry.recordUsageLimitedChat(entry);
        const interruption = await shownInterruption(resume);
        if (busy === 'provider') queue().setProviderTurnActive(target, true);
        else mockChat.terminalTurns.add(target.chatId);

        expect(
          await resume.handleResumeUsageLimitedChats(
            { targets: [target] },
            () => null,
            scheduledRun(interruption, 'automation-run-1'),
          ),
        ).toEqual({
          resumedCount: 0,
          failedTargets: [],
          busyTargets: [target],
        });
        await queue().flush();
        expect(queue().dispatches).toEqual([]);
        expect(
          queue()
            .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
            .flatMap((snapshot) => snapshot.queue),
        ).toEqual([]);
        expect(mockChat.bannerClears).toBe(0);
        expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);

        if (busy === 'provider') {
          queue().setProviderTurnActive(target, false);
          queue().finishTurn(target);
        } else mockChat.terminalTurns.clear();
        const retry = await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
          scheduledRun(interruption, 'automation-run-2'),
        );
        await queue().flush();
        const ids = new Set(
          mockChat.composerSends.map(({ request }) => request.userMessageId),
        );
        expect(ids.size).toBe(1);
        expect(retry).toEqual({
          resumedCount: 1,
          failedTargets: [],
          resumeMessageId: [...ids][0],
        });
        expect(queue().dispatches).toEqual([
          expect.objectContaining({ fromQueue: false }),
        ]);
        expect(queue().dispatches[0]?.request.userMessageId).toBe([...ids][0]);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    },
  );

  describe('CAN-8505 a Codex chat whose turn gate outlived its turn', () => {
    const codexTab = (): PersistedChatTab => ({
      ...chatTab(target.chatId),
      providerType: 'codex',
      executionHarness: 'codex',
    });
    const codexEntry = (): UsageLimitedChatEntry => ({
      ...limitedEntry(target),
      provider: 'codex',
    });
    const codexSend = (userMessageId: string): ChatSendMessageRequest => ({
      ...queuedRequest(target, userMessageId),
      executionHarness: 'codex',
    });
    const queuedTexts = (): string[] =>
      queue()
        .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
        .flatMap((snapshot) => snapshot.queue)
        .map((row) => row.text);
    const dispatchedIds = (): string[] =>
      queue().dispatches.map(({ request }) => request.userMessageId);
    let settled: (string | undefined)[] = [];
    let nextSettle: (() => Promise<void>) | undefined;
    beforeEach(() => {
      settled = [];
      nextSettle = undefined;
      mockQueue.harness = createQueueHarness({
        settleCancelledTurn: (_target, turnUserMessageId) => {
          const settle = nextSettle;
          nextSettle = undefined;
          return (settle ?? ((): Promise<void> => Promise.resolve()))().then(
            (): void => {
              settled.push(turnUserMessageId);
            },
          );
        },
      });
    });
    const armStaleGate = async (): Promise<void> => {
      await queue().service.submit(codexSend('stale-codex-turn'), 'desktop');
      await queue().flush();
      expect(dispatchedIds()).toEqual(['stale-codex-turn']);
    };
    const run = (
      resume: App['resume'],
      interruption: UsageLimitResumeInterruption,
      runId: string,
    ): ReturnType<App['resume']['handleResumeUsageLimitedChats']> =>
      resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        scheduledRun(interruption, runId),
      );

    it('the usage check recovers the gate as a person’s send does and starts the resume now', async () => {
      mockChat.tab = codexTab();
      await inProcess(async ({ resume, registry }) => {
        await registry.recordUsageLimitedChat(codexEntry());
        const interruption = await shownInterruption(resume, 'codex');
        await armStaleGate();

        const result = await run(resume, interruption, 'automation-run-1');
        await queue().flush();

        const sent = mockChat.composerSends[0]?.request;
        expect(mockChat.composerSends).toHaveLength(1);
        expect(sent?.executionHarness).toBe('codex');
        expect(result).toEqual({
          resumedCount: 1,
          failedTargets: [],
          resumeMessageId: sent?.userMessageId,
        });
        expect(settled).toEqual(['stale-codex-turn']);
        expect(dispatchedIds()).toEqual([
          'stale-codex-turn',
          sent?.userMessageId,
        ]);
        expect(queue().dispatches[1]?.fromQueue).toBe(false);
        expect(queuedTexts()).toEqual([]);
        expect(
          queue().persisted.flatMap(({ queuedMessageIds }) => queuedMessageIds),
        ).toEqual([]);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    });

    it('a settlement that fails leaves the gate armed: the check sends and queues nothing, and its retry starts one prompt', async () => {
      mockChat.tab = codexTab();
      await inProcess(async ({ resume, registry }) => {
        const entry = codexEntry();
        await registry.recordUsageLimitedChat(entry);
        const interruption = await shownInterruption(resume, 'codex');
        await armStaleGate();
        nextSettle = (): Promise<void> =>
          Promise.reject(new Error('The transcript write was lost.'));

        expect(await run(resume, interruption, 'automation-run-1')).toEqual({
          resumedCount: 0,
          failedTargets: [],
          busyTargets: [target],
        });
        await queue().flush();
        expect(settled).toEqual([]);
        expect(dispatchedIds()).toEqual(['stale-codex-turn']);
        expect(queuedTexts()).toEqual([]);
        expect(
          queue().persisted.flatMap(({ queuedMessageIds }) => queuedMessageIds),
        ).toEqual([]);
        expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);

        const retry = await run(resume, interruption, 'automation-run-2');
        await queue().flush();
        const ids = new Set(
          mockChat.composerSends.map(({ request }) => request.userMessageId),
        );
        expect(ids.size).toBe(1);
        expect(retry).toEqual({
          resumedCount: 1,
          failedTargets: [],
          resumeMessageId: [...ids][0],
        });
        expect(settled).toEqual(['stale-codex-turn']);
        expect(dispatchedIds()).toEqual(['stale-codex-turn', [...ids][0]]);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    });

    it('a person’s message sent while the gate is recovered goes first; the check sends and queues nothing', async () => {
      mockChat.tab = codexTab();
      await inProcess(async ({ resume, registry }) => {
        const entry = codexEntry();
        await registry.recordUsageLimitedChat(entry);
        const interruption = await shownInterruption(resume, 'codex');
        await armStaleGate();
        let settling = (): void => undefined;
        const reached = new Promise<void>((resolve) => {
          settling = resolve;
        });
        let release = (): void => undefined;
        nextSettle = (): Promise<void> => {
          settling();
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        };

        const result = run(resume, interruption, 'automation-run-1');
        await reached;
        await queue().service.submit(codexSend('person-message'), 'desktop');
        expect(queuedTexts()).toEqual(['queued person-message']);
        release();

        expect(await result).toEqual({
          resumedCount: 0,
          failedTargets: [],
          busyTargets: [target],
        });
        await queue().flush();
        expect(settled).toEqual(['stale-codex-turn']);
        expect(dispatchedIds()).toEqual(['stale-codex-turn', 'person-message']);
        expect(queue().dispatches[1]?.fromQueue).toBe(true);
        expect(queuedTexts()).toEqual([]);
        expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
      });
    });

    it('a gate adopted from provider activity with a message stranded behind it: the message runs first, then the retry resumes once', async () => {
      mockChat.tab = codexTab();
      await inProcess(async ({ resume, registry }) => {
        await registry.recordUsageLimitedChat(codexEntry());
        const interruption = await shownInterruption(resume, 'codex');
        queue().setProviderTurnActive(target, true);
        await queue().service.submit(codexSend('person-message'), 'desktop');
        expect(queuedTexts()).toEqual(['queued person-message']);
        queue().setProviderTurnActive(target, false);
        await queue().flush();
        expect(dispatchedIds()).toEqual([]);

        expect(await run(resume, interruption, 'automation-run-1')).toEqual({
          resumedCount: 0,
          failedTargets: [],
          busyTargets: [target],
        });
        await queue().flush();
        expect(dispatchedIds()).toEqual(['person-message']);
        expect(queuedTexts()).toEqual([]);

        queue().finishTurn(target);
        const retry = await run(resume, interruption, 'automation-run-2');
        await queue().flush();
        const ids = new Set(
          mockChat.composerSends.map(({ request }) => request.userMessageId),
        );
        expect(ids.size).toBe(1);
        expect(retry).toEqual({
          resumedCount: 1,
          failedTargets: [],
          resumeMessageId: [...ids][0],
        });
        expect(dispatchedIds()).toEqual(['person-message', [...ids][0]]);
        expect(queue().dispatches[1]?.fromQueue).toBe(false);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    });
  });

  it("CAN-9905 row 38 a usage check waits, unrun and still on, while core-daemon runs or starts its chat's turn, and runs once when the chat is idle", async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry, automations }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const interruption = await shownInterruption(resume);
      const service = scheduler(automations);
      const work = await import('../canopy-runtime/daemon-chat-work');
      let daemon: 'running' | 'starting' | 'unknown' | 'idle' = 'running';
      work.setDaemonChatWorkSourceForTests({
        hostsChats: () => true,
        routesToDaemon: () => true,
        runningWork: () =>
          Promise.resolve({ runningChatIds: [], backgroundWorkChatIds: [] }),
        queuedChats: () => Promise.resolve([]),
        runnableQueuedChats: () => Promise.resolve([]),
        startingTurns: () =>
          daemon === 'unknown'
            ? Promise.reject(new Error('The daemon is not running.'))
            : Promise.resolve({
                runningChatIds: daemon === 'running' ? [target.chatId] : [],
                launchingChatIds: daemon === 'starting' ? [target.chatId] : [],
                backgroundWorkChatIds: [],
                anyChatLaunching: false,
              }),
      });
      try {
        const created = await service.create({
          name: 'Resume chat after Claude usage reset',
          schedule: {
            kind: 'one_time',
            runAt: new Date(Date.now() + 100).toISOString(),
            timezone: 'local',
          },
          action: {
            type: 'worktree_session_prompt',
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
            prompt: 'Continue',
            inputMode: 'typed',
            purpose: 'usage_limit_resume',
            resumeWhen: 'provider_usage_clear',
            usageResumeInterruption: interruption,
          },
        });
        if (!created.ok || !created.activity)
          throw new Error('The usage check was not created.');
        const activityId = created.activity.id;
        const tick = async (): Promise<void> => {
          const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
          if (typeof runDueCheck !== 'function')
            throw new Error('No scheduler tick.');
          await runDueCheck.call(service);
        };
        await new Promise((resolve) => setTimeout(resolve, 150));
        for (const state of ['running', 'starting', 'unknown'] as const) {
          daemon = state;
          await tick();
          expect((await service.listRuns({ activityId })).runs).toEqual([]);
          expect(
            (await service.allActivities()).find(({ id }) => id === activityId),
          ).toMatchObject({ enabled: true });
          expect(queue().dispatches).toEqual([]);
        }

        daemon = 'idle';
        await tick();
        for (
          let attempt = 0;
          attempt < 300 &&
          (await service.listRuns({ activityId })).runs.length === 0;
          attempt += 1
        )
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect((await service.listRuns({ activityId })).runs).toHaveLength(1);
      } finally {
        work.setDaemonChatWorkSourceForTests();
      }
    });
  });

  it('CAN-8505 a usage check whose chat is busy skips its run and waits again, keeping a run time saved meanwhile, then resumes once', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry, automations }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const interruption = await shownInterruption(resume);
      const service = scheduler(automations);
      const created = await service.create({
        name: 'Resume chat after Claude usage reset',
        schedule: {
          kind: 'one_time',
          runAt: new Date(Date.now() + 100).toISOString(),
          timezone: 'local',
        },
        action: {
          type: 'worktree_session_prompt',
          workspaceId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
          prompt: 'Continue',
          inputMode: 'typed',
          purpose: 'usage_limit_resume',
          resumeWhen: 'provider_usage_clear',
          usageResumeInterruption: interruption,
        },
      });
      if (!created.ok || !created.activity)
        throw new Error('The usage check was not created.');
      const activityId = created.activity.id;
      const settled = new Set<string>();
      const dueRun = async (): Promise<ScheduledActivityRun> => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
        if (typeof runDueCheck !== 'function')
          throw new Error('No scheduler tick.');
        await runDueCheck.call(service);
        for (let attempt = 0; attempt < 300; attempt += 1) {
          const run = (await service.listRuns({ activityId })).runs.find(
            (candidate) =>
              !settled.has(candidate.id) && candidate.status !== 'running',
          );
          if (run) {
            settled.add(run.id);
            return run;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error('The run did not end.');
      };
      const activity = async (): Promise<ScheduledActivity | undefined> =>
        (await service.allActivities()).find(({ id }) => id === activityId);

      queue().setProviderTurnActive(target, true);
      const edited = new Date(Date.now() + 400).toISOString();
      mockChat.duringUsageRead = async (): Promise<void> => {
        mockChat.duringUsageRead = undefined;
        expect(
          await service.update({
            id: activityId,
            enabled: false,
            schedule: { kind: 'one_time', runAt: edited, timezone: 'local' },
          }),
        ).toMatchObject({ ok: true });
      };
      expect(await dueRun()).toMatchObject({
        status: 'skipped',
        manual: false,
        error:
          'The chat was busy, so nothing was sent. The resume will try again.',
      });
      expect(queue().dispatches).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
      expect(await activity()).toMatchObject({
        enabled: true,
        schedule: { runAt: edited },
        nextRunAt: edited,
      });

      queue().setProviderTurnActive(target, false);
      queue().finishTurn(target);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await dueRun()).toMatchObject({ status: 'success' });
      await queue().flush();
      const ids = new Set(
        mockChat.composerSends.map(({ request }) => request.userMessageId),
      );
      expect(ids.size).toBe(1);
      expect(queue().dispatches).toEqual([
        expect.objectContaining({ fromQueue: false }),
      ]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      expect(await activity()).toMatchObject({ enabled: false });
    });
  });

  const usageCheckFixture = async ({
    resume,
    registry,
    automations,
  }: App): Promise<{
    service: ReturnType<typeof scheduler>;
    activityId: string;
    port: typeof StoreRoute;
    tick: () => Promise<void>;
    rowOf: (row: unknown, status: string) => boolean;
  }> => {
    await registry.recordUsageLimitedChat(limitedEntry(target));
    const interruption = await shownInterruption(resume);
    const service = scheduler(automations);
    const created = await service.create({
      name: 'Resume chat after Claude usage reset',
      schedule: {
        kind: 'one_time',
        runAt: new Date(Date.now() + 100).toISOString(),
        timezone: 'local',
      },
      action: {
        type: 'worktree_session_prompt',
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        prompt: 'Continue',
        inputMode: 'typed',
        purpose: 'usage_limit_resume',
        resumeWhen: 'provider_usage_clear',
        usageResumeInterruption: interruption,
      },
    });
    if (!created.ok || !created.activity)
      throw new Error('The usage check was not created.');
    const activityId = created.activity.id;
    return {
      service,
      activityId,
      port: await import('../lib/daemon-automation-store-route'),
      tick: async (): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
        if (typeof runDueCheck !== 'function')
          throw new Error('No scheduler tick.');
        await runDueCheck.call(service);
      },
      rowOf: (row, status) =>
        typeof row === 'object' &&
        row !== null &&
        'activityId' in row &&
        row.activityId === activityId &&
        'status' in row &&
        row.status === status,
    };
  };
  const waitsAgain = async (
    service: ReturnType<typeof scheduler>,
    activityId: string,
  ): Promise<ScheduledActivity | undefined> => {
    let activity: ScheduledActivity | undefined;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      activity = (await service.allActivities()).find(
        ({ id }) => id === activityId,
      );
      if (activity?.enabled) return activity;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return activity;
  };

  it('CAN-8505 a usage check whose start could not be confirmed sends nothing and waits again', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async (app) => {
      const { service, activityId, port, tick, rowOf } =
        await usageCheckFixture(app);
      const commit = port.commitAutomationState;
      const read = port.readAutomationState;
      let lost = false;
      let loseReadback = false;
      const send = jest
        .spyOn(port, 'commitAutomationState')
        .mockImplementation(async (input, edit) => {
          const result = await commit(input, edit);
          if (!lost && input.recentRuns.some((row) => rowOf(row, 'running'))) {
            lost = true;
            loseReadback = true;
            throw new Error('Connection closed after rename');
          }
          return result;
        });
      const readback = jest
        .spyOn(port, 'readAutomationState')
        .mockImplementation(async () => {
          if (loseReadback) {
            loseReadback = false;
            throw new Error('Connection closed');
          }
          return read();
        });
      try {
        await tick();
        expect(lost).toBe(true);
      } finally {
        send.mockRestore();
        readback.mockRestore();
      }
      expect(await waitsAgain(service, activityId)).toMatchObject({
        enabled: true,
      });
      expect((await service.listRuns({ activityId })).runs).toEqual([
        expect.objectContaining({
          status: 'skipped',
          error:
            'The resume did not start because saving it could not be confirmed. It will try again.',
        }),
      ]);
      expect(mockChat.composerSends).toEqual([]);
      expect(queue().dispatches).toEqual([]);
    });
  });

  it('CAN-8505 a busy usage check whose skip the daemon refused still waits again once state reads', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async (app) => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const { service, activityId, port, tick, rowOf } =
        await usageCheckFixture(app);
      queue().setProviderTurnActive(target, true);
      const commit = port.commitAutomationState;
      let refused = false;
      const send = jest
        .spyOn(port, 'commitAutomationState')
        .mockImplementation(async (input, edit) => {
          if (
            !refused &&
            input.recentRuns.some((row) => rowOf(row, 'skipped'))
          ) {
            refused = true;
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon is restarting.',
              retry: { kind: 'never' },
            });
          }
          return commit(input, edit);
        });
      try {
        await tick();
        for (let attempt = 0; attempt < 300 && !refused; attempt += 1)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(refused).toBe(true);
      } finally {
        send.mockRestore();
      }
      expect(await waitsAgain(service, activityId)).toMatchObject({
        enabled: true,
      });
      expect((await service.listRuns({ activityId })).runs).toEqual([
        expect.objectContaining({ status: 'skipped' }),
      ]);
      expect(queue().dispatches).toEqual([]);
      queue().setProviderTurnActive(target, false);
    });
  });

  it('CAN-9910 settling an unrelated workflow during qualification preserves the due usage check', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async (app) => {
      const { service, activityId, tick } = await usageCheckFixture(app);
      const gate = await import('../automations/usage-limit-resume-gate');
      const qualify = gate.qualifyUsageResumeChecks;
      const now = new Date().toISOString();
      service['file']?.recentRuns.push({
        id: 'other-run',
        activityId: 'other',
        activityName: 'Other',
        scheduledFor: now,
        startedAt: now,
        manual: true,
        status: 'running',
        result: { pipelineExecutionId: 'other-workflow' },
      });
      const check = jest
        .spyOn(gate, 'qualifyUsageResumeChecks')
        .mockImplementationOnce(async (...args) => {
          await service.settleWorkflowRun('other-workflow', 'missing');
          return qualify(...args);
        });
      try {
        await tick();
        await service.dispose();
        expect(check).toHaveBeenCalledTimes(1);
        expect((await service.listRuns({ activityId })).runs).toEqual([
          expect.objectContaining({ status: 'success' }),
        ]);
      } finally {
        check.mockRestore();
      }
    });
  });

  it('CAN-8505 a usage check whose success the daemon refused records no failure over it and owes nothing; core-daemon ends the run with a clear reason (CAN-9910 A2-core)', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async (app) => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const { service, activityId, port, tick } = await usageCheckFixture(app);
      const daemon = port as unknown as typeof AutomationDaemon;
      const settle = port.settleAutomationRun;
      const ends: string[] = [];
      const send = jest
        .spyOn(port, 'settleAutomationRun')
        .mockImplementation(async (params) => {
          ends.push(params.run.status);
          if (ends.length === 1)
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon is restarting.',
              retry: { kind: 'never' },
            });
          return settle(params);
        });
      try {
        await tick();
        for (let attempt = 0; attempt < 300 && ends.length === 0; attempt += 1)
          await new Promise((resolve) => setTimeout(resolve, 10));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(ends).toEqual(['success']);
      } finally {
        send.mockRestore();
      }
      expect(automationWorkPending([service])).toEqual([]);
      expect((await service.listRuns({ activityId })).runs).toEqual([
        expect.objectContaining({ status: 'running' }),
      ]);
      expect(await daemon.endRunsNotLive(liveRunsOf(service))).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await service.listRuns({ activityId })).runs).toEqual([
        expect.objectContaining({
          status: 'failure',
          error: expect.stringContaining(
            'stopped tracking this run',
          ) as unknown as string,
        }),
      ]);
    });
  });

  it('CAN-8505 Run now on a usage check whose success the daemon refused answers a typed unavailable with its repair step, never “Run was not found” (CAN-9910 A2-core)', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async (app) => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const { service, activityId, port } = await usageCheckFixture(app);
      const daemon = port as unknown as typeof AutomationDaemon;
      const settle = port.settleAutomationRun;
      let refused = 0;
      const send = jest
        .spyOn(port, 'settleAutomationRun')
        .mockImplementation(async (params) => {
          if (refused === 0 && params.run.status === 'success') {
            refused += 1;
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon is restarting.',
              retry: { kind: 'never' },
            });
          }
          return settle(params);
        });
      try {
        await expect(service.runNow({ id: activityId })).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            message: expect.stringContaining('restart the app') as unknown,
          },
        });
        expect(refused).toBe(1);
      } finally {
        send.mockRestore();
      }
      expect(automationWorkPending([service])).toEqual([]);
      expect(await daemon.endRunsNotLive(liveRunsOf(service))).toHaveLength(1);
      const committed = (await service.list()).recentRuns.filter(
        (run) => run.activityId === activityId,
      );
      expect(committed).toEqual([
        expect.objectContaining({ status: 'failure' }),
      ]);
      expect((await service.listRuns({ activityId })).runs).toEqual([
        expect.objectContaining({ status: 'failure' }),
      ]);
    });
  });

  it('CAN-8505 Run now on a usage check whose success the daemon refused, while its history is refused too, answers a typed unavailable, never “Run was not found” (CAN-9910 A2-core)', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async (app) => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const { service, activityId, port } = await usageCheckFixture(app);
      const daemon = port as unknown as typeof AutomationDaemon;
      const settle = port.settleAutomationRun;
      const findRun = port.automationArchive.findRun.bind(
        port.automationArchive,
      );
      const unavailable = (): Error =>
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The daemon is restarting.',
          retry: { kind: 'never' },
        });
      let refused = false;
      let answered = false;
      const send = jest
        .spyOn(port, 'settleAutomationRun')
        .mockImplementation(async (params) => {
          if (!refused && params.run.status === 'success') {
            refused = true;
            throw unavailable();
          }
          return settle(params);
        });
      const history = jest
        .spyOn(port.automationArchive, 'findRun')
        .mockImplementation(async (...args) => {
          if (refused && !answered) throw unavailable();
          return findRun(...args);
        });
      try {
        await expect(service.runNow({ id: activityId })).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        answered = true;
        expect(refused).toBe(true);
      } finally {
        send.mockRestore();
        history.mockRestore();
      }
      expect(automationWorkPending([service])).toEqual([]);
      expect(await daemon.endRunsNotLive(liveRunsOf(service))).toHaveLength(1);
      expect((await service.listRuns({ activityId })).runs).toEqual([
        expect.objectContaining({ status: 'failure' }),
      ]);
    });
  });

  it('CAN-8505 a busy usage check with an unchanged run time looks again in five minutes; turned off during its run, it stays off', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry, automations }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      const interruption = await shownInterruption(resume);
      const service = scheduler(automations);
      const check = async (): Promise<string> => {
        const created = await service.create({
          name: 'Resume chat after Claude usage reset',
          schedule: {
            kind: 'one_time',
            runAt: new Date(Date.now() + 100).toISOString(),
            timezone: 'local',
          },
          action: {
            type: 'worktree_session_prompt',
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
            prompt: 'Continue',
            inputMode: 'typed',
            purpose: 'usage_limit_resume',
            resumeWhen: 'provider_usage_clear',
            usageResumeInterruption: interruption,
          },
        });
        if (!created.ok || !created.activity)
          throw new Error('The usage check was not created.');
        return created.activity.id;
      };
      const runEnded = async (activityId: string): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
        if (typeof runDueCheck !== 'function')
          throw new Error('No scheduler tick.');
        await runDueCheck.call(service);
        for (let attempt = 0; attempt < 300; attempt += 1) {
          const { runs } = await service.listRuns({ activityId });
          if (runs.some(({ status }) => status === 'skipped')) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error('The run did not end.');
      };
      queue().setProviderTurnActive(target, true);

      const waiting = await check();
      const before = Date.now();
      await runEnded(waiting);
      const rearmed = (await service.allActivities()).find(
        ({ id }) => id === waiting,
      );
      expect(rearmed?.enabled).toBe(true);
      const next = Date.parse(rearmed?.nextRunAt ?? '');
      expect(next).toBeGreaterThanOrEqual(before + 5 * 60_000);
      expect(next).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
      expect(await service.delete({ id: waiting })).toMatchObject({ ok: true });

      const turnedOff = await check();
      mockChat.duringUsageRead = async (): Promise<void> => {
        mockChat.duringUsageRead = undefined;
        expect(
          await service.update({ id: turnedOff, enabled: true }),
        ).toMatchObject({ ok: true });
        expect(
          await service.update({ id: turnedOff, enabled: false }),
        ).toMatchObject({ ok: true });
      };
      await runEnded(turnedOff);
      expect(
        (await service.allActivities()).find(({ id }) => id === turnedOff),
      ).toMatchObject({ enabled: false });
      expect(queue().dispatches).toEqual([]);
    });
  });

  it.each([
    ['resends the prompt the person typed here', true],
    ['nudges with Continue', false],
  ])(
    'CAN-8555 a local Resume that %s is not the person’s message',
    async (_label, resends) => {
      mockChat.tab = chatTab(target.chatId);
      if (!resends)
        mockChat.tab = {
          ...mockChat.tab,
          messages: [
            ...mockChat.tab.messages,
            {
              id: 'answer',
              role: 'assistant',
              timestamp: Date.now() - 90_000,
              blocks: [{ type: 'text', text: 'Looking at it.' }],
            },
          ],
        } as unknown as PersistedChatTab;
      await inProcess(async ({ resume, registry }) => {
        await registry.recordUsageLimitedChat(limitedEntry(target));
        const memory = await import('../bots/memory-session');
        memory.markLocalPersonBotMessage({
          ...target,
          userMessageId: WATCHER_TURN,
        });
        mockChat.personMarked = [];

        expect(
          await resume.handleResumeUsageLimitedChats(
            {
              targets: [target],
              requireClearUsageFor: await shownInterruption(resume),
            },
            () => null,
            undefined,
            LOCAL_WINDOW,
          ),
        ).toEqual({ resumedCount: 1, failedTargets: [] });
        await queue().flush();
        const dispatched = queue().dispatches[0]?.request;
        if (!dispatched) throw new Error('The Resume did not start.');
        expect(dispatched.autoResume?.resendsUserMessage).toBe(resends);
        expect(dispatched.initiationSource).toBe('automation');
        expect(mockChat.personMarked).toEqual([]);
      });
    },
  );

  it.each([
    ['the chat switches to the terminal', 'mode'],
    ['a newer limit replaces the interruption', 'binding'],
  ] as const)(
    'CAN-8555 %s during the final reads: the Resume is refused and keeps the record',
    async (_label, change) => {
      mockChat.tab = chatTab(target.chatId);
      await inProcess(async ({ resume, registry }) => {
        const entry = limitedEntry(target);
        await registry.recordUsageLimitedChat(entry);
        const interruption = await shownInterruption(resume);
        const replaced = { ...entry, detectedAt: entry.detectedAt + 1_000 };
        const readRegistry = registry.readUsageLimitedChats;
        let armed = false;
        const readSpy = jest
          .spyOn(registry, 'readUsageLimitedChats')
          .mockImplementation(async (strict) => {
            if (armed) {
              armed = false;
              if (change === 'mode')
                mockChat.tab = {
                  ...chatTab(target.chatId),
                  interfaceMode: 'claude-code',
                };
              else await registry.recordUsageLimitedChat(replaced);
            }
            return readRegistry(strict);
          });
        mockChat.duringUsageRead = (): Promise<void> => {
          armed = true;
          return Promise.resolve();
        };

        try {
          expect(
            await resume.handleResumeUsageLimitedChats(
              { targets: [target], requireClearUsageFor: interruption },
              () => null,
              undefined,
              LOCAL_WINDOW,
            ),
          ).toEqual({ resumedCount: 0, failedTargets: [target] });
        } finally {
          readSpy.mockRestore();
        }
        expect(mockChat.composerSends).toEqual([]);
        expect(queue().dispatches).toEqual([]);
        expect(mockChat.bannerClears).toBe(0);
        expect(await registry.readUsageLimitedChats(true)).toEqual([
          change === 'mode' ? entry : replaced,
        ]);
      });
    },
  );

  it.each([
    ['the chat switches to the terminal', 'mode'],
    ['a newer limit replaces the interruption', 'binding'],
  ] as const)(
    'CAN-8555 %s after its read resolved while the tab page read is pending: the Resume is refused and keeps the record',
    async (_label, change) => {
      mockChat.tab = chatTab(target.chatId);
      await inProcess(async ({ resume, registry }) => {
        const entry = limitedEntry(target);
        await registry.recordUsageLimitedChat(entry);
        const interruption = await shownInterruption(resume);
        const replaced = { ...entry, detectedAt: entry.detectedAt + 1_000 };
        const readRegistry = registry.readUsageLimitedChats;
        let registryRead: Promise<unknown> | undefined;
        let watchRegistry = false;
        const readSpy = jest
          .spyOn(registry, 'readUsageLimitedChats')
          .mockImplementation((strict) => {
            const read = readRegistry(strict);
            if (watchRegistry) {
              watchRegistry = false;
              registryRead = read;
            }
            return read;
          });
        mockChat.duringUsageRead = (): Promise<void> => {
          watchRegistry = true;
          mockChat.duringTabPageRead = async (): Promise<void> => {
            await Promise.resolve();
            if (!registryRead) throw new Error('No final registry read.');
            await registryRead;
            if (change === 'mode')
              mockChat.tab = {
                ...chatTab(target.chatId),
                interfaceMode: 'claude-code',
              };
            else await registry.recordUsageLimitedChat(replaced);
          };
          return Promise.resolve();
        };

        try {
          expect(
            await resume.handleResumeUsageLimitedChats(
              { targets: [target], requireClearUsageFor: interruption },
              () => null,
              undefined,
              LOCAL_WINDOW,
            ),
          ).toEqual({ resumedCount: 0, failedTargets: [target] });
        } finally {
          readSpy.mockRestore();
        }
        expect(registryRead).toBeDefined();
        expect(mockChat.composerSends).toEqual([]);
        expect(queue().dispatches).toEqual([]);
        expect(mockChat.bannerClears).toBe(0);
        expect(await registry.readUsageLimitedChats(true)).toEqual([
          change === 'mode' ? entry : replaced,
        ]);
      });
    },
  );

  it('CAN-8555 a repeat of the same interruption adds no prompt', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      const interruption = await shownInterruption(resume);
      const request = {
        targets: [target],
        requireClearUsageFor: interruption,
      };
      const results = await Promise.all([
        resume.handleResumeUsageLimitedChats(request, () => null),
        resume.handleResumeUsageLimitedChats(request, () => null),
      ]);
      expect(results).toEqual([
        { resumedCount: 1, failedTargets: [] },
        { resumedCount: 1, failedTargets: [] },
      ]);
      expect(
        await resume.handleResumeUsageLimitedChats(request, () => null),
      ).toEqual({ resumedCount: 0, failedTargets: [target] });
      await queue().flush();
      expect(mockChat.composerSends).toHaveLength(1);
      expect(queue().dispatches).toHaveLength(1);
    });
  });

  it('CAN-8555 a Stop during the send’s preparation keeps the record and notice', async () => {
    mockChat.tab = chatTab(target.chatId);
    mockQueue.harness = createQueueHarness({
      beginTurnPreparation: () => ({
        cancelled: true,
        finish: (): void => undefined,
      }),
    });
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const interruption = await shownInterruption(resume);

      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
          undefined,
          LOCAL_WINDOW,
        ),
      ).toEqual({ resumedCount: 0, failedTargets: [target] });
      await queue().flush();
      expect(mockChat.composerSends).toHaveLength(1);
      expect(queue().dispatches).toEqual([]);
      expect(
        queue()
          .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
          .flatMap((snapshot) => snapshot.queue),
      ).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
      expect(mockChat.bannerClears).toBe(0);
      expect(await shownInterruption(resume)).toEqual(interruption);
    });
  });

  it('CAN-8555 a Stop during a local Resume’s preparation keeps the driver a same-device send set and marks nothing', async () => {
    mockChat.tab = chatTab(target.chatId);
    mockQueue.harness = createQueueHarness({
      beginTurnPreparation: () => ({
        cancelled: true,
        finish: (): void => undefined,
      }),
    });
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const interruption = await shownInterruption(resume);
      const drivers = await import('../remote-control/host/chat-drivers');
      const memory = await import('../bots/memory-session');
      drivers.noteChatDriver(target.chatId, 'controller-studio');
      memory.markLocalPersonBotMessage({
        ...target,
        userMessageId: WATCHER_TURN,
      });
      mockChat.personMarked = [];
      mockChat.afterSend = (): Promise<void> => {
        drivers.noteChatDriver(target.chatId, null);
        return Promise.resolve();
      };

      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
          undefined,
          LOCAL_WINDOW,
        ),
      ).toEqual({ resumedCount: 0, failedTargets: [target] });
      expect(mockChat.composerSends).toHaveLength(1);
      expect(drivers.chatDriver(target.chatId)).toBeNull();
      expect(mockChat.personMarked).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
      expect(mockChat.bannerClears).toBe(0);
      expect(await shownInterruption(resume)).toEqual(interruption);
    });
  });

  it('CAN-8555 a follow-up queued behind the running turn during the usage read refuses the Resume and keeps both', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      mockChat.activeSessions = [{ ...target, turnActive: true }];
      const interruption = await shownInterruption(resume);
      queue().setProviderTurnActive(target, true);
      mockChat.duringUsageRead = async (): Promise<void> => {
        await queue().service.submit(
          queuedRequest(target, 'follow-up', 'Also check CI.'),
          'desktop',
        );
      };

      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
        ),
      ).toEqual({ resumedCount: 0, failedTargets: [target] });
      expect(mockChat.composerSends).toEqual([]);
      expect(
        queue()
          .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
          .flatMap((snapshot) => snapshot.queue)
          .map((row) => row.text),
      ).toEqual(['Also check CI.']);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);

      mockChat.duringUsageRead = undefined;
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
        ),
      ).toEqual({ resumedCount: 1, failedTargets: [] });
      expect(mockChat.composerSends).toHaveLength(1);
    });
  });

  it.each([
    ['in the same run', 'same-run'],
    ['after a restart', 'restart'],
    ['after a newer prompt ran ahead of it', 'newer-prompt'],
  ] as const)(
    'CAN-8555 after a failed record clear, a retry %s queues no second Resume and clears the record',
    async (_label, retry) => {
      mockChat.tab = chatTab(target.chatId);
      await inProcess(async ({ resume, registry }) => {
        const entry = limitedEntry(target);
        await registry.recordUsageLimitedChat(entry);
        mockChat.activeSessions = [{ ...target, turnActive: true }];
        const interruption = await shownInterruption(resume);
        queue().setProviderTurnActive(target, true);
        const clear = jest
          .spyOn(registry, 'clearUsageLimitedChat')
          .mockRejectedValueOnce(new Error('The disk is full.'));
        const request = {
          targets: [target],
          requireClearUsageFor: interruption,
        };

        expect(
          await resume.handleResumeUsageLimitedChats(request, () => null),
        ).toEqual({ resumedCount: 1, failedTargets: [] });
        expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
        const queuedIds = (): string[] =>
          queue()
            .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
            .flatMap((snapshot) => snapshot.queue)
            .map((row) => row.id);
        expect(queuedIds()).toHaveLength(1);
        if (retry === 'newer-prompt')
          mockChat.tab = {
            ...chatTab(target.chatId),
            lastAcceptedUserMessageId: 'follow-up',
            messages: [
              ...chatTab(target.chatId).messages,
              {
                id: 'follow-up',
                role: 'user',
                timestamp: Date.now(),
                blocks: [{ type: 'text', text: 'Also check CI.' }],
              },
            ],
          } as unknown as PersistedChatTab;
        if (retry === 'restart') {
          const saved = queue()
            .persisted.flatMap((write) => write.queuedMessages ?? [])
            .at(-1);
          if (!saved) throw new Error('The queued Resume was not saved.');
          const restarted = createQueueHarness();
          mockQueue.harness = restarted;
          restarted.setProviderTurnActive(target, true);
          mockChat.onRecover = (): void => {
            restarted.service.hydratePersistedInput(
              saved.request,
              saved.id,
              saved.origin,
              saved.enqueuedAtMs,
            );
          };
        }

        expect(
          await resume.handleResumeUsageLimitedChats(request, () => null),
        ).toEqual({ resumedCount: 1, failedTargets: [] });
        expect(mockChat.composerSends).toHaveLength(1);
        expect(queuedIds()).toHaveLength(1);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
        clear.mockRestore();
      });
    },
  );

  const stopsFirstPreparation = (): QueueHarness => {
    let stops = 1;
    return createQueueHarness({
      beginTurnPreparation: () => {
        stops -= 1;
        return { cancelled: stops >= 0, finish: (): void => undefined };
      },
    });
  };

  it.each([
    ['the transcript accepted it', true],
    ['the transcript has no receipt', false],
  ])(
    'CAN-8555 after a Stop cancelled a Resume and its gate released, a retry when %s sends at most once and clears the record',
    async (_label, accepted) => {
      mockChat.tab = chatTab(target.chatId);
      mockQueue.harness = stopsFirstPreparation();
      await inProcess(async ({ resume, registry }) => {
        await registry.recordUsageLimitedChat(limitedEntry(target));
        const interruption = await shownInterruption(resume);
        const request = {
          targets: [target],
          requireClearUsageFor: interruption,
        };
        expect(
          await resume.handleResumeUsageLimitedChats(request, () => null),
        ).toEqual({ resumedCount: 0, failedTargets: [target] });
        const resumeId = mockChat.composerSends[0]?.request.userMessageId;
        if (!resumeId) throw new Error('The Resume was not sent.');
        queue().finishTurn(target);
        await queue().flush();
        if (accepted)
          mockChat.acceptedMutations = [
            `${target.chatId}:${resumeId}:accepted`,
          ];

        expect(
          await resume.handleResumeUsageLimitedChats(request, () => null),
        ).toEqual({ resumedCount: 1, failedTargets: [] });
        await queue().flush();
        expect(mockChat.composerSends).toHaveLength(accepted ? 1 : 2);
        expect(queue().dispatches.map((d) => d.request.userMessageId)).toEqual(
          accepted ? [] : [resumeId],
        );
        expect(mockChat.composerSends.at(-1)?.request.userMessageId).toBe(
          resumeId,
        );
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    },
  );

  it('CAN-8555 a retry while the Stop that cancelled a Resume still holds its gate is not the Resume admitted', async () => {
    mockChat.tab = chatTab(target.chatId);
    mockQueue.harness = stopsFirstPreparation();
    await inProcess(async ({ resume, registry }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      const interruption = await shownInterruption(resume);
      const request = {
        targets: [target],
        requireClearUsageFor: interruption,
      };
      expect(
        await resume.handleResumeUsageLimitedChats(request, () => null),
      ).toEqual({ resumedCount: 0, failedTargets: [target] });
      const resumeId = mockChat.composerSends[0]?.request.userMessageId;
      if (!resumeId) throw new Error('The Resume was not sent.');
      expect(queue().service.holdsUserMessage(target, resumeId)).toBe(true);
      expect(queue().service.admittedUserMessageIds(target).has(resumeId)).toBe(
        false,
      );

      expect(
        await resume.handleResumeUsageLimitedChats(request, () => null),
      ).toEqual({ resumedCount: 1, failedTargets: [] });
      expect(mockChat.composerSends).toHaveLength(2);
      expect(
        queue()
          .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
          .flatMap((snapshot) => snapshot.queue),
      ).toHaveLength(1);
      expect([...queue().service.admittedUserMessageIds(target)]).toEqual([
        resumeId,
      ]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      queue().finishTurn(target);
      await queue().flush();
      expect(queue().dispatches.map((d) => d.request.userMessageId)).toEqual([
        resumeId,
      ]);
    });
  });

  it('CAN-8555 a send that throws after the transcript accepted the Resume fails the click, keeps its driver and record, and a retry only clears', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const interruption = await shownInterruption(resume);
      const drivers = await import('../remote-control/host/chat-drivers');
      drivers.noteChatDriver(target.chatId, 'controller-studio');
      const request = {
        targets: [target],
        requireClearUsageFor: interruption,
      };
      mockChat.afterSend = (send): Promise<void> => {
        mockChat.afterSend = undefined;
        mockChat.acceptedMutations = [
          `${target.chatId}:${send.userMessageId}:accepted`,
        ];
        return Promise.reject(new Error('The chat could not be saved.'));
      };

      expect(
        await resume.handleResumeUsageLimitedChats(
          request,
          () => null,
          undefined,
          LOCAL_WINDOW,
        ),
      ).toEqual({ resumedCount: 0, failedTargets: [target] });
      expect(mockChat.composerSends).toHaveLength(1);
      expect(drivers.chatDriver(target.chatId)).toBeNull();
      expect(mockChat.personMarked).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);

      expect(
        await resume.handleResumeUsageLimitedChats(request, () => null),
      ).toEqual({ resumedCount: 1, failedTargets: [] });
      expect(mockChat.composerSends).toHaveLength(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
    });
  });

  it.each([
    ['that a restart interrupted is never sent twice', false, 1],
    ['that failed before its hand-off is sent again', true, 2],
  ])(
    'CAN-9964 a Resume with no accepted receipt %s',
    async (_case, failedUnsent, sends) => {
      mockChat.tab = chatTab(target.chatId);
      let dispatches = 0;
      mockQueue.harness = createQueueHarness({
        dispatch: (send) => {
          dispatches += 1;
          if (dispatches > 1) return Promise.resolve();
          mockChat.tab = {
            ...chatTab(target.chatId),
            interruptedTurns: { [send.userMessageId]: {} },
            ...(failedUnsent
              ? { unacceptedTurnEnds: { [send.userMessageId]: 'failed' } }
              : {}),
          };
          return Promise.reject(new Error('The app closed.'));
        },
      });
      await inProcess(async ({ resume, registry }) => {
        await registry.recordUsageLimitedChat(limitedEntry(target));
        const request = {
          targets: [target],
          requireClearUsageFor: await shownInterruption(resume),
        };
        await resume.handleResumeUsageLimitedChats(request, () => null);
        expect(mockChat.composerSends).toHaveLength(1);

        expect(
          await resume.handleResumeUsageLimitedChats(request, () => null),
        ).toEqual({ resumedCount: 1, failedTargets: [] });
        expect(mockChat.composerSends).toHaveLength(sends);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    },
  );

  it.each([
    ['', false],
    [
      ' after a restart, whose interrupted turn its saved prompt links to it,',
      true,
    ],
  ])(
    'CAN-8555 a Resume whose prompt was saved before its send failed%s is sent again under its id by the retry',
    async (_label, restarted) => {
      mockChat.tab = restarted
        ? {
            ...chatTab(target.chatId),
            interruptedTurns: { [WATCHER_TURN]: {} },
          }
        : chatTab(target.chatId);
      let failures = 1;
      const dispatched: string[] = [];
      mockQueue.harness = createQueueHarness({
        dispatch: (send) => {
          if (failures <= 0) {
            dispatched.push(send.userMessageId);
            return Promise.resolve();
          }
          failures -= 1;
          const tab = mockChat.tab;
          if (!tab) throw new Error('No chat.');
          mockChat.tab = {
            ...tab,
            messages: [
              ...tab.messages,
              {
                id: send.userMessageId,
                role: 'user',
                timestamp: Date.now(),
                userMessageSource: 'auto_resume',
                autoResume: send.autoResume,
                blocks: [{ type: 'text', text: send.text }],
              },
              { id: 'failure', role: 'assistant', timestamp: 2, blocks: [] },
            ],
            ...(restarted
              ? {
                  interruptedTurns: {
                    [WATCHER_TURN]: { resumedBy: send.userMessageId },
                  },
                }
              : {}),
          } as unknown as PersistedChatTab;
          return Promise.reject(new Error('The session could not start.'));
        },
      });
      await inProcess(async ({ resume, registry }) => {
        const entry = limitedEntry(target);
        await registry.recordUsageLimitedChat(entry);
        const interruption = await shownInterruption(resume);
        const request = {
          targets: [target],
          requireClearUsageFor: interruption,
        };
        const click = (): ReturnType<
          typeof resume.handleResumeUsageLimitedChats
        > =>
          resume.handleResumeUsageLimitedChats(
            request,
            () => null,
            undefined,
            LOCAL_WINDOW,
          );

        expect(await click()).toEqual({
          resumedCount: 0,
          failedTargets: [target],
        });
        const first = mockChat.composerSends[0]?.request;
        if (!first) throw new Error('The Resume was not sent.');
        expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);

        expect(await click()).toEqual({ resumedCount: 1, failedTargets: [] });
        await queue().flush();
        const retry = mockChat.composerSends[1]?.request;
        expect(retry?.userMessageId).toBe(first.userMessageId);
        expect(retry?.text).toBe(first.text);
        expect(mockChat.composerSends).toHaveLength(2);
        expect(dispatched).toEqual([first.userMessageId]);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    },
  );

  it.each([
    ['a send the chat accepted', false],
    ['a send whose turn hit the limit again', true],
  ])(
    'CAN-8555 %s while the Resume reads usage refuses the Resume and keeps the record',
    async (_label, limitedAgain) => {
      mockChat.tab = chatTab(target.chatId);
      await inProcess(async ({ resume, registry }) => {
        const entry = limitedEntry(target);
        await registry.recordUsageLimitedChat(entry);
        const interruption = await shownInterruption(resume);
        const newer = {
          ...entry,
          detectedAt: entry.detectedAt + 1_000,
          interruptedUserMessageId: 'typed-turn',
        };
        mockChat.duringUsageRead = async (): Promise<void> => {
          mockChat.tab = {
            ...chatTab(target.chatId),
            lastAcceptedUserMessageId: 'typed-turn',
          };
          if (limitedAgain) await registry.recordUsageLimitedChat(newer);
        };

        expect(
          await resume.handleResumeUsageLimitedChats(
            { targets: [target], requireClearUsageFor: interruption },
            () => null,
          ),
        ).toEqual({ resumedCount: 0, failedTargets: [target] });
        expect(mockChat.composerSends).toEqual([]);
        expect(mockChat.bannerClears).toBe(0);
        expect(await registry.readUsageLimitedChats(true)).toEqual([
          limitedAgain ? newer : entry,
        ]);
      });
    },
  );
});

describe.each([
  ['an Orchestrator chat', ORCHESTRATOR],
  ['a Bot chat', BOT],
])(
  'CAN-8413 Resume on the usage-limit notice in %s, across a start',
  (_label, target) => {
    const shownInterruption = (
      resume: App['resume'],
      provider?: 'claude' | 'codex',
    ): Promise<UsageLimitResumeInterruption> =>
      shownInterruptionOf(target, resume, provider);

    it('CAN-9878 an account switch recorded before the scheduler starts still wakes its waiting usage check, once', async () => {
      mockChat.tab = chatTab(target.chatId);
      await inProcess(async ({ resume, registry, automations }) => {
        await registry.recordUsageLimitedChat(limitedEntry(target));
        const interruption = await shownInterruption(resume);
        const accounts = await import('../agents/native-account-change');
        let confirm: ((event: ConfirmedProviderAuthEvent) => void) | undefined;
        accounts.startNativeAccountChangeTracking({
          subscribe: (listener) => {
            confirm = listener;
            return (): undefined => undefined;
          },
          clearRoutingCaches: () => undefined,
        });
        const signIn = (accountEmail: string): void =>
          confirm?.({
            provider: 'claude',
            status: {
              authenticated: true,
              accountLabel: null,
              detail: null,
              error: null,
              accountEmail,
            },
            fingerprint: accountEmail,
            connectSource: 'at_startup',
          });
        signIn(ACCOUNT);
        await accounts.nativeAccountChangeTestSeams.whenIdle();
        signIn('other@example.test');
        await accounts.nativeAccountChangeTestSeams.whenIdle();
        expect(accounts.getNativeAccountChangedAt('claude')).toBeDefined();

        const service = scheduler(automations);
        const created = await service.create({
          name: 'Resume chat when Claude is back',
          schedule: {
            kind: 'one_time',
            runAt: new Date(Date.now() + 10 * 60 * 60_000).toISOString(),
            timezone: 'local',
          },
          action: {
            type: 'worktree_session_prompt',
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
            prompt: 'Continue',
            inputMode: 'typed',
            purpose: 'usage_limit_resume',
            resumeWhen: 'provider_usage_clear',
            usageResumeInterruption: interruption,
          },
        });
        if (!created.ok || !created.activity)
          throw new Error('The usage check was not created.');
        const activityId = created.activity.id;
        const listed = async (): Promise<ScheduledActivityRun[]> =>
          (await service.listRuns({ activityId })).runs;
        await service.start();
        try {
          for (let attempt = 0; attempt < 300; attempt += 1) {
            if ((await listed()).some(({ status }) => status === 'success'))
              break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await queue().flush();
          expect(await listed()).toEqual([
            expect.objectContaining({ status: 'success', manual: false }),
          ]);
          expect(mockChat.composerSends).toHaveLength(1);
          expect(await registry.readUsageLimitedChats(true)).toEqual([]);
        } finally {
          service.stop();
        }
      });
    });

    it.each([
      [
        'nobody changed the check: startup turns it back on once, and it resumes the chat with one prompt',
        'unchanged',
      ],
      [
        'the app restarts again during the turned-on run: the check stays off',
        'twice',
      ],
      ['the person renamed the check during the run: it stays off', 'edited'],
      ['a newer interruption replaced the record: it stays off', 'replaced'],
    ] as const)(
      'CAN-8505 a restart interrupts a usage check’s run, and %s',
      async (_label, change) => {
        mockChat.tab = chatTab(target.chatId);
        const entry = limitedEntry(target);
        const newer: UsageLimitedChatEntry = {
          ...entry,
          detectedAt: entry.detectedAt + 1_000,
          interruptedUserMessageId: 'watcher-newer',
        };
        const quitDuringRun = async (
          service: InstanceType<App['automations']['AutomationsService']>,
          duringRun?: () => Promise<void>,
        ): Promise<void> => {
          const reading = new Promise<void>((resolve) => {
            mockChat.duringUsageRead = async (): Promise<void> => {
              mockChat.duringUsageRead = undefined;
              await duringRun?.();
              resolve();
              await quitDuringRead();
            };
          });
          const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
          if (typeof runDueCheck !== 'function')
            throw new Error('No scheduler tick.');
          await runDueCheck.call(service);
          await reading;
        };
        const activityId = await inProcess(
          async ({ resume, registry, automations }) => {
            await registry.recordUsageLimitedChat(entry);
            const interruption = await shownInterruption(resume);
            const service = scheduler(automations);
            const created = await service.create({
              name: 'Resume chat when Claude is back',
              schedule: {
                kind: 'one_time',
                runAt: new Date(Date.now() + 100).toISOString(),
                timezone: 'local',
              },
              action: {
                type: 'worktree_session_prompt',
                workspaceId: target.projectId,
                worktreeId: target.worktreeId,
                chatId: target.chatId,
                prompt: 'Continue',
                inputMode: 'typed',
                purpose: 'usage_limit_resume',
                resumeWhen: 'provider_usage_clear',
                usageResumeInterruption: interruption,
              },
            });
            if (!created.ok || !created.activity)
              throw new Error('The usage check was not created.');
            const id = created.activity.id;
            await new Promise((resolve) => setTimeout(resolve, 150));
            await quitDuringRun(service, async () => {
              if (change === 'edited')
                expect(
                  await service.update({ id, name: 'Resume this chat later' }),
                ).toMatchObject({ ok: true });
              if (change === 'replaced')
                await registry.recordUsageLimitedChat(newer);
            });
            expect((await service.listRuns({ activityId: id })).runs).toEqual([
              expect.objectContaining({ status: 'running', manual: false }),
            ]);
            return id;
          },
        );
        expect(mockChat.composerSends).toEqual([]);

        const restart = (
          duringRun?: 'quit',
        ): Promise<{
          activity: ScheduledActivity | undefined;
          runs: ScheduledActivityRun[];
        }> =>
          inProcess(async ({ registry, automations }) => {
            mockQueue.harness = createQueueHarness();
            const service = scheduler(automations);
            const reading =
              duringRun === 'quit'
                ? new Promise<void>((resolve) => {
                    mockChat.duringUsageRead = async (): Promise<void> => {
                      mockChat.duringUsageRead = undefined;
                      resolve();
                      await quitDuringRead();
                    };
                  })
                : undefined;
            await service.start();
            try {
              await reading;
              const find = async (): Promise<ScheduledActivity | undefined> =>
                (await service.allActivities()).find(
                  ({ id }) => id === activityId,
                );
              const listed = async (): Promise<ScheduledActivityRun[]> =>
                (await service.listRuns({ activityId })).runs;
              if (change === 'unchanged') {
                for (let attempt = 0; attempt < 300; attempt += 1) {
                  if (
                    (await listed()).some(({ status }) => status === 'success')
                  )
                    break;
                  await new Promise((resolve) => setTimeout(resolve, 10));
                }
                await queue().flush();
                expect(await registry.readUsageLimitedChats(true)).toEqual([]);
              } else if (duringRun === undefined) {
                const kept = change === 'replaced' ? newer : entry;
                const armedAt: unknown = expect.any(Number);
                expect(await registry.readUsageLimitedChats(true)).toEqual([
                  target === ORCHESTRATOR
                    ? { ...kept, usageResumeAutoArmedAt: armedAt }
                    : kept,
                ]);
              }
              return { activity: await find(), runs: await listed() };
            } finally {
              service.stop();
            }
          });
        const interruptedRun: unknown = expect.objectContaining({
          status: 'failure',
          recovered: true,
        });

        if (change === 'unchanged') {
          const { activity, runs } = await restart();
          const resumed = runs.find(({ status }) => status === 'success');
          const interrupted = runs.find(({ status }) => status === 'failure');
          expect(runs).toHaveLength(2);
          expect(interrupted).toEqual(interruptedRun);
          expect(interrupted?.error).toMatch(/interrupted when .+ restarted/);
          expect(resumed).toMatchObject({ manual: false });
          expect(activity).toMatchObject({
            enabled: false,
            usageResumeRestartRearmedRunId: interrupted?.id,
          });
          const ids = new Set(
            mockChat.composerSends.map(({ request }) => request.userMessageId),
          );
          expect(ids.size).toBe(1);
          expect(queue().dispatches).toEqual([
            expect.objectContaining({ fromQueue: false }),
          ]);
          return;
        }
        if (change === 'twice') {
          const first = await restart('quit');
          expect(first.activity).toMatchObject({ enabled: false });
          expect(first.runs).toEqual([
            expect.objectContaining({ status: 'running' }),
            interruptedRun,
          ]);
          const second = await restart();
          expect(second.runs).toEqual([interruptedRun, interruptedRun]);
          expect(second.activity).toMatchObject({
            enabled: false,
            usageResumeRestartRearmedRunId: second.runs[1]?.id,
          });
          expect(mockChat.composerSends).toEqual([]);
          return;
        }
        const { activity, runs } = await restart();
        expect(runs).toEqual([interruptedRun]);
        expect(activity?.enabled).toBe(false);
        expect(activity?.usageResumeRestartRearmedRunId).toBeUndefined();
        expect(mockChat.composerSends).toEqual([]);
      },
    );

    it('CAN-8505 a restart whose recovery history saved but whose state save was refused still turns the interrupted usage check back on, once, on the retry', async () => {
      mockChat.tab = chatTab(target.chatId);
      const activityId = await inProcess(
        async ({ resume, registry, automations }) => {
          await registry.recordUsageLimitedChat(limitedEntry(target));
          const interruption = await shownInterruption(resume);
          const service = scheduler(automations);
          const created = await service.create({
            name: 'Resume chat when Claude is back',
            schedule: {
              kind: 'one_time',
              runAt: new Date(Date.now() + 100).toISOString(),
              timezone: 'local',
            },
            action: {
              type: 'worktree_session_prompt',
              workspaceId: target.projectId,
              worktreeId: target.worktreeId,
              chatId: target.chatId,
              prompt: 'Continue',
              inputMode: 'typed',
              purpose: 'usage_limit_resume',
              resumeWhen: 'provider_usage_clear',
              usageResumeInterruption: interruption,
            },
          });
          if (!created.ok || !created.activity)
            throw new Error('The usage check was not created.');
          const id = created.activity.id;
          await new Promise((resolve) => setTimeout(resolve, 150));
          const reading = new Promise<void>((resolve) => {
            mockChat.duringUsageRead = async (): Promise<void> => {
              mockChat.duringUsageRead = undefined;
              resolve();
              await quitDuringRead();
            };
          });
          const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
          if (typeof runDueCheck !== 'function')
            throw new Error('No scheduler tick.');
          await runDueCheck.call(service);
          await reading;
          expect((await service.listRuns({ activityId: id })).runs).toEqual([
            expect.objectContaining({ status: 'running', manual: false }),
          ]);
          return id;
        },
      );
      expect(mockChat.composerSends).toEqual([]);

      const { activity, runs, refused } = await inProcess(
        async ({ registry, automations }) => {
          mockQueue.harness = createQueueHarness();
          const { CanopyOperationError } = await import('@canopy/core-runtime');
          const port = await import('../lib/daemon-automation-store-route');
          const service = scheduler(automations);
          const commit = port.commitAutomationState;
          let refusedCommit = false;
          const send = jest
            .spyOn(port, 'commitAutomationState')
            .mockImplementation(async (input, edit) => {
              if (!refusedCommit) {
                refusedCommit = true;
                throw new CanopyOperationError({
                  kind: 'unavailable',
                  message: 'The daemon is restarting.',
                  retry: { kind: 'never' },
                });
              }
              return commit(input, edit);
            });
          try {
            try {
              await expect(service.start()).rejects.toMatchObject({
                payload: { kind: 'unavailable' },
              });
            } finally {
              send.mockRestore();
            }
            await service.start();
            await (
              service as unknown as { runDueCheck(): Promise<unknown> }
            ).runDueCheck();
            const listed = async (): Promise<ScheduledActivityRun[]> =>
              (await service.listRuns({ activityId })).runs;
            for (let attempt = 0; attempt < 300; attempt += 1) {
              if ((await listed()).some(({ status }) => status === 'success'))
                break;
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await queue().flush();
            expect(await registry.readUsageLimitedChats(true)).toEqual([]);
            return {
              activity: (await service.allActivities()).find(
                ({ id }) => id === activityId,
              ),
              runs: await listed(),
              refused: refusedCommit,
            };
          } finally {
            service.stop();
          }
        },
      );
      expect(refused).toBe(true);
      const interrupted = runs.find(({ status }) => status === 'failure');
      expect(interrupted).toEqual(
        expect.objectContaining({ status: 'failure', recovered: true }),
      );
      expect(runs).toHaveLength(2);
      expect(runs.find(({ status }) => status === 'success')).toMatchObject({
        manual: false,
      });
      expect(activity).toMatchObject({
        enabled: false,
        usageResumeRestartRearmedRunId: interrupted?.id,
      });
      expect(
        new Set(
          mockChat.composerSends.map(({ request }) => request.userMessageId),
        ).size,
      ).toBe(1);
    });

    it('CAN-8505 a restart whose recovery save landed with its reply and readback lost still turns the interrupted usage check back on, once, on the retry', async () => {
      mockChat.tab = chatTab(target.chatId);
      const activityId = await inProcess(
        async ({ resume, registry, automations }) => {
          await registry.recordUsageLimitedChat(limitedEntry(target));
          const interruption = await shownInterruption(resume);
          const service = scheduler(automations);
          const created = await service.create({
            name: 'Resume chat when Claude is back',
            schedule: {
              kind: 'one_time',
              runAt: new Date(Date.now() + 100).toISOString(),
              timezone: 'local',
            },
            action: {
              type: 'worktree_session_prompt',
              workspaceId: target.projectId,
              worktreeId: target.worktreeId,
              chatId: target.chatId,
              prompt: 'Continue',
              inputMode: 'typed',
              purpose: 'usage_limit_resume',
              resumeWhen: 'provider_usage_clear',
              usageResumeInterruption: interruption,
            },
          });
          if (!created.ok || !created.activity)
            throw new Error('The usage check was not created.');
          const id = created.activity.id;
          await new Promise((resolve) => setTimeout(resolve, 150));
          const reading = new Promise<void>((resolve) => {
            mockChat.duringUsageRead = async (): Promise<void> => {
              mockChat.duringUsageRead = undefined;
              resolve();
              await quitDuringRead();
            };
          });
          const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
          if (typeof runDueCheck !== 'function')
            throw new Error('No scheduler tick.');
          await runDueCheck.call(service);
          await reading;
          expect((await service.listRuns({ activityId: id })).runs).toEqual([
            expect.objectContaining({ status: 'running', manual: false }),
          ]);
          return id;
        },
      );
      expect(mockChat.composerSends).toEqual([]);

      const { activity, runs, landed, refusedReadback } = await inProcess(
        async ({ registry, automations }) => {
          mockQueue.harness = createQueueHarness();
          const { CanopyOperationError } = await import('@canopy/core-runtime');
          const port = await import('../lib/daemon-automation-store-route');
          const service = scheduler(automations);
          const commit = port.commitAutomationState;
          const read = port.readAutomationState;
          let committed = false;
          let refuseReadback = false;
          let readbackRefused = false;
          const unavailable = (): Error =>
            new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon is restarting.',
              retry: { kind: 'never' },
            });
          const send = jest
            .spyOn(port, 'commitAutomationState')
            .mockImplementation(async (input, edit) => {
              const saved = await commit(input, edit);
              if (!committed) {
                committed = true;
                refuseReadback = true;
                throw unavailable();
              }
              return saved;
            });
          const readback = jest
            .spyOn(port, 'readAutomationState')
            .mockImplementation(async () => {
              if (refuseReadback) {
                refuseReadback = false;
                readbackRefused = true;
                throw unavailable();
              }
              return read();
            });
          try {
            try {
              await expect(service.start()).rejects.toMatchObject({
                payload: { kind: 'unavailable' },
              });
            } finally {
              send.mockRestore();
              readback.mockRestore();
            }
            await service.start();
            await (
              service as unknown as { runDueCheck(): Promise<unknown> }
            ).runDueCheck();
            const listed = async (): Promise<ScheduledActivityRun[]> =>
              (await service.listRuns({ activityId })).runs;
            for (let attempt = 0; attempt < 300; attempt += 1) {
              if ((await listed()).some(({ status }) => status === 'success'))
                break;
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await queue().flush();
            expect(await registry.readUsageLimitedChats(true)).toEqual([]);
            return {
              activity: (await service.allActivities()).find(
                ({ id }) => id === activityId,
              ),
              runs: await listed(),
              landed: committed,
              refusedReadback: readbackRefused,
            };
          } finally {
            service.stop();
          }
        },
      );
      expect(landed).toBe(true);
      expect(refusedReadback).toBe(false);
      const interrupted = runs.find(({ status }) => status === 'failure');
      expect(interrupted).toEqual(
        expect.objectContaining({ status: 'failure', recovered: true }),
      );
      expect(runs).toHaveLength(2);
      expect(runs.find(({ status }) => status === 'success')).toMatchObject({
        manual: false,
      });
      expect(activity).toMatchObject({
        enabled: false,
        usageResumeRestartRearmedRunId: interrupted?.id,
      });
      expect(
        new Set(
          mockChat.composerSends.map(({ request }) => request.userMessageId),
        ).size,
      ).toBe(1);
    });
  },
);

it('CAN-8555 the notice’s read keeps a running Orchestrator or Bot chat’s record; a running worktree chat’s is left out', async () => {
  const WORKTREE = {
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'worktree-chat',
  };
  await inProcess(async ({ resume, registry }) => {
    for (const target of [ORCHESTRATOR, BOT, WORKTREE])
      await registry.recordUsageLimitedChat(limitedEntry(target));
    const read = async (target: UsageLimitedChatTarget): Promise<string[]> =>
      (
        await resume.handleListUsageLimitedIdleChats({
          provider: 'claude',
          includeUsageResumeInterruption: true,
          target,
        })
      )
        .flatMap((group) => group.chats)
        .map((chat) => chat.chatId);
    mockChat.activeSessions = [ORCHESTRATOR, BOT, WORKTREE].map((target) => ({
      ...target,
      turnActive: true,
    }));
    expect(await read(ORCHESTRATOR)).toEqual([ORCHESTRATOR.chatId]);
    expect(await read(BOT)).toEqual([BOT.chatId]);
    expect(await read(WORKTREE)).toEqual([]);
    mockChat.activeSessions = [];
    expect(await read(WORKTREE)).toEqual([WORKTREE.chatId]);
  });
});

it('CAN-8555 a Bot turned off in Labs or deleted refuses the Resume before any read and keeps the record', async () => {
  mockChat.tab = chatTab(BOT.chatId);
  await inProcess(async ({ resume, registry }) => {
    const entry = limitedEntry(BOT);
    await registry.recordUsageLimitedChat(entry);
    const interruption: UsageLimitResumeInterruption = {
      provider: 'claude',
      accountEmail: ACCOUNT,
      detectedAt: entry.detectedAt,
      userMessageId: WATCHER_TURN,
    };
    const resumeBot = (): ReturnType<
      typeof resume.handleResumeUsageLimitedChats
    > =>
      resume.handleResumeUsageLimitedChats(
        { targets: [BOT], requireClearUsageFor: interruption },
        () => null,
      );
    mockBots.experimentOn = false;
    expect(await resumeBot()).toEqual({
      resumedCount: 0,
      failedTargets: [BOT],
    });
    mockBots.experimentOn = true;
    mockBots.records = [];
    expect(await resumeBot()).toEqual({
      resumedCount: 0,
      failedTargets: [BOT],
    });
    expect(mockChat.usageReads).toBe(0);
    expect(mockChat.composerSends).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
  });
});

describe("CAN-8555 I3: every writer of a chat's notice names the interruption it acts on", () => {
  type RendererWindow = {
    banner: typeof BannerStoreModule;
    tabs: typeof TabUtilsModule;
    plan: typeof PlanModule;
  };
  let loadedWindow:
    | (RendererWindow & { registerEmptyChatStore: () => void })
    | undefined;
  const openWindow = async (): Promise<RendererWindow> => {
    if (loadedWindow === undefined)
      await jest.isolateModulesAsync(async () => {
        const ref = await import('../../renderer/src/stores/chat/store-ref');
        const { create } = await import('zustand');
        loadedWindow = {
          registerEmptyChatStore: (): void =>
            ref.registerChatStoreApi(
              create(() => ({
                worktreeChats: {},
                chatStateSync: {},
              })) as unknown as Parameters<typeof ref.registerChatStoreApi>[0],
            ),
          banner:
            await import('../../renderer/src/stores/aiCreditsBannerStore'),
          tabs: await import('../../renderer/src/stores/chat/tab-utils'),
          plan: await import('../../renderer/src/lib/usageLimitResumePlan'),
        };
      });
    if (loadedWindow === undefined) throw new Error('window not opened');
    loadedWindow.registerEmptyChatStore();
    const { useAiCreditsBannerStore } = loadedWindow.banner;
    useAiCreditsBannerStore.setState(
      useAiCreditsBannerStore.getInitialState(),
      true,
    );
    return loadedWindow;
  };
  const noticeTarget = {
    projectId: ORCHESTRATOR.projectId,
    worktreeId: 'w',
    chatId: 'c',
  };
  const noticeIn = (
    win: RendererWindow,
  ): BannerStoreModule.UsageLimitBannerInfo | undefined =>
    win.banner.useAiCreditsBannerStore.getState().usageLimitByChat[
      win.banner.chatBannerKey(noticeTarget)
    ];
  const limitIn = (
    win: RendererWindow,
    interruptedTurnId: string,
    resetsAt = 5_000,
  ): void =>
    win.banner.useAiCreditsBannerStore.getState().setUsageLimit(noticeTarget, {
      provider: 'claude',
      resetsAt,
      interruptedTurnId,
    });
  const RESUMED_TURN = 'resume-turn';

  const startedOrders = [
    'no newer limit',
    'the started turn’s own limit arrives first',
    'the started turn’s own limit arrives after',
    'a saved notice without a turn',
  ] as const;
  it.each(startedOrders)('I3 writer table A: %s', async (order) => {
    const win = await openWindow();
    if (order === 'a saved notice without a turn') {
      win.banner.useAiCreditsBannerStore
        .getState()
        .setUsageLimit(noticeTarget, { provider: 'claude', resetsAt: 5_000 });
    } else {
      limitIn(win, WATCHER_TURN);
    }
    if (order === 'the started turn’s own limit arrives first')
      limitIn(win, RESUMED_TURN, 9_000);
    win.tabs.clearUsageLimitBannerForDispatchedUserMessage(
      noticeTarget.projectId,
      noticeTarget.worktreeId,
      noticeTarget.chatId,
      () => undefined,
      { kind: 'turn_started', turnId: RESUMED_TURN },
    );
    if (order === 'the started turn’s own limit arrives after')
      limitIn(win, RESUMED_TURN, 9_000);
    expect(noticeIn(win)?.interruptedTurnId).toBe(
      order === 'no newer limit' || order === 'a saved notice without a turn'
        ? undefined
        : RESUMED_TURN,
    );
    expect(noticeIn(win) === undefined).toBe(
      order === 'no newer limit' || order === 'a saved notice without a turn',
    );
  });

  const answeredRows = (
    ['the interruption it read', 'no notice'] as const
  ).flatMap((read) =>
    (
      [
        'unchanged',
        'a newer interruption on the same reset',
        'a newer interruption on a new reset',
        'cleared by an acceptance',
      ] as const
    ).map((meanwhile) => [read, meanwhile] as const),
  );
  it.each(answeredRows)(
    'I3 writer table B: an action that read %s, then %s',
    async (read, meanwhile) => {
      const win = await openWindow();
      if (read === 'the interruption it read') limitIn(win, WATCHER_TURN);
      const answered = noticeIn(win);
      if (meanwhile === 'a newer interruption on the same reset')
        limitIn(win, 'user-turn-2');
      if (meanwhile === 'a newer interruption on a new reset')
        limitIn(win, 'user-turn-2', 9_000);
      if (meanwhile === 'cleared by an acceptance')
        win.tabs.clearUsageLimitBannerForDispatchedUserMessage(
          noticeTarget.projectId,
          noticeTarget.worktreeId,
          noticeTarget.chatId,
          () => undefined,
          { kind: 'turn_started', turnId: RESUMED_TURN },
        );
      const newer = meanwhile.startsWith('a newer interruption');
      const same =
        meanwhile === 'unchanged' ||
        (read === 'no notice' && meanwhile === 'cleared by an acceptance');
      expect(win.plan.isSameUsageLimitNotice(noticeIn(win), answered)).toBe(
        same,
      );
      win.tabs.clearResumedChatUsageLimitBanner(noticeTarget, answered);
      expect(noticeIn(win)?.interruptedTurnId).toBe(
        newer ? 'user-turn-2' : undefined,
      );
    },
  );

  const pressedInterruption: UsageLimitResumeInterruption = {
    provider: 'claude',
    accountEmail: ACCOUNT,
    detectedAt: 1_000,
    userMessageId: WATCHER_TURN,
  };
  const RESET_PASSED = 'Your limit has reset. Send a message to continue.';
  const sendRows = [
    [
      'accepted, nothing changed meanwhile',
      1,
      'unchanged',
      { kind: 'accepted' },
    ],
    [
      'accepted, a newer interruption arrived in flight',
      1,
      'a newer interruption',
      { kind: 'accepted' },
    ],
    [
      'refused, nothing changed meanwhile',
      0,
      'unchanged',
      { kind: 'refused', reply: { kind: 'status', text: RESET_PASSED } },
    ],
    [
      'refused, a newer interruption arrived in flight',
      0,
      'a newer interruption',
      { kind: 'stale' },
    ],
  ] as const;
  it.each(sendRows)(
    'I3 send table: %s',
    async (_name, resumedCount, meanwhile, outcome) => {
      const win = await openWindow();
      limitIn(win, WATCHER_TURN);
      const pressed = noticeIn(win);
      const requests: ResumeUsageLimitedChatsRequest[] = [];
      const sent = await win.plan.sendUsageLimitResume({
        target: noticeTarget,
        interruption: pressedInterruption,
        resume: (request) => {
          requests.push(request);
          if (meanwhile === 'a newer interruption') limitIn(win, 'user-turn-2');
          return Promise.resolve({ resumedCount });
        },
        clearPressedNotice: () =>
          win.tabs.clearResumedChatUsageLimitBanner(noticeTarget, pressed),
        stillCurrent: () =>
          win.plan.isSameUsageLimitNotice(noticeIn(win), pressed),
      });
      expect(sent).toEqual(outcome);
      expect(requests).toEqual([
        {
          targets: [expect.objectContaining(noticeTarget)],
          requireClearUsageFor: pressedInterruption,
        },
      ]);
      expect(noticeIn(win)?.interruptedTurnId).toBe(
        meanwhile === 'a newer interruption'
          ? 'user-turn-2'
          : resumedCount === 1
            ? undefined
            : WATCHER_TURN,
      );
    },
  );

  const refusalRows = (
    [
      ['an Orchestrator chat', ORCHESTRATOR, 'its interruption was replaced'],
      ['a Bot chat', BOT, 'its interruption was replaced'],
      ['a Bot chat', BOT, 'the Bots experiment is off'],
      ['a Bot chat', BOT, 'the Bot was deleted'],
      ['an Orchestrator chat', ORCHESTRATOR, 'it is in the terminal interface'],
      ['a Bot chat', BOT, 'it is in the terminal interface'],
    ] as const
  ).flatMap(
    (row) =>
      [
        [...row, 'the click is still current'] as const,
        [...row, 'a newer interruption arrived meanwhile'] as const,
      ] as const,
  );
  it.each(refusalRows)(
    'I3 send table: main refuses %s because %s, and %s → the notice stays',
    async (_label, target, why, meanwhile) => {
      const win = await openWindow();
      const setNotice = (interruptedTurnId: string): void =>
        win.banner.useAiCreditsBannerStore.getState().setUsageLimit(target, {
          provider: 'claude',
          resetsAt: RESETS_AT,
          interruptedTurnId,
        });
      setNotice(WATCHER_TURN);
      const key = win.banner.chatBannerKey(target);
      const shown = (): BannerStoreModule.UsageLimitBannerInfo | undefined =>
        win.banner.useAiCreditsBannerStore.getState().usageLimitByChat[key];
      const pressed = shown();
      mockChat.tab =
        why === 'it is in the terminal interface'
          ? { ...chatTab(target.chatId), interfaceMode: 'claude-code' }
          : chatTab(target.chatId);
      const current = meanwhile === 'the click is still current';
      await inProcess(async ({ resume, registry }) => {
        const entry = limitedEntry(target);
        await registry.recordUsageLimitedChat(entry);
        const clicked: UsageLimitResumeInterruption = {
          provider: 'claude',
          accountEmail: ACCOUNT,
          detectedAt: entry.detectedAt,
          userMessageId: WATCHER_TURN,
        };
        if (why === 'its interruption was replaced')
          await registry.recordUsageLimitedChat({
            ...entry,
            detectedAt: entry.detectedAt + 1_000,
            interruptedUserMessageId: 'user-turn-2',
          });
        if (why === 'the Bots experiment is off') mockBots.experimentOn = false;
        if (why === 'the Bot was deleted') mockBots.records = [];
        const sent = await win.plan.sendUsageLimitResume({
          target,
          interruption: clicked,
          resume: async (request) => {
            const response = await resume.handleResumeUsageLimitedChats(
              request,
              () => null,
            );
            if (!current) setNotice('user-turn-2');
            return response;
          },
          clearPressedNotice: () =>
            win.tabs.clearResumedChatUsageLimitBanner(target, pressed),
          stillCurrent: () => win.plan.isSameUsageLimitNotice(shown(), pressed),
        });
        expect(sent).toEqual(
          current
            ? { kind: 'refused', reply: { kind: 'status', text: RESET_PASSED } }
            : { kind: 'stale' },
        );
        expect(mockChat.sent).toEqual([]);
        expect(await registry.readUsageLimitedChats(true)).toHaveLength(1);
      });
      expect(shown()?.interruptedTurnId).toBe(
        current ? WATCHER_TURN : 'user-turn-2',
      );
    },
  );

  it('I3 send table: a worktree chat whose resume main refused keeps develop’s failure', async () => {
    const win = await openWindow();
    const target = { projectId: 'workspace-1', worktreeId: 'w', chatId: 'c' };
    expect(
      await win.plan.sendUsageLimitResume({
        target,
        interruption: pressedInterruption,
        resume: () => Promise.resolve({ resumedCount: 0 }),
        clearPressedNotice: () => undefined,
        stillCurrent: () => true,
      }),
    ).toEqual({
      kind: 'refused',
      reply: {
        kind: 'error',
        text: "Couldn't resume this chat. Switch provider to keep going.",
      },
    });
  });

  it.each([
    ['an Orchestrator chat', ORCHESTRATOR],
    ['a Bot chat', BOT],
  ])(
    'I3 send table: Resume in %s whose turn is running sends, queued behind the turn',
    async (_label, target) => {
      const win = await openWindow();
      const offer = win.plan.usageLimitNoticeResume({
        target,
        terminalBacked: false,
        scheduledSends: true,
        readOnly: false,
      });
      const queues = win.plan.usageLimitResumeQueuesBehindTurn(target, offer);
      expect(queues).toBe(true);
      expect(
        win.plan.usageLimitResumeReadReply(
          pressedInterruption,
          undefined,
          true,
          queues,
          { provider: 'claude', interruptedTurnId: WATCHER_TURN },
        ),
      ).toBe('current');
      win.banner.useAiCreditsBannerStore.getState().setUsageLimit(target, {
        provider: 'claude',
        resetsAt: RESETS_AT,
        interruptedTurnId: WATCHER_TURN,
      });
      const key = win.banner.chatBannerKey(target);
      const shown = (): BannerStoreModule.UsageLimitBannerInfo | undefined =>
        win.banner.useAiCreditsBannerStore.getState().usageLimitByChat[key];
      const pressed = shown();
      const requests: ResumeUsageLimitedChatsRequest[] = [];
      const sent = await win.plan.sendUsageLimitResume({
        target,
        interruption: pressedInterruption,
        resume: (request) => {
          requests.push(request);
          return Promise.resolve({ resumedCount: 1 });
        },
        clearPressedNotice: () =>
          win.tabs.clearResumedChatUsageLimitBanner(target, pressed),
        stillCurrent: () => win.plan.isSameUsageLimitNotice(shown(), pressed),
      });
      expect(sent).toEqual({ kind: 'accepted' });
      expect(requests).toEqual([
        {
          targets: [expect.objectContaining(target)],
          requireClearUsageFor: pressedInterruption,
        },
      ]);
      expect(shown()).toBeUndefined();
    },
  );

  it('I3: a replacement interruption under the earlier notice sends nothing and keeps the notice', async () => {
    const win = await openWindow();
    win.banner.useAiCreditsBannerStore.getState().setUsageLimit(BOT, {
      provider: 'claude',
      resetsAt: RESETS_AT,
      interruptedTurnId: WATCHER_TURN,
    });
    const key = win.banner.chatBannerKey(BOT);
    const shown = (): BannerStoreModule.UsageLimitBannerInfo | undefined =>
      win.banner.useAiCreditsBannerStore.getState().usageLimitByChat[key];
    const pressed = shown();
    const replacement: UsageLimitResumeInterruption = {
      ...pressedInterruption,
      detectedAt: 2_000,
      userMessageId: 'user-turn-2',
    };
    const requests: ResumeUsageLimitedChatsRequest[] = [];
    const clicks: [
      UsageLimitResumeInterruption,
      UsageLimitResumeInterruption | undefined,
      boolean,
    ][] = [
      [pressedInterruption, replacement, false],
      [replacement, replacement, false],
      [replacement, undefined, true],
    ];
    for (const [shownInterruption, read, running] of clicks) {
      const reply = win.plan.usageLimitResumeReadReply(
        shownInterruption,
        read,
        running,
        true,
        pressed,
      );
      expect(reply).toBe('stale');
      if (reply !== 'current') continue;
      await win.plan.sendUsageLimitResume({
        target: BOT,
        interruption: read ?? shownInterruption,
        resume: (request) => {
          requests.push(request);
          return Promise.resolve({ resumedCount: 1 });
        },
        clearPressedNotice: () =>
          win.tabs.clearResumedChatUsageLimitBanner(BOT, pressed),
        stillCurrent: () => win.plan.isSameUsageLimitNotice(shown(), pressed),
      });
    }
    expect(requests).toEqual([]);
    expect(shown()).toEqual(pressed);
  });

  it('I3: a turn’s limit event names its interruption, and a repeat changes nothing', async () => {
    const win = await openWindow();
    limitIn(win, WATCHER_TURN);
    const first = noticeIn(win);
    limitIn(win, WATCHER_TURN);
    expect(noticeIn(win)).toBe(first);
    win.banner.useAiCreditsBannerStore
      .getState()
      .setUsageLimit(noticeTarget, { provider: 'claude', resetsAt: 5_000 });
    expect(noticeIn(win)).toBe(first);
    limitIn(win, 'user-turn-2');
    expect(noticeIn(win)?.interruptedTurnId).toBe('user-turn-2');
  });

  it.each([
    ['turn A', 'turn B is interrupted in the same quota window', true],
    ['turn A', 'turn A repeats its limit', false],
    ['turn A', 'a saved notice without a turn on the same reset', false],
    ['a notice without a turn', 'a repeat without a turn', false],
  ] as const)(
    'I3 dismissal: dismiss the notice for %s, then %s: shown %s',
    async (dismissed, meanwhile, shown) => {
      const win = await openWindow();
      const store = win.banner.useAiCreditsBannerStore;
      const turnless = (): void =>
        store
          .getState()
          .setUsageLimit(noticeTarget, { provider: 'claude', resetsAt: 5_000 });
      if (dismissed === 'turn A') limitIn(win, 'user-turn-a');
      else turnless();
      const first = noticeIn(win);
      if (first === undefined) throw new Error('no notice');
      store.getState().dismissUsageLimit(noticeTarget, first.dismissKey);
      const visible = (): boolean =>
        win.banner.selectVisibleUsageLimitBanner(
          store.getState(),
          noticeTarget,
        ) !== null;
      expect(visible()).toBe(false);
      if (meanwhile === 'turn B is interrupted in the same quota window')
        limitIn(win, 'user-turn-b');
      if (meanwhile === 'turn A repeats its limit') limitIn(win, 'user-turn-a');
      if (
        meanwhile === 'a saved notice without a turn on the same reset' ||
        meanwhile === 'a repeat without a turn'
      )
        turnless();
      expect(visible()).toBe(shown);
      if (shown) expect(noticeIn(win)?.interruptedTurnId).toBe('user-turn-b');
    },
  );

  it.each([
    ['Orchestrator', 'claude', 'canopy', true, false, false],
    ['Orchestrator', 'claude', 'auto', true, true, false],
    ['Orchestrator', 'claude', 'claude-code', false, true, true],
    ['Bot', 'claude', 'claude-code', false, true, true],
    ['Bot', 'claude', 'claude-code, read-only tab', false, true, false],
    [
      'Orchestrator',
      'claude',
      'claude-code, read-only tab',
      false,
      true,
      false,
    ],
    ['Bot', 'codex', 'canopy', true, false, false],
    ['Bot', 'claude', 'canopy, no automations', false, false, true],
    ['worktree', 'claude', 'claude-code', false, false, false],
    ['worktree', 'claude', 'canopy', true, false, false],
    ['legacy Orchestrator slot', 'claude', 'canopy', false, false, false],
  ] as const)(
    'a %s chat on %s in the %s interface: Resume %s, needs a send %s, guidance %s',
    async (kind, provider, mode, resume, needsSend, guidance) => {
      const { resolveComposerWorkflowGates } =
        await import('../../renderer/src/components/chat/composer-workflow-gates');
      const { usageLimitNoticeResume } =
        await import('../../renderer/src/lib/usageLimitResumePlan');
      const target =
        kind === 'Orchestrator'
          ? ORCHESTRATOR
          : kind === 'Bot'
            ? BOT
            : kind === 'worktree'
              ? { projectId: 'workspace-1', worktreeId: 'w' }
              : { projectId: 'app-advisor', worktreeId: 'global' };
      const interfaceMode =
        mode === 'canopy, no automations'
          ? 'canopy'
          : mode === 'claude-code, read-only tab'
            ? 'claude-code'
            : mode;
      const gates = resolveComposerWorkflowGates({
        providerType: provider,
        interfaceMode,
        projectId: target.projectId,
        capabilities: {
          automations: mode !== 'canopy, no automations',
        } as unknown as Parameters<
          typeof resolveComposerWorkflowGates
        >[0]['capabilities'],
      });
      expect(
        usageLimitNoticeResume({
          target,
          terminalBacked: interfaceMode !== 'canopy',
          scheduledSends: gates.scheduledSends,
          readOnly: mode === 'claude-code, read-only tab',
        }),
      ).toEqual({ resume, needsSend, sendToContinue: guidance });
    },
  );

  const mountedText = async (element: ReactElement): Promise<string> => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><div id="root"></div>');
    const scope = globalThis as Record<string, unknown>;
    const keys = [
      'window',
      'document',
      'navigator',
      'HTMLElement',
      'IS_REACT_ACT_ENVIRONMENT',
    ] as const;
    const saved = keys.map((key) => [key, scope[key]] as const);
    scope.window = dom.window;
    scope.document = dom.window.document;
    scope.navigator = dom.window.navigator;
    scope.HTMLElement = dom.window.HTMLElement;
    scope.IS_REACT_ACT_ENVIRONMENT = true;
    try {
      const { act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const container = dom.window.document.getElementById('root');
      if (container === null) throw new Error('no root');
      const root = createRoot(container);
      act(() => {
        root.render(element);
      });
      const text = container.textContent ?? '';
      act(() => {
        root.unmount();
      });
      return text;
    } finally {
      for (const [key, value] of saved) scope[key] = value;
      dom.window.close();
    }
  };

  const savedRows = (
    [
      ['a restored notice', 'saved-turn', 'its own turn'],
      ['a restored notice', 'saved-turn', 'a later turn'],
      ['no notice in this window', 'saved-turn', 'its own turn'],
      ['no notice in this window', 'saved-turn', 'a later turn'],
      ['a restored notice', undefined, 'its own turn'],
    ] as const
  ).map(([shown, savedTurn, started]) => [shown, savedTurn, started] as const);
  it.each(savedRows)(
    'I2: %s of a saved notice stamped %s, then the acceptance of %s',
    async (shown, savedTurn, started) => {
      const saved = {
        provider: 'claude' as const,
        message: 'Usage limit reached',
        detectedAt: 1,
        dismissKey: 'usage-limit:claude:saved',
        resetsAt: 5_000,
        ...(savedTurn === undefined ? {} : { interruptedTurnId: savedTurn }),
      };
      const key = `${noticeTarget.projectId}/${noticeTarget.worktreeId}`;
      let state = {
        worktreeChats: {
          [key]: {
            tabs: [
              { id: noticeTarget.chatId, llmProviderUsageLimitBanner: saved },
            ],
          },
        },
        chatStateSync: {},
      };
      const set = (
        update: (current: typeof state) => Partial<typeof state>,
      ): void => {
        state = { ...state, ...update(state) };
      };
      await jest.isolateModulesAsync(async () => {
        const { createElement } = await import('react');
        const banner =
          await import('../../renderer/src/stores/aiCreditsBannerStore');
        const tabs = await import('../../renderer/src/stores/chat/tab-utils');
        const { useRestoredUsageLimitNotice } =
          await import('../../renderer/src/components/chat/useRestoredUsageLimitNotice');
        const notice = (): BannerStoreModule.UsageLimitBannerInfo | undefined =>
          banner.useAiCreditsBannerStore.getState().usageLimitByChat[
            banner.chatBannerKey(noticeTarget)
          ];
        if (shown === 'a restored notice') {
          const Restore = (): null => {
            useRestoredUsageLimitNotice(
              noticeTarget,
              { llmProviderUsageLimitBanner: saved },
              false,
            );
            return null;
          };
          await mountedText(createElement(Restore));
          expect(notice()?.interruptedTurnId).toBe(savedTurn);
        }
        const startedTurn =
          started === 'its own turn' ? 'saved-turn' : 'later-turn';
        tabs.clearUsageLimitBannerForDispatchedUserMessage(
          noticeTarget.projectId,
          noticeTarget.worktreeId,
          noticeTarget.chatId,
          set as unknown as Parameters<
            typeof tabs.clearUsageLimitBannerForDispatchedUserMessage
          >[3],
          { kind: 'turn_started', turnId: startedTurn },
        );
        const kept = savedTurn === startedTurn;
        expect(
          state.worktreeChats[key]?.tabs[0]?.llmProviderUsageLimitBanner,
        ).toEqual(kept ? saved : undefined);
        if (shown === 'a restored notice')
          expect(notice()?.interruptedTurnId).toBe(
            kept ? savedTurn : undefined,
          );
        if (shown === 'a restored notice')
          expect(notice() === undefined).toBe(!kept);
      });
    },
  );

  const TURN_A = { interruptedTurnId: 'turn-a', detectedAt: 1_000 };
  const TURN_B = { interruptedTurnId: 'turn-b', detectedAt: 2_000 };
  it.each([
    ['no notice shown', undefined, TURN_B, true],
    ['a newer interruption on the same reset', TURN_A, TURN_B, true],
    ['an earlier interruption lagging a newer notice', TURN_B, TURN_A, false],
    ['the shown turn', TURN_A, TURN_A, false],
    ['a notice naming no turn', TURN_A, {}, false],
    [
      'another turn whose order is unknown',
      { interruptedTurnId: 'turn-a' },
      TURN_B,
      true,
    ],
  ] as const)(
    'I3: a saved notice for %s replaces the shown one: %s',
    async (_label, shown, saved, replaces) => {
      const win = await openWindow();
      expect(
        win.banner.savedUsageLimitNoticeReplaces(
          shown === undefined
            ? undefined
            : { provider: 'claude', resetsAt: 5_000, ...shown },
          { provider: 'claude', resetsAt: 5_000, ...saved },
        ),
      ).toBe(replaces);
    },
  );

  it.each([
    ['window 1 dismissed turn A, then turn B is saved', 'A dismissed', 'B'],
    ['a live notice for turn B, then a lagging saved turn A', 'B live', 'B'],
  ] as const)(
    'I3: %s: a restore in window 2 shows turn %s',
    async (_label, shown, expected) => {
      const savedTurn = shown === 'A dismissed' ? TURN_B : TURN_A;
      const saved = {
        provider: 'claude' as const,
        message: 'Usage limit reached',
        dismissKey: `usage-limit:claude:${savedTurn.interruptedTurnId}`,
        resetsAt: 5_000,
        ...savedTurn,
      };
      await jest.isolateModulesAsync(async () => {
        const { createElement } = await import('react');
        const banner =
          await import('../../renderer/src/stores/aiCreditsBannerStore');
        const { useRestoredUsageLimitNotice } =
          await import('../../renderer/src/components/chat/useRestoredUsageLimitNotice');
        const store = banner.useAiCreditsBannerStore;
        const live = shown === 'A dismissed' ? TURN_A : TURN_B;
        store.getState().setUsageLimit(noticeTarget, {
          provider: 'claude',
          resetsAt: 5_000,
          ...live,
        });
        if (shown === 'A dismissed') {
          const first =
            store.getState().usageLimitByChat[
              banner.chatBannerKey(noticeTarget)
            ];
          if (first === undefined) throw new Error('no notice');
          store.getState().dismissUsageLimit(noticeTarget, first.dismissKey);
        } else {
          store.getState().setUsageLimit(noticeTarget, {
            provider: 'claude',
            resetsAt: 5_000,
            ...TURN_A,
          });
        }
        const Restore = (): null => {
          useRestoredUsageLimitNotice(
            noticeTarget,
            { llmProviderUsageLimitBanner: saved },
            false,
          );
          return null;
        };
        await mountedText(createElement(Restore));
        const visible = banner.selectVisibleUsageLimitBanner(
          store.getState(),
          noticeTarget,
        );
        expect(visible?.interruptedTurnId).toBe(
          expected === 'B' ? 'turn-b' : 'turn-a',
        );
      });
    },
  );

  it.each([
    ['Bot', 'claude-code', RESETS_AT, 'after'],
    ['Orchestrator', 'claude-code', undefined, 'send'],
    ['Orchestrator', 'canopy', RESETS_AT, null],
  ] as const)(
    'the composer of a %s chat in the %s interface shows the guidance: %s %s',
    async (kind, interfaceMode, resetsAt, guidance) => {
      const chat = kind === 'Orchestrator' ? ORCHESTRATOR : BOT;
      const capabilities = {
        automations: true,
      } as unknown as CanopyCapabilities;
      const { formatUsageLimitTimeLabel } =
        await import('../../renderer/src/lib/usage-limit-time-label');
      const label = formatUsageLimitTimeLabel(resetsAt);
      const { resolveComposerWorkflowGates } =
        await import('../../renderer/src/components/chat/composer-workflow-gates');
      const { USAGE_LIMIT_RESUME_COPY } =
        await import('@canopy/ui-shared/components');
      const offer = usageLimitNoticeResume({
        target: chat,
        terminalBacked: interfaceMode !== 'canopy',
        scheduledSends: resolveComposerWorkflowGates({
          providerType: 'claude',
          interfaceMode,
          projectId: chat.projectId,
          capabilities,
        }).scheduledSends,
        readOnly: false,
      });
      const html = offer.sendToContinue
        ? USAGE_LIMIT_RESUME_COPY.noResumeGuidance(label)
        : '';
      const expected =
        guidance === 'after'
          ? `Your limit resets at ${label ?? ''}. Send a message after that to continue.`
          : guidance === 'send'
            ? 'Send a message after your limit resets to continue.'
            : null;
      if (expected === null) {
        expect(html).not.toContain('Send a message');
      } else {
        expect(html).toContain(expected);
      }
    },
  );
});

it('CAN-8413 a target read offers no record for a Bot that is turned off or deleted', async () => {
  mockChat.tab = chatTab(BOT.chatId);
  await inProcess(async ({ resume, registry }) => {
    await registry.recordUsageLimitedChat(limitedEntry(BOT));
    const readBot = (): ReturnType<
      typeof resume.handleListUsageLimitedIdleChats
    > =>
      resume.handleListUsageLimitedIdleChats({
        provider: 'claude',
        includeUsageResumeInterruption: true,
        target: BOT,
      });
    expect((await readBot()).flatMap((group) => group.chats)).toHaveLength(1);

    mockBots.experimentOn = false;
    expect(await readBot()).toEqual([]);
    mockBots.experimentOn = true;
    mockBots.records = [];
    expect(await readBot()).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toHaveLength(1);
  });
});

describe('CAN-8555 I3: a click compares the interruption it showed, by value', () => {
  const shown: UsageLimitResumeInterruption = {
    provider: 'claude',
    accountEmail: ACCOUNT,
    detectedAt: 1_000,
    userMessageId: WATCHER_TURN,
  };
  const reads = {
    none: undefined,
    same: { ...shown },
    newer: { ...shown, detectedAt: 2_000, userMessageId: 'user-turn-2' },
    'another account': { ...shown, accountEmail: 'other@example.test' },
  } as const;
  const table: [
    'shown' | 'nothing shown',
    keyof typeof reads,
    boolean,
    boolean,
    'busy' | 'stale' | 'current',
  ][] = [
    ['shown', 'none', true, false, 'busy'],
    ['shown', 'none', false, false, 'stale'],
    ['shown', 'same', true, false, 'current'],
    ['shown', 'same', false, false, 'current'],
    ['shown', 'newer', true, false, 'stale'],
    ['shown', 'newer', false, false, 'stale'],
    ['shown', 'another account', false, false, 'stale'],
    ['nothing shown', 'none', true, false, 'busy'],
    ['nothing shown', 'none', false, false, 'current'],
    ['nothing shown', 'same', false, false, 'stale'],
    ['shown', 'none', true, true, 'current'],
    ['shown', 'none', false, true, 'stale'],
    ['shown', 'same', true, true, 'current'],
    ['shown', 'newer', true, true, 'stale'],
    ['nothing shown', 'none', true, true, 'busy'],
  ];
  it.each(table)(
    '%s, read %s, running %s, queues behind the turn %s → %s',
    (shownCase, read, running, queues, reply) => {
      expect(
        usageLimitResumeReadReply(
          shownCase === 'shown' ? shown : undefined,
          reads[read],
          running,
          queues,
          { provider: 'claude', interruptedTurnId: WATCHER_TURN },
        ),
      ).toBe(reply);
    },
  );

  it.each([
    ['an Orchestrator chat', ORCHESTRATOR, false, true],
    ['a Bot chat', BOT, false, true],
    [
      'an Orchestrator chat in the terminal interface',
      ORCHESTRATOR,
      true,
      false,
    ],
    ['a Bot chat in the terminal interface', BOT, true, false],
    [
      'a worktree chat',
      { projectId: 'workspace-1', worktreeId: 'w' },
      false,
      false,
    ],
  ] as const)(
    '%s queues behind a running turn: %s',
    (_label, target, terminalBacked, queues) => {
      const offer = usageLimitNoticeResume({
        target,
        terminalBacked,
        scheduledSends: true,
        readOnly: false,
      });
      expect(usageLimitResumeQueuesBehindTurn(target, offer)).toBe(queues);
      expect(usageLimitResumeQueuesBehindTurn(target, null)).toBe(false);
    },
  );

  const notice = {
    provider: 'claude' as const,
    interruptedTurnId: WATCHER_TURN,
  };
  const lastRead = { chatKey: 'bot/chat', provider: 'claude', notice };
  const keep = {
    queuesBehindTurn: true,
    turnIdle: false,
    chatKey: 'bot/chat',
    provider: 'claude',
    notice,
    lastRead,
  };
  it.each([
    ['the same notice while the turn runs', keep, true],
    ['the chat is idle', { ...keep, turnIdle: true }, false],
    ['a worktree chat', { ...keep, queuesBehindTurn: false }, false],
    ['nothing was read yet', { ...keep, lastRead: null }, false],
    [
      'a newer interruption',
      { ...keep, notice: { ...notice, interruptedTurnId: 'user-turn-2' } },
      false,
    ],
    ['the notice ended', { ...keep, notice: undefined }, false],
    ['another chat', { ...keep, chatKey: 'bot/other' }, false],
    ['another provider', { ...keep, provider: 'codex' }, false],
  ] as const)(
    'keeps the shown interruption when %s: %s',
    (_label, input, kept) => {
      expect(keepsShownUsageLimitInterruption(input)).toBe(kept);
    },
  );
});

describe('CAN-8555 I3: a click acts only from its own live composer, on the notice and offer it showed', () => {
  const notice: UsageLimitNoticeIdentity = {
    provider: 'claude',
    interruptedTurnId: WATCHER_TURN,
  };
  const offerFor = (mode: 'auto' | 'canopy'): UsageLimitNoticeOffer =>
    usageLimitNoticeResume({
      target: BOT,
      terminalBacked: mode !== 'canopy',
      scheduledSends: true,
      readOnly: false,
    });
  const composer = {};
  const clicked: UsageLimitClickDecision = {
    notice,
    offer: offerFor('auto'),
    mount: composer,
  };
  const rows: [
    string,
    boolean,
    UsageLimitClickDecision,
    UsageLimitClickDecision,
  ][] = [
    ['Auto, unchanged', true, clicked, clicked],
    [
      'Auto → Canopy',
      false,
      clicked,
      { ...clicked, offer: offerFor('canopy') },
    ],
    [
      'Canopy → Auto',
      false,
      { ...clicked, offer: offerFor('canopy') },
      clicked,
    ],
    [
      'Claude → Codex',
      false,
      { ...clicked, offer: offerFor('canopy') },
      {
        notice: { ...notice, provider: 'codex' as const },
        offer: offerFor('canopy'),
        mount: composer,
      },
    ],
    [
      'scheduled sends turned off',
      false,
      clicked,
      {
        ...clicked,
        offer: { resume: false, needsSend: true, sendToContinue: true },
      },
    ],
    [
      'the composer unmounted during the usage read',
      false,
      clicked,
      { ...clicked, mount: null },
    ],
    [
      'another composer mount shows the same notice',
      false,
      clicked,
      { ...clicked, mount: {} },
    ],
    [
      'notice ended',
      false,
      clicked,
      { notice: undefined, offer: null, mount: composer },
    ],
    [
      'no notice pressed',
      false,
      { notice: undefined, offer: null, mount: composer },
      { notice: undefined, offer: null, mount: composer },
    ],
  ];
  it.each(rows)('%s → acts %s', (_name, acts, pressed, current) => {
    expect(isSameUsageLimitClickDecision(current, pressed)).toBe(acts);
  });

  it('the composer was removed but its passive effects had not run when the read resolved → sends nothing', async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><div id="root"></div>');
    const scope = globalThis as Record<string, unknown>;
    const keys = [
      'window',
      'document',
      'navigator',
      'HTMLElement',
      'IS_REACT_ACT_ENVIRONMENT',
    ] as const;
    const saved = keys.map((key) => [key, scope[key]] as const);
    scope.window = dom.window;
    scope.document = dom.window.document;
    scope.navigator = dom.window.navigator;
    scope.HTMLElement = dom.window.HTMLElement;
    scope.IS_REACT_ACT_ENVIRONMENT = true;
    try {
      const { act, createElement, useLayoutEffect } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const container = dom.window.document.getElementById('root');
      if (container === null) throw new Error('no root');
      const resume = jest.fn();
      const setStatus = jest.fn();
      let liveMount: RefObject<object | null> | undefined;
      let composerInDom: boolean | undefined;
      const continueClick = (): void => {
        composerInDom = container.querySelector('textarea') !== null;
        if (liveMount === undefined) return;
        const current = { ...pressed, mount: liveMount.current };
        if (!isSameUsageLimitClickDecision(current, pressed)) return;
        resume();
        setStatus('resumed');
      };
      const Composer = (): ReactNode => {
        liveMount = useUsageLimitClickMount();
        return createElement('textarea');
      };
      const ReadReply = ({ shown }: { shown: boolean }): ReactNode => {
        useLayoutEffect(() => {
          if (!shown) continueClick();
        }, [shown]);
        return null;
      };
      const chat = (shown: boolean): ReactElement =>
        createElement(
          'div',
          null,
          shown ? createElement(Composer, { key: 'composer' }) : null,
          createElement(ReadReply, { key: 'read', shown }),
        );
      const root = createRoot(container);
      act(() => {
        root.render(chat(true));
      });
      const pressed: UsageLimitClickDecision = {
        ...clicked,
        mount: liveMount?.current ?? null,
      };
      continueClick();
      expect(resume).toHaveBeenCalledTimes(1);
      resume.mockClear();
      setStatus.mockClear();
      act(() => {
        root.render(chat(false));
      });
      expect(composerInDom).toBe(false);
      expect(resume).not.toHaveBeenCalled();
      expect(setStatus).not.toHaveBeenCalled();
      expect(pressed.notice).toEqual(notice);
      act(() => {
        root.unmount();
      });
    } finally {
      for (const [key, value] of saved) scope[key] = value;
      dom.window.close();
    }
  });
});

it('CAN-9911 a chat whose waiting messages a sign-in holds shows Start now, which stops the chat to send them', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const scope = globalThis as Record<string, unknown>;
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const saved = keys.map((key) => [key, scope[key]] as const);
  scope.window = dom.window;
  scope.document = dom.window.document;
  scope.navigator = dom.window.navigator;
  scope.HTMLElement = dom.window.HTMLElement;
  scope.IS_REACT_ACT_ENVIRONMENT = true;
  const chat = {
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
  };
  let resumeReason = 'provider_sign_in';
  const listUsageLimitedIdleChats = jest.fn(() =>
    Promise.resolve([{ chats: [{ ...chat, resumeReason }] }]),
  );
  const cancel = jest.fn(() => Promise.resolve({}));
  Object.assign(dom.window, {
    api: { listUsageLimitedIdleChats, chat: { cancel } },
  });
  try {
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { QueuedMessagesStallNotice } =
      await import('@canopy/ui-shared/components/chat');
    const container = dom.window.document.getElementById('root');
    if (container === null) throw new Error('no root');
    const Queue = ({ waits }: { waits: boolean }): ReactNode => {
      const startNow = useSignInQueueHold(chat, 'codex', waits);
      return startNow === null
        ? null
        : createElement(QueuedMessagesStallNotice, {
            stall: SIGN_IN_HOLD_STALL,
            message: SIGN_IN_HOLD_MESSAGE,
            onStartNow: startNow,
          });
    };
    const button = (): HTMLButtonElement | null =>
      container.querySelector('[data-testid="queued-messages-start-now"]');
    const root = createRoot(container);
    const show = (waits: boolean): Promise<void> =>
      act(async () => {
        root.render(createElement(Queue, { waits }));
        await Promise.resolve();
      });

    await show(false);
    expect(listUsageLimitedIdleChats).not.toHaveBeenCalled();
    expect(button()).toBeNull();

    await show(true);
    expect(listUsageLimitedIdleChats).toHaveBeenCalledWith({
      provider: 'codex',
      target: chat,
    });
    expect(container.textContent).toContain('A login paused this chat.');
    expect(button()?.textContent).toContain('Start now');
    await act(async () => {
      button()?.click();
      await Promise.resolve();
    });
    expect(cancel.mock.calls).toEqual([[chat]]);

    await show(false);
    expect(button()).toBeNull();
    resumeReason = 'usage_limit';
    await show(true);
    expect(listUsageLimitedIdleChats).toHaveBeenCalledTimes(2);
    expect(button()).toBeNull();
    act(() => {
      root.unmount();
    });
  } finally {
    for (const [key, value] of saved) scope[key] = value;
    dom.window.close();
  }
});

describe('CAN-8413, CAN-8555 and CAN-8505 an Orchestrator or Bot Resume states only what the app confirmed', () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  const readReset = '2026-12-01T12:00:00.000Z';
  const plans = {
    explain: { kind: 'explain' },
    check: { kind: 'check', runAt: readReset },
    schedule: { kind: 'schedule', runAt: readReset },
    resume: { kind: 'resume' },
  } as const satisfies Record<string, UsageLimitResumePlan>;
  const bannerResets = {
    unknown: undefined,
    future: now + 60 * 60_000,
    elapsed: now - 60_000,
  } as const;
  const unconfirmed = { kind: 'reset_unconfirmed' } as const;
  const ahead = (resetAt: number): UsageLimitResumeClickReply => ({
    kind: 'reset_ahead',
    resetAt,
  });
  const terminalTable: [
    keyof typeof plans,
    keyof typeof bannerResets,
    UsageLimitResumeClickReply,
  ][] = [
    ['explain', 'unknown', unconfirmed],
    ['explain', 'future', ahead(bannerResets.future)],
    ['explain', 'elapsed', unconfirmed],
    ['check', 'unknown', unconfirmed],
    ['check', 'future', ahead(bannerResets.future)],
    ['check', 'elapsed', unconfirmed],
    ['schedule', 'unknown', ahead(Date.parse(readReset))],
    ['schedule', 'future', ahead(Date.parse(readReset))],
    ['schedule', 'elapsed', ahead(Date.parse(readReset))],
    ['resume', 'unknown', { kind: 'reset_passed' }],
    ['resume', 'future', { kind: 'reset_passed' }],
    ['resume', 'elapsed', { kind: 'reset_passed' }],
  ];
  const rows = [ORCHESTRATOR, BOT].flatMap((target) =>
    (['native', 'terminal'] as const).flatMap((mode) =>
      terminalTable.map(
        ([plan, banner, reply]) =>
          [
            target === BOT ? 'Bot' : 'Orchestrator',
            mode,
            plan,
            banner,
            target,
            mode === 'terminal' || plan === 'explain' ? reply : undefined,
          ] as const,
      ),
    ),
  );

  it.each(rows)(
    '%s, %s interface, %s plan, %s notice reset',
    (_, mode, plan, banner, target, reply) => {
      expect(
        usageLimitResumeClickReply(
          target,
          plans[plan],
          bannerResets[banner],
          now,
          mode === 'terminal',
        ),
      ).toEqual(reply);
    },
  );

  it('never names a read reset that has passed', () => {
    for (const target of [ORCHESTRATOR, BOT]) {
      expect(
        usageLimitResumeClickReply(
          target,
          { kind: 'schedule', runAt: new Date(now).toISOString() },
          bannerResets.future,
          now,
          true,
        ),
      ).toEqual(unconfirmed);
    }
  });

  it('a failed usage refresh is a check plan: a usage check, or in the terminal interface a passed reset stays unconfirmed', () => {
    const interruption = {
      provider: 'claude',
      accountEmail: ACCOUNT,
      detectedAt: now - 60_000,
      userMessageId: WATCHER_TURN,
    } as const;
    const plan = planUsageLimitResume({
      interruption,
      usage: undefined,
      refreshFailed: true,
      bannerResetAt: bannerResets.elapsed,
      now,
    });
    expect(plan.kind).toBe('check');
    for (const target of [ORCHESTRATOR, BOT]) {
      expect(
        usageLimitResumeClickReply(target, plan, bannerResets.elapsed, now),
      ).toBeUndefined();
      expect(
        usageLimitResumeClickReply(
          target,
          plan,
          bannerResets.elapsed,
          now,
          true,
        ),
      ).toEqual(unconfirmed);
    }
  });

  it('an interruption without an account is an explain plan, named only for a reset still ahead', () => {
    const plan = planUsageLimitResume({
      interruption: {
        provider: 'claude',
        accountEmail: '',
        detectedAt: now - 60_000,
        userMessageId: WATCHER_TURN,
      },
      usage: undefined,
      refreshFailed: false,
      bannerResetAt: bannerResets.future,
      now,
    });
    expect(plan).toEqual({ kind: 'explain' });
    for (const target of [ORCHESTRATOR, BOT]) {
      expect(
        usageLimitResumeClickReply(target, plan, bannerResets.future, now),
      ).toEqual(ahead(bannerResets.future));
    }
  });

  it('a native Codex Orchestrator or Bot chat whose usage is clear goes on to send', () => {
    for (const target of [ORCHESTRATOR, BOT]) {
      const offer = usageLimitNoticeResume({
        target,
        terminalBacked: false,
        scheduledSends: true,
        readOnly: false,
      });
      expect(offer.needsSend).toBe(false);
      expect(
        usageLimitResumeClickReply(
          target,
          plans.resume,
          undefined,
          now,
          offer.needsSend,
        ),
      ).toBeUndefined();
    }
  });

  it('a terminal-interface chat whose usage is clear is told to send a message', () => {
    for (const target of [ORCHESTRATOR, BOT])
      expect(
        usageLimitNoticeResume({
          target,
          terminalBacked: true,
          scheduledSends: true,
          readOnly: false,
        }).needsSend,
      ).toBe(true);
    for (const target of [ORCHESTRATOR, BOT, { projectId: 'workspace-1' }])
      expect(
        usageLimitResumeClickReply(target, plans.resume, undefined, now, true),
      ).toEqual(
        target === ORCHESTRATOR || target === BOT
          ? { kind: 'reset_passed' }
          : undefined,
      );
  });

  it('a worktree chat keeps develop’s schedules: a timed resume at a known reset, a usage check otherwise', () => {
    const worktree = {
      projectId: 'workspace-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
    };
    const interruption = {
      provider: 'claude',
      accountEmail: ACCOUNT,
      detectedAt: now - 60_000,
      userMessageId: WATCHER_TURN,
    } as const;
    const request = (
      plan: typeof plans.check | typeof plans.schedule,
    ): AutomationCreateRequest =>
      usageLimitResumeScheduleRequest({
        target: worktree,
        plan,
        interruption,
        providerName: 'Claude',
        prompt: computeUsageLimitResumePrompt([]),
        displayFields: {},
      });
    const timed = request(plans.schedule);
    expect(timed.name).toBe('Resume chat after Claude usage reset');
    expect(timed.schedule).toEqual({
      kind: 'one_time',
      runAt: readReset,
      timezone: 'local',
    });
    expect(timed.action).not.toHaveProperty('resumeWhen');
    expect(timed.action).not.toHaveProperty('usageResumeInterruption');
    const gated = request(plans.check);
    expect(gated.name).toBe('Resume chat when Claude is back');
    expect(gated.action).toMatchObject({
      resumeWhen: 'provider_usage_clear',
      usageResumeInterruption: interruption,
    });
    for (const target of [ORCHESTRATOR, BOT]) {
      expect(
        usageLimitResumeScheduleRequest({
          target,
          plan: plans.schedule,
          interruption,
          providerName: 'Claude',
          prompt: computeUsageLimitResumePrompt([]),
          displayFields: {},
        }).action,
      ).toMatchObject({
        resumeWhen: 'provider_usage_clear',
        usageResumeInterruption: interruption,
      });
    }
  });

  it('a worktree chat keeps develop’s replies', () => {
    for (const banner of Object.values(bannerResets)) {
      expect(
        usageLimitResumeClickReply(
          { projectId: 'workspace-1' },
          plans.explain,
          banner,
          now,
        ),
      ).toEqual({ kind: 'unreadable' });
      for (const plan of [plans.check, plans.schedule, plans.resume]) {
        expect(
          usageLimitResumeClickReply(
            { projectId: 'workspace-1' },
            plan,
            banner,
            now,
          ),
        ).toBeUndefined();
      }
    }
  });
});

it('CAN-8413 the read-only legacy Orchestrator slot offers no Resume', async () => {
  mockChat.tab = chatTab(LEGACY_ORCHESTRATOR.chatId);
  await inProcess(async ({ resume, registry }) => {
    const entry = limitedEntry(LEGACY_ORCHESTRATOR);
    await registry.recordUsageLimitedChat(entry);
    expect(
      await resume.handleListUsageLimitedIdleChats({
        provider: 'claude',
        includeUsageResumeInterruption: true,
        target: LEGACY_ORCHESTRATOR,
      }),
    ).toEqual([]);
    expect(
      await resume.handleResumeUsageLimitedChats(
        {
          targets: [LEGACY_ORCHESTRATOR],
          requireClearUsageFor: {
            provider: 'claude',
            accountEmail: ACCOUNT,
            detectedAt: entry.detectedAt,
            userMessageId: WATCHER_TURN,
          },
        },
        () => null,
      ),
    ).toEqual({ resumedCount: 0, failedTargets: [LEGACY_ORCHESTRATOR] });
    expect(mockChat.sent).toEqual([]);
  });
});

it('CAN-8413 a target read refuses a malformed target or a resume preview', async () => {
  await inProcess(async ({ resume }) => {
    await expect(
      resume.handleListUsageLimitedIdleChats({
        provider: 'claude',
        target: { ...ORCHESTRATOR, chatId: '../escape' },
      }),
    ).rejects.toThrow();
    await expect(
      // @ts-expect-error the request type can't combine target and preview
      resume.handleListUsageLimitedIdleChats({
        provider: 'claude',
        target: ORCHESTRATOR,
        includeResumePreview: true,
      }),
    ).rejects.toThrow('includeResumePreview is not accepted with target');
  });
});

const CLOCK = {
  T0: Date.parse('2026-12-08T12:00:00.000Z'),
  BEFORE: Date.parse('2026-12-08T12:00:01.000Z'),
  BARRIER: Date.parse('2026-12-08T12:00:02.000Z'),
  AFTER: Date.parse('2026-12-08T12:00:02.500Z'),
  LATER: Date.parse('2026-12-08T12:00:03.000Z'),
  RESETS: Date.parse('2026-12-08T17:00:00.000Z'),
  ACCOUNT_1: 'acct-1@example.test',
};

function useClockTimers(): void {
  jest.useFakeTimers({
    now: CLOCK.T0,
    doNotFake: ['nextTick', 'setImmediate'],
  });
}

interface UsageClockModules {
  latch: typeof LatchModuleNamespace;
  accounts: typeof NativeAccountModuleNamespace;
  pipelineLatch: typeof PipelineQuotaLatchModuleNamespace;
  configPaths: typeof ConfigPathsModuleNamespace;
  limitLogin: typeof ClaudeLimitLoginModuleNamespace;
}

async function loadUsageClock(record: object): Promise<UsageClockModules> {
  await writeFile(
    join(root, 'preferences.json'),
    JSON.stringify({
      version: 1,
      preferences: { nativeProviderAccounts: { claude: record } },
    }),
  );
  let modules: UsageClockModules | undefined;
  await jest.isolateModulesAsync(async () => {
    modules = {
      latch: await import('../agents/ai-credits-quota-state'),
      accounts: await import('../agents/native-account-change'),
      pipelineLatch: await import('../pipelines/pipeline-quota-latch'),
      configPaths: await import('../pipelines/config-paths'),
      limitLogin: await import('../agents/claude-limit-login'),
    };
  });
  if (!modules) throw new Error('modules did not load');
  await usageAuthority.restartUsageAuthority(modules.latch);
  modules.accounts.startNativeAccountChangeTracking({
    subscribe: () => (): undefined => undefined,
    clearRoutingCaches: () => undefined,
  });
  await modules.accounts.nativeAccountChangeTestSeams.whenIdle();
  return modules;
}

function savedClaudeQuotaReason(detectedAt: number): PipelineStatusReason {
  return {
    id: 'reason-usage-clock',
    kind: 'provider_usage_limit',
    code: 'usage_limit_exceeded',
    provider: 'claude',
    account_scope: 'native',
    detected_at: new Date(detectedAt).toISOString(),
    resets_at: new Date(CLOCK.RESETS).toISOString(),
    source: { job_id: 'job', step_id: 'step', attempt: 1, iteration: 0 },
  };
}

describe('CAN-9814 one clock for usage observations', () => {
  type Effect = 'release' | 'set';

  const rows: {
    barrier: string;
    bars: Effect[];
    record?: object;
    raise?: (modules: UsageClockModules) => Promise<void>;
  }[] = [
    {
      barrier: 'newest limit, even once its reset has passed',
      bars: ['release'],
      raise: ({ latch }): Promise<void> =>
        latch.markProviderQuotaReached(
          'claude',
          CLOCK.BARRIER + 500,
          latch.startQuotaObservation(),
        ),
    },
    {
      barrier: 'verified recovery',
      bars: ['set'],
      raise: async ({ latch }): Promise<void> => {
        expect(
          await latch.reconcileProviderQuotaReached(
            'claude',
            latch.startQuotaObservation(CLOCK.BARRIER),
          ),
        ).toBe(true);
      },
    },
    {
      barrier: 'verified recovery recorded before a restart',
      bars: ['set'],
      record: {
        accountKey: CLOCK.ACCOUNT_1,
        subscriptionRestoredAt: CLOCK.BARRIER,
      },
    },
  ];

  beforeEach(useClockTimers);
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(rows)(
    'an input that started before the $barrier changes nothing it bars',
    async ({ bars, record, raise }) => {
      const modules = await loadUsageClock(
        record ?? { accountKey: CLOCK.ACCOUNT_1 },
      );
      const { latch } = modules;
      await latch.markProviderQuotaReached(
        'claude',
        undefined,
        latch.startQuotaObservation(),
      );
      jest.setSystemTime(CLOCK.BARRIER);
      await raise?.(modules);
      jest.setSystemTime(CLOCK.LATER);
      latch.isProviderQuotaReached('claude');

      for (const startedAt of [CLOCK.BEFORE, CLOCK.BARRIER]) {
        const stale = latch.startQuotaObservation(startedAt);
        expect(await latch.reconcileProviderQuotaReached('claude', stale)).toBe(
          !bars.includes('release'),
        );
        await latch.clearProviderQuotaReached('claude');
        await latch.markProviderQuotaReached('claude', undefined, stale);
        expect(latch.isProviderQuotaReached('claude')).toBe(
          !bars.includes('set'),
        );
        await latch.clearProviderQuotaReached('claude');
      }

      await latch.markProviderQuotaReached(
        'claude',
        undefined,
        latch.startQuotaObservation(CLOCK.AFTER),
      );
      expect(latch.isProviderQuotaReached('claude')).toBe(true);
      expect(
        await latch.reconcileProviderQuotaReached(
          'claude',
          latch.startQuotaObservation(CLOCK.AFTER + 1),
        ),
      ).toBe(true);
      expect(latch.isProviderQuotaReached('claude')).toBe(false);
    },
  );

  it('retains the last confirmed lock if a release cannot reach the daemon', async () => {
    const { latch } = await loadUsageClock({ accountKey: CLOCK.ACCOUNT_1 });
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    const snapshot = latch.usageSnapshot('claude');
    expect(snapshot?.held).toBeDefined();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot?.held)).toBe(true);
    const transport = jest.requireMock<typeof UsageLockRoute>(
      '../agents/daemon-usage-lock-route',
    );
    const offline = jest
      .spyOn(transport, 'applyUsageLock')
      .mockRejectedValueOnce(new Error('offline'));
    try {
      await expect(latch.clearProviderQuotaReached('claude')).rejects.toThrow(
        'offline',
      );
      expect(latch.usageSnapshot('claude')).toBe(snapshot);
      expect(latch.isProviderQuotaReached('claude')).toBe(true);
    } finally {
      offline.mockRestore();
    }
    await latch.clearProviderQuotaReached('claude');
    expect(latch.usageSnapshot('claude')?.held).toBeUndefined();
  });

  it('a restart keeps a saved quota reason: startup hydration and Resume restore it', async () => {
    jest.setSystemTime(CLOCK.LATER);
    const { latch, pipelineLatch } = await loadUsageClock({
      accountKey: CLOCK.ACCOUNT_1,
      changedAt: CLOCK.T0,
      subscriptionRestoredAt: CLOCK.BEFORE,
    });
    expect(latch.isProviderQuotaReached('claude')).toBe(false);

    const reason = savedClaudeQuotaReason(CLOCK.AFTER);
    pipelineLatch.latchNativeQuotaFromPipelineReasons([reason]);
    await latch.whenQuotaSettled();
    expect(latch.isProviderQuotaReached('claude')).toBe(true);

    await pipelineLatch.latchNativeQuotaFromResumedReasons(
      [reason],
      [reason.id],
    );
    expect(latch.isProviderQuotaReached('claude')).toBe(true);
    expect(
      await latch.reconcileProviderQuotaReached(
        'claude',
        latch.startQuotaObservation(CLOCK.BARRIER),
      ),
    ).toBe(false);
    expect(latch.isProviderQuotaReached('claude')).toBe(true);
  });
});

describe('CAN-9909 a usage limit counts only for the login it was recorded for', () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  beforeEach(() => {
    useClockTimers();
    delete process.env.CLAUDE_CONFIG_DIR;
  });
  afterEach(() => {
    jest.useRealTimers();
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  });

  it('a limit hit in the Claude folder of a project leaves the usual login free', async () => {
    jest.setSystemTime(CLOCK.LATER);
    const { latch, pipelineLatch, configPaths, limitLogin } =
      await loadUsageClock({
        accountKey: CLOCK.ACCOUNT_1,
        changedAt: CLOCK.T0,
        subscriptionRestoredAt: CLOCK.BEFORE,
      });
    const environment = jest.spyOn(configPaths, 'getEnhancedEnv');
    const hit = async (folder: object): Promise<boolean> => {
      environment.mockReturnValue({ ...folder });
      pipelineLatch.latchNativeQuotaFromPipelineReasons(
        [savedClaudeQuotaReason(CLOCK.AFTER)],
        'project-1',
      );
      await latch.whenQuotaSettled();
      return latch.isProviderQuotaReached('claude');
    };
    await expect(hit({ CLAUDE_CONFIG_DIR: '/work/claude' })).resolves.toBe(
      false,
    );
    await limitLogin.markLimitReachedIn(
      'project-1',
      'agent',
      'claude',
      CLOCK.RESETS,
      latch.startQuotaObservation(CLOCK.AFTER),
    );
    expect(latch.isProviderQuotaReached('claude')).toBe(false);
    expect(limitLogin.limitIsOfAnotherLogin('codex', 'project-1')).toBe(false);
    process.env.CLAUDE_CONFIG_DIR = '/work/claude/';
    expect(limitLogin.limitIsOfAnotherLogin('claude', 'project-1')).toBe(false);
    delete process.env.CLAUDE_CONFIG_DIR;
    await expect(hit({})).resolves.toBe(true);
    environment.mockRestore();
  });
});

describe('CAN-9814 the app-wide usage-limit lock', () => {
  type LockModule = typeof LockModuleNamespace;
  type LatchModule = typeof LatchModuleNamespace;
  let lockModule: LockModule;
  let latch: LatchModule;
  const started: InstanceType<LockModule['ProviderUsageLock']>[] = [];
  const T0 = Date.parse('2026-12-08T12:00:00.000Z');
  const MINUTE = 60_000;

  interface ProbeReply {
    kind: UsageLockProbeResult['kind'];
    resetsAt?: number;
    observedAt?: number;
  }

  interface Probe {
    calls: { provider: string; startedAt: number }[];
    checks: LatchModuleNamespace.QuotaObservation[];
    results: ProbeReply[];
    hold: boolean;
    pending: ((reply: ProbeReply) => void)[];
    during?: (
      provider: 'claude' | 'codex',
      check: LatchModuleNamespace.QuotaObservation,
    ) => void | Promise<void>;
  }

  function probeStub(): Probe {
    return { calls: [], checks: [], results: [], hold: false, pending: [] };
  }

  function toResult(
    reply: ProbeReply,
    check: LatchModuleNamespace.QuotaObservation,
  ): UsageLockProbeResult {
    const observed =
      reply.observedAt !== undefined
        ? latch.startQuotaObservation(reply.observedAt)
        : check;
    switch (reply.kind) {
      case 'available':
        return { kind: 'available', observed };
      case 'limited':
        return {
          kind: 'limited',
          observed,
          ...(reply.resetsAt !== undefined ? { resetsAt: reply.resetsAt } : {}),
        };
      case 'unknown':
        return { kind: 'unknown' };
      case 'unverifiable':
        return { kind: 'unverifiable', observed };
    }
  }

  async function startLock(
    probe: Probe,
    overrides: Partial<
      Parameters<LockModule['createProviderUsageLock']>[0] & object
    > = {},
  ): Promise<InstanceType<LockModule['ProviderUsageLock']>> {
    const lock = lockModule.createProviderUsageLock({
      random: () => 0,
      log: () => undefined,
      allowsAutomaticRead: (): boolean => true,
      probe: (provider, check) => {
        probe.calls.push({ provider, startedAt: check.startedAt });
        probe.checks.push(check);
        void probe.during?.(provider, check);
        if (probe.hold)
          return new Promise((resolve) =>
            probe.pending.push((reply) => resolve(toResult(reply, check))),
          );
        return Promise.resolve(
          toResult(probe.results.shift() ?? { kind: 'unknown' }, check),
        );
      },
      currentAccount: () => undefined,
      loadAccounts: () => Promise.resolve({}),
      ...overrides,
    });
    started.push(lock);
    await lock.start();
    return lock;
  }

  function scheduledResume(resetsAt: number): {
    interruption: UsageLimitResumeInterruption;
    entry: UsageLimitedChatEntry;
    check: UsageResumeCheck;
  } {
    const interruption: UsageLimitResumeInterruption = {
      provider: 'claude',
      detectedAt: T0,
      userMessageId: 'm',
      accountEmail: ACCOUNT,
    };
    return {
      interruption,
      entry: {
        projectId: 'p',
        worktreeId: 'w',
        chatId: 'c',
        workspaceName: 'Project',
        chatTitle: 'Chat',
        provider: 'claude',
        detectedAt: T0,
        interruptedUserMessageId: 'm',
        usageResumeAccountEmail: ACCOUNT,
        resetsAt,
      },
      check: {
        action: {
          type: 'worktree_session_prompt',
          workspaceId: 'p',
          worktreeId: 'w',
          chatId: 'c',
          prompt: 'continue',
          resumeWhen: 'provider_usage_clear',
          usageResumeInterruption: interruption,
        },
        createdAt: T0,
      },
    };
  }

  beforeEach(async () => {
    jest.useFakeTimers({ now: T0, doNotFake: ['nextTick', 'setImmediate'] });
    lockModule = await import('../agents/provider-usage-lock');
    latch = await import('../agents/ai-credits-quota-state');
    await usageAuthority.restartUsageAuthority(latch);
  });

  afterEach(async () => {
    for (const lock of started.splice(0)) {
      lock.stop();
      await lock.whenSaved();
    }
    await usageAuthority.restartUsageAuthority(latch);
    jest.useRealTimers();
  });

  it('makes no check and holds no timer while no provider is limited', async () => {
    const probe = probeStub();
    await startLock(probe);
    const { startProviderUsageLock } = lockModule;
    const dispose = startProviderUsageLock();
    await jest.advanceTimersByTimeAsync(60 * MINUTE);
    expect(probe.calls).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
    expect(lockModule.getProviderUsageLockState('claude')).toEqual({
      provider: 'claude',
      locked: false,
      checking: false,
    });
    dispose();
  });

  it('checks every five minutes while limited without a reset, and once at a known reset', async () => {
    const probe = probeStub();
    const lock = await startLock(probe);
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(probe.calls).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(probe.calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(probe.calls.map((call) => call.startedAt - T0)).toEqual([
      5 * MINUTE,
      10 * MINUTE,
      15 * MINUTE,
    ]);
    expect(lock.getState('claude')).toMatchObject({
      locked: true,
      nextCheckAt: T0 + 20 * MINUTE,
    });

    const resetsAt = Date.now() + 60 * MINUTE;
    await latch.markProviderQuotaReached(
      'codex',
      resetsAt,
      latch.startQuotaObservation(),
    );
    const before = probe.calls.filter((c) => c.provider === 'codex').length;
    await jest.advanceTimersByTimeAsync(60 * MINUTE + 4_999);
    expect(probe.calls.filter((c) => c.provider === 'codex')).toHaveLength(
      before,
    );
    probe.results.push({ kind: 'unknown' });
    await jest.advanceTimersByTimeAsync(1);
    expect(
      probe.calls.filter((c) => c.provider === 'codex').map((c) => c.startedAt),
    ).toEqual([resetsAt + 5_000]);
  });

  it('runs one check in flight for every concurrent caller and reuses its fresh result', async () => {
    const probe = probeStub();
    probe.hold = true;
    const lock = await startLock(probe);
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    const readers = [
      lock.readThroughLock('claude'),
      lock.readThroughLock('claude'),
      lock.readThroughLock('claude'),
    ];
    await jest.advanceTimersByTimeAsync(0);
    expect(probe.calls).toHaveLength(1);
    expect(lock.getState('claude').checking).toBe(true);
    for (const resolve of probe.pending.splice(0)) resolve({ kind: 'unknown' });
    await Promise.all(readers);
    expect(lock.isResultFresh('claude')).toBe(true);
    await lock.readThroughLock('claude');
    await jest.advanceTimersByTimeAsync(4 * MINUTE);
    await lock.readThroughLock('claude');
    expect(probe.calls).toHaveLength(1);
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    expect(lock.isResultFresh('claude')).toBe(false);
  });

  it('releases once when the account changes, and once when a check finds allowance', async () => {
    const probe = probeStub();
    const lock = await startLock(probe);
    const events: unknown[] = [];
    lock.subscribeProviderClear((event) => events.push(event));

    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await latch.clearProviderQuotaReached('claude');
    await latch.clearProviderQuotaReached('claude');
    expect(events).toEqual([
      { provider: 'claude', releasedAt: Date.now(), verified: false },
    ]);
    expect(lock.getState('claude').locked).toBe(false);
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(probe.calls).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);

    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    probe.results.push({ kind: 'available' });
    probe.during = async (provider, check): Promise<void> => {
      await latch.reconcileProviderQuotaReached(provider, check);
    };
    await jest.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(probe.calls).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(probe.calls).toHaveLength(1);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ provider: 'claude', verified: true });
    expect(lock.getState('claude').locked).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('resumes the saved schedule after a restart without a burst of checks', async () => {
    const probe = probeStub();
    const before = await startLock(probe);
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await before.whenSaved();
    before.stop();
    await usageAuthority.restartUsageAuthority(latch);
    await jest.advanceTimersByTimeAsync(3 * MINUTE);

    const after = await startLock(probe);
    expect(latch.isProviderQuotaReached('claude')).toBe(true);
    expect(after.getState('claude')).toMatchObject({
      locked: true,
      nextCheckAt: T0 + 5 * MINUTE,
    });
    await jest.advanceTimersByTimeAsync(2 * MINUTE - 1);
    expect(probe.calls).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(probe.calls).toHaveLength(1);
    await after.whenSaved();
    after.stop();

    await usageAuthority.restartUsageAuthority(latch);
    await jest.advanceTimersByTimeAsync(30 * MINUTE);
    const startedAt = Date.now();
    await startLock(probe);
    await jest.advanceTimersByTimeAsync(4_999);
    expect(probe.calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(probe.calls.map((call) => call.startedAt)).toEqual([
      T0 + 5 * MINUTE,
      startedAt + 5_000,
    ]);
  });
  it('P makes no usage read when automatic reads are off, and releases unverified at the reset', async () => {
    const probe = probeStub();
    const lock = await startLock(probe, { allowsAutomaticRead: () => false });
    const events: unknown[] = [];
    lock.subscribeProviderClear((event) => events.push(event));

    const resetsAt = Date.now() + 60 * MINUTE;
    await latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(60 * MINUTE + 5_000);
    expect(probe.calls).toEqual([]);
    expect(events).toEqual([
      { provider: 'claude', releasedAt: resetsAt + 5_000, verified: false },
    ]);

    const reachedAt = Date.now();
    await latch.markProviderQuotaReached(
      'codex',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(10_000);
    expect(lock.getState('codex')).toMatchObject({
      locked: true,
      nextCheckAt: reachedAt + 5 * MINUTE,
    });
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(probe.calls).toEqual([]);
    expect(events[1]).toEqual({
      provider: 'codex',
      releasedAt: reachedAt + 5 * MINUTE,
      verified: false,
    });
    expect(latch.isProviderQuotaReached('codex')).toBe(false);
  });

  it('E a later reset extends the latch, and an account switch releases without a latch entry', async () => {
    const probe = probeStub();
    const lock = await startLock(probe);
    const events: unknown[] = [];
    lock.subscribeProviderClear((event) => events.push(event));

    await latch.markProviderQuotaReached(
      'codex',
      undefined,
      latch.startQuotaObservation(),
    );
    const laterReset = Date.now() + 60 * MINUTE;
    probe.results.push({ kind: 'limited', resetsAt: laterReset });
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(probe.calls).toHaveLength(1);
    expect(latch.peekProviderQuotaReached('codex')?.resetsAt).toBe(laterReset);
    expect(lock.getState('codex')).toMatchObject({
      resetsAt: laterReset,
      nextCheckAt: laterReset + 5_000,
    });
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(probe.calls).toHaveLength(1);
    expect(latch.isProviderQuotaReached('codex')).toBe(true);

    await latch.markProviderQuotaReached(
      'claude',
      Date.now() + MINUTE,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(MINUTE + 1);
    expect(latch.isProviderQuotaReached('claude')).toBe(false);
    expect(lock.getState('claude').locked).toBe(true);
    await latch.clearProviderQuotaReached('claude');
    expect(events).toEqual([
      { provider: 'claude', releasedAt: Date.now(), verified: false },
    ]);
    expect(lock.getState('claude').locked).toBe(false);
  });

  it('V a read that shows allowance without passing the canonical recovery check is not a verified release', async () => {
    const probe = probeStub();
    const resetsAt = Date.now() + 10 * MINUTE;
    const lock = await startLock(probe, {
      load: () =>
        Promise.resolve({
          claude: {
            reachedAt: T0 - MINUTE,
            resetsAt,
            nextCheckAt: T0 + MINUTE,
          },
        }),
    });
    const events: unknown[] = [];
    lock.subscribeProviderClear((event) => events.push(event));

    probe.results.push({ kind: 'available' });
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(probe.calls).toHaveLength(1);
    expect(events).toEqual([]);
    expect(lock.getState('claude')).toMatchObject({
      locked: true,
      nextCheckAt: resetsAt + 5_000,
    });

    probe.results.push({ kind: 'available' });
    await jest.advanceTimersByTimeAsync(resetsAt + 5_000 - Date.now());
    expect(probe.calls).toHaveLength(2);
    expect(events).toEqual([
      { provider: 'claude', releasedAt: resetsAt + 5_000, verified: false },
    ]);
  });

  it('S a reader and the timer share one schedule: one read per five minutes', async () => {
    const probe = probeStub();
    const lock = await startLock(probe);
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(MINUTE);
    await lock.readThroughLock('claude');
    expect(probe.calls).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(4 * MINUTE);
    expect(probe.calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    await lock.readThroughLock('claude');
    await jest.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(probe.calls.map((call) => call.startedAt - T0)).toEqual([
      5 * MINUTE,
      10 * MINUTE,
    ]);
  });

  it('I a saved lock from the previous account is not restored after an account switch during startup', async () => {
    const reachedAt = T0 - MINUTE;
    const saved = {
      claude: { reachedAt, nextCheckAt: T0 + 4 * MINUTE, account: 'acct-1' },
    };
    const probe = probeStub();
    let account: string | undefined;
    for (const switchAccount of [
      (): void => {
        account = 'acct-2';
      },
    ]) {
      await usageAuthority.restartUsageAuthority(latch);
      account = undefined;
      let finishLoad: (value: Record<string, unknown>) => void = () =>
        undefined;
      const starting = startLock(probe, {
        currentAccount: () => account,
        load: () =>
          new Promise((resolve) => {
            finishLoad = resolve;
          }),
        loadAccounts: () =>
          Promise.resolve({ claude: { accountKey: 'acct-1' } }),
      });
      await jest.advanceTimersByTimeAsync(0);
      const lock = started[started.length - 1];
      switchAccount();
      finishLoad(saved);
      await starting;
      expect(latch.isProviderQuotaReached('claude')).toBe(false);
      expect(lock.getState('claude').locked).toBe(false);
      lock.stop();
    }

    type Known = Record<string, { accountKey: string; changedAt?: number }>;
    for (const loadAccounts of [
      (): Promise<Known> =>
        Promise.resolve({ claude: { accountKey: 'acct-2' } }),
      (): Promise<Known> =>
        Promise.resolve({
          claude: { accountKey: 'acct-1', changedAt: reachedAt + 1 },
        }),
    ]) {
      await usageAuthority.restartUsageAuthority(latch);
      const restarted = await startLock(probe, {
        load: () => Promise.resolve(saved),
        loadAccounts,
      });
      expect(restarted.getState('claude').locked).toBe(false);
      expect(latch.isProviderQuotaReached('claude')).toBe(false);
    }
    await usageAuthority.restartUsageAuthority(latch);
    const same = await startLock(probe, {
      load: () => Promise.resolve(saved),
      loadAccounts: () => Promise.resolve({ claude: { accountKey: 'acct-1' } }),
    });
    expect(same.getState('claude').locked).toBe(true);
  });

  it('I an older Codex probe does not release or extend a newer limit after that limit’s latch expires', async () => {
    const probe = probeStub();
    probe.hold = true;
    const lock = await startLock(probe);
    const events: unknown[] = [];
    lock.subscribeProviderClear((event) => events.push(event));
    await latch.markProviderQuotaReached(
      'codex',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(probe.calls).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1_000);
    const resetsAt = Date.now() + 10_000;
    await latch.markProviderQuotaReached(
      'codex',
      resetsAt,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(12_000);
    probe.pending.shift()?.({ kind: 'unverifiable' });
    await jest.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    expect(lock.getState('codex').locked).toBe(true);

    await jest.advanceTimersByTimeAsync(resetsAt + 5_000 - Date.now());
    expect(probe.calls).toHaveLength(2);
    probe.pending.shift()?.({ kind: 'unverifiable' });
    await jest.advanceTimersByTimeAsync(0);
    expect(events).toEqual([
      { provider: 'codex', releasedAt: resetsAt + 5_000, verified: false },
    ]);
  });

  it('G a reader queued behind a check from before a newer limit goes through the gate: no read before the schedule or against the policy', async () => {
    const probe = probeStub();
    probe.hold = true;
    let allowed = true;
    const lock = await startLock(probe, { allowsAutomaticRead: () => allowed });
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(probe.calls).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1_000);
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    let readDone = false;
    void lock.readThroughLock('claude').then(() => {
      readDone = true;
    });
    await jest.advanceTimersByTimeAsync(1_000);
    probe.pending.shift()?.({ kind: 'unknown' });
    await jest.advanceTimersByTimeAsync(0);
    expect(probe.calls).toHaveLength(1);
    expect(readDone).toBe(true);
    await jest.advanceTimersByTimeAsync(5 * MINUTE - 2_000 - 1);
    expect(probe.calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(probe.calls).toHaveLength(2);
    probe.pending.shift()?.({ kind: 'unknown' });
    await jest.advanceTimersByTimeAsync(0);

    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(probe.calls).toHaveLength(3);
    allowed = false;
    await jest.advanceTimersByTimeAsync(1_000);
    await latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    void lock.readThroughLock('claude');
    probe.pending.shift()?.({ kind: 'unknown' });
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(probe.calls).toHaveLength(3);
  });

  type SavedLocks = Parameters<
    ConstructorParameters<LockModule['ProviderUsageLock']>[0]['save']
  >[0];

  it.each<{
    barrier: string;
    during?: (l: LatchModule) => Promise<void>;
    known?: {
      accountKey: string;
      changedAt?: number;
      subscriptionRestoredAt?: number;
    };
  }>([
    {
      barrier: 'verified recovery while loading',
      during: async (l: LatchModule): Promise<void> => {
        expect(
          await l.reconcileProviderQuotaReached(
            'claude',
            l.startQuotaObservation(),
          ),
        ).toBe(true);
      },
    },
    {
      barrier: 'account change recorded before the restart',
      known: { accountKey: 'acct-1', changedAt: T0 - 30_000 },
    },
    {
      barrier: 'verified recovery recorded before the restart',
      known: { accountKey: 'acct-1', subscriptionRestoredAt: T0 - 30_000 },
    },
  ])(
    'rule 1: a saved limit from before the $barrier is not restored',
    async ({ during, known }) => {
      const saved = {
        claude: {
          reachedAt: T0 - MINUTE,
          nextCheckAt: T0 + 4 * MINUTE,
          account: 'acct-1',
        },
      };
      const saves: SavedLocks[] = [];
      let finishLoad: (value: Record<string, unknown>) => void = () =>
        undefined;
      const starting = startLock(probeStub(), {
        load: () =>
          new Promise((resolve) => {
            finishLoad = resolve;
          }),
        loadAccounts: () =>
          Promise.resolve({ claude: known ?? { accountKey: 'acct-1' } }),
        save: (locks) => {
          saves.push(locks);
          return Promise.resolve();
        },
      });
      await jest.advanceTimersByTimeAsync(0);
      await during?.(latch);
      finishLoad(saved);
      const lock = await starting;
      expect(lock.getState('claude').locked).toBe(false);
      expect(latch.isProviderQuotaReached('claude')).toBe(false);
      expect(saves.every((locks) => locks.claude === undefined)).toBe(true);
    },
  );

  it('rule 3: Cowork or OAuth-apps windows neither extend nor keep Claude’s lock', async () => {
    const rateLimits = (resetsAt: number): ProviderRateLimitSnapshot[] => [
      {
        limitId: 'five_hour',
        primary: {
          usedPercent: 20,
          resetsAt: new Date(resetsAt).toISOString(),
        },
      },
      {
        limitId: 'seven_day_cowork',
        scope: { surface: 'cowork' },
        primary: {
          usedPercent: 100,
          resetsAt: new Date(resetsAt + 3 * 24 * 60 * MINUTE).toISOString(),
        },
      },
      {
        limitId: 'seven_day_oauth_apps',
        scope: { surface: 'oauth_apps' },
        primary: {
          usedPercent: 100,
          resetsAt: new Date(resetsAt + 2 * 24 * 60 * MINUTE).toISOString(),
        },
      },
    ];
    const resetsAt = Date.now() + 60 * MINUTE;
    let readStartedAt = 0;
    let read: LatchModuleNamespace.QuotaObservation | undefined;
    const reader: NativeUsageReader = {
      refreshProviderUsage: (): Promise<void> => {
        read = latch.startQuotaObservation();
        readStartedAt = read.startedAt;
        return Promise.resolve();
      },
      nativeUsageForResume: () => ({
        provider: 'claude',
        authState: 'authenticated',
        hasRemainingLimits: true,
        rateLimits: rateLimits(resetsAt),
        lastUpdatedAt: new Date(Date.now()).toISOString(),
      }),
      nativeUsageReadObservation: () => read,
    };
    const lock = lockModule.createProviderUsageLock({
      random: () => 0,
      log: () => undefined,
      allowsAutomaticRead: (): boolean => true,
      probe: lockModule.createNativeUsageProbe(() => Promise.resolve(reader)),
      currentAccount: () => undefined,
      load: () => Promise.resolve({}),
      loadAccounts: () => Promise.resolve({}),
      save: () => Promise.resolve(),
    });
    started.push(lock);
    await lock.start();
    const events: unknown[] = [];
    lock.subscribeProviderClear((event) => events.push(event));
    await latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );

    await jest.advanceTimersByTimeAsync(30 * MINUTE);
    expect(readStartedAt).toBe(0);
    expect(lock.getState('claude')).toMatchObject({ locked: true, resetsAt });

    await jest.advanceTimersByTimeAsync(resetsAt + 5_000 - Date.now());
    expect(readStartedAt).toBe(resetsAt + 5_000);
    expect(events).toEqual([
      { provider: 'claude', releasedAt: resetsAt + 5_000, verified: false },
    ]);
    expect(latch.isProviderQuotaReached('claude')).toBe(false);
  });
  it('W a scheduled resume due while the lock is held is deferred to just after the lock’s next check, not 15 minutes', async () => {
    const probe = probeStub();
    const lock = await startLock(probe);
    const resetsAt = Date.now() + 60 * MINUTE;
    await latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(60 * MINUTE);
    const gate = jest.requireActual<typeof GateModule>(
      '../automations/usage-limit-resume-gate',
    );
    const { entry, check } = scheduledResume(resetsAt);
    const [qualification] = await gate.qualifyUsageResumeChecks([check], {
      ...gate.desktopUsageResumeGate,
      now: () => Date.now(),
      readRegistry: () => Promise.resolve([entry]),
      refresh: async (provider) => {
        await gate.readResumeUsageThroughLock(provider, lock);
        return {
          summary: undefined,
          freshnessMs: 30_000,
          currentAccountEmail: ACCOUNT,
          refreshFailed: false,
        };
      },
      wakeBy: (provider) => lock.getState(provider).wakeBy,
    });
    expect(probe.calls).toHaveLength(0);
    expect(qualification.decision).toEqual({
      kind: 'defer',
      runAt: new Date(resetsAt + 5_000 + 35_000).toISOString(),
    });
    expect(typeof gate.desktopUsageResumeGate.wakeBy).toBe('function');
  });

  it('CAN-9512 resumes on included Claude allowance but still defers to an exhausted subscription window', async () => {
    await jest.advanceTimersByTimeAsync(MINUTE);
    const now = Date.now();
    const updatedAt = new Date(now).toISOString();
    const resetAt = new Date(now + 120 * MINUTE).toISOString();
    const gate = jest.requireActual<typeof GateModule>(
      '../automations/usage-limit-resume-gate',
    );
    const { interruption, entry, check } = scheduledResume(now);
    const evaluate = async (
      usedPercent: number,
      fiveHourReset: string,
    ): Promise<{
      readiness: SessionResumeReadiness;
      plan: UsageLimitResumePlan;
      qualification: UsageResumeQualification['decision'];
      finalClear: boolean;
    }> => {
      const { rateLimits } = parseClaudeUsageDetails({
        five_hour: { utilization: usedPercent, resets_at: fiveHourReset },
        seven_day: {
          utilization: 52,
          resets_at: new Date(now + 3 * 24 * 60 * MINUTE).toISOString(),
        },
        extra_usage: {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 6100,
          utilization: 122,
        },
      });
      const summary: ProviderUsageSummary = {
        provider: 'claude',
        authState: 'authenticated',
        accountEmail: ACCOUNT,
        lastUpdatedAt: updatedAt,
        hasRemainingLimits: true,
        rateLimits,
      };
      const read = {
        summary,
        freshnessMs: USAGE_RESUME_FRESHNESS_MS,
        currentAccountEmail: ACCOUNT,
        refreshFailed: false,
      };
      const dependencies: typeof gate.desktopUsageResumeGate = {
        now: () => now,
        readRegistry: () => Promise.resolve([entry]),
        refresh: () => Promise.resolve(read),
        peek: () => Promise.resolve(read),
        lockHeld: () => false,
      };
      const [qualification] = await gate.qualifyUsageResumeChecks(
        [check],
        dependencies,
      );
      return {
        readiness: sessionResumeReadiness(
          { provider: 'claude' },
          { updatedAt, providers: [summary] },
          now,
        ),
        plan: planUsageLimitResume({
          interruption,
          usage: { updatedAt, providers: [summary] },
          refreshFailed: false,
          bannerResetAt: undefined,
          now,
        }),
        qualification: qualification.decision,
        finalClear: await gate.usageStillClear(interruption, dependencies),
      };
    };

    const healthy = await evaluate(
      4,
      new Date(now + 240 * MINUTE).toISOString(),
    );
    const exhausted = await evaluate(100, resetAt);
    expect({ healthy, exhausted }).toEqual({
      healthy: {
        readiness: { state: 'ready' },
        plan: { kind: 'resume' },
        qualification: { kind: 'dispatch' },
        finalClear: true,
      },
      exhausted: {
        readiness: {
          state: 'waiting',
          provider: 'claude',
          windowLabel: '5-hour limit',
          resetMs: Date.parse(resetAt),
          displayResetMs: Date.parse(resetAt),
        },
        plan: { kind: 'schedule', runAt: resetAt },
        qualification: { kind: 'defer', runAt: resetAt },
        finalClear: false,
      },
    });
  });

  it('rule 2: while the lock is held a summary showing allowance neither dispatches a scheduled resume nor passes the final guard, until the lock releases', async () => {
    const probe = probeStub();
    const lock = await startLock(probe);
    const resetsAt = Date.now() + 60 * MINUTE;
    await latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );
    const gate = jest.requireActual<typeof GateModule>(
      '../automations/usage-limit-resume-gate',
    );
    const { interruption, entry, check } = scheduledResume(resetsAt);
    let summaryUpdatedAt = 0;
    probe.during = (): void => {
      summaryUpdatedAt = Date.now();
    };
    const read = (): {
      summary: ProviderUsageSummary;
      freshnessMs: number;
      currentAccountEmail: string;
      refreshFailed: boolean;
    } => ({
      summary: {
        provider: 'claude',
        authState: 'authenticated',
        hasRemainingLimits: true,
        accountEmail: ACCOUNT,
        rateLimits: [{ limitId: 'five_hour', primary: { usedPercent: 20 } }],
        lastUpdatedAt: new Date(summaryUpdatedAt).toISOString(),
      },
      freshnessMs: 30_000,
      currentAccountEmail: ACCOUNT,
      refreshFailed: false,
    });
    const dependencies: NonNullable<
      Parameters<typeof gate.qualifyUsageResumeChecks>[1]
    > = {
      ...gate.desktopUsageResumeGate,
      now: () => Date.now(),
      readRegistry: () => Promise.resolve([entry]),
      refresh: async (provider) => {
        await gate.readResumeUsageThroughLock(provider, lock);
        return read();
      },
      peek: () => Promise.resolve(read()),
      wakeBy: (provider) => lock.getState(provider).wakeBy,
      lockHeld: (provider) => lock.getState(provider).locked,
    };
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    summaryUpdatedAt = Date.now();
    const [held] = await gate.qualifyUsageResumeChecks([check], dependencies);
    expect(probe.calls).toHaveLength(0);
    expect(held.decision.kind).toBe('defer');
    const wakeBy = lock.getState('claude').wakeBy ?? 0;
    expect(wakeBy).toBe(resetsAt + 5_000 + 35_000);
    expect(
      held.decision.kind === 'defer' && Date.parse(held.decision.runAt),
    ).toBeLessThanOrEqual(wakeBy);
    await expect(
      gate.usageStillClear(interruption, dependencies),
    ).resolves.toBe(false);

    const events: unknown[] = [];
    lock.subscribeProviderClear((event) => events.push(event));
    await latch.reconcileProviderQuotaReached(
      'claude',
      latch.startQuotaObservation(),
    );
    expect(events).toEqual([
      { provider: 'claude', releasedAt: Date.now(), verified: true },
    ]);
    const [clear] = await gate.qualifyUsageResumeChecks([check], dependencies);
    expect(probe.calls).toHaveLength(1);
    expect(clear.decision).toEqual({ kind: 'dispatch' });
    await expect(
      gate.usageStillClear(interruption, dependencies),
    ).resolves.toBe(true);
  });

  it('F after the lock’s check releases it, a resume woken just after that check reads again and dispatches, not 15 minutes later', async () => {
    const resetsAt = Date.now() + 60 * MINUTE;
    let reads = 0;
    let read: LatchModuleNamespace.QuotaObservation | undefined;
    let summaryUpdatedAt = 0;
    const summary = (): ProviderUsageSummary => ({
      provider: 'claude',
      authState: 'authenticated',
      hasRemainingLimits: true,
      accountEmail: ACCOUNT,
      rateLimits: [
        {
          limitId: 'five_hour',
          primary: {
            usedPercent: 20,
            resetsAt: new Date(resetsAt + 5 * 60 * MINUTE).toISOString(),
          },
        },
      ],
      lastUpdatedAt: new Date(summaryUpdatedAt).toISOString(),
    });
    const reader: NativeUsageReader = {
      refreshProviderUsage: (): Promise<void> => {
        reads += 1;
        read = latch.startQuotaObservation();
        summaryUpdatedAt = Date.now();
        return Promise.resolve();
      },
      nativeUsageForResume: summary,
      nativeUsageReadObservation: () => read,
    };
    const lock = await startLock(probeStub(), {
      probe: lockModule.createNativeUsageProbe(() => Promise.resolve(reader)),
    });
    await latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );
    const gate = jest.requireActual<typeof GateModule>(
      '../automations/usage-limit-resume-gate',
    );
    const { check, entry } = scheduledResume(resetsAt);
    const dependencies: NonNullable<
      Parameters<typeof gate.qualifyUsageResumeChecks>[1]
    > = {
      ...gate.desktopUsageResumeGate,
      now: () => Date.now(),
      readRegistry: () => Promise.resolve([entry]),
      refresh: async (provider) => {
        await gate.readResumeUsageThroughLock(provider, lock);
        return {
          summary: summary(),
          freshnessMs: USAGE_RESUME_FRESHNESS_MS,
          currentAccountEmail: ACCOUNT,
          refreshFailed: false,
        };
      },
      peek: () =>
        Promise.resolve({
          summary: summary(),
          freshnessMs: USAGE_RESUME_FRESHNESS_MS,
          currentAccountEmail: ACCOUNT,
          refreshFailed: false,
        }),
      wakeBy: (provider) => lock.getState(provider).wakeBy,
      lockHeld: (provider) => lock.getState(provider).locked,
    };

    const nextCheckAt = resetsAt + 5_000;
    await jest.advanceTimersByTimeAsync(nextCheckAt - Date.now());
    expect(reads).toBe(1);
    expect(lock.getState('claude').locked).toBe(false);

    await jest.advanceTimersByTimeAsync(35_000);
    const [qualification] = await gate.qualifyUsageResumeChecks(
      [check],
      dependencies,
    );
    expect(reads).toBe(2);
    expect(qualification.decision).toEqual({ kind: 'dispatch' });
  });

  it('F two resume gates at once start one read through the lock, reuse it within the gate’s window, and never reuse a check that published no summary', async () => {
    const probe = probeStub();
    probe.hold = true;
    const lock = await startLock(probe);
    const gate = jest.requireActual<typeof GateModule>(
      '../automations/usage-limit-resume-gate',
    );
    const reading = [
      gate.readResumeUsageThroughLock('claude', lock),
      gate.readResumeUsageThroughLock('claude', lock),
    ];
    await jest.advanceTimersByTimeAsync(0);
    expect(probe.calls).toHaveLength(1);
    probe.pending.splice(0).forEach((reply) => reply({ kind: 'available' }));
    await Promise.all(reading);

    await jest.advanceTimersByTimeAsync(USAGE_RESUME_FRESHNESS_MS - 1);
    await Promise.all([
      gate.readResumeUsageThroughLock('claude', lock),
      gate.readResumeUsageThroughLock('claude', lock),
    ]);
    expect(probe.calls).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1);
    const again = [
      gate.readResumeUsageThroughLock('claude', lock),
      gate.readResumeUsageThroughLock('claude', lock),
    ];
    await jest.advanceTimersByTimeAsync(0);
    expect(probe.calls).toHaveLength(2);
    probe.pending.splice(0).forEach((reply) => reply({ kind: 'available' }));
    await Promise.all(again);
    expect(lock.isResultFresh('claude')).toBe(true);

    probe.hold = false;
    await jest.advanceTimersByTimeAsync(USAGE_RESUME_FRESHNESS_MS);
    await gate.readResumeUsageThroughLock('claude', lock);
    expect(probe.calls).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(lock.isResultFresh('claude')).toBe(true);
    expect(lock.isResultFresh('claude', USAGE_RESUME_FRESHNESS_MS)).toBe(false);
    await gate.readResumeUsageThroughLock('claude', lock);
    expect(probe.calls).toHaveLength(4);
  });
});

describe('CAN-9815 a Bot routine waits for the usage reset, then runs once', () => {
  const HOUR = 60 * 60_000;

  function routine(
    id: string,
    target: { projectId: string; worktreeId: string; chatId: string },
    model: string,
    nextRunAt: string,
  ): Record<string, unknown> {
    const created = new Date(Date.now() - 24 * HOUR).toISOString();
    return {
      version: 1,
      id,
      name: `Routine ${id}`,
      enabled: true,
      schedule: { kind: 'cron', expression: '0 * * * *', timezone: 'local' },
      action: {
        type: 'worktree_session_prompt',
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        prompt: 'Daily check',
        inputMode: 'typed',
        model,
      },
      createdAt: created,
      updatedAt: created,
      nextRunAt,
      failureCount: 0,
    };
  }

  it('holds a due routine on a locked provider, keeps it due, and runs its held occurrence once on release', async () => {
    mockChat.tab = chatTab(BOT.chatId);
    jest.doMock('../automations/native-chat-dispatch', () => ({
      ...jest.requireActual<object>('../automations/native-chat-dispatch'),
      refusesNativeChatDispatch: (): boolean => false,
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const paths = await import('../lib/paths');
        const uninstall = paths.installDesktopWorktreeRowSource();
        try {
          await writeWorkEntries(paths);
          const work = await import('../canopy-runtime/daemon-chat-work');
          work.setDaemonChatWorkSourceForTests({ hostsChats: () => false });
          const heldAt = new Date(
            Math.floor((Date.now() - 3 * HOUR) / HOUR) * HOUR,
          ).toISOString();
          const file = paths.getAutomationsFilePath();
          await mkdir(join(file, '..'), { recursive: true });
          await writeFile(
            file,
            JSON.stringify({
              version: 1,
              updatedAt: new Date().toISOString(),
              activities: [
                routine('bot-claude', BOT, 'opus[1m]', heldAt),
                routine(
                  'orchestrator-codex',
                  ORCHESTRATOR,
                  'gpt-5.2-codex',
                  heldAt,
                ),
              ],
              recentRuns: [],
            }),
          );
          (
            await import('@canopy/execution-engine/model-catalog')
          ).initClaudeModels([{ id: 'opus[1m]', label: 'Opus' }]);
          const latch = await import('../agents/ai-credits-quota-state');
          await usageAuthority.restartUsageAuthority(latch);
          await latch.markProviderQuotaReached(
            'claude',
            Date.now() + HOUR,
            latch.startQuotaObservation(),
          );
          const lock = await import('../agents/provider-usage-lock');
          const disposeLock = lock.startProviderUsageLock();
          const service = (
            await import('../automations/service')
          ).getAutomationsService();
          const dueCheck = (): Promise<void> =>
            (
              service as unknown as { runDueCheck(): Promise<void> }
            ).runDueCheck();
          const find = async (
            id: string,
          ): Promise<ScheduledActivity | undefined> =>
            (await service.allActivities()).find((a) => a.id === id);
          await service.start();
          try {
            await dueCheck();
            const held = await find('bot-claude');
            expect(held?.nextRunAt).toBe(heldAt);
            expect(held?.usageLimitWait).toMatchObject({
              provider: 'claude',
              scheduledFor: heldAt,
            });
            const onDisk = JSON.parse(await readFile(file, 'utf8')) as {
              activities: { id: string; usageLimitWait?: { since: string } }[];
            };
            const since = onDisk.activities.find((a) => a.id === 'bot-claude')
              ?.usageLimitWait?.since;
            expect(since).toBeDefined();
            const codex = await find('orchestrator-codex');
            expect(codex?.usageLimitWait).toBeUndefined();
            expect(codex?.lastScheduledFor).toBe(heldAt);

            await dueCheck();
            expect((await find('bot-claude'))?.usageLimitWait?.since).toBe(
              since,
            );

            const heldRuns = async (): Promise<ScheduledActivityRun[]> =>
              (
                await service.listRuns({ activityId: 'bot-claude' })
              ).runs.filter((run) => run.scheduledFor === heldAt);

            await latch.clearProviderQuotaReached('claude');
            for (let i = 0; i < 500; i += 1) {
              if ((await heldRuns()).length > 0) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const ran = await find('bot-claude');
            expect(ran?.usageLimitWait).toBeUndefined();
            expect(Date.parse(ran?.nextRunAt ?? '')).toBeGreaterThan(
              Date.now(),
            );
            expect(await heldRuns()).toHaveLength(1);

            await dueCheck();
            expect(await heldRuns()).toHaveLength(1);
            await endProcess({ schedulers: new Set([service]), quit: false });
          } finally {
            service.stop();
            work.setDaemonChatWorkSourceForTests();
            disposeLock();
          }
        } finally {
          uninstall();
        }
      });
    } finally {
      forgetDoMock('../automations/native-chat-dispatch');
    }
  });
});

describe('CAN-11017 a schedule due while memory is high waits, then runs once', () => {
  const HOUR = 60 * 60_000;
  let refusesDispatch = false;

  interface MemoryRoutine {
    heldAt: string;
    dueCheck: () => Promise<void>;
    find: () => Promise<ScheduledActivity | undefined>;
    findSecond: () => Promise<ScheduledActivity | undefined>;
    heldRuns: () => Promise<ScheduledActivityRun[]>;
    setLevel: (level: 'normal' | 'warn' | 'critical') => void;
    isHeld: () => boolean;
    waitLabel: (activity: ScheduledActivity) => string | undefined;
    heldLabel: string;
    refuseDispatch: (refuse: boolean) => void;
  }

  async function withMemoryRoutine(
    body: (routine: MemoryRoutine) => Promise<void>,
    options: { second?: boolean } = {},
  ): Promise<void> {
    mockChat.tab = chatTab(BOT.chatId);
    refusesDispatch = false;
    jest.doMock('../automations/native-chat-dispatch', () => ({
      ...jest.requireActual<object>('../automations/native-chat-dispatch'),
      refusesNativeChatDispatch: (): boolean => refusesDispatch,
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const paths = await import('../lib/paths');
        const uninstall = paths.installDesktopWorktreeRowSource();
        try {
          await writeWorkEntries(paths);
          const work = await import('../canopy-runtime/daemon-chat-work');
          work.setDaemonChatWorkSourceForTests({
            hostsChats: (): boolean => false,
          });
          const heldAt = new Date(
            Math.floor((Date.now() - 2 * HOUR) / HOUR) * HOUR,
          ).toISOString();
          const created = new Date(Date.now() - 24 * HOUR).toISOString();
          const routine = (id: string): Record<string, unknown> => ({
            version: 1,
            id,
            name: `Routine ${id}`,
            enabled: true,
            schedule: {
              kind: 'cron',
              expression: '0 * * * *',
              timezone: 'local',
            },
            action: {
              type: 'worktree_session_prompt',
              workspaceId: BOT.projectId,
              worktreeId: BOT.worktreeId,
              chatId: BOT.chatId,
              prompt: 'Daily check',
              inputMode: 'typed',
              model: 'opus[1m]',
            },
            createdAt: created,
            updatedAt: created,
            nextRunAt: heldAt,
            failureCount: 0,
          });
          const file = paths.getAutomationsFilePath();
          await mkdir(join(file, '..'), { recursive: true });
          await writeFile(
            file,
            JSON.stringify({
              version: 1,
              updatedAt: new Date().toISOString(),
              activities: [
                routine('memory-routine'),
                ...(options.second ? [routine('memory-routine-2')] : []),
              ],
              recentRuns: [],
            }),
          );
          (
            await import('@canopy/execution-engine/model-catalog')
          ).initClaudeModels([{ id: 'opus[1m]', label: 'Opus' }]);
          const latch = await import('../agents/ai-credits-quota-state');
          await usageAuthority.restartUsageAuthority(latch);
          const memoryHold = await import('../lib/memory-hold');
          let levelListener:
            | ((level: 'normal' | 'warn' | 'critical') => void)
            | undefined;
          memoryHold.bindMemoryHoldToHeapGuard({
            snapshot: (): { currentLevel: 'warn' } => ({
              currentLevel: 'warn',
            }),
            onLevelChange: (listener): (() => void) => {
              levelListener = (level): void => listener(level, 'warn');
              return (): void => undefined;
            },
          });
          expect(memoryHold.isMemoryHoldActive()).toBe(true);
          const { scheduleWaitLabel, MEMORY_HOLD_LABEL } =
            await import('@canopy/desktop-shared/lib/automation-memory-hold');
          const service = (
            await import('../automations/service')
          ).getAutomationsService();
          await service.start();
          try {
            await body({
              heldAt,
              dueCheck: (): Promise<void> =>
                (
                  service as unknown as { runDueCheck(): Promise<void> }
                ).runDueCheck(),
              find: async (): Promise<ScheduledActivity | undefined> =>
                (await service.allActivities()).find(
                  (a) => a.id === 'memory-routine',
                ),
              findSecond: async (): Promise<ScheduledActivity | undefined> =>
                (await service.allActivities()).find(
                  (a) => a.id === 'memory-routine-2',
                ),
              heldRuns: async (): Promise<ScheduledActivityRun[]> =>
                (
                  await service.listRuns({ activityId: 'memory-routine' })
                ).runs.filter((run) => run.scheduledFor === heldAt),
              setLevel: (level): void => levelListener?.(level),
              isHeld: (): boolean => memoryHold.isMemoryHoldActive(),
              waitLabel: scheduleWaitLabel,
              heldLabel: MEMORY_HOLD_LABEL,
              refuseDispatch: (refuse): void => {
                refusesDispatch = refuse;
              },
            });
            await endProcess({ schedulers: new Set([service]), quit: false });
          } finally {
            service.stop();
            work.setDaemonChatWorkSourceForTests();
            memoryHold.resetMemoryHoldForTests();
          }
        } finally {
          uninstall();
        }
      });
    } finally {
      forgetDoMock('../automations/native-chat-dispatch');
    }
  }

  async function until(done: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 500; i += 1) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('keeps the occurrence due with a Delayed hold, never counts it as a failure, and runs it once at the release', async () => {
    await withMemoryRoutine(
      async ({
        heldAt,
        dueCheck,
        find,
        heldRuns,
        setLevel,
        isHeld,
        waitLabel,
        heldLabel,
      }) => {
        await dueCheck();
        const held = await find();
        expect(held?.nextRunAt).toBe(heldAt);
        expect(held?.memoryHold).toMatchObject({ scheduledFor: heldAt });
        expect(held ? waitLabel(held) : undefined).toBe(heldLabel);
        expect(heldLabel).toBe('Delayed · waiting for memory');
        expect(held?.failureCount).toBe(0);
        expect(await heldRuns()).toEqual([]);

        const since = held?.memoryHold?.since;
        await dueCheck();
        expect((await find())?.memoryHold?.since).toBe(since);
        expect(await heldRuns()).toEqual([]);

        setLevel('normal');
        expect(isHeld()).toBe(false);
        await until(async () => (await heldRuns()).length > 0);
        const ran = await find();
        expect(ran?.memoryHold).toBeUndefined();
        expect(Date.parse(ran?.nextRunAt ?? '')).toBeGreaterThan(Date.now());
        expect(await heldRuns()).toHaveLength(1);

        await dueCheck();
        expect(await heldRuns()).toHaveLength(1);
      },
    );
  });

  it('drops the memory hold at the release even when the occurrence keeps waiting for another reason', async () => {
    await withMemoryRoutine(
      async ({
        heldAt,
        dueCheck,
        find,
        heldRuns,
        setLevel,
        waitLabel,
        heldLabel,
        refuseDispatch,
      }) => {
        await dueCheck();
        const held = await find();
        expect(held?.memoryHold).toMatchObject({ scheduledFor: heldAt });
        expect(held ? waitLabel(held) : undefined).toBe(heldLabel);

        refuseDispatch(true);
        setLevel('normal');
        await until(async () => (await find())?.memoryHold === undefined);
        await dueCheck();
        const waiting = await find();
        expect(waiting?.memoryHold).toBeUndefined();
        expect(waiting ? waitLabel(waiting) : undefined).not.toBe(heldLabel);
        expect(waiting?.nextRunAt).toBe(heldAt);
        expect(waiting?.failureCount).toBe(0);
        expect(await heldRuns()).toEqual([]);
      },
    );
  });

  it('starts held schedules one at a time at the release, oldest first, even when a full due pass runs between them', async () => {
    await withMemoryRoutine(
      async ({ heldAt, dueCheck, find, findSecond, setLevel }) => {
        await dueCheck();
        expect((await find())?.memoryHold).toMatchObject({
          scheduledFor: heldAt,
        });
        expect((await findSecond())?.memoryHold).toMatchObject({
          scheduledFor: heldAt,
        });

        setLevel('normal');
        await until(async () => (await find())?.memoryHold === undefined);
        expect((await find())?.memoryHold).toBeUndefined();
        expect((await findSecond())?.memoryHold).toMatchObject({
          scheduledFor: heldAt,
        });
        await dueCheck();
        expect((await findSecond())?.memoryHold).toMatchObject({
          scheduledFor: heldAt,
        });
        await until(async () => (await findSecond())?.memoryHold === undefined);
        expect((await findSecond())?.memoryHold).toBeUndefined();
      },
      { second: true },
    );
  });

  it('shows Delayed while its chat is busy with a held queue, and runs once when memory and the chat are free', async () => {
    mockChat.worktreeSessions = [
      { chatId: BOT.chatId, turnActive: false, pendingMessageCount: 1 },
    ];
    await withMemoryRoutine(
      async ({
        heldAt,
        dueCheck,
        find,
        heldRuns,
        setLevel,
        waitLabel,
        heldLabel,
      }) => {
        await dueCheck();
        const held = await find();
        expect(held?.nextRunAt).toBe(heldAt);
        expect(held?.memoryHold).toMatchObject({ scheduledFor: heldAt });
        expect(held ? waitLabel(held) : undefined).toBe(heldLabel);
        expect(held?.failureCount).toBe(0);
        expect(await heldRuns()).toEqual([]);

        setLevel('normal');
        await until(async () => (await find())?.memoryHold === undefined);
        const waiting = await find();
        expect(waiting?.memoryHold).toBeUndefined();
        expect(waiting?.nextRunAt).toBe(heldAt);
        expect(waiting?.failureCount).toBe(0);
        expect(await heldRuns()).toEqual([]);

        mockChat.worktreeSessions = [];
        await dueCheck();
        await until(async () => (await heldRuns()).length > 0);
        expect(await heldRuns()).toHaveLength(1);
        await dueCheck();
        expect(await heldRuns()).toHaveLength(1);
      },
    );
  });
});

describe('CAN-9815 a paused Bot workflow run resumes once when its provider clears', () => {
  const MINUTE = 60_000;
  type Resume = BotRunUsageResumeDeps['resume'];

  function reason(
    id: string,
    provider: 'claude' | 'codex',
    kind: PipelineStatusReason['kind'] = 'provider_usage_limit',
  ): PipelineStatusReason {
    return {
      id,
      kind,
      code:
        kind === 'input_required' ? 'input_requested' : 'usage_limit_exceeded',
      provider,
      account_scope: 'native',
      detected_at: new Date(Date.now() - 10 * MINUTE).toISOString(),
      resets_at: new Date(Date.now() + 60 * MINUTE).toISOString(),
      source: { job_id: 'job', step_id: 'step', attempt: 1, iteration: 0 },
    };
  }

  function run(
    id: string,
    reasons: PipelineStatusReason[],
    owner: { projectId: string; originProjectId?: string },
  ): ExecutionState {
    return {
      id,
      status: 'paused',
      project_id: owner.projectId,
      ...(owner.originProjectId
        ? {
            agent_origin: {
              projectId: owner.originProjectId,
              worktreeId: 'task',
              chatId: 'chat',
            },
          }
        : {}),
      pending_pauses: [],
      status_reasons: reasons,
    } as unknown as ExecutionState;
  }

  it('resumes each eligible Bot run once per pause, without putting the lock back, and leaves every other run alone', async () => {
    await jest.isolateModulesAsync(async () => {
      const latch = await import('../agents/ai-credits-quota-state');
      const quotaLatch = await import('../pipelines/pipeline-quota-latch');
      const lock = await import('../agents/provider-usage-lock');
      const { startBotRunUsageResume } =
        await import('../pipelines/bot-run-usage-resume');
      await usageAuthority.restartUsageAuthority(latch);
      for (const provider of ['claude', 'codex'] as const)
        await latch.markProviderQuotaReached(
          provider,
          Date.now() + 60 * MINUTE,
          latch.startQuotaObservation(Date.now() - 10 * MINUTE),
        );
      const disposeLock = lock.startProviderUsageLock();

      const stored = new Map<string, ExecutionState>(
        [
          run('bot-in-user-repo', [reason('r-bot', 'claude')], {
            projectId: 'user-project',
            originProjectId: BOT.projectId,
          }),
          run('orchestrator', [reason('r-orch', 'claude')], {
            projectId: 'app-advisor',
          }),
          run('not-a-bot', [reason('r-user', 'claude')], {
            projectId: 'user-project',
          }),
          run('bot-codex', [reason('r-codex', 'codex')], {
            projectId: BOT.projectId,
          }),
          run(
            'bot-mixed',
            [
              reason('r-mix', 'claude'),
              reason('r-input', 'claude', 'input_required'),
            ],
            { projectId: BOT.projectId },
          ),
          run(
            'bot-both',
            [
              reason('r-both-claude', 'claude'),
              reason('r-both-codex', 'codex'),
            ],
            { projectId: BOT.projectId },
          ),
        ].map((state) => [state.id, state]),
      );
      let listing: () => ExecutionState[] = () =>
        [...stored.values()]
          .filter((state) => state.status === 'paused')
          .map((state) => structuredClone(state));
      let listed = 0;
      const outcomes: { id: string; status: string }[] = [];
      const resume: Resume = async (request) => {
        const state = stored.get(request.executionId);
        if (!state) return Promise.reject(new Error('not found'));
        if (request.replayQuotaLatch !== false)
          await quotaLatch.latchNativeQuotaFromResumedReasons(
            state.status_reasons,
            request.statusReasonIds,
          );
        const current = new Set(state.status_reasons.map((r) => r.id));
        const ids = (request.statusReasonIds ?? []).filter((id) =>
          current.has(id),
        );
        if (ids.length === 0) {
          outcomes.push({ id: state.id, status: 'stale-noop' });
          return Promise.resolve({ status: 'stale-noop', state });
        }
        state.status_reasons = state.status_reasons.filter(
          (r) => !ids.includes(r.id),
        );
        state.status = 'running';
        outcomes.push({ id: state.id, status: 'started' });
        return Promise.resolve({ status: 'started', state });
      };
      const settle = async (passes: number): Promise<void> => {
        for (let i = 0; i < 500 && listed < passes; i += 1)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(listed).toBe(passes);
        await new Promise((resolve) => setTimeout(resolve, 20));
      };
      const dispose = startBotRunUsageResume({
        subscribeProviderClear: lock.subscribeProviderClear,
        isClear: (provider) => !lock.getProviderUsageLockState(provider).locked,
        whenLockStarted: lock.whenProviderUsageLockStarted,
        listPausedExecutions: () => {
          listed += 1;
          return Promise.resolve(listing());
        },
        resume,
        getWindow: () => null,
        now: Date.now,
        info: () => undefined,
        warn: () => undefined,
      });
      try {
        await settle(1);
        const staleRead = structuredClone(stored.get('bot-in-user-repo'));
        expect(outcomes).toEqual([]);

        await latch.clearProviderQuotaReached('claude');
        await settle(2);
        expect(outcomes).toEqual([
          { id: 'bot-in-user-repo', status: 'started' },
          { id: 'orchestrator', status: 'started' },
        ]);
        expect(lock.getProviderUsageLockState('claude').locked).toBe(false);

        listing = (): ExecutionState[] =>
          staleRead ? [structuredClone(staleRead)] : [];
        await latch.markProviderQuotaReached(
          'claude',
          Date.now() + 60 * MINUTE,
          latch.startQuotaObservation(),
        );
        await latch.clearProviderQuotaReached('claude');
        await settle(3);
        expect(outcomes.slice(2)).toEqual([
          { id: 'bot-in-user-repo', status: 'stale-noop' },
        ]);
        listing = (): ExecutionState[] =>
          [...stored.values()]
            .filter((state) => state.status === 'paused')
            .map((state) => structuredClone(state));

        await latch.clearProviderQuotaReached('codex');
        await settle(4);
        expect(outcomes.slice(3)).toEqual([
          { id: 'bot-codex', status: 'started' },
          { id: 'bot-both', status: 'started' },
        ]);
        expect(stored.get('not-a-bot')?.status).toBe('paused');
        expect(stored.get('bot-mixed')?.status).toBe('paused');
      } finally {
        dispose();
        disposeLock();
      }
    });
  });

  it('resumes a paused Bot run on the startup pass when its provider reads clear, as after a limit dropped while the app was closed', async () => {
    await jest.isolateModulesAsync(async () => {
      const latch = await import('../agents/ai-credits-quota-state');
      const lock = await import('../agents/provider-usage-lock');
      const { startBotRunUsageResume } =
        await import('../pipelines/bot-run-usage-resume');
      await usageAuthority.restartUsageAuthority(latch);
      const disposeLock = lock.startProviderUsageLock();
      const state = run('bot-after-restart', [reason('r-restart', 'claude')], {
        projectId: BOT.projectId,
      });
      const resumed: string[][] = [];
      const dispose = startBotRunUsageResume({
        subscribeProviderClear: lock.subscribeProviderClear,
        isClear: (provider) => !lock.getProviderUsageLockState(provider).locked,
        whenLockStarted: lock.whenProviderUsageLockStarted,
        listPausedExecutions: () =>
          Promise.resolve(state.status === 'paused' ? [state] : []),
        resume: (request) => {
          resumed.push(request.statusReasonIds ?? []);
          state.status = 'running';
          return Promise.resolve({ status: 'started', state });
        },
        getWindow: () => null,
        now: Date.now,
        info: () => undefined,
        warn: () => undefined,
      });
      try {
        await lock.whenProviderUsageLockStarted();
        for (let i = 0; i < 500 && resumed.length === 0; i += 1)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(resumed).toEqual([['r-restart']]);
      } finally {
        dispose();
        disposeLock();
      }
    });
  });
});

describe('CAN-10055 a Bot run a clean quit paused resumes once after the restart', () => {
  const MINUTE = 60_000;
  type Resume = BotRunUsageResumeDeps['resume'];
  const OTHER_BOT = 'bot--zzzzzzzzzzzzzzzzzzzzzzzzzz';

  const quitFrom = Date.now() - 30 * MINUTE;
  const quitTo = quitFrom + MINUTE;
  const inQuit = new Date(quitFrom + 10_000).toISOString();
  const afterQuit = new Date(quitTo + 5 * MINUTE).toISOString();

  function shutdownReason(
    id: string,
    options: {
      detectedAt?: string;
      kind?: PipelineStatusReason['kind'];
      provider?: 'claude' | 'codex';
      step?: string;
    } = {},
  ): PipelineStatusReason {
    return {
      id,
      kind: options.kind ?? 'app_shutdown',
      code: options.kind ?? 'app_shutdown',
      ...(options.provider ? { provider: options.provider } : {}),
      detected_at: options.detectedAt ?? inQuit,
      source: {
        job_id: 'job',
        step_id: options.step ?? 'step',
        attempt: 0,
        iteration: 1,
      },
    } as PipelineStatusReason;
  }

  function pausedRun(
    id: string,
    initiator: Record<string, unknown> | undefined,
    reasons: PipelineStatusReason[],
    extra: Record<string, unknown> = {},
  ): ExecutionState {
    return {
      id,
      status: 'paused',
      project_id: BOT.projectId,
      agent_origin: { ...BOT },
      ...(initiator ? { initiator } : {}),
      pending_pauses: [],
      status_reasons: reasons,
      jobs: { job: { steps: {} } },
      ...extra,
    } as unknown as ExecutionState;
  }

  const botChat = { kind: 'agent', chat: { ...BOT } };
  const botRoutine = {
    kind: 'automation',
    automationId: 'bot-routine',
    background: true,
  };

  function runStore(states: ExecutionState[]): {
    stored: Map<string, ExecutionState>;
    outcomes: { id: string; status: string; ids: string[] }[];
    resume: Resume;
  } {
    const stored = new Map(states.map((state) => [state.id, state]));
    const outcomes: { id: string; status: string; ids: string[] }[] = [];
    const resume: Resume = (request) => {
      const state = stored.get(request.executionId);
      if (!state) return Promise.reject(new Error('not found'));
      const current = new Set([
        ...state.status_reasons.map((reason) => reason.id),
        ...(state.shutdown_checkpoint ? [state.shutdown_checkpoint.id] : []),
      ]);
      const ids = (request.statusReasonIds ?? []).filter((id) =>
        current.has(id),
      );
      if (ids.length === 0) {
        outcomes.push({ id: state.id, status: 'stale-noop', ids });
        return Promise.resolve({ status: 'stale-noop', state });
      }
      state.status_reasons = state.status_reasons.filter(
        (reason) => !ids.includes(reason.id),
      );
      delete state.shutdown_checkpoint;
      state.status = 'running';
      outcomes.push({ id: state.id, status: 'started', ids });
      return Promise.resolve({ status: 'started', state });
    };
    return { stored, outcomes, resume };
  }

  const fileIo = (): { dataDir: string; write: typeof writeFile } => ({
    dataDir: root,
    write: writeFile,
  });

  async function launch(
    lock: typeof LockModuleNamespace,
    listing: () => ExecutionState[],
    resume: Resume,
    write: typeof writeFile = writeFile,
  ): Promise<{
    settle: (passes: number) => Promise<void>;
    dispose: () => void;
  }> {
    const restart = await import('../pipelines/bot-run-restart-resume');
    const { startBotRunUsageResume } =
      await import('../pipelines/bot-run-usage-resume');
    let listed = 0;
    let finished = 0;
    const waiting: { passes: number; done: () => void }[] = [];
    const isClear = (provider: 'claude' | 'codex'): boolean =>
      !lock.getProviderUsageLockState(provider).locked;
    const dispose = startBotRunUsageResume({
      subscribeProviderClear: lock.subscribeProviderClear,
      isClear,
      whenLockStarted: lock.whenProviderUsageLockStarted,
      listPausedExecutions: () => {
        listed += 1;
        return Promise.resolve(listing());
      },
      resume,
      getWindow: () => null,
      now: Date.now,
      info: () => undefined,
      warn: () => undefined,
      restart: {
        claim: (state, trigger, isStopped) =>
          restart.claimRestartResume(
            {
              dataDir: root,
              write,
              isClear,
              botAvailable: ({ initiator }) =>
                Promise.resolve(
                  initiator?.kind === 'automation'
                    ? initiator.automationId === 'bot-routine'
                    : initiator !== undefined &&
                        'chat' in initiator &&
                        initiator.chat?.projectId === BOT.projectId,
                ),
            },
            state,
            trigger,
            isStopped,
          ),
        chats: () => {
          finished += 1;
          for (const waiter of waiting)
            if (finished >= waiter.passes) waiter.done();
          return Promise.resolve();
        },
      },
    });
    const settle = async (passes: number): Promise<void> => {
      if (finished < passes)
        await new Promise<void>((done) => waiting.push({ passes, done }));
      expect(finished).toBe(passes);
      expect(listed).toBe(passes);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(listed).toBe(passes);
    };
    return { settle, dispose };
  }

  it('resumes each Bot-started run a clean quit paused, once across launches, and never a person’s, a rerun, a crash’s or another pause', async () => {
    await jest.isolateModulesAsync(async () => {
      const latch = await import('../agents/ai-credits-quota-state');
      const lock = await import('../agents/provider-usage-lock');
      const ledger = await import('../pipelines/bot-run-restart-resume');
      await usageAuthority.restartUsageAuthority(latch);
      const disposeLock = lock.startProviderUsageLock();
      const first = runStore([
        pausedRun('bot-chat-run', botChat, [shutdownReason('r-chat')]),
      ]);
      const before = await launch(
        lock,
        () => [...first.stored.values()].map((state) => structuredClone(state)),
        first.resume,
      );
      await before.settle(1);
      before.dispose();
      expect(first.outcomes).toEqual([]);

      await ledger.updateRestartResumeLedger(fileIo(), {
        window: [quitFrom, quitTo],
      });
      const homeRaced = pausedRun('home-raced', botChat, [
        shutdownReason('r-home'),
      ]);
      const store = runStore([
        pausedRun('bot-chat-run', botChat, [
          shutdownReason('r-chat', { provider: 'claude' }),
        ]),
        pausedRun('bot-routine-run', botRoutine, [], {
          shutdown_checkpoint: { id: 'c-routine', detected_at: inQuit },
        }),
        pausedRun('person-run', { kind: 'user' }, [shutdownReason('r-user')]),
        pausedRun(
          'run-now',
          { kind: 'automation', automationId: 'bot-routine' },
          [shutdownReason('r-now')],
        ),
        pausedRun(
          'person-schedule',
          { ...botRoutine, automationId: 'person-routine' },
          [shutdownReason('r-person-schedule')],
        ),
        pausedRun('rerun', botChat, [shutdownReason('r-rerun')], {
          rerun_source_id: 'source',
        }),
        pausedRun('crash', botChat, [
          shutdownReason('r-crash', { detectedAt: afterQuit }),
        ]),
        pausedRun('core-lost', botChat, [
          shutdownReason('r-core', { kind: 'core_lost' }),
        ]),
        pausedRun(
          'deleted-bot',
          { kind: 'agent', chat: { ...BOT, projectId: OTHER_BOT } },
          [shutdownReason('r-gone')],
        ),
        pausedRun('no-session', botChat, [shutdownReason('r-no-session')], {
          jobs: {
            job: {
              steps: {
                step: {
                  status: 'pending',
                  pause_reason: { id: 'agent-own', kind: 'app_shutdown' },
                },
              },
            },
          },
        }),
        homeRaced,
      ]);
      const listing = (): ExecutionState[] => {
        const read = [...store.stored.values()]
          .filter((state) => state.status === 'paused')
          .map((state) => structuredClone(state));
        void store.resume({
          executionId: 'home-raced',
          statusReasonIds: ['r-home'],
          initiationSource: 'user',
          getWindow: () => null,
        });
        return read;
      };
      const second = await launch(lock, listing, store.resume);
      await second.settle(1);
      second.dispose();
      expect(store.outcomes).toEqual([
        { id: 'home-raced', status: 'started', ids: ['r-home'] },
        { id: 'bot-chat-run', status: 'started', ids: ['r-chat'] },
        { id: 'bot-routine-run', status: 'started', ids: ['c-routine'] },
        { id: 'home-raced', status: 'stale-noop', ids: [] },
      ]);
      for (const id of [
        'person-run',
        'run-now',
        'person-schedule',
        'rerun',
        'crash',
        'core-lost',
        'deleted-bot',
        'no-session',
      ])
        expect(store.stored.get(id)?.status).toBe('paused');

      const replay = runStore([
        pausedRun('bot-chat-run', botChat, [
          shutdownReason('r-chat', { provider: 'claude' }),
        ]),
        pausedRun('bot-routine-run', botRoutine, [], {
          shutdown_checkpoint: { id: 'c-routine', detected_at: inQuit },
        }),
      ]);
      const third = await launch(
        lock,
        () =>
          [...replay.stored.values()].map((state) => structuredClone(state)),
        replay.resume,
      );
      await third.settle(1);
      third.dispose();
      expect(replay.outcomes).toEqual([]);
      disposeLock();
    });
  });

  it('a launch while Claude is limited resumes the run only after Claude’s clear, once', async () => {
    await jest.isolateModulesAsync(async () => {
      const latch = await import('../agents/ai-credits-quota-state');
      const lock = await import('../agents/provider-usage-lock');
      const ledger = await import('../pipelines/bot-run-restart-resume');
      await usageAuthority.restartUsageAuthority(latch);
      await latch.markProviderQuotaReached(
        'claude',
        Date.now() + 60 * MINUTE,
        latch.startQuotaObservation(Date.now() - 10 * MINUTE),
      );
      const disposeLock = lock.startProviderUsageLock();
      await ledger.updateRestartResumeLedger(fileIo(), {
        window: [quitFrom, quitTo],
      });
      const store = runStore([
        pausedRun('limited', botChat, [
          shutdownReason('r-limited', { provider: 'claude' }),
        ]),
      ]);
      const listing = (): ExecutionState[] =>
        [...store.stored.values()]
          .filter((state) => state.status === 'paused')
          .map((state) => structuredClone(state));
      const running = await launch(lock, listing, store.resume);
      try {
        await running.settle(1);
        expect(store.outcomes).toEqual([]);
        expect((await ledger.readRestartResumeLedger(fileIo()))?.k).toEqual([]);
        await latch.clearProviderQuotaReached('claude');
        await running.settle(2);
        expect(store.outcomes).toEqual([
          { id: 'limited', status: 'started', ids: ['r-limited'] },
        ]);
      } finally {
        running.dispose();
        disposeLock();
      }
    });
  });

  it('an unreadable ledger or a key that cannot be written resumes nothing', async () => {
    await jest.isolateModulesAsync(async () => {
      const latch = await import('../agents/ai-credits-quota-state');
      const lock = await import('../agents/provider-usage-lock');
      const ledger = await import('../pipelines/bot-run-restart-resume');
      await usageAuthority.restartUsageAuthority(latch);
      const disposeLock = lock.startProviderUsageLock();
      await ledger.updateRestartResumeLedger(fileIo(), {
        window: [quitFrom, quitTo],
      });
      const store = runStore([
        pausedRun('bot-chat-run', botChat, [shutdownReason('r-chat')]),
      ]);
      const listing = (): ExecutionState[] =>
        [...store.stored.values()].map((state) => structuredClone(state));
      const failedWrite = await launch(lock, listing, store.resume, () =>
        Promise.reject(new Error('disk full')),
      );
      await failedWrite.settle(1);
      failedWrite.dispose();
      expect(store.outcomes).toEqual([]);

      await Promise.all([
        ledger.updateRestartResumeLedger(fileIo(), { window: [1, 2] }),
        ledger.updateRestartResumeLedger(fileIo(), { window: [3, 4] }),
      ]);
      expect((await ledger.readRestartResumeLedger(fileIo()))?.w).toEqual([
        [quitFrom, quitTo],
        [1, 2],
        [3, 4],
      ]);
      await writeFile(join(root, 'bot-restart-resumes.json'), '{not json');
      expect(await ledger.readRestartResumeLedger(fileIo())).toBeNull();
      await expect(
        ledger.updateRestartResumeLedger(fileIo(), {
          window: [quitFrom, quitTo],
        }),
      ).rejects.toThrow('unreadable');
      const unreadable = await launch(lock, listing, store.resume);
      await unreadable.settle(1);
      unreadable.dispose();
      expect(store.outcomes).toEqual([]);
      disposeLock();
    });
  });
});

describe('CAN-10059 a Bot or Orchestrator chat a clean quit interrupted continues once after the restart', () => {
  const MINUTE = 60_000;
  const quitFrom = Date.now() - 30 * MINUTE;
  const quitTo = quitFrom + MINUTE;
  const stoppedAt = quitFrom + 20_000;
  const PERSON = {
    projectId: 'person-project',
    worktreeId: 'person-task',
    chatId: 'person-chat',
  };

  const fileIo = (): { dataDir: string; write: typeof writeFile } => ({
    dataDir: root,
    write: writeFile,
  });
  const queue = (): QueueHarness => {
    if (!mockQueue.harness) throw new Error('No chat queue.');
    return mockQueue.harness;
  };

  const quitRecord = (
    target: UsageLimitedChatTarget,
    provider = 'claude',
  ): {
    projectId: string;
    worktreeId: string;
    chatId: string;
    provider: string;
    detectedAt: number;
    userMessageId: string;
  } => ({
    ...target,
    provider,
    detectedAt: stoppedAt,
    userMessageId: WATCHER_TURN,
  });

  const restartedTab = (target: UsageLimitedChatTarget): PersistedChatTab => {
    const tab = chatTab(target.chatId);
    return {
      ...tab,
      messages: tab.messages.map((message) => ({
        ...message,
        timestamp: stoppedAt - MINUTE,
      })),
    };
  };

  const linkingQueue = (): QueueHarness =>
    createQueueHarness({
      dispatch: (send) => {
        const tab = mockChat.tab;
        if (tab)
          mockChat.tab = {
            ...tab,
            lastAcceptedUserMessageId: send.userMessageId,
            interruptedTurns: {
              [WATCHER_TURN]: { resumedBy: send.userMessageId },
            },
          };
        return Promise.resolve();
      },
    });

  async function launch(
    resume: App['resume'],
    lock: typeof LockModuleNamespace,
  ): Promise<{
    settle: (passes: number) => Promise<void>;
    dispose: () => void;
    results: unknown[];
  }> {
    const restart = await import('../pipelines/bot-run-restart-resume');
    const { startBotRunUsageResume } =
      await import('../pipelines/bot-run-usage-resume');
    const { assertBotTurnHomeAvailable } =
      await import('../bots/bot-services-runtime');
    const { restartChatBotProjectId } = await import('../bots/bot-work-limit');
    const isClear = (provider: 'claude' | 'codex'): boolean =>
      !lock.getProviderUsageLockState(provider).locked;
    const results: unknown[] = [];
    let passes = 0;
    const dispose = startBotRunUsageResume({
      subscribeProviderClear: lock.subscribeProviderClear,
      isClear,
      whenLockStarted: lock.whenProviderUsageLockStarted,
      listPausedExecutions: () => Promise.resolve([]),
      resume: () => Promise.reject(new Error('No paused runs.')),
      getWindow: () => null,
      now: Date.now,
      info: () => undefined,
      warn: () => undefined,
      restart: {
        claim: () => Promise.resolve(null),
        chats: (trigger, isStopped) =>
          restart
            .resumeRestartChats(
              {
                ...fileIo(),
                isClear,
                botAvailable: (projectId) =>
                  assertBotTurnHomeAvailable(projectId).then(
                    () => true,
                    () => false,
                  ),
                botOf: restartChatBotProjectId,
              },
              trigger,
              isStopped,
              async ({ projectId, worktreeId, chatId, ...interruption }) => {
                results.push(
                  await resume
                    .handleResumeUsageLimitedChats(
                      { targets: [{ projectId, worktreeId, chatId }] },
                      () => null,
                      { restart: interruption },
                    )
                    .catch((error: unknown) => error),
                );
              },
            )
            .finally(() => {
              passes += 1;
            }),
      },
    });
    const settle = async (count: number): Promise<void> => {
      for (let i = 0; i < 500 && passes < count; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(passes).toBe(count);
      await queue().flush();
    };
    return { settle, dispose, results };
  }

  describe.each([
    ['an Orchestrator chat', ORCHESTRATOR],
    ['a Bot chat', BOT],
  ])('in %s', (_label, target) => {
    it('sends one Continue, never the interrupted prompt, and no second one on the next launch', async () => {
      mockChat.tab = restartedTab(target);
      mockQueue.harness = linkingQueue();
      await inProcess(async ({ resume }) => {
        const latch = await import('../agents/ai-credits-quota-state');
        const lock = await import('../agents/provider-usage-lock');
        const ledger = await import('../pipelines/bot-run-restart-resume');
        await usageAuthority.restartUsageAuthority(latch);
        const disposeLock = lock.startProviderUsageLock();
        await ledger.updateRestartResumeLedger(fileIo(), {
          window: [quitFrom, quitTo],
          chats: [quitRecord(target), quitRecord(PERSON)],
        });

        const first = await launch(resume, lock);
        await first.settle(1);
        first.dispose();
        expect(mockChat.composerSends).toHaveLength(1);
        const sent = mockChat.composerSends[0]?.request;
        expect(
          computeUsageLimitResumePrompt(chatTab(target.chatId).messages)
            .resendsUserMessage,
        ).toBe(true);
        expect(sent).toMatchObject({
          ...target,
          text: 'Continue',
          resumesInterruptedTurn: true,
          autoResume: {
            reason: 'app_shutdown',
            resumesUserMessageId: WATCHER_TURN,
            resendsUserMessage: false,
          },
        });
        expect(sent).not.toHaveProperty('fileReferences');
        expect(sent).not.toHaveProperty('nativeAutomationRunInputId');
        expect(first.results).toEqual([{ resumedCount: 1, failedTargets: [] }]);
        const claimed = (await ledger.readRestartResumeLedger(fileIo()))?.k;
        expect(claimed).toHaveLength(1);
        expect(claimed?.[0]?.[0]).toContain(target.chatId);

        mockChat.tab = restartedTab(target);
        const second = await launch(resume, lock);
        await second.settle(1);
        second.dispose();
        expect(mockChat.composerSends).toHaveLength(1);
        expect(second.results).toEqual([]);
        disposeLock();
      });
    });

    it.each([
      [
        'its turn was already resumed',
        { interruptedTurns: { [WATCHER_TURN]: { resumedBy: 'x' } } },
      ],
      [
        'its turn was abandoned',
        { interruptedTurns: { [WATCHER_TURN]: { abandoned: true as const } } },
      ],
      [
        'the chat accepted a newer prompt',
        { lastAcceptedUserMessageId: 'newer' },
      ],
      [
        'the chat now uses another provider',
        { providerType: 'codex' as const },
      ],
      ['the chat records no provider', { providerType: undefined }],
    ])('sends nothing when %s', async (_case, change) => {
      mockChat.tab = { ...restartedTab(target), ...change };
      await inProcess(async ({ resume }) => {
        const result = await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
          {
            restart: {
              provider: 'claude',
              detectedAt: stoppedAt,
              userMessageId: WATCHER_TURN,
            },
          },
        );
        await queue().flush();
        expect(result).toEqual({ resumedCount: 0, failedTargets: [target] });
        expect(mockChat.composerSends).toEqual([]);
      });
    });
  });

  it('sends nothing for a person’s chat, a newer prompt or a busy chat, and starts a Continue only now', async () => {
    await inProcess(async ({ resume }) => {
      const sends = (): number => mockChat.composerSends.length;
      const restart = {
        provider: 'claude',
        detectedAt: stoppedAt,
        userMessageId: WATCHER_TURN,
      };
      mockChat.tab = restartedTab(PERSON);
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [PERSON] },
          () => null,
          { restart },
        ),
      ).toEqual({ resumedCount: 0, failedTargets: [PERSON] });
      expect(sends()).toBe(0);
      const tab = restartedTab(BOT);
      mockChat.tab = {
        ...tab,
        messages: [
          ...tab.messages,
          {
            id: 'newer',
            role: 'user',
            timestamp: stoppedAt + MINUTE,
            blocks: [{ type: 'text', text: 'Newer.' }],
          },
        ],
      };
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [BOT] },
          () => null,
          { restart },
        ),
      ).toEqual({ resumedCount: 0, failedTargets: [BOT] });
      expect(sends()).toBe(0);
      mockChat.tab = restartedTab(BOT);
      queue().setProviderTurnActive(BOT, true);
      const busy = await resume.handleResumeUsageLimitedChats(
        { targets: [BOT] },
        () => null,
        { restart },
      );
      await queue().flush();
      expect(busy).toEqual({
        resumedCount: 0,
        failedTargets: [],
        busyTargets: [BOT],
      });
      expect(queue().dispatches).toEqual([]);
      expect(
        queue()
          .service.getWorktreeSnapshots(BOT.projectId, BOT.worktreeId)
          .flatMap((snapshot) => snapshot.queue),
      ).toEqual([]);
    });
  });

  it('waits for Claude’s clear when Claude is limited at launch, then continues once; skips a deleted Bot', async () => {
    mockChat.tab = restartedTab(BOT);
    mockQueue.harness = linkingQueue();
    await inProcess(async ({ resume }) => {
      const latch = await import('../agents/ai-credits-quota-state');
      const lock = await import('../agents/provider-usage-lock');
      const ledger = await import('../pipelines/bot-run-restart-resume');
      await usageAuthority.restartUsageAuthority(latch);
      await latch.markProviderQuotaReached(
        'claude',
        Date.now() + 60 * MINUTE,
        latch.startQuotaObservation(Date.now() - 10 * MINUTE),
      );
      const disposeLock = lock.startProviderUsageLock();
      await ledger.updateRestartResumeLedger(fileIo(), {
        window: [quitFrom, quitTo],
        chats: [quitRecord(BOT)],
      });
      mockBots.records = [];
      await latch.clearProviderQuotaReached('claude');
      const deleted = await launch(resume, lock);
      await deleted.settle(1);
      deleted.dispose();
      expect(mockChat.composerSends).toEqual([]);
      expect((await ledger.readRestartResumeLedger(fileIo()))?.k).toEqual([]);

      mockBots.records = [
        {
          botId: botIdForProjectId(BOT.projectId),
          kind: 'custom',
          deletedAt: null,
        },
      ];
      await latch.markProviderQuotaReached(
        'claude',
        Date.now() + 60 * MINUTE,
        latch.startQuotaObservation(Date.now() - 10 * MINUTE),
      );
      const running = await launch(resume, lock);
      try {
        await running.settle(1);
        expect(mockChat.composerSends).toEqual([]);
        expect((await ledger.readRestartResumeLedger(fileIo()))?.k).toEqual([]);
        await latch.clearProviderQuotaReached('claude');
        await running.settle(2);
        expect(mockChat.composerSends).toHaveLength(1);
        expect(mockChat.composerSends[0]?.request.text).toBe('Continue');
      } finally {
        running.dispose();
        disposeLock();
      }
    });
  });

  it('never claims a record older than a week', async () => {
    mockChat.tab = restartedTab(BOT);
    mockQueue.harness = linkingQueue();
    await inProcess(async ({ resume }) => {
      const latch = await import('../agents/ai-credits-quota-state');
      const lock = await import('../agents/provider-usage-lock');
      const ledger = await import('../pipelines/bot-run-restart-resume');
      await usageAuthority.restartUsageAuthority(latch);
      const disposeLock = lock.startProviderUsageLock();
      await ledger.updateRestartResumeLedger(fileIo(), {
        window: [quitFrom, quitTo],
        chats: [
          { ...quitRecord(BOT), detectedAt: Date.now() - 8 * 24 * 60 * MINUTE },
        ],
      });
      const old = await launch(resume, lock);
      await old.settle(1);
      old.dispose();
      expect(mockChat.composerSends).toEqual([]);
      expect((await ledger.readRestartResumeLedger(fileIo()))?.k).toEqual([]);
      disposeLock();
    });
  });

  describe('CAN-10390 a chat in a task a Bot created', () => {
    const COWORK = 'cowork-person';
    const TASK = {
      projectId: COWORK,
      worktreeId: 'bot-made',
      chatId: 'bot-made',
    };
    const OWN = {
      projectId: COWORK,
      worktreeId: 'own-task',
      chatId: 'own-task',
    };

    async function writeTasks(): Promise<void> {
      const paths = await import('../lib/paths');
      const file = paths.getWorkspaceWorkEntriesFilePath(COWORK);
      await mkdir(dirname(file), { recursive: true });
      const createdAt = new Date().toISOString();
      await writeFile(
        file,
        JSON.stringify({
          version: 1,
          entries: [
            {
              id: TASK.worktreeId,
              createdAt,
              createdBy: {
                kind: 'bot',
                botId: botIdForProjectId(BOT.projectId),
              },
            },
            { id: OWN.worktreeId, createdAt },
          ],
        }),
      );
    }

    const homeOffer = (
      target: UsageLimitedChatTarget,
      detectedAt = stoppedAt,
    ): Parameters<typeof RegistryModule.recordInterruptedChats>[0][number] => ({
      ...target,
      provider: 'claude',
      detectedAt,
      interruptedUserMessageId: WATCHER_TURN,
      resumeReason: 'app_shutdown',
      workspaceName: 'Cowork',
      chatTitle: target.chatId,
    });

    beforeEach(() => {
      mockTaskProjects.items = [{ id: COWORK, type: 'cowork' }];
    });
    afterEach(() => {
      mockTaskProjects.items = null;
    });

    it('continues the Bot’s task chat once and clears its Home offer; a person’s task keeps its offer; no second Continue on the next launch', async () => {
      mockChat.tab = restartedTab(TASK);
      mockQueue.harness = linkingQueue();
      await inProcess(async ({ resume, registry }) => {
        const latch = await import('../agents/ai-credits-quota-state');
        const lock = await import('../agents/provider-usage-lock');
        const ledger = await import('../pipelines/bot-run-restart-resume');
        await usageAuthority.restartUsageAuthority(latch);
        const disposeLock = lock.startProviderUsageLock();
        await writeTasks();
        await registry.recordInterruptedChats([
          homeOffer(TASK),
          homeOffer(OWN),
        ]);
        await ledger.updateRestartResumeLedger(fileIo(), {
          window: [quitFrom, quitTo],
          chats: [quitRecord(TASK), quitRecord(OWN)],
        });

        const first = await launch(resume, lock);
        await first.settle(1);
        first.dispose();
        expect(mockChat.composerSends).toHaveLength(1);
        expect(mockChat.composerSends[0]?.request).toMatchObject({
          ...TASK,
          text: 'Continue',
          resumesInterruptedTurn: true,
          autoResume: {
            reason: 'app_shutdown',
            resumesUserMessageId: WATCHER_TURN,
            resendsUserMessage: false,
          },
        });
        expect(first.results).toEqual([{ resumedCount: 1, failedTargets: [] }]);
        expect(
          (await registry.readUsageLimitedChats(true)).map(
            (entry) => entry.chatId,
          ),
        ).toEqual([OWN.chatId]);
        expect(
          (await ledger.readRestartResumeLedger(fileIo()))?.k,
        ).toHaveLength(2);

        mockChat.tab = restartedTab(TASK);
        const second = await launch(resume, lock);
        await second.settle(1);
        second.dispose();
        expect(mockChat.composerSends).toHaveLength(1);
        expect(second.results).toEqual([]);
        disposeLock();
      });
    });

    it.each([
      ['continues when its Home offer is this interruption’s', stoppedAt, 1],
      ['sends nothing when the person already resumed it from Home', null, 0],
      [
        'sends nothing when the registry kept an older record of the chat',
        stoppedAt - MINUTE,
        0,
      ],
    ])('%s', async (_case, offerAt, resumedCount) => {
      mockChat.tab = restartedTab(TASK);
      mockQueue.harness = linkingQueue();
      await inProcess(async ({ resume, registry }) => {
        await writeTasks();
        if (offerAt !== null)
          await registry.recordInterruptedChats([homeOffer(TASK, offerAt)]);
        const result = await resume.handleResumeUsageLimitedChats(
          { targets: [TASK] },
          () => null,
          {
            restart: {
              provider: 'claude',
              detectedAt: stoppedAt,
              userMessageId: WATCHER_TURN,
            },
          },
        );
        await queue().flush();
        expect(result).toEqual({
          resumedCount,
          failedTargets: resumedCount === 1 ? [] : [TASK],
        });
        expect(mockChat.composerSends).toHaveLength(resumedCount);
      });
    });
  });

  it('keeps slice (b)’s run records when a chat is claimed, and reads a ledger with no chats', async () => {
    await jest.isolateModulesAsync(async () => {
      const ledger = await import('../pipelines/bot-run-restart-resume');
      await writeFile(
        join(root, 'bot-restart-resumes.json'),
        JSON.stringify({ w: [[quitFrom, quitTo]], k: [['run-key', quitTo]] }),
      );
      expect(await ledger.readRestartResumeLedger(fileIo())).toEqual({
        w: [[quitFrom, quitTo]],
        k: [['run-key', quitTo]],
      });
      await ledger.updateRestartResumeLedger(fileIo(), {
        window: [quitTo + MINUTE, quitTo + 2 * MINUTE],
        chats: [quitRecord(BOT)],
      });
      await ledger.updateRestartResumeLedger(fileIo(), {
        key: ['run-key-2', quitTo],
      });
      const read = await ledger.readRestartResumeLedger(fileIo());
      expect(read?.k).toEqual([
        ['run-key', quitTo],
        ['run-key-2', quitTo],
      ]);
      expect(read?.c).toHaveLength(1);
      await writeFile(
        join(root, 'bot-restart-resumes.json'),
        JSON.stringify({ w: [], k: [], c: [['x', 'y', 1]] }),
      );
      expect(await ledger.readRestartResumeLedger(fileIo())).toBeNull();
    });
  });
});

describe('CAN-9878 a waiting Bot or Orchestrator chat follows an account switch', () => {
  const MINUTE = 60_000;
  const OTHER = 'other@example.test';
  const THIRD = 'third@example.test';
  const gate = jest.requireActual<typeof GateModule>(
    '../automations/usage-limit-resume-gate',
  );
  let now = 0;
  let bannerResetAt = 0;
  let interruption: UsageLimitResumeInterruption;
  beforeEach(() => {
    jest.useRealTimers();
    now = Date.now();
    bannerResetAt = now + 600 * MINUTE;
    interruption = {
      provider: 'claude',
      detectedAt: now - 10 * MINUTE,
      userMessageId: WATCHER_TURN,
      accountEmail: ACCOUNT,
    };
  });
  const fixture = (
    target: typeof BOT,
  ): { entry: UsageLimitedChatEntry; check: UsageResumeCheck } => ({
    entry: {
      ...target,
      workspaceName: 'Project',
      chatTitle: 'Chat',
      provider: 'claude',
      detectedAt: interruption.detectedAt,
      interruptedUserMessageId: WATCHER_TURN,
      usageResumeAccountEmail: ACCOUNT,
      resetsAt: bannerResetAt,
    },
    check: {
      action: {
        type: 'worktree_session_prompt',
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        prompt: 'continue',
        resumeWhen: 'provider_usage_clear',
        usageResumeInterruption: interruption,
      },
      createdAt: interruption.detectedAt,
    },
  });
  const decide = async (
    target: typeof BOT,
    signedIn: string,
    summaryAccount: string,
    usedPercent: number,
    resetsAt?: string,
  ): Promise<{
    decision: UsageResumeQualification['decision'];
    scheduledClear: boolean;
    clickClear: boolean;
  }> => {
    const { rateLimits } = parseClaudeUsageDetails({
      five_hour: {
        utilization: usedPercent,
        resets_at: resetsAt ?? new Date(now + 120 * MINUTE).toISOString(),
      },
    });
    const read = {
      summary: {
        provider: 'claude' as const,
        authState: 'authenticated' as const,
        accountEmail: summaryAccount,
        lastUpdatedAt: new Date(now).toISOString(),
        hasRemainingLimits: usedPercent < 100,
        rateLimits,
      },
      freshnessMs: USAGE_RESUME_FRESHNESS_MS,
      currentAccountEmail: signedIn,
      signedInAccountEmail: signedIn,
      refreshFailed: false,
    };
    const { entry, check } = fixture(target);
    const dependencies: typeof gate.desktopUsageResumeGate = {
      now: () => now,
      readRegistry: () => Promise.resolve([entry]),
      refresh: () => Promise.resolve(read),
      peek: () => Promise.resolve(read),
      lockHeld: () => false,
    };
    const [qualification] = await gate.qualifyUsageResumeChecks(
      [check],
      dependencies,
    );
    if (!qualification) throw new Error('No qualification.');
    return {
      decision: qualification.decision,
      scheduledClear: await gate.usageStillClear(
        interruption,
        dependencies,
        true,
      ),
      clickClear: await gate.usageStillClear(interruption, dependencies),
    };
  };

  it.each([
    ['an Orchestrator chat', ORCHESTRATOR],
    ['a Bot chat', BOT],
  ])(
    'in %s, a switch while it waits resumes it on the new account once that account reads clear',
    async (_label, target) => {
      expect(await decide(target, OTHER, OTHER, 4)).toEqual({
        decision: { kind: 'dispatch' },
        scheduledClear: true,
        clickClear: false,
      });
    },
  );

  it('an ordinary worktree chat still stops as uncheckable after a switch', async () => {
    const worktreeChat = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
    expect((await decide(worktreeChat, OTHER, OTHER, 4)).decision).toEqual({
      kind: 'stop',
      reason: USAGE_RESUME_UNCHECKABLE,
    });
  });

  it('a switch to an account that is also limited keeps it waiting, until that account’s reset, not the old one’s', async () => {
    const newReset = new Date(now + 90 * MINUTE).toISOString();
    expect(await decide(BOT, OTHER, OTHER, 100, newReset)).toEqual({
      decision: { kind: 'defer', runAt: newReset },
      scheduledClear: false,
      clickClear: false,
    });
  });

  it('two quick switches lead to one resume: a read for the account switched away from waits a minute, never stops', async () => {
    expect(await decide(BOT, THIRD, OTHER, 4)).toEqual({
      decision: {
        kind: 'defer',
        runAt: new Date(now + MINUTE).toISOString(),
      },
      scheduledClear: false,
      clickClear: false,
    });
    expect((await decide(BOT, THIRD, THIRD, 4)).decision).toEqual({
      kind: 'dispatch',
    });
  });

  it('a switch back to the interrupted account resumes on the original binding', async () => {
    expect(await decide(BOT, ACCOUNT, ACCOUNT, 4)).toEqual({
      decision: { kind: 'dispatch' },
      scheduledClear: true,
      clickClear: true,
    });
  });
});

describe('CAN-10174 a Bot or Orchestrator chat resumes on its own after a usage limit', () => {
  const ORCH = { ...ORCHESTRATOR, chatId: 'shared-chat' };
  const BOT_CHAT = { ...BOT, chatId: 'shared-chat' };
  const SWITCH_OFF = JSON.stringify({
    version: 1,
    resumeAfterUsageLimits: false,
  });
  type Service = InstanceType<App['automations']['AutomationsService']>;
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const bindingOf = (
    entry: UsageLimitedChatEntry,
  ): UsageLimitResumeInterruption => ({
    provider: 'claude',
    accountEmail: ACCOUNT,
    detectedAt: entry.detectedAt,
    userMessageId: WATCHER_TURN,
  });
  const scheduler = (automations: App['automations']): Service => {
    const service = new automations.AutomationsService();
    service.configure({
      getMainWindow: () => null,
      ensureAppAdvisorWindow: () =>
        Promise.reject(new Error('No App Advisor window.')),
      sendAppAdvisorWindowCommand: () => undefined,
    });
    servicesToStop.push(service);
    return service;
  };
  const checksOf = async (service: Service): Promise<ScheduledActivity[]> =>
    (await service.allActivities()).filter(
      ({ action }) =>
        action.type === 'worktree_session_prompt' &&
        action.resumeWhen === 'provider_usage_clear',
    );
  const arm = async (service: Service): Promise<boolean> =>
    (await import('../bots/bot-usage-auto-resume')).reconcileBotUsageAutoResume(
      service,
    );
  const tick = async (service: Service, ids: string[]): Promise<void> => {
    const runAt = new Date(Date.now() + 50).toISOString();
    for (const id of ids)
      await service.update({
        id,
        schedule: { kind: 'one_time', runAt, timezone: 'local' },
      });
    await sleep(100);
    const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
    if (typeof runDueCheck !== 'function') throw new Error('No tick.');
    await runDueCheck.call(service);
  };
  const endedRun = async (
    service: Service,
    activityId: string,
  ): Promise<ScheduledActivityRun> => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const run = (await service.listRuns({ activityId })).runs.find(
        ({ status }) => status !== 'running',
      );
      if (run) return run;
      await sleep(10);
    }
    throw new Error('The run did not end.');
  };
  const activitiesAfter = async (
    service: Service,
    run: ScheduledActivityRun,
  ): Promise<ScheduledActivity[]> => {
    if (run.completedAt === undefined) throw new Error('The run has no end.');
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const activities = await service.allActivities();
      const check = activities.find(({ id }) => id === run.activityId);
      if (check?.lastRunAt === run.completedAt) return activities;
      await sleep(10);
    }
    throw new Error('Main did not take the run’s end.');
  };
  const clickRequest = (
    entry: UsageLimitedChatEntry,
  ): AutomationCreateRequest => ({
    name: 'Resume chat when Claude is back',
    schedule: {
      kind: 'one_time',
      runAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      timezone: 'local',
    },
    action: {
      type: 'worktree_session_prompt',
      workspaceId: BOT_CHAT.projectId,
      worktreeId: BOT_CHAT.worktreeId,
      chatId: BOT_CHAT.chatId,
      prompt: 'Continue',
      inputMode: 'typed',
      purpose: 'usage_limit_resume',
      resumeWhen: 'provider_usage_clear',
      usageResumeInterruption: bindingOf(entry),
    },
  });

  beforeEach(async () => {
    mockChat.tab = chatTab('shared-chat');
    await writeBotSettings(null);
  });

  it.each([
    ['an Orchestrator', ORCH],
    ['a Bot', BOT_CHAT],
  ])(
    'switch on: %s chat’s recorded stop arms one marked usage check, reading no usage, and it continues the chat once',
    async (_label, target) => {
      await inProcess(async ({ registry, automations }) => {
        const service = scheduler(automations);
        await service.start();
        try {
          const entry = limitedEntry(target);
          await registry.recordUsageLimitedChat(entry);
          let checks: ScheduledActivity[] = [];
          for (let i = 0; i < 300 && checks.length === 0; i += 1) {
            await sleep(10);
            checks = await checksOf(service);
          }
          expect(checks).toHaveLength(1);
          expect(checks[0]).toMatchObject({
            action: {
              workspaceId: target.projectId,
              worktreeId: target.worktreeId,
              chatId: target.chatId,
              purpose: 'usage_limit_resume',
              resumeWhen: 'provider_usage_clear',
              usageResumeInterruption: bindingOf(entry),
              usageResumeArmedBy: 'bot_setting',
            },
          });
          const id = checks[0]?.id ?? '';
          expect(await endedRun(service, id)).toMatchObject({
            status: 'success',
            manual: false,
          });
          expect(
            (await service.listRuns({ activityId: id })).runs,
          ).toHaveLength(1);
          expect(mockChat.usageReads).toBe(1);
          await mockQueue.harness?.flush();
          expect(mockChat.composerSends).toHaveLength(1);
          const sent = mockChat.composerSends[0]?.request;
          expect(sent).toMatchObject({
            text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
            autoResume: { resendsUserMessage: false },
          });
          expect(sent?.attachmentPaths).toBeUndefined();
          expect(sent?.fileReferences).toBeUndefined();
          expect(await registry.readUsageLimitedChats(true)).toEqual([]);
        } finally {
          service.stop();
        }
      });
    },
  );

  it('rule C: a provider already clear when startup arms the stop resumes at the first check, not at the old reset time', async () => {
    await inProcess(async ({ registry, automations }) => {
      await registry.recordUsageLimitedChat({
        ...limitedEntry(BOT_CHAT),
        resetsAt: Date.now() + 2 * 60 * 60_000,
      });
      const service = scheduler(automations);
      await service.start();
      try {
        const [armed] = await checksOf(service);
        if (!armed) throw new Error('Nothing was armed.');
        expect(await endedRun(service, armed.id)).toMatchObject({
          status: 'success',
          manual: false,
        });
        await mockQueue.harness?.flush();
        expect(
          mockChat.composerSends.map(({ request }) => request.text),
        ).toEqual([USAGE_LIMIT_RESUME_CONTINUE_PROMPT]);
      } finally {
        service.stop();
      }
    });
  });

  it('rule C: a limit the lock still holds is not woken; its check waits for the reset or the release, reading and sending nothing', async () => {
    await inProcess(async ({ registry, automations }) => {
      const latch = await import('../agents/ai-credits-quota-state');
      const lock = await import('../agents/provider-usage-lock');
      const resetsAt = Date.now() + 2 * 60 * 60_000;
      await latch.markProviderQuotaReached(
        'claude',
        resetsAt,
        latch.startQuotaObservation(),
      );
      expect(lock.getProviderUsageLockState('claude').locked).toBe(true);
      await registry.recordUsageLimitedChat({
        ...limitedEntry(BOT_CHAT),
        resetsAt,
      });
      const service = scheduler(automations);
      await service.start();
      try {
        const checks = await checksOf(service);
        expect(checks.map(({ schedule }) => schedule)).toEqual([
          {
            kind: 'one_time',
            runAt: new Date(resetsAt).toISOString(),
            timezone: 'local',
          },
        ]);
        expect(
          (await service.listRuns({ activityId: checks[0]?.id })).runs,
        ).toEqual([]);
        expect(mockChat.usageReads).toBe(0);
        expect(mockChat.composerSends).toEqual([]);
      } finally {
        service.stop();
      }
    });
  });

  it('rule B: the claim is saved before the check exists; passes in flight make one check, and a check cancelled meanwhile is never made again', async () => {
    await inProcess(async ({ registry, automations }) => {
      const service = scheduler(automations);
      const entry = limitedEntry(BOT_CHAT);
      await registry.recordUsageLimitedChat(entry);
      const claimsAtCreate: unknown[] = [];
      const creator = {
        create: async (
          request: AutomationCreateRequest,
          trusted: Parameters<Service['create']>[1],
        ): ReturnType<Service['create']> => {
          claimsAtCreate.push(
            (await registry.readUsageLimitedChats(true))[0]
              ?.usageResumeAutoArmedAt,
          );
          const created = await service.create(request, trusted);
          if (created.ok && created.activity)
            await service.delete({
              id: created.activity.id,
              pendingUsageLimitResumeOnly: true,
            });
          return created;
        },
        wakeUsageResumeChecksIfClear: (): Promise<void> => Promise.resolve(),
      };
      const { reconcileBotUsageAutoResume } =
        await import('../bots/bot-usage-auto-resume');
      expect(
        await Promise.all([
          reconcileBotUsageAutoResume(creator),
          reconcileBotUsageAutoResume(creator),
        ]),
      ).toEqual([false, false]);
      expect(claimsAtCreate).toEqual([expect.any(Number)]);
      await registry.recordUsageLimitedChat(entry);
      await reconcileBotUsageAutoResume(creator);
      expect(claimsAtCreate).toHaveLength(1);
      expect(await checksOf(service)).toEqual([]);
    });
  });

  it('rule D: a strict read during writes never fails, and an arm whose read failed runs again at the next check', async () => {
    await inProcess(async ({ registry, automations }) => {
      const others = Array.from({ length: 300 }, (_, index) => ({
        ...limitedEntry({ ...BOT_CHAT, chatId: `other-${index}` }),
        usageResumeAccountEmail: undefined,
        chatTitle: 'x'.repeat(500),
      }));
      for (const other of others) await registry.recordUsageLimitedChat(other);
      const writes = others
        .slice(0, 40)
        .map((other) => registry.recordUsageLimitedChat(other));
      const reads = Array.from({ length: 40 }, () =>
        registry.readUsageLimitedChats(true).then(
          () => 'read',
          () => 'failed',
        ),
      );
      await Promise.all(writes);
      expect(new Set(await Promise.all(reads))).toEqual(new Set(['read']));

      const { getUsageLimitedChatsFilePath } = await import('../lib/paths');
      const file = getUsageLimitedChatsFilePath();
      await registry.recordUsageLimitedChat(limitedEntry(BOT_CHAT));
      const saved = await readFile(file, 'utf8');
      await writeFile(file, '{ not json');
      const service = scheduler(automations);
      await service.start();
      try {
        expect(await checksOf(service)).toEqual([]);
        await writeFile(file, saved);
        const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
        if (typeof runDueCheck !== 'function') throw new Error('No tick.');
        let checks: ScheduledActivity[] = [];
        for (let i = 0; i < 300 && checks.length === 0; i += 1) {
          await runDueCheck.call(service);
          await sleep(10);
          checks = await checksOf(service);
        }
        expect(
          checks.map(({ action }) =>
            action.type === 'worktree_session_prompt' ? action.chatId : null,
          ),
        ).toEqual([BOT_CHAT.chatId]);
      } finally {
        service.stop();
      }
    });
  });

  it('switch off or unreadable arms nothing; turned off while armed, the check sends nothing and its notice says it was refused', async () => {
    await inProcess(async ({ registry, automations }) => {
      const service = scheduler(automations);
      const entry = limitedEntry(BOT_CHAT);
      await registry.recordUsageLimitedChat(entry);
      for (const text of [SWITCH_OFF, '{ not json']) {
        await writeBotSettings(text);
        await arm(service);
        expect(await checksOf(service)).toEqual([]);
      }
      await writeBotSettings(null);
      await arm(service);
      const [armed] = await checksOf(service);
      if (!armed) throw new Error('Nothing was armed.');

      await writeBotSettings(SWITCH_OFF);
      await tick(service, [armed.id]);
      const refused = await endedRun(service, armed.id);
      expect(refused).toMatchObject({
        status: 'failure',
        error: USAGE_RESUME_REFUSAL_MESSAGES.turned_off,
      });
      expect(mockChat.composerSends).toEqual([]);
      const armedAt: unknown = expect.any(Number);
      expect(await registry.readUsageLimitedChats(true)).toEqual([
        { ...entry, usageResumeAutoArmedAt: armedAt },
      ]);
      const { findStoppedUsageLimitCheck } =
        await import('../../renderer/src/lib/scheduledUsageLimitResume');
      expect(
        findStoppedUsageLimitCheck(
          await activitiesAfter(service, refused),
          {
            workspaceId: BOT_CHAT.projectId,
            worktreeId: BOT_CHAT.worktreeId,
            chatId: BOT_CHAT.chatId,
          },
          bindingOf(entry),
        ),
      ).toBe('refused');
    });
  });

  it('R2: the switch turned off deletes only this Bot’s pending marked check and frees its stop, on arms it again, and an unreadable switch neither deletes nor arms', async () => {
    await inProcess(async ({ registry, automations }) => {
      const { applyBotUsageResumeSetting } =
        await import('../bots/bot-usage-auto-resume');
      const latch = await import('../agents/ai-credits-quota-state');
      await latch.markProviderQuotaReached(
        'claude',
        Date.now() + 2 * 60 * 60_000,
        latch.startQuotaObservation(),
      );
      const botId = botIdForProjectId(BOT_CHAT.projectId);
      if (botId === null) throw new Error('No Bot.');
      const entry = limitedEntry(BOT_CHAT);
      await registry.recordUsageLimitedChat(entry);
      await registry.recordUsageLimitedChat(limitedEntry(ORCH));
      const idle = scheduler(automations);
      await applyBotUsageResumeSetting(idle, botId);
      expect(await checksOf(idle)).toEqual([]);
      const service = scheduler(automations);
      await service.start();
      try {
        const checksFor = async (
          projectId: string,
          marked: boolean,
        ): Promise<ScheduledActivity[]> =>
          (await checksOf(service)).filter(
            ({ action }) =>
              action.type === 'worktree_session_prompt' &&
              action.workspaceId === projectId &&
              (action.usageResumeArmedBy === 'bot_setting') === marked,
          );
        const claimOf = async (projectId: string): Promise<unknown> =>
          (await registry.readUsageLimitedChats(true)).find(
            (stop) => stop.projectId === projectId,
          )?.usageResumeAutoArmedAt;
        expect(await checksFor(BOT_CHAT.projectId, true)).toHaveLength(1);
        expect(await checksFor(ORCH.projectId, true)).toHaveLength(1);

        await writeBotSettings(SWITCH_OFF);
        await applyBotUsageResumeSetting(service, botId);
        expect(await checksFor(BOT_CHAT.projectId, true)).toEqual([]);
        expect(await claimOf(BOT_CHAT.projectId)).toBeUndefined();
        expect(await checksFor(ORCH.projectId, true)).toHaveLength(1);
        expect(await claimOf(ORCH.projectId)).toEqual(expect.any(Number));
        await writeBotSettings('{ not json');
        await applyBotUsageResumeSetting(service, botId);
        expect(await checksFor(BOT_CHAT.projectId, true)).toEqual([]);
        expect(await claimOf(BOT_CHAT.projectId)).toBeUndefined();

        await writeBotSettings(null);
        await applyBotUsageResumeSetting(service, botId);
        const again = await checksFor(BOT_CHAT.projectId, true);
        expect(again.map(({ action }) => action)).toEqual([
          expect.objectContaining({
            usageResumeInterruption: bindingOf(entry),
          }),
        ]);
        expect(await claimOf(BOT_CHAT.projectId)).toEqual(expect.any(Number));

        await writeBotSettings('{ not json');
        await applyBotUsageResumeSetting(service, botId);
        expect(
          (await checksFor(BOT_CHAT.projectId, true)).map(({ id }) => id),
        ).toEqual(again.map(({ id }) => id));

        await writeBotSettings(SWITCH_OFF);
        await applyBotUsageResumeSetting(service, botId);
        expect(await checksFor(BOT_CHAT.projectId, true)).toEqual([]);
        const clicked = await service.create(clickRequest(entry));
        if (!clicked.ok || !clicked.activity)
          throw new Error('The click made no check.');
        await applyBotUsageResumeSetting(service, botId);
        expect(
          (await checksFor(BOT_CHAT.projectId, false)).map(({ id }) => id),
        ).toEqual([clicked.activity.id]);
        expect(mockChat.composerSends).toEqual([]);
      } finally {
        service.stop();
      }
    });
  });

  it('arms a stop once: a cancelled or turned-off check is never armed again, also after a restart; only main marks a check', async () => {
    await inProcess(async ({ registry, automations }) => {
      const service = scheduler(automations);
      await registry.recordUsageLimitedChat(limitedEntry(BOT_CHAT));
      await arm(service);
      await arm(service);
      const [armed] = await checksOf(service);
      expect(await checksOf(service)).toHaveLength(1);
      expect(
        await service.delete({
          id: armed?.id ?? '',
          pendingUsageLimitResumeOnly: true,
        }),
      ).toMatchObject({ ok: true });
      await arm(service);
      expect(await checksOf(service)).toEqual([]);
    });
    await inProcess(async ({ registry, automations }) => {
      const service = scheduler(automations);
      await service.start();
      try {
        expect(await checksOf(service)).toEqual([]);

        await writeBotSettings(SWITCH_OFF);
        const newer = { ...limitedEntry(BOT_CHAT), detectedAt: Date.now() };
        await registry.recordUsageLimitedChat(newer);
        const click = await service.create(clickRequest(newer));
        if (!click.ok || !click.activity) throw new Error('No click check.');
        const clicked = click.activity;
        await service.update({ id: clicked.id, enabled: false });
        await writeBotSettings(null);
        await arm(service);
        expect(await checksOf(service)).toEqual([
          expect.objectContaining({ id: clicked.id, enabled: false }),
        ]);
        expect(clicked.action).not.toHaveProperty('usageResumeArmedBy');

        const marked = {
          ...clickRequest(newer).action,
          usageResumeArmedBy: 'bot_setting',
        } as const;
        expect(
          await service.create({ ...clickRequest(newer), action: marked }),
        ).toMatchObject({ ok: false });
        expect(
          await service.update({
            id: clicked.id,
            action: marked,
          }),
        ).toMatchObject({ ok: false });
      } finally {
        service.stop();
      }
    });
  });

  it('a stop with no account or older than a week stays manual; the arm runs as the Bot’s own owner', async () => {
    mockHosted.orgProjects = true;
    await inProcess(async ({ registry }) => {
      const requests: unknown[] = [];
      const creator = {
        create: (
          request: AutomationCreateRequest,
          trusted: unknown,
        ): Promise<{ ok: false; error: string }> => {
          requests.push({ request, trusted });
          return Promise.resolve({ ok: false, error: 'Not saved.' });
        },
        wakeUsageResumeChecksIfClear: (): Promise<void> => Promise.resolve(),
      };
      const { reconcileBotUsageAutoResume } =
        await import('../bots/bot-usage-auto-resume');
      for (const stale of [
        { ...limitedEntry(BOT_CHAT), usageResumeAccountEmail: undefined },
        { ...limitedEntry(BOT_CHAT), detectedAt: Date.now() - 8 * 86_400_000 },
      ]) {
        await registry.recordUsageLimitedChat(stale);
        await reconcileBotUsageAutoResume(creator);
        expect(requests).toEqual([]);
      }
      await registry.recordUsageLimitedChat(limitedEntry(BOT_CHAT));
      await reconcileBotUsageAutoResume(creator);
      const withOwner: unknown = expect.objectContaining({
        executionContext: 'personal',
      });
      expect(requests).toEqual([
        { request: withOwner, trusted: { usageResumeArmedBySetting: true } },
      ]);
    });
  });

  it('Bots that clear together start oldest stop first, at least 10 s apart', async () => {
    await inProcess(async ({ registry, automations }) => {
      const service = scheduler(automations);
      const older = { ...limitedEntry(ORCH), detectedAt: Date.now() - 90_000 };
      await registry.recordUsageLimitedChat(limitedEntry(BOT_CHAT));
      await registry.recordUsageLimitedChat(older);
      await arm(service);
      const checks = await checksOf(service);
      const idOf = (projectId: string): string =>
        checks.find(
          ({ action }) =>
            action.type === 'worktree_session_prompt' &&
            action.workspaceId === projectId,
        )?.id ?? '';
      const [first, second] = [idOf(ORCH.projectId), idOf(BOT.projectId)];
      await tick(service, [second, first]);
      const started = await endedRun(service, first);
      expect((await service.listRuns({ activityId: second })).runs).toEqual([]);
      const waiting = (await service.allActivities()).find(
        ({ id }) => id === second,
      );
      const gap =
        Date.parse(waiting?.nextRunAt ?? '') - Date.parse(started.startedAt);
      expect(gap).toBeGreaterThan(9_900);
      expect(gap).toBeLessThanOrEqual(10_000);
    });
  });
});

describe('CAN-9910 settling an automation workflow', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const execution = 'workflow-1';
  const binding: ScheduledActivity['artifactRepublish'] = {
    version: 1,
    accountId: 'owner',
    artifactId: 'artifact',
    grantId: 'grant',
    artifactTitle: 'Report',
  };

  async function fixture(
    { automations }: App,
    linked: boolean,
  ): Promise<{
    service: InstanceType<App['automations']['AutomationsService']>;
    port: typeof StoreRoute;
    run: ScheduledActivityRun;
  }> {
    const { disposeElectronDaemonConnections } =
      await import('../canopy-runtime/electron-daemon-access');
    await disposeElectronDaemonConnections();
    const { getAutomationsFilePath } = await import('../lib/paths');
    const port = await import('../lib/daemon-automation-store-route');
    const now = new Date().toISOString();
    const run: ScheduledActivityRun = {
      id: 'run-1',
      activityId: 'routine',
      activityName: 'Routine',
      manual: true,
      scheduledFor: now,
      startedAt: now,
      status: 'running',
      ...(linked && { result: { pipelineExecutionId: execution } }),
    };
    const activity = {
      version: 1,
      id: run.activityId,
      name: run.activityName,
      enabled: false,
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        workspaceId: BOT.projectId,
        target: { kind: 'project' },
        pipelineId: 'daily',
        pipelineSource: 'user',
      },
      createdAt: now,
      updatedAt: now,
      failureCount: 0,
    } satisfies ScheduledActivity;
    const activities: ScheduledActivity[] = [activity];
    if (linked)
      activities.push({
        ...activity,
        id: 'other',
        action: { ...activity.action, pipelineSource: 'project' },
        artifactRepublish: binding,
      });
    await writeFile(
      getAutomationsFilePath(),
      JSON.stringify({
        version: 1,
        updatedAt: now,
        activities,
        recentRuns: [run],
      }),
    );
    const service = new automations.AutomationsService();
    service['discardLiveState']();
    expect((await service.list()).recentRuns[0]?.status).toBe('running');
    return { service, port, run };
  }

  it.each(['snapshot', 'lost reply', 'refused write', 'unconfirmed refusal'])(
    'reports the saved workflow outcome once after a refused link read (%s)',
    async (scenario) => {
      await inProcess(async (app) => {
        const { service, port, run } = await fixture(app, false);
        const { CanopyOperationError } = await import('@canopy/core-runtime');
        const { getAppAdvisorWatcherService } =
          await import('../app-advisor/watchers');
        const delivered = jest
          .spyOn(getAppAdvisorWatcherService(), 'handleAutomationRunEvent')
          .mockResolvedValue(undefined);
        await service.settleWorkflowRun(execution, {
          version: 10,
          id: execution,
          status: 'success',
          jobs: {},
          pipeline_id: 'daily',
          pipeline_snapshot: { name: 'Daily', scope: ['directory'], jobs: {} },
          started_at: run.startedAt,
          cwd: root,
          env: {},
          inputs: {},
          job_definitions: {},
          job_groups: {},
          pending_pauses: [],
          status_reasons: [],
          initiator: { kind: 'automation', automationId: run.activityId },
        });
        service['discardLiveState']();
        jest.spyOn(port, 'readAutomationState').mockRejectedValueOnce(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'Link read refused',
            retry: { kind: 'never' },
          }),
        );
        await service['markRunAwaitingWorkflow'](
          run.activityId,
          run.id,
          execution,
          {
            result: { pipelineExecutionId: execution },
          },
        );
        expect(automationWorkPending([service])).toContain(
          'owed settlement workflow:workflow-1',
        );
        if (scenario === 'snapshot') {
          const notify = service['notifyRunWatchers'].bind(service);
          service['notifyRunWatchers'] = (ended): void => {
            notify(ended);
            const cached = service['file']?.recentRuns[0];
            if (cached?.result) cached.result.pipelineExecutionId = 'later';
          };
        }
        const commit = port.commitAutomationState;
        const save = jest.spyOn(port, 'commitAutomationState');
        if (scenario !== 'snapshot')
          save.mockImplementationOnce(async (input, edit) => {
            if (scenario === 'refused write')
              throw new CanopyOperationError({
                kind: 'conflict',
                message: 'Revision changed',
                retry: { kind: 'never' },
              });
            if (scenario === 'lost reply') await commit(input, edit);
            throw new Error(scenario);
          });
        const retry = async (): Promise<void> => {
          await service.list();
          service['drainSettlementRetries']();
          await service['waitForRunHistoryWrites']();
        };
        await retry();
        if (scenario !== 'snapshot') {
          expect(delivered).not.toHaveBeenCalled();
          await retry();
        }
        expect((await service.list()).recentRuns[0]?.status).toBe('success');
        if (scenario !== 'snapshot') {
          service['discardLiveState']();
          await retry();
        }
        await service.dispose();
        expect(automationWorkPending([service])).toEqual([]);
        expect(save).toHaveBeenCalledTimes(1);
        expect(delivered.mock.calls.map(([event]) => event)).toEqual([
          expect.objectContaining({
            runId: run.id,
            status: 'success',
            dispatched: { pipelineExecutionId: execution },
          }),
        ]);
      });
    },
  );

  it('shows a scheduled message as paused while its run is, and no longer once it goes on (CAN-9908)', async () => {
    await inProcess(async (app) => {
      const { service, run } = await fixture(app, true);
      const owned = jest
        .spyOn(await import('../automations/owned-pipeline'), 'ownedPipelineId')
        .mockReturnValue('daily');
      const shown = async (): Promise<ScheduledActivityRun | undefined> =>
        (await service.list()).recentRuns.find(({ id }) => id === run.id);
      await service.recordPausedChatSend(execution, true);
      expect(await shown()).toMatchObject({
        status: 'running',
        result: { pipelineExecutionId: execution, delivery: 'paused' },
      });
      await service.recordPausedChatSend(execution, false);
      expect((await shown())?.result).toEqual({
        pipelineExecutionId: execution,
      });
      owned.mockRestore();
    });
  });

  it.each<
    [
      string,
      { outputs: Record<string, string>; chat_send?: object },
      NonNullable<ScheduledActivityRun['result']>,
    ]
  >([
    [
      'was not sent',
      { outputs: { state: 'not_sent' } },
      { delivery: 'not_sent' },
    ],
    [
      'may have been sent',
      { outputs: { state: 'unconfirmed', message_id: 'message-1' } },
      { delivery: 'unconfirmed', attemptedMessageId: 'message-1' },
    ],
    [
      'is in its chat without its turn',
      {
        outputs: { state: 'sent', message_id: 'message-1' },
        chat_send: {
          version: 1,
          address: {
            kind: 'project',
            projectId: 'project-1',
            taskId: 'task-1',
            chatId: 'chat-1',
          },
          userMessageId: 'message-1',
          state: 'sent',
          chatCreated: false,
          acceptedAt: '2026-12-26T09:00:00.000Z',
        },
      },
      {
        projectId: 'project-1',
        worktreeId: 'task-1',
        chatId: 'chat-1',
        userMessageId: 'message-1',
      },
    ],
    ['failed with nothing recorded', { outputs: {} }, {}],
  ])(
    'keeps that a scheduled message %s, and why, on its run and on its schedule (CAN-9908)',
    async (_what, step, result) => {
      await inProcess(async (app) => {
        const { service, run } = await fixture(app, true);
        const reason = 'The target chat is not available.';
        const owned = jest
          .spyOn(
            await import('../automations/owned-pipeline'),
            'ownedPipelineId',
          )
          .mockReturnValue('daily');
        const failed = {
          version: 10,
          id: execution,
          status: 'failure',
          jobs: {
            run: {
              status: 'failure',
              steps: {
                send: {
                  status: 'failure',
                  error: reason,
                  ...step,
                  dynamic_env: {},
                },
                reply: { status: 'skipped', outputs: {}, dynamic_env: {} },
              },
            },
          },
          pipeline_id: 'daily',
          pipeline_snapshot: { name: 'Daily', scope: ['directory'], jobs: {} },
          started_at: run.startedAt,
          cwd: root,
          env: {},
          inputs: {},
          job_definitions: {
            run: {
              steps: [
                { id: 'send', uses: 'builtin/send-agent-message' },
                { id: 'reply', uses: 'builtin/wait-for-agent-reply' },
              ],
            },
          },
          job_groups: {},
          pending_pauses: [],
          status_reasons: [],
          initiator: { kind: 'automation', automationId: run.activityId },
        };
        await service.settleWorkflowRun(
          execution,
          failed as unknown as Parameters<typeof service.settleWorkflowRun>[1],
        );
        owned.mockRestore();
        const { activities, recentRuns } = await service.list();
        const saved = { ...result, pipelineExecutionId: execution };
        expect(recentRuns[0]).toMatchObject({
          status: 'failure',
          error: reason,
        });
        expect(recentRuns[0]?.result).toEqual(saved);
        expect(
          (await service['archive'].findRun(run.activityId, run.id))?.result,
        ).toEqual(saved);
        expect(
          activities.find(({ id }) => id === run.activityId),
        ).toMatchObject({
          lastResult: { status: 'failure', message: reason, result: saved },
        });
      });
    },
  );

  it('remembers on the schedule that an earlier run may have sent its message, until a run sends it (CAN-9908)', async () => {
    await inProcess(async (app) => {
      const { service, run } = await fixture(app, true);
      const owned = jest
        .spyOn(await import('../automations/owned-pipeline'), 'ownedPipelineId')
        .mockReturnValue('daily');
      const schedule = async (): Promise<ScheduledActivity> => {
        const found = (await service['ensureFile']()).activities.find(
          ({ id }) => id === run.activityId,
        );
        if (!found) throw new Error('The schedule is gone.');
        return found;
      };
      let minute = 0;
      const start = async (...ids: string[]): Promise<void> => {
        const file = await service['ensureFile']();
        for (const activity of file.activities)
          activity.schedule = {
            kind: 'one_time',
            runAt: run.startedAt,
            timezone: 'local',
          };
        file.recentRuns = ids.map((id) => ({
          ...run,
          id,
          startedAt: new Date(
            Date.parse(run.startedAt) + (minute += 1) * 60_000,
          ).toISOString(),
          result: { pipelineExecutionId: id },
        }));
        await service['persistAndNotify'](file);
      };
      const settle = async (
        id: string,
        status: 'failure' | 'success',
        outputs: Record<string, string> = {},
      ): Promise<void> => {
        await service.settleWorkflowRun(id, {
          version: 10,
          id,
          status,
          jobs: {
            run: {
              status,
              steps: { send: { status, outputs, dynamic_env: {} } },
            },
          },
          pipeline_id: 'daily',
          pipeline_snapshot: { name: 'Daily', scope: ['directory'], jobs: {} },
          started_at: run.startedAt,
          cwd: root,
          env: {},
          inputs: {},
          job_definitions: {
            run: {
              steps: [{ id: 'send', uses: 'builtin/send-agent-message' }],
            },
          },
          job_groups: {},
          pending_pauses: [],
          status_reasons: [],
          initiator: { kind: 'automation', automationId: run.activityId },
        } as unknown as Parameters<typeof service.settleWorkflowRun>[1]);
      };
      const doubt = {
        delivery: 'unconfirmed',
        attemptedMessageId: 'message-1',
      };
      await start('doubted');
      await settle('doubted', 'failure', {
        state: 'unconfirmed',
        message_id: 'message-1',
      });
      expect((await schedule()).lastResult).toMatchObject({ result: doubt });
      await start('refused');
      await settle('refused', 'failure', { state: 'not_sent' });
      expect((await schedule()).lastResult).toMatchObject({
        result: { delivery: 'not_sent' },
        unconfirmedSend: doubt,
      });
      await start('refused-in-core-daemon');
      await service['completeRun'](run.activityId, 'refused-in-core-daemon', {
        status: 'failure',
        error: 'The target chat is not available.',
        result: { delivery: 'not_sent' },
      });
      service['discardLiveState']();
      expect((await schedule()).lastResult).toMatchObject({
        result: { delivery: 'not_sent' },
        unconfirmedSend: doubt,
      });
      await start('sent');
      await settle('sent', 'success');
      expect((await schedule()).lastResult).toMatchObject({
        status: 'success',
      });
      expect((await schedule()).lastResult).not.toHaveProperty(
        'unconfirmedSend',
      );
      await start('late', 'refused-first');
      await settle('refused-first', 'failure', { state: 'not_sent' });
      expect((await schedule()).lastResult).not.toHaveProperty(
        'unconfirmedSend',
      );
      await settle('late', 'failure', {
        state: 'unconfirmed',
        message_id: 'message-1',
      });
      expect((await schedule()).lastResult).toMatchObject({
        result: { delivery: 'not_sent' },
        unconfirmedSend: doubt,
      });
      owned.mockRestore();
    });
  });

  it('keeps another routine’s binding visible while the terminal commit is pending', async () => {
    await inProcess(async (app) => {
      const { service, port } = await fixture(app, true);
      const commit = port.commitAutomationState;
      let during: ScheduledActivity['artifactRepublish'];
      jest
        .spyOn(port, 'commitAutomationState')
        .mockImplementationOnce(async (input, edit) => {
          during = (await service.list()).activities.find(
            ({ id }) => id === 'other',
          )?.artifactRepublish;
          return commit(input, edit);
        });
      const grants = await import('../automations/artifact-republish-grants');
      jest
        .spyOn(grants, 'revokeArtifactRepublishGrant')
        .mockResolvedValue('keep');
      await service.settleWorkflowRun(execution, 'missing');
      expect(during).toEqual(binding);
      expect(
        (await service.list()).activities.find(({ id }) => id === 'other')
          ?.artifactRepublish,
      ).toBeUndefined();
    });
  });

  it.each([
    ['its workflow', 'failure', execution, undefined, 'success'],
    [
      'its workflow, then published',
      'success',
      execution,
      execution,
      'success',
    ],
    ['a chat turn of the run', 'failure', undefined, undefined, 'success'],
    [
      'a chat turn, then its workflow published',
      'failure',
      undefined,
      execution,
      'success',
    ],
    [
      'its workflow, then a chat turn published',
      'failure',
      execution,
      null,
      'success',
    ],
    [
      'a chat turn, then a chat turn published',
      'success',
      undefined,
      null,
      'success',
    ],
    [
      'its workflow, while another run published',
      'failure',
      execution,
      'another-workflow',
      'success',
    ],
    [
      'its workflow, which failed on its own',
      'failure',
      execution,
      undefined,
      'failure',
    ],
  ] as const)(
    'settles a run whose republish was refused in %s as a %s',
    async (_by, expected, refusedIn, publishedIn, workflow) => {
      await inProcess(async (app) => {
        const { service, run } = await fixture(app, true);
        const grants = await import('../automations/artifact-republish-grants');
        jest
          .spyOn(grants, 'revokeArtifactRepublishGrant')
          .mockResolvedValue('keep');
        const notPublished =
          "The shared artifact wasn't updated: the file or folder wasn't found in the run's workspace.";
        service.recordRunArtifactRepublish('other', undefined, notPublished);
        service.recordRunArtifactRepublish(
          run.activityId,
          'another-workflow',
          notPublished,
        );
        service.recordRunArtifactRepublish(
          run.activityId,
          refusedIn,
          notPublished,
        );
        if (publishedIn !== undefined)
          service.recordRunArtifactRepublish(
            run.activityId,
            publishedIn ?? undefined,
            null,
          );
        await service.settleWorkflowRun(execution, {
          version: 10,
          id: execution,
          status: workflow,
          jobs: {},
          pipeline_id: 'daily',
          pipeline_snapshot: { name: 'Daily', scope: ['directory'], jobs: {} },
          started_at: run.startedAt,
          cwd: root,
          env: {},
          inputs: {},
          job_definitions: {},
          job_groups: {},
          pending_pauses: [],
          status_reasons: [],
          initiator: { kind: 'automation', automationId: run.activityId },
        });
        const { recentRuns, activities } = await service.list();
        const settled = recentRuns.find(({ id }) => id === run.id);
        const routine = activities.find(({ id }) => id === run.activityId);
        if (workflow === 'failure') {
          expect(settled?.status).toBe('failure');
          expect(settled?.failureReason).toBeUndefined();
          expect(settled?.error).toBeUndefined();
        } else if (expected === 'failure') {
          expect(settled).toMatchObject({
            status: 'failure',
            failureReason: 'artifact_not_published',
            error: notPublished,
          });
          const { executionNotPublished } =
            await import('../automations/run-republish-refusals');
          expect(executionNotPublished(execution)).toBe(notPublished);
          service.recordRunArtifactRepublish(run.activityId, execution, null);
          expect(executionNotPublished(execution)).toBeUndefined();
          expect(routine).toMatchObject({
            failureCount: 1,
            lastResult: { status: 'failure', message: notPublished },
          });
        } else {
          expect(settled?.status).toBe('success');
          expect(settled?.failureReason).toBeUndefined();
          expect(settled?.error).toBeUndefined();
        }
        await service.dispose();
      });
    },
  );

  it('keeps a run’s refusal for a settlement retried after a refused save', async () => {
    await inProcess(async (app) => {
      const { service, run } = await fixture(app, true);
      const grants = await import('../automations/artifact-republish-grants');
      jest
        .spyOn(grants, 'revokeArtifactRepublishGrant')
        .mockResolvedValue('keep');
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const notPublished =
        "The shared artifact wasn't updated: the file or folder wasn't found in the run's workspace.";
      service.recordRunArtifactRepublish(
        run.activityId,
        execution,
        notPublished,
      );
      jest.spyOn(service['archive'], 'appendRun').mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'Archive refused',
          retry: { kind: 'never' },
        }),
      );
      const end: Parameters<typeof service.settleWorkflowRun>[1] = {
        version: 10,
        id: execution,
        status: 'success',
        jobs: {},
        pipeline_id: 'daily',
        pipeline_snapshot: { name: 'Daily', scope: ['directory'], jobs: {} },
        started_at: run.startedAt,
        cwd: root,
        env: {},
        inputs: {},
        job_definitions: {},
        job_groups: {},
        pending_pauses: [],
        status_reasons: [],
        initiator: { kind: 'automation', automationId: run.activityId },
      };
      await expect(service.settleWorkflowRun(execution, end)).rejects.toThrow(
        'Archive refused',
      );
      await service.list();
      service['drainSettlementRetries']();
      await service['waitForRunHistoryWrites']();
      const settled = (await service.list()).recentRuns.find(
        ({ id }) => id === run.id,
      );
      expect(settled).toMatchObject({
        status: 'failure',
        failureReason: 'artifact_not_published',
        error: notPublished,
      });
      await service.dispose();
    });
  });

  it.each(['confirmed', 'lost reply'])(
    'sends the dropped grant on the first sweep after settlement (%s)',
    async (scenario) => {
      await inProcess(async (app) => {
        const { service, port } = await fixture(app, true);
        const grants = await import('../automations/artifact-republish-grants');
        const revoke = jest
          .spyOn(grants, 'revokeArtifactRepublishGrant')
          .mockResolvedValue('done');
        const commit = port.commitAutomationState;
        const save = jest.spyOn(port, 'commitAutomationState');
        if (scenario === 'lost reply') {
          save.mockImplementationOnce(async (input, edit) => {
            await commit(input, edit);
            throw new Error('Lost reply');
          });
          await expect(
            service.settleWorkflowRun(execution, 'missing'),
          ).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
          expect(revoke).not.toHaveBeenCalled();
          await service.list();
          service['drainSettlementRetries']();
          await service['waitForRunHistoryWrites']();
        } else {
          await service.settleWorkflowRun(execution, 'missing');
        }
        await service.dispose();
        expect(save).toHaveBeenCalledTimes(2);
        expect(revoke).toHaveBeenCalledTimes(1);
        expect(revoke.mock.calls[0]?.[1].grantId).toBe(binding.grantId);
      });
    },
  );
});

describe('CAN-9909 the usage-limited chats registry on core-daemon', () => {
  const target: UsageLimitedChatTarget = {
    projectId: BOT.projectId,
    worktreeId: BOT.worktreeId,
    chatId: 'chat-daemon-registry',
  };
  const registryFile = (): string => join(root, 'usage-limited-chats.json');
  const missing = (path: string): Promise<boolean> =>
    readFile(path, 'utf8').then(
      () => false,
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT',
    );

  afterEach(() => {
    usageLimitDaemon.reset();
  });

  it("Electron main never writes the registry: with the daemon away, main's real route refuses before any send, a record saves nothing, and strict reads, claims and grants reject", async () => {
    usageLimitDaemon.reachable = false;
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const registry = await import('../lib/usage-limited-chats-registry');
      await expect(
        registry.recordUsageLimitedChat(limitedEntry(target)),
      ).resolves.toBeUndefined();
      await expect(
        registry.clearUsageLimitedChat(target),
      ).resolves.toBeUndefined();
      await expect(registry.readUsageLimitedChats()).resolves.toEqual([]);
      await expect(registry.readUsageLimitedChats(true)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.agent.usageLimit.unavailable',
        },
      });
      await expect(
        registry.claimUsageResumeAutoArm(
          target,
          { detectedAt: 1, userMessageId: 'user-1' },
          2,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        registry.recordCodexAuthenticationGrant('attempt-1', 'fingerprint'),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        registry.claimCodexAuthenticationResume('claim-1'),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(usageLimitDaemon.sent).toEqual([]);
      expect(await missing(registryFile())).toBe(true);
      expect(
        await missing(`${registryFile()}.authentication-grants.json`),
      ).toBe(true);
      expect(
        await missing(`${registryFile()}.authentication-resume-claims.json`),
      ).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it.each(['window', 'cli'] as const)(
    'only the launching desktop peer reaches the registry: a %s caller is refused permission_denied and nothing is written',
    async (caller) => {
      usageLimitDaemon.caller = caller;
      const registry = await import('../lib/usage-limited-chats-registry');
      await expect(registry.readUsageLimitedChats(true)).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      await expect(
        registry.recordInterruptedChats([limitedEntry(target)]),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        registry.recordCodexAuthenticationGrant('attempt-1', 'fingerprint'),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(usageLimitDaemon.sent).toEqual([
        'core.agent.usageLimit.list',
        'core.agent.usageLimit.recordInterrupted',
        'core.agent.usageLimit.recordCodexAuthenticationGrant',
      ]);
      expect(await missing(registryFile())).toBe(true);
      expect(
        await missing(`${registryFile()}.authentication-grants.json`),
      ).toBe(true);
    },
  );

  it('one malformed stored entry does not hide the others, and an empty optional ID still saves the record and the quit batch', async () => {
    const good = { ...limitedEntry(target), detectedAt: 3 };
    await writeFile(
      registryFile(),
      JSON.stringify({
        version: 1,
        entries: [
          { ...limitedEntry({ ...target, chatId: 'other' }), projectId: '' },
          {
            ...limitedEntry({ ...target, chatId: 'long' }),
            usageResumeAccountEmail: 'x'.repeat(600),
          },
          good,
        ],
      }),
    );
    const registry = await import('../lib/usage-limited-chats-registry');
    expect(await registry.readUsageLimitedChats(true)).toEqual([
      expect.objectContaining({ ...target, detectedAt: 3 }),
    ]);
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await registry.recordUsageLimitedChat({
        ...limitedEntry({ ...target, chatId: 'empty-turn' }),
        interruptedUserMessageId: '',
        accountProxyConnectionId: '',
      });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    await registry.recordInterruptedChats([
      {
        ...limitedEntry({ ...target, chatId: 'quit-a' }),
        resumeReason: 'app_shutdown',
        interruptedUserMessageId: '',
      },
      {
        ...limitedEntry({ ...target, chatId: 'quit-b' }),
        resumeReason: 'app_shutdown',
        accountProxyConnectionId: '',
      },
    ]);
    const chats = (await registry.readUsageLimitedChats(true)).map(
      (entry) => entry.chatId,
    );
    expect(chats).toEqual(
      expect.arrayContaining(['empty-turn', 'quit-a', 'quit-b', target.chatId]),
    );
  });

  it('a registry that is not valid JSON fails a strict read as unreadable, never retried', async () => {
    await writeFile(registryFile(), '{"version":1,"entries":[');
    const registry = await import('../lib/usage-limited-chats-registry');
    await expect(registry.readUsageLimitedChats(true)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.agent.usageLimit.unreadable',
        retry: { kind: 'never' },
      },
    });
    await expect(registry.readUsageLimitedChats()).resolves.toEqual([]);
  });

  it('a clear issued after a record cannot overtake it', async () => {
    const registry = await import('../lib/usage-limited-chats-registry');
    let releaseRecord: () => void = () => undefined;
    const recordHeld = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    let recordSent: () => void = () => undefined;
    const recordReached = new Promise<void>((resolve) => {
      recordSent = resolve;
    });
    usageLimitDaemon.beforeSend = (call): Promise<void> => {
      if (call.operation !== 'core.agent.usageLimit.record')
        return Promise.resolve();
      recordSent();
      return recordHeld;
    };
    const recorded = registry.recordUsageLimitedChat({
      ...limitedEntry(target),
      detectedAt: 11,
    });
    const cleared = registry.clearUsageLimitedChat(target);
    await recordReached;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(usageLimitDaemon.sent).toEqual(['core.agent.usageLimit.record']);
    releaseRecord();
    await Promise.all([recorded, cleared]);
    expect(usageLimitDaemon.sent).toEqual([
      'core.agent.usageLimit.record',
      'core.agent.usageLimit.clear',
    ]);
    await expect(registry.readUsageLimitedChats(true)).resolves.toEqual([]);
  });

  it('a version 1 registry Electron main wrote reads back through the daemon, which writes it as the daemon; rows that keep it legacy refuse with nothing written', async () => {
    const { createUsageLimitedChatsStore } =
      await import('@canopy/core-runtime/node/chat/usage-limited-chats-store');
    const { STORAGE_OWNERSHIP, StorageWriteRefusedError } =
      await import('@canopy/core-runtime/storage');
    const legacy = {
      version: 1,
      entries: [{ ...limitedEntry(target), detectedAt: 5 }],
    };
    await writeFile(registryFile(), JSON.stringify(legacy));
    const registry = await import('../lib/usage-limited-chats-registry');
    expect(await registry.readUsageLimitedChats(true)).toEqual([
      expect.objectContaining({ ...target, detectedAt: 5 }),
    ]);
    for (const id of [
      'usage_limited_chats',
      'usage_limit_resume_authorizations',
    ]) {
      const row = STORAGE_OWNERSHIP.find((candidate) => candidate.id === id);
      expect(row?.transitionOwner).toBe('daemon');
      expect(row?.currentWriters).toEqual(['daemon']);
    }
    const legacyRows: StorageOwnershipRow[] = [
      ...STORAGE_OWNERSHIP.filter(
        (row) =>
          row.id !== 'usage_limited_chats' &&
          row.id !== 'usage_limit_resume_authorizations',
      ),
      ...['usage_limited_chats', 'usage_limit_resume_authorizations'].map(
        (id): StorageOwnershipRow => ({
          id,
          transitionOwner: 'legacy',
          currentWriters: ['electron_main'],
          schemaVersion: 1,
          backupPolicy: 'none',
        }),
      ),
    ];
    const refused = createUsageLimitedChatsStore({
      dataRoot: root,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      rows: legacyRows,
    });
    await expect(
      refused.record({
        ...target,
        provider: 'claude',
        detectedAt: 9,
        workspaceName: '',
        chatTitle: '',
      }),
    ).rejects.toBeInstanceOf(StorageWriteRefusedError);
    await expect(
      refused.recordCodexAuthenticationGrant('attempt-1', 'fingerprint'),
    ).rejects.toBeInstanceOf(StorageWriteRefusedError);
    expect(JSON.parse(await readFile(registryFile(), 'utf8'))).toEqual(legacy);
    expect(await missing(`${registryFile()}.authentication-grants.json`)).toBe(
      true,
    );
    await registry.recordUsageLimitedChat({
      ...limitedEntry(target),
      detectedAt: 7,
      interruptedUserMessageId: 'user-7',
    });
    await expect(
      registry.claimUsageResumeAutoArm(
        target,
        { detectedAt: 7, userMessageId: 'user-7' },
        8,
      ),
    ).resolves.toBe(true);
    await expect(
      registry.claimUsageResumeAutoArm(
        target,
        { detectedAt: 7, userMessageId: 'user-7' },
        9,
      ),
    ).resolves.toBe(false);
    await registry.recordCodexAuthenticationGrant('attempt-1', 'fingerprint');
    await expect(
      registry.hasCodexAuthenticationGrant('attempt-1', 'fingerprint'),
    ).resolves.toBe(true);
    await registry.clearUsageLimitedChat(target);
    await expect(registry.readUsageLimitedChats(true)).resolves.toEqual([]);
  });
});

describe('CAN-11017 the composer memory notice and a locked held message', () => {
  it('offers Start now only while the oldest held message is not locked for editing', async () => {
    const { createEmptyTab } =
      await import('../../renderer/src/stores/chat/tab-utils');
    const { toActiveComposerView } =
      await import('../../renderer/src/components/chat/types');
    const held = (text: string): QueuedChatMessage => ({
      text,
      waitingReason: 'memory',
    });
    const view = (
      oldest: QueuedChatMessage,
    ): ReturnType<typeof toActiveComposerView> =>
      toActiveComposerView({
        ...createEmptyTab(),
        queuedMessages: [oldest, held('second')],
      });
    expect(view(held('first'))).toMatchObject({
      queuedMemoryHeldCount: 2,
      queuedMemoryHeldOldestIndex: 0,
    });
    for (const locked of [
      { ...held('first'), editLocked: true },
      { ...held('first'), forceLocked: true as const },
    ]) {
      const lockedView = view(locked);
      expect(lockedView.queuedMemoryHeldCount).toBe(2);
      expect(lockedView.queuedMemoryHeldOldestIndex).toBeUndefined();
    }
  });
});

describe('CAN-9907 a running turn in a window that was reloaded', () => {
  const AT = 1_700_000_000_000;
  const PROMPT = 'prompt-1';
  const live = { type: 'turn_timer', startedAt: AT, completedAt: null };

  const setup = async (): Promise<{
    tab: ChatTab;
    shown: (
      status: string,
      tab: ChatTab,
    ) => { timers: unknown[]; starting: string | undefined };
  }> => {
    const { createEmptyTab } =
      await import('../../renderer/src/stores/chat/tab-utils');
    const { toActiveTranscriptView } =
      await import('../../renderer/src/components/chat/types');
    const { daemonChatSnapshot } =
      await import('../canopy-runtime/daemon-chat-view');
    const { CoreChatSnapshotGetResultSchema } =
      await import('@canopy/protocol/canopy-core');
    const empty = createEmptyTab();
    return {
      tab: {
        ...empty,
        messages: [
          {
            id: PROMPT,
            role: 'user',
            timestamp: AT,
            blocks: [{ type: 'text', text: 'Run it' }],
          },
          {
            id: 'reply-1',
            role: 'assistant',
            timestamp: AT + 500,
            blocks: [{ type: 'text', text: 'Running a command.' }],
          },
        ],
      },
      shown: (status, tab) => {
        const { runtimeByChatId } = daemonChatSnapshot(
          CoreChatSnapshotGetResultSchema.parse({
            workspaceId: 'project',
            worktreeId: 'tree',
            revision: 1,
            tabs: { activeTabId: empty.id, items: [] },
            archives: [],
            queue: [],
            runtimeByChatId: {
              [empty.id]: {
                status,
                queuedMessageIds: [],
                activeTurnId: PROMPT,
                activeTurnStartedAt: AT,
              },
            },
          }),
          { forWindow: true },
        );
        const view = toActiveTranscriptView(tab, runtimeByChatId[empty.id]);
        return {
          timers: view.messages.flatMap(({ blocks }) =>
            blocks.filter((block) => block.type === 'turn_timer'),
          ),
          starting: view.startingTurnUserMessageId,
        };
      },
    };
  };

  it.each([
    ['starting', PROMPT],
    ['streaming', undefined],
    ['awaiting_input', undefined],
    ['completing', undefined],
  ])('keeps its timer while %s', async (status, starting) => {
    const { tab, shown } = await setup();
    expect(shown(status, tab)).toEqual({ timers: [live], starting });
  });

  it('adds no second timer beside a saved or a local one, and none once the turn is over', async () => {
    const { tab, shown } = await setup();
    const saved = {
      type: 'turn_timer' as const,
      startedAt: AT,
      completedAt: AT + 9_000,
    };
    const local = {
      type: 'turn_timer' as const,
      startedAt: AT - 20,
      completedAt: null,
    };
    const row = (
      id: string,
      block: typeof saved | typeof local,
    ): ChatTab['messages'][number] => ({
      id,
      role: 'system',
      timestamp: AT,
      blocks: [block],
    });
    expect(
      shown('streaming', {
        ...tab,
        messages: [...tab.messages, row('run-1:timer', saved)],
      }).timers,
    ).toEqual([saved]);
    expect(
      shown('streaming', {
        ...tab,
        pendingTurn: {
          userMessageId: PROMPT,
          timerMessage: row('local-timer', local),
        },
      }).timers,
    ).toEqual([local]);
    expect(shown('completed', tab).timers).toEqual([]);
  });
});
