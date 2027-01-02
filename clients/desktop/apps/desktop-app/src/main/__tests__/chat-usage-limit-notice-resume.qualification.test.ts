import { z } from 'zod';
import { standIn } from '@canopy/core-runtime/platform/testing';
import type * as AdmittedSends from '../services/daemon-admitted-sends';
import type * as InterruptedReads from '../services/interrupted-chat-reads';
import type * as UsageLockRoute from '../agents/daemon-usage-lock-route';
import * as usageAuthority from './helpers/provider-usage-authority';
import { AsyncLocalStorage } from 'node:async_hooks';
import type * as Timers from 'node:timers/promises';
import type * as PackageRoute from '../lib/daemon-pipeline-package-route';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ElectronDaemonPreferenceSessions } from '../canopy-runtime/electron-daemon-access';
import type {
  AutomationCreateRequest,
  ChatSendMessageRequest,
  ChatTabsFile,
  PersistedChatTab,
  PersistedChatMessage,
  ProviderRateLimitSnapshot,
  ProviderUsageSummary,
  ResumeUsageLimitedChatsRequest,
  ScheduledActivity,
  ScheduledActivityRun,
  UsageLimitedChatEntry,
  UsageLimitedChatTarget,
  UsageLimitResumeInterruption,
} from '@canopy/desktop-shared/types';
import type { ReactNode, RefObject } from 'react';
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
import type { ConfirmedProviderAuthEvent } from '../auth/provider-auth-state';
import type * as PipelineQuotaLatchModuleNamespace from '../pipelines/pipeline-quota-latch';
import type * as AutoResumeModule from '../bots/bot-usage-auto-resume';
import type * as RestartLedger from '../pipelines/bot-run-restart-resume';
import type { BotRunUsageResumeDeps } from '../pipelines/bot-run-usage-resume';
import type {
  ExecutionState,
  PipelineStatusReason,
} from '@canopy/execution-engine/types/pipeline';
import type * as MemorySessionModule from '../bots/memory-session';
import type * as BannerStoreModule from '../../renderer/src/stores/aiCreditsBannerStore';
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
  type UsageLimitResumePlan,
  useUsageLimitClickMount,
} from '../../renderer/src/lib/usageLimitResumePlan';
import {
  SIGN_IN_HOLD_MESSAGE,
  SIGN_IN_HOLD_STALL,
  useSignInQueueHold,
} from '../../renderer/src/hooks/useSignInQueueHold';
import { sessionResumeReadiness } from '../../renderer/src/lib/usage-limit/resume-availability';
import {
  createQueueHarness,
  queuedRequest,
  type QueueHarness,
} from '../services/__tests__/helpers/queue-harness';
import type * as QueueModule from '../services/chat-queue-service';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import {
  findPendingUsageLimitResume,
  findStoppedUsageLimitCheck,
  isUsageLimitResumeCheck,
} from '../../renderer/src/lib/scheduledUsageLimitResume';
import type * as AutomationDaemon from './helpers/automation-daemon';
import type * as Grants from '../automations/artifact-republish-grants';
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

const mockPackageCleanup = new AsyncLocalStorage<boolean>();
jest.mock('node:timers/promises', () => {
  const timers = jest.requireActual<typeof Timers>('node:timers/promises');
  return {
    ...timers,
    setTimeout: (
      ...[ms, value, options]: Parameters<typeof timers.setTimeout>
    ): Promise<unknown> =>
      timers.setTimeout(mockPackageCleanup.getStore() ? 0 : ms, value, options),
  };
});
jest.mock('../lib/daemon-pipeline-package-route', () => {
  const route = jest.requireActual<typeof PackageRoute>(
    '../lib/daemon-pipeline-package-route',
  );
  return {
    ...route,
    restorePackageInstallInDaemon: (
      ...args: Parameters<typeof route.restorePackageInstallInDaemon>
    ): Promise<boolean> =>
      mockPackageCleanup.run(
        true,
        route.restorePackageInstallInDaemon,
        ...args,
      ),
  };
});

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

interface FakeChat {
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
}
const freshChat = (): FakeChat => ({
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
});
const mockChat = freshChat();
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

jest.mock<typeof AdmittedSends>('../services/daemon-admitted-sends', () => ({
  hasDaemonAdmittedSend: (target, userMessageId): Promise<boolean> => {
    if (!mockQueue.harness) throw new Error('No chat queue.');
    return mockQueue.harness.service.hasAdmittedUserMessage(
      target,
      userMessageId,
    );
  },
}));

jest.mock<typeof InterruptedReads>(
  '../services/interrupted-chat-reads',
  () => ({
    readInterruptedChatTranscript: ({
      chatId,
    }): Promise<PersistedChatMessage[] | undefined> =>
      Promise.resolve(
        mockChat.tab?.id === chatId ? mockChat.tab.messages : undefined,
      ),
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
      'AutomationsService no longer keeps its owed settlements in ' +
        'settlementRetries/settlementRetrying Maps; update this teardown.',
    );
  return { queued, running: running.keys() };
}

function liveRunsOf(service: object): () => readonly string[] {
  return () =>
    (Reflect.get(service, 'liveRunIds') as () => string[]).call(service);
}

const StoreCallsSchema = z
  .object({
    running: z.map(z.unknown(), z.string()),
    started: z.number(),
  })
  .optional();
const storeCalls = (): z.infer<typeof StoreCallsSchema> =>
  StoreCallsSchema.parse(Reflect.get(globalThis, AUTOMATION_DAEMON_CALLS));

function automationWorkPending(services: object[]): string[] {
  const pending = [...(storeCalls()?.running.values() ?? [])].map(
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
  const calls = storeCalls();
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

let appOpened = false;
let callsBefore = 0;

async function writeBotSettings(text: string | null): Promise<void> {
  const file = join(root, 'app-workspaces', BOT.projectId, 'settings.json');
  if (text === null) return rm(file, { force: true });
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

const wallDate = globalThis.Date;
let schedulerAdvanceMs = 0;
function dateThatNeverStepsBack(): DateConstructor {
  const startedAt = wallDate.now() - performance.now();
  const now = (): number =>
    Math.floor(startedAt + performance.now()) + schedulerAdvanceMs;
  return new Proxy(wallDate, {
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

beforeEach(async () => {
  schedulerAdvanceMs = 0;
  globalThis.Date = dateThatNeverStepsBack();
  appOpened = false;
  callsBefore = storeCalls()?.started ?? 0;
  root = await mkdtemp(join(tmpdir(), 'usage-limit-notice-resume-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
  Object.assign(mockChat, freshChat());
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
  jest.restoreAllMocks();
  const scratch = root;
  const services = servicesToStop.splice(0);
  const usedStore =
    appOpened ||
    services.length > 0 ||
    (storeCalls()?.started ?? 0) !== callsBefore ||
    automationWorkPending(services).length > 0;
  const pending = usedStore ? await automationStoreQuiet(services) : [];
  await endDiagnostics();
  if (process.env.CANOPY_DATA_DIR === scratch) {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
  }
  if (pending.length > 0) {
    throw new Error(
      `The automation store did not go quiet within ${QUIET_BUDGET_MS} ms; ` +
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
  appOpened = true;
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
  return standIn<PersistedChatTab>({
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
  });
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

const RESUMED = { resumedCount: 1, failedTargets: [] };
type ResumeReply = ReturnType<App['resume']['handleResumeUsageLimitedChats']>;
type Scheduler = ReturnType<typeof scheduler>;

function refusedFor(target: UsageLimitedChatTarget): object {
  return { resumedCount: 0, failedTargets: [target] };
}
function busyFor(target: UsageLimitedChatTarget): object {
  return { resumedCount: 0, failedTargets: [], busyTargets: [target] };
}
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function eventually<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
): Promise<T> {
  let value = await read();
  for (let attempt = 0; attempt < 1000 && !ready(value); attempt += 1) {
    await pause(10);
    value = await read();
  }
  return value;
}
function sentIds(): string[] {
  return mockChat.composerSends.map(({ request }) => request.userMessageId);
}
function dispatchedIds(): string[] {
  return queue().dispatches.map(({ request }) => request.userMessageId);
}
function queuedRows(
  target: UsageLimitedChatTarget = BOT,
): { id: string; text: string }[] {
  return queue()
    .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
    .flatMap((snapshot) => snapshot.queue);
}

interface LimitedChat {
  entry: UsageLimitedChatEntry;
  interruption: UsageLimitResumeInterruption;
  press(
    options?: { remote: boolean },
    request?: Partial<ResumeUsageLimitedChatsRequest>,
  ): ResumeReply;
  check(runId: string, followAccount?: boolean): ResumeReply;
  kept(): Promise<UsageLimitedChatEntry[]>;
}
async function limitChat(
  { resume, registry }: App,
  target: UsageLimitedChatTarget = BOT,
  tab = chatTab(target.chatId),
): Promise<LimitedChat> {
  mockChat.tab = tab;
  const provider = tab.providerType === 'codex' ? 'codex' : 'claude';
  const entry = { ...limitedEntry(target), provider } as const;
  await registry.recordUsageLimitedChat(entry);
  const interruption = await shownInterruptionOf(target, resume, provider);
  return {
    entry,
    interruption,
    press: (options = LOCAL_WINDOW, request) =>
      resume.handleResumeUsageLimitedChats(
        { targets: [target], requireClearUsageFor: interruption, ...request },
        () => null,
        undefined,
        options,
      ),
    check: (runId, followAccount) => {
      return resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        {
          scheduledInputId: runId,
          gate: {
            interruption,
            requireClearUsage: true,
            ...(followAccount && { followAccount }),
          },
        },
      );
    },
    kept: () => registry.readUsageLimitedChats(true),
  };
}

function checkRequest(
  target: UsageLimitedChatTarget,
  interruption: UsageLimitResumeInterruption,
  runInMs = 100,
): AutomationCreateRequest {
  return {
    name: 'Resume chat when Claude is back',
    schedule: {
      kind: 'one_time',
      runAt: new Date(Date.now() + runInMs).toISOString(),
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
  };
}
async function runDue(service: Scheduler, advanceMs = 150): Promise<void> {
  schedulerAdvanceMs += advanceMs;
  const runDueCheck: unknown = Reflect.get(service, 'runDueCheck');
  if (typeof runDueCheck !== 'function') throw new Error('No scheduler tick.');
  await runDueCheck.call(service);
}
interface UsageCheck {
  service: Scheduler;
  id: string;
  runs(): Promise<ScheduledActivityRun[]>;
  ended(count?: number): Promise<ScheduledActivityRun[]>;
  activity(): Promise<ScheduledActivity | undefined>;
}
function usageCheck(service: Scheduler, id: string): UsageCheck {
  const runs = async (): Promise<ScheduledActivityRun[]> =>
    (await service.listRuns({ activityId: id })).runs;
  return {
    service,
    id,
    runs,
    ended: (count = 1) =>
      eventually(
        runs,
        (rows) =>
          rows.length >= count &&
          rows.every(({ status }) => status !== 'running'),
      ),
    activity: async () =>
      (await service.allActivities()).find((activity) => activity.id === id),
  };
}
async function createCheck(
  { automations }: App,
  { interruption }: LimitedChat,
  target: UsageLimitedChatTarget = BOT,
  runInMs?: number,
): Promise<UsageCheck> {
  const service = scheduler(automations);
  const created = await service.create(
    checkRequest(target, interruption, runInMs),
  );
  if (!created.ok || !created.activity)
    throw new Error('The usage check was not created.');
  return usageCheck(service, created.activity.id);
}
async function daemonRestarting(): Promise<Error> {
  const { CanopyOperationError } = await import('@canopy/core-runtime');
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The daemon is restarting.',
    retry: { kind: 'never' },
  });
}
function hasRun(rows: readonly unknown[], id: string, status: string): boolean {
  return rows.some(
    (row) =>
      typeof row === 'object' &&
      row !== null &&
      Reflect.get(row, 'activityId') === id &&
      Reflect.get(row, 'status') === status,
  );
}

describe.each([
  ['an Orchestrator chat', ORCHESTRATOR],
  ['a Bot chat', BOT],
])('Resume on the usage-limit notice in %s', (_label, target) => {
  it('reads that chat’s own interruption and resumes it now, once, clearing the notice', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app, target);
      const list = (
        request: { target?: UsageLimitedChatTarget } = {},
        provider: 'claude' | 'codex' = 'claude',
      ): ReturnType<typeof app.resume.handleListUsageLimitedIdleChats> =>
        app.resume.handleListUsageLimitedIdleChats({
          provider,
          includeUsageResumeInterruption: true,
          ...request,
        });
      expect(await list()).toEqual([]);
      expect(await list({ target }, 'codex')).toEqual([]);
      const [shown] = (await list({ target })).flatMap(({ chats }) => chats);
      expect(shown).toMatchObject({
        ...target,
        resetsAt: RESETS_AT,
        usageResumeInterruption: {
          provider: 'claude',
          accountEmail: ACCOUNT,
          detectedAt: chat.entry.detectedAt,
          userMessageId: WATCHER_TURN,
        },
      });

      expect(await chat.press()).toEqual(RESUMED);
      await queue().flush();
      const autoResume: unknown = expect.objectContaining({
        resumesUserMessageId: WATCHER_TURN,
      });
      const request: unknown = expect.objectContaining({
        ...target,
        resumesInterruptedTurn: true,
        autoResume,
      });
      expect(mockChat.composerSends).toEqual([{ request }]);
      expect(dispatchedIds()).toEqual(sentIds());
      expect(mockChat.usageReads).toBe(1);
      expect(mockChat.bannerClears).toBe(1);
      expect(await chat.kept()).toEqual([]);
    });
  });

  it('queues the resume of a busy chat behind its turn', async () => {
    await inProcess(async (app) => {
      mockChat.activeSessions = [{ ...target, turnActive: true }];
      const chat = await limitChat(app, target);
      queue().setProviderTurnActive(target, true);
      expect(await chat.press()).toEqual(RESUMED);
      await queue().flush();
      expect(queue().dispatches).toEqual([]);
      expect(queuedRows(target)).toHaveLength(1);
      expect(await chat.kept()).toEqual([]);

      queue().setProviderTurnActive(target, false);
      queue().finishTurn(target);
      await queue().flush();
      expect(dispatchedIds()).toEqual(sentIds());
      expect(queue().dispatches).toMatchObject([
        {
          fromQueue: true,
          request: { ...target, resumesInterruptedTurn: true },
        },
      ]);
    });
  });

  it('refuses an unbound, outdated, still limited, remote or terminal resume and keeps the notice', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app, target);
      const refused = refusedFor(target);
      expect(
        await chat.press(LOCAL_WINDOW, { requireClearUsageFor: undefined }),
      ).toEqual(refused);
      expect(
        await chat.press(LOCAL_WINDOW, {
          requireClearUsageFor: {
            ...chat.interruption,
            detectedAt: chat.interruption.detectedAt - 1,
          },
        }),
      ).toEqual(refused);
      mockChat.usageClear = false;
      expect(await chat.press()).toEqual(refused);
      mockChat.usageClear = true;
      const drivers = await import('../remote-control/host/chat-drivers');
      drivers.noteChatDriver(target.chatId, 'controller-desk');
      expect(await chat.press(PAIRED_CONTROLLER)).toEqual(refused);
      expect(drivers.chatDriver(target.chatId)).toBe('controller-desk');
      mockChat.tab = {
        ...chatTab(target.chatId),
        interfaceMode: 'claude-code',
      };
      expect(await chat.press()).toEqual(refused);

      expect(mockChat.composerSends).toEqual([]);
      expect(mockChat.personMarked).toEqual([]);
      expect(mockChat.bannerClears).toBe(0);
      expect(await chat.kept()).toEqual([chat.entry]);
    });
  });

  it('schedules one usage check when usage isn’t clear yet, shown as pending, which no edit can point at another chat', async () => {
    await inProcess(async (app) => {
      const { interruption } = await limitChat(app, target);
      const service = new app.automations.AutomationsService();
      const now = Date.now();
      const updatedAt = new Date(now).toISOString();
      const resetsAt = new Date(now + 2 * 60 * 60_000).toISOString();
      const planned = (
        usage: Parameters<typeof planUsageLimitResume>[0]['usage'],
      ): UsageLimitResumePlan =>
        planUsageLimitResume({
          interruption,
          usage,
          refreshFailed: usage === undefined,
          bannerResetAt: undefined,
          now,
        });
      const atReset = planned({
        updatedAt,
        providers: [
          {
            provider: 'claude',
            authState: 'authenticated',
            hasRemainingLimits: false,
            accountEmail: ACCOUNT,
            rateLimits: [
              {
                limitId: 'five_hour',
                primary: { usedPercent: 100, resetsAt },
              },
            ],
            lastUpdatedAt: updatedAt,
          },
        ],
      });
      expect(atReset).toEqual({ kind: 'schedule', runAt: resetsAt });
      const kept = {
        action: {
          workspaceId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
          purpose: 'usage_limit_resume',
          resumeWhen: 'provider_usage_clear',
          usageResumeInterruption: interruption,
        },
      };
      let id = '';
      for (const plan of [planned(undefined), atReset]) {
        if (plan.kind !== 'check' && plan.kind !== 'schedule')
          throw new Error(`Got ${plan.kind}.`);
        if (id) await service.delete({ id, pendingUsageLimitResumeOnly: true });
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
        for (const created of [true, false])
          expect(await service.create(request)).toMatchObject({
            ok: true,
            created,
          });
        const activities = await service.allActivities();
        expect(activities).toMatchObject([
          {
            ...kept,
            enabled: true,
            name: 'Resume chat when Claude is back',
            schedule: { kind: 'one_time', runAt: plan.runAt },
          },
        ]);
        const pending = findPendingUsageLimitResume(
          activities,
          {
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
          },
          Date.now(),
        );
        expect(pending && isUsageLimitResumeCheck(pending)).toBe(true);
        id = pending?.id ?? '';
      }

      const { name, schedule, action } = checkRequest(target, interruption);
      const { resumeWhen, usageResumeInterruption, ...timed } = {
        resumeWhen: undefined,
        usageResumeInterruption: undefined,
        ...action,
      };
      expect([resumeWhen, usageResumeInterruption]).not.toContain(undefined);
      expect(await service.create({ name, schedule, action: timed })).toEqual({
        ok: false,
        error: USAGE_RESUME_INELIGIBLE,
      });
      const form = {
        id,
        name,
        schedule,
        targetRequirement: null,
        enabled: false,
        ifCommand: '',
      };
      for (const save of [
        { id, enabled: false },
        { ...form, action },
        { ...form, action: timed },
      ])
        expect(await service.update(save)).toMatchObject({
          ok: true,
          activity: { ...kept, enabled: false },
        });
      const other = target === ORCHESTRATOR ? BOT : ORCHESTRATOR;
      for (const retarget of [
        { chatId: 'another-chat' },
        { worktreeId: 'another-task' },
        { workspaceId: other.projectId, worktreeId: other.worktreeId },
      ])
        expect(
          await service.update({ ...form, action: { ...action, ...retarget } }),
        ).toEqual({
          ok: false,
          error:
            'A pending usage check cannot change its chat or become another kind of schedule.',
        });
      expect(await service.allActivities()).toMatchObject([
        { ...kept, id, enabled: false },
      ]);
    });
  });
});

describe('Resume on a Bot chat’s notice', () => {
  type Change = (
    app: App,
    entry: UsageLimitedChatEntry,
  ) => Promise<UsageLimitedChatEntry | undefined>;
  const changes: Record<'accepted' | 'limited' | 'terminal', Change> = {
    accepted: () => {
      mockChat.tab = {
        ...chatTab(BOT.chatId),
        lastAcceptedUserMessageId: 'typed-turn',
      };
      return Promise.resolve(undefined);
    },
    limited: async ({ registry }, entry) => {
      const newer = {
        ...entry,
        detectedAt: entry.detectedAt + 1_000,
        interruptedUserMessageId: 'typed-turn',
      };
      await registry.recordUsageLimitedChat(newer);
      return newer;
    },
    terminal: () => {
      mockChat.tab = {
        ...chatTab(BOT.chatId),
        interfaceMode: 'claude-code',
      };
      return Promise.resolve(undefined);
    },
  };

  it.each([
    ['a newer message was accepted', 'usage', 'accepted'],
    ['a newer limit replaced it', 'usage', 'limited'],
    ['a newer limit replaced it', 'record', 'limited'],
    ['a newer limit replaced it', 'tab', 'limited'],
    ['the chat moved to the terminal', 'record', 'terminal'],
    ['the chat moved to the terminal', 'tab', 'terminal'],
  ] as const)(
    'is refused and keeps the record when %s during the last %s read',
    async (_change, at, change) => {
      await inProcess(async (app) => {
        const chat = await limitChat(app);
        let kept = chat.entry;
        const apply = async (): Promise<void> => {
          kept = (await changes[change](app, chat.entry)) ?? kept;
        };
        const read = app.registry.readUsageLimitedChats;
        let recordRead: Promise<unknown> | undefined;
        mockChat.duringUsageRead = async (): Promise<void> => {
          if (at === 'usage') return apply();
          jest
            .spyOn(app.registry, 'readUsageLimitedChats')
            .mockImplementationOnce(async (strict) => {
              if (at === 'record') await apply();
              const reading = read(strict);
              recordRead = reading;
              return reading;
            });
          if (at === 'tab')
            mockChat.duringTabPageRead = async (): Promise<void> => {
              await Promise.resolve();
              await recordRead;
              await apply();
            };
        };
        expect(await chat.press()).toEqual(refusedFor(BOT));
        jest.restoreAllMocks();
        expect(mockChat.composerSends).toEqual([]);
        expect(queue().dispatches).toEqual([]);
        expect(mockChat.bannerClears).toBe(0);
        expect(await chat.kept()).toEqual([kept]);
      });
    },
  );

  it('is refused, keeping both, when a follow-up was queued during the usage read, then works on the next press', async () => {
    await inProcess(async (app) => {
      mockChat.activeSessions = [{ ...BOT, turnActive: true }];
      const chat = await limitChat(app);
      queue().setProviderTurnActive(BOT, true);
      mockChat.duringUsageRead = async (): Promise<void> => {
        mockChat.duringUsageRead = undefined;
        await queue().service.submit(
          queuedRequest(BOT, 'follow-up', 'Also check CI.'),
          'desktop',
        );
      };
      expect(await chat.press()).toEqual(refusedFor(BOT));
      expect(mockChat.composerSends).toEqual([]);
      expect(queuedRows().map(({ text }) => text)).toEqual(['Also check CI.']);
      expect(await chat.kept()).toEqual([chat.entry]);
      expect(await chat.press()).toEqual(RESUMED);
      expect(mockChat.composerSends).toHaveLength(1);
    });
  });

  it('sends one prompt however often it is pressed', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      const both = await Promise.all([chat.press(), chat.press()]);
      expect(both).toEqual([RESUMED, RESUMED]);
      expect(await chat.press()).toEqual(refusedFor(BOT));
      await queue().flush();
      expect(sentIds()).toHaveLength(1);
      expect(dispatchedIds()).toEqual(sentIds());
    });
  });

  it.each([
    ['resends the prompt the person typed here', true],
    ['nudges with Continue', false],
  ])(
    'is not taken for the person’s own message when it %s',
    async (_label, resends) => {
      const tab = chatTab(BOT.chatId);
      if (!resends)
        tab.messages.push({
          id: 'answer',
          role: 'assistant',
          timestamp: Date.now() - 90_000,
          blocks: [{ type: 'text', text: 'Looking at it.' }],
        });
      await inProcess(async (app) => {
        const chat = await limitChat(app, BOT, tab);
        const memory = await import('../bots/memory-session');
        memory.markLocalPersonBotMessage({
          ...BOT,
          userMessageId: WATCHER_TURN,
        });
        mockChat.personMarked = [];
        expect(await chat.press()).toEqual(RESUMED);
        await queue().flush();
        const dispatched = queue().dispatches[0]?.request;
        if (!dispatched) throw new Error('No Bot Resume started.');
        expect(dispatched.autoResume?.resendsUserMessage).toBe(resends);
        expect(dispatched.initiationSource).toBe('automation');
        expect(mockChat.personMarked).toEqual([]);
      });
    },
  );

  it('is neither offered nor accepted, before any read, when the Bot is turned off or deleted', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      const refused = async (): Promise<void> => {
        expect(await chat.press()).toEqual(refusedFor(BOT));
        expect(
          await app.resume.handleListUsageLimitedIdleChats({
            provider: 'claude',
            target: BOT,
          }),
        ).toEqual([]);
      };
      mockBots.experimentOn = false;
      await refused();
      mockBots.experimentOn = true;
      mockBots.records = [];
      await refused();
      expect(mockChat.usageReads).toBe(0);
      expect(mockChat.composerSends).toEqual([]);
      expect(await chat.kept()).toEqual([chat.entry]);
    });
  });

  it('is offered while the chat runs, unlike a worktree chat’s', async () => {
    const worktree = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'worktree-chat',
    };
    await inProcess(async (app) => {
      const offered = async (
        target: UsageLimitedChatTarget,
        turnActive: boolean,
      ): Promise<number> => {
        mockChat.activeSessions = turnActive ? [{ ...target, turnActive }] : [];
        await app.registry.recordUsageLimitedChat(limitedEntry(target));
        const groups = await app.resume.handleListUsageLimitedIdleChats({
          provider: 'claude',
          includeUsageResumeInterruption: true,
          target,
        });
        return groups.flatMap(({ chats }) => chats).length;
      };
      expect(await offered(ORCHESTRATOR, true)).toBe(1);
      expect(await offered(BOT, true)).toBe(1);
      expect(await offered(worktree, true)).toBe(0);
      expect(await offered(worktree, false)).toBe(1);
    });
  });
});

