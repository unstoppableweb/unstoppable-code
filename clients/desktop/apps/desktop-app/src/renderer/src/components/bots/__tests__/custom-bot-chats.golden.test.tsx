/** @jest-environment jsdom */
/**
 * CAN-8614 golden: a person opens every chat a custom Bot has, the way they
 * open the Orchestrator's. The Bot's sidebar row lists its chats from its
 * own workspace and opens the Bot on the one chosen; a workflow run's Go to
 * chat and a search-history result open the Bot on that run's or result's
 * chat, not on its Primary and not in the Orchestrator. Each opener calls
 * `api.appAdvisor.openWindow` (`app-advisor:window-open`). A chat in the
 * Bot's Primary scope, its current Primary or an earlier Primary session,
 * is found there too, since that scope is never a Task.
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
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
import { resolveChatOwner } from '@/lib/bots/bot-chat-owner';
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

jest.mock('@canopy/app-state/bots', (): object => ({
  ...jest.requireActual<object>('@canopy/app-state/bots'),
  useSharedBotsSnapshot: (): BotsSnapshot => ({
    status: 'ready',
    bots: [record],
    writable: true,
  }),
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
function installMain(): MainSide {
  const side: MainSide = { opened: [], listed: [], resolvedIn: [] };
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: callableBridge({
      appAdvisor: callableBridge({
        // The open is fire-and-forget for these callers; its state is not
        // what this test reads.
        openWindow: (request: Record<string, unknown>): Promise<never> => {
          side.opened.push(request);
          return new Promise<never>(() => undefined);
        },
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

function Sidebar(): JSX.Element {
  const sidebar = useDesktopBotsSidebar({
    appAdvisorEntries: [],
    appAdvisorActiveEntryId: null,
    appAdvisorDocked: false,
    appAdvisorOpen: false,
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

  it("lists the Bot's chats under its sidebar row and opens the Bot on the one chosen", async () => {
    const main = installMain();
    act(() => {
      root.render(<Sidebar />);
    });
    await settle();
    expect(main.listed).toContain(BOT_PROJECT_ID);
    const row = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-app-advisor-entry-${RUN_TASK_ID}"]`,
    );
    expect(row?.textContent).toContain('Demo hello');
    // The empty draft is not a chat yet, as for the Orchestrator.
    expect(
      container.querySelector(
        `[data-testid="sidebar-app-advisor-entry-${DRAFT_TASK_ID}"]`,
      ),
    ).toBeNull();
    act(() => {
      row?.click();
    });
    expect(main.opened).toEqual([
      expect.objectContaining({
        botId: BOT_ID,
        workEntryId: RUN_TASK_ID,
        layout: 'docked',
      }),
    ]);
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
