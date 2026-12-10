/**
 * CAN-8413: the usage-limit notice of an Orchestrator or Bot chat. The notice
 * reads its own chat's recorded interruption and reset through
 * `usage-limited-chats:list` with `target`
 * (IPC_CHANNELS.listUsageLimitedIdleChats). The account-change listing leaves
 * these chats out, so before the fix the notice found no interruption, its
 * Resume said usage couldn't be checked, and a composer that missed main's
 * live event showed no reset time.
 *
 * The interruption here comes from a watcher wake, as Orchestrator turns
 * often do. A Bot's record is read only under the Bot admission a send from
 * the chat runs (the Bots experiment on, an active Bot, a scope of its own),
 * and the read-only legacy Orchestrator slot offers none. Main creates only
 * a usage check bound to the interruption for these chats (CAN-8505); its
 * run starts the resume now through the same send, or, when the chat is busy,
 * sends and queues nothing, skips the run and waits again, with one resume
 * prompt per interruption. The notice's Resume creates that check when a read
 * doesn't show usage clear, at a known reset too, and reads it back as the
 * pending check (the renderer's `usageLimitResumeScheduleRequest` and
 * `findPendingUsageLimitResume`). The notice's own
 * Resume through `usage-limited-chats:resume`
 * (IPC_CHANNELS.resumeUsageLimitedChats) is an ordinary send (CAN-8555): the
 * composer's send for these chats, into the real chat queue, which starts it
 * now or after the running turn, and the notice clears once main accepts it.
 * Every other resume is refused, and then the notice and its guidance to send
 * a message stay. A reply that sends nothing states only what the app
 * confirmed (the renderer's `usageLimitResumeClickReply`): "has reset" after
 * a read shows usage clear, a known reset still ahead, and otherwise that it
 * couldn't confirm the reset (a table over every plan and notice reset). The
 * read leaves out a chat whose turn runs: an Orchestrator or Bot chat's
 * Resume then goes on with the interruption its notice showed and queues
 * behind the turn, while a worktree chat's is busy (the renderer's
 * `usageLimitResumeReadReply`). Every harness resumes; only a
 * terminal-interface chat is told to send a message. Only the provider
 * boundary is stubbed: the account's usage read and the turn a send would
 * start (the composer's send writes to a real chat queue whose provider
 * dispatch is recorded), plus the Labs switch, the saved Bot records and the
 * Bot memory mark.
 * Every writer of a chat's notice names the interruption it acts on (main's
 * interrupted turn, CAN-8555 I2/I3), in main's saved tab and in every
 * window, a dismissal follows the interruption it dismissed, and the
 * composer renders the notice from one decision. The interruption is a value
 * captured at the click, with the offer it showed and the composer it was
 * pressed in.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import { USAGE_RESUME_FRESHNESS_MS } from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import {
  USAGE_RESUME_INELIGIBLE,
  type UsageResumeCheck,
  type UsageResumeQualification,
} from '../automations/usage-limit-resume-gate';
import type * as ResumeModule from '../ipc/usage-limited-chats';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';
import type * as AutomationsModule from '../automations/service';
import type * as PathsModule from '../lib/paths';
import type * as LockModuleNamespace from '../agents/provider-usage-lock';
import type * as GateModule from '../automations/usage-limit-resume-gate';
import type {
  NativeUsageReader,
  UsageLockProbeResult,
} from '../agents/provider-usage-lock';
import type * as LatchModuleNamespace from '../agents/ai-credits-quota-state';
import type * as NativeAccountModuleNamespace from '../agents/native-account-change';
import type * as PipelineQuotaLatchModuleNamespace from '../pipelines/pipeline-quota-latch';
import type { BotRunUsageResumeDeps } from '../pipelines/bot-run-usage-resume';
import type {
  ExecutionState,
  PipelineStatusReason,
} from '@canopy/execution-engine/types/pipeline';
import type * as MemorySessionModule from '../bots/memory-session';
import type * as BannerStoreModule from '../../renderer/src/stores/aiCreditsBannerStore';
import type * as TabUtilsModule from '../../renderer/src/stores/chat/tab-utils';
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

// The Labs switch and the saved Bot records, read by the Bot admission.
const mockBots: { experimentOn: boolean; records: Record<string, unknown>[] } =
  { experimentOn: true, records: [] };
jest.mock('../bots/gate', () => ({
  isBotsExperimentEnabled: (): boolean => mockBots.experimentOn,
}));
jest.mock('../bots/registry-store', () => ({
  getBotRegistryStore: (): unknown => ({
    load: (): Promise<void> => Promise.resolve(),
    loadForRead: (): Promise<void> => Promise.resolve(),
    snapshot: (): readonly unknown[] => mockBots.records,
  }),
}));

const mockChat: {
  tab: PersistedChatTab | undefined;
  /** Turns a send would have started. */
  sent: { target: UsageLimitedChatTarget; userMessageId: string }[];
  usageClear: boolean;
  /** Provider usage reads. */
  usageReads: number;
  /** Composer sends of these chats. */
  composerSends: { request: ChatSendMessageRequest }[];
  /** Messages marked as typed by the person in this computer's window. */
  personMarked: string[];
  /** Clears of the chat's saved notice. */
  bannerClears: number;
  /** The chat's committed `:accepted` receipts. */
  acceptedMutations: string[];
  /** Runs once when a chat's saved runtime is restored. */
  onRecover: (() => void) | undefined;
  /** Runs during the usage read, as a concurrent send would. */
  duringUsageRead: (() => Promise<void>) | undefined;
  /** Runs once during the next page read of the chat's tab. */
  duringTabPageRead: (() => Promise<void>) | undefined;
  /** Runs once the composer's send has written to the queue. */
  afterSend: ((request: ChatSendMessageRequest) => Promise<void>) | undefined;
  /** Chats whose managed Claude Code terminal runs a turn (CAN-8505). */
  terminalTurns: Set<string>;
  /** Live provider sessions; a turn runs where `turnActive` is set. */
  activeSessions: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    turnActive: boolean;
  }[];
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
};
// The chat queue the composer's send writes to: the real queue, with the
// provider turn it starts recorded.
const mockQueue: {
  harness: QueueHarness | undefined;
  /** The harness queue's busy refusal, as one module in production. */
  busyError: unknown;
} = { harness: undefined, busyError: undefined };

/** Overrides a few exports and reads every other one lazily, for import cycles. */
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

// Diagnostics only; its background writes would race the scratch root's removal.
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

// The provider usage read is the one outside input: clear or still limited.
// The scheduler's batch check reads it the same way.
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

jest.mock('../agents/session-manager', () =>
  mockPartially('../agents/session-manager', {
    getAllActiveSessionInfos: (): readonly object[] => mockChat.activeSessions,
  }),
);

// The person's marks are recorded and kept in the real store, which the Bot
// memory gate reads.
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

