/** @jest-environment jsdom */
/**
 * CAN-8614 golden: a person opens every chat a custom Bot has, the way they
 * open the Orchestrator's. A custom Bot's sidebar row is flat (CAN-8871):
 * its chats are tabs on its page, not rows under its row. The Orchestrator's
 * existing chats list under its Bot row, and each can be archived there
 * through the Orchestrator page, which owns them (CAN-9018). A workflow
 * run's Go to chat and a search-history result open the Bot on that run's
 * or result's chat, not on its Primary and not in the Orchestrator. Each
 * opener calls `api.appAdvisor.openWindow` (`app-advisor:window-open`). A
 * chat in the
 * Bot's Primary scope, its current Primary or an earlier Primary session,
 * is found there too, since that scope is never a Task.
 *
 * CAN-9103: in a main-window project chat, the "Message from <Bot>" line of a
 * message a custom Bot's Task sent opens that Bot on that Task's chat, as it
 * does inside the Bot window; an Orchestrator sender opens the Orchestrator
 * as before. A Bot main refuses (deleted or unavailable) opens nothing and
 * the click does not fail: the renderer records the refusal once.
 */
import { act, type JSX } from 'react';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type {
  ChatSearchCatalogEntry,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import {
  openAutomationRunDestination,
  resolveAutomationRunDestination,
  resolveAvailableAutomationRunDestination,
} from '@/components/automations/resolveAutomationRunDestination';
import { navigateToChatCatalogEntry } from '@/components/command-palette/paletteProviders';
import { useAppAdvisorSidebarEntries } from '@/components/app-advisor/AppAdvisorSidebarEntries';
import { resolveChatOwner } from '@/lib/bots/bot-chat-owner';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { mainWindowSenderOpener } from '@/lib/agent-sent-sender-opener';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useDesktopBotsSidebar } from '../useDesktopBotsSidebar';

const BOT_ID: BotId = 'bot_01m8s1g2qf0nex3ns0tne8ac24';
const BOT_PROJECT_ID = projectIdForBotId(BOT_ID);
const NOW = '2026-12-01T16:56:00.000Z';
const RUN_CHAT_ID = '894fc9eb-6a3c-4b8e-9f0e-6c1f0e8b2a11';
const RUN_TASK_ID = '5d2f7c1e-3b4a-4c9d-8e6f-1a2b3c4d5e6f';
const DRAFT_TASK_ID = '7e8f9a0b-1c2d-4e3f-9a5b-6c7d8e9f0a1b';
const PRIMARY_CHAT_ID = '85d86537-1c2b-4d3e-8f4a-5b6c7d8e9f0a';
const EARLIER_PRIMARY_CHAT_ID = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
const ARCHIVED_HOME_CHAT_ID = '6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c';
const FILE_TAB_ID = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const UNKNOWN_CHAT_ID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const ORCHESTRATOR_ENTRY_ID = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f';
const OTHER_ORCHESTRATOR_ENTRY_ID = 'd2e3f4a5-b6c7-4d8e-9f0a-1b2c3d4e5f6a';

const record: BotRecord = {
  botId: BOT_ID,
  kind: 'custom',
  name: 'Release Lead',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: PRIMARY_CHAT_ID,
  primaryRevision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  revision: 1,
  deletedAt: null,
};

/** The default Bot, whose row lists the Orchestrator's chats (CAN-9018). */
const orchestratorRecord: BotRecord = {
  ...record,
  botId: APP_ADVISOR_BOT_ID,
  kind: 'default',
  name: 'Orchestrator',
};

jest.mock('@canopy/app-state/bots', (): object => ({
  ...jest.requireActual<object>('@canopy/app-state/bots'),
  useSharedBotsSnapshot: (): BotsSnapshot => ({
    status: 'ready',
    bots: [orchestratorRecord, record],
    writable: true,
  }),
}));

jest.mock('@canopy/desktop-instrumentation/client', (): object => ({
  ...jest.requireActual<object>('@canopy/desktop-instrumentation/client'),
  reportClientAppError: jest.fn(),
}));