describe('pressing Resume again after it went wrong', () => {
  it.each(['in the same run', 'after a restart', 'after a newer prompt'])(
    'only clears the notice when the Resume is already queued: %s',
    async (when) => {
      await inProcess(async (app) => {
        mockChat.activeSessions = [{ ...BOT, turnActive: true }];
        const chat = await limitChat(app);
        queue().setProviderTurnActive(BOT, true);
        jest
          .spyOn(app.registry, 'clearUsageLimitedChat')
          .mockRejectedValueOnce(new Error('The disk is full.'));
        expect(await chat.press()).toEqual(RESUMED);
        expect(await chat.kept()).toEqual([chat.entry]);
        expect(queuedRows()).toHaveLength(1);
        if (when === 'after a newer prompt') {
          const tab = chatTab(BOT.chatId);
          tab.lastAcceptedUserMessageId = 'follow-up';
          tab.messages.push({
            id: 'follow-up',
            role: 'user',
            timestamp: Date.now(),
            blocks: [{ type: 'text', text: 'Also check CI.' }],
          });
          mockChat.tab = tab;
        }
        if (when === 'after a restart') {
          const saved = queue()
            .persisted.flatMap((write) => write.queuedMessages ?? [])
            .at(-1);
          if (!saved) throw new Error('The queued Resume was not saved.');
          const restarted = createQueueHarness();
          mockQueue.harness = restarted;
          restarted.setProviderTurnActive(BOT, true);
          mockChat.onRecover = (): void => {
            restarted.service.hydratePersistedInput(
              saved.request,
              saved.id,
              saved.origin,
              saved.enqueuedAtMs,
            );
          };
        }
        expect(await chat.press()).toEqual(RESUMED);
        expect(mockChat.composerSends).toHaveLength(1);
        expect(queuedRows()).toHaveLength(1);
        expect(await chat.kept()).toEqual([]);
      });
    },
  );

  it.each([
    ['sends nothing more if the chat had accepted it', 'accepted', 1, 0],
    ['sends the same prompt once the Stop is over', 'stopped', 2, 1],
    ['queues the same prompt while the Stop is ending', 'stopping', 2, 1],
  ] as const)(
    'after a Stop cancelled it, %s',
    async (_label, state, sends, starts) => {
      let stops = 1;
      mockQueue.harness = createQueueHarness({
        beginTurnPreparation: () => {
          stops -= 1;
          return { cancelled: stops >= 0, finish: (): void => undefined };
        },
      });
      await inProcess(async (app) => {
        const chat = await limitChat(app);
        expect(await chat.press()).toEqual(refusedFor(BOT));
        await queue().flush();
        expect(queue().dispatches).toEqual([]);
        expect(queuedRows()).toEqual([]);
        expect(await chat.kept()).toEqual([chat.entry]);
        expect(mockChat.bannerClears).toBe(0);
        expect(mockChat.personMarked).toEqual([]);

        const [id = ''] = sentIds();
        if (state === 'stopping') {
          expect(queue().service.holdsUserMessage(BOT, id)).toBe(true);
          expect(queue().service.admittedUserMessageIds(BOT).has(id)).toBe(
            false,
          );
        }
        if (state !== 'stopping') {
          queue().finishTurn(BOT);
          await queue().flush();
        }
        if (state === 'accepted')
          mockChat.acceptedMutations = [`${BOT.chatId}:${id}:accepted`];
        expect(await chat.press()).toEqual(RESUMED);
        expect(queuedRows()).toHaveLength(state === 'stopping' ? 1 : 0);
        if (state === 'stopping') {
          expect([...queue().service.admittedUserMessageIds(BOT)]).toEqual([
            id,
          ]);
          queue().finishTurn(BOT);
        }
        await queue().flush();
        expect(sentIds()).toEqual(Array.from({ length: sends }, () => id));
        expect(dispatchedIds()).toEqual(
          Array.from({ length: starts }, () => id),
        );
        expect(await chat.kept()).toEqual([]);
      });
    },
  );

  it('only clears the notice when the chat accepted a send that then failed', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      const drivers = await import('../remote-control/host/chat-drivers');
      drivers.noteChatDriver(BOT.chatId, 'controller-studio');
      mockChat.afterSend = (send): Promise<void> => {
        mockChat.afterSend = undefined;
        mockChat.acceptedMutations = [
          `${BOT.chatId}:${send.userMessageId}:accepted`,
        ];
        return Promise.reject(new Error('The chat could not be saved.'));
      };
      expect(await chat.press()).toEqual(refusedFor(BOT));
      expect(drivers.chatDriver(BOT.chatId)).toBeNull();
      expect(await chat.kept()).toEqual([chat.entry]);
      expect(await chat.press()).toEqual(RESUMED);
      expect(mockChat.composerSends).toHaveLength(1);
      expect(await chat.kept()).toEqual([]);
    });
  });

  it.each([
    ['never sends again a prompt a restart interrupted', false, 1],
    ['sends again a prompt that failed before its hand-off', true, 2],
  ])('%s', async (_case, failedUnsent, sends) => {
    let dispatches = 0;
    mockQueue.harness = createQueueHarness({
      dispatch: ({ userMessageId }) => {
        dispatches += 1;
        if (dispatches > 1) return Promise.resolve();
        mockChat.tab = {
          ...chatTab(BOT.chatId),
          interruptedTurns: { [userMessageId]: {} },
          ...(failedUnsent
            ? { unacceptedTurnEnds: { [userMessageId]: 'failed' } }
            : {}),
        };
        return Promise.reject(new Error('The app closed.'));
      },
    });
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      await chat.press();
      expect(mockChat.composerSends).toHaveLength(1);
      expect(await chat.press()).toEqual(RESUMED);
      expect(mockChat.composerSends).toHaveLength(sends);
      expect(await chat.kept()).toEqual([]);
    });
  });

  it.each([
    ['', false],
    [' after a restart', true],
  ])(
    'sends a prompt that was saved before its send failed again under its id%s',
    async (_label, restarted) => {
      const dispatched: string[] = [];
      let failed = false;
      mockQueue.harness = createQueueHarness({
        dispatch: (send) => {
          if (failed) {
            dispatched.push(send.userMessageId);
            return Promise.resolve();
          }
          failed = true;
          const tab = chatTab(BOT.chatId);
          tab.messages.push(
            {
              id: send.userMessageId,
              role: 'user',
              timestamp: Date.now(),
              userMessageSource: 'auto_resume',
              autoResume: send.autoResume,
              blocks: [{ type: 'text', text: send.text }],
            },
            { id: 'failure', role: 'assistant', timestamp: 2, blocks: [] },
          );
          if (restarted)
            tab.interruptedTurns = {
              [WATCHER_TURN]: { resumedBy: send.userMessageId },
            };
          mockChat.tab = tab;
          return Promise.reject(new Error('The session could not start.'));
        },
      });
      const tab = chatTab(BOT.chatId);
      if (restarted) tab.interruptedTurns = { [WATCHER_TURN]: {} };
      await inProcess(async (app) => {
        const chat = await limitChat(app, BOT, tab);
        expect(await chat.press()).toEqual(refusedFor(BOT));
        expect(await chat.kept()).toEqual([chat.entry]);
        expect(await chat.press()).toEqual(RESUMED);
        await queue().flush();
        const [first, retry] = mockChat.composerSends;
        expect(retry?.request.userMessageId).toBe(first?.request.userMessageId);
        expect(retry?.request.text).toBe(first?.request.text);
        expect(mockChat.composerSends).toHaveLength(2);
        expect(dispatched).toEqual([first?.request.userMessageId]);
        expect(await chat.kept()).toEqual([]);
      });
    },
  );
});

describe('a usage check that waits for a limited chat', () => {
  it('waits while the account in use isn’t clear or a new message goes first, then resumes once', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      mockChat.usageClear = false;
      expect(await chat.check('run-1', true)).toEqual(busyFor(BOT));
      expect(mockChat.composerSends).toEqual([]);
      mockChat.usageClear = true;
      mockChat.duringUsageRead = async (): Promise<void> => {
        mockChat.duringUsageRead = undefined;
        await queue().service.submit(
          queuedRequest(BOT, 'follow-up', 'Also check CI.'),
          'desktop',
        );
      };
      expect(await chat.check('run-2', true)).toEqual(busyFor(BOT));
      expect(dispatchedIds()).toEqual(['follow-up']);
      expect(mockChat.composerSends).toEqual([]);
      expect(await chat.kept()).toEqual([chat.entry]);
      queue().finishTurn(BOT);
      await queue().flush();
      expect(await chat.check('run-3', true)).toMatchObject(RESUMED);
      expect(mockChat.composerSends).toHaveLength(1);
      expect(mockChat.bannerClears).toBe(1);
      expect(await chat.kept()).toEqual([]);
    });
  });

  it('shows in the notice that it was refused, but never that a sent resume was', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      mockChat.tab = { ...chatTab(BOT.chatId), providerType: 'codex' };
      expect(await chat.check('run-1', true)).toEqual({
        ...refusedFor(BOT),
        refusal: 'ineligible',
      });
      expect(mockChat.composerSends).toEqual([]);
      expect(await chat.kept()).toEqual([chat.entry]);

      const { action } = checkRequest(BOT, chat.interruption);
      const noticeFor = (message: string): unknown =>
        findStoppedUsageLimitCheck(
          [
            standIn<ScheduledActivity>({
              id: 'check',
              enabled: false,
              action,
              lastResult: {
                status: 'failure',
                message,
                completedAt: new Date().toISOString(),
              },
            }),
          ],
          {
            workspaceId: BOT.projectId,
            worktreeId: BOT.worktreeId,
            chatId: BOT.chatId,
          },
          chat.interruption,
        );
      expect(noticeFor(USAGE_RESUME_REFUSAL_MESSAGES.ineligible)).toBe(
        'refused',
      );
      expect(noticeFor(USAGE_RESUME_REFUSAL_MESSAGES.not_accepted)).toBe(
        'refused',
      );
      expect(noticeFor('The resume could not be dispatched.')).toBeNull();

      const outcome = (send: Promise<void>, clear: Promise<void>): unknown =>
        app.resume.resumeUsageLimitedChatsWith(
          { targets: [BOT] },
          {
            dispatchContinue: () => send,
            clearRegistryAndBanner: () => clear,
            refusalOf: () => 'not_accepted',
          },
        );
      const failure = (): Promise<never> => Promise.reject(new Error('No.'));
      expect(await outcome(Promise.resolve(), failure())).toEqual(
        refusedFor(BOT),
      );
      expect(await outcome(failure(), Promise.resolve())).toEqual({
        ...refusedFor(BOT),
        refusal: 'not_accepted',
      });
    });
  });

  it('skips a busy chat without queueing anything, keeps a new time set meanwhile, then resumes once', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      const check = await createCheck(app, chat);
      queue().setProviderTurnActive(BOT, true);
      const runAt = new Date(Date.now() + 600).toISOString();
      mockChat.duringUsageRead = async (): Promise<void> => {
        mockChat.duringUsageRead = undefined;
        await check.service.update({
          id: check.id,
          enabled: false,
          schedule: { kind: 'one_time', runAt, timezone: 'local' },
        });
      };
      await runDue(check.service);
      expect(await check.ended()).toMatchObject([
        {
          status: 'skipped',
          manual: false,
          error:
            'The chat was busy, so nothing was sent. The resume will try again.',
        },
      ]);
      expect(queue().dispatches).toEqual([]);
      expect(queuedRows()).toEqual([]);
      expect(mockChat.bannerClears).toBe(0);
      expect(await chat.kept()).toEqual([chat.entry]);
      expect(await check.activity()).toMatchObject({
        enabled: true,
        nextRunAt: runAt,
      });

      queue().setProviderTurnActive(BOT, false);
      queue().finishTurn(BOT);
      await runDue(check.service, 650);
      expect((await check.ended(2)).map(({ status }) => status)).toContain(
        'success',
      );
      await queue().flush();
      expect(new Set(sentIds()).size).toBe(1);
      expect(queue().dispatches).toMatchObject([{ fromQueue: false }]);
      expect(await chat.kept()).toEqual([]);
      expect(await check.activity()).toMatchObject({ enabled: false });
    });
  });

  it('waits, without a run, while the background service runs or starts the chat’s turn or can’t be asked, then runs once', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      const work = await import('../canopy-runtime/daemon-chat-work');
      let turn: 'running' | 'starting' | 'unknown' | 'idle' = 'idle';
      const none = (): Promise<string[]> => Promise.resolve([]);
      work.setDaemonChatWorkSourceForTests({
        hostsChats: () => true,
        routesToDaemon: () => true,
        runningWork: () =>
          Promise.resolve({ runningChatIds: [], backgroundWorkChatIds: [] }),
        queuedChats: none,
        runnableQueuedChats: none,
        startingTurns: () =>
          turn === 'unknown'
            ? Promise.reject(new Error('The daemon is not running.'))
            : Promise.resolve({
                runningChatIds: turn === 'running' ? [BOT.chatId] : [],
                launchingChatIds: turn === 'starting' ? [BOT.chatId] : [],
                backgroundWorkChatIds: [],
                anyChatLaunching: false,
              }),
      });
      try {
        const check = await createCheck(app, chat);
        for (turn of ['running', 'starting', 'unknown'] as const) {
          await runDue(check.service);
          expect(await check.runs()).toEqual([]);
          expect(await check.activity()).toMatchObject({ enabled: true });
          expect(queue().dispatches).toEqual([]);
        }
        turn = 'idle';
        await runDue(check.service);
        expect(await check.ended()).toHaveLength(1);
      } finally {
        work.setDaemonChatWorkSourceForTests();
      }
    });
  });

  it('looks again in five minutes while a terminal runs the chat, and stays off when turned off during its run', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      mockChat.terminalTurns.add(BOT.chatId);
      const waiting = await createCheck(app, chat);
      const before = Date.now();
      await runDue(waiting.service);
      await waiting.ended();
      const rearmed = await waiting.activity();
      expect(rearmed?.enabled).toBe(true);
      const next = Date.parse(rearmed?.nextRunAt ?? '');
      expect(next).toBeGreaterThanOrEqual(before + 5 * 60_000);
      expect(next).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
      await waiting.service.delete({ id: waiting.id });

      mockChat.terminalTurns.clear();
      queue().setProviderTurnActive(BOT, true);
      const turnedOff = await createCheck(app, chat);
      mockChat.duringUsageRead = async (): Promise<void> => {
        mockChat.duringUsageRead = undefined;
        for (const enabled of [true, false])
          await turnedOff.service.update({ id: turnedOff.id, enabled });
      };
      await runDue(turnedOff.service);
      await turnedOff.ended();
      expect(await turnedOff.activity()).toMatchObject({ enabled: false });
      expect(queue().dispatches).toEqual([]);
    });
  });

  it('wakes once for an account switch recorded before the scheduler starts', async () => {
    await inProcess(async (app) => {
      const chat = await limitChat(app);
      const accounts = await import('../agents/native-account-change');
      let confirm: ((event: ConfirmedProviderAuthEvent) => void) | undefined;
      accounts.startNativeAccountChangeTracking({
        subscribe: (listener) => {
          confirm = listener;
          return (): undefined => undefined;
        },
        clearRoutingCaches: () => undefined,
      });
      for (const accountEmail of [ACCOUNT, 'other@example.test']) {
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
        await accounts.nativeAccountChangeTestSeams.whenIdle();
      }
      const check = await createCheck(app, chat, BOT, 10 * 60 * 60_000);
      await check.service.start();
      try {
        expect(await check.ended()).toMatchObject([
          { status: 'success', manual: false },
        ]);
        await queue().flush();
        expect(mockChat.composerSends).toHaveLength(1);
        expect(await chat.kept()).toEqual([]);
      } finally {
        check.service.stop();
      }
    });
  });

  describe('in a Codex chat still held by a turn that is over', () => {
    const codexTab = (): PersistedChatTab => ({
      ...chatTab(BOT.chatId),
      providerType: 'codex',
      executionHarness: 'codex',
    });
    const codexSend = (userMessageId: string): ChatSendMessageRequest => ({
      ...queuedRequest(BOT, userMessageId),
      executionHarness: 'codex',
    });
    let settled: (string | undefined)[] = [];
    let settle: () => Promise<void> = () => Promise.resolve();
    beforeEach(() => {
      settled = [];
      settle = (): Promise<void> => Promise.resolve();
      mockQueue.harness = createQueueHarness({
        settleCancelledTurn: async (_target, turnUserMessageId) => {
          await settle();
          settled.push(turnUserMessageId);
        },
      });
    });

    it('frees the chat and starts the resume; a failed try sends nothing and the next one works', async () => {
      await inProcess(async (app) => {
        const chat = await limitChat(app, BOT, codexTab());
        await queue().service.submit(codexSend('stale-turn'), 'desktop');
        await queue().flush();
        settle = (): Promise<void> => {
          settle = (): Promise<void> => Promise.resolve();
          return Promise.reject(new Error('The transcript write was lost.'));
        };
        expect(await chat.check('run-1')).toEqual(busyFor(BOT));
        await queue().flush();
        expect(settled).toEqual([]);
        expect(dispatchedIds()).toEqual(['stale-turn']);
        expect(queuedRows()).toEqual([]);
        expect(await chat.kept()).toEqual([chat.entry]);

        const resumed = await chat.check('run-2');
        await queue().flush();
        const [id] = sentIds();
        expect(new Set(sentIds()).size).toBe(1);
        expect(resumed).toEqual({ ...RESUMED, resumeMessageId: id });
        expect(settled).toEqual(['stale-turn']);
        expect(dispatchedIds()).toEqual(['stale-turn', id]);
        expect(
          queue().persisted.flatMap(({ queuedMessageIds }) => queuedMessageIds),
        ).toEqual([]);
        expect(await chat.kept()).toEqual([]);
      });
    });

    it('lets a message sent while the chat is being freed go first', async () => {
      await inProcess(async (app) => {
        const chat = await limitChat(app, BOT, codexTab());
        await queue().service.submit(codexSend('stale-turn'), 'desktop');
        await queue().flush();
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        settle = (): Promise<void> => {
          reached.resolve();
          return release.promise;
        };
        const check = chat.check('run-1');
        await reached.promise;
        await queue().service.submit(codexSend('person-message'), 'desktop');
        release.resolve();
        expect(await check).toEqual(busyFor(BOT));
        await queue().flush();
        expect(dispatchedIds()).toEqual(['stale-turn', 'person-message']);
        expect(queuedRows()).toEqual([]);
        expect(await chat.kept()).toEqual([chat.entry]);
      });
    });

    it('runs a message stranded behind it first, then resumes once', async () => {
      await inProcess(async (app) => {
        const chat = await limitChat(app, BOT, codexTab());
        queue().setProviderTurnActive(BOT, true);
        await queue().service.submit(codexSend('person-message'), 'desktop');
        queue().setProviderTurnActive(BOT, false);
        await queue().flush();
        expect(queue().dispatches).toEqual([]);
        expect(await chat.check('run-1')).toEqual(busyFor(BOT));
        await queue().flush();
        expect(dispatchedIds()).toEqual(['person-message']);
        queue().finishTurn(BOT);
        expect(await chat.check('run-2')).toMatchObject(RESUMED);
        await queue().flush();
        expect(dispatchedIds()).toEqual(['person-message', sentIds()[0]]);
        expect(new Set(sentIds()).size).toBe(1);
        expect(await chat.kept()).toEqual([]);
      });
    });
  });
});

