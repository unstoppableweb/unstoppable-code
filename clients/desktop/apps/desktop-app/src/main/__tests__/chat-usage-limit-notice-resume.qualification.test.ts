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
 * and the read-only legacy Orchestrator slot offers none. These chats get no
 * usage resume yet (CAN-8555, CAN-8505): main refuses to create a scheduled one
 * and refuses every resume of them through `usage-limited-chats:resume`
 * (IPC_CHANNELS.resumeUsageLimitedChats), and the notice's Resume sends nothing.
 * Its reply states only what the app confirmed (the renderer's
 * `usageLimitResumeClickReply`): "has reset" after a read shows usage clear,
 * a known reset still ahead, and otherwise that it couldn't confirm the reset
 * (a table over every plan and notice reset). The notice's click treats an
 * empty read while the chat runs as busy (the renderer's
 * `usageLimitResumeReadReply`). Only the provider boundary is stubbed: the
 * account's usage read and the turn a send would start, plus the Labs switch
 * and the saved Bot records.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ChatTabsFile,
  PersistedChatTab,
  UsageLimitedChatEntry,
  UsageLimitedChatTarget,
  UsageLimitResumeInterruption,
} from '@canopy/desktop-shared/types';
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
import {
  planUsageLimitResume,
  usageLimitResumeClickReply,
  usageLimitResumeReadReply,
  type UsageLimitResumeClickReply,
  type UsageLimitResumePlan,
} from '../../renderer/src/lib/usageLimitResumePlan';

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
} = { tab: undefined, sent: [], usageClear: true };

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
    readChatTabsFile: (): Promise<ChatTabsFile> =>
      Promise.resolve({
        version: 1,
        tabs: mockChat.tab ? [mockChat.tab] : [],
        activeTabId: mockChat.tab?.id ?? '',
      }),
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
  clearPersistedUsageLimitBanner: (): Promise<void> => Promise.resolve(),
}));

// The provider usage read is the one outside input: clear or still limited.
// The scheduler's batch check reads it the same way.
jest.mock('../automations/usage-limit-resume-gate', () =>
  mockPartially('../automations/usage-limit-resume-gate', {
    usageStillClear: (): Promise<boolean> =>
      Promise.resolve(mockChat.usageClear),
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

// The provider turn a send would start.
jest.mock('../services/chat-service', () =>
  mockPartially('../services/chat-service', {
    buildExistingTabDispatchOptions: (): Promise<object> => Promise.resolve({}),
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

  it('resumes nothing from main, with or without a binding, and keeps the record', async () => {
    mockChat.tab = chatTab(target.chatId);
    await inProcess(async ({ resume, registry }) => {
      const entry = limitedEntry(target);
      await registry.recordUsageLimitedChat(entry);
      const interruption: UsageLimitResumeInterruption = {
        provider: 'claude',
        accountEmail: ACCOUNT,
        detectedAt: entry.detectedAt,
        userMessageId: WATCHER_TURN,
      };
      const refused = { resumedCount: 0, failedTargets: [target] };
      // The account is clear and the binding matches: a direct resume, as
      // the notice sent before this fix or a paired controller could send,
      // is still refused.
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target], requireClearUsageFor: interruption },
          () => null,
        ),
      ).toEqual(refused);
      // An unbound resume, as account-change or sign-in recovery sends.
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
        ),
      ).toEqual(refused);
      // A scheduled usage check, e.g. one created before this version.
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
      expect(mockChat.sent).toEqual([]);
      // The record stays, so the notice keeps its reset time.
      expect(await registry.readUsageLimitedChats(true)).toHaveLength(1);
    });
  });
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

it('CAN-8413 a Resume click whose read finds nothing while the chat runs is busy, not replaced', () => {
  const shown: UsageLimitResumeInterruption = {
    provider: 'claude',
    accountEmail: ACCOUNT,
    detectedAt: 1_000,
    userMessageId: WATCHER_TURN,
  };
  const newer = { ...shown, detectedAt: 2_000 };
  // The read leaves out a chat whose turn runs: busy, whatever the notice
  // showed.
  expect(usageLimitResumeReadReply(shown, undefined, true)).toBe('busy');
  expect(usageLimitResumeReadReply(undefined, undefined, true)).toBe('busy');
  // Idle, an empty or newer read means the shown interruption was replaced.
  expect(usageLimitResumeReadReply(shown, undefined, false)).toBe('stale');
  expect(usageLimitResumeReadReply(shown, newer, true)).toBe('stale');
  expect(usageLimitResumeReadReply(shown, { ...shown }, false)).toBe('current');
});

describe('CAN-8413 an Orchestrator or Bot Resume states only what the app confirmed', () => {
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
  const table: [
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
    // A fresh read shows usage clear: "has reset". Nothing is sent.
    ['resume', 'unknown', { kind: 'reset_passed' }],
    ['resume', 'future', { kind: 'reset_passed' }],
    ['resume', 'elapsed', { kind: 'reset_passed' }],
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
