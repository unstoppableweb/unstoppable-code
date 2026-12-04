/** @jest-environment jsdom */
/**
 * CAN-7405 golden (BOTS-26 slice 2, QA fix 2): a custom Bot's settings
 * always offer Pinned projects. The Bot window and the docked Bot page never
 * load the main window's sidebar project list, so the settings read the
 * saved projects themselves there; the main window keeps its sidebar list.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { BotProposalAutoApplySetting } from '@canopy/ui-app/bots';
import { useProjectsStore } from '@/stores/projectsStore';
import { DesktopBotSettingsModal } from '../DesktopBotSettingsModal';

const BOT_ID: BotId = 'bot_01m8pq4vhpajk3kbdp2p8bwj38';
const NOW = '2026-12-01T09:30:00.000Z';
const ALPHA_ID = '11111111-1111-4111-8111-111111111111';

const record: BotRecord = {
  botId: BOT_ID,
  kind: 'custom',
  name: 'Docs keeper',
  description: null,
  glyph: { kind: 'default' },
  // Pinned under Alpha, so the field reads how many projects it offers.
  pins: [{ projectId: ALPHA_ID, pinnedAt: NOW }],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: '227d4fba-2c74-4173-ad20-5e968510ba57',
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

function project(id: string, name: string): SidebarItem {
  return {
    type: 'cowork',
    id,
    name,
    color: '#5b8def',
    collapsed: false,
    order: 0,
  };
}

/** The saved projects main answers with. */
const SAVED: readonly SidebarItem[] = [
  project(ALPHA_ID, 'Alpha'),
  project('22222222-2222-4222-8222-222222222222', 'Beta'),
];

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

let projectReads = 0;

function installMain(): void {
  projectReads = 0;
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: callableBridge({
      loadProjects: (): Promise<object> => {
        projectReads += 1;
        return Promise.resolve({ items: SAVED, version: 1 });
      },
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

/**
 * The Pinned projects field the open settings show: its summary of the
 * projects it offers, or `null` when there is no such field.
 */
async function pinnedProjectsField(): Promise<string | null> {
  act(() => {
    root.render(
      <DesktopBotSettingsModal
        botId={BOT_ID}
        onClose={(): void => undefined}
      />,
    );
  });
  await settle();
  const field = document.body.querySelector<HTMLButtonElement>(
    'button[aria-label="Pinned projects"]',
  );
  return field === null ? null : (field.textContent ?? '');
}

describe('custom Bot settings offer Pinned projects (CAN-7405)', () => {
  beforeEach(() => {
    installMain();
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

  it('in the Bot window, where the sidebar list is never loaded, the settings read the saved projects', async () => {
    useProjectsStore.setState({ projects: [], hasHydratedProjects: false });
    // Alpha of Alpha and Beta.
    expect(await pinnedProjectsField()).toBe('1 of 2');
    expect(projectReads).toBe(1);
  });

  it('in the main window, the settings keep the loaded sidebar list', async () => {
    useProjectsStore.setState({
      projects: [
        project(ALPHA_ID, 'Alpha'),
        project('33333333-3333-4333-8333-333333333333', 'Gamma'),
        project('44444444-4444-4444-8444-444444444444', 'Delta'),
      ],
      hasHydratedProjects: true,
    });
    expect(await pinnedProjectsField()).toBe('1 of 3');
    expect(projectReads).toBe(0);
  });
});

describe('Bot settings show the pin and sidebar choice and only turn it off (CAN-8702)', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function show(
    enabled: boolean | null,
    onTurnOff: (scope: string) => void,
    scope = 'placement',
  ): HTMLElement {
    act(() => {
      root.render(
        <BotProposalAutoApplySetting
          enabled={
            enabled === null
              ? null
              : {
                  placement: enabled,
                  instructions: enabled,
                  details: false,
                }
          }
          saving={null}
          failed={null}
          onTurnOff={onTurnOff}
        />,
      );
    });
    const control = container.querySelector<HTMLElement>(
      `[data-testid="bot-settings-proposal-auto-apply-${scope}"]`,
    );
    if (control === null) throw new Error('no switch');
    return control;
  }

  it('on: the switch is on and turns it off; off: it says how to turn it on and can’t', () => {
    const turnOff = jest.fn();
    const on = show(true, turnOff);
    expect(on.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain(
      'Apply pin and sidebar changes without asking',
    );
    expect(container.textContent).toContain(
      "Agents' proposals to change only this Bot's pinned projects",
    );
    act(() => {
      on.click();
    });
    expect(turnOff).toHaveBeenCalledTimes(1);
    expect(turnOff).toHaveBeenLastCalledWith('placement');

    // CAN-8925: each kind has its own row; instructions turn off alone.
    const instructions = show(true, turnOff, 'instructions');
    expect(container.textContent).toContain(
      'Apply instruction changes without asking',
    );
    expect(container.textContent).toContain(
      'Apply name, description and avatar changes without asking',
    );
    expect(
      container
        .querySelector(
          '[data-testid="bot-settings-proposal-auto-apply-details"]',
        )
        ?.getAttribute('aria-checked'),
    ).toBe('false');
    act(() => {
      instructions.click();
    });
    expect(turnOff).toHaveBeenCalledTimes(2);
    expect(turnOff).toHaveBeenLastCalledWith('instructions');

    const off = show(false, turnOff);
    expect(off.getAttribute('aria-checked')).toBe('false');
    expect(off.hasAttribute('disabled')).toBe(true);
    expect(container.textContent).toContain(
      "To stop asking, check Don't ask again on one of their proposals.",
    );
    act(() => {
      off.click();
    });
    expect(turnOff).toHaveBeenCalledTimes(2);
  });
});