describe('a usage check whose schedule can’t be saved', () => {
  it('sends nothing and waits again when its start could not be confirmed', async () => {
    await inProcess(async (app) => {
      const check = await createCheck(app, await limitChat(app));
      const port = await import('../lib/daemon-automation-store-route');
      const { commitAutomationState: commit, readAutomationState: read } = port;
      let lost = false;
      jest
        .spyOn(port, 'commitAutomationState')
        .mockImplementation(async (input, edit) => {
          const result = await commit(input, edit);
          if (lost || !hasRun(input.recentRuns, check.id, 'running'))
            return result;
          lost = true;
          jest
            .spyOn(port, 'readAutomationState')
            .mockImplementation(read)
            .mockRejectedValueOnce(new Error('Connection closed'));
          throw new Error('Connection closed after rename');
        });
      await runDue(check.service);
      jest.restoreAllMocks();
      expect(lost).toBe(true);
      const activity = await eventually(
        () => check.activity(),
        (found) => found?.enabled === true,
      );
      expect(activity?.enabled).toBe(true);
      expect(await check.runs()).toMatchObject([
        {
          status: 'skipped',
          error:
            'The resume did not start because saving it could not be confirmed. It will try again.',
        },
      ]);
      expect(mockChat.composerSends).toEqual([]);
    });
  });

  it('still waits again after a busy chat when saving that was refused once', async () => {
    await inProcess(async (app) => {
      const check = await createCheck(app, await limitChat(app));
      const port = await import('../lib/daemon-automation-store-route');
      const error = await daemonRestarting();
      const commit = port.commitAutomationState;
      queue().setProviderTurnActive(BOT, true);
      let refused = false;
      jest
        .spyOn(port, 'commitAutomationState')
        .mockImplementation(async (input, edit) => {
          if (refused || !hasRun(input.recentRuns, check.id, 'skipped'))
            return commit(input, edit);
          refused = true;
          throw error;
        });
      await runDue(check.service);
      const activity = await eventually(
        () => check.activity(),
        (found) => refused && found?.enabled === true,
      );
      expect(refused).toBe(true);
      expect(activity?.enabled).toBe(true);
      expect(await check.ended()).toMatchObject([{ status: 'skipped' }]);
      expect(queue().dispatches).toEqual([]);
      queue().setProviderTurnActive(BOT, false);
    });
  });

  it.each([
    ['on its schedule', false],
    ['by Run now', false],
    ['by Run now, with its history unreadable too', true],
  ])(
    'never calls a resume that was sent missing or failed: %s, until the daemon ends the run with the reason',
    async (how, historyRefused) => {
      await inProcess(async (app) => {
        const check = await createCheck(app, await limitChat(app));
        const port = await import('../lib/daemon-automation-store-route');
        const daemon = standIn<typeof AutomationDaemon>(port);
        const error = await daemonRestarting();
        const settle = port.settleAutomationRun;
        const settledAs: string[] = [];
        const message: unknown = expect.stringContaining('restart the app');
        const history = jest.spyOn(port.automationArchive, 'findRun');
        jest
          .spyOn(port, 'settleAutomationRun')
          .mockImplementation(async (params) => {
            settledAs.push(params.run.status);
            if (settledAs.length > 1) return settle(params);
            if (historyRefused) history.mockRejectedValue(error);
            throw error;
          });
        if (how === 'on its schedule') {
          await runDue(check.service);
          await eventually(
            () => Promise.resolve(settledAs.length),
            (count) => count > 0,
          );
          await pause(200);
          expect(await check.runs()).toMatchObject([{ status: 'running' }]);
        } else
          await expect(
            check.service.runNow({ id: check.id }),
          ).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              ...(historyRefused ? {} : { message }),
            },
          });
        expect(settledAs).toEqual(['success']);
        expect(automationWorkPending([check.service])).toEqual([]);
        jest.restoreAllMocks();
        expect(
          await daemon.endRunsNotLive(liveRunsOf(check.service)),
        ).toHaveLength(1);
        const [run] = await check.ended();
        expect(run?.status).toBe('failure');
        expect(run?.error).toContain('stopped tracking this run');
      });
    },
  );

  it('still runs when an unrelated workflow settles while it is being checked', async () => {
    await inProcess(async (app) => {
      const check = await createCheck(app, await limitChat(app));
      const gate = await import('../automations/usage-limit-resume-gate');
      const qualify = gate.qualifyUsageResumeChecks;
      const now = new Date().toISOString();
      check.service['file']?.recentRuns.push({
        id: 'other-run',
        activityId: 'other',
        activityName: 'Other',
        scheduledFor: now,
        startedAt: now,
        manual: true,
        status: 'running',
        result: { pipelineExecutionId: 'other-workflow' },
      });
      const qualified = jest
        .spyOn(gate, 'qualifyUsageResumeChecks')
        .mockImplementationOnce(async (...args) => {
          await check.service.settleWorkflowRun('other-workflow', 'missing');
          return qualify(...args);
        });
      await runDue(check.service);
      await check.service.dispose();
      expect(qualified).toHaveBeenCalledTimes(1);
      expect(await check.runs()).toMatchObject([{ status: 'success' }]);
    });
  });
});

describe('a restart that interrupts a usage check’s run', () => {
  function quitAtUsageRead(before?: () => Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      mockChat.duringUsageRead = async (): Promise<void> => {
        mockChat.duringUsageRead = undefined;
        await before?.();
        resolve();
        await quitDuringRead();
      };
    });
  }
  function quitDuringCheck(
    target: UsageLimitedChatTarget,
    during?: (
      app: App,
      check: UsageCheck,
      entry: UsageLimitedChatEntry,
    ) => Promise<unknown>,
  ): Promise<string> {
    return inProcess(async (app) => {
      const chat = await limitChat(app, target);
      const check = await createCheck(app, chat, target);
      const reading = quitAtUsageRead(() =>
        Promise.resolve(during?.(app, check, chat.entry)),
      );
      await runDue(check.service);
      await reading;
      expect(await check.runs()).toMatchObject([
        { status: 'running', manual: false },
      ]);
      return check.id;
    });
  }
  function relaunch(
    id: string,
    {
      fault,
      quitAgain,
      resumes,
    }: {
      fault?: 'refused' | 'reply lost';
      quitAgain?: boolean;
      resumes?: boolean;
    } = {},
  ): Promise<{
    activity: ScheduledActivity | undefined;
    runs: ScheduledActivityRun[];
    kept: UsageLimitedChatEntry[];
  }> {
    return inProcess(async ({ registry, automations }) => {
      mockQueue.harness = createQueueHarness();
      const check = usageCheck(scheduler(automations), id);
      const reading = quitAgain ? quitAtUsageRead() : undefined;
      if (fault) {
        const port = await import('../lib/daemon-automation-store-route');
        const error = await daemonRestarting();
        const commit = port.commitAutomationState;
        const send = jest
          .spyOn(port, 'commitAutomationState')
          .mockImplementationOnce(async (input, edit) => {
            if (fault === 'reply lost') await commit(input, edit);
            throw error;
          });
        await expect(check.service.start()).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        send.mockRestore();
      }
      await check.service.start();
      try {
        await reading;
        if (fault) await runDue(check.service);
        const runs = resumes ? await check.ended(2) : await check.runs();
        await queue().flush();
        return {
          runs,
          activity: await check.activity(),
          kept: await registry.readUsageLimitedChats(true),
        };
      } finally {
        check.service.stop();
      }
    });
  }
  const interrupted: unknown = expect.objectContaining({
    status: 'failure',
    recovered: true,
  });

  it.each([
    ['an Orchestrator chat', ORCHESTRATOR, undefined],
    ['a Bot chat', BOT, undefined],
    ['a Bot chat, when the first recovery save is refused', BOT, 'refused'],
    ['a Bot chat, when that save’s reply is lost', BOT, 'reply lost'],
  ] as const)(
    'turns the check back on once, and it resumes %s with one prompt',
    async (_label, target, fault) => {
      const id = await quitDuringCheck(target);
      expect(mockChat.composerSends).toEqual([]);
      const { runs, activity, kept } = await relaunch(id, {
        fault,
        resumes: true,
      });
      const failed = runs.find(({ status }) => status === 'failure');
      expect(runs).toHaveLength(2);
      expect(failed).toEqual(interrupted);
      expect(failed?.error).toMatch(/interrupted when .+ restarted/);
      expect(runs).toContainEqual(
        expect.objectContaining({ status: 'success', manual: false }),
      );
      expect(activity).toMatchObject({
        enabled: false,
        usageResumeRestartRearmedRunId: failed?.id,
      });
      const [sent] = mockChat.composerSends;
      expect(sent?.request).toMatchObject({
        ...target,
        resumesInterruptedTurn: true,
        nativeAutomationRunInputId: sent?.request.userMessageId,
      });
      expect(new Set(sentIds()).size).toBe(1);
      expect(queue().dispatches).toMatchObject([{ fromQueue: false }]);
      expect(kept).toEqual([]);
    },
  );

  it.each(['renamed', 'replaced'])(
    'leaves the check off when it or its interruption was %s meanwhile',
    async (change) => {
      let expected: UsageLimitedChatEntry | undefined;
      const id = await quitDuringCheck(BOT, async (app, check, entry) => {
        expected = entry;
        if (change === 'renamed')
          return check.service.update({
            id: check.id,
            name: 'Resume this chat later',
          });
        expected = {
          ...entry,
          detectedAt: entry.detectedAt + 1_000,
          interruptedUserMessageId: 'watcher-newer',
        };
        return app.registry.recordUsageLimitedChat(expected);
      });
      const { runs, activity, kept } = await relaunch(id);
      expect(runs).toEqual([interrupted]);
      expect(activity?.enabled).toBe(false);
      expect(activity?.usageResumeRestartRearmedRunId).toBeUndefined();
      expect(kept).toEqual([expected]);
      expect(mockChat.composerSends).toEqual([]);
    },
  );

  it('leaves the check off after a second restart interrupts the run it turned back on', async () => {
    const id = await quitDuringCheck(BOT);
    const first = await relaunch(id, { quitAgain: true });
    expect(first.runs).toEqual([
      expect.objectContaining({ status: 'running' }),
      interrupted,
    ]);
    const second = await relaunch(id);
    expect(second.runs).toEqual([interrupted, interrupted]);
    expect(second.activity).toMatchObject({
      enabled: false,
      usageResumeRestartRearmedRunId: second.runs[1]?.id,
    });
    expect(mockChat.composerSends).toEqual([]);
  });
});

