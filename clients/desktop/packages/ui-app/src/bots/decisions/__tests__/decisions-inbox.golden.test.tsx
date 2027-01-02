/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BotDecisionAnswerInput,
  BotDecisionAnswerOutcome,
  BotsClient,
} from '@canopy/app-core';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { DECISION_UNDO_MS, useWaitingDecisionCount } from '../decisions-store';
import { requestDecisionFocus } from '../decision-focus';
import { DECISIONS_COPY } from '../decisions-copy';
import { DecisionsPage } from '../DecisionsPage';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BOT = 'bot_01jfz8k3m4n5p6q7r8s9t0v1w2';
const FIRST = 'bot_decision_11111111-1111-4111-8111-111111111111';
const SECOND = 'bot_decision_22222222-2222-4222-8222-222222222222';
const THIRD = 'bot_decision_33333333-3333-4333-8333-333333333333';
const TITLES: Readonly<Record<string, string>> = {
  [FIRST]: 'Review the card design',
  [SECOND]: 'Merge the sidebar change',
  [THIRD]: 'Pick the release day',
};

function openDecision(decisionId: string, minute: number): BotDecisionView {
  const openedAt = `2026-12-25T09:0${String(minute)}:00.000Z`;
  return {
    decisionId,
    botId: BOT,
    state: 'open',
    revision: 1,
    content: {
      title: TITLES[decisionId] ?? decisionId,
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
      links: {},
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

type Reply = 'accept' | 'changed' | 'refused' | 'failed' | 'unknown';

interface FakeDaemon {
  readonly bots: BotsClient;
  readonly received: BotDecisionAnswerInput[];
  readonly open: (decision: BotDecisionView) => void;
  readonly reply: (kind: Reply) => void;
}

function createDaemon(initial: readonly BotDecisionView[]): FakeDaemon {
  let decisions = [...initial];
  const received: BotDecisionAnswerInput[] = [];
  const waiting: ((kind: Reply) => void)[] = [];
  const listeners = new Set<() => void>();
  const accept = (request: BotDecisionAnswerInput): BotDecisionView => {
    const current = decisions.find(
      (decision) => decision.decisionId === request.decisionId,
    );
    if (current === undefined) throw new Error('No such decision');
    const at = new Date(Date.now()).toISOString();
    const { answer } = request;
    const approved = answer.kind !== 'hold' && answer.kind !== 'snooze';
    const next: BotDecisionView = {
      ...current,
      state: approved ? 'answered' : answer.kind === 'hold' ? 'held' : 'open',
      snoozedUntil: answer.kind === 'snooze' ? answer.until : null,
      closedAt: approved ? at : null,
      revision: current.revision + 1,
      answers: [
        ...current.answers,
        {
          answer,
          answeredBy: 'person',
          answeredAt: at,
          revision: current.revision + 1,
          delivery: {
            userMessageId: `message-${String(received.length)}`,
            state: 'delivered',
            attempts: 1,
            deliveredAt: at,
          },
        },
      ],
    };
    decisions = decisions.map((decision) =>
      decision.decisionId === next.decisionId ? next : decision,
    );
    return next;
  };
  const unused = (): never => {
    throw new Error('Not used by the Decisions inbox.');
  };
  const bots: BotsClient = {
    list: () => Promise.resolve({ status: 'unavailable' }),
    create: unused,
    update: unused,
    setPins: unused,
    updatePlacement: unused,
    setPlacementPins: unused,
    delete: unused,
    archive: unused,
    unarchive: unused,
    archiveProgress: unused,
    botDecisions: () => Promise.resolve({ status: 'ok', decisions }),
    answerBotDecision: (request) => {
      received.push(request);
      return new Promise<BotDecisionAnswerOutcome>((resolve) => {
        waiting.push((kind) =>
          resolve(
            kind === 'accept'
              ? { ok: true, decision: accept(request), delivery: 'delivered' }
              : { ok: false, reason: kind },
          ),
        );
      });
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
  return {
    bots,
    received,
    open: (decision): void => {
      decisions = [...decisions, decision];
      for (const listener of listeners) listener();
    },
    reply: (kind): void => {
      const next = waiting.shift();
      if (next === undefined) throw new Error('No answer is being sent');
      next(kind);
    },
  };
}

function WaitingCount({ bots }: { readonly bots: BotsClient }): null {
  document.body.dataset.waiting = String(useWaitingDecisionCount(bots));
  return null;
}

describe('The Decisions inbox moves through what is waiting', () => {
  let host: HTMLElement;
  let root: Root;
  let narrow: HTMLStyleElement | null;

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T10:00:00.000Z') });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    narrow = null;
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    narrow?.remove();
    jest.useRealTimers();
  });

  const find = (testId: string): HTMLElement | null =>
    host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const shown = (): string | null =>
    Object.keys(TITLES).find((id) =>
      find('decisions-detail')?.textContent?.includes(TITLES[id] ?? id),
    ) ?? null;
  const listed = (section: string): string[] =>
    [
      ...(find(`decisions-section-${section}`)?.querySelectorAll<HTMLElement>(
        '[data-testid^="decisions-row-"]',
      ) ?? []),
    ].map((row) => (row.dataset.testid ?? '').replace('decisions-row-', ''));
  const inStatus = (decisionId: string, testId: string): HTMLElement | null =>
    find(`decisions-status-${decisionId}`)?.querySelector<HTMLElement>(
      `[data-testid="${testId}"]`,
    ) ?? null;

  async function run(work: () => void): Promise<void> {
    await act(async () => {
      work();
      await Promise.resolve();
    });
    for (let round = 0; round < 5; round += 1)
      await act(async () => {
        await Promise.resolve();
      });
  }
  const advance = (ms: number): Promise<void> =>
    run(() => {
      jest.advanceTimersByTime(ms);
    });
  async function click(element: HTMLElement | null): Promise<void> {
    if (element === null) throw new Error('Missing element to click');
    await run(() => element.click());
  }
  const answer = (how: string): Promise<void> =>
    click(find(`decisions-answer-${how}`));
  const approveShortcut = (repeat = false): Promise<void> =>
    run(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          bubbles: true,
          cancelable: true,
          repeat,
        }),
      );
    });
  async function enter(
    decisions: readonly BotDecisionView[],
    layout: 'wide' | 'narrow' = 'wide',
  ): Promise<FakeDaemon> {
    if (layout === 'narrow') {
      narrow = document.createElement('style');
      narrow.textContent = '.hidden { display: none; }';
      document.head.append(narrow);
    }
    const daemon = createDaemon(decisions);
    await run(() =>
      root.render(
        <>
          <WaitingCount bots={daemon.bots} />
          <DecisionsPage bots={daemon.bots} />
        </>,
      ),
    );
    return daemon;
  }

  it('opens the next decision at once and keeps a slow answer out of the list until it is sent', async () => {
    const daemon = await enter([
      openDecision(FIRST, 1),
      openDecision(SECOND, 2),
    ]);
    await answer('approve');
    expect(shown()).toBe(SECOND);
    expect(inStatus(FIRST, 'decisions-undo')).not.toBeNull();

    await advance(DECISION_UNDO_MS);
    expect(daemon.received).toHaveLength(1);
    expect(inStatus(FIRST, 'decisions-delivery-sending')).not.toBeNull();
    expect(listed('waiting')).toEqual([SECOND]);
    expect(document.body.dataset.waiting).toBe('1');

    await run(() => daemon.reply('accept'));
    expect(inStatus(FIRST, 'decisions-delivery-delivered')).not.toBeNull();
    expect(listed('waiting')).toEqual([SECOND]);
    expect(shown()).toBe(SECOND);

    await advance(60_000);
    expect(find(`decisions-status-${FIRST}`)).toBeNull();
    expect(daemon.received).toHaveLength(1);
  });

  it.each<Exclude<Reply, 'accept'>>(['failed', 'unknown'])(
    'puts a decision back when its send is %s, and sends it on Try again',
    async (kind) => {
      const daemon = await enter([
        openDecision(FIRST, 1),
        openDecision(SECOND, 2),
      ]);
      await answer('approve');
      await advance(DECISION_UNDO_MS);
      await run(() => daemon.reply(kind));
      await advance(60_000);
      expect(listed('waiting')).toEqual([FIRST, SECOND]);
      expect(shown()).toBe(SECOND);

      await click(inStatus(FIRST, 'decisions-retry'));
      expect(listed('waiting')).toEqual([SECOND]);
      await advance(DECISION_UNDO_MS);
      await run(() => daemon.reply('accept'));
      expect(daemon.received.map((sent) => sent.decisionId)).toEqual([
        FIRST,
        FIRST,
      ]);
      expect(document.body.dataset.waiting).toBe('1');
    },
  );

  it.each<Exclude<Reply, 'accept'>>(['changed', 'refused'])(
    'says an answer was %s after the pane moved on, until it is dismissed',
    async (kind) => {
      const daemon = await enter([
        openDecision(FIRST, 1),
        openDecision(SECOND, 2),
      ]);
      await answer('approve');
      await advance(DECISION_UNDO_MS);
      await run(() => daemon.reply(kind));
      await advance(60_000);
      expect(inStatus(FIRST, `decisions-outcome-${kind}`)).not.toBeNull();
      expect(shown()).toBe(SECOND);

      await click(inStatus(FIRST, 'decisions-review'));
      expect(shown()).toBe(FIRST);
      await click(inStatus(FIRST, 'decisions-outcome-dismiss'));
      expect(find(`decisions-status-${FIRST}`)).toBeNull();
    },
  );

  it('undoes each of several quick answers on its own', async () => {
    const daemon = await enter([
      openDecision(FIRST, 1),
      openDecision(SECOND, 2),
      openDecision(THIRD, 3),
    ]);
    await answer('approve');
    await answer('approve');
    expect(shown()).toBe(THIRD);

    await click(inStatus(FIRST, 'decisions-undo'));
    expect(shown()).toBe(FIRST);
    expect(listed('waiting')).toEqual([FIRST, THIRD]);

    await advance(DECISION_UNDO_MS);
    expect(daemon.received.map((sent) => sent.decisionId)).toEqual([SECOND]);
  });

  it.each([
    { from: 'the sidebar', focus: null },
    { from: "its Bot's page", focus: { botId: BOT } },
  ])(
    'is caught up after the only decision, opened from $from',
    async (entry) => {
      if (entry.focus !== null) requestDecisionFocus(entry.focus);
      const daemon = await enter([openDecision(FIRST, 1)]);
      await answer('approve');
      expect(find('decisions-empty')?.textContent).toContain(
        DECISIONS_COPY.emptyOpenTitle,
      );
      expect(shown()).toBeNull();
      expect(find('decisions-select')).toBeNull();
      expect(inStatus(FIRST, 'decisions-undo')).not.toBeNull();

      await advance(DECISION_UNDO_MS);
      await run(() => daemon.reply('accept'));
      expect(find('decisions-empty')).not.toBeNull();
      expect(document.body.dataset.waiting).toBe('0');
    },
  );

  it.each([
    { how: 'hold', section: 'held', choose: ['hold'] },
    { how: 'snooze', section: 'snoozed', choose: ['snooze', 'snooze-hour'] },
  ])(
    'moves on after $how and keeps the decision in reach',
    async ({ section, choose }) => {
      const daemon = await enter([
        openDecision(FIRST, 1),
        openDecision(SECOND, 2),
      ]);
      const choosing = async (): Promise<void> => {
        for (const step of choose) {
          const button = document.querySelector<HTMLElement>(
            `[data-testid="decisions-answer-${step}"]`,
          );
          await click(button);
        }
      };
      await choosing();
      expect(shown()).toBe(SECOND);
      expect(listed(section)).toEqual([FIRST]);

      await choosing();
      expect(shown()).toBeNull();
      expect(listed(section)).toEqual([FIRST, SECOND]);

      await advance(DECISION_UNDO_MS);
      await run(() => daemon.reply('accept'));
      await run(() => daemon.reply('accept'));
      expect(listed(section)).toEqual([FIRST, SECOND]);
      await click(find(`decisions-row-${FIRST}`));
      expect(shown()).toBe(FIRST);
    },
  );

  it('opens on the first waiting decision and stays there when an older one arrives', async () => {
    const daemon = await enter([
      openDecision(THIRD, 3),
      openDecision(SECOND, 2),
    ]);
    expect(shown()).toBe(SECOND);
    expect(host.contains(document.activeElement)).toBe(false);

    await run(() => daemon.open(openDecision(FIRST, 1)));
    expect(listed('waiting')).toEqual([FIRST, SECOND, THIRD]);
    expect(shown()).toBe(SECOND);
  });

  it('shows the list first where only one pane fits, and again after Back', async () => {
    await enter([openDecision(FIRST, 1)], 'narrow');
    expect(shown()).toBeNull();
    await click(find(`decisions-row-${FIRST}`));
    expect(shown()).toBe(FIRST);
    await click(find('decisions-back'));
    await advance(60_000);
    expect(shown()).toBeNull();
    expect(listed('waiting')).toEqual([FIRST]);
  });

  it('opens a linked decision instead of the first one', async () => {
    requestDecisionFocus({ decisionId: SECOND });
    await enter([openDecision(FIRST, 1), openDecision(SECOND, 2)]);
    expect(shown()).toBe(SECOND);
  });

  it('approves from the keyboard only what the person has touched', async () => {
    const daemon = await enter([
      openDecision(FIRST, 1),
      openDecision(SECOND, 2),
    ]);
    await approveShortcut();
    expect(shown()).toBe(FIRST);

    await click(find('decisions-detail'));
    await approveShortcut(true);
    expect(shown()).toBe(FIRST);
    await approveShortcut();
    expect(shown()).toBe(SECOND);
    await approveShortcut();
    await approveShortcut(true);

    await advance(DECISION_UNDO_MS);
    expect(daemon.received.map((sent) => sent.decisionId)).toEqual([FIRST]);
    await click(find(`decisions-row-${SECOND}`));
    await approveShortcut();
    await advance(DECISION_UNDO_MS);
    expect(daemon.received.map((sent) => sent.decisionId)).toEqual([
      FIRST,
      SECOND,
    ]);
  });
});
