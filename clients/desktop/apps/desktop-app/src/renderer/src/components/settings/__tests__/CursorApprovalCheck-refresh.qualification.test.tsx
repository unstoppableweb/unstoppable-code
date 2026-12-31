/** @jest-environment jsdom */
import { Activity, act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  CURSOR_APPROVAL_CHECK_PROJECT_ID,
  type ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import {
  LABS_EXPERIMENTS,
  type LabsExperimentsSnapshot,
} from '@canopy/desktop-shared/lib/labs-experiments';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
// Static import: a cold load of this module graph inside the test body counted
// against the 5s per-test timeout.
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';
import { DesktopBotAlwaysAllowSetting } from '@/components/bots/DesktopBotAlwaysAllowSetting';
import { registerLiveStepLogSuite } from '@/components/activity/details/__tests__/live-step-log-suite';
import { registerOnboardingTipsHistorySuite } from '@/components/onboarding-tips/__tests__/onboarding-tips-history-suite';
import { registerDesktopSidebarActivityInventorySuite } from '@/components/sidebar/__tests__/desktop-sidebar-activity-inventory-suite';
import { ApprovalsTab } from '../ApprovalsTab';
import { SETTINGS_SEARCH_ENTRIES } from '../catalog';
import { offeredSearchEntries } from '../catalog/search-facts';
import { useSettingsSearchFacts } from '../catalog/use-search-facts';
import { CursorApprovalCheck } from '../CursorApprovalCheck';
import { registerDataSharingDismissSuite } from './useDataSharingOptIn-dismiss-suite';
import { registerGitHubCliStatusRefetchSuite } from './useGitHubCliStatus-refetch-suite';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('@/hooks/useCurrentUiStateReporter', () => ({
  useCurrentUiStateReporter: (): void => undefined,
}));
jest.mock('@/lib/cursor-settings-actions', () => ({
  registerCursorSettingsAction: (): (() => void) => () => undefined,
}));

const CARD: ApprovalRequestEvent = {
  requestId: 'cursor-req-1',
  projectId: CURSOR_APPROVAL_CHECK_PROJECT_ID,
  worktreeId: 'cursor-check',
  chatId: 'cursor-check',
  provider: 'cursor',
  surface: 'non-chat',
  title: 'Create the check file',
  details: { kind: 'tool', toolName: 'Write' },
  policyRevision: 1,
};

let root: Root;
let container: HTMLDivElement;

function findButton(text: string): HTMLButtonElement | null {
  const match = Array.from(container.querySelectorAll('button')).find(
    (element) => element.textContent?.trim() === text,
  );
  return match instanceof HTMLButtonElement ? match : null;
}

function enabledButton(text: string): HTMLButtonElement | null {
  const match = findButton(text);
  return match && !match.disabled ? match : null;
}

async function drainMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

async function settle<T>(
  description: string,
  read: () => T | null,
): Promise<T> {
  for (let round = 0; round < 50; round += 1) {
    const value = read();
    if (value !== null) return value;
    await drainMicrotasks();
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function mount(element: JSX.Element): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(element);
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it('a refused stale allow keeps the still-live Cursor approval card', async () => {
  let deliver: (event: ApprovalRequestEvent) => void = () => undefined;
  const respond = jest.fn<Promise<boolean>, [unknown]>(() =>
    Promise.resolve(false),
  );
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      loadPreferences: (): Promise<unknown> =>
        Promise.resolve({ cursorAgentPath: '/usr/local/bin/cursor-agent' }),
      cursorApprovalCheck: {
        available: (): Promise<boolean> => Promise.resolve(true),
        run: (): Promise<unknown> => new Promise(() => undefined),
        cancel: (): Promise<void> => Promise.resolve(),
      },
      approvals: {
        onRequest: (listener: (event: ApprovalRequestEvent) => void) => {
          deliver = listener;
          return (): void => undefined;
        },
        onCancelled: (): (() => void) => () => undefined,
        respond,
        pendingRequests: (): Promise<ApprovalRequestEvent[]> =>
          Promise.resolve([{ ...CARD, policyRevision: 2 }]),
      },
    },
  });
  mount(<CursorApprovalCheck />);

  const runButton = await settle(
    'an enabled Test Cursor approvals button',
    () => enabledButton('Test Cursor approvals'),
  );
  act(() => {
    runButton.click();
  });
  act(() => {
    deliver(CARD);
  });
  const staleAllow = await settle('the Allow once button', () =>
    findButton('Allow once'),
  );
  act(() => {
    staleAllow.click();
  });
  await drainMicrotasks();

  expect(respond).toHaveBeenCalledWith(
    expect.objectContaining({ policyRevision: 1 }),
  );
  expect(
    container.querySelector('[data-testid="tool-approval-card"]'),
  ).not.toBeNull();
  expect(container.textContent).not.toContain(
    'This approval is no longer pending.',
  );

  const liveAllow = await settle('the Allow once button', () =>
    findButton('Allow once'),
  );
  act(() => {
    liveAllow.click();
  });
  await drainMicrotasks();
  expect(respond).toHaveBeenLastCalledWith(
    expect.objectContaining({ policyRevision: 2 }),
  );
});