// The chat's committed receipts, read by a Resume to find its own prompt in
// the transcript.
jest.mock('../services/chat-state-service', () =>
  mockPartially('../services/chat-state-service', {
    getChatStateService: (): object => ({
      hasMutation: (_scope: unknown, mutationId: string): Promise<boolean> =>
        Promise.resolve(mockChat.acceptedMutations.includes(mutationId)),
      // Restores the chat's saved queue rows, as after a restart.
      recoverHostRuntime: (): Promise<object> => {
        mockChat.onRecover?.();
        mockChat.onRecover = undefined;
        return Promise.resolve({ tabs: [] });
      },
    }),
  }),
);

// The Resume reads the same chat queue the composer's send writes to.
jest.mock('../services/chat-queue-service', () =>
  mockPartially('../services/chat-queue-service', {
    getChatQueueService: (): unknown => {
      if (!mockQueue.harness) throw new Error('No chat queue.');
      return mockQueue.harness.service;
    },
    // The app modules load in isolation; the queue they read is the
    // harness's, so its refusal class is too (CAN-8505).
    get ChatTurnBusyError(): unknown {
      return mockQueue.busyError;
    },
  }),
);

// The provider turn a send would start. The composer's send for these chats
// writes its row to the chat queue, which starts it now or after the turn.
jest.mock('../services/chat-service', () =>
  mockPartially('../services/chat-service', {
    buildExistingTabDispatchOptions: (): Promise<object> =>
      Promise.resolve(
        mockChat.tab?.interfaceMode
          ? { interfaceMode: mockChat.tab.interfaceMode }
          : {},
      ),
    dispatchLocalWorktreeChatMessage: async (
      request: ChatSendMessageRequest,
      _canCommit?: unknown,
      _remoteSend?: boolean,
      startNowOnly?: true,
    ): Promise<void> => {
      mockChat.composerSends.push({ request });
      if (!mockQueue.harness) throw new Error('No chat queue.');
      // A usage check's send starts now or is refused (CAN-8505).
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

// The live state of a chat's managed Claude Code terminal (CAN-8505).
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

// Writable chats: each lives in one of its Bot's Work Entries.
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
// The read-only legacy Orchestrator slot.
const LEGACY_ORCHESTRATOR = {
  projectId: 'app-advisor',
  worktreeId: 'global',
  chatId: 'legacy-chat',
};
const WATCHER_TURN = 'watcher-1f2e3d';
// A click in this computer's own window.
const LOCAL_WINDOW = { remote: false } as const;
// A click on a paired Remote Control device.
const PAIRED_CONTROLLER = { remote: true } as const;
const ACCOUNT = 'person@example.test';
const RESETS_AT = Date.UTC(2026, 10, 30, 15, 0, 0);

let root: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;

beforeEach(async () => {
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
  mockQueue.harness = createQueueHarness();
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
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

interface App {
  resume: typeof ResumeModule;
  registry: typeof RegistryModule;
  automations: typeof AutomationsModule;
}

/** Each Bot's Work Entry registry holds its chat's scope. */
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

async function inProcess<T>(run: (app: App) => Promise<T>): Promise<T> {
  let outcome: { value: T } | undefined;
  await jest.isolateModulesAsync(async () => {
    const paths = await import('../lib/paths');
    const uninstallRowSource = paths.installDesktopWorktreeRowSource();
    try {
      await writeWorkEntries(paths);
      outcome = {
        value: await run({
          resume: await import('../ipc/usage-limited-chats'),
          registry: await import('../lib/usage-limited-chats-registry'),
          automations: await import('../automations/service'),
        }),
      };
    } finally {
      uninstallRowSource();
    }
  });
  if (!outcome) throw new Error('The app process returned no result.');
  return outcome.value;
}

/** The chat's watcher-woken turn hit Claude's usage limit. */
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

describe.each([
  ['an Orchestrator chat', ORCHESTRATOR],
  ['a Bot chat', BOT],
])('CAN-8413 Resume on the usage-limit notice in %s', (_label, target) => {
  it('reads the chat’s own interruption and reset by target', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);

      // The account-change listing still leaves these chats out.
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

      // Another provider's notice finds nothing for this chat.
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

      // A usage check bound to the interruption is created; a plain timed
      // resume is not.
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

  it('CAN-8505 the notice’s Resume creates that usage check, at a known reset too, once, and shows it as pending', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry, automations }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      const interruption = await shownInterruption(resume);
      const service = new automations.AutomationsService();
      const now = Date.now();
      const resetAhead = new Date(now + 2 * 60 * 60_000).toISOString();
      // A fresh read of the interrupted account, used up until a known reset.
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
      // A failed usage refresh: usage isn't known clear, so a check plan.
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
        // The click goes on to create (no reply), outside the terminal
        // interface; a terminal-interface chat replies and creates nothing.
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
        // A second click, a second window or a retry after a lost reply
        // finds the same check.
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
        // The notice's own selection shows it as the pending usage check.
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

  /** The interruption the notice shows, read back by target. */
  async function shownInterruption(
    resume: App['resume'],
  ): Promise<UsageLimitResumeInterruption> {
    const [chat] = (
      await resume.handleListUsageLimitedIdleChats({
        provider: 'claude',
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

  // CAN-8555 (Option A): the notice's Resume is an ordinary send of the
  // resume prompt, as in a worktree chat.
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

      // The composer's send, never the worktree send; one turn, started now.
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
      // The usage was read once, and the record is cleared.
      expect(mockChat.usageReads).toBe(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
    });
  });

  it('CAN-8555 queues a busy chat’s resume behind its turn, clears the record on acceptance, and runs it after the turn', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      await registry.recordUsageLimitedChat(limitedEntry(target));
      // Clicked while the interrupted turn is still finishing: main's read
      // keeps the running chat's record, so the click queues.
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
      // Accepted into the queue: nothing started, the record is cleared.
      expect(queue().dispatches).toEqual([]);
      const queued = queue()
        .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
        .flatMap((snapshot) => snapshot.queue);
      expect(queued).toHaveLength(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);

      // The running turn ends: the resume runs after it, once.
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
      // An unbound resume, as account-change or sign-in recovery sends.
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
        ),
      ).toEqual(refused);
      // A click on a notice whose interruption was replaced.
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
      // The provider account is limited again.
      mockChat.usageClear = false;
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
        ),
      ).toEqual(refused);
      mockChat.usageClear = true;
      mockChat.usageReads = 0;
      // Sergii's option (a): a paired Remote Control device's Resume, before
      // any read, changes no driver; the notice keeps asking for a message.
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
      // A terminal-backed chat keeps asking for a message, before any read.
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

  // CAN-8505: the usage check bound to the interruption resumes these chats
  // through the same send, which starts now or reports the chat busy.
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

  /** The app's scheduler, with no windows. */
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
    return service;
  };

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
      // One prompt per interruption, never the run's own id.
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
        // Nothing started, nothing queued, the record and notice stay.
        expect(queue().dispatches).toEqual([]);
        expect(
          queue()
            .service.getWorktreeSnapshots(target.projectId, target.worktreeId)
            .flatMap((snapshot) => snapshot.queue),
        ).toEqual([]);
        expect(mockChat.bannerClears).toBe(0);
        expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);

        // The turn ends: the next run sends the same prompt, once.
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
      // One scheduler tick, and the run it dispatched once it ends.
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

      // Busy at clear, and the person saves a new run time during the run.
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
      // Nothing was sent or queued; the check waits for the saved time.
      expect(queue().dispatches).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
      expect(await activity()).toMatchObject({
        enabled: true,
        schedule: { runAt: edited },
        nextRunAt: edited,
      });

      // The turn ends before the saved time: the chat resumes with one
      // prompt.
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

      // Turned off while its run reads usage: it stays off.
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

  // Sergii's option (a), 2026-12-03: a Resume is never the person's message,
  // even when clicked in this computer's own window. A resumed Bot turn runs
  // without Bot memory; the person's next typed message has it as usual.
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
        // The person typed the interrupted prompt in this window.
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
        // The turn it starts is not the person's, so it has no Bot memory.
        memory.recordBotChatDispatchOrigin(dispatched);
        const botId = botIdForProjectId(target.projectId);
        if (botId)
          expect(memory.isLocalPersonBotChatTurn({ ...target, botId })).toBe(
            false,
          );
      });
    },
  );

  // The final admission takes every value in its last await and compares
  // them with no await before the send (rule B). A change that lands while
  // those reads run is seen.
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
        // The change lands during the final registry read, which follows the
        // usage read.
        const readRegistry = registry.readUsageLimitedChats;
        let armed = false;
        // Restored below: a spy left in place keeps this test's module graph.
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

  // Every read of the final admission is checked once the slowest one has
  // settled (rule B): a change that lands after the registry or mode read
  // resolved, while the tab page read is still pending, is seen.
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
        // Restored below: a spy left in place keeps this test's module graph.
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
          // The final page read waits until the registry read beside it has
          // resolved, then the change lands.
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
      // Two clicks at once: one claims the chat, the other is refused.
      const results = await Promise.all([
        resume.handleResumeUsageLimitedChats(request, () => null),
        resume.handleResumeUsageLimitedChats(request, () => null),
      ]);
      expect(results.map((result) => result.resumedCount).sort()).toEqual([
        0, 1,
      ]);
      // A later click on the same notice finds the interruption resumed.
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
      // Sent, but Stop let it go before the queue took it: nothing runs or
      // waits, and the notice still offers the same interruption.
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

  // Rule A: a Resume's driver effect is the composer's, written before the
  // send and never undone. A Resume never marks the person's message.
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
      // The person typed the interrupted prompt in this window.
      memory.markLocalPersonBotMessage({
        ...target,
        userMessageId: WATCHER_TURN,
      });
      mockChat.personMarked = [];
      // While the Resume's send prepares, the person types a message on this
      // computer: the composer makes this computer the driver.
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
      // Stop let the Resume go; the later sender stays the driver, as after
      // a typed message Stop cancels, and the record and notice stay.
      expect(drivers.chatDriver(target.chatId)).toBeNull();
      expect(mockChat.personMarked).toEqual([]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([entry]);
      expect(mockChat.bannerClears).toBe(0);
      expect(await shownInterruption(resume)).toEqual(interruption);

      // A paired controller's turn that reuses the person's marked id is not
      // the person's.
      const botId = botIdForProjectId(target.projectId);
      if (!botId) throw new Error('Not a Bot chat.');
      memory.recordBotChatDispatchOrigin({
        ...target,
        userMessageId: WATCHER_TURN,
        remoteInput: true,
      });
      expect(memory.isLocalPersonBotChatTurn({ ...target, botId })).toBe(false);
    });
  });

  // Rule 2: input admitted after the click, queued or accepted, makes the
  // Resume stale.
  it('CAN-8555 a follow-up queued behind the running turn during the usage read refuses the Resume and keeps both', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      mockChat.activeSessions = [{ ...target, turnActive: true }];
      const interruption = await shownInterruption(resume);
      queue().setProviderTurnActive(target, true);
      // The person sends a follow-up while the Resume reads usage: it queues
      // behind the running turn, and the transcript does not change yet.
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

      // Nothing arrives during the next click's read: that Resume queues.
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

  // Rule 3: the per-interruption message id is the idempotency key across the
  // queue and the transcript.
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

        // Taken by the queue, but the record's clear fails: the record stays.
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
          // A follow-up queued ahead of the Resume ran: the transcript's
          // newest prompt is no longer the interrupted one.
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
          // The app restarts: the queue is empty until the chat's saved rows
          // are restored, and the interrupted turn is still finishing.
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

        // The retry finds that row: no second send, and the record clears.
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

  /** A chat queue whose first turn preparation a Stop cancels. */
  const stopsFirstPreparation = (): QueueHarness => {
    let stops = 1;
    return createQueueHarness({
      beginTurnPreparation: () => {
        stops -= 1;
        return { cancelled: stops >= 0, finish: (): void => undefined };
      },
    });
  };

  // Rule B: a send is admitted only when the queue holds it as a row or as
  // the turn it dispatched, never as a Stop reservation, or the transcript
  // accepted it.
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
        // Stop's own terminal releases the gate it held for the Resume.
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
        // With a receipt it is used up; without one it is sent again under
        // the same id and starts once.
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

      // The retry does not read the Stop's gate as its own prompt: it is
      // sent, queued behind that Stop, and only that row admits it.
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
      // Stop's terminal releases its gate, and the Resume runs once.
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
      // Nothing is rolled back: the accepted send keeps this computer as the
      // driver, marks nothing, and the record stays for the retry.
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

  // A send can fail after the chat saved its prompt, before accepting it
  // (its session failed to start, `app-advisor/chat-service.ts`).
  // After an app restart interrupted the turn, saving the Resume's prompt
  // links that turn to the Resume (`resumedBy`), as the chat's succession
  // does; the retry treats its own link as not yet resumed.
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

        // The retry leaves out the saved prompt and its failed turn, so it
        // sends the same prompt under the same id, started once.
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
        // An ordinary send lands between the click's checks and its send.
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
    // Idle, the worktree chat's record is read as on develop.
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
  // I3 in the renderer: every writer of a chat's notice names the
  // interruption it acts on, main's interrupted turn id. Each window is its
  // own module graph, with its own notice state.
  type RendererWindow = {
    banner: typeof BannerStoreModule;
    tabs: typeof TabUtilsModule;
    plan: typeof PlanModule;
  };
  const openWindow = async (): Promise<RendererWindow> => {
    let opened: RendererWindow | undefined;
    await jest.isolateModulesAsync(async () => {
      const ref = await import('../../renderer/src/stores/chat/store-ref');
      const { create } = await import('zustand');
      ref.registerChatStoreApi(
        create(() => ({
          worktreeChats: {},
          chatStateSync: {},
        })) as unknown as Parameters<typeof ref.registerChatStoreApi>[0],
      );
      opened = {
        banner: await import('../../renderer/src/stores/aiCreditsBannerStore'),
        tabs: await import('../../renderer/src/stores/chat/tab-utils'),
        plan: await import('../../renderer/src/lib/usageLimitResumePlan'),
      };
    });
    if (opened === undefined) throw new Error('window not opened');
    return opened;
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
  // A turn's limit event, as useChatEventSubscriptions stores it.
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

  // Table A: a started turn ends the notices before it. Main's acceptance
  // (events.ts, in every window) and a window's own accepted send both name
  // the turn they started; that turn's own limit can arrive first, before
  // the acceptance, or after it.
  const startedRows = (
    [
      'acceptance, clicking window',
      'acceptance, another window',
      'an accepted send',
    ] as const
  ).flatMap((writer) =>
    (
      [
        'no newer limit',
        'the started turn’s own limit arrives first',
        'the started turn’s own limit arrives after',
        'a saved notice without a turn',
      ] as const
    ).map((order) => [writer, order] as const),
  );
  it.each(startedRows)('I3 writer table A: %s, %s', async (writer, order) => {
    const clicking = await openWindow();
    const other = await openWindow();
    const win = writer === 'acceptance, another window' ? other : clicking;
    if (order === 'a saved notice without a turn') {
      win.banner.useAiCreditsBannerStore
        .getState()
        .setUsageLimit(noticeTarget, { provider: 'claude', resetsAt: 5_000 });
    } else {
      limitIn(win, WATCHER_TURN);
    }
    const startedTurn =
      writer === 'an accepted send' ? 'user-send-turn' : RESUMED_TURN;
    if (order === 'the started turn’s own limit arrives first')
      limitIn(win, startedTurn, 9_000);
    // The writer, with the turn id its event or send carries.
    win.tabs.clearUsageLimitBannerForDispatchedUserMessage(
      noticeTarget.projectId,
      noticeTarget.worktreeId,
      noticeTarget.chatId,
      () => undefined,
      { kind: 'turn_started', turnId: startedTurn },
    );
    if (order === 'the started turn’s own limit arrives after')
      limitIn(win, startedTurn, 9_000);
    expect(noticeIn(win)?.interruptedTurnId).toBe(
      order === 'no newer limit' || order === 'a saved notice without a turn'
        ? undefined
        : startedTurn,
    );
    expect(noticeIn(win) === undefined).toBe(
      order === 'no newer limit' || order === 'a saved notice without a turn',
    );
  });

  // Table B: an action that awaited ends or speaks for only the notice it
  // read before the await. The clears of a started resume (Resume click,
  // resume dialog, interrupted-turn resume, AI Credits continue) go through
  // `clearResumedChatUsageLimitBanner`; a click's busy, refused or failed
  // status and a reset read's update of the notice go through
  // `isSameUsageLimitNotice`.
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
      // A late status or reset applies only to the notice the action read.
      expect(win.plan.isSameUsageLimitNotice(noticeIn(win), answered)).toBe(
        same,
      );
      win.tabs.clearResumedChatUsageLimitBanner(noticeTarget, answered);
      // The started resume's clear never ends a newer interruption's notice.
      expect(noticeIn(win)?.interruptedTurnId).toBe(
        newer ? 'user-turn-2' : undefined,
      );
    },
  );

  // The send table (CAN-8555): a Resume click whose read shows usage clear
  // is an ordinary send through main's trusted resume, named by the
  // interruption the click pressed. Main starts it or queues it behind a
  // running turn (`resumedCount: 1`), and the click clears only the notice it
  // pressed; a refusal sends nothing and keeps the notice and its guidance.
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
      // The send names the interruption captured at the click.
      expect(requests).toEqual([
        {
          targets: [expect.objectContaining(noticeTarget)],
          requireClearUsageFor: pressedInterruption,
        },
      ]);
      // An accepted send ends only the pressed notice; a newer one stays,
      // and a refusal keeps the pressed one.
      expect(noticeIn(win)?.interruptedTurnId).toBe(
        meanwhile === 'a newer interruption'
          ? 'user-turn-2'
          : resumedCount === 1
            ? undefined
            : WATCHER_TURN,
      );
    },
  );

  // Refusals that stay refusals once main resumes these chats (CAN-8555):
  // a replaced interruption, a Bot turned off in Labs or deleted, and a
  // terminal-interface chat, which takes its prompt in the terminal. The
  // send writes nothing, the record and the pressed notice stay, and the
  // click's reply keeps the guidance to send a message, only while the
  // click is still current.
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
        // The interruption the notice showed when Resume was pressed.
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

  // A busy Orchestrator or Bot chat (CAN-8555): the record read leaves out a
  // chat whose turn runs, yet the click goes on with the interruption its
  // notice showed, and main starts or queues the send behind the turn.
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
      // The running turn hides the record, so the read finds none.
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
          // Main queued it behind the running turn.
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

  // Main's record now holds a replacement interruption while the earlier
  // interruption's notice still shows. A click on that notice sends only the
  // interruption it names (provider and interrupted turn), so it sends
  // nothing: when its read finds the replacement, after an earlier click's
  // read made the replacement the shown one, and when a running turn hides
  // the record. The earlier notice stays.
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
    // shown interruption × read × chat running, all for the earlier notice.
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
      // ChatInput sends only on a current reply, the interruption it read.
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
    // A saved notice without a turn never replaces one on the same reset.
    win.banner.useAiCreditsBannerStore
      .getState()
      .setUsageLimit(noticeTarget, { provider: 'claude', resetsAt: 5_000 });
    expect(noticeIn(win)).toBe(first);
    // Another turn's limit on the same reset is a newer interruption.
    limitIn(win, 'user-turn-2');
    expect(noticeIn(win)?.interruptedTurnId).toBe('user-turn-2');
  });

  // A dismissal follows the interruption it dismissed: a notice that names
  // its turn is dismissed by that turn, one without a turn by its provider
  // and reset. Another turn reaching the same limit shows its notice again.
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

  // A Claude Code interface chat shows no Resume (the scheduled-send gate
  // hides it), so its notice itself says to send a message; chats whose
  // Resume main refuses (Codex, a terminal-backed interface) say it after a
  // click. One decision drives both, from the real gate. A read-only tab
  // can't send, so its notice keeps the generic message.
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

  // Mounts an element in its own document, as the renderer does, and
  // returns the text it shows; the globals are restored afterwards.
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

  // I2: a saved notice names main's interruption (main stamps it), a restore
  // keeps that name, and each copy of the notice ends only by its own name:
  // the window's notice by the window's, the saved tab's by the tab's, even
  // when the window shows no notice.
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
          // The restored notice keeps main's name for the interruption.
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
        // A notice named for the started turn is that turn's own limit and
        // stays; a saved notice without a name ends, as on develop.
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

  // A restore compares interruptions (savedUsageLimitNoticeReplaces): the
  // saved copy can lag the live event, so it never replaces its own turn's
  // notice or a newer one, and a newer interruption always shows.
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
          // The live path holds an earlier interruption back too.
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

  // The composer's notice renders from that one decision: an Orchestrator or
  // Bot chat whose notice has no Resume says to send a message. (The Claude
  // Code terminal view shows no notice yet: CAN-8737.)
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
      let html = '';
      let label: string | null = null;
      await jest.isolateModulesAsync(async () => {
        const { formatUsageLimitTimeLabel } =
          await import('../../renderer/src/lib/usage-limit-time-label');
        label = formatUsageLimitTimeLabel(resetsAt);
        // The composer's notice, mounted in the Claude Code interface when
        // the scope has no terminal: the decision ChatInput takes, then the
        // message its banner renders for it.
        const { resolveComposerWorkflowGates } =
          await import('../../renderer/src/components/chat/composer-workflow-gates');
        const { usageLimitNoticeResume } =
          await import('../../renderer/src/lib/usageLimitResumePlan');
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
        html = offer.sendToContinue
          ? USAGE_LIMIT_RESUME_COPY.noResumeGuidance(label)
          : '';
      });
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
    // Admitted: the notice reads the Bot's record.
    expect((await readBot()).flatMap((group) => group.chats)).toHaveLength(1);

    // The Bots experiment is off in Labs.
    mockBots.experimentOn = false;
    expect(await readBot()).toEqual([]);
    // The Bot was deleted.
    mockBots.experimentOn = true;
    mockBots.records = [];
    expect(await readBot()).toEqual([]);
    // The record itself stays, for when the Bot is back.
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
  // shown × read × chat running × queues behind the turn → reply. The read
  // leaves out a chat whose turn runs, so an empty read while it runs is
  // busy, not replaced, in a worktree chat. An Orchestrator or Bot chat's
  // Resume queues behind the turn (CAN-8555): it goes on with the shown
  // interruption, which main checks again; with none shown it stays busy.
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

  // Where Resume queues behind the turn: an Orchestrator or Bot chat outside
  // the terminal interface, for every harness (CAN-8555).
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

  // The notice keeps its shown interruption while such a chat's turn runs,
  // for the same chat, provider and notice; otherwise it reads again.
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
  // The composer mount that showed the notice; ChatInput sets it to `null`
  // when it unmounts, for example when the chat switches to the Claude Code
  // terminal while the click's usage read is pending.
  const composer = {};
  const clicked: UsageLimitClickDecision = {
    notice,
    offer: offerFor('auto'),
    mount: composer,
  };
  // pressed → current at the check → the click may still act. When it may
  // not, it sends nothing, sets no status and leaves the notice as it is.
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

  // React removes a composer from the DOM before its passive effect
  // cleanups run, so a read the click awaits can resolve in that window. The
  // continuation runs here from a sibling's layout effect in the commit that
  // removes the composer: after the removal, before any passive cleanup
  // (act() and the scheduler flush those before a resolved promise runs).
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
      // ChatInput's stillCurrent after the await, then its resume and status.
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
      // The click captures the live token; while the composer stays, it acts.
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