jest.mock('@/stores/labsExperimentsStore', (): object => ({
  ...jest.requireActual<object>('@/stores/labsExperimentsStore'),
  useLabsExperimentEnabled: (): boolean => true,
}));

jest.mock('@/hooks/useAutomationScope', (): object => ({
  ...jest.requireActual<object>('@/hooks/useAutomationScope'),
  useAutomationScope: (): object => ({ projectsInContext: [] }),
}));

/**
 * Any preload method beyond the ones named here answers with an empty
 * object: those reads are not what this test checks.
 */
function callableBridge(overrides: Record<string, unknown>): unknown {
  return new Proxy(() => undefined, {
    get(_target, property): unknown {
      if (typeof property !== 'string' || property === 'then') return undefined;
      if (property in overrides) return overrides[property];
      return callableBridge({});
    },
    apply(): Promise<object> {
      return Promise.resolve({});
    },
  });
}

interface MainSide {
  /** Each window open request, as main received it. */
  readonly opened: Record<string, unknown>[];
  /** Each window ensure request (never shows the window). */
  readonly ensured: Record<string, unknown>[];
  /** The workspaces whose Work Entries were listed. */
  readonly listed: string[];
  /** The workspaces a chat was resolved in. */
  readonly resolvedIn: string[];
}

/**
 * Main: the custom Bot's workspace holds the run's Task and a draft; its
 * Primary scope holds the current Primary, an earlier Primary session, a
 * file tab and an archived chat.
 */
