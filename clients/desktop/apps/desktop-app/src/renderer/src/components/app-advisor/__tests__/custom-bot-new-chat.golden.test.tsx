/** @jest-environment jsdom */
/**
 * CAN-8682 golden: a person starts a new chat in a custom Bot.
 *
 * ⌘T, the floating panel and the tab strip all start a Bot's new chat
 * through `startNewChat`. On a Bot's Primary, the Orchestrator's included,
 * the new chat is a chat tab beside the Primary in its Primary scope, which
 * main admits while the Bot has a Primary (owner decision 2026-12-03,
 * CAN-8872); the Primary itself is never reused as the empty new chat. In a
 * Task the new chat is a tab of that Task, and a workspace that is not a Bot
 * keeps its home scope's new tab.
 *
 * CAN-8870: the docked header offers neither New chat nor Open in separate
 * window, for a custom Bot or the Orchestrator. The tab strip's + starts a new
 * chat, and a Bot already has its own panel.
 *
 * CAN-8689: the Bot page mounts a Task's grid only once that Task has loaded
 * its tabs, as the Cowork page does. A grid mounted first records the tab
 * load as the person's own layout change, which marks the untouched new Task
 * customized, so main never reuses it and each New chat leaves another empty
 * Task behind.
 */
import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { LABS_EXPERIMENTS } from '@canopy/desktop-shared/lib/labs-experiments';
import { useChatStore } from '@/stores/chatStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { AppAdvisorDockPage } from '../AppAdvisorDockPage';
import { AppAdvisorWorkspaceSurface } from '../AppAdvisorWorkspaceSurface';

const BOT_ID: BotId = 'bot_01m8pq4vhpajk3kbdp2p8bwj38';
const BOT_PROJECT_ID = projectIdForBotId(BOT_ID);
const TASK_ID = '5d2f7c1e-3b4a-4c9d-8e6f-1a2b3c4d5e6f';
const COWORK_PROJECT_ID = 'workspace-local-1';
const NOW = '2026-12-01T22:10:00.000Z';

const record: BotRecord = {
  botId: BOT_ID,
  kind: 'custom',
  name: 'Release Lead',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: '227d4fba-2c74-4173-ad20-5e968510ba57',
  primaryRevision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  revision: 1,
  deletedAt: null,
};

const registry: { snapshot: BotsSnapshot } = {
  snapshot: { status: 'ready', bots: [record], writable: true },
};

jest.mock('@canopy/app-state/bots', (): object => ({
  ...jest.requireActual<object>('@canopy/app-state/bots'),
  useSharedBotsSnapshot: (): BotsSnapshot => registry.snapshot,
}));

// The cowork top bar is the dock header's layout shell and reads the whole
// window client; this golden checks the dock's own buttons in it.
jest.mock('@/components/panels/CoworkTopBar', (): object => ({
  CoworkTopBar: ({
    readOnlyContent,
  }: {
    readOnlyContent: {
      statusContent: ReactNode;
      trailingAccessory?: ReactNode;
    };
  }): JSX.Element => (
    <header>
      {readOnlyContent.statusContent}
      {readOnlyContent.trailingAccessory}
    </header>
  ),
}));

// The Bot page's frame around its grid; this golden checks only when the
// grid mounts.
jest.mock('@/components/panels/PanelGridSurface', (): object => ({
  PanelGridSurface: ({ worktreeId }: { worktreeId: string }): JSX.Element => (
    <div data-testid="bot-task-grid">{worktreeId}</div>
  ),
}));
jest.mock('@/components/app-advisor/AppAdvisorNav', (): object => ({
  AppAdvisorNav: (): null => null,
}));
jest.mock('@/components/app-advisor/AppAdvisorTopBar', (): object => ({
  AppAdvisorTopBar: (): null => null,
}));
jest.mock('@/components/app-advisor/AppAdvisorTitlebarCorner', (): object => ({
  AppAdvisorTitlebarCorner: (): null => null,
}));
jest.mock('@/components/standalone-chat/CoworkArchiveOverlay', (): object => ({
  CoworkArchiveOverlay: (): null => null,
}));
jest.mock('@/components/github/WorktreeGitActionError', (): object => ({
  WorktreeGitActionError: (): null => null,
}));

/**
 * Any preload method a render reaches beyond the ones named here answers
 * with an empty object: those reads are not what this test checks.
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

/**
 * Like {@link callableBridge}, but every call answers something that is both
 * an empty object's promise and a no-op unsubscribe, so the Bot page's reads
 * and its subscriptions' cleanups both work.
 */
