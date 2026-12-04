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
 * Every writer of a chat's notice names the interruption it acts on (main's
 * interrupted turn, CAN-8555 I2/I3), in main's saved tab and in every
 * window, a dismissal follows the interruption it dismissed, and the
 * composer renders the notice from one decision.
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
import type { ReactElement } from 'react';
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
import type * as BannerStoreModule from '../../renderer/src/stores/aiCreditsBannerStore';
import type * as TabUtilsModule from '../../renderer/src/stores/chat/tab-utils';
import type * as PlanModule from '../../renderer/src/lib/usageLimitResumePlan';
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
    ['Bot', 'codex', 'canopy', true, true, false],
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
          provider,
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
          provider: 'claude',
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