/** Further Orchestrator chats past the two named ones, oldest last. */
function extraOrchestratorEntryId(index: number): string {
  return `e0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function installMain({
  extraOrchestratorChats = 0,
  refuseOpen = false,
}: {
  readonly extraOrchestratorChats?: number;
  /** Main refuses every open, as it does for a deleted Bot. */
  readonly refuseOpen?: boolean;
} = {}): MainSide {
  const side: MainSide = {
    opened: [],
    ensured: [],
    listed: [],
    resolvedIn: [],
  };
  // The Orchestrator page archives what an ensure asks it to; main then
  // lists the chat no more.
  const archived = new Set<string>();
  const orchestratorEntries = (): object[] =>
    [
      ORCHESTRATOR_ENTRY_ID,
      OTHER_ORCHESTRATOR_ENTRY_ID,
      ...Array.from({ length: extraOrchestratorChats }, (_, index) =>
        extraOrchestratorEntryId(index + 1),
      ),
    ]
      .filter((id) => !archived.has(id))
      .map((id, index) => ({
        id,
        projectId: APP_ADVISOR_PROJECT_ID,
        title:
          id === ORCHESTRATOR_ENTRY_ID
            ? 'Plan release'
            : id === OTHER_ORCHESTRATOR_ENTRY_ID
              ? 'Triage bugs'
              : `Chat ${index + 1}`,
        createdAt: NOW,
        updatedAt: NOW,
        lastMessageAt: NOW,
      }));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: callableBridge({
      appAdvisor: callableBridge({
        // The open is fire-and-forget for these callers; its state is not
        // what this test reads.
        openWindow: (request: Record<string, unknown>): Promise<never> => {
          side.opened.push(request);
          return refuseOpen
            ? Promise.reject(new Error('Bot was not found.'))
            : new Promise<never>(() => undefined);
        },
        ensureWindow: (request: Record<string, unknown>): Promise<object> => {
          side.ensured.push(request);
          const entryId = request.archiveWorkEntryId;
          if (typeof entryId === 'string') archived.add(entryId);
          return Promise.resolve({ open: false, focused: false });
        },
      }),
      // The archive confirmation's reads: no live work, no schedule affected.
      activity: callableBridge({
        listLiveBgTasks: (): Promise<object> => Promise.resolve({ chats: {} }),
      }),
      automations: callableBridge({
        listArchiveImpact: (): Promise<object[]> => Promise.resolve([]),
      }),
      workEntries: callableBridge({
        list: (request: { projectId: string }): Promise<object> => {
          side.listed.push(request.projectId);
          return Promise.resolve({
            entries:
              request.projectId === BOT_PROJECT_ID
                ? [
                    {
                      id: RUN_TASK_ID,
                      projectId: BOT_PROJECT_ID,
                      title: 'Demo hello',
                      createdAt: NOW,
                      updatedAt: NOW,
                      lastMessageAt: NOW,
                    },
                    {
                      id: DRAFT_TASK_ID,
                      projectId: BOT_PROJECT_ID,
                      title: 'New Chat',
                      createdAt: NOW,
                      updatedAt: NOW,
                    },
                  ]
                : request.projectId === APP_ADVISOR_PROJECT_ID
                  ? orchestratorEntries()
                  : [],
          });
        },
        resolveChat: (request: {
          projectId: string;
          chatId: string;
        }): Promise<object> => {
          side.resolvedIn.push(request.projectId);
          return Promise.resolve(
            request.projectId === BOT_PROJECT_ID &&
              request.chatId === RUN_CHAT_ID
              ? { entryId: RUN_TASK_ID, archivedInEntryId: null }
              : { entryId: null, archivedInEntryId: null },
          );
        },
      }),
      chat: callableBridge({
        loadTabs: (request: {
          projectId: string;
          worktreeId: string;
        }): Promise<object> =>
          Promise.resolve({
            version: 1,
            activeTabId: PRIMARY_CHAT_ID,
            tabs:
              request.projectId === BOT_PROJECT_ID &&
              request.worktreeId === BOT_PRIMARY_SCOPE_ID
                ? [
                    { id: PRIMARY_CHAT_ID, role: 'primary' },
                    { id: EARLIER_PRIMARY_CHAT_ID },
                    { id: FILE_TAB_ID, kind: 'file' },
                  ]
                : [],
          }),
        loadArchives: (request: {
          projectId: string;
          worktreeId: string;
        }): Promise<object[]> =>
          Promise.resolve(
            request.projectId === BOT_PROJECT_ID &&
              request.worktreeId === BOT_PRIMARY_SCOPE_ID
              ? [{ chatId: ARCHIVED_HOME_CHAT_ID, title: 'Closed' }]
              : [],
          ),
      }),
    }),
  });
  return side;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function settleUntil(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 60 && !done(); turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  }
}

/** The Orchestrator's chat rows in the sidebar, in order. */
function orchestratorChatRows(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-testid^="sidebar-app-advisor-entry-"]',
    ),
  ).filter((row) =>
    /^sidebar-app-advisor-entry-[0-9a-f-]{36}$/.test(row.dataset.testid ?? ''),
  );
}

function Sidebar({
  appAdvisorOpen = false,
  appAdvisorDocked = false,
  appAdvisorActiveEntryId = null,
}: {
  readonly appAdvisorOpen?: boolean;
  readonly appAdvisorDocked?: boolean;
  readonly appAdvisorActiveEntryId?: string | null;
} = {}): JSX.Element {
  // The Orchestrator's listed chats, as the app sidebar reads them.
  const appAdvisorEntries: readonly CoworkWorkEntryMeta[] =
    useAppAdvisorSidebarEntries(true, appAdvisorDocked);
  const sidebar = useDesktopBotsSidebar({
    appAdvisorEntries,
    appAdvisorActiveEntryId,
    appAdvisorDocked,
    appAdvisorOpen,
    appAdvisorThinking: false,
    appAdvisorUnread: false,
    orchestratorPageEnabled: true,
    onOpenAppAdvisor: () => undefined,
    onOpenBotsList: () => undefined,
  });
  return <>{sidebar.section}</>;
}

/** A run of a workflow that asked the custom Bot, as main records it. */
const run: ScheduledActivityRun = {
  id: 'run-1',
  activityId: 'activity-1',
  activityName: 'Demo hello',
  scheduledFor: NOW,
  manual: true,
  status: 'success',
  startedAt: NOW,
  completedAt: NOW,
  result: {
    appAdvisorChatId: RUN_CHAT_ID,
    projectId: BOT_PROJECT_ID,
    userMessageId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  },
};

describe("a custom Bot's other chats (CAN-8614)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    jest.restoreAllMocks();
  });

  it("keeps a custom Bot's row flat: no chats under the Bot's row, which opens its page", async () => {
    const main = installMain();
    act(() => {
      root.render(<Sidebar />);
    });
    await settle();
    const row = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-bot-${BOT_ID}"]`,
    );
    expect(row).not.toBeNull();
    // A custom Bot's chats are tabs on its page, not rows under its sidebar
    // row, so the sidebar does not list the Bot's Tasks at all.
    expect(
      row?.parentElement?.querySelector(
        '[data-testid^="sidebar-app-advisor-entry-"]',
      ),
    ).toBeNull();
    expect(main.listed).not.toContain(BOT_PROJECT_ID);
    // The row opens the Bot's page (docked here), not one of its chats.
    act(() => {
      row?.click();
    });
    expect(main.opened).toEqual([
      expect.objectContaining({ botId: BOT_ID, layout: 'docked' }),
    ]);
    expect(main.opened[0]).not.toHaveProperty('workEntryId');
  });

  it("opens a custom-Bot run's chat on that Bot from Go to chat", async () => {
    const main = installMain();
    const destination = await resolveAvailableAutomationRunDestination(
      resolveAutomationRunDestination(run),
    );
    // Found in the Bot's own workspace, not the Orchestrator's.
    expect(main.resolvedIn).toEqual([BOT_PROJECT_ID]);
    expect(destination).toEqual(
      expect.objectContaining({
        kind: 'app-advisor-chat',
        botId: BOT_ID,
        chatId: RUN_CHAT_ID,
      }),
    );
    void openAutomationRunDestination(destination);
    await settle();
    expect(main.opened).toEqual([
      expect.objectContaining({ botId: BOT_ID, chatId: RUN_CHAT_ID }),
    ]);
  });

  it("opens a custom Bot's chat from search history on that chat, not its Primary", async () => {
    const main = installMain();
    const entry: ChatSearchCatalogEntry = {
      docId: `${BOT_PROJECT_ID}/${RUN_TASK_ID}/${RUN_CHAT_ID}`,
      source: 'live',
      projectId: BOT_PROJECT_ID,
      worktreeId: RUN_TASK_ID,
      chatId: RUN_CHAT_ID,
      title: 'Reply with the single word: ready',
      updatedAt: Date.parse(NOW),
      messageCount: 2,
    };
    await navigateToChatCatalogEntry(entry);
    expect(main.opened).toEqual([
      expect.objectContaining({ botId: BOT_ID, chatId: RUN_CHAT_ID }),
    ]);
  });

  it("opens a custom Bot's current and earlier Primary chats from search history", async () => {
    const main = installMain();
    for (const chatId of [PRIMARY_CHAT_ID, EARLIER_PRIMARY_CHAT_ID]) {
      await navigateToChatCatalogEntry({
        docId: `${BOT_PROJECT_ID}/${BOT_PRIMARY_SCOPE_ID}/${chatId}`,
        source: 'live',
        projectId: BOT_PROJECT_ID,
        worktreeId: BOT_PRIMARY_SCOPE_ID,
        chatId,
        title: 'Hello',
        updatedAt: Date.parse(NOW),
        messageCount: 2,
      });
      // The Bot renderer's `select_chat` finds the chat in the Bot's
      // Primary scope, which is never a Task.
      await expect(resolveChatOwner(BOT_PROJECT_ID, chatId)).resolves.toEqual({
        entryId: BOT_PRIMARY_SCOPE_ID,
        archivedInEntryId: null,
      });
    }
    expect(main.opened).toEqual([
      expect.objectContaining({ botId: BOT_ID, chatId: PRIMARY_CHAT_ID }),
      expect.objectContaining({
        botId: BOT_ID,
        chatId: EARLIER_PRIMARY_CHAT_ID,
      }),
    ]);
    await expect(
      resolveChatOwner(BOT_PROJECT_ID, ARCHIVED_HOME_CHAT_ID),
    ).resolves.toEqual({
      entryId: null,
      archivedInEntryId: BOT_PRIMARY_SCOPE_ID,
    });
    // A Task's chat is found in its Task, as before.
    await expect(
      resolveChatOwner(BOT_PROJECT_ID, RUN_CHAT_ID),
    ).resolves.toEqual({ entryId: RUN_TASK_ID, archivedInEntryId: null });
    // A file tab, an unknown ID and the Orchestrator's workspace find nothing.
    for (const [projectId, chatId] of [
      [BOT_PROJECT_ID, FILE_TAB_ID],
      [BOT_PROJECT_ID, UNKNOWN_CHAT_ID],
      [APP_ADVISOR_PROJECT_ID, PRIMARY_CHAT_ID],
    ] as const) {
      await expect(resolveChatOwner(projectId, chatId)).resolves.toEqual({
        entryId: null,
        archivedInEntryId: null,
      });
    }
  });

  it("opens a custom-Bot run's Primary chat from Go to chat", async () => {
    const main = installMain();
    const destination = await resolveAvailableAutomationRunDestination(
      resolveAutomationRunDestination({
        ...run,
        result: { ...run.result, appAdvisorChatId: PRIMARY_CHAT_ID },
      }),
    );
    expect(destination).toEqual(
      expect.objectContaining({
        kind: 'app-advisor-chat',
        botId: BOT_ID,
        chatId: PRIMARY_CHAT_ID,
      }),
    );
    void openAutomationRunDestination(destination);
    await settle();
    expect(main.opened).toEqual([
      expect.objectContaining({ botId: BOT_ID, chatId: PRIMARY_CHAT_ID }),
    ]);
  });

  it("still opens the Orchestrator's run chats in the Orchestrator", async () => {
    const main = installMain();
    const destination = resolveAutomationRunDestination({
      ...run,
      result: { appAdvisorChatId: RUN_CHAT_ID },
    });
    expect(destination).toEqual({
      kind: 'app-advisor-chat',
      chatId: RUN_CHAT_ID,
    });
    await resolveAvailableAutomationRunDestination(destination);
    expect(main.resolvedIn[0]).toBe(APP_ADVISOR_PROJECT_ID);
  });
});

