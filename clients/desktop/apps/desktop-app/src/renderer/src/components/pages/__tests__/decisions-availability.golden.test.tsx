/** @jest-environment jsdom */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import '@/stores/chatStore';
import {
  LABS_EXPERIMENTS,
  type LabsExperimentsSnapshot,
} from '@canopy/desktop-shared/lib/labs-experiments';
import { deriveSidebarNavRegions } from '@canopy/desktop-shared/lib/sidebar-nav-layout';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { DEFAULT_SIDEBAR_NAV_LAYOUT } from '@canopy/protocol/sidebar';
import { DecisionsPage } from '@canopy/ui-app/bots/decisions';
import { createDesktopBotsClient } from '@/lib/bots/desktop-bots-client';
import { useIsPageAvailable } from '@/lib/navigation/page-availability';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  useLabsExperimentsStore,
  useLabsHiddenSidebarKeys,
  useLabsOwnedSidebarKeys,
} from '@/stores/labsExperimentsStore';
import { useNavigationStore } from '@/stores/navigationStore';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const OPEN_DECISION: BotDecisionView = {
  decisionId: 'bot_decision_11111111-1111-4111-8111-111111111111',
  botId: 'bot_01jfz8k3m4n5p6q7r8s9t0v1w2',
  state: 'open',
  revision: 1,
  content: {
    title: 'Pick the release day',
    summary: 'Choose when the update goes out.',
    blocks: 'Shipping the update.',
    context: 'Both days are free.',
    recommendation: 'Go with Tuesday.',
    questions: [
      {
        id: 'day',
        prompt: 'Which day?',
        options: [
          { id: 'tuesday', label: 'Tuesday', recommended: true },
          { id: 'thursday', label: 'Thursday' },
        ],
      },
    ],
    artifacts: [],
    links: {},
  },
  openedBy: 'bot',
  openedIn: { projectId: 'bots', worktreeId: 'home', chatId: 'chat-1' },
  openedAt: '2026-12-29T09:00:00.000Z',
  updatedAt: '2026-12-29T09:00:00.000Z',
  closedAt: null,
  snoozedUntil: null,
  replaces: null,
  replacedBy: null,
  withdrawReason: null,
  answers: [],
  waitedMs: 0,
};

function labsSnapshot(botsOn: boolean): LabsExperimentsSnapshot {
  return {
    generation: 1,
    revision: 1,
    scope: 'test',
    ready: true,
    choicesReady: true,
    earlyAccessEnabled: false,
    updatedAt: '2026-12-29T09:00:00.000Z',
    experiments: LABS_EXPERIMENTS.map((entry) => {
      const on = entry.id === BOTS_EXPERIMENT_ID && botsOn;
      return {
        ...entry,
        pages: [...entry.pages],
        sidebarKeys: [...entry.sidebarKeys],
        availability: on ? 'on' : 'hidden',
        choice: null,
        listed: false,
        enabled: on,
      };
    }),
  };
}

function setDecisionsFlag(on: boolean): void {
  const flags = useFeatureFlagsStore.getState();
  flags.setSnapshot({
    ...flags.snapshot,
    values: {
      ...flags.snapshot.values,
      [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]: on,
    },
  });
}

function SidebarRow(): JSX.Element {
  const { mainNav, more } = deriveSidebarNavRegions(
    DEFAULT_SIDEBAR_NAV_LAYOUT,
    {
      decisionsVisible: useIsPageAvailable('decisions'),
      experimentHiddenKeys: useLabsHiddenSidebarKeys(),
    },
  );
  const marked = useLabsOwnedSidebarKeys().includes('decisions');
  const shown = [...mainNav, ...more].includes('decisions');
  return (
    <output data-testid="row">
      {shown ? (marked ? 'shown as Labs' : 'shown') : 'hidden'}
    </output>
  );
}

describe('Decisions is a regular page with its own switch', () => {
  let host: HTMLElement;
  let root: Root;
  const list = jest.fn(() =>
    Promise.resolve({ kind: 'ok', decisions: [OPEN_DECISION] }),
  );

  beforeEach(() => {
    Object.assign(window, { api: { botDecisions: { list } } });
    useNavigationStore.getState().navigate('home');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const seen = (testId: string): string | null =>
    host.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;

  it.each([
    { bots: 'on', labs: labsSnapshot(true), flag: true, row: 'shown' },
    { bots: 'off', labs: labsSnapshot(false), flag: true, row: 'shown' },
    { bots: 'not known yet', labs: null, flag: true, row: 'shown' },
    { bots: 'on', labs: labsSnapshot(true), flag: false, row: 'hidden' },
  ])(
    'is $row outside Labs with Bots $bots and its own flag $flag',
    ({ labs, flag, row }) => {
      useLabsExperimentsStore.setState({ snapshot: labs });
      setDecisionsFlag(flag);
      act(() => root.render(<SidebarRow />));
      expect(seen('row')).toBe(row);
      act(() => useNavigationStore.getState().navigate('decisions'));
      expect(useNavigationStore.getState().activePage).toBe(
        flag ? 'decisions' : 'home',
      );
    },
  );

  const showPage = async (
    labs: LabsExperimentsSnapshot | null,
  ): Promise<void> => {
    await act(async () => {
      useLabsExperimentsStore.setState({ snapshot: labs });
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
  };
  const openPage = async (
    labs: LabsExperimentsSnapshot | null,
  ): Promise<void> => {
    setDecisionsFlag(true);
    useLabsExperimentsStore.setState({ snapshot: labs });
    const bots = createDesktopBotsClient();
    act(() =>
      root.render(
        <DecisionsPage
          bots={bots}
          onOpenChat={jest.fn()}
          onOpenWorktree={jest.fn()}
          onOpenUrl={jest.fn()}
        />,
      ),
    );
    await showPage(labs);
  };

  it('opens without an error while Bots are off, and lists decisions once they are on', async () => {
    await openPage(labsSnapshot(false));
    expect(seen('decisions-unavailable')).not.toBeNull();
    expect(seen('decisions-load-failed')).toBeNull();
    expect(list).not.toHaveBeenCalled();

    await showPage(labsSnapshot(true));
    expect(seen('decisions-page')).toContain(OPEN_DECISION.content.title);
    expect(seen('decisions-unavailable')).toBeNull();
  });
});
