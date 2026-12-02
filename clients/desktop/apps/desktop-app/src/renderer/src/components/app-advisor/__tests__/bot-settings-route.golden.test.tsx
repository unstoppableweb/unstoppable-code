/** @jest-environment jsdom */
/**
 * CAN-7405 golden (BOTS-26 slice 2): a custom Bot's settings open from the
 * Bot it shows. In the Bot window, the titlebar settings button is named
 * "<Bot> settings" and opens that Bot's settings, read from the Bot
 * renderer's own route (the main window's report never reaches it). Docked
 * in the main window, the header offers the same button for a custom Bot;
 * it asks the Bot page to open the settings of the Bot it names, and the
 * Bot page opens that Bot's settings without changing the Bot it shows
 * (CAN-7405 QA fix 2). The Orchestrator keeps exactly one "Orchestrator
 * settings" button that opens its own settings.
 */
import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { LABS_EXPERIMENTS } from '@canopy/desktop-shared/lib/labs-experiments';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { AppAdvisorDockPage } from '../AppAdvisorDockPage';
import { AppAdvisorTitlebarCorner } from '../AppAdvisorTitlebarCorner';
import { AppAdvisorWindowSettings } from '../AppAdvisorWindowSettings';

const BOT_ID: BotId = 'bot_01m8pq4vhpajk3kbdp2p8bwj38';
const BOT_PROJECT_ID = projectIdForBotId(BOT_ID);
const NOW = '2026-12-01T03:10:00.000Z';

const record: BotRecord = {
  botId: BOT_ID,
  kind: 'custom',
  name: 'Docs keeper',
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
// The two settings dialogs load and save through main; this golden checks
// which one opens, and for which Bot.
jest.mock('@/components/bots/DesktopBotSettingsModal', (): object => ({
  DesktopBotSettingsModal: ({ botId }: { botId: string }): JSX.Element => (
    <div data-testid="opened-settings">{`bot:${botId}`}</div>
  ),
}));
jest.mock('@/components/app-advisor/AppAdvisorSettingsModal', (): object => ({
  AppAdvisorSettingsModal: (): JSX.Element => (
    <div data-testid="opened-settings">orchestrator</div>
  ),
}));

// The cowork top bar is the dock header's layout shell and reads the whole
// window client; this golden checks the dock's own title and buttons in it.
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

const openWindowRequests: unknown[] = [];

function labsSnapshot(botsOn: boolean): object {
  return {
    generation: 1,
    revision: 1,
    scope: 'local',
    ready: true,
    choicesReady: true,
    earlyAccessEnabled: true,
    updatedAt: NOW,
    // Main's registry entries; only Bots is on, and only when asked.
    experiments: LABS_EXPERIMENTS.map((entry) => ({
      ...entry,
      choice: null,
      listed: true,
      enabled: entry.id === BOTS_EXPERIMENT_ID && botsOn,
    })),
  };
}

const labs: { snapshot: object } = { snapshot: labsSnapshot(true) };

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
        getSnapshot: (): Promise<object> => Promise.resolve(labs.snapshot),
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

let container: HTMLDivElement;
let root: Root;

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

async function mount(element: JSX.Element): Promise<void> {
  act(() => {
    root.render(element);
  });
  await settle();
}

function settingsButtons(): HTMLButtonElement[] {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[aria-label]'),
  ).filter((button) =>
    (button.getAttribute('aria-label') ?? '').endsWith(' settings'),
  );
}

function labels(buttons: readonly HTMLButtonElement[]): string[] {
  return buttons.map((button) => button.getAttribute('aria-label') ?? '');
}

/**
 * The settings dialog the Bot page opens, and for which Bot: the Bot a
 * request named, or the Bot the page shows when it named none.
 */
async function openedSettings(named?: BotId): Promise<string | null> {
  await mount(
    <AppAdvisorWindowSettings
      {...(named === undefined ? {} : { botId: named })}
      onClose={(): void => undefined}
    />,
  );
  return (
    container.querySelector('[data-testid="opened-settings"]')?.textContent ??
    null
  );
}