describe("a custom Bot's sender line in a project chat (CAN-9103)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("opens the custom Bot on the sending Task's chat from the main window", async () => {
    const main = installMain();
    const sender = {
      kind: 'bot',
      botId: BOT_ID,
      taskId: RUN_TASK_ID,
      chatId: RUN_CHAT_ID,
    } as const;
    expect(mainWindowSenderOpener.canOpen(sender)).toBe(true);
    mainWindowSenderOpener.open(sender);
    await settle();
    // Naming the Bot makes main find the chat in that Bot's workspace, not
    // the Orchestrator's ("Unknown App Advisor chat").
    expect(main.opened).toEqual([
      expect.objectContaining({ botId: BOT_ID, chatId: RUN_CHAT_ID }),
    ]);
  });

  it('opens an Orchestrator sender in the Orchestrator, as before', async () => {
    const main = installMain();
    mainWindowSenderOpener.open({
      kind: 'bot',
      botId: APP_ADVISOR_BOT_ID,
      taskId: ORCHESTRATOR_ENTRY_ID,
      chatId: RUN_CHAT_ID,
    });
    await settle();
    expect(main.opened).toEqual([
      expect.objectContaining({ chatId: RUN_CHAT_ID }),
    ]);
    expect(main.opened[0]).not.toHaveProperty('botId');
  });

  it('opens nothing for a Bot main refuses or an id that is no Bot, without failing', async () => {
    const report = jest.mocked(reportClientAppError);
    report.mockClear();
    const main = installMain({ refuseOpen: true });
    // A deleted Bot: main refuses the open; the click records the refusal
    // once and does not reject.
    mainWindowSenderOpener.open({
      kind: 'bot',
      botId: BOT_ID,
      taskId: RUN_TASK_ID,
      chatId: UNKNOWN_CHAT_ID,
    });
    await settle();
    expect(main.opened).toEqual([
      expect.objectContaining({ botId: BOT_ID, chatId: UNKNOWN_CHAT_ID }),
    ]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Bot was not found.' }),
    );
    // An id that is no Bot's leaves the name plain text and opens nothing.
    const unknown = {
      kind: 'bot',
      botId: 'not-a-bot',
      taskId: RUN_TASK_ID,
      chatId: RUN_CHAT_ID,
    } as const;
    expect(mainWindowSenderOpener.canOpen(unknown)).toBe(false);
    mainWindowSenderOpener.open(unknown);
    await settle();
    expect(main.opened).toHaveLength(1);
  });
});

