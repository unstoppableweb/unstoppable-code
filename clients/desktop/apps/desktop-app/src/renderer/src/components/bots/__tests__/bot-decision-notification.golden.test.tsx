/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BotDecisionAnswerInput,
  BotDecisionAnswerOutcome,
  BotsClient,
} from '@canopy/app-core';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import type {
  InAppNotificationPreferences,
  NotificationCategoryMap,
  OsNotificationPreferences,
} from '@canopy/protocol/preferences';
import { NOTIFICATION_KIND_CATEGORIES } from '@/components/settings/notification-settings';
import {
  refreshInAppNotificationPrefs,
  refreshOsNotificationPrefs,
} from '@/lib/osNotifications';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';
import { LABS_EXPERIMENTS } from '@canopy/desktop-shared/lib/labs-experiments';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useNavigationStore } from '@/stores/navigationStore';
import { decisionsStoreFor } from '@canopy/ui-app/bots/decisions';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  resetToastStack,
  toastStack,
  type PinnedToast,
} from '@/stores/toastStore';
import {
  useBotDecisionEntryPoints,
  useWorktreeHasWaitingDecision,
} from '../useBotDecisionEntryPoints';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BOT = 'bot_01jfz8k3m4n5p6q7r8s9t0v1w2';
const PROJECT = 'project-canopy';
const WORKTREE = '0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8';
const NOW = Date.parse('2026-12-25T09:01:00.000Z');

let mockClient: {
  readonly capabilities: { readonly bots: boolean };
  readonly bots: BotsClient;
} | null = null;

jest.mock('@canopy/app-state', (): Record<string, unknown> => ({
  ...jest.requireActual<Record<string, unknown>>('@canopy/app-state'),
  useOptionalCanopyClient: (): typeof mockClient => mockClient,
}));

function decision(
  index: number,
  title: string,
  openedAt: string,
  worktreeRef: string = WORKTREE,
): BotDecisionView {
  return {
    decisionId: `bot_decision_${String(index).repeat(8)}-1111-4111-8111-111111111111`,
    botId: BOT,
    state: 'open',
    revision: 1,
    content: {
      title,
      summary: 'Pick how the review goes.',
      blocks: 'Shipping the change.',
      context: 'The mockups are attached.',
      recommendation: 'Go with the first option.',
      questions: [
        {
          id: 'pick',
          prompt: 'Which one?',
          options: [
            { id: 'a', label: 'Option A', recommended: true },
            { id: 'b', label: 'Option B' },
          ],
        },
      ],
      artifacts: [],
      links: { worktree: { projectId: PROJECT, taskId: worktreeRef } },
    },
    openedBy: 'bot',
    openedIn: { projectId: 'bots', worktreeId: 'home', chatId: 'chat-1' },
    openedAt,
    updatedAt: openedAt,
    closedAt: null,
    snoozedUntil: null,
    replaces: null,
    replacedBy: null,
    withdrawReason: null,
    answers: [],
    waitedMs: 0,
  };
}

function categories(off: readonly string[]): NotificationCategoryMap {
  const all: NotificationCategoryMap = {
    chat: true,
    script: true,
    hook: true,
    gitCommit: true,
    gitPush: true,
    prCreate: true,
    pipeline: true,
    terminal: true,
    runComment: true,
    botLogin: true,
    botDecision: true,
    activation: true,
  };
  for (const key of Object.keys(all))
    if (off.includes(key)) Object.assign(all, { [key]: false });
  return all;
}

function setNotificationPrefs(off: readonly string[]): void {
  const inApp: InAppNotificationPreferences = {
    enabled: true,
    categories: categories(off),
  };
  const os: OsNotificationPreferences = {
    enabled: true,
    skipWhenFocused: false,
    defaultSound: 'System',
    categories: categories(off),
    categorySounds: {
      chat: 'Default',
      script: 'Default',
      hook: 'Default',
      gitCommit: 'Default',
      gitPush: 'Default',
      prCreate: 'Default',
      pipeline: 'Default',
      terminal: 'Default',
      runComment: 'Default',
      botLogin: 'Default',
      botDecision: 'Default',
      activation: 'Default',
    },
  };
  refreshInAppNotificationPrefs(inApp);
  refreshOsNotificationPrefs(os);
}