describe('CAN-8413, CAN-8555 and CAN-8505 an Orchestrator or Bot Resume states only what the app confirmed', () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  /** The reset a fresh usage read found (a `schedule` plan's time). */
  const readReset = '2026-12-01T12:00:00.000Z';
  const plans = {
    explain: { kind: 'explain' },
    check: { kind: 'check', runAt: readReset },
    schedule: { kind: 'schedule', runAt: readReset },
    resume: { kind: 'resume' },
  } as const satisfies Record<string, UsageLimitResumePlan>;
  /** The notice's reset: none known, still ahead, or already passed. */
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
  // plan × notice reset → reply in a terminal-interface chat, the same for an
  // Orchestrator and a Bot chat. It takes its prompt in the terminal, so main
  // refuses its resume and its usage check alike, and its Resume sends and
  // schedules nothing.
  const terminalTable: [
    keyof typeof plans,
    keyof typeof bannerResets,
    UsageLimitResumeClickReply,
  ][] = [
    // Usage couldn't be read: only a known reset still ahead is named.
    ['explain', 'unknown', unconfirmed],
    ['explain', 'future', ahead(bannerResets.future)],
    ['explain', 'elapsed', unconfirmed],
    // Usage not known clear (a failed read or refresh, a stale read, or a
    // read without a reset time): the same.
    ['check', 'unknown', unconfirmed],
    ['check', 'future', ahead(bannerResets.future)],
    ['check', 'elapsed', unconfirmed],
    // A fresh read found the reset: it is named, whatever the notice shows.
    ['schedule', 'unknown', ahead(Date.parse(readReset))],
    ['schedule', 'future', ahead(Date.parse(readReset))],
    ['schedule', 'elapsed', ahead(Date.parse(readReset))],
    // A fresh read shows usage clear: asks for a message.
    ['resume', 'unknown', { kind: 'reset_passed' }],
    ['resume', 'future', { kind: 'reset_passed' }],
    ['resume', 'elapsed', { kind: 'reset_passed' }],
  ];
  // Outside the terminal interface (CAN-8505): `undefined`, the click goes on,
  // to the send for `resume` (main starts or queues it, or refuses it,
  // CAN-8555, the send table above), and to the usage check bound to the
  // interruption for `check` and `schedule`. Only `explain` keeps its reply.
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

  // Every harness resumes (CAN-8555): a native Codex chat's offer goes on to
  // the send, as a Claude chat's does.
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

  // A terminal-interface chat takes its prompt in the terminal, so its
  // Resume sends nothing and asks for a message (CAN-8555).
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
    // An Orchestrator or Bot chat gets the usage check at a known reset too.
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
    // The targeted read fills no transcript preview, so it refuses the flag
    // instead of answering without one.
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
}