function setLabs(botsOn: boolean): void {
  labs.snapshot = labsSnapshot(botsOn);
  useLabsExperimentsStore.setState({
    snapshot: labs.snapshot as never,
  });
}

/** The Bot renderer shows this Bot project (its own route). */
function botRendererShows(projectId: string): void {
  useStandaloneChatStore.setState({ scopedWorkspaceId: projectId });
}

/** The main window's record of the Bot the docked Bot page shows. */
function mainWindowShows(botId: BotId | null): void {
  useCurrentUiStateStore.getState().updateSlice('appAdvisor.window', { botId });
}

function corner(): JSX.Element {
  return (
    <AppAdvisorTitlebarCorner
      collapsed={false}
      onToggleCollapsed={(): void => undefined}
      onOpenSettings={(): void => undefined}
    />
  );
}

describe('custom Bot settings routes (CAN-7405)', () => {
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

  it('the Bot window names its titlebar button and opens settings for the custom Bot it shows', async () => {
    setLabs(true);
    botRendererShows(BOT_PROJECT_ID);
    await mount(corner());
    expect(labels(settingsButtons())).toEqual(['Docs keeper settings']);
    expect(await openedSettings()).toBe(`bot:${BOT_ID}`);
  });

  it('the Bot window keeps the Orchestrator’s button and settings for the Orchestrator, and with Bots off', async () => {
    for (const [botsOn, projectId] of [
      [true, APP_ADVISOR_PROJECT_ID],
      [false, BOT_PROJECT_ID],
    ] as const) {
      setLabs(botsOn);
      botRendererShows(projectId);
      await mount(corner());
      expect(labels(settingsButtons())).toEqual(['Orchestrator settings']);
      expect(await openedSettings()).toBe('orchestrator');
    }
  });

  it('docked, the header offers the custom Bot’s settings and asks the Bot page to open them', async () => {
    setLabs(true);
    mainWindowShows(BOT_ID);
    await mount(<AppAdvisorDockPage />);
    const buttons = settingsButtons();
    expect(labels(buttons)).toEqual(['Docs keeper settings']);
    act(() => {
      buttons[0]?.click();
    });
    await settle();
    // The request names the Bot the header shows, so the Bot page opens
    // that Bot's settings and keeps showing it.
    expect(openWindowRequests).toEqual([
      expect.objectContaining({
        botId: BOT_ID,
        openSettings: true,
        layout: 'docked',
      }),
    ]);
  });

  it('docked, the Orchestrator keeps exactly one settings button, its own', async () => {
    setLabs(true);
    mainWindowShows(null);
    await mount(<AppAdvisorDockPage />);
    const buttons = settingsButtons();
    expect(labels(buttons)).toEqual(['Orchestrator settings']);
    act(() => {
      buttons[0]?.click();
    });
    await settle();
    expect(openWindowRequests).toEqual([
      expect.objectContaining({
        botId: APP_ADVISOR_BOT_ID,
        openSettings: true,
        layout: 'docked',
      }),
    ]);
  });

  it('the Bot page opens the settings of the Bot a request names, whichever Bot it shows', async () => {
    setLabs(true);
    botRendererShows(APP_ADVISOR_PROJECT_ID);
    expect(await openedSettings(BOT_ID)).toBe(`bot:${BOT_ID}`);
    botRendererShows(BOT_PROJECT_ID);
    expect(await openedSettings(APP_ADVISOR_BOT_ID)).toBe('orchestrator');
    expect(await openedSettings(BOT_ID)).toBe(`bot:${BOT_ID}`);
    // Opening settings never changes the Bot the page shows.
    expect(useStandaloneChatStore.getState().scopedWorkspaceId).toBe(
      BOT_PROJECT_ID,
    );
  });
});