const PRESSED: UsageLimitResumeInterruption = {
  provider: 'claude',
  accountEmail: ACCOUNT,
  detectedAt: 1_000,
  userMessageId: WATCHER_TURN,
};
const NOTICE: UsageLimitNoticeIdentity = {
  provider: 'claude',
  interruptedTurnId: WATCHER_TURN,
};
const WORKTREE_CHAT: UsageLimitedChatTarget = {
  projectId: 'workspace-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

async function inDom(
  run: (container: HTMLElement) => Promise<void>,
): Promise<void> {
  const { JSDOM } = await import('jsdom');
  const { window } = new JSDOM('<!doctype html><div id="root"></div>');
  const container = window.document.getElementById('root');
  if (!container) throw new Error('No root.');
  const globals: Record<string, unknown> = {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(globals).map((key): [string, unknown] => [
    key,
    Reflect.get(globalThis, key),
  ]);
  Object.assign(globalThis, globals);
  try {
    await run(container);
  } finally {
    for (const [key, value] of saved) Reflect.set(globalThis, key, value);
    window.close();
  }
}

type NoticeStep =
  | ['limit' | 'save', turn: string | undefined, detectedAt?: number]
  | ['start', turn: string]
  | ['dismiss' | 'restore'];
interface NoticeWindow {
  play(steps: readonly NoticeStep[]): Promise<void>;
  visible(): string | null | undefined;
  saved(): string | null | undefined;
  resume(
    resumedCount: number,
    meanwhile: readonly NoticeStep[],
  ): ReturnType<typeof PlanModule.sendUsageLimitResume>;
}
async function openWindow(
  container: HTMLElement,
  target: UsageLimitedChatTarget = BOT,
): Promise<NoticeWindow> {
  let opened: NoticeWindow | undefined;
  await jest.isolateModulesAsync(async () => {
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { create } = await import('zustand');
    const ref = await import('../../renderer/src/stores/chat/store-ref');
    const banner =
      await import('../../renderer/src/stores/aiCreditsBannerStore');
    const tabs = await import('../../renderer/src/stores/chat/tab-utils');
    const plan = await import('../../renderer/src/lib/usageLimitResumePlan');
    const { useRestoredUsageLimitNotice } =
      await import('../../renderer/src/components/chat/useRestoredUsageLimitNotice');
    type Saved = NonNullable<PersistedChatTab['llmProviderUsageLimitBanner']>;
    const key = `${target.projectId}/${target.worktreeId}`;
    const chatsWith = (
      llmProviderUsageLimitBanner?: Saved,
    ): Record<
      string,
      { tabs: { id: string; llmProviderUsageLimitBanner?: Saved }[] }
    > => ({
      [key]: { tabs: [{ id: target.chatId, llmProviderUsageLimitBanner }] },
    });
    const chats = create(() => ({
      worktreeChats: chatsWith(),
      chatStateSync: {},
    }));
    const api = standIn<Parameters<typeof ref.registerChatStoreApi>[0]>(chats);
    ref.registerChatStoreApi(api);
    const store = banner.useAiCreditsBannerStore;
    const shown = (): BannerStoreModule.UsageLimitBannerInfo | undefined =>
      store.getState().usageLimitByChat[banner.chatBannerKey(target)];
    const savedBanner = (): Saved | undefined =>
      chats.getState().worktreeChats[key]?.tabs[0]?.llmProviderUsageLimitBanner;
    const step = ([kind, turn, detectedAt]: NoticeStep): void => {
      const limit = {
        provider: 'claude' as const,
        resetsAt: 5_000,
        ...(turn !== undefined && { interruptedTurnId: turn }),
        ...(detectedAt !== undefined && { detectedAt }),
      };
      if (kind === 'limit') store.getState().setUsageLimit(target, limit);
      else if (kind === 'save')
        chats.setState({
          worktreeChats: chatsWith({
            message: 'Usage limit reached',
            detectedAt: 1,
            dismissKey: `saved:${turn ?? ''}`,
            ...limit,
          }),
        });
      else if (kind === 'start')
        tabs.clearUsageLimitBannerForDispatchedUserMessage(
          target.projectId,
          target.worktreeId,
          target.chatId,
          api.setState,
          { kind: 'turn_started', turnId: turn },
        );
      else if (kind === 'dismiss')
        store.getState().dismissUsageLimit(target, shown()?.dismissKey ?? '');
      else {
        const Restore = (): null => {
          useRestoredUsageLimitNotice(
            target,
            { llmProviderUsageLimitBanner: savedBanner() },
            false,
          );
          return null;
        };
        const root = createRoot(container);
        act(() => {
          root.render(createElement(Restore));
        });
        act(() => {
          root.unmount();
        });
      }
    };
    const play = (steps: readonly NoticeStep[]): Promise<void> => {
      steps.forEach(step);
      return Promise.resolve();
    };
    opened = {
      play,
      visible: (): string | null | undefined => {
        const shown = banner.selectVisibleUsageLimitBanner(
          store.getState(),
          target,
        );
        return shown ? (shown.interruptedTurnId ?? null) : undefined;
      },
      saved: (): string | null | undefined => {
        const saved = savedBanner();
        return saved ? (saved.interruptedTurnId ?? null) : undefined;
      },
      resume: (
        resumedCount,
        meanwhile,
      ): Promise<PlanModule.UsageLimitResumeSent> => {
        const pressed = shown();
        return plan.sendUsageLimitResume({
          target,
          interruption: PRESSED,
          resume: async (request) => {
            expect(request).toEqual({
              targets: [target],
              requireClearUsageFor: PRESSED,
            });
            await play(meanwhile);
            return { resumedCount };
          },
          clearPressedNotice: () => {
            tabs.clearResumedChatUsageLimitBanner(target, pressed);
          },
          stillCurrent: () => plan.isSameUsageLimitNotice(shown(), pressed),
        });
      },
    };
  });
  if (!opened) throw new Error('The window did not open.');
  return opened;
}

describe('the usage-limit notice', () => {
  const A: NoticeStep = ['limit', 'a', 1_000];
  const B: NoticeStep = ['limit', 'b', 2_000];
  const rows: [
    string,
    NoticeStep[],
    { visible?: string; saved?: string } | undefined,
  ][] = [
    ['ends when a later turn starts', [A, ['start', 'b']], {}],
    [
      'ends when it names no turn',
      [
        ['limit', undefined],
        ['start', 'b'],
      ],
      {},
    ],
    [
      'stays when the started turn hit that limit itself, before its start is seen',
      [A, B, ['start', 'b']],
      { visible: 'b' },
    ],
    [
      'comes back when the started turn hits a limit too',
      [A, ['start', 'b'], B],
      { visible: 'b' },
    ],
    [
      'keeps naming its turn through a repeat that names none',
      [A, ['limit', undefined]],
      { visible: 'a' },
    ],
    [
      'shows a new turn’s limit after an earlier one was dismissed',
      [A, ['dismiss'], B],
      { visible: 'b' },
    ],
    ['stays dismissed when its limit repeats', [A, ['dismiss'], A], {}],
    [
      'stays dismissed when the repeat names no turn',
      [A, ['dismiss'], ['limit', undefined]],
      {},
    ],
    [
      'is restored from the saved chat',
      [['save', 'b', 2_000], ['restore']],
      { visible: 'b', saved: 'b' },
    ],
    [
      'gives way to a newer one saved by another window',
      [A, ['dismiss'], ['save', 'b', 2_000], ['restore']],
      { visible: 'b', saved: 'b' },
    ],
    [
      'gives way to a saved one when their order is unknown',
      [['limit', 'a'], ['save', 'b', 2_000], ['restore']],
      { visible: 'b', saved: 'b' },
    ],
    [
      'outlasts an older saved one',
      [B, ['save', 'a', 1_000], A, ['restore']],
      { visible: 'b', saved: 'a' },
    ],
    [
      'stays dismissed when the saved one names the same turn',
      [A, ['dismiss'], ['save', 'a', 1_000], ['restore']],
      { saved: 'a' },
    ],
    [
      'stays restored and saved when its own turn’s start arrives late',
      [['save', 'a'], ['restore'], ['start', 'a']],
      { visible: 'a', saved: 'a' },
    ],
    [
      'clears a restored limit that names no turn',
      [['save', undefined], ['restore'], ['start', 'b']],
      {},
    ],
    [
      'is also removed from the saved chat when a later turn starts',
      [['save', 'a'], ['restore'], ['start', 'b']],
      {},
    ],
    [
      'is removed from the saved chat even in a window that never showed it',
      [
        ['save', 'a'],
        ['start', 'b'],
      ],
      {},
    ],
  ];
  it.each(rows)('%s', async (_label, steps, expected) => {
    await inDom(async (container) => {
      const win = await openWindow(container);
      await win.play(steps);
      expect({ visible: win.visible(), saved: win.saved() }).toEqual({
        visible: undefined,
        saved: undefined,
        ...expected,
      });
    });
  });

  it.each([
    ['clears once the resume is accepted', BOT, 1, false, 'accepted'],
    [
      'keeps a newer limit when an earlier resume is accepted',
      BOT,
      1,
      true,
      'accepted',
    ],
    [
      'stays when the resume is refused, and says to send a message',
      BOT,
      0,
      false,
      {
        kind: 'status',
        text: 'Your limit has reset. Send a message to continue.',
      },
    ],
    [
      'says nothing about a refusal once a newer limit replaced it',
      BOT,
      0,
      true,
      'stale',
    ],
    [
      'stays when a worktree chat’s resume is refused, and says so',
      WORKTREE_CHAT,
      0,
      false,
      {
        kind: 'error',
        text: "Couldn't resume this chat. Switch provider to keep going.",
      },
    ],
  ] as const)('%s', async (_label, target, resumedCount, newer, outcome) => {
    await inDom(async (container) => {
      const win = await openWindow(container, target);
      await win.play([['limit', WATCHER_TURN]]);
      expect(
        await win.resume(resumedCount, newer ? [['limit', 'newer']] : []),
      ).toEqual(
        typeof outcome === 'string'
          ? { kind: outcome }
          : { kind: 'refused', reply: outcome },
      );
      expect(win.visible()).toBe(
        newer ? 'newer' : resumedCount ? undefined : WATCHER_TURN,
      );
    });
  });

  it.each([
    [ORCHESTRATOR, 'claude', 'canopy', '', 'resume queues'],
    [ORCHESTRATOR, 'claude', 'auto', '', 'resume needsSend'],
    [ORCHESTRATOR, 'claude', 'claude-code', '', 'needsSend sendToContinue'],
    [BOT, 'claude', 'claude-code', '', 'needsSend sendToContinue'],
    [BOT, 'claude', 'claude-code', 'read-only', 'needsSend'],
    [BOT, 'codex', 'canopy', '', 'resume queues'],
    [BOT, 'claude', 'canopy', 'no automations', 'sendToContinue'],
    [WORKTREE_CHAT, 'claude', 'claude-code', '', ''],
    [WORKTREE_CHAT, 'claude', 'canopy', '', 'resume'],
    [LEGACY_ORCHESTRATOR, 'claude', 'canopy', '', ''],
  ] as const)(
    'offers what the chat can do: %j on %s in the %s interface %s: %s',
    async (target, providerType, interfaceMode, limit, offered) => {
      const { resolveComposerWorkflowGates } =
        await import('../../renderer/src/components/chat/composer-workflow-gates');
      const { scheduledSends } = resolveComposerWorkflowGates({
        providerType,
        interfaceMode,
        projectId: target.projectId,
        capabilities: standIn<CanopyCapabilities>({
          automations: limit !== 'no automations',
        }),
      });
      const offer = usageLimitNoticeResume({
        target,
        terminalBacked: interfaceMode !== 'canopy',
        scheduledSends,
        readOnly: limit === 'read-only',
      });
      const has = (word: string): boolean => offered.split(' ').includes(word);
      expect(offer).toEqual({
        resume: has('resume'),
        needsSend: has('needsSend'),
        sendToContinue: has('sendToContinue'),
      });
      expect(usageLimitResumeQueuesBehindTurn(target, offer)).toBe(
        has('queues'),
      );
    },
  );

  it('tells a chat without Resume to send a message, after the reset when it is known', async () => {
    const { USAGE_LIMIT_RESUME_COPY } =
      await import('@canopy/ui-shared/components');
    const { formatUsageLimitTimeLabel } =
      await import('../../renderer/src/lib/usage-limit-time-label');
    const label = formatUsageLimitTimeLabel(RESETS_AT);
    expect(label).toBeTruthy();
    expect(USAGE_LIMIT_RESUME_COPY.noResumeGuidance(label)).toBe(
      `Your limit resets at ${label ?? ''}. Send a message after that to continue.`,
    );
    expect(
      USAGE_LIMIT_RESUME_COPY.noResumeGuidance(
        formatUsageLimitTimeLabel(undefined),
      ),
    ).toBe('Send a message after your limit resets to continue.');
  });
});

describe('a click on Resume whose usage read just finished', () => {
  const newer = {
    ...PRESSED,
    detectedAt: 2_000,
    userMessageId: 'user-turn-2',
  };
  it.each([
    ['idle, same limit', PRESSED, PRESSED, false, false, 'current'],
    ['idle, limit gone', PRESSED, undefined, false, false, 'stale'],
    ['idle, limit gone, queues', PRESSED, undefined, false, true, 'stale'],
    ['idle, newer limit', PRESSED, newer, false, false, 'stale'],
    [
      'idle, another account',
      PRESSED,
      { ...PRESSED, accountEmail: 'other@example.test' },
      false,
      false,
      'stale',
    ],
    ['running, record hidden', PRESSED, undefined, true, false, 'busy'],
    ['running, hidden, queues', PRESSED, undefined, true, true, 'current'],
    ['running, newer limit, queues', PRESSED, newer, true, true, 'stale'],
    ['nothing shown, running', undefined, undefined, true, true, 'busy'],
    ['nothing shown, idle', undefined, undefined, false, false, 'current'],
    ['nothing shown, now limited', undefined, PRESSED, false, false, 'stale'],
    ['newer limit under an old notice', newer, newer, false, true, 'stale'],
    ['newer one hidden by its turn', newer, undefined, true, true, 'stale'],
  ] as const)(
    'goes on only for the interruption it showed: %s',
    (_label, shown, read, running, queues, reply) => {
      expect(
        usageLimitResumeReadReply(shown, read, running, queues, NOTICE),
      ).toBe(reply);
    },
  );

  const keep = {
    queuesBehindTurn: true,
    turnIdle: false,
    chatKey: 'bot/chat',
    provider: 'claude',
    notice: NOTICE,
    lastRead: { chatKey: 'bot/chat', provider: 'claude', notice: NOTICE },
  };
  it.each([
    ['the same notice during a turn', {}, true],
    ['an idle chat', { turnIdle: true }, false],
    ['a worktree chat', { queuesBehindTurn: false }, false],
    ['a first read', { lastRead: null }, false],
    [
      'a newer interruption',
      { notice: { ...NOTICE, interruptedTurnId: 'user-turn-2' } },
      false,
    ],
    ['an ended notice', { notice: undefined }, false],
    ['another chat', { chatKey: 'bot/other' }, false],
    ['another provider', { provider: 'codex' }, false],
  ])('keeps the interruption shown for %s: %j → %s', (_label, change, kept) => {
    expect(keepsShownUsageLimitInterruption({ ...keep, ...change })).toBe(kept);
  });

  const composer = {};
  const offerIn = (terminalBacked: boolean): UsageLimitNoticeOffer =>
    usageLimitNoticeResume({
      target: BOT,
      terminalBacked,
      scheduledSends: true,
      readOnly: false,
    });
  const clicked: UsageLimitClickDecision = {
    notice: NOTICE,
    offer: offerIn(true),
    mount: composer,
  };
  const ended = { notice: undefined, offer: null, mount: composer };
  const decisions: [
    string,
    boolean,
    Partial<UsageLimitClickDecision>,
    UsageLimitClickDecision?,
  ][] = [
    ['nothing changed', true, {}],
    ['the interface changed', false, { offer: offerIn(false) }],
    [
      'the provider changed',
      false,
      { notice: { ...NOTICE, provider: 'codex' } },
    ],
    [
      'scheduled sends were turned off',
      false,
      { offer: { resume: false, needsSend: true, sendToContinue: true } },
    ],
    [
      'guidance was added',
      false,
      { offer: { ...offerIn(true), sendToContinue: true } },
    ],
    ['the composer closed', false, { mount: null }],
    ['another composer shows the notice', false, { mount: {} }],
    ['the notice ended', false, ended],
    ['there was no notice', false, ended, ended],
  ];
  it.each(decisions)(
    'acts only in the composer and on the offer it was made on: %s → %s',
    (_label, acts, change, pressed = clicked) => {
      expect(
        isSameUsageLimitClickDecision({ ...clicked, ...change }, pressed),
      ).toBe(acts);
    },
  );

  it('does nothing in a composer that was removed in the same update', async () => {
    await inDom(async (container) => {
      const { act, createElement, useLayoutEffect } = await import('react');
      const { createRoot } = await import('react-dom/client');
      let mount: RefObject<object | null> | undefined;
      const acted: boolean[] = [];
      const click = (): boolean =>
        isSameUsageLimitClickDecision(
          { ...clicked, mount: mount?.current ?? null },
          { ...clicked, mount: pressedMount },
        );
      let pressedMount: object | null = null;
      const Composer = (): ReactNode => {
        mount = useUsageLimitClickMount();
        return null;
      };
      const Read = ({ open }: { open: boolean }): ReactNode => {
        useLayoutEffect(() => {
          if (!open) acted.push(click());
        }, [open]);
        return null;
      };
      const root = createRoot(container);
      const show = (open: boolean): void => {
        act(() => {
          root.render(
            createElement('div', null, [
              open ? createElement(Composer, { key: 'composer' }) : null,
              createElement(Read, { key: 'read', open }),
            ]),
          );
        });
      };
      show(true);
      pressedMount = mount?.current ?? null;
      expect(click()).toBe(true);
      show(false);
      expect(acted).toEqual([false]);
      act(() => {
        root.unmount();
      });
    });
  });
});

describe('what a click on Resume says and schedules', () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  const runAt = '2026-12-01T12:00:00.000Z';
  const later = now + 60 * 60_000;
  const passed = now - 60_000;
  const unconfirmed = { kind: 'reset_unconfirmed' };
  const ahead = { kind: 'reset_ahead', resetAt: later };
  const atRead = { kind: 'reset_ahead', resetAt: Date.parse(runAt) };
  const explain: UsageLimitResumePlan = { kind: 'explain' };
  const check = { kind: 'check', runAt } as const;
  const schedule = { kind: 'schedule', runAt } as const;
  const resume: UsageLimitResumePlan = { kind: 'resume' };

  const replies: [UsageLimitResumePlan, number | undefined, object][] = [
    [explain, undefined, unconfirmed],
    [explain, later, ahead],
    [explain, passed, unconfirmed],
    [check, undefined, unconfirmed],
    [check, later, ahead],
    [check, passed, unconfirmed],
    [schedule, passed, atRead],
    [{ ...schedule, runAt: new Date(now).toISOString() }, later, unconfirmed],
    [resume, later, { kind: 'reset_passed' }],
  ];
  it.each(replies)(
    'names a reset only when it is known and ahead: %j with the notice’s reset at %s',
    (plan, bannerResetAt, reply) => {
      const replyIn = (
        target: UsageLimitedChatTarget,
        needsSend?: boolean,
      ): unknown =>
        usageLimitResumeClickReply(target, plan, bannerResetAt, now, needsSend);
      for (const target of [ORCHESTRATOR, BOT]) {
        expect(replyIn(target, true)).toEqual(reply);
        expect(replyIn(target)).toEqual(
          plan.kind === 'explain' ? reply : undefined,
        );
      }
      for (const needsSend of [true, false])
        expect(replyIn(WORKTREE_CHAT, needsSend)).toEqual(
          plan.kind === 'explain' ? { kind: 'unreadable' } : undefined,
        );
    },
  );

  it('checks again when usage couldn’t be read, and explains when the account is unknown', () => {
    const planned = (
      interruption: UsageLimitResumeInterruption | undefined,
    ): string =>
      planUsageLimitResume({
        interruption,
        usage: undefined,
        refreshFailed: true,
        bannerResetAt: passed,
        now,
      }).kind;
    const interruption = { ...PRESSED, detectedAt: passed };
    expect(planned(interruption)).toBe('check');
    expect(planned({ ...interruption, accountEmail: '' })).toBe('explain');
    expect(planned(undefined)).toBe('explain');
  });

  it('resumes a worktree chat at a known reset, and any other chat only once usage reads clear', () => {
    const request = (
      target: UsageLimitedChatTarget,
      plan: typeof check | typeof schedule,
    ): AutomationCreateRequest =>
      usageLimitResumeScheduleRequest({
        target,
        plan,
        interruption: PRESSED,
        providerName: 'Claude',
        prompt: computeUsageLimitResumePrompt([]),
        displayFields: {},
      });
    const timed = request(WORKTREE_CHAT, schedule);
    expect(timed).toMatchObject({
      name: 'Resume chat after Claude usage reset',
      schedule: { kind: 'one_time', runAt, timezone: 'local' },
    });
    expect(timed.action).not.toHaveProperty('resumeWhen');
    expect(timed.action).not.toHaveProperty('usageResumeInterruption');
    for (const gated of [
      request(WORKTREE_CHAT, check),
      request(BOT, schedule),
      request(ORCHESTRATOR, schedule),
    ])
      expect(gated).toMatchObject({
        name: 'Resume chat when Claude is back',
        action: {
          resumeWhen: 'provider_usage_clear',
          usageResumeInterruption: PRESSED,
        },
      });
  });
});

it('offers and sends no Resume for the read-only legacy Orchestrator chat', async () => {
  await inProcess(async (app) => {
    mockChat.tab = chatTab(LEGACY_ORCHESTRATOR.chatId);
    const entry = limitedEntry(LEGACY_ORCHESTRATOR);
    await app.registry.recordUsageLimitedChat(entry);
    expect(
      await app.resume.handleListUsageLimitedIdleChats({
        provider: 'claude',
        includeUsageResumeInterruption: true,
        target: LEGACY_ORCHESTRATOR,
      }),
    ).toEqual([]);
    expect(
      await app.resume.handleResumeUsageLimitedChats(
        {
          targets: [LEGACY_ORCHESTRATOR],
          requireClearUsageFor: { ...PRESSED, detectedAt: entry.detectedAt },
        },
        () => null,
      ),
    ).toEqual(refusedFor(LEGACY_ORCHESTRATOR));
    expect(mockChat.sent).toEqual([]);
    expect(mockChat.composerSends).toEqual([]);
  });
});

it('refuses to read a chat by a malformed target, or with a resume preview', async () => {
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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOCK_T0 = Date.parse('2026-12-08T12:00:00.000Z');
type LatchModule = typeof LatchModuleNamespace;
type LockModule = typeof LockModuleNamespace;
type UsageLock = InstanceType<LockModule['ProviderUsageLock']>;

function useLockTimers(): void {
  jest.useFakeTimers({
    now: LOCK_T0,
    doNotFake: ['nextTick', 'setImmediate'],
  });
}
function markLimited(
  latch: LatchModule,
  provider: 'claude' | 'codex',
  resetsAt?: number,
  readStartedAt?: number,
): Promise<void> {
  return latch.markProviderQuotaReached(
    provider,
    resetsAt,
    latch.startQuotaObservation(readStartedAt),
  );
}

const savedLimit = (detectedAt: number): PipelineStatusReason => ({
  id: 'reason-usage-clock',
  kind: 'provider_usage_limit',
  code: 'usage_limit_exceeded',
  provider: 'claude',
  account_scope: 'native',
  detected_at: new Date(detectedAt).toISOString(),
  resets_at: new Date(LOCK_T0 + 5 * HOUR).toISOString(),
  source: { job_id: 'job', step_id: 'step', attempt: 1, iteration: 0 },
});

describe('which usage reads can set or release a limit', () => {
  const [BEFORE, BARRIER, AFTER, LATER] = [1_000, 2_000, 2_500, 3_000].map(
    (ms) => LOCK_T0 + ms,
  );
  async function load(record: object): Promise<{
    latch: LatchModule;
    pipelineLatch: typeof PipelineQuotaLatchModuleNamespace;
  }> {
    await writeFile(
      join(root, 'preferences.json'),
      JSON.stringify({
        version: 1,
        preferences: {
          nativeProviderAccounts: {
            claude: { accountKey: 'acct-1@example.test', ...record },
          },
        },
      }),
    );
    const latch = await import('../agents/ai-credits-quota-state');
    const accounts = await import('../agents/native-account-change');
    const pipelineLatch = await import('../pipelines/pipeline-quota-latch');
    await usageAuthority.restartUsageAuthority(latch);
    accounts.startNativeAccountChangeTracking({
      subscribe: () => (): undefined => undefined,
      clearRoutingCaches: () => undefined,
    });
    await accounts.nativeAccountChangeTestSeams.whenIdle();
    return { latch, pipelineLatch };
  }

  beforeEach(useLockTimers);
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(['newest limit', 'recovery', 'recovery saved before a restart'])(
    'ignores a read that began before the %s, or in the same millisecond',
    async (barrier) => {
      await jest.isolateModulesAsync(async () => {
        const { latch } = await load(
          barrier === 'recovery saved before a restart'
            ? { subscriptionRestoredAt: BARRIER }
            : {},
        );
        const limited = (): boolean => latch.isProviderQuotaReached('claude');
        const release = (startedAt: number): Promise<boolean> =>
          latch.reconcileProviderQuotaReached(
            'claude',
            latch.startQuotaObservation(startedAt),
          );
        await markLimited(latch, 'claude');
        jest.setSystemTime(BARRIER);
        if (barrier === 'newest limit')
          await markLimited(latch, 'claude', AFTER);
        if (barrier === 'recovery') expect(await release(BARRIER)).toBe(true);
        jest.setSystemTime(LATER);
        limited();
        const barsRelease = barrier === 'newest limit';
        for (const startedAt of [BEFORE, BARRIER]) {
          expect(await release(startedAt)).toBe(!barsRelease);
          await latch.clearProviderQuotaReached('claude');
          await markLimited(latch, 'claude', undefined, startedAt);
          expect(limited()).toBe(barsRelease);
          await latch.clearProviderQuotaReached('claude');
        }
        await markLimited(latch, 'claude', undefined, AFTER);
        expect(limited()).toBe(true);
        expect(await release(AFTER + 1)).toBe(true);
        expect(limited()).toBe(false);
      });
    },
  );

  it('counts a limit only for the login it was hit on, not one in a project’s own Claude folder', async () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    jest.setSystemTime(LATER);
    try {
      await jest.isolateModulesAsync(async () => {
        const { latch, pipelineLatch } = await load({
          changedAt: LOCK_T0,
          subscriptionRestoredAt: BEFORE,
        });
        const paths = await import('../pipelines/config-paths');
        const login = await import('../agents/claude-limit-login');
        const environment = jest.spyOn(paths, 'getEnhancedEnv');
        const limited = async (
          folder: Record<string, string>,
        ): Promise<boolean> => {
          environment.mockReturnValue(folder);
          pipelineLatch.latchNativeQuotaFromPipelineReasons(
            [savedLimit(AFTER)],
            'project-1',
          );
          await latch.whenQuotaSettled();
          return latch.isProviderQuotaReached('claude');
        };
        const own = { CLAUDE_CONFIG_DIR: '/work/claude' };
        expect(await limited(own)).toBe(false);
        await login.markLimitReachedIn(
          'project-1',
          'agent',
          'claude',
          LOCK_T0 + 5 * HOUR,
          latch.startQuotaObservation(AFTER),
        );
        expect(latch.isProviderQuotaReached('claude')).toBe(false);
        const ofAnother = (provider: 'claude' | 'codex'): boolean =>
          login.limitIsOfAnotherLogin(provider, 'project-1');
        expect([ofAnother('claude'), ofAnother('codex')]).toEqual([
          true,
          false,
        ]);
        process.env.CLAUDE_CONFIG_DIR = '/work/claude/';
        expect(ofAnother('claude')).toBe(false);
        delete process.env.CLAUDE_CONFIG_DIR;
        expect(await limited({})).toBe(true);
      });
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });

  it('keeps the limit when its release can’t reach the background service', async () => {
    await jest.isolateModulesAsync(async () => {
      const { latch } = await load({});
      await markLimited(latch, 'claude');
      jest
        .spyOn(
          jest.requireMock<typeof UsageLockRoute>(
            '../agents/daemon-usage-lock-route',
          ),
          'applyUsageLock',
        )
        .mockRejectedValueOnce(new Error('offline'));
      await expect(latch.clearProviderQuotaReached('claude')).rejects.toThrow(
        'offline',
      );
      expect(latch.isProviderQuotaReached('claude')).toBe(true);
      await latch.clearProviderQuotaReached('claude');
      expect(latch.usageSnapshot('claude')?.held).toBeUndefined();
    });
  });

  it('restores the limit a paused workflow saved, at startup and on Resume', async () => {
    jest.setSystemTime(LATER);
    await jest.isolateModulesAsync(async () => {
      const { latch, pipelineLatch } = await load({
        changedAt: LOCK_T0,
        subscriptionRestoredAt: BEFORE,
      });
      const reason = savedLimit(AFTER);
      expect(latch.isProviderQuotaReached('claude')).toBe(false);
      pipelineLatch.latchNativeQuotaFromPipelineReasons([reason]);
      await latch.whenQuotaSettled();
      expect(latch.isProviderQuotaReached('claude')).toBe(true);
      expect(
        await latch.reconcileProviderQuotaReached(
          'claude',
          latch.startQuotaObservation(BARRIER),
        ),
      ).toBe(false);
      await latch.clearProviderQuotaReached('claude');
      await pipelineLatch.latchNativeQuotaFromResumedReasons(
        [reason],
        [reason.id],
      );
      expect(latch.isProviderQuotaReached('claude')).toBe(true);
    });
  });
});

describe('the app-wide usage-limit lock', () => {
  type Provider = 'claude' | 'codex';
  type Overrides = NonNullable<
    Parameters<LockModule['createProviderUsageLock']>[0]
  >;
  type Reply = { kind: UsageLockProbeResult['kind']; resetsAt?: number };
  let locks: LockModule;
  let latch: LatchModule;
  let gate: typeof GateModule;
  let started: UsageLock[] = [];
  let reads: [Provider, number][] = [];
  let released: [Provider, number, boolean][] = [];
  let replies: Reply[] = [];
  let holding = false;
  let inFlight: ((reply: Reply) => void)[] = [];

  function answer(
    { kind, resetsAt }: Reply,
    observed: LatchModuleNamespace.QuotaObservation,
  ): UsageLockProbeResult {
    if (kind === 'unknown') return { kind };
    return kind === 'limited'
      ? { kind, observed, ...(resetsAt !== undefined && { resetsAt }) }
      : { kind, observed };
  }
  async function startLock(overrides: Overrides = {}): Promise<UsageLock> {
    const lock = locks.createProviderUsageLock({
      random: () => 0,
      log: () => undefined,
      allowsAutomaticRead: () => true,
      probe: (provider, check) => {
        reads.push([provider, check.startedAt - LOCK_T0]);
        if (!holding)
          return Promise.resolve(
            answer(replies.shift() ?? { kind: 'unknown' }, check),
          );
        return new Promise((resolve) => {
          inFlight.push((reply) => resolve(answer(reply, check)));
        });
      },
      currentAccount: () => undefined,
      loadAccounts: () => Promise.resolve({}),
      ...overrides,
    });
    started.push(lock);
    lock.subscribeProviderClear(({ provider, releasedAt, verified }) =>
      released.push([provider, releasedAt - LOCK_T0, verified]),
    );
    await lock.start();
    return lock;
  }
  async function until(ms: number): Promise<void> {
    await jest.advanceTimersByTimeAsync(LOCK_T0 + ms - Date.now());
  }
  async function finishRead(reply: Reply = { kind: 'unknown' }): Promise<void> {
    for (const finish of inFlight.splice(0)) finish(reply);
    await until(Date.now() - LOCK_T0);
  }
  async function stop(lock: UsageLock): Promise<void> {
    await lock.whenSaved();
    lock.stop();
    await usageAuthority.restartUsageAuthority(latch);
  }

  beforeEach(async () => {
    useLockTimers();
    locks = await import('../agents/provider-usage-lock');
    latch = await import('../agents/ai-credits-quota-state');
    gate = jest.requireActual<typeof GateModule>(
      '../automations/usage-limit-resume-gate',
    );
    reads = [];
    released = [];
    replies = [];
    holding = false;
    inFlight = [];
    await usageAuthority.restartUsageAuthority(latch);
  });
  afterEach(async () => {
    for (const lock of started) {
      lock.stop();
      await lock.whenSaved();
    }
    started = [];
    await usageAuthority.restartUsageAuthority(latch);
    jest.useRealTimers();
  });

  it('reads nothing and holds no timer while no provider is limited', async () => {
    await startLock();
    const dispose = locks.startProviderUsageLock();
    await until(HOUR);
    expect(reads).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
    expect(locks.getProviderUsageLockState('claude')).toEqual({
      provider: 'claude',
      locked: false,
      checking: false,
    });
    dispose();
  });

  it('reads every five minutes without a known reset, sharing each read with everyone who asks', async () => {
    const lock = await startLock();
    await markLimited(latch, 'claude');
    await until(MINUTE);
    await lock.readThroughLock('claude');
    await until(5 * MINUTE - 1);
    expect(reads).toEqual([]);
    holding = true;
    await until(5 * MINUTE);
    const readers = [
      lock.readThroughLock('claude'),
      lock.readThroughLock('claude'),
    ];
    let answered = 0;
    for (const reader of readers) void reader.then(() => (answered += 1));
    await until(5 * MINUTE + 1);
    expect(answered).toBe(0);
    expect(reads).toHaveLength(1);
    expect(lock.getState('claude').checking).toBe(true);
    holding = false;
    await finishRead();
    await Promise.all(readers);
    expect(lock.isResultFresh('claude')).toBe(true);
    await until(9 * MINUTE);
    await lock.readThroughLock('claude');
    await until(15 * MINUTE);
    expect(reads).toEqual([
      ['claude', 5 * MINUTE],
      ['claude', 10 * MINUTE],
      ['claude', 15 * MINUTE],
    ]);
    expect(lock.getState('claude')).toMatchObject({
      locked: true,
      nextCheckAt: LOCK_T0 + 20 * MINUTE,
    });
    await markLimited(latch, 'claude');
    expect(lock.isResultFresh('claude')).toBe(false);
  });

  it('reads once just after a known reset, then waits for the later reset it finds', async () => {
    const lock = await startLock();
    await markLimited(latch, 'codex', LOCK_T0 + HOUR);
    replies = [{ kind: 'limited', resetsAt: LOCK_T0 + 3 * HOUR }];
    await until(HOUR + 4_999);
    expect(reads).toEqual([]);
    await until(2 * HOUR);
    expect(reads).toEqual([['codex', HOUR + 5_000]]);
    expect(latch.isProviderQuotaReached('codex')).toBe(true);
    expect(latch.peekProviderQuotaReached('codex')?.resetsAt).toBe(
      LOCK_T0 + 3 * HOUR,
    );
    expect(lock.getState('codex')).toMatchObject({
      resetsAt: LOCK_T0 + 3 * HOUR,
      nextCheckAt: LOCK_T0 + 3 * HOUR + 5_000,
    });
  });

  it('releases once on an account switch, unverified, and once when a read finds allowance, verified', async () => {
    const lock = await startLock({
      probe: async (provider, check) => {
        reads.push([provider, check.startedAt - LOCK_T0]);
        await latch.reconcileProviderQuotaReached(provider, check);
        return { kind: 'available', observed: check };
      },
    });
    await markLimited(latch, 'claude', LOCK_T0 + MINUTE);
    await until(MINUTE + 1);
    expect(latch.isProviderQuotaReached('claude')).toBe(false);
    expect(lock.getState('claude').locked).toBe(true);
    await latch.clearProviderQuotaReached('claude');
    await latch.clearProviderQuotaReached('claude');
    expect(lock.getState('claude').locked).toBe(false);
    await until(10 * MINUTE);
    expect(reads).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);

    await markLimited(latch, 'claude');
    await until(15 * MINUTE);
    expect(reads).toHaveLength(1);
    expect(released).toEqual([
      ['claude', MINUTE + 1, false],
      ['claude', 15 * MINUTE, true],
    ]);
    expect(lock.getState('claude').locked).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps its schedule across a restart, and reads once when that time passed while closed', async () => {
    await markLimitedBeforeRestart();
    await until(3 * MINUTE);
    const lock = await startLock();
    expect(latch.isProviderQuotaReached('claude')).toBe(true);
    expect(lock.getState('claude')).toMatchObject({
      locked: true,
      nextCheckAt: LOCK_T0 + 5 * MINUTE,
    });
    await until(5 * MINUTE - 1);
    expect(reads).toEqual([]);
    await until(5 * MINUTE);
    expect(reads).toHaveLength(1);
    await stop(lock);
    await until(35 * MINUTE);
    await startLock();
    await until(35 * MINUTE + 4_999);
    expect(reads).toHaveLength(1);
    await until(35 * MINUTE + 5_000);
    expect(reads).toEqual([
      ['claude', 5 * MINUTE],
      ['claude', 35 * MINUTE + 5_000],
    ]);
  });
  async function markLimitedBeforeRestart(): Promise<void> {
    const lock = await startLock();
    await markLimited(latch, 'claude');
    await stop(lock);
  }

  it('never reads when automatic reads aren’t allowed: it releases unverified at the reset, or after five minutes', async () => {
    const lock = await startLock({ allowsAutomaticRead: () => false });
    await markLimited(latch, 'claude', LOCK_T0 + HOUR);
    await until(HOUR + 5_000);
    await markLimited(latch, 'codex');
    await until(HOUR + 15_000);
    await lock.readThroughLock('codex');
    expect(lock.getState('codex').locked).toBe(true);
    await until(HOUR + 5_000 + 5 * MINUTE);
    expect(released).toEqual([
      ['claude', HOUR + 5_000, false],
      ['codex', HOUR + 5_000 + 5 * MINUTE, false],
    ]);
    expect(latch.isProviderQuotaReached('codex')).toBe(false);
    expect(reads).toEqual([]);
  });

  it('doesn’t release before the reset on a read that shows allowance but proves no recovery', async () => {
    const resetsAt = LOCK_T0 + 10 * MINUTE;
    const lock = await startLock({
      load: () =>
        Promise.resolve({
          claude: {
            reachedAt: LOCK_T0 - MINUTE,
            resetsAt,
            nextCheckAt: LOCK_T0 + MINUTE,
          },
        }),
    });
    replies = [{ kind: 'available' }, { kind: 'available' }];
    await until(MINUTE);
    expect(reads).toHaveLength(1);
    expect(released).toEqual([]);
    expect(lock.getState('claude')).toMatchObject({
      locked: true,
      nextCheckAt: resetsAt + 5_000,
    });
    await until(10 * MINUTE + 5_000);
    expect(reads).toHaveLength(2);
    expect(released).toEqual([['claude', 10 * MINUTE + 5_000, false]]);
  });

  it('lets a read from before a newer limit neither release it nor bring its next read forward', async () => {
    const lock = await startLock();
    holding = true;
    await markLimited(latch, 'codex');
    await until(5 * MINUTE + 1_000);
    expect(reads).toHaveLength(1);
    const reset = 5 * MINUTE + 11_000;
    await markLimited(latch, 'codex', LOCK_T0 + reset);
    const reader = lock.readThroughLock('codex');
    await until(reset + 2_000);
    await finishRead({ kind: 'unverifiable' });
    await reader;
    expect(reads).toHaveLength(1);
    expect(released).toEqual([]);
    expect(lock.getState('codex').locked).toBe(true);
    await until(reset + 5_000);
    expect(reads).toHaveLength(2);
    await finishRead({ kind: 'unverifiable' });
    expect(released).toEqual([['codex', reset + 5_000, false]]);
  });

  type Known = {
    accountKey: string;
    changedAt?: number;
    subscriptionRestoredAt?: number;
  };
  const restores: [string, boolean, Partial<Known>, string?][] = [
    ['the same account', true, {}],
    ['another account', false, { accountKey: 'acct-2' }],
    ['an account switched to while starting', false, {}, 'switch'],
    ['before a recorded account change', false, { changedAt: -30_000 }],
    ['before a recorded recovery', false, { subscriptionRestoredAt: -30_000 }],
    ['before a recovery seen while starting', false, {}, 'recover'],
  ];
  it.each(restores)(
    'restores a saved limit only while it still holds: %s → %s',
    async (_label, restored, known, during = '') => {
      let account: string | undefined;
      const saves: Parameters<NonNullable<Overrides['save']>>[0][] = [];
      const loading = Promise.withResolvers<Record<string, unknown>>();
      const at = (ms: number | undefined): number | undefined =>
        ms === undefined ? undefined : LOCK_T0 + ms;
      const { changedAt, subscriptionRestoredAt } = known;
      const starting = startLock({
        currentAccount: () => account,
        load: () => loading.promise,
        loadAccounts: () =>
          Promise.resolve({
            claude: {
              accountKey: known.accountKey ?? 'acct-1',
              ...(changedAt !== undefined && { changedAt: at(changedAt) }),
              ...(subscriptionRestoredAt !== undefined && {
                subscriptionRestoredAt: at(subscriptionRestoredAt),
              }),
            },
          }),
        save: (saved) => {
          saves.push(saved);
          return Promise.resolve();
        },
      });
      await until(0);
      if (during === 'switch') account = 'acct-2';
      if (during === 'recover')
        await latch.reconcileProviderQuotaReached(
          'claude',
          latch.startQuotaObservation(),
        );
      loading.resolve({
        claude: {
          reachedAt: LOCK_T0 - MINUTE,
          nextCheckAt: LOCK_T0 + 4 * MINUTE,
          account: 'acct-1',
        },
      });
      const lock = await starting;
      expect(lock.getState('claude').locked).toBe(restored);
      expect(latch.isProviderQuotaReached('claude')).toBe(restored);
      if (!restored)
        expect(saves.filter(({ claude }) => claude !== undefined)).toEqual([]);
    },
  );

  describe('and a scheduled resume', () => {
    type Gate = NonNullable<
      Parameters<typeof GateModule.qualifyUsageResumeChecks>[1]
    >;
    const interruption: UsageLimitResumeInterruption = {
      provider: 'claude',
      detectedAt: LOCK_T0,
      userMessageId: 'm',
      accountEmail: ACCOUNT,
    };
    const target = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
    const check: UsageResumeCheck = {
      action: {
        type: 'worktree_session_prompt',
        workspaceId: 'p',
        worktreeId: 'w',
        chatId: 'c',
        prompt: 'continue',
        resumeWhen: 'provider_usage_clear',
        usageResumeInterruption: interruption,
      },
      createdAt: LOCK_T0,
    };
    const iso = (ms: number): string => new Date(LOCK_T0 + ms).toISOString();
    const usageWith = (
      rateLimits: ProviderRateLimitSnapshot[],
      updatedAt: number,
    ): ProviderUsageSummary => ({
      provider: 'claude',
      authState: 'authenticated',
      hasRemainingLimits: true,
      accountEmail: ACCOUNT,
      rateLimits,
      lastUpdatedAt: new Date(updatedAt).toISOString(),
    });
    const dependencies = (
      summary: () => ProviderUsageSummary | undefined,
      lock?: UsageLock,
    ): Gate => {
      const read = (): Awaited<ReturnType<Gate['refresh']>> => ({
        summary: summary(),
        freshnessMs: USAGE_RESUME_FRESHNESS_MS,
        currentAccountEmail: ACCOUNT,
        refreshFailed: false,
      });
      return {
        ...gate.desktopUsageResumeGate,
        now: () => Date.now(),
        readRegistry: () =>
          Promise.resolve([
            {
              ...target,
              workspaceName: 'Project',
              chatTitle: 'Chat',
              provider: 'claude',
              detectedAt: LOCK_T0,
              interruptedUserMessageId: 'm',
              usageResumeAccountEmail: ACCOUNT,
            },
          ]),
        refresh: async (provider) => {
          if (lock) await gate.readResumeUsageThroughLock(provider, lock);
          return read();
        },
        peek: () => Promise.resolve(read()),
        wakeBy: (provider) => lock?.getState(provider).wakeBy,
        lockHeld: (provider) => lock?.getState(provider).locked ?? false,
      };
    };
    const decide = async (
      gates: Gate,
    ): Promise<UsageResumeQualification['decision']> => {
      const [qualified] = await gate.qualifyUsageResumeChecks([check], gates);
      return qualified.decision;
    };

    it('waits for the lock’s next read even when usage shows allowance, and starts once it releases', async () => {
      const lock = await startLock();
      await markLimited(latch, 'claude', LOCK_T0 + HOUR);
      let shown: ProviderUsageSummary | undefined = usageWith(
        [{ limitId: 'five_hour', primary: { usedPercent: 20 } }],
        LOCK_T0 + 10 * MINUTE,
      );
      const gates = dependencies(() => shown, lock);
      const wakeBy = HOUR + 40_000;
      await until(10 * MINUTE);
      const early = await decide(gates);
      expect(early.kind === 'defer' && early.runAt <= iso(wakeBy)).toBe(true);
      expect(await gate.usageStillClear(interruption, gates)).toBe(false);

      const allowance = shown;
      shown = undefined;
      await until(HOUR);
      expect(await decide(gates)).toEqual({
        kind: 'defer',
        runAt: iso(wakeBy),
      });
      expect(reads).toEqual([]);

      shown = { ...allowance, lastUpdatedAt: iso(HOUR) };
      await latch.reconcileProviderQuotaReached(
        'claude',
        latch.startQuotaObservation(),
      );
      expect(released).toEqual([['claude', HOUR, true]]);
      expect(await decide(gates)).toEqual({ kind: 'dispatch' });
      expect(reads).toHaveLength(1);
      expect(await gate.usageStillClear(interruption, gates)).toBe(true);
    });

    it('waits no longer than the reset for a lock when Cowork and other apps used up their own Claude windows', async () => {
      const usedUp = (
        limitId: string,
        surface: 'cowork' | 'oauth_apps',
        days: number,
      ): ProviderRateLimitSnapshot => ({
        limitId,
        scope: { surface },
        primary: { usedPercent: 100, resetsAt: iso(HOUR + days * 24 * HOUR) },
      });
      let readAt: number[] = [];
      let observed: LatchModuleNamespace.QuotaObservation | undefined;
      const summary = (): ProviderUsageSummary =>
        usageWith(
          [
            {
              limitId: 'five_hour',
              primary: { usedPercent: 20, resetsAt: iso(6 * HOUR) },
            },
            usedUp('seven_day_cowork', 'cowork', 3),
            usedUp('seven_day_oauth_apps', 'oauth_apps', 2),
          ],
          LOCK_T0 + (readAt.at(-1) ?? 0),
        );
      const reader: NativeUsageReader = {
        refreshProviderUsage: () => {
          observed = latch.startQuotaObservation();
          readAt = [...readAt, observed.startedAt - LOCK_T0];
          return Promise.resolve();
        },
        nativeUsageForResume: summary,
        nativeUsageReadObservation: () => observed,
      };
      const lock = await startLock({
        probe: locks.createNativeUsageProbe(() => Promise.resolve(reader)),
      });
      await markLimited(latch, 'claude', LOCK_T0 + HOUR);
      await until(30 * MINUTE);
      expect(lock.getState('claude')).toMatchObject({
        locked: true,
        resetsAt: LOCK_T0 + HOUR,
      });
      await until(HOUR + 5_000);
      expect(released).toEqual([['claude', HOUR + 5_000, false]]);
      expect(latch.isProviderQuotaReached('claude')).toBe(false);
      expect(readAt).toEqual([HOUR + 5_000]);
    });

    it('shares one read between resumes checked together, and never uses one that is too old for them', async () => {
      const lock = await startLock();
      const readTwice = async (): Promise<number> => {
        await Promise.all([
          gate.readResumeUsageThroughLock('claude', lock),
          gate.readResumeUsageThroughLock('claude', lock),
        ]);
        return reads.length;
      };
      replies = [{ kind: 'available' }, { kind: 'available' }];
      expect(await readTwice()).toBe(1);
      await until(USAGE_RESUME_FRESHNESS_MS - 1);
      expect(await readTwice()).toBe(1);
      await until(USAGE_RESUME_FRESHNESS_MS);
      expect(await readTwice()).toBe(2);
      await until(2 * USAGE_RESUME_FRESHNESS_MS);
      await gate.readResumeUsageThroughLock('claude', lock);
      await until(2 * USAGE_RESUME_FRESHNESS_MS + 1);
      expect(lock.isResultFresh('claude')).toBe(true);
      await gate.readResumeUsageThroughLock('claude', lock);
      expect(reads).toHaveLength(4);
    });

    it('starts on included Claude allowance with extra usage spent, and waits for the exact reset of a used-up window', async () => {
      await until(MINUTE);
      const evaluate = async (
        utilization: number,
        resetsAt: string,
      ): Promise<unknown[]> => {
        const { rateLimits } = parseClaudeUsageDetails({
          five_hour: { utilization, resets_at: resetsAt },
          seven_day: { utilization: 52, resets_at: iso(72 * HOUR) },
          extra_usage: {
            is_enabled: true,
            monthly_limit: 5000,
            used_credits: 6100,
            utilization: 122,
          },
        });
        const summary = usageWith(rateLimits ?? [], Date.now());
        const usage = {
          updatedAt: summary.lastUpdatedAt ?? '',
          providers: [summary],
        };
        const gates = dependencies(() => summary);
        return [
          sessionResumeReadiness({ provider: 'claude' }, usage, Date.now()),
          planUsageLimitResume({
            interruption,
            usage,
            refreshFailed: false,
            bannerResetAt: undefined,
            now: Date.now(),
          }),
          await decide(gates),
          await gate.usageStillClear(interruption, gates),
        ];
      };
      expect(await evaluate(4, iso(4 * HOUR))).toEqual([
        { state: 'ready' },
        { kind: 'resume' },
        { kind: 'dispatch' },
        true,
      ]);
      const reset = iso(2 * HOUR);
      expect(await evaluate(100, reset)).toEqual([
        {
          state: 'waiting',
          provider: 'claude',
          windowLabel: '5-hour limit',
          resetMs: Date.parse(reset),
          displayResetMs: Date.parse(reset),
        },
        { kind: 'schedule', runAt: reset },
        { kind: 'defer', runAt: reset },
        false,
      ]);
    });
  });
});

describe('a schedule that comes due when it can’t run', () => {
  type HeldRoutine = {
    id: string;
    hoursLate: number;
    target?: UsageLimitedChatTarget;
    model?: string;
  };
  interface Schedules {
    service: Scheduler;
    due: () => Promise<void>;
    find: (id: string) => Promise<ScheduledActivity | undefined>;
    dueAt: (id: string) => string;
    runs: (id: string) => Promise<number>;
  }
  async function withRoutines(
    routines: HeldRoutine[],
    hold: (latch: LatchModule) => Promise<() => void>,
    body: (schedules: Schedules, latch: LatchModule) => Promise<void>,
  ): Promise<void> {
    mockChat.tab = chatTab(BOT.chatId);
    jest.doMock('../automations/native-chat-dispatch', () => ({
      ...jest.requireActual<object>('../automations/native-chat-dispatch'),
      refusesNativeChatDispatch: (): boolean => false,
    }));
    const hour = Math.floor(Date.now() / HOUR);
    const dueAt = (id: string): string => {
      const late = routines.find((routine) => routine.id === id)?.hoursLate;
      return new Date((hour - (late ?? 0)) * HOUR).toISOString();
    };
    const created = new Date(Date.now() - 24 * HOUR).toISOString();
    appOpened = true;
    try {
      await jest.isolateModulesAsync(async () => {
        const paths = await import('../lib/paths');
        const uninstall = paths.installDesktopWorktreeRowSource();
        await writeWorkEntries(paths);
        const file = paths.getAutomationsFilePath();
        await mkdir(dirname(file), { recursive: true });
        await writeFile(
          file,
          JSON.stringify({
            version: 1,
            updatedAt: new Date().toISOString(),
            activities: routines.map(({ id, target = BOT, model }) => ({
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
                workspaceId: target.projectId,
                worktreeId: target.worktreeId,
                chatId: target.chatId,
                prompt: 'Daily check',
                inputMode: 'typed',
                model: model ?? 'opus[1m]',
              },
              createdAt: created,
              updatedAt: created,
              nextRunAt: dueAt(id),
              failureCount: 0,
            })),
            recentRuns: [],
          }),
        );
        const catalog = await import('@canopy/execution-engine/model-catalog');
        catalog.initClaudeModels([{ id: 'opus[1m]', label: 'Opus' }]);
        const work = await import('../canopy-runtime/daemon-chat-work');
        work.setDaemonChatWorkSourceForTests({ hostsChats: () => false });
        const latch = await import('../agents/ai-credits-quota-state');
        await usageAuthority.restartUsageAuthority(latch);
        const release = await hold(latch);
        const automations = await import('../automations/service');
        const service = automations.getAutomationsService();
        await service.start();
        try {
          await body(
            {
              service,
              dueAt,
              due: async () => {
                const tick: unknown = Reflect.get(service, 'runDueCheck');
                if (typeof tick !== 'function') throw new Error('No tick.');
                await tick.call(service);
              },
              find: async (id) =>
                (await service.allActivities()).find((a) => a.id === id),
              runs: async (id) =>
                (await service.listRuns({ activityId: id })).runs.filter(
                  ({ scheduledFor }) => scheduledFor === dueAt(id),
                ).length,
            },
            latch,
          );
          await endProcess({ schedulers: new Set([service]), quit: false });
        } finally {
          service.stop();
          work.setDaemonChatWorkSourceForTests();
          release();
          uninstall();
        }
      });
    } finally {
      forgetDoMock('../automations/native-chat-dispatch');
    }
  }

  it('waits for a limited provider without failing, runs once when the limit ends, and holds up no other provider', async () => {
    await withRoutines(
      [
        { id: 'limited', hoursLate: 3 },
        {
          id: 'clear',
          hoursLate: 3,
          target: ORCHESTRATOR,
          model: 'gpt-5.2-codex',
        },
      ],
      async (latch) => {
        await markLimited(latch, 'claude', Date.now() + HOUR);
        return (
          await import('../agents/provider-usage-lock')
        ).startProviderUsageLock();
      },
      async ({ due, find, runs, dueAt }, latch) => {
        await due();
        const held = await find('limited');
        expect(held?.nextRunAt).toBe(dueAt('limited'));
        expect(held?.failureCount).toBe(0);
        expect(held?.usageLimitWait).toMatchObject({
          provider: 'claude',
          scheduledFor: dueAt('limited'),
        });
        const paths = await import('../lib/paths');
        const saved: unknown = JSON.parse(
          await readFile(paths.getAutomationsFilePath(), 'utf8'),
        );
        const activities: unknown = expect.arrayContaining([
          expect.objectContaining({
            id: 'limited',
            usageLimitWait: held?.usageLimitWait,
          }),
        ]);
        expect(saved).toMatchObject({ activities });
        const other = await find('clear');
        expect(other?.usageLimitWait).toBeUndefined();
        expect(other?.lastScheduledFor).toBe(dueAt('clear'));
        await due();
        expect((await find('limited'))?.usageLimitWait).toEqual(
          held?.usageLimitWait,
        );
        expect(await runs('limited')).toBe(0);

        await latch.clearProviderQuotaReached('claude');
        expect(
          await eventually(
            () => runs('limited'),
            (count) => count > 0,
          ),
        ).toBe(1);
        const ran = await find('limited');
        expect(ran?.usageLimitWait).toBeUndefined();
        expect(Date.parse(ran?.nextRunAt ?? '')).toBeGreaterThan(Date.now());
        await due();
        expect(await runs('limited')).toBe(1);
      },
    );
  });

  it('ends with the reason and turns off when its chat belonged to the removed code review', async () => {
    await withRoutines(
      [
        {
          id: 'review',
          hoursLate: -1,
          target: {
            projectId: CODE_REVIEW_CHAT_PROJECT_ID,
            worktreeId: 'cr2-1review-1wt',
            chatId: 'review-chat',
          },
        },
      ],
      () => Promise.resolve(() => undefined),
      async ({ service, find }) => {
        expect(await service.runNow({ id: 'review' })).toMatchObject({
          ok: true,
          run: { status: 'failure', error: RETIRED_CODE_REVIEW_CHAT_MESSAGE },
        });
        const ended = await find('review');
        expect(ended).toMatchObject({ enabled: false });
        expect(ended?.nextRunAt).toBeUndefined();
      },
    );
  });

  describe('because memory is high', () => {
    type Level = 'normal' | 'warn' | 'critical';
    let setLevel: (level: Level) => void = () => undefined;
    const holdMemory = async (): Promise<() => void> => {
      const memory = await import('../lib/memory-hold');
      memory.bindMemoryHoldToHeapGuard({
        snapshot: (): { currentLevel: 'warn' } => ({ currentLevel: 'warn' }),
        onLevelChange: (listener) => {
          setLevel = (level): void => listener(level, 'warn');
          return (): void => undefined;
        },
      });
      return memory.resetMemoryHoldForTests;
    };
    const held = async (
      { find, runs, dueAt }: Schedules,
      id: string,
    ): Promise<boolean> => {
      const { scheduleWaitLabel } =
        await import('@canopy/desktop-shared/lib/automation-memory-hold');
      const activity = await find(id);
      const delayed =
        activity !== undefined &&
        scheduleWaitLabel(activity) === 'Delayed · waiting for memory';
      expect(activity?.memoryHold !== undefined).toBe(delayed);
      if (delayed) {
        expect(activity).toMatchObject({
          nextRunAt: dueAt(id),
          failureCount: 0,
          memoryHold: { scheduledFor: dueAt(id) },
        });
        expect(await runs(id)).toBe(0);
      }
      return delayed;
    };
    const freed = (schedules: Schedules, id: string): Promise<boolean> =>
      eventually(
        () => held(schedules, id),
        (delayed) => !delayed,
      );

    it('shows it as delayed, not failed, then starts waiting ones one at a time, oldest first, once each', async () => {
      await withRoutines(
        [
          { id: 'newer', hoursLate: 2 },
          { id: 'older', hoursLate: 3 },
        ],
        holdMemory,
        async (schedules) => {
          await schedules.due();
          expect(await held(schedules, 'older')).toBe(true);
          const since = (await schedules.find('older'))?.memoryHold?.since;
          await schedules.due();
          expect((await schedules.find('older'))?.memoryHold?.since).toBe(
            since,
          );
          setLevel('normal');
          expect(await freed(schedules, 'older')).toBe(false);
          expect(await held(schedules, 'newer')).toBe(true);
          await schedules.due();
          expect(await held(schedules, 'newer')).toBe(true);
          expect(await freed(schedules, 'newer')).toBe(false);
          await schedules.due();
          for (const id of ['older', 'newer'])
            expect(
              await eventually(
                () => schedules.runs(id),
                (count) => count > 0,
              ),
            ).toBe(1);
        },
      );
    });

    it('drops the label at the release while its chat stays busy, and runs once when the chat is free', async () => {
      mockChat.worktreeSessions = [
        { chatId: BOT.chatId, turnActive: false, pendingMessageCount: 1 },
      ];
      await withRoutines(
        [{ id: 'busy', hoursLate: 2 }],
        holdMemory,
        async (schedules) => {
          await schedules.due();
          expect(await held(schedules, 'busy')).toBe(true);
          setLevel('normal');
          expect(await freed(schedules, 'busy')).toBe(false);
          expect(await schedules.find('busy')).toMatchObject({
            nextRunAt: schedules.dueAt('busy'),
            failureCount: 0,
          });
          expect(await schedules.runs('busy')).toBe(0);

          mockChat.worktreeSessions = [];
          await schedules.due();
          expect(
            await eventually(
              () => schedules.runs('busy'),
              (count) => count > 0,
            ),
          ).toBe(1);
          await schedules.due();
          expect(await schedules.runs('busy')).toBe(1);
        },
      );
    });
  });
});

type RunResume = BotRunUsageResumeDeps['resume'];
const QUIT_FROM = Date.now() - 30 * MINUTE;
const QUIT_TO = QUIT_FROM + MINUTE;
const STOPPED_AT = QUIT_FROM + 20_000;
const PERSON = {
  projectId: 'person-project',
  worktreeId: 'person-task',
  chatId: 'person-chat',
};
const fileIo = (): { dataDir: string; write: typeof writeFile } => ({
  dataDir: root,
  write: writeFile,
});

interface PausedRuns {
  state: (id: string) => string | undefined;
  list: () => ExecutionState[];
  resume: RunResume;
  resumed: [string, ...string[]][];
}
function pausedRuns(states: ExecutionState[]): PausedRuns {
  const stored = new Map(states.map((state) => [state.id, state]));
  const resumed: PausedRuns['resumed'] = [];
  return {
    resumed,
    state: (id) => stored.get(id)?.status,
    list: () =>
      [...stored.values()]
        .filter(({ status }) => status === 'paused')
        .map((state) => structuredClone(state)),
    resume: async (request) => {
      const state = stored.get(request.executionId);
      if (!state) throw new Error('No such run.');
      if (request.replayQuotaLatch !== false) {
        const quota = await import('../pipelines/pipeline-quota-latch');
        await quota.latchNativeQuotaFromResumedReasons(
          state.status_reasons,
          request.statusReasonIds,
        );
      }
      const open = [
        ...state.status_reasons.map(({ id }) => id),
        ...(state.shutdown_checkpoint ? [state.shutdown_checkpoint.id] : []),
      ];
      const ids = (request.statusReasonIds ?? []).filter((id) =>
        open.includes(id),
      );
      resumed.push([state.id, ...ids]);
      if (ids.length === 0) return { status: 'stale-noop', state };
      state.status_reasons = state.status_reasons.filter(
        ({ id }) => !ids.includes(id),
      );
      delete state.shutdown_checkpoint;
      state.status = 'running';
      return { status: 'started', state };
    },
  };
}

interface Relaunch {
  passes(count: number): Promise<void>;
  results: unknown[];
  dispose(): void;
}
async function relaunch({
  runs = pausedRuns([]),
  list = runs.list,
  resume,
  write = writeFile,
}: {
  runs?: PausedRuns;
  list?: () => ExecutionState[];
  resume?: App['resume'];
  write?: typeof writeFile;
}): Promise<Relaunch> {
  const lock = await import('../agents/provider-usage-lock');
  const restart = await import('../pipelines/bot-run-restart-resume');
  const { startBotRunUsageResume } =
    await import('../pipelines/bot-run-usage-resume');
  const { assertBotTurnHomeAvailable } =
    await import('../bots/bot-services-runtime');
  const { restartChatBotProjectId } = await import('../bots/bot-work-limit');
  const io = {
    ...fileIo(),
    write,
    isClear: (provider: 'claude' | 'codex'): boolean =>
      !lock.getProviderUsageLockState(provider).locked,
  };
  const results: unknown[] = [];
  let finished = 0;
  const dispose = startBotRunUsageResume({
    subscribeProviderClear: lock.subscribeProviderClear,
    isClear: io.isClear,
    whenLockStarted: lock.whenProviderUsageLockStarted,
    listPausedExecutions: () => Promise.resolve(list()),
    resume: runs.resume,
    getWindow: () => null,
    now: Date.now,
    info: () => undefined,
    warn: () => undefined,
    restart: {
      claim: (state, trigger, isStopped) =>
        restart.claimRestartResume(
          {
            ...io,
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
      chats: (trigger, isStopped) =>
        restart
          .resumeRestartChats(
            {
              ...io,
              botAvailable: (projectId) =>
                assertBotTurnHomeAvailable(projectId).then(
                  () => true,
                  (error: unknown): boolean => {
                    expect(error).toMatchObject({ reason: 'unknown_bot' });
                    return false;
                  },
                ),
              botOf: restartChatBotProjectId,
            },
            trigger,
            isStopped,
            async ({ projectId, worktreeId, chatId, ...interruption }) => {
              results.push(
                await resume
                  ?.handleResumeUsageLimitedChats(
                    { targets: [{ projectId, worktreeId, chatId }] },
                    () => null,
                    { restart: interruption },
                  )
                  .catch((error: unknown) => error),
              );
            },
          )
          .finally(() => {
            finished += 1;
          }),
    },
  });
  return {
    results,
    dispose,
    passes: async (count) => {
      await eventually(
        () => Promise.resolve(finished),
        (done) => done >= count,
      );
      await pause(50);
      expect(finished).toBe(count);
      await mockQueue.harness?.flush();
    },
  };
}
async function withLock(
  limited: ('claude' | 'codex')[],
  run: (
    latch: LatchModule,
    ledger: typeof RestartLedger,
    limit: (provider: 'claude' | 'codex') => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const latch = await import('../agents/ai-credits-quota-state');
  const lock = await import('../agents/provider-usage-lock');
  await usageAuthority.restartUsageAuthority(latch);
  const limit = (
    provider: 'claude' | 'codex',
    readStartedAt?: number,
  ): Promise<void> =>
    markLimited(latch, provider, Date.now() + HOUR, readStartedAt);
  for (const provider of limited)
    await limit(provider, Date.now() - 10 * MINUTE);
  const dispose = lock.startProviderUsageLock();
  try {
    await run(
      latch,
      await import('../pipelines/bot-run-restart-resume'),
      limit,
    );
  } finally {
    dispose();
  }
}

describe('a paused Bot workflow run', () => {
  function reason(
    id: string,
    kind: PipelineStatusReason['kind'],
    detectedAt: number,
    provider?: 'claude' | 'codex',
  ): PipelineStatusReason {
    return standIn<PipelineStatusReason>({
      id,
      kind,
      code:
        kind === 'provider_usage_limit'
          ? 'usage_limit_exceeded'
          : kind === 'input_required'
            ? 'input_requested'
            : kind,
      ...(provider && { provider, account_scope: 'native' }),
      detected_at: new Date(detectedAt).toISOString(),
      ...(kind === 'provider_usage_limit' && {
        resets_at: new Date(Date.now() + HOUR).toISOString(),
      }),
      source: { job_id: 'job', step_id: 'step', attempt: 1, iteration: 0 },
    });
  }
  function run(
    id: string,
    status_reasons: PipelineStatusReason[],
    extra: object = {},
  ): ExecutionState {
    return standIn<ExecutionState>({
      id,
      status: 'paused',
      project_id: BOT.projectId,
      pending_pauses: [],
      status_reasons,
      jobs: { job: { steps: {} } },
      ...extra,
    });
  }
  const limit = (
    id: string,
    provider: 'claude' | 'codex' = 'claude',
  ): PipelineStatusReason =>
    reason(id, 'provider_usage_limit', Date.now() - 10 * MINUTE, provider);

  it('resumes once when every limit that paused it ends, without locking the provider again', async () => {
    await jest.isolateModulesAsync(() =>
      withLock(['claude', 'codex'], async (latch, _ledger, limitAgain) => {
        const runs = pausedRuns([
          run('in-user-repo', [limit('1')], {
            project_id: 'user-project',
            agent_origin: { ...BOT },
          }),
          run('orchestrator', [limit('2')], { project_id: 'app-advisor' }),
          run('persons', [limit('3')], { project_id: 'user-project' }),
          run('codex', [limit('4', 'codex')]),
          run('needs-input', [
            limit('5'),
            reason('5b', 'input_required', Date.now() - MINUTE, 'claude'),
          ]),
          run('both', [limit('6'), limit('6b', 'codex')]),
        ]);
        let stale: ExecutionState[] | undefined;
        const app = await relaunch({
          runs,
          list: () => stale ?? runs.list(),
        });
        await app.passes(1);
        expect(runs.resumed).toEqual([]);
        const before = runs.list().slice(0, 1);

        await latch.clearProviderQuotaReached('claude');
        await app.passes(2);
        expect(runs.resumed).toEqual([
          ['in-user-repo', '1'],
          ['orchestrator', '2'],
        ]);
        expect(latch.isProviderQuotaReached('claude')).toBe(false);

        stale = before;
        await limitAgain('claude');
        await latch.clearProviderQuotaReached('claude');
        await app.passes(3);
        expect(runs.resumed.slice(2)).toEqual([['in-user-repo']]);
        stale = undefined;

        await latch.clearProviderQuotaReached('codex');
        await app.passes(4);
        app.dispose();
        expect(runs.resumed.slice(3)).toEqual([
          ['codex', '4'],
          ['both', '6', '6b'],
        ]);
        expect(runs.state('persons')).toBe('paused');
        expect(runs.state('needs-input')).toBe('paused');
      }),
    );
  });

  it('resumes at startup when the limit ended while the app was closed', async () => {
    await jest.isolateModulesAsync(() =>
      withLock([], async () => {
        const runs = pausedRuns([run('limited', [limit('1')])]);
        const app = await relaunch({ runs });
        await app.passes(1);
        app.dispose();
        expect(runs.resumed).toEqual([['limited', '1']]);
      }),
    );
  });

  describe('by a clean quit', () => {
    const inQuit = QUIT_FROM + 10_000;
    const byBot = { initiator: { kind: 'agent', chat: { ...BOT } } };
    const quit = (
      id: string,
      provider?: 'claude',
      at = inQuit,
    ): PipelineStatusReason => reason(id, 'app_shutdown', at, provider);
    const byRoutine = {
      kind: 'automation',
      automationId: 'bot-routine',
      background: true,
    };
    const botRuns = (): ExecutionState[] => [
      run('bot-chat', [quit('1', 'claude')], byBot),
      run('bot-routine', [], {
        initiator: byRoutine,
        shutdown_checkpoint: {
          id: '2',
          detected_at: new Date(inQuit).toISOString(),
        },
      }),
    ];
    const window: { window: [number, number] } = {
      window: [QUIT_FROM, QUIT_TO],
    };

    it('resumes once across launches, and only when a Bot started it and nothing else stopped it', async () => {
      await jest.isolateModulesAsync(() =>
        withLock([], async (_latch, ledger) => {
          const launched = async (
            runs: PausedRuns,
            list?: () => ExecutionState[],
          ): Promise<PausedRuns['resumed']> => {
            const app = await relaunch({ runs, ...(list && { list }) });
            await app.passes(1);
            app.dispose();
            return runs.resumed;
          };
          expect(await launched(pausedRuns(botRuns()))).toEqual([]);
          await ledger.updateRestartResumeLedger(fileIo(), window);

          const others: [string, object, PipelineStatusReason[]?][] = [
            ['person', { initiator: { kind: 'user' } }],
            [
              'run-now',
              {
                initiator: { kind: 'automation', automationId: 'bot-routine' },
              },
            ],
            [
              'persons-schedule',
              { initiator: { ...byRoutine, automationId: 'persons' } },
            ],
            ['rerun', { ...byBot, rerun_source_id: 'source' }],
            ['crash', byBot, [quit('c', undefined, QUIT_TO + 5 * MINUTE)]],
            ['service-lost', byBot, [reason('l', 'core_lost', inQuit)]],
            [
              'deleted-bot',
              {
                initiator: {
                  kind: 'agent',
                  chat: {
                    ...BOT,
                    projectId: 'bot--zzzzzzzzzzzzzzzzzzzzzzzzzz',
                  },
                },
              },
            ],
            [
              'agent-lost',
              {
                ...byBot,
                jobs: {
                  job: {
                    steps: {
                      step: {
                        status: 'pending',
                        pause_reason: { id: 'own', kind: 'app_shutdown' },
                      },
                    },
                  },
                },
              },
            ],
          ];
          const runs = pausedRuns([
            ...botRuns(),
            ...others.map(([id, extra, reasons]) =>
              run(id, reasons ?? [quit(id)], extra),
            ),
            run('resumed-by-hand', [quit('h')], byBot),
          ]);
          expect(
            await launched(runs, () => {
              const read = runs.list();
              void runs.resume({
                executionId: 'resumed-by-hand',
                statusReasonIds: ['h'],
                initiationSource: 'user',
                replayQuotaLatch: false,
                getWindow: () => null,
              });
              return read;
            }),
          ).toEqual([
            ['resumed-by-hand', 'h'],
            ['bot-chat', '1'],
            ['bot-routine', '2'],
            ['resumed-by-hand'],
          ]);
          expect(runs.list().map(({ id }) => id)).toEqual(
            others.map(([id]) => id),
          );
          expect(await launched(pausedRuns(botRuns()))).toEqual([]);
        }),
      );
    });

    it('waits for the usage limit it would run into, then resumes once', async () => {
      await jest.isolateModulesAsync(() =>
        withLock(['claude'], async (latch, ledger) => {
          await ledger.updateRestartResumeLedger(fileIo(), window);
          const runs = pausedRuns(botRuns().slice(0, 1));
          const app = await relaunch({ runs });
          await app.passes(1);
          expect(runs.resumed).toEqual([]);
          expect((await ledger.readRestartResumeLedger(fileIo()))?.k).toEqual(
            [],
          );
          await latch.clearProviderQuotaReached('claude');
          await app.passes(2);
          app.dispose();
          expect(runs.resumed).toEqual([['bot-chat', '1']]);
        }),
      );
    });

    it('stays paused when the record of what was resumed can’t be read or saved', async () => {
      await jest.isolateModulesAsync(() =>
        withLock([], async (_latch, ledger) => {
          await ledger.updateRestartResumeLedger(fileIo(), window);
          const runs = pausedRuns(botRuns());
          const launched = async (write?: typeof writeFile): Promise<void> => {
            const app = await relaunch({ runs, ...(write && { write }) });
            await app.passes(1);
            app.dispose();
            expect(runs.resumed).toEqual([]);
          };
          await launched(() => Promise.reject(new Error('The disk is full.')));
          const path = join(root, 'bot-restart-resumes.json');
          for (const text of [
            '{not json',
            JSON.stringify({ w: [], k: [], c: [['x', 'y', 1]] }),
          ]) {
            await writeFile(path, text);
            expect(await ledger.readRestartResumeLedger(fileIo())).toBeNull();
            await expect(
              ledger.updateRestartResumeLedger(fileIo(), window),
            ).rejects.toThrow('unreadable');
            await launched();
          }
        }),
      );
    });

    it('keeps every quit and claim when they are saved at once, also from a file an older version wrote', async () => {
      await jest.isolateModulesAsync(async () => {
        const ledger = await import('../pipelines/bot-run-restart-resume');
        const old = {
          w: [[QUIT_FROM, QUIT_TO]],
          k: [['run-key', QUIT_TO]],
        };
        await writeFile(
          join(root, 'bot-restart-resumes.json'),
          JSON.stringify(old),
        );
        expect(await ledger.readRestartResumeLedger(fileIo())).toEqual(old);
        const chat = {
          ...BOT,
          provider: 'claude',
          detectedAt: STOPPED_AT,
          userMessageId: WATCHER_TURN,
        };
        await Promise.all([
          ledger.updateRestartResumeLedger(fileIo(), {
            window: [1, 2],
            chats: [chat],
          }),
          ledger.updateRestartResumeLedger(fileIo(), { window: [3, 4] }),
          ledger.updateRestartResumeLedger(fileIo(), {
            key: ['run-key-2', QUIT_TO],
          }),
        ]);
        const saved = await ledger.readRestartResumeLedger(fileIo());
        expect(saved?.w).toEqual([...old.w, [1, 2], [3, 4]]);
        expect(saved?.k).toEqual([...old.k, ['run-key-2', QUIT_TO]]);
        expect(saved?.c).toHaveLength(1);
      });
    });
  });
});

describe('a Bot or Orchestrator chat a clean quit interrupted', () => {
  const COWORK = 'cowork-person';
  const TASK = { projectId: COWORK, worktreeId: 'bot-made', chatId: 'made' };
  const OWN = { projectId: COWORK, worktreeId: 'own-task', chatId: 'own' };
  const interruption = {
    provider: 'claude',
    detectedAt: STOPPED_AT,
    userMessageId: WATCHER_TURN,
  };
  const quitTab = (target: UsageLimitedChatTarget): PersistedChatTab => {
    const tab = chatTab(target.chatId);
    return {
      ...tab,
      messages: tab.messages.map((message) => ({
        ...message,
        timestamp: STOPPED_AT - MINUTE,
      })),
    };
  };
  const homeOffer = (
    target: UsageLimitedChatTarget,
    detectedAt = STOPPED_AT,
  ): Parameters<typeof RegistryModule.recordInterruptedChats>[0][number] => ({
    ...target,
    provider: 'claude',
    detectedAt,
    interruptedUserMessageId: WATCHER_TURN,
    resumeReason: 'app_shutdown',
    workspaceName: 'Cowork',
    chatTitle: target.chatId,
  });
  async function writeTasks(): Promise<void> {
    mockTaskProjects.items = [{ id: COWORK, type: 'cowork' }];
    const paths = await import('../lib/paths');
    const file = paths.getWorkspaceWorkEntriesFilePath(COWORK);
    await mkdir(dirname(file), { recursive: true });
    const createdAt = new Date().toISOString();
    const createdBy = {
      kind: 'bot',
      botId: botIdForProjectId(BOT.projectId),
    };
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        entries: [
          { id: TASK.worktreeId, createdAt, createdBy },
          { id: OWN.worktreeId, createdAt },
        ],
      }),
    );
  }
  const continueNow = (
    { resume }: App,
    target: UsageLimitedChatTarget,
  ): ResumeReply =>
    resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null, {
      restart: interruption,
    });
  async function launchedOnce(app: App): Promise<unknown[]> {
    const launched = await relaunch({ resume: app.resume });
    await launched.passes(1);
    launched.dispose();
    return launched.results;
  }

  beforeEach(() => {
    mockQueue.harness = createQueueHarness({
      dispatch: ({ userMessageId }) => {
        if (mockChat.tab)
          mockChat.tab = {
            ...mockChat.tab,
            lastAcceptedUserMessageId: userMessageId,
            interruptedTurns: { [WATCHER_TURN]: { resumedBy: userMessageId } },
          };
        return Promise.resolve();
      },
    });
  });
  afterEach(() => {
    mockTaskProjects.items = null;
  });

  it.each([
    ['an Orchestrator chat', ORCHESTRATOR, PERSON],
    ['a Bot chat', BOT, PERSON],
    ['a chat in a task a Bot created', TASK, OWN],
  ])(
    'continues once across launches, without repeating its prompt: %s, never a person’s',
    async (_label, target, persons) => {
      await inProcess((app) =>
        withLock([], async (_latch, ledger) => {
          await writeTasks();
          await app.registry.recordInterruptedChats(
            [...(target === TASK ? [target] : []), persons].map((chat) =>
              homeOffer(chat),
            ),
          );
          await ledger.updateRestartResumeLedger(fileIo(), {
            window: [QUIT_FROM, QUIT_TO],
            chats: [target, persons].map((chat) => ({
              ...chat,
              ...interruption,
            })),
          });
          mockChat.tab = quitTab(target);
          expect(await launchedOnce(app)).toEqual([RESUMED]);
          expect(mockChat.composerSends).toHaveLength(1);
          const sent = mockChat.composerSends[0]?.request;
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
          expect(
            (await app.registry.readUsageLimitedChats(true)).map(
              ({ chatId }) => chatId,
            ),
          ).toEqual([persons.chatId]);

          mockChat.tab = quitTab(target);
          expect(await launchedOnce(app)).toEqual([]);
          expect(mockChat.composerSends).toHaveLength(1);
        }),
      );
    },
  );

  it('waits for the usage limit it would run into, then continues once; a deleted Bot’s chat stays claimable', async () => {
    mockChat.tab = quitTab(BOT);
    await inProcess((app) =>
      withLock([], async (latch, ledger, limit) => {
        const claims = async (): Promise<unknown> =>
          (await ledger.readRestartResumeLedger(fileIo()))?.k;
        await ledger.updateRestartResumeLedger(fileIo(), {
          window: [QUIT_FROM, QUIT_TO],
          chats: [
            { ...BOT, ...interruption },
            {
              ...ORCHESTRATOR,
              ...interruption,
              detectedAt: Date.now() - 8 * 24 * HOUR,
            },
          ],
        });
        const { records } = mockBots;
        mockBots.records = [];
        expect(await launchedOnce(app)).toEqual([]);
        mockBots.records = records;
        await limit('claude');
        const running = await relaunch({ resume: app.resume });
        await running.passes(1);
        expect(mockChat.composerSends).toEqual([]);
        expect(await claims()).toEqual([]);
        await latch.clearProviderQuotaReached('claude');
        await running.passes(2);
        running.dispose();
        expect(mockChat.composerSends).toMatchObject([
          { request: { ...BOT, text: 'Continue' } },
        ]);
        expect(await claims()).toHaveLength(1);
      }),
    );
  });

  const changes: [string, Partial<PersistedChatTab>][] = [
    [
      'its turn was already resumed',
      { interruptedTurns: { [WATCHER_TURN]: { resumedBy: 'x' } } },
    ],
    [
      'its turn was abandoned',
      { interruptedTurns: { [WATCHER_TURN]: { abandoned: true } } },
    ],
    ['it accepted a newer prompt', { lastAcceptedUserMessageId: 'newer' }],
    [
      'it shows a newer prompt',
      {
        messages: [
          ...quitTab(BOT).messages,
          {
            id: 'newer',
            role: 'user',
            timestamp: STOPPED_AT + MINUTE,
            blocks: [{ type: 'text', text: 'Newer.' }],
          },
        ],
      },
    ],
    ['it uses another provider now', { providerType: 'codex' }],
    ['it records no provider', { providerType: undefined }],
  ];
  it.each(changes)('is left alone when %s', async (_label, change) => {
    mockChat.tab = { ...quitTab(BOT), ...change };
    await inProcess(async (app) => {
      expect(await continueNow(app, BOT)).toEqual(refusedFor(BOT));
      expect(mockChat.composerSends).toEqual([]);
    });
  });

  it('is left alone when it is a person’s or already busy, with nothing queued', async () => {
    await inProcess(async (app) => {
      mockChat.tab = quitTab(PERSON);
      expect(await continueNow(app, PERSON)).toEqual(refusedFor(PERSON));
      expect(mockChat.composerSends).toEqual([]);
      mockChat.tab = quitTab(BOT);
      queue().setProviderTurnActive(BOT, true);
      expect(await continueNow(app, BOT)).toEqual(busyFor(BOT));
      await queue().flush();
      expect(queue().dispatches).toEqual([]);
      expect(queuedRows()).toEqual([]);
    });
  });

  it.each([
    ['is still there', STOPPED_AT, true],
    ['was already used', null, false],
    ['is for an older interruption', STOPPED_AT - MINUTE, false],
  ])(
    'continues a Bot’s task only while its offer on Home stands: it %s',
    async (_label, offeredAt, continues) => {
      mockChat.tab = quitTab(TASK);
      await inProcess(async (app) => {
        await writeTasks();
        if (offeredAt !== null)
          await app.registry.recordInterruptedChats([
            homeOffer(TASK, offeredAt),
          ]);
        expect(await continueNow(app, TASK)).toEqual(
          continues ? RESUMED : refusedFor(TASK),
        );
        await queue().flush();
        expect(mockChat.composerSends).toHaveLength(continues ? 1 : 0);
      });
    },
  );
});