/**
 * A process start: the latch, native account tracking and the pipeline
 * reason replay, freshly loaded over a preferences file holding `record` as
 * the durable Claude account, with the startup seed settled.
 */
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
    };
  });
  if (!modules) throw new Error('modules did not load');
  modules.accounts.startNativeAccountChangeTracking({
    subscribe: () => (): undefined => undefined,
    clearRoutingCaches: () => undefined,
  });
  // The startup seed has read the durable record.
  await modules.accounts.nativeAccountChangeTestSeams.whenIdle();
  return modules;
}

/** A run's stored native Claude usage-limit reason, as Resume replays it. */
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

/**
 * CAN-9814 rule 1, one clock: every input that can set, extend, restore or
 * release a usage limit is an observation of when its read or event started,
 * and the latch judges it against its barriers alone: the newest limit and
 * the last verified recovery, seeded from the durable account record at
 * restart. An input that started before a barrier it is subject to, or at
 * the same millisecond, changes nothing; the same input started after every
 * barrier applies. A routing or account change is not a barrier in this
 * slice (CAN-9837).
 */
describe('CAN-9814 one clock for usage observations', () => {
  type Effect = 'release' | 'set';

  const rows: {
    barrier: string;
    /** The effects this barrier bars for an input that started before it. */
    bars: Effect[];
    /** The durable account record at startup. */
    record?: object;
    raise?: (modules: UsageClockModules) => void;
  }[] = [
    {
      barrier: 'newest limit, even once its reset has passed',
      bars: ['release'],
      raise: ({ latch }) =>
        latch.markProviderQuotaReached(
          'claude',
          CLOCK.BARRIER + 500,
          latch.startQuotaObservation(),
        ),
    },
    {
      barrier: 'verified recovery',
      bars: ['set'],
      raise: ({ latch }) => {
        expect(
          latch.reconcileProviderQuotaReached(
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
      latch.markProviderQuotaReached(
        'claude',
        undefined,
        latch.startQuotaObservation(),
      );
      jest.setSystemTime(CLOCK.BARRIER);
      raise?.(modules);
      jest.setSystemTime(CLOCK.LATER);
      // A routing read evicts an entry whose reset has passed.
      latch.isProviderQuotaReached('claude');

      // Before the barrier, and at the same millisecond: equality fails closed.
      for (const startedAt of [CLOCK.BEFORE, CLOCK.BARRIER]) {
        const stale = latch.startQuotaObservation(startedAt);
        // Release: a usage read showing allowance.
        expect(latch.reconcileProviderQuotaReached('claude', stale)).toBe(
          !bars.includes('release'),
        );
        // Set: a stored limit observation.
        latch.clearProviderQuotaReached('claude');
        latch.markProviderQuotaReached('claude', undefined, stale);
        expect(latch.isProviderQuotaReached('claude')).toBe(
          !bars.includes('set'),
        );
        latch.clearProviderQuotaReached('claude');
      }

      // The same inputs started after every barrier apply.
      latch.markProviderQuotaReached(
        'claude',
        undefined,
        latch.startQuotaObservation(CLOCK.AFTER),
      );
      expect(latch.isProviderQuotaReached('claude')).toBe(true);
      expect(
        latch.reconcileProviderQuotaReached(
          'claude',
          latch.startQuotaObservation(CLOCK.AFTER + 1),
        ),
      ).toBe(true);
      expect(latch.isProviderQuotaReached('claude')).toBe(false);
    },
  );

  it('a restart keeps a saved quota reason: startup hydration and Resume restore it', async () => {
    jest.setSystemTime(CLOCK.LATER);
    // Saved before the restart: the account change and the last verified
    // recovery came before the run's limit.
    const { latch, pipelineLatch } = await loadUsageClock({
      accountKey: CLOCK.ACCOUNT_1,
      changedAt: CLOCK.T0,
      subscriptionRestoredAt: CLOCK.BEFORE,
    });
    expect(latch.isProviderQuotaReached('claude')).toBe(false);

    const reason = savedClaudeQuotaReason(CLOCK.AFTER);
    // Startup hydration replays the stored reason; nothing invalidated it.
    pipelineLatch.latchNativeQuotaFromPipelineReasons([reason]);
    expect(latch.isProviderQuotaReached('claude')).toBe(true);

    // Resume restores it again; an identical observation is a no-op.
    pipelineLatch.latchNativeQuotaFromResumedReasons([reason], [reason.id]);
    expect(latch.isProviderQuotaReached('claude')).toBe(true);
    // A usage read from before the saved limit still cannot release it.
    expect(
      latch.reconcileProviderQuotaReached(
        'claude',
        latch.startQuotaObservation(CLOCK.BARRIER),
      ),
    ).toBe(false);
    expect(latch.isProviderQuotaReached('claude')).toBe(true);
  });
});

/**
 * CAN-9814: one app-wide usage-limit lock per provider. While the latch says
 * a provider is limited, one usage check runs at the reset (plus jitter) and
 * then every five minutes, shared by every caller; nothing runs while it is
 * clear. A subscription switch releases or rechecks at once, a check reply
 * from before the switch is ignored, and a restart resumes the saved schedule
 * without a burst. Only the usage read (the probe) is stubbed; the latch and
 * the saved schedule file are real.
 */
describe('CAN-9814 the app-wide usage-limit lock', () => {
  type LockModule = typeof LockModuleNamespace;
  type LatchModule = typeof LatchModuleNamespace;
  let lockModule: LockModule;
  let latch: LatchModule;
  const started: InstanceType<LockModule['ProviderUsageLock']>[] = [];
  const T0 = Date.parse('2026-12-08T12:00:00.000Z');
  const MINUTE = 60_000;

  /**
   * A stubbed reply. Its read started when the check did unless
   * `observedAt` says otherwise (a joined, older read).
   */
  interface ProbeReply {
    kind: UsageLockProbeResult['kind'];
    resetsAt?: number;
    observedAt?: number;
  }

  interface Probe {
    calls: { provider: string; startedAt: number }[];
    /** Each check's observation, in call order. */
    checks: LatchModuleNamespace.QuotaObservation[];
    results: ProbeReply[];
    hold: boolean;
    pending: ((reply: ProbeReply) => void)[];
    /** What the real read does inside the check (a reconcile). */
    during?: (
      provider: 'claude' | 'codex',
      check: LatchModuleNamespace.QuotaObservation,
    ) => void;
  }

  function probeStub(): Probe {
    return { calls: [], checks: [], results: [], hold: false, pending: [] };
  }

  function toResult(
    reply: ProbeReply,
    check: LatchModuleNamespace.QuotaObservation,
  ): UsageLockProbeResult {
    // An older joined read keeps its own start time.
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
        probe.during?.(provider, check);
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

  /**
   * A scheduled resume of chat `c`, interrupted at T0 on ACCOUNT, and its
   * registry entry with the reported reset.
   */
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
    latch.clearAllProviderQuotaReached();
  });

  afterEach(async () => {
    for (const lock of started.splice(0)) {
      lock.stop();
      await lock.whenSaved();
    }
    latch.clearAllProviderQuotaReached();
    jest.useRealTimers();
  });

  it('makes no check and holds no timer while no provider is limited', async () => {
    const probe = probeStub();
    await startLock(probe);
    // The app's own lock, as startup starts it, with nothing saved.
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
    latch.markProviderQuotaReached(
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

    // Codex with a reported reset: nothing before it, one check 5 s after.
    const resetsAt = Date.now() + 60 * MINUTE;
    latch.markProviderQuotaReached(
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
    latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    // Two windows' resume checks and a scheduled resume arrive mid-check.
    const readers = [
      lock.readThroughLock('claude'),
      lock.readThroughLock('claude'),
      lock.readThroughLock('claude'),
    ];
    expect(probe.calls).toHaveLength(1);
    expect(lock.getState('claude').checking).toBe(true);
    for (const resolve of probe.pending.splice(0)) resolve({ kind: 'unknown' });
    await Promise.all(readers);
    expect(lock.isResultFresh('claude')).toBe(true);
    await lock.readThroughLock('claude');
    await jest.advanceTimersByTimeAsync(4 * MINUTE);
    await lock.readThroughLock('claude');
    expect(probe.calls).toHaveLength(1);
    // A limit recorded after the check began makes its result stale.
    latch.markProviderQuotaReached(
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

    // A different native account: the account tracking clears the latch and
    // the lock releases now, once.
    latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    latch.clearProviderQuotaReached('claude');
    latch.clearProviderQuotaReached('claude');
    expect(events).toEqual([
      { provider: 'claude', releasedAt: Date.now(), verified: false },
    ]);
    expect(lock.getState('claude').locked).toBe(false);
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(probe.calls).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);

    // Limited again: the five-minute check's read reconciles the latch and
    // the lock releases verified.
    latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    probe.results.push({ kind: 'available' });
    probe.during = (provider, check): void => {
      latch.reconcileProviderQuotaReached(provider, check);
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
    latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await before.whenSaved();
    before.stop();
    // The process ends: the in-memory latch is gone, the saved file stays.
    latch.clearAllProviderQuotaReached();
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

    // A schedule already due at startup runs once, a jitter after startup.
    latch.clearAllProviderQuotaReached();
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

    // A known reset: nothing is read, and the lock lets one item try after it.
    const resetsAt = Date.now() + 60 * MINUTE;
    latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(60 * MINUTE + 5_000);
    expect(probe.calls).toEqual([]);
    expect(events).toEqual([
      { provider: 'claude', releasedAt: resetsAt + 5_000, verified: false },
    ]);

    // No reset: nothing is read either; the lock waits five minutes from the
    // limit, then releases unverified.
    const reachedAt = Date.now();
    latch.markProviderQuotaReached(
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

    // A check that finds a reset the limit lacked moves the latch's reset
    // with the lock.
    latch.markProviderQuotaReached(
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

    // The latch entry already expired; a different account still releases.
    latch.markProviderQuotaReached(
      'claude',
      Date.now() + MINUTE,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(MINUTE + 1);
    expect(latch.isProviderQuotaReached('claude')).toBe(false);
    expect(lock.getState('claude').locked).toBe(true);
    latch.clearProviderQuotaReached('claude');
    expect(events).toEqual([
      { provider: 'claude', releasedAt: Date.now(), verified: false },
    ]);
    expect(lock.getState('claude').locked).toBe(false);
  });

  it('V a read that shows allowance without passing the canonical recovery check is not a verified release', async () => {
    const probe = probeStub();
    // A saved schedule whose next check comes before the reset.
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

    // Before the reset, a partial read keeps the lock.
    probe.results.push({ kind: 'available' });
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(probe.calls).toHaveLength(1);
    expect(events).toEqual([]);
    expect(lock.getState('claude')).toMatchObject({
      locked: true,
      nextCheckAt: resetsAt + 5_000,
    });

    // After it (the latch has expired), the same partial read releases
    // unverified, so one waiting item tries first.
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
    latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    // A waiting resume before the scheduled check reads nothing.
    await jest.advanceTimersByTimeAsync(MINUTE);
    await lock.readThroughLock('claude');
    expect(probe.calls).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(4 * MINUTE);
    expect(probe.calls).toHaveLength(1);
    // Right after the timer's check, a reader reuses it.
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
    // The account switch lands while the saved schedule is still loading:
    // the account tracking has seen the new account.
    for (const switchAccount of [
      (): void => {
        account = 'acct-2';
      },
    ]) {
      latch.clearAllProviderQuotaReached();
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

    // The durable account record names another account, or a change after
    // the limit: the saved entry is dropped too, and left out of the next save.
    type Known = Record<string, { accountKey: string; changedAt?: number }>;
    for (const loadAccounts of [
      (): Promise<Known> =>
        Promise.resolve({ claude: { accountKey: 'acct-2' } }),
      (): Promise<Known> =>
        Promise.resolve({
          claude: { accountKey: 'acct-1', changedAt: reachedAt + 1 },
        }),
    ]) {
      latch.clearAllProviderQuotaReached();
      const restarted = await startLock(probe, {
        load: () => Promise.resolve(saved),
        loadAccounts,
      });
      expect(restarted.getState('claude').locked).toBe(false);
      expect(latch.isProviderQuotaReached('claude')).toBe(false);
    }
    // The same account restores it.
    latch.clearAllProviderQuotaReached();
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
    latch.markProviderQuotaReached(
      'codex',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(probe.calls).toHaveLength(1);

    // A newer rejection with a reset 10 s ahead, while the probe is out.
    await jest.advanceTimersByTimeAsync(1_000);
    const resetsAt = Date.now() + 10_000;
    latch.markProviderQuotaReached(
      'codex',
      resetsAt,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(12_000);
    // The newer latch has expired; the older probe's reply arrives.
    probe.pending.shift()?.({ kind: 'unverifiable' });
    await jest.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    expect(lock.getState('codex').locked).toBe(true);

    // The check planned for the newer limit decides.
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
    latch.markProviderQuotaReached(
      'claude',
      undefined,
      latch.startQuotaObservation(),
    );
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(probe.calls).toHaveLength(1);

    // A newer limit while the check is out, so the reader cannot join it.
    await jest.advanceTimersByTimeAsync(1_000);
    latch.markProviderQuotaReached(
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
    // The old check settled: the reader starts nothing and returns; the next
    // check stays five minutes after the old one started.
    expect(probe.calls).toHaveLength(1);
    expect(readDone).toBe(true);
    await jest.advanceTimersByTimeAsync(5 * MINUTE - 2_000 - 1);
    expect(probe.calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(probe.calls).toHaveLength(2);
    probe.pending.shift()?.({ kind: 'unknown' });
    await jest.advanceTimersByTimeAsync(0);

    // With automatic reads turned off, a queued reader reads nothing at all.
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(probe.calls).toHaveLength(3);
    allowed = false;
    await jest.advanceTimersByTimeAsync(1_000);
    latch.markProviderQuotaReached(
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
    during?: (l: LatchModule) => void;
    known?: {
      accountKey: string;
      changedAt?: number;
      subscriptionRestoredAt?: number;
    };
  }>([
    {
      barrier: 'verified recovery while loading',
      during: (l: LatchModule): void => {
        // No entry is left to delete; the read still verified recovery.
        expect(
          l.reconcileProviderQuotaReached('claude', l.startQuotaObservation()),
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
      during?.(latch);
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
      // The real check over a stubbed usage reader.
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
    latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );

    // Nothing reads before the reset.
    await jest.advanceTimersByTimeAsync(30 * MINUTE);
    expect(readStartedAt).toBe(0);
    expect(lock.getState('claude')).toMatchObject({ locked: true, resetsAt });

    // At the reset, Claude Code windows have allowance: the used-up Cowork
    // and OAuth-apps windows do not extend the limit, and the read releases
    // it, unverified (no recovery check ran).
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
    latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );
    // The resume falls due at the reported reset; the lock's check is 5 s on.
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
    // The desktop gate is wired to the app's lock.
    expect(typeof gate.desktopUsageResumeGate.wakeBy).toBe('function');
  });

  it('rule 2: while the lock is held a summary showing allowance neither dispatches a scheduled resume nor passes the final guard, until the lock releases', async () => {
    const probe = probeStub();
    const lock = await startLock(probe);
    const resetsAt = Date.now() + 60 * MINUTE;
    latch.markProviderQuotaReached(
      'claude',
      resetsAt,
      latch.startQuotaObservation(),
    );
    const gate = jest.requireActual<typeof GateModule>(
      '../automations/usage-limit-resume-gate',
    );
    const { interruption, entry, check } = scheduledResume(resetsAt);
    // A summary for the same account that shows allowance, as a read of
    // another surface or from before the limit would. Like production, it is
    // stamped when a read publishes it (the lock's check), not on every look.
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
    // Another surface's read has just published it.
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

    // A verified recovery releases the lock; then the same summary answers.
    const events: unknown[] = [];
    lock.subscribeProviderClear((event) => events.push(event));
    latch.reconcileProviderQuotaReached(
      'claude',
      latch.startQuotaObservation(),
    );
    expect(events).toEqual([
      { provider: 'claude', releasedAt: Date.now(), verified: true },
    ]);
    // The release ran no check, so the gate reads once through the lock.
    const [clear] = await gate.qualifyUsageResumeChecks([check], dependencies);
    expect(probe.calls).toHaveLength(1);
    expect(clear.decision).toEqual({ kind: 'dispatch' });
    await expect(
      gate.usageStillClear(interruption, dependencies),
    ).resolves.toBe(true);
  });

  it('F after the lock’s check releases it, a resume woken just after that check reads again and dispatches, not 15 minutes later', async () => {
    const resetsAt = Date.now() + 60 * MINUTE;
    // The real check over a stubbed usage reader. Like production, a read
    // stamps the summary when it publishes it, not every look.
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
    latch.markProviderQuotaReached(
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

    // The lock's check at its next check time finds allowance and releases.
    const nextCheckAt = resetsAt + 5_000;
    await jest.advanceTimersByTimeAsync(nextCheckAt - Date.now());
    expect(reads).toBe(1);
    expect(lock.getState('claude').locked).toBe(false);

    // Rule W woke the resume 35 s after that check: the check's summary is
    // past the gate's 30 s window, so the gate reads again through the lock
    // rather than reuse it, and dispatches.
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
    expect(probe.calls).toHaveLength(1);
    probe.pending.splice(0).forEach((reply) => reply({ kind: 'available' }));
    await Promise.all(reading);

    // Within the window both reuse that read.
    await jest.advanceTimersByTimeAsync(USAGE_RESUME_FRESHNESS_MS - 1);
    await Promise.all([
      gate.readResumeUsageThroughLock('claude', lock),
      gate.readResumeUsageThroughLock('claude', lock),
    ]);
    expect(probe.calls).toHaveLength(1);

    // Past it, though the lock would still reuse it for five minutes, they
    // join one new read.
    await jest.advanceTimersByTimeAsync(1);
    const again = [
      gate.readResumeUsageThroughLock('claude', lock),
      gate.readResumeUsageThroughLock('claude', lock),
    ];
    expect(probe.calls).toHaveLength(2);
    probe.pending.splice(0).forEach((reply) => reply({ kind: 'available' }));
    await Promise.all(again);
    expect(lock.isResultFresh('claude')).toBe(true);

    // A check whose read published nothing (unknown, as when the usage
    // fetch skips a recent read) speaks from its own start: the lock still
    // reuses it, but it vouches for no summary's age, so the gate reads again.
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
    // A native session prompt reaches the scheduler's hold; production Bot
    // routines are converted workflows that project back to this action.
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
          // The held occurrence is three hourly slots overdue.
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
          latch.clearAllProviderQuotaReached();
          latch.markProviderQuotaReached(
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
            // A routine on the clear provider runs as before.
            const codex = await find('orchestrator-codex');
            expect(codex?.usageLimitWait).toBeUndefined();
            expect(codex?.lastScheduledFor).toBe(heldAt);

            // Another tick while locked keeps the same record.
            await dueCheck();
            expect((await find('bot-claude'))?.usageLimitWait?.since).toBe(
              since,
            );

            // The release's provider-clear event alone drains it.
            latch.clearProviderQuotaReached('claude');
            for (let i = 0; i < 100; i += 1) {
              if ((await find('bot-claude'))?.lastScheduledFor === heldAt)
                break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const ran = await find('bot-claude');
            expect(ran?.usageLimitWait).toBeUndefined();
            expect(Date.parse(ran?.nextRunAt ?? '')).toBeGreaterThan(
              Date.now(),
            );
            const heldRuns = async (): Promise<ScheduledActivityRun[]> =>
              (
                await service.listRuns({ activityId: 'bot-claude' })
              ).runs.filter((run) => run.scheduledFor === heldAt);
            expect(await heldRuns()).toHaveLength(1);

            // A later pass doesn't run the held occurrence again.
            await dueCheck();
            expect(await heldRuns()).toHaveLength(1);
          } finally {
            service.stop();
            disposeLock();
          }
        } finally {
          uninstall();
        }
      });
    } finally {
      jest.dontMock('../automations/native-chat-dispatch');
    }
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
      latch.clearAllProviderQuotaReached();
      for (const provider of ['claude', 'codex'] as const)
        latch.markProviderQuotaReached(
          provider,
          Date.now() + 60 * MINUTE,
          latch.startQuotaObservation(Date.now() - 10 * MINUTE),
        );
      const disposeLock = lock.startProviderUsageLock();

      // Stored runs, keyed by id. A Bot run in a user repository is a Bot
      // run through its agent origin: resume rewrites `project_id`.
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
      // The resume service's compare-and-set: only ids still current resume,
      // and they leave the stored state. Its latch replay runs unless the
      // caller opts out, as in production.
      const resume: Resume = (request) => {
        const state = stored.get(request.executionId);
        if (!state) return Promise.reject(new Error('not found'));
        if (request.replayQuotaLatch !== false)
          quotaLatch.latchNativeQuotaFromResumedReasons(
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
      // The same deps main's startAppBotRunUsageResume wires, with stored
      // runs and the resume service faked.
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
        // The startup pass: both providers are locked, nothing resumes.
        await settle(1);
        // A read of the runs taken now goes stale once the run resumes.
        const staleRead = structuredClone(stored.get('bot-in-user-repo'));
        expect(outcomes).toEqual([]);

        // An unverified Claude release resumes the Claude-only Bot runs.
        latch.clearProviderQuotaReached('claude');
        await settle(2);
        expect(outcomes).toEqual([
          { id: 'bot-in-user-repo', status: 'started' },
          { id: 'orchestrator', status: 'started' },
        ]);
        // The resume did not replay its old reasons into the latch.
        expect(lock.getProviderUsageLockState('claude').locked).toBe(false);

        // A second clear over the stale read is a no-op: the pause's ids
        // were consumed (a lost reply, or another reader racing it).
        listing = (): ExecutionState[] =>
          staleRead ? [structuredClone(staleRead)] : [];
        latch.markProviderQuotaReached(
          'claude',
          Date.now() + 60 * MINUTE,
          latch.startQuotaObservation(),
        );
        latch.clearProviderQuotaReached('claude');
        await settle(3);
        expect(outcomes.slice(2)).toEqual([
          { id: 'bot-in-user-repo', status: 'stale-noop' },
        ]);
        listing = (): ExecutionState[] =>
          [...stored.values()]
            .filter((state) => state.status === 'paused')
            .map((state) => structuredClone(state));

        // The Codex release resumes the Codex run and the run limited on
        // both, now that both read clear.
        latch.clearProviderQuotaReached('codex');
        await settle(4);
        expect(outcomes.slice(3)).toEqual([
          { id: 'bot-codex', status: 'started' },
          { id: 'bot-both', status: 'started' },
        ]);
        // Never resumed: a non-Bot run, and a run with another blocker.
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
      // Nothing saved and no limit in the latch: Claude reads clear.
      latch.clearAllProviderQuotaReached();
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