describe('the Always allow Bot changes switch (CAN-9953)', () => {
  interface Call<T> {
    readonly resolve: (value: T) => void;
    readonly reject: (error: Error) => void;
  }
  type View = { kind: 'always_allow'; enabled: boolean };

  /** Main, answering each request only when the test says so. */
  function heldMain(): {
    readonly reads: Call<View>[];
    readonly saves: (Call<View> & { readonly enabled: boolean })[];
  } {
    const reads: Call<View>[] = [];
    const saves: (Call<View> & { readonly enabled: boolean })[] = [];
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        bots: {
          loadAlwaysAllow: (): Promise<View> =>
            new Promise((resolve, reject) => reads.push({ resolve, reject })),
          saveSettings: (request: View): Promise<View> =>
            new Promise((resolve, reject) =>
              saves.push({ resolve, reject, enabled: request.enabled }),
            ),
        },
      },
    });
    return { reads, saves };
  }

  /** A bridge that answers as given; any other request waits for ever. */
  function silentMain(answers: object): object {
    const silent: object = new Proxy((): void => undefined, {
      get: (_target, key) => (key === 'then' ? undefined : silent),
      apply: () => new Promise(() => undefined),
    });
    const subscribe = (): (() => void) => () => undefined;
    return new Proxy(answers, {
      get: (target, key): unknown =>
        Reflect.get(target, key) ??
        (/^on(?:[A-Z]|$)/.test(String(key)) ? subscribe : silent),
    });
  }

  const BOTS_ON: LabsExperimentsSnapshot = {
    generation: 1,
    revision: 1,
    scope: 'test',
    ready: true,
    choicesReady: true,
    earlyAccessEnabled: false,
    updatedAt: '2026-12-11T00:00:00.000Z',
    experiments: LABS_EXPERIMENTS.filter(
      (entry) => entry.id === BOTS_EXPERIMENT_ID,
    ).map((entry) => ({
      ...entry,
      pages: [...entry.pages],
      sidebarKeys: [...entry.sidebarKeys],
      availability: 'offered',
      choice: true,
      listed: true,
      enabled: true,
    })),
  };

  const view = (enabled: boolean): View => ({ kind: 'always_allow', enabled });

  function toggle(): HTMLElement {
    const found = container.querySelector<HTMLElement>(
      '[data-testid="settings-bots-always-allow"]',
    );
    if (found === null) throw new Error('No Always allow switch');
    return found;
  }

  /** The switch, and the failure under it. */
  function shown(): { on: string | null; failure: boolean } {
    return {
      on: toggle().getAttribute('aria-checked'),
      failure:
        container.querySelector(
          '[data-testid="settings-bots-always-allow-failure"]',
        ) !== null,
    };
  }

  async function step(run: () => void): Promise<void> {
    act(run);
    await drainMicrotasks();
  }

  const focus = (): void => void window.dispatchEvent(new Event('focus'));

  async function mountAt(
    enabled: boolean,
  ): Promise<ReturnType<typeof heldMain>> {
    const main = heldMain();
    mount(<DesktopBotAlwaysAllowSetting />);
    await step(() => main.reads[0]?.resolve(view(enabled)));
    expect(shown()).toEqual({ on: String(enabled), failure: false });
    return main;
  }

  it.each([true, false])(
    'ends on the saved value (%s) when the window gets focus during a slow save',
    async (next) => {
      const { reads, saves } = await mountAt(!next);
      // A read already out when the save starts.
      await step(focus);
      await step(() => toggle().click());
      expect(saves.map((save) => save.enabled)).toEqual([next]);
      // Two focuses while it saves.
      await step(focus);
      await step(focus);
      await step(() => saves[0]?.resolve(view(next)));
      // The read from before the save answers late, with the old value.
      await step(() => reads[1]?.resolve(view(!next)));
      expect(shown()).toEqual({ on: String(next), failure: false });
      // Neither read during the save: one read follows for both.
      expect(reads).toHaveLength(3);
      await step(() => reads[2]?.resolve(view(next)));
      expect(shown()).toEqual({ on: String(next), failure: false });
    },
  );

  it('shows a failed save, then what main has, and drops a failed read the save overtook', async () => {
    const { reads, saves } = await mountAt(false);
    await step(focus);
    await step(() => toggle().click());
    await step(() => reads[1]?.reject(new Error('read failed')));
    expect(shown()).toEqual({ on: 'false', failure: false });
    await step(focus);
    await step(() => saves[0]?.reject(new Error('reply lost')));
    // The focus and the failure share one read.
    expect(reads).toHaveLength(3);
    expect(shown().failure).toBe(true);
    // Until main says what it has, the old value takes no click.
    await step(focus);
    await step(() => reads[2]?.resolve(view(false)));
    await step(() => toggle().click());
    expect(saves).toHaveLength(1);
    await step(() => reads[3]?.resolve(view(true)));
    expect(shown()).toEqual({ on: 'true', failure: true });
    await step(() => toggle().click());
    expect(saves).toHaveLength(2);
  });

  it('keeps the answer of a save that ends while Settings hides the page', async () => {
    const { reads, saves } = heldMain();
    const page = (mode: 'visible' | 'hidden'): JSX.Element => (
      <Activity mode={mode}>
        <DesktopBotAlwaysAllowSetting />
      </Activity>
    );
    mount(page('visible'));
    await step(() => reads[0]?.resolve(view(true)));
    await step(() => toggle().click());
    await step(() => root.render(page('hidden')));
    await step(() => saves[0]?.reject(new Error('not saved')));
    expect(reads).toHaveLength(1);
    await step(() => root.render(page('visible')));
    await step(() => reads[1]?.resolve(view(true)));
    expect(shown()).toEqual({ on: 'true', failure: true });

    // Back before the save is answered: its answer, then one read.
    await step(() => toggle().click());
    await step(() => root.render(page('hidden')));
    await step(() => root.render(page('visible')));
    expect(reads).toHaveLength(2);
    await step(() => saves[1]?.resolve(view(false)));
    expect(shown()).toEqual({ on: 'false', failure: false });
    expect(reads).toHaveLength(3);
  });

  it('asks nothing more once unmounted during a save', async () => {
    const { reads, saves } = await mountAt(false);
    await step(() => toggle().click());
    await step(focus);
    await step(() => root.render(null));
    await step(() => saves[0]?.reject(new Error('reply lost')));
    await step(focus);
    expect(reads).toHaveLength(1);
  });

  it.each([
    { mode: 'local', bots: 'on', offered: true },
    { mode: 'local', bots: 'off', offered: false },
    { mode: 'remote', bots: 'on', offered: false },
  ])(
    'a $mode window with Bots $bots offers the row and its search entry: $offered',
    async ({ mode, bots: botsChoice, offered }) => {
      const { reads } = heldMain();
      const { bots } = window.api;
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: silentMain({
          bots: silentMain(bots),
          // Permissions draws its sections once this read ends either way.
          loadPreferences: () => Promise.reject(new Error('no preferences')),
          remoteControl: silentMain({ getContext: () => ({ mode }) }),
        }),
      });
      Object.defineProperty(window, 'canopyClientTransport', {
        configurable: true,
        value: silentMain({}),
      });
      // The snapshot a Remote Control window has is its host's.
      useLabsExperimentsStore.setState({
        snapshot: botsChoice === 'on' ? BOTS_ON : null,
      });
      let found: readonly string[] = [];
      function Search(): null {
        found = offeredSearchEntries(
          SETTINGS_SEARCH_ENTRIES,
          useSettingsSearchFacts(),
        ).map((entry) => entry.id);
        return null;
      }
      mount(
        <CanopyClientProvider client={ipcCanopyClient}>
          <ApprovalsTab />
          <Search />
        </CanopyClientProvider>,
      );
      await drainMicrotasks();
      expect(
        container.querySelector('[data-testid="approval-rules-table"]'),
      ).not.toBeNull();
      expect(found).toContain('agents-approval-rules');
      expect(found.includes('permissions-bots-always-allow')).toBe(offered);
      expect(
        container.querySelector(
          '[data-testid="settings-bots-always-allow-row"]',
        ) !== null,
      ).toBe(offered);
      expect(reads).toHaveLength(offered ? 1 : 0);
    },
  );
});

registerDataSharingDismissSuite();
registerGitHubCliStatusRefetchSuite();
registerDesktopSidebarActivityInventorySuite();
registerOnboardingTipsHistorySuite();
registerLiveStepLogSuite();