describe('a usage check after the signed-in account changed', () => {
  const OTHER = 'other@example.test';
  const gate = jest.requireActual<typeof GateModule>(
    '../automations/usage-limit-resume-gate',
  );
  it.each<[string, string, string, number, number, boolean, boolean]>([
    ['is clear: it starts there', OTHER, OTHER, 4, 0, true, false],
    [
      'is limited too: it waits for that account’s reset',
      OTHER,
      OTHER,
      100,
      90,
      false,
      false,
    ],
    [
      'changed again since usage was read: it looks again in a minute',
      'third@example.test',
      OTHER,
      4,
      1,
      false,
      false,
    ],
    ['is the first one again: it starts', ACCOUNT, ACCOUNT, 4, 0, true, true],
  ])(
    'follows the new account, which %s',
    async (
      _label,
      signedIn,
      readFor,
      usedPercent,
      waitMinutes,
      sends,
      noticeSends,
    ) => {
      const now = Date.now();
      const iso = (ms: number): string => new Date(now + ms).toISOString();
      const decision = waitMinutes
        ? { kind: 'defer', runAt: iso(waitMinutes * MINUTE) }
        : { kind: 'dispatch' };
      const decide = async (
        target: UsageLimitedChatTarget,
      ): Promise<unknown[]> => {
        const interruption: UsageLimitResumeInterruption = {
          ...PRESSED,
          detectedAt: now - 10 * MINUTE,
        };
        const read = {
          summary: {
            provider: 'claude' as const,
            authState: 'authenticated' as const,
            accountEmail: readFor,
            lastUpdatedAt: iso(0),
            hasRemainingLimits: usedPercent < 100,
            rateLimits: parseClaudeUsageDetails({
              five_hour: {
                utilization: usedPercent,
                resets_at: iso(90 * MINUTE),
              },
            }).rateLimits,
          },
          freshnessMs: USAGE_RESUME_FRESHNESS_MS,
          currentAccountEmail: signedIn,
          signedInAccountEmail: signedIn,
          refreshFailed: false,
        };
        const dependencies: typeof gate.desktopUsageResumeGate = {
          now: () => now,
          readRegistry: () =>
            Promise.resolve([
              {
                ...target,
                workspaceName: 'Project',
                chatTitle: 'Chat',
                provider: 'claude',
                detectedAt: interruption.detectedAt,
                interruptedUserMessageId: WATCHER_TURN,
                usageResumeAccountEmail: ACCOUNT,
                resetsAt: now + 10 * HOUR,
              },
            ]),
          refresh: () => Promise.resolve(read),
          peek: () => Promise.resolve(read),
          lockHeld: () => false,
        };
        const [qualified] = await gate.qualifyUsageResumeChecks(
          [
            {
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
          ],
          dependencies,
        );
        return [
          qualified?.decision,
          await gate.usageStillClear(interruption, dependencies, true),
          await gate.usageStillClear(interruption, dependencies),
        ];
      };
      for (const target of [ORCHESTRATOR, BOT])
        expect(await decide(target)).toEqual([decision, sends, noticeSends]);
      if (signedIn === OTHER)
        expect((await decide(WORKTREE_CHAT))[0]).toEqual({
          kind: 'stop',
          reason: USAGE_RESUME_UNCHECKABLE,
        });
    },
  );
});

describe('a Bot or Orchestrator chat that resumes by itself after a usage limit', () => {
  const ORCH = { ...ORCHESTRATOR, chatId: 'shared-chat' };
  const BOT_CHAT = { ...BOT, chatId: 'shared-chat' };
  const SWITCH_OFF = JSON.stringify({
    version: 1,
    resumeAfterUsageLimits: false,
  });
  const UNREADABLE = '{ not json';
  const bindingOf = (
    entry: UsageLimitedChatEntry,
  ): UsageLimitResumeInterruption => ({
    ...PRESSED,
    detectedAt: entry.detectedAt,
  });
  const checksOf = async (
    service: Scheduler,
    projectId?: string,
  ): Promise<ScheduledActivity[]> =>
    (await service.allActivities()).filter(
      ({ action }) =>
        action.type === 'worktree_session_prompt' &&
        action.resumeWhen === 'provider_usage_clear' &&
        (projectId === undefined || action.workspaceId === projectId),
    );
  const autoResume = (): Promise<typeof AutoResumeModule> =>
    import('../bots/bot-usage-auto-resume');
  const arm = async (
    service: Parameters<typeof AutoResumeModule.reconcileBotUsageAutoResume>[0],
  ): Promise<boolean> =>
    (await autoResume()).reconcileBotUsageAutoResume(service);
  const runNext = async (service: Scheduler, ids: string[]): Promise<void> => {
    const runAt = new Date(Date.now() + 50).toISOString();
    for (const id of ids)
      await service.update({
        id,
        schedule: { kind: 'one_time', runAt, timezone: 'local' },
      });
    await runDue(service);
  };
  const started = async (
    { automations }: App,
    run: (service: Scheduler) => Promise<void>,
  ): Promise<void> => {
    const service = scheduler(automations);
    await service.start();
    try {
      await run(service);
    } finally {
      service.stop();
    }
  };
  const holdClaude = async (resetsAt: number): Promise<void> =>
    markLimited(
      await import('../agents/ai-credits-quota-state'),
      'claude',
      resetsAt,
    );

  beforeEach(async () => {
    mockChat.tab = chatTab('shared-chat');
    await writeBotSettings(null);
  });

  it.each([
    ['an Orchestrator chat limited while the app runs', ORCH, false],
    [
      'a Bot chat whose provider cleared while the app was closed',
      BOT_CHAT,
      true,
    ],
  ])(
    'arms one usage check without reading usage, which continues it once: %s',
    async (_label, target, beforeStart) => {
      await inProcess(async (app) => {
        const entry = {
          ...limitedEntry(target),
          ...(beforeStart && { resetsAt: Date.now() + 2 * HOUR }),
        };
        const record = (): Promise<void> =>
          app.registry.recordUsageLimitedChat(entry);
        if (beforeStart) await record();
        await started(app, async (service) => {
          if (!beforeStart) await record();
          const [armed] = await eventually(
            () => checksOf(service),
            ({ length }) => length > 0,
          );
          expect(await checksOf(service)).toHaveLength(1);
          expect(armed?.action).toMatchObject({
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
            purpose: 'usage_limit_resume',
            usageResumeInterruption: bindingOf(entry),
            usageResumeArmedBy: 'bot_setting',
          });
          expect(
            await usageCheck(service, armed?.id ?? '').ended(),
          ).toMatchObject([{ status: 'success', manual: false }]);
          expect(mockChat.usageReads).toBe(1);
          await queue().flush();
          expect(mockChat.composerSends).toMatchObject([
            {
              request: {
                text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
                autoResume: { resendsUserMessage: false },
              },
            },
          ]);
          const sent = mockChat.composerSends[0]?.request;
          expect(sent?.attachmentPaths).toBeUndefined();
          expect(sent?.fileReferences).toBeUndefined();
          expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
        });
      });
    },
  );

  it('waits for the reset while its provider is still limited, reading and sending nothing', async () => {
    await inProcess(async (app) => {
      const resetsAt = Date.now() + 2 * HOUR;
      await holdClaude(resetsAt);
      await app.registry.recordUsageLimitedChat({
        ...limitedEntry(BOT_CHAT),
        resetsAt,
      });
      await started(app, async (service) => {
        const [armed] = await checksOf(service);
        expect(armed?.schedule).toEqual({
          kind: 'one_time',
          runAt: new Date(resetsAt).toISOString(),
          timezone: 'local',
        });
        expect(await usageCheck(service, armed?.id ?? '').runs()).toEqual([]);
        expect(mockChat.usageReads).toBe(0);
        expect(mockChat.composerSends).toEqual([]);
      });
    });
  });

  it('is armed once per limit: never again after its check was cancelled or turned off, or after a restart', async () => {
    const entry = limitedEntry(BOT_CHAT);
    await inProcess(async ({ registry, automations }) => {
      const service = scheduler(automations);
      await registry.recordUsageLimitedChat(entry);
      const claims: unknown[] = [];
      const cancelling = {
        create: async (
          ...[request, trusted]: Parameters<Scheduler['create']>
        ): ReturnType<Scheduler['create']> => {
          const [stop] = await registry.readUsageLimitedChats(true);
          claims.push(stop?.usageResumeAutoArmedAt);
          const created = await service.create(request, trusted);
          expect(await checksOf(service)).toHaveLength(1);
          await service.delete({
            id: (created.ok && created.activity?.id) || '',
            pendingUsageLimitResumeOnly: true,
          });
          return created;
        },
        wakeUsageResumeChecksIfClear: (): Promise<void> => Promise.resolve(),
      };
      await Promise.all([arm(cancelling), arm(cancelling)]);
      await registry.recordUsageLimitedChat(entry);
      await arm(cancelling);
      expect(claims).toEqual([expect.any(Number)]);
      expect(await checksOf(service)).toEqual([]);
    });
    await inProcess((app) =>
      started(app, async (service) => {
        expect(await checksOf(service)).toEqual([]);
        await writeBotSettings(SWITCH_OFF);
        const newer = { ...entry, detectedAt: Date.now() };
        await app.registry.recordUsageLimitedChat(newer);
        const request = checkRequest(BOT_CHAT, bindingOf(newer), HOUR);
        const clicked = await service.create(request);
        const id = (clicked.ok && clicked.activity?.id) || '';
        await service.update({ id, enabled: false });
        await writeBotSettings(null);
        await arm(service);
        const checks = await checksOf(service);
        expect(checks).toMatchObject([{ id, enabled: false }]);
        expect(checks[0]?.action).not.toHaveProperty('usageResumeArmedBy');

        const action = {
          ...request.action,
          usageResumeArmedBy: 'bot_setting',
        } as const;
        for (const forged of [
          service.create({ ...request, action }),
          service.update({ id, action }),
        ])
          expect(await forged).toMatchObject({ ok: false });
      }),
    );
  });

  it('is armed at the next check when its record couldn’t be read at first', async () => {
    await inProcess(async (app) => {
      const paths = await import('../lib/paths');
      const file = paths.getUsageLimitedChatsFilePath();
      await app.registry.recordUsageLimitedChat(limitedEntry(BOT_CHAT));
      const saved = await readFile(file, 'utf8');
      await writeFile(file, UNREADABLE);
      await started(app, async (service) => {
        expect(await checksOf(service)).toEqual([]);
        await writeFile(file, saved);
        expect(
          await eventually(
            async () => {
              await runDue(service);
              return checksOf(service);
            },
            ({ length }) => length > 0,
          ),
        ).toMatchObject([{ action: { chatId: BOT_CHAT.chatId } }]);
      });
    });
  });

  it('is not armed while its Bot’s setting is off or unreadable; turned off later, its check sends nothing and the notice shows it was refused', async () => {
    await inProcess(async ({ registry, automations }) => {
      const service = scheduler(automations);
      const entry = limitedEntry(BOT_CHAT);
      await registry.recordUsageLimitedChat(entry);
      for (const settings of [SWITCH_OFF, UNREADABLE]) {
        await writeBotSettings(settings);
        await arm(service);
        expect(await checksOf(service)).toEqual([]);
      }
      await writeBotSettings(null);
      await arm(service);
      const [armed] = await checksOf(service);
      const check = usageCheck(service, armed?.id ?? '');

      await writeBotSettings(SWITCH_OFF);
      await runNext(service, [check.id]);
      expect(await check.ended()).toMatchObject([
        { status: 'failure', error: USAGE_RESUME_REFUSAL_MESSAGES.turned_off },
      ]);
      expect(mockChat.composerSends).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toMatchObject([entry]);
      const key = {
        workspaceId: BOT_CHAT.projectId,
        worktreeId: BOT_CHAT.worktreeId,
        chatId: BOT_CHAT.chatId,
      };
      expect(
        await eventually(
          async () =>
            findStoppedUsageLimitCheck(
              await service.allActivities(),
              key,
              bindingOf(entry),
            ),
          (reason) => reason !== null,
        ),
      ).toBe('refused');
    });
  });

  it('loses only its own Bot’s automatic check when the setting is turned off, and gets one again when it is turned on', async () => {
    await inProcess(async (app) => {
      const { applyBotUsageResumeSetting } = await autoResume();
      await holdClaude(Date.now() + 2 * HOUR);
      const botId = botIdForProjectId(BOT_CHAT.projectId);
      if (botId === null) throw new Error('No Bot.');
      const entry = limitedEntry(BOT_CHAT);
      await app.registry.recordUsageLimitedChat(entry);
      await app.registry.recordUsageLimitedChat(limitedEntry(ORCH));
      const idle = scheduler(app.automations);
      await applyBotUsageResumeSetting(idle, botId);
      expect(await checksOf(idle)).toEqual([]);

      await started(app, async (service) => {
        const ids = async (projectId: string): Promise<string[]> =>
          (await checksOf(service, projectId)).map(({ id }) => id);
        const claimed = async (projectId: string): Promise<boolean> =>
          (await app.registry.readUsageLimitedChats(true)).some(
            (stop) =>
              stop.projectId === projectId &&
              stop.usageResumeAutoArmedAt !== undefined,
          );
        const set = async (settings: string | null): Promise<string[]> => {
          await writeBotSettings(settings);
          await applyBotUsageResumeSetting(service, botId);
          return ids(BOT_CHAT.projectId);
        };
        const others = await ids(ORCH.projectId);
        expect(others).toHaveLength(1);
        expect(await ids(BOT_CHAT.projectId)).toHaveLength(1);
        for (const settings of [SWITCH_OFF, UNREADABLE]) {
          expect(await set(settings)).toEqual([]);
          expect(await claimed(BOT_CHAT.projectId)).toBe(false);
        }
        expect(await ids(ORCH.projectId)).toEqual(others);
        expect(await claimed(ORCH.projectId)).toBe(true);

        const again = await set(null);
        expect(await checksOf(service, BOT_CHAT.projectId)).toMatchObject([
          { action: { usageResumeInterruption: bindingOf(entry) } },
        ]);
        expect(await claimed(BOT_CHAT.projectId)).toBe(true);
        expect(await set(UNREADABLE)).toEqual(again);

        expect(await set(SWITCH_OFF)).toEqual([]);
        const own = await service.create(
          checkRequest(BOT_CHAT, bindingOf(entry), HOUR),
        );
        expect(await set(SWITCH_OFF)).toEqual([
          own.ok ? own.activity?.id : undefined,
        ]);
        expect(mockChat.composerSends).toEqual([]);
      });
    });
  });

  it('stays manual with no account or after a week, and otherwise is armed as its Bot’s own owner', async () => {
    mockHosted.orgProjects = true;
    await inProcess(async ({ registry }) => {
      const requests: unknown[] = [];
      const entry = limitedEntry(BOT_CHAT);
      for (const stop of [
        { ...entry, usageResumeAccountEmail: undefined },
        { ...entry, detectedAt: Date.now() - 8 * 24 * HOUR },
        entry,
      ]) {
        expect(requests).toEqual([]);
        await registry.recordUsageLimitedChat(stop);
        await arm({
          create: (...request) => {
            requests.push(request);
            return Promise.resolve({ ok: false, error: 'Not saved.' });
          },
          wakeUsageResumeChecksIfClear: () => Promise.resolve(),
        });
      }
      expect(requests).toEqual([
        [
          expect.objectContaining({ executionContext: 'personal' }),
          { usageResumeArmedBySetting: true },
        ],
      ]);
    });
  });

  it('starts 10 seconds apart from another Bot’s, oldest limit first', async () => {
    await inProcess(async ({ registry, automations }) => {
      const service = scheduler(automations);
      await registry.recordUsageLimitedChat(limitedEntry(BOT_CHAT));
      await registry.recordUsageLimitedChat({
        ...limitedEntry(ORCH),
        detectedAt: Date.now() - 90_000,
      });
      await arm(service);
      const [older] = await checksOf(service, ORCH.projectId);
      const [newer] = await checksOf(service, BOT.projectId);
      const [first, second] = [older, newer].map((activity) =>
        usageCheck(service, activity?.id ?? ''),
      );
      await runNext(service, [second.id, first.id]);
      const [run] = await first.ended();
      expect(await second.runs()).toEqual([]);
      const gap =
        Date.parse((await second.activity())?.nextRunAt ?? '') -
        Date.parse(run?.startedAt ?? '');
      expect(gap).toBeGreaterThan(9_900);
      expect(gap).toBeLessThanOrEqual(10_000);
    });
  });
});

describe('an automation run whose workflow ended', () => {
  const EXECUTION = 'workflow-1';
  const NOT_PUBLISHED =
    "The shared artifact wasn't updated: the file or folder wasn't found in the run's workspace.";
  const binding: ScheduledActivity['artifactRepublish'] = {
    version: 1,
    accountId: 'owner',
    artifactId: 'artifact',
    grantId: 'grant',
    artifactTitle: 'Report',
  };
  const refusal = async (
    kind: 'unavailable' | 'conflict',
    message: string,
  ): Promise<Error> => {
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    return new CanopyOperationError({
      kind,
      message,
      retry: { kind: 'never' },
    });
  };

  type SendStep = Partial<ExecutionState['jobs'][string]['steps'][string]>;
  async function fixture(
    { automations }: App,
    linked: boolean,
  ): Promise<{
    service: Scheduler;
    port: typeof StoreRoute;
    run: ScheduledActivityRun;
    revoke: jest.SpiedFunction<typeof Grants.revokeArtifactRepublishGrant>;
    end: (
      status?: 'success' | 'failure',
      send?: SendStep,
      execution?: string,
    ) => Promise<void>;
    retry: () => Promise<void>;
  }> {
    const { disposeElectronDaemonConnections } =
      await import('../canopy-runtime/electron-daemon-access');
    await disposeElectronDaemonConnections();
    const { getAutomationsFilePath } = await import('../lib/paths');
    const port = await import('../lib/daemon-automation-store-route');
    const grants = await import('../automations/artifact-republish-grants');
    const now = new Date().toISOString();
    const run: ScheduledActivityRun = {
      id: 'run-1',
      activityId: 'routine',
      activityName: 'Routine',
      manual: true,
      scheduledFor: now,
      startedAt: now,
      status: 'running',
      ...(linked && { result: { pipelineExecutionId: EXECUTION } }),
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
    await writeFile(
      getAutomationsFilePath(),
      JSON.stringify({
        version: 1,
        updatedAt: now,
        activities: [
          activity,
          ...(linked
            ? [
                {
                  ...activity,
                  id: 'other',
                  action: { ...activity.action, pipelineSource: 'project' },
                  artifactRepublish: binding,
                },
              ]
            : []),
        ],
        recentRuns: [run],
      }),
    );
    const service = new automations.AutomationsService();
    service['discardLiveState']();
    expect((await service.list()).recentRuns[0]?.status).toBe('running');
    return {
      service,
      port,
      run,
      revoke: jest
        .spyOn(grants, 'revokeArtifactRepublishGrant')
        .mockResolvedValue('keep'),
      end: (status = 'success', send, execution = EXECUTION) =>
        service.settleWorkflowRun(execution, {
          version: 10,
          id: execution,
          status,
          jobs: send
            ? {
                run: {
                  status,
                  outputs: {},
                  steps: {
                    send: { status, outputs: {}, dynamic_env: {}, ...send },
                  },
                },
              }
            : {},
          pipeline_id: 'daily',
          pipeline_snapshot: { name: 'Daily', scope: ['directory'], jobs: {} },
          started_at: run.startedAt,
          cwd: root,
          env: {},
          inputs: {},
          job_definitions: send
            ? {
                run: {
                  physical_job_id: 'run',
                  logical_job_id: 'run',
                  name: 'run',
                  needs: [],
                  timeout_minutes: 5,
                  max_retries: 0,
                  continue_on_error: false,
                  steps: [
                    {
                      id: 'send',
                      uses: 'builtin/send-agent-message',
                      shell: 'bash',
                      timeout_minutes: 5,
                      continue_on_error: false,
                      skip_on_missing_action: false,
                    },
                  ],
                },
              }
            : {},
          job_groups: {},
          pending_pauses: [],
          status_reasons: [],
          initiator: { kind: 'automation', automationId: run.activityId },
        }),
      retry: async () => {
        await service.list();
        service['drainSettlementRetries']();
        await service['waitForRunHistoryWrites']();
      },
    };
  }

  it.each(['is refused', 'loses its reply', 'fails'])(
    'is reported once with its outcome when the first save %s',
    async (save) => {
      await inProcess(async (app) => {
        const { service, port, run, end, retry } = await fixture(app, false);
        const { getAppAdvisorWatcherService } =
          await import('../app-advisor/watchers');
        const reported = jest
          .spyOn(getAppAdvisorWatcherService(), 'handleAutomationRunEvent')
          .mockResolvedValue(undefined);
        const unread = await refusal('unavailable', 'Link read refused');
        const changed = await refusal('conflict', 'Revision changed');
        await end();
        service['discardLiveState']();
        jest.spyOn(port, 'readAutomationState').mockRejectedValueOnce(unread);
        await service['markRunAwaitingWorkflow'](
          run.activityId,
          run.id,
          EXECUTION,
          { result: { pipelineExecutionId: EXECUTION } },
        );
        expect(automationWorkPending([service])).toContain(
          'owed settlement workflow:workflow-1',
        );
        const commit = port.commitAutomationState;
        jest
          .spyOn(port, 'commitAutomationState')
          .mockImplementationOnce(async (input, edit) => {
            if (save === 'is refused') throw changed;
            if (save === 'loses its reply') await commit(input, edit);
            throw new Error('The save failed.');
          });
        await retry();
        expect(reported).not.toHaveBeenCalled();
        await retry();
        expect((await service.list()).recentRuns[0]?.status).toBe('success');
        service['discardLiveState']();
        await retry();
        await service.dispose();
        expect(automationWorkPending([service])).toEqual([]);
        expect(reported.mock.calls).toEqual([
          [
            expect.objectContaining({
              runId: run.id,
              status: 'success',
              dispatched: { pipelineExecutionId: EXECUTION },
            }),
          ],
        ]);
      });
    },
  );

  it.each([
    ['is saved', false],
    ['is saved but its reply is lost', true],
  ])(
    'drops another routine’s unused publishing grant once, only after its end %s',
    async (_label, replyLost) => {
      await inProcess(async (app) => {
        const { service, port, revoke, retry } = await fixture(app, true);
        revoke.mockResolvedValue('done');
        const bindingOf = async (): Promise<unknown> =>
          (await service.list()).activities.find(({ id }) => id === 'other')
            ?.artifactRepublish;
        const commit = port.commitAutomationState;
        let during: unknown;
        jest
          .spyOn(port, 'commitAutomationState')
          .mockImplementationOnce(async (input, edit) => {
            during = await bindingOf();
            const saved = await commit(input, edit);
            if (replyLost) throw new Error('Lost reply');
            return saved;
          });
        const settled = service.settleWorkflowRun(EXECUTION, 'missing');
        if (replyLost) {
          await expect(settled).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
          expect(revoke).not.toHaveBeenCalled();
          await retry();
        } else await settled;
        expect(during).toEqual(binding);
        expect(await bindingOf()).toBeUndefined();
        await service.dispose();
        expect(revoke).toHaveBeenCalledTimes(1);
        expect(revoke.mock.calls[0]?.[1]).toMatchObject({
          grantId: binding.grantId,
        });
      });
    },
  );

  it.each([
    ['its workflow', EXECUTION, undefined, 'failure'],
    ['its workflow, which then published', EXECUTION, EXECUTION, 'success'],
    ['a chat turn', undefined, undefined, 'failure'],
    ['a chat turn; its workflow published', undefined, EXECUTION, 'failure'],
    ['its workflow; a chat turn published', EXECUTION, null, 'failure'],
    ['a chat turn, then one published', undefined, null, 'success'],
    ['its workflow; another run published', EXECUTION, 'other', 'failure'],
  ] as const)(
    'fails with the reason when its shared artifact wasn’t updated by %s',
    async (_by, refusedIn, publishedIn, expected) => {
      await inProcess(async (app) => {
        const { service, run, end } = await fixture(app, true);
        const record = (
          execution: string | undefined,
          error: string | null,
          activityId = run.activityId,
        ): void =>
          service.recordRunArtifactRepublish(activityId, execution, error);
        record(undefined, NOT_PUBLISHED, 'other');
        record('another-workflow', NOT_PUBLISHED);
        record(refusedIn, NOT_PUBLISHED);
        if (publishedIn !== undefined) record(publishedIn ?? undefined, null);
        await end();
        const { recentRuns, activities } = await service.list();
        const settled = recentRuns.find(({ id }) => id === run.id);
        const failed = expected === 'failure';
        expect(settled?.status).toBe(expected);
        expect(settled?.failureReason).toBe(
          failed ? 'artifact_not_published' : undefined,
        );
        expect(settled?.error).toBe(failed ? NOT_PUBLISHED : undefined);
        if (failed)
          expect(
            activities.find(({ id }) => id === run.activityId),
          ).toMatchObject({
            failureCount: 1,
            lastResult: { status: 'failure', message: NOT_PUBLISHED },
          });
        const { executionNotPublished } =
          await import('../automations/run-republish-refusals');
        expect(executionNotPublished(EXECUTION)).toBe(
          failed ? NOT_PUBLISHED : undefined,
        );
        record(EXECUTION, null);
        expect(executionNotPublished(EXECUTION)).toBeUndefined();
        await service.dispose();
      });
    },
  );

  it('also fails when its artifact wasn’t updated before the run knew its workflow', async () => {
    await inProcess(async (app) => {
      const { service, run, end } = await fixture(app, false);
      service.recordRunArtifactRepublish(
        run.activityId,
        EXECUTION,
        NOT_PUBLISHED,
      );
      await service['markRunAwaitingWorkflow'](
        run.activityId,
        run.id,
        EXECUTION,
        { result: { pipelineExecutionId: EXECUTION } },
      );
      await end();
      expect((await service.list()).recentRuns[0]).toMatchObject({
        status: 'failure',
        error: NOT_PUBLISHED,
      });
      await service.dispose();
    });
  });

  describe('that sends a scheduled message', () => {
    const sendsMessages = async (): Promise<void> => {
      const owned = await import('../automations/owned-pipeline');
      jest.spyOn(owned, 'ownedPipelineId').mockReturnValue('daily');
    };
    const message = { chatId: 'chat-1', projectId: 'project-1' };
    const chatSend: SendStep['chat_send'] = {
      version: 1,
      address: { kind: 'project', taskId: 'task-1', ...message },
      userMessageId: 'message-1',
      state: 'sent',
      chatCreated: false,
      acceptedAt: '2026-12-26T09:00:00.000Z',
    };
    const uncertain: SendStep = {
      outputs: { state: 'unconfirmed', message_id: 'message-1' },
    };
    const doubt = { delivery: 'unconfirmed', attemptedMessageId: 'message-1' };
    const notSent: SendStep = { outputs: { state: 'not_sent' } };

    it('shows it as paused only while its run is', async () => {
      await inProcess(async (app) => {
        const { service, run } = await fixture(app, true);
        await sendsMessages();
        const shown = async (): Promise<ScheduledActivityRun | undefined> =>
          (await service.list()).recentRuns.find(({ id }) => id === run.id);
        await service.recordPausedChatSend(EXECUTION, true);
        expect(await shown()).toMatchObject({
          status: 'running',
          result: { pipelineExecutionId: EXECUTION, delivery: 'paused' },
        });
        await service.recordPausedChatSend(EXECUTION, false);
        expect((await shown())?.result).toEqual({
          pipelineExecutionId: EXECUTION,
        });
        await service.dispose();
      });
    });

    it.each<[string, SendStep, object]>([
      ['was not sent', notSent, { delivery: 'not_sent' }],
      ['may have been sent', uncertain, doubt],
      [
        'is in its chat without its turn',
        {
          outputs: { state: 'sent', message_id: 'message-1' },
          chat_send: chatSend,
        },
        { ...message, worktreeId: 'task-1', userMessageId: 'message-1' },
      ],
      ['failed with nothing recorded', {}, {}],
    ])(
      'says on the run and on its schedule that it %s, and why',
      async (_what, send, result) => {
        await inProcess(async (app) => {
          const { service, run, end } = await fixture(app, true);
          await sendsMessages();
          const error = 'The target chat is not available.';
          await end('failure', { ...send, error });
          const saved = { ...result, pipelineExecutionId: EXECUTION };
          const { activities, recentRuns } = await service.list();
          expect(recentRuns[0]).toMatchObject({ status: 'failure', error });
          expect(recentRuns[0]?.result).toEqual(saved);
          const archived = await service['archive'].findRun(
            run.activityId,
            run.id,
          );
          expect(archived?.result).toEqual(saved);
          expect(
            activities.find(({ id }) => id === run.activityId)?.lastResult,
          ).toMatchObject({ status: 'failure', message: error, result: saved });
          await service.dispose();
        });
      },
    );

    it('remembers that an earlier run may have sent it, until a run sends it', async () => {
      await inProcess(async (app) => {
        const { service, run, end } = await fixture(app, true);
        await sendsMessages();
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
              Date.parse(run.startedAt) + (minute += 1) * MINUTE,
            ).toISOString(),
            result: { pipelineExecutionId: id },
          }));
          await service['persistAndNotify'](file);
        };
        const last = async (): Promise<unknown> =>
          (await service['ensureFile']()).activities.find(
            ({ id }) => id === run.activityId,
          )?.lastResult;
        const refusedAfterDoubt = {
          result: { delivery: 'not_sent' },
          unconfirmedSend: doubt,
        };

        await start('doubted');
        await end('failure', uncertain, 'doubted');
        expect(await last()).toMatchObject({ result: doubt });
        await start('refused');
        await end('failure', notSent, 'refused');
        expect(await last()).toMatchObject(refusedAfterDoubt);
        await start('refused-by-service');
        await service['completeRun'](run.activityId, 'refused-by-service', {
          status: 'failure',
          error: 'The target chat is not available.',
          result: { delivery: 'not_sent' },
        });
        service['discardLiveState']();
        expect(await last()).toMatchObject(refusedAfterDoubt);
        await start('sent');
        await end('success', {}, 'sent');
        expect(await last()).toMatchObject({ status: 'success' });
        expect(await last()).not.toHaveProperty('unconfirmedSend');

        await start('late', 'refused-first');
        await end('failure', notSent, 'refused-first');
        expect(await last()).not.toHaveProperty('unconfirmedSend');
        await end('failure', uncertain, 'late');
        expect(await last()).toMatchObject(refusedAfterDoubt);
        await service.dispose();
      });
    });
  });

  it('keeps its own failure over an artifact’s, and the artifact’s through a save that has to be retried', async () => {
    await inProcess(async (app) => {
      const { service, run, end } = await fixture(app, true);
      service.recordRunArtifactRepublish(
        run.activityId,
        EXECUTION,
        NOT_PUBLISHED,
      );
      await end('failure');
      const [settled] = (await service.list()).recentRuns;
      expect(settled?.status).toBe('failure');
      expect(settled?.failureReason).toBeUndefined();
      expect(settled?.error).toBeUndefined();
      await service.dispose();
    });
    await inProcess(async (app) => {
      const { service, run, end, retry } = await fixture(app, true);
      service.recordRunArtifactRepublish(
        run.activityId,
        EXECUTION,
        NOT_PUBLISHED,
      );
      jest
        .spyOn(service['archive'], 'appendRun')
        .mockRejectedValueOnce(await refusal('unavailable', 'Archive refused'));
      await expect(end()).rejects.toThrow('Archive refused');
      await retry();
      expect((await service.list()).recentRuns[0]).toMatchObject({
        status: 'failure',
        failureReason: 'artifact_not_published',
        error: NOT_PUBLISHED,
      });
      await service.dispose();
    });
  });
});