function subscribingBridge(): unknown {
  return new Proxy(() => undefined, {
    get(_target, property): unknown {
      if (typeof property !== 'string' || property === 'then') return undefined;
      return subscribingBridge();
    },
    apply(): unknown {
      const answer = Promise.resolve({});
      return Object.assign((): void => undefined, {
        then: answer.then.bind(answer),
        catch: answer.catch.bind(answer),
        finally: answer.finally.bind(answer),
      });
    },
  });
}

const openWindowRequests: unknown[] = [];

function labsSnapshot(): object {
  return {
    generation: 1,
    revision: 1,
    scope: 'local',
    ready: true,
    choicesReady: true,
    earlyAccessEnabled: true,
    updatedAt: NOW,
    experiments: LABS_EXPERIMENTS.map((entry) => ({
      ...entry,
      choice: null,
      listed: true,
      enabled: entry.id === BOTS_EXPERIMENT_ID,
    })),
  };
}

/** jsdom has no layout; the dock slot only needs to observe its element. */
class NoLayoutResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function installMain(): void {
  Object.defineProperty(window, 'ResizeObserver', {
    configurable: true,
    value: NoLayoutResizeObserver,
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: callableBridge({
      experiments: callableBridge({
        getSnapshot: (): Promise<object> => Promise.resolve(labsSnapshot()),
        onSnapshotChanged: (): (() => void) => () => undefined,
      }),
      appAdvisor: callableBridge({
        openWindow: (request: unknown): Promise<object> => {
          openWindowRequests.push(request);
          return Promise.resolve({ open: true, focused: true });
        },
      }),
    }),
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

interface NewChatCalls {
  readonly createdTasks: string[];
  readonly createdTabs: { projectId: string; worktreeId: string }[];
}

/**
 * The Bot renderer shows `projectId` on `entryId`. Records the Tasks made
 * and the tabs created, each with the scope it was created in.
 */
function showing(projectId: string, entryId: string | null): NewChatCalls {
  const calls: NewChatCalls = { createdTasks: [], createdTabs: [] };
  useChatStore.setState({
    worktreeChats: {},
    selectedWorktree: null,
    ensureModelDefaultsLoaded: (): Promise<void> => Promise.resolve(),
    selectWorktree: (selectedProjectId: string, worktreeId: string): void => {
      useChatStore.setState({
        selectedWorktree: { projectId: selectedProjectId, worktreeId },
      });
    },
    createTabWithId: (): void => {
      const selected = useChatStore.getState().selectedWorktree;
      if (selected !== null) calls.createdTabs.push({ ...selected });
    },
  } as never);
  useStandaloneChatStore.setState({
    activeChatProjectId: projectId,
    scopedWorkspaceId: projectId,
    activeWorkEntryId: entryId,
    createWorkEntry: (): Promise<void> => {
      calls.createdTasks.push(
        useStandaloneChatStore.getState().activeChatProjectId,
      );
      return Promise.resolve();
    },
  });
  return calls;
}

let container: HTMLDivElement;
let root: Root;

describe("a custom Bot's new chat (CAN-8682)", () => {
  beforeEach(() => {
    installMain();
    openWindowRequests.length = 0;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    jest.restoreAllMocks();
  });

  it("opens a chat tab beside a custom Bot's Primary, never a new Task (CAN-8872)", async () => {
    const calls = showing(BOT_PROJECT_ID, BOT_PRIMARY_SCOPE_ID);
    await useStandaloneChatStore.getState().startNewChat();
    expect(calls.createdTasks).toEqual([]);
    expect(calls.createdTabs).toEqual([
      { projectId: BOT_PROJECT_ID, worktreeId: BOT_PRIMARY_SCOPE_ID },
    ]);
  });

  it("opens a chat tab beside the Orchestrator's Primary too (CAN-8872)", async () => {
    const calls = showing(APP_ADVISOR_PROJECT_ID, BOT_PRIMARY_SCOPE_ID);
    await useStandaloneChatStore.getState().startNewChat();
    expect(calls.createdTasks).toEqual([]);
    expect(calls.createdTabs).toEqual([
      { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: BOT_PRIMARY_SCOPE_ID },
    ]);
  });

  it('never reuses an empty Primary as the new chat, but reuses an empty tab beside it (CAN-8872)', async () => {
    const calls = showing(BOT_PROJECT_ID, BOT_PRIMARY_SCOPE_ID);
    const homeKey = `${BOT_PROJECT_ID}/${BOT_PRIMARY_SCOPE_ID}`;
    const emptyTab = (id: string, role?: 'primary'): object => ({
      id,
      title: 'New chat',
      messages: [],
      ...(role ? { role } : {}),
    });
    useChatStore.setState({
      syncActiveEmptyTabToDefaults: (): Promise<void> => Promise.resolve(),
      worktreeChats: {
        [homeKey]: {
          tabs: [emptyTab(record.primaryChatId ?? '', 'primary')],
          activeTabId: record.primaryChatId,
        },
      },
    } as never);
    await useStandaloneChatStore.getState().startNewChat();
    expect(calls.createdTabs).toEqual([
      { projectId: BOT_PROJECT_ID, worktreeId: BOT_PRIMARY_SCOPE_ID },
    ]);

    useChatStore.setState({
      worktreeChats: {
        [homeKey]: {
          tabs: [
            emptyTab(record.primaryChatId ?? '', 'primary'),
            emptyTab('chat-beside'),
          ],
          activeTabId: 'chat-beside',
        },
      },
    } as never);
    await useStandaloneChatStore.getState().startNewChat();
    expect(calls.createdTasks).toEqual([]);
    expect(calls.createdTabs).toHaveLength(1);
  });

  it('opens a new tab in the Task a custom Bot shows', async () => {
    const calls = showing(BOT_PROJECT_ID, TASK_ID);
    await useStandaloneChatStore.getState().startNewChat();
    expect(calls.createdTasks).toEqual([]);
    expect(calls.createdTabs).toEqual([
      { projectId: BOT_PROJECT_ID, worktreeId: TASK_ID },
    ]);
  });

  it('keeps a new tab in the home scope of a workspace that is not a Bot', async () => {
    const calls = showing(COWORK_PROJECT_ID, BOT_PRIMARY_SCOPE_ID);
    await useStandaloneChatStore.getState().startNewChat();
    expect(calls.createdTasks).toEqual([]);
    expect(calls.createdTabs).toEqual([
      { projectId: COWORK_PROJECT_ID, worktreeId: BOT_PRIMARY_SCOPE_ID },
    ]);
  });

  it('docked, shows no New chat or separate-window button for a custom Bot (CAN-8870)', async () => {
    useLabsExperimentsStore.setState({ snapshot: labsSnapshot() as never });
    useCurrentUiStateStore
      .getState()
      .updateSlice('appAdvisor.window', { botId: BOT_ID });
    act(() => {
      root.render(<AppAdvisorDockPage />);
    });
    await settle();
    expect(
      container.querySelector('button[aria-label="Release Lead settings"]'),
    ).not.toBeNull();
    expect(container.querySelector('button[aria-label="New chat"]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Open in separate window"]'),
    ).toBeNull();
    // Its own Archived and deleted view is not built yet.
    expect(
      container.querySelector('button[aria-label="Archived and deleted"]'),
    ).toBeNull();
    expect(openWindowRequests).toEqual([]);
  });

  it.each(['docked', 'full'] as const)(
    "%s, mounts a new Task's grid only once its tabs have loaded (CAN-8689)",
    async (layout) => {
      // Subscriptions answer an unsubscribe here, which unmounting calls.
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: subscribingBridge(),
      });
      useAppAdvisorStore.setState({ layout });
      useStandaloneChatStore.setState({
        initialized: true,
        scopedWorkspaceId: BOT_PROJECT_ID,
        activeChatProjectId: BOT_PROJECT_ID,
        activeWorkEntryId: TASK_ID,
        loadingWorkEntryId: TASK_ID,
        refreshWorkEntries: (): Promise<void> => Promise.resolve(),
      });
      useCurrentUiStateStore
        .getState()
        .updateSlice('appAdvisor.window', { botId: BOT_ID });
      act(() => {
        root.render(
          <AppAdvisorWorkspaceSurface
            settingsModalOpen={false}
            onOpenSettings={(): void => undefined}
          />,
        );
      });
      await settle();
      expect(
        container.querySelector('[data-testid="bot-task-grid"]'),
      ).toBeNull();
      expect(
        container.querySelector(
          '[data-testid="app-advisor-workspace-loading"]',
        ),
      ).not.toBeNull();
      act(() => {
        useStandaloneChatStore.setState({ loadingWorkEntryId: null });
      });
      await settle();
      expect(
        container.querySelector('[data-testid="bot-task-grid"]')?.textContent,
      ).toBe(TASK_ID);
    },
  );

  it('docked, shows no New chat or separate-window button for the Orchestrator (CAN-8870)', async () => {
    useLabsExperimentsStore.setState({ snapshot: labsSnapshot() as never });
    useCurrentUiStateStore
      .getState()
      .updateSlice('appAdvisor.window', { botId: null });
    act(() => {
      root.render(<AppAdvisorDockPage />);
    });
    await settle();
    expect(
      container.querySelector('button[aria-label="Archived and deleted"]'),
    ).not.toBeNull();
    expect(container.querySelector('button[aria-label="New chat"]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Open in separate window"]'),
    ).toBeNull();
    expect(openWindowRequests).toEqual([]);
  });
});