const SHOW_ALL_TEST_ID = 'sidebar-app-advisor-entries-show-all';

describe("the Orchestrator's existing chats under its Bot row (CAN-9018)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useCurrentUiStateStore.setState({ slices: {} });
    jest.restoreAllMocks();
  });

  it('lists them under the Orchestrator row only, and an open chat carries the selection', async () => {
    const main = installMain();
    // The docked Orchestrator page reports its open chat.
    useCurrentUiStateStore.setState({
      slices: {
        'appAdvisor.window': { activeWorkEntryId: ORCHESTRATOR_ENTRY_ID },
      },
    });
    act(() => {
      root.render(
        <Sidebar
          appAdvisorOpen
          appAdvisorDocked
          appAdvisorActiveEntryId={ORCHESTRATOR_ENTRY_ID}
        />,
      );
    });
    await settleUntil(() => orchestratorChatRows(container).length === 2);
    expect(main.listed).toContain(APP_ADVISOR_PROJECT_ID);
    // Five or fewer chats list whole, with no More row (CAN-9031).
    expect(
      container.querySelector(`[data-testid="${SHOW_ALL_TEST_ID}"]`),
    ).toBeNull();
    const orchestratorRow = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-bot-${APP_ADVISOR_BOT_ID}"]`,
    );
    const customRow = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-bot-${BOT_ID}"]`,
    );
    const chats = orchestratorChatRows(container);
    expect(chats.map((chat) => chat.textContent)).toEqual([
      expect.stringContaining('Plan release'),
      expect.stringContaining('Triage bugs'),
    ]);
    // Nested under the Orchestrator's row; the custom Bot's row stays flat.
    for (const chat of chats) {
      expect(orchestratorRow?.parentElement?.contains(chat)).toBe(true);
      expect(customRow?.parentElement?.contains(chat)).toBe(false);
    }
    // The open chat is selected, not the Orchestrator row.
    expect(chats[0]?.getAttribute('aria-current')).toBe('page');
    expect(chats[1]?.getAttribute('aria-current')).toBeNull();
    expect(orchestratorRow?.getAttribute('aria-current')).toBeNull();

    // On its Primary chat (no listed chat open), the Orchestrator row is.
    act(() => {
      root.render(
        <Sidebar
          appAdvisorOpen
          appAdvisorDocked
          appAdvisorActiveEntryId={null}
        />,
      );
    });
    expect(
      container
        .querySelector(`[data-testid="sidebar-bot-${APP_ADVISOR_BOT_ID}"]`)
        ?.getAttribute('aria-current'),
    ).toBe('page');

    // Choosing a chat opens the Orchestrator page docked on it.
    act(() => {
      orchestratorChatRows(container)[1]?.click();
    });
    expect(main.opened).toEqual([
      expect.objectContaining({
        workEntryId: OTHER_ORCHESTRATOR_ENTRY_ID,
        layout: 'docked',
      }),
    ]);
  });

  it('archives a chat through the Orchestrator page after the person confirms', async () => {
    const main = installMain();
    act(() => {
      root.render(<Sidebar />);
    });
    await settleUntil(() => orchestratorChatRows(container).length === 2);
    const rowTestId = `sidebar-app-advisor-entry-${ORCHESTRATOR_ENTRY_ID}`;
    act(() => {
      container
        .querySelector<HTMLElement>(`[data-testid="${rowTestId}-menu"]`)
        ?.click();
    });
    const archive = document.querySelector<HTMLElement>(
      `[data-testid="${rowTestId}-archive"]`,
    );
    expect(archive?.textContent).toContain('Archive');
    act(() => {
      archive?.click();
    });
    // Nothing is archived before the person confirms.
    expect(main.ensured).toEqual([]);
    const dialog = document.querySelector<HTMLElement>(
      `[data-testid="${rowTestId}-delete-dialog"]`,
    );
    expect(dialog?.textContent).toContain('Archive “Plan release”?');
    const confirmButton = document.querySelector<HTMLButtonElement>(
      `[data-testid="${rowTestId}-confirm-delete"]`,
    );
    await settleUntil(() => confirmButton?.disabled === false);
    act(() => {
      confirmButton?.click();
    });
    // Main hands the archive to the Orchestrator page without showing it.
    await settleUntil(() => orchestratorChatRows(container).length === 1);
    expect(main.ensured).toEqual([
      { archiveWorkEntryId: ORCHESTRATOR_ENTRY_ID },
    ]);
    expect(main.opened).toEqual([]);
    // Once main no longer lists it, the row leaves with its dialog.
    expect(
      orchestratorChatRows(container).map((row) => row.textContent),
    ).toEqual([expect.stringContaining('Triage bugs')]);
    expect(
      document.querySelector(`[data-testid="${rowTestId}-delete-dialog"]`),
    ).toBeNull();
    // The archive settles on main's list, polled every half second.
  }, 15_000);
  it('lists the five newest chats, the rest behind More, like the Chats section (CAN-9031)', async () => {
    installMain({ extraOrchestratorChats: 5 });
    act(() => {
      root.render(<Sidebar />);
    });
    await settleUntil(() => orchestratorChatRows(container).length > 0);
    await settle();
    const titles = (): (string | null)[] =>
      orchestratorChatRows(container).map((row) => row.textContent);
    const showAll = (): HTMLElement | null =>
      container.querySelector<HTMLElement>(
        `[data-testid="${SHOW_ALL_TEST_ID}"]`,
      );
    // Seven chats: the first five, newest first, then More with the two left.
    expect(titles()).toEqual([
      expect.stringContaining('Plan release'),
      expect.stringContaining('Triage bugs'),
      expect.stringContaining('Chat 3'),
      expect.stringContaining('Chat 4'),
      expect.stringContaining('Chat 5'),
    ]);
    expect(showAll()?.textContent).toBe('More2');
    expect(showAll()?.getAttribute('aria-expanded')).toBe('false');
    expect(showAll()?.getAttribute('aria-label')).toBe(
      'More, show all 7 chats',
    );

    // More shows all seven; Less folds them back to five.
    act(() => {
      showAll()?.click();
    });
    expect(titles()).toHaveLength(7);
    expect(titles()[6]).toContain('Chat 7');
    expect(showAll()?.textContent).toBe('Less');
    expect(showAll()?.getAttribute('aria-expanded')).toBe('true');
    act(() => {
      showAll()?.click();
    });
    expect(titles()).toHaveLength(5);
    expect(showAll()?.textContent).toBe('More2');

    // The open chat past the cap keeps its row; only the other one is behind
    // More.
    useCurrentUiStateStore.setState({
      slices: {
        'appAdvisor.window': { activeWorkEntryId: extraOrchestratorEntryId(5) },
      },
    });
    act(() => {
      root.render(
        <Sidebar
          appAdvisorOpen
          appAdvisorDocked
          appAdvisorActiveEntryId={extraOrchestratorEntryId(5)}
        />,
      );
    });
    await settle();
    expect(titles()).toEqual([
      expect.stringContaining('Plan release'),
      expect.stringContaining('Triage bugs'),
      expect.stringContaining('Chat 3'),
      expect.stringContaining('Chat 4'),
      expect.stringContaining('Chat 5'),
      expect.stringContaining('Chat 7'),
    ]);
    expect(
      orchestratorChatRows(container)[5]?.getAttribute('aria-current'),
    ).toBe('page');
    expect(showAll()?.textContent).toBe('More1');
  });
});
