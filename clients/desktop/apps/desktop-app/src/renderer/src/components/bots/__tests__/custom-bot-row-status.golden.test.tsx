/** @jest-environment jsdom */
/**
 * CAN-8950 golden: a custom Bot's sidebar row shows its working spinner and
 * unread dot from the main renderer's chat mirror, as the Orchestrator row
 * does. A reply is unseen unless the focused Bot window shows that same Bot:
 * another Bot's reply while one Bot is on screen gets the dot. Opening the
 * Bot in the focused window clears it.
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useBotOpeningStore } from '@/stores/botOpeningStore';
import { useDesktopBotsSidebar } from '../useDesktopBotsSidebar';

const BOT_ID: BotId = 'bot_01m8s1g2qf0nex3ns0tne8ac24';
const IDLE_BOT_ID: BotId = 'bot_01m8s1g2qf0nex3ns0tne8ac25';
const BOT_PROJECT_ID = projectIdForBotId(BOT_ID);
const IDLE_PROJECT_ID = projectIdForBotId(IDLE_BOT_ID);
const NOW = '2026-12-03T10:00:00.000Z';
const TURN_CHAT_ID = '894fc9eb-0000-4000-8000-000000000950';

function bot(botId: BotId, name: string): BotRecord {
  return {
    botId,
    kind: 'custom',
    name,
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: null,
    primaryRevision: 0,
    createdAt: NOW,
    updatedAt: NOW,
    revision: 1,
    deletedAt: null,
  } as unknown as BotRecord;
}

const DEFAULT_BOT = {
  ...bot('bot_01m8s1g2qf0nex3ns0tne8ac26', 'Orchestrator'),
  botId: APP_ADVISOR_BOT_ID,
  kind: 'default',
} as unknown as BotRecord;

jest.mock('@canopy/app-state/bots', (): object => ({
  ...jest.requireActual<object>('@canopy/app-state/bots'),
  useSharedBotsSnapshot: (): BotsSnapshot => ({
    status: 'ready',
    bots: [DEFAULT_BOT, bot(BOT_ID, 'Release Lead'), bot(IDLE_BOT_ID, 'Idle')],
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

let defaultInput = { thinking: false, unread: false, open: false };

function Sidebar(): JSX.Element {
  const sidebar = useDesktopBotsSidebar({
    // Row status only: no Orchestrator chats listed under its row.
    appAdvisorEntries: [],
    appAdvisorActiveEntryId: null,
    appAdvisorDocked: false,
    appAdvisorOpen: defaultInput.open,
    appAdvisorThinking: defaultInput.thinking,
    appAdvisorUnread: defaultInput.unread,
    orchestratorPageEnabled: true,
    onOpenAppAdvisor: () => undefined,
    onOpenBotsList: () => undefined,
  });
  return <>{sidebar.section}</>;
}

function tab(id: string, status: string, unread: boolean): unknown {
  return { id, title: id, status, unread, messages: [] };
}

function setMirror(
  slices: Record<string, { status: string; unread: boolean }[]>,
): void {
  const worktreeChats: Record<string, unknown> = {};
  for (const [key, tabs] of Object.entries(slices)) {
    worktreeChats[key] = {
      activeTabId: '',
      tabs: tabs.map((t, i) => tab(`${key}-${i}`, t.status, t.unread)),
    };
  }
  act(() => {
    useChatStore.setState({ worktreeChats } as never);
  });
}

/** One Claude turn of `projectId`'s chat, as main sends it to this window. */
function turn(projectId: string): void {
  const events: Record<string, unknown>[] = [
    { type: 'canopy_user_prompt', text: 'Reply with the single word: ready' },
    {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'ready' }] },
    },
    { type: 'result', subtype: 'success', is_error: false, result: 'ready' },
  ];
  for (const data of events) {
    act(() => {
      useChatStore.getState().handleChatEvent({
        projectId,
        worktreeId: 'entry-1',
        chatId: TURN_CHAT_ID,
        data,
      });
    });
  }
}