describe('the saved list of usage-limited chats', () => {
  const target: UsageLimitedChatTarget = {
    ...BOT,
    chatId: 'chat-daemon-registry',
  };
  const entryFor = (chatId: string): UsageLimitedChatEntry =>
    limitedEntry({ ...target, chatId });
  const file = (suffix = ''): string =>
    join(root, `usage-limited-chats.json${suffix}`);
  const GRANTS = '.authentication-grants.json';
  const nothingWritten = async (): Promise<void> => {
    for (const suffix of ['', GRANTS, '.authentication-resume-claims.json'])
      await expect(readFile(file(suffix), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
  };
  const open = (): Promise<typeof RegistryModule> =>
    import('../lib/usage-limited-chats-registry');
  const rejectsWith = async (
    calls: Promise<unknown>[],
    payload: object,
  ): Promise<void> => {
    for (const settled of await Promise.allSettled(calls))
      expect(settled).toMatchObject({
        status: 'rejected',
        reason: { payload },
      });
  };

  afterEach(() => {
    usageLimitDaemon.reset();
  });

  it('is never written by the app itself: without the background service nothing is saved, and claims and grants fail', async () => {
    usageLimitDaemon.reachable = false;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const registry = await open();
    await registry.recordUsageLimitedChat(limitedEntry(target));
    await registry.clearUsageLimitedChat(target);
    expect(await registry.readUsageLimitedChats()).toEqual([]);
    await rejectsWith([registry.readUsageLimitedChats(true)], {
      kind: 'unavailable',
      code: 'core.agent.usageLimit.unavailable',
    });
    await rejectsWith(
      [
        registry.claimUsageResumeAutoArm(
          target,
          { detectedAt: 1, userMessageId: 'user-1' },
          2,
        ),
        registry.recordCodexAuthenticationGrant('attempt-1', 'fingerprint'),
        registry.claimCodexAuthenticationResume('claim-1'),
      ],
      { kind: 'unavailable' },
    );
    expect(usageLimitDaemon.sent).toEqual([]);
    await nothingWritten();
  });

  it.each(['window', 'cli'] as const)(
    'is closed to a %s caller, which can neither read nor write it',
    async (caller) => {
      usageLimitDaemon.caller = caller;
      const registry = await open();
      const refusal = { kind: 'permission_denied' };
      await rejectsWith([registry.readUsageLimitedChats(true)], refusal);
      await rejectsWith(
        [registry.recordInterruptedChats([limitedEntry(target)])],
        refusal,
      );
      await rejectsWith(
        [registry.recordCodexAuthenticationGrant('attempt-1', 'fingerprint')],
        refusal,
      );
      expect(usageLimitDaemon.sent).toEqual([
        'core.agent.usageLimit.list',
        'core.agent.usageLimit.recordInterrupted',
        'core.agent.usageLimit.recordCodexAuthenticationGrant',
      ]);
      await nothingWritten();
    },
  );

  it('keeps every good record beside a malformed one, and saves records with an empty optional ID', async () => {
    await writeFile(
      file(),
      JSON.stringify({
        version: 1,
        entries: [
          { ...entryFor('other'), projectId: '' },
          { ...entryFor('long'), usageResumeAccountEmail: 'x'.repeat(600) },
          limitedEntry(target),
        ],
      }),
    );
    const registry = await open();
    const chats = async (): Promise<string[]> =>
      (await registry.readUsageLimitedChats(true)).map(({ chatId }) => chatId);
    expect(await chats()).toEqual([target.chatId]);
    await registry.recordUsageLimitedChat({
      ...entryFor('empty-turn'),
      interruptedUserMessageId: '',
      accountProxyConnectionId: '',
    });
    const resumeReason = 'app_shutdown';
    await registry.recordInterruptedChats([
      { ...entryFor('quit-a'), resumeReason, interruptedUserMessageId: '' },
      { ...entryFor('quit-b'), resumeReason, accountProxyConnectionId: '' },
    ]);
    expect(new Set(await chats())).toEqual(
      new Set([target.chatId, 'empty-turn', 'quit-a', 'quit-b']),
    );
  });

  it('is reported as unreadable, not as empty, when its file is broken', async () => {
    await writeFile(file(), '{"version":1,"entries":[');
    const registry = await open();
    await rejectsWith([registry.readUsageLimitedChats(true)], {
      kind: 'unavailable',
      code: 'core.agent.usageLimit.unreadable',
      retry: { kind: 'never' },
    });
    expect(await registry.readUsageLimitedChats()).toEqual([]);
  });

  it('applies a clear after the record it follows, even when that record is slow', async () => {
    const registry = await open();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    usageLimitDaemon.beforeSend = ({ operation }): Promise<void> => {
      if (operation !== 'core.agent.usageLimit.record')
        return Promise.resolve();
      reached.resolve();
      return release.promise;
    };
    const recorded = registry.recordUsageLimitedChat(limitedEntry(target));
    const cleared = registry.clearUsageLimitedChat(target);
    try {
      await reached.promise;
      await pause(50);
      expect(usageLimitDaemon.sent).toEqual(['core.agent.usageLimit.record']);
    } finally {
      release.resolve();
      await Promise.all([recorded, cleared]);
    }
    expect(usageLimitDaemon.sent).toEqual([
      'core.agent.usageLimit.record',
      'core.agent.usageLimit.clear',
    ]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  });

  it('is read from an older version’s file and carried on, and is not written while another process owns it', async () => {
    const { createUsageLimitedChatsStore } =
      await import('@canopy/core-runtime/node/chat/usage-limited-chats-store');
    const { STORAGE_OWNERSHIP, StorageWriteRefusedError } =
      await import('@canopy/core-runtime/storage');
    const old = JSON.stringify({ version: 1, entries: [limitedEntry(target)] });
    await writeFile(file(), old);
    const registry = await open();
    expect(await registry.readUsageLimitedChats(true)).toMatchObject([target]);

    const ids = ['usage_limited_chats', 'usage_limit_resume_authorizations'];
    const owned = STORAGE_OWNERSHIP.filter(({ id }) => ids.includes(id));
    expect(owned.map(({ currentWriters }) => currentWriters)).toEqual([
      ['daemon'],
      ['daemon'],
    ]);
    const refused = createUsageLimitedChatsStore({
      dataRoot: root,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      rows: [
        ...STORAGE_OWNERSHIP.filter(({ id }) => !ids.includes(id)),
        ...ids.map((id): StorageOwnershipRow => ({
          id,
          transitionOwner: 'legacy',
          currentWriters: ['electron_main'],
          schemaVersion: 1,
          backupPolicy: 'none',
        })),
      ],
    });
    for (const write of [
      refused.record({
        ...target,
        provider: 'claude',
        detectedAt: 9,
        workspaceName: '',
        chatTitle: '',
      }),
      refused.recordCodexAuthenticationGrant('attempt-1', 'fingerprint'),
    ])
      await expect(write).rejects.toBeInstanceOf(StorageWriteRefusedError);
    expect(await readFile(file(), 'utf8')).toBe(old);
    await expect(readFile(file(GRANTS), 'utf8')).rejects.toThrow('ENOENT');

    await registry.recordUsageLimitedChat({
      ...limitedEntry(target),
      detectedAt: 7,
      interruptedUserMessageId: 'user-7',
    });
    const claim = (at: number): Promise<boolean> =>
      registry.claimUsageResumeAutoArm(
        target,
        { detectedAt: 7, userMessageId: 'user-7' },
        at,
      );
    expect([await claim(8), await claim(9)]).toEqual([true, false]);
    await registry.recordCodexAuthenticationGrant('attempt-1', 'fingerprint');
    expect(
      await registry.hasCodexAuthenticationGrant('attempt-1', 'fingerprint'),
    ).toBe(true);
    await registry.clearUsageLimitedChat(target);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  });
});

it('offers Start now for messages held for memory only while the oldest isn’t being edited', async () => {
  const { createEmptyTab } =
    await import('../../renderer/src/stores/chat/tab-utils');
  const { toActiveComposerView } =
    await import('../../renderer/src/components/chat/types');
  const startsAt = (lock: Partial<QueuedChatMessage>): number | undefined => {
    const view = toActiveComposerView({
      ...createEmptyTab(),
      queuedMessages: [
        { text: 'first', waitingReason: 'memory', ...lock },
        { text: 'second', waitingReason: 'memory' },
      ],
    });
    expect(view.queuedMemoryHeldCount).toBe(2);
    return view.queuedMemoryHeldOldestIndex;
  };
  expect(startsAt({})).toBe(0);
  expect(startsAt({ editLocked: true })).toBeUndefined();
  expect(startsAt({ forceLocked: true })).toBeUndefined();
});

it('offers Start now for messages that wait behind a sign-in, which stops the chat to send them', async () => {
  await inDom(async (container) => {
    let resumeReason = 'provider_sign_in';
    const list = jest.fn(() =>
      Promise.resolve([{ chats: [{ ...WORKTREE_CHAT, resumeReason }] }]),
    );
    const cancel = jest.fn(() => Promise.resolve({}));
    Object.assign(window, {
      api: { listUsageLimitedIdleChats: list, chat: { cancel } },
    });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { QueuedMessagesStallNotice } =
      await import('@canopy/ui-shared/components/chat');
    const Queue = ({ waits }: { waits: boolean }): ReactNode => {
      const onStartNow = useSignInQueueHold(WORKTREE_CHAT, 'codex', waits);
      return onStartNow === null
        ? null
        : createElement(QueuedMessagesStallNotice, {
            stall: SIGN_IN_HOLD_STALL,
            message: SIGN_IN_HOLD_MESSAGE,
            onStartNow,
          });
    };
    const root = createRoot(container);
    const show = (waits: boolean): Promise<void> =>
      act(async () => {
        root.render(createElement(Queue, { waits }));
        await Promise.resolve();
      });
    const button = (): HTMLButtonElement | null =>
      container.querySelector('button');

    await show(false);
    expect(list).not.toHaveBeenCalled();
    await show(true);
    expect(list).toHaveBeenCalledWith({
      provider: 'codex',
      target: WORKTREE_CHAT,
    });
    expect(container.textContent).toContain('A login paused this chat.');
    expect(button()?.textContent).toContain('Start now');
    await act(async () => {
      button()?.click();
      await Promise.resolve();
    });
    expect(cancel.mock.calls).toEqual([[WORKTREE_CHAT]]);
    await show(false);
    expect(button()).toBeNull();
    resumeReason = 'usage_limit';
    await show(true);
    expect(list).toHaveBeenCalledTimes(2);
    expect(button()).toBeNull();
    act(() => {
      root.unmount();
    });
  });
});

describe('the timer of a reply that was running when the window reloaded', () => {
  type Message = ChatTab['messages'][number];
  type Block = Message['blocks'][number];
  const AT = 1_700_000_000_000;
  const timer = (startedAt: number, completedAt: number | null): Block => ({
    type: 'turn_timer',
    startedAt,
    completedAt,
  });
  const LIVE = timer(AT, null);
  const LOCAL = timer(AT - 20, null);
  const SAVED = timer(AT, AT + 9_000);
  const message = (
    id: string,
    role: Message['role'],
    block: Block,
  ): Message => ({ id, role, timestamp: AT, blocks: [block] });

  beforeAll(async () => {
    await Promise.all([
      import('../../renderer/src/stores/chat/tab-utils'),
      import('../../renderer/src/components/chat/types'),
      import('../canopy-runtime/daemon-chat-view'),
      import('@canopy/protocol/canopy-core'),
    ]);
  }, 60_000);

  it.each<[string, string, Block[], string | undefined, Block | undefined]>([
    ['runs on while it starts', 'starting', [LIVE], 'prompt', undefined],
    ['runs on while it streams', 'streaming', [LIVE], undefined, undefined],
    [
      'runs on while it waits for an answer',
      'awaiting_input',
      [LIVE],
      undefined,
      undefined,
    ],
    ['runs on while it finishes', 'completing', [LIVE], undefined, undefined],
    ['is gone once it is over', 'completed', [], undefined, undefined],
    ['is not doubled by a saved one', 'streaming', [SAVED], undefined, SAVED],
    ['is not doubled by its own', 'streaming', [LOCAL], undefined, LOCAL],
  ])('%s', async (_case, status, timers, starting, other) => {
    const { createEmptyTab } =
      await import('../../renderer/src/stores/chat/tab-utils');
    const { toActiveTranscriptView } =
      await import('../../renderer/src/components/chat/types');
    const { daemonChatSnapshot } =
      await import('../canopy-runtime/daemon-chat-view');
    const { CoreChatSnapshotGetResultSchema } =
      await import('@canopy/protocol/canopy-core');
    const text: Block = { type: 'text', text: 'Run it' };
    const empty = createEmptyTab();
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
            activeTurnId: 'prompt',
            activeTurnStartedAt: AT,
          },
        },
      }),
      { forWindow: true },
    );
    const view = toActiveTranscriptView(
      {
        ...empty,
        messages: [
          message('prompt', 'user', text),
          message('reply', 'assistant', text),
          ...(other === SAVED ? [message('saved', 'system', SAVED)] : []),
        ],
        ...(other === LOCAL && {
          pendingTurn: {
            userMessageId: 'prompt',
            timerMessage: message('local', 'system', LOCAL),
          },
        }),
      },
      runtimeByChatId[empty.id],
    );
    expect([
      view.messages.flatMap(({ blocks }) =>
        blocks.filter(({ type }) => type === 'turn_timer'),
      ),
      view.startingTurnUserMessageId,
    ]).toEqual([timers, starting]);
  });
});
