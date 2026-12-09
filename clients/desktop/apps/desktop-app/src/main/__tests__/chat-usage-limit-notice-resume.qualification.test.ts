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
 * and the read-only legacy Orchestrator slot offers none. Main refuses to
 * create a scheduled resume for these chats (CAN-8505). The notice's own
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
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ChatSendMessageRequest,
  ChatTabsFile,
  PersistedChatTab,
  ResumeUsageLimitedChatsRequest,
  UsageLimitedChatEntry,
  UsageLimitedChatTarget,
  UsageLimitResumeInterruption,
} from '@canopy/desktop-shared/types';
import type { ReactElement, ReactNode, RefObject } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import {
  USAGE_RESUME_INELIGIBLE,
  type UsageResumeCheck,
  type UsageResumeQualification,
} from '../automations/usage-limit-resume-gate';
import type * as ResumeModule from '../ipc/usage-limited-chats';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';
import type * as AutomationsModule from '../automations/service';
import type * as PathsModule from '../lib/paths';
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
  activeSessions: [],
};
// The chat queue the composer's send writes to: the real queue, with the
// provider turn it starts recorded.
const mockQueue: { harness: QueueHarness | undefined } = { harness: undefined };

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
    ): Promise<void> => {
      mockChat.composerSends.push({ request });
      if (!mockQueue.harness) throw new Error('No chat queue.');
      await mockQueue.harness.service.submit(request, 'desktop');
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

jest.setTimeout(60_000);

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

  it('creates no usage check or timed resume', async () => {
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

      // Neither a usage check bound to the interruption nor a plain timed
      // resume is created for these chats.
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
      ).toEqual({ ok: false, error: USAGE_RESUME_INELIGIBLE });
      expect(
        await service.create({
          name: 'Resume chat after Claude usage reset',
          schedule,
          action,
        }),
      ).toEqual({ ok: false, error: USAGE_RESUME_INELIGIBLE });
      expect(await service.allActivities()).toEqual([]);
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

  it('CAN-8555 refuses an unbound, scheduled, changed, Remote Control or terminal-backed resume and keeps the record', async () => {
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
      // A scheduled usage check, e.g. one created before this version
      // (CAN-8505).
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
          {
            scheduledInputId: 'automation-run-1',
            gate: { interruption, requireClearUsage: true },
          },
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

describe('CAN-8413 and CAN-8555 an Orchestrator or Bot Resume states only what the app confirmed', () => {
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
  // plan × notice reset → reply, the same for an Orchestrator and a Bot chat.
  // `undefined`: the click goes on to send, which main starts or queues, or
  // refuses (CAN-8555, the send table above).
  const table: [
    keyof typeof plans,
    keyof typeof bannerResets,
    UsageLimitResumeClickReply | undefined,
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
    // A fresh read shows usage clear: the resume is sent at once.
    ['resume', 'unknown', undefined],
    ['resume', 'future', undefined],
    ['resume', 'elapsed', undefined],
  ];
  const rows = [ORCHESTRATOR, BOT].flatMap((target) =>
    table.map(
      ([plan, banner, reply]) =>
        [
          target === BOT ? 'Bot' : 'Orchestrator',
          plan,
          banner,
          target,
          reply,
        ] as const,
    ),
  );

  it.each(rows)(
    '%s, %s plan, %s notice reset',
    (_, plan, banner, target, reply) => {
      expect(
        usageLimitResumeClickReply(
          target,
          plans[plan],
          bannerResets[banner],
          now,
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
        ),
      ).toEqual(unconfirmed);
    }
  });

  it('a failed usage refresh is a check plan, so a passed reset stays unconfirmed', () => {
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