function mirroredUnread(projectId: string): boolean | undefined {
  return useChatStore
    .getState()
    .worktreeChats[
      `${projectId}/entry-1`
    ]?.tabs.find((t) => t.id === TURN_CHAT_ID)?.unread;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('custom Bot row status (CAN-8950)', () => {
  let container: HTMLDivElement;
  let root: Root;

  const q = (botId: string, suffix: string): Element | null =>
    container.querySelector(`[data-testid="sidebar-bot-${botId}${suffix}"]`);

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    defaultInput = { thinking: false, unread: false, open: false };
    useNavigationStore.setState({
      appAdvisorOpen: false,
      appAdvisorFocused: false,
    });
    useCurrentUiStateStore.getState().updateSlice('appAdvisor.window', null);
    useBotOpeningStore.setState({ openingBotId: null });
    setMirror({});
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    jest.restoreAllMocks();
  });

  async function render(): Promise<void> {
    act(() => root.render(<Sidebar />));
    await settle();
  }

  it('renders the rows', async () => {
    await render();
    expect(q(BOT_ID, '')).not.toBeNull();
    expect(q(IDLE_BOT_ID, '')).not.toBeNull();
    expect(q(APP_ADVISOR_BOT_ID, '')).not.toBeNull();
  });

  it('shows working while a custom Bot chat streams, and neither on an idle Bot', async () => {
    setMirror({
      [`${BOT_PROJECT_ID}/entry-1`]: [{ status: 'streaming', unread: false }],
      [`${IDLE_PROJECT_ID}/entry-1`]: [{ status: 'idle', unread: false }],
    });
    await render();
    expect(q(BOT_ID, '-thinking')).not.toBeNull();
    expect(q(BOT_ID, '-unread')).toBeNull();
    expect(q(IDLE_BOT_ID, '-thinking')).toBeNull();
    expect(q(IDLE_BOT_ID, '-unread')).toBeNull();
  });

  it('shows unread after the turn ends with a reply not seen', async () => {
    setMirror({
      [`${BOT_PROJECT_ID}/entry-1`]: [{ status: 'streaming', unread: false }],
    });
    await render();
    expect(q(BOT_ID, '-thinking')).not.toBeNull();
    setMirror({
      [`${BOT_PROJECT_ID}/entry-1`]: [
        { status: 'idle', unread: false },
        { status: 'idle', unread: true },
      ],
    });
    await settle();
    expect(q(BOT_ID, '-thinking')).toBeNull();
    expect(q(BOT_ID, '-unread')).not.toBeNull();
  });

  it('clears unread when the person opens that Bot (focused Bot window shows it)', async () => {
    setMirror({
      [`${BOT_PROJECT_ID}/entry-1`]: [{ status: 'idle', unread: true }],
      [`${IDLE_PROJECT_ID}/entry-1`]: [{ status: 'idle', unread: true }],
    });
    await render();
    expect(q(BOT_ID, '-unread')).not.toBeNull();
    defaultInput = { ...defaultInput, open: true };
    act(() => {
      useCurrentUiStateStore
        .getState()
        .updateSlice('appAdvisor.window', { botId: BOT_ID });
      useNavigationStore.setState({
        appAdvisorOpen: true,
        appAdvisorFocused: true,
      });
    });
    act(() => root.render(<Sidebar />));
    await settle();
    expect(q(BOT_ID, '-unread')).toBeNull();
    const chats = useChatStore.getState().worktreeChats;
    expect(chats[`${BOT_PROJECT_ID}/entry-1`]?.tabs[0]?.unread).toBe(false);
    // Another Bot's unread stays.
    expect(chats[`${IDLE_PROJECT_ID}/entry-1`]?.tabs[0]?.unread).toBe(true);
    expect(q(IDLE_BOT_ID, '-unread')).not.toBeNull();
  });

  it('does not read a shown Bot while the Bot window is not focused', async () => {
    setMirror({
      [`${BOT_PROJECT_ID}/entry-1`]: [{ status: 'idle', unread: true }],
    });
    act(() => {
      useCurrentUiStateStore
        .getState()
        .updateSlice('appAdvisor.window', { botId: BOT_ID });
      useNavigationStore.setState({
        appAdvisorOpen: true,
        appAdvisorFocused: false,
      });
    });
    await render();
    const chats = useChatStore.getState().worktreeChats;
    expect(chats[`${BOT_PROJECT_ID}/entry-1`]?.tabs[0]?.unread).toBe(true);
  });

  it('keeps the default Bot row on its input, ignoring the mirror', async () => {
    defaultInput = { thinking: true, unread: true, open: false };
    setMirror({
      [`app-advisor/entry-1`]: [{ status: 'idle', unread: false }],
    });
    await render();
    expect(q(APP_ADVISOR_BOT_ID, '-thinking')).not.toBeNull();
    expect(q(APP_ADVISOR_BOT_ID, '-unread')).not.toBeNull();
    expect(q(BOT_ID, '-thinking')).toBeNull();
  });

  it('keeps the opening spinner on top of the status', async () => {
    setMirror({
      [`${BOT_PROJECT_ID}/entry-1`]: [{ status: 'idle', unread: true }],
    });
    act(() => {
      useBotOpeningStore.setState({ openingBotId: BOT_ID });
    });
    await render();
    expect(q(BOT_ID, '-opening')).not.toBeNull();
    act(() => {
      useBotOpeningStore.setState({ openingBotId: null });
    });
    await settle();
    expect(q(BOT_ID, '-opening')).toBeNull();
    expect(q(BOT_ID, '-unread')).not.toBeNull();
  });
  describe('a turn that ends while a custom Bot is shown in the focused Bot window', () => {
    function showFocused(botId: BotId): void {
      defaultInput = { ...defaultInput, open: true };
      act(() => {
        useCurrentUiStateStore
          .getState()
          .updateSlice('appAdvisor.window', { botId });
        useNavigationStore.setState({
          appAdvisorOpen: true,
          appAdvisorFocused: true,
        });
      });
    }

    it("marks another Bot's reply unread on its row", async () => {
      showFocused(BOT_ID);
      await render();
      turn(IDLE_PROJECT_ID);
      await settle();
      expect(mirroredUnread(IDLE_PROJECT_ID)).toBe(true);
      expect(q(IDLE_BOT_ID, '-unread')).not.toBeNull();
      expect(q(BOT_ID, '-unread')).toBeNull();
    });

    it("leaves the shown Bot's own reply read", async () => {
      showFocused(BOT_ID);
      await render();
      turn(BOT_PROJECT_ID);
      await settle();
      expect(mirroredUnread(BOT_PROJECT_ID)).toBe(false);
      expect(q(BOT_ID, '-unread')).toBeNull();
    });

    it("leaves the Orchestrator's reply read, as before", async () => {
      showFocused(BOT_ID);
      await render();
      turn(APP_ADVISOR_PROJECT_ID);
      await settle();
      expect(mirroredUnread(APP_ADVISOR_PROJECT_ID)).not.toBe(true);
      expect(
        useChatStore
          .getState()
          .unreadWorktreeKeys.has(`${APP_ADVISOR_PROJECT_ID}/entry-1`),
      ).toBe(false);
    });
  });
});