interface FakeDaemon {
  readonly answers: BotDecisionAnswerInput[];
  readonly bots: BotsClient;
  readonly open: (next: BotDecisionView) => void;
  readonly revise: (next: BotDecisionView) => void;
  readonly answerElsewhere: (decisionId: string) => void;
}

function createDaemon(initial: readonly BotDecisionView[]): FakeDaemon {
  let decisions = [...initial];
  const answers: BotDecisionAnswerInput[] = [];
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const close = (decisionId: string): BotDecisionView | null => {
    const current = decisions.find((item) => item.decisionId === decisionId);
    if (current === undefined || current.state !== 'open') return null;
    const answered: BotDecisionView = {
      ...current,
      state: 'answered',
      revision: current.revision + 1,
      closedAt: new Date(NOW).toISOString(),
    };
    decisions = decisions.map((item) =>
      item.decisionId === decisionId ? answered : item,
    );
    return answered;
  };
  const answer = (
    request: BotDecisionAnswerInput,
  ): Promise<BotDecisionAnswerOutcome> => {
    answers.push(request);
    const answered = close(request.decisionId);
    if (answered === null)
      return Promise.resolve({ ok: false, reason: 'changed' });
    notify();
    return Promise.resolve({
      ok: true,
      decision: answered,
      delivery: 'delivered',
    });
  };
  const unsupported = (): never => {
    throw new Error('Not used by the decision notification.');
  };
  const bots: BotsClient = {
    list: () => Promise.resolve({ status: 'unavailable' }),
    create: unsupported,
    update: unsupported,
    setPins: unsupported,
    updatePlacement: unsupported,
    setPlacementPins: unsupported,
    delete: unsupported,
    archive: unsupported,
    unarchive: unsupported,
    archiveProgress: unsupported,
    botDecisions: () => Promise.resolve({ status: 'ok', decisions }),
    answerBotDecision: answer,
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
  return {
    answers,
    bots,
    open: (next): void => {
      decisions = [...decisions, next];
      notify();
    },
    revise: (next): void => {
      decisions = decisions.map((item) =>
        item.decisionId === next.decisionId ? next : item,
      );
      notify();
    },
    answerElsewhere: (decisionId): void => {
      close(decisionId);
      notify();
    },
  };
}

function decisionToasts(): readonly PinnedToast[] {
  return toastStack
    .getSnapshot()
    .filter((toast) => toast.meta?.category === 'Bot Decision');
}

function Host(): null {
  useBotDecisionEntryPoints();
  document.body.dataset.worktreeDecision = String(
    useWorktreeHasWaitingDecision({
      projectId: PROJECT,
      worktreeId: WORKTREE,
      names: ['card-review'],
    }),
  );
  return null;
}

async function settle(): Promise<void> {
  for (let round = 0; round < 6; round += 1)
    await act(async () => {
      await Promise.resolve();
    });
}

describe('"Bot needs a decision" notification with its own setting (CAN-11075)', () => {
  let host: HTMLElement;
  let root: Root;
  const showOsNotification = jest.fn(() => Promise.resolve({ shown: true }));

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    resetToastStack();
    useLabsExperimentsStore.setState({
      snapshot: {
        generation: 1,
        revision: 1,
        scope: 'test',
        ready: true,
        choicesReady: true,
        earlyAccessEnabled: false,
        updatedAt: '2026-12-25T09:00:00.000Z',
        experiments: LABS_EXPERIMENTS.filter(
          (entry) => entry.id === BOTS_EXPERIMENT_ID,
        ).map((entry) => ({
          ...entry,
          pages: [...entry.pages],
          sidebarKeys: [...entry.sidebarKeys],
          availability: 'on',
          choice: true,
          listed: true,
          enabled: true,
        })),
      },
    });
    const flags = useFeatureFlagsStore.getState();
    flags.setSnapshot({
      ...flags.snapshot,
      values: {
        ...flags.snapshot.values,
        [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]: true,
      },
    });
    showOsNotification.mockClear();
    Object.assign(window, {
      api: {
        showOsNotification,
        onOsNotificationClicked: () => (): undefined => undefined,
        onOsNotificationClosed: () => (): undefined => undefined,
      },
    });
    document.body.dataset.rendererSurface = 'main';
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    mockClient = null;
    jest.useRealTimers();
  });

  async function mount(daemon: FakeDaemon): Promise<void> {
    mockClient = { capabilities: { bots: true }, bots: daemon.bots };
    await act(async () => {
      root.render(<Host />);
      await Promise.resolve();
    });
    await settle();
  }

  it('tells the person once, approves as recommended right away, and goes when answered anywhere', async () => {
    setNotificationPrefs([]);
    const recent = decision(
      1,
      'Review the card design',
      '2026-12-25T09:00:00.000Z',
    );
    const stale = decision(2, 'Pick a follow-up', '2026-12-24T09:00:00.000Z');
    const daemon = createDaemon([recent, stale]);
    await mount(daemon);

    expect(decisionToasts().map((toast) => toast.key)).toEqual([
      `bot-decision:${recent.decisionId}`,
    ]);
    const [first] = decisionToasts();
    expect(first?.meta?.title).toContain('A Bot');
    expect(first?.message).toContain('Option A');
    expect(showOsNotification).toHaveBeenCalledTimes(1);
    expect(document.body.dataset.worktreeDecision).toBe('true');

    await act(async () => {
      await first?.meta?.action?.onClick();
    });
    await settle();
    expect(daemon.answers).toEqual([
      {
        botId: BOT,
        decisionId: recent.decisionId,
        expectedRevision: 1,
        answer: { kind: 'approve_recommended' },
      },
    ]);
    expect(decisionToasts()).toEqual([]);

    const later = decision(
      3,
      'Merge the dots change',
      '2026-12-25T09:01:00.000Z',
    );
    await act(async () => {
      daemon.open(later);
      await Promise.resolve();
    });
    await settle();
    expect(decisionToasts().map((toast) => toast.key)).toEqual([
      `bot-decision:${later.decisionId}`,
    ]);

    await act(async () => {
      daemon.answerElsewhere(later.decisionId);
      await Promise.resolve();
    });
    await settle();
    expect(decisionToasts()).toEqual([]);
    expect(daemon.answers).toHaveLength(1);

    const another = decision(
      4,
      'Pick the next ticket',
      '2026-12-25T09:01:00.000Z',
    );
    await act(async () => {
      daemon.open(another);
      await Promise.resolve();
    });
    await settle();
    await act(async () => {
      decisionToasts()[0]?.meta?.secondaryAction?.onClick();
      await Promise.resolve();
    });
    expect(useNavigationStore.getState().activePage).toBe('decisions');
    expect(daemon.answers).toHaveLength(1);
  });

  it('offers only Open when the body cannot show the recommendation, and goes when the feature turns off', async () => {
    setNotificationPrefs([]);
    const single = decision(
      6,
      'Review the card design',
      '2026-12-25T09:00:00.000Z',
    );
    const several: BotDecisionView = {
      ...single,
      decisionId: decision(7, '', single.openedAt).decisionId,
      content: {
        ...single.content,
        title: 'Plan the release',
        questions: [
          ...single.content.questions,
          { ...single.content.questions[0], id: 'pick-two' },
        ],
      },
    };
    const daemon = createDaemon([several]);
    await mount(daemon);

    const [toast] = decisionToasts();
    expect(toast?.message).toBe('Plan the release');
    expect(toast?.meta?.action?.testId).toBe('bot-decision-notification-open');
    expect(toast?.meta?.secondaryAction).toBeUndefined();
    await act(async () => {
      await toast?.meta?.action?.onClick();
    });
    expect(useNavigationStore.getState().activePage).toBe('decisions');
    expect(daemon.answers).toEqual([]);

    const flags = useFeatureFlagsStore.getState();
    await act(async () => {
      flags.setSnapshot({
        ...flags.snapshot,
        values: {
          ...flags.snapshot.values,
          [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]: false,
        },
      });
      await Promise.resolve();
    });
    await settle();
    expect(decisionToasts()).toEqual([]);
    expect(document.body.dataset.worktreeDecision).toBe('false');

    await act(async () => {
      flags.setSnapshot({
        ...flags.snapshot,
        values: {
          ...flags.snapshot.values,
          [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]: true,
        },
      });
      await Promise.resolve();
    });
    await settle();
    expect(document.body.dataset.worktreeDecision).toBe('true');
    expect(decisionToasts()).toEqual([]);
  });

  it('opens a decision with an unsent note, or one the Bot revised, instead of approving it', async () => {
    setNotificationPrefs([]);
    const shown = decision(
      8,
      'Review the card design',
      '2026-12-25T09:00:00.000Z',
    );
    const daemon = createDaemon([shown]);
    await mount(daemon);
    const [toast] = decisionToasts();
    expect(toast?.message).toContain('Option A');

    const drafts = decisionsStoreFor(daemon.bots)?.drafts;
    drafts?.update(shown.decisionId, (draft) => ({ ...draft, note: 'Wait' }));
    await act(async () => {
      await toast?.meta?.action?.onClick();
    });
    expect(daemon.answers).toEqual([]);
    expect(useNavigationStore.getState().activePage).toBe('decisions');
    drafts?.clear(shown.decisionId);
    useNavigationStore.getState().navigate('home');

    await act(async () => {
      daemon.revise({
        ...shown,
        revision: 2,
        content: {
          ...shown.content,
          questions: [
            {
              id: 'pick',
              prompt: 'Which one?',
              options: [
                { id: 'a', label: 'Option A' },
                { id: 'b', label: 'Option B', recommended: true },
              ],
            },
          ],
        },
      });
      await Promise.resolve();
    });
    await settle();
    await act(async () => {
      await toast?.meta?.action?.onClick();
    });
    await settle();
    expect(daemon.answers).toEqual([]);
    expect(useNavigationStore.getState().activePage).toBe('decisions');
  });

  it('tells the person again when a snooze ends, with the app open or closed', async () => {
    setNotificationPrefs([]);
    const snoozed = (index: number, until: string): BotDecisionView => ({
      ...decision(index, 'Pick a follow-up', '2026-12-24T09:00:00.000Z'),
      snoozedUntil: until,
    });
    const endedWhileClosed = snoozed(1, '2026-12-25T08:58:00.000Z');
    const endsWhileOpen = snoozed(2, '2026-12-25T09:05:00.000Z');
    const daemon = createDaemon([endedWhileClosed, endsWhileOpen]);
    await mount(daemon);
    expect(decisionToasts().map((toast) => toast.key)).toEqual([
      `bot-decision:${endedWhileClosed.decisionId}`,
    ]);

    for (let minute = 0; minute < 5; minute += 1)
      await act(() => jest.advanceTimersByTimeAsync(60_000));
    await settle();
    expect(decisionToasts().map((toast) => toast.key)).toContain(
      `bot-decision:${endsWhileOpen.decisionId}`,
    );
  });

  it('stays quiet when only the Bot decision setting is off', async () => {
    setNotificationPrefs(NOTIFICATION_KIND_CATEGORIES.botDecisions);
    expect(NOTIFICATION_KIND_CATEGORIES.botDecisions).toEqual(['botDecision']);
    const daemon = createDaemon([]);
    await mount(daemon);

    await act(async () => {
      daemon.open(
        decision(
          5,
          'Review the card design',
          '2026-12-25T09:01:00.000Z',
          'Card-Review',
        ),
      );
      await Promise.resolve();
    });
    await settle();
    expect(decisionToasts()).toEqual([]);
    expect(showOsNotification).not.toHaveBeenCalled();
    expect(document.body.dataset.worktreeDecision).toBe('true');
  });
});
