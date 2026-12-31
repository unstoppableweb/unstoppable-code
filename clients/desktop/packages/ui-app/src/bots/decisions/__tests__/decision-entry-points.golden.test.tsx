/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BotDecisionAnswerInput,
  BotDecisionAnswerOutcome,
  BotsClient,
} from '@canopy/app-core';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { DECISION_UNDO_MS } from '../decisions-store';
import { requestDecisionFocus } from '../decision-focus';
import { ConnectedDecisionChatCard } from '../DecisionChatCard';
import { DecisionsPage } from '../DecisionsPage';
import { DecisionsWaitingButton } from '../DecisionsWaitingButton';
import {
  useWaitingDecisionWorktreeLinks,
  useWaitingDecisionsByBot,
} from '../decision-entry-hooks';
import { decisionLinksWorktree } from '../decisions-model';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BOT = 'bot_01jfz8k3m4n5p6q7r8s9t0v1w2';
const PROJECT = 'project-canopy';
const WORKTREE = '0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8';
const FIRST = 'bot_decision_11111111-1111-4111-8111-111111111111';
const SECOND = 'bot_decision_22222222-2222-4222-8222-222222222222';
const OPENED_AT = '2026-12-25T09:00:00.000Z';

function openDecision(decisionId: string, title: string): BotDecisionView {
  return {
    decisionId,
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
      links: { worktree: { projectId: PROJECT, taskId: WORKTREE } },
    },
    openedBy: 'bot',
    openedIn: { projectId: 'bots', worktreeId: 'home', chatId: 'chat-1' },
    openedAt: OPENED_AT,
    updatedAt: OPENED_AT,
    closedAt: null,
    snoozedUntil: null,
    replaces: null,
    replacedBy: null,
    withdrawReason: null,
    answers: [],
    waitedMs: 0,
  };
}

interface FakeDaemon {
  readonly answers: BotDecisionAnswerInput[];
  readonly client: () => BotsClient;
  readonly open: (decision: BotDecisionView) => void;
}

function createDaemon(initial: readonly BotDecisionView[]): FakeDaemon {
  let decisions = [...initial];
  const answers: BotDecisionAnswerInput[] = [];
  const listeners = new Set<() => void>();
  const answer = (
    request: BotDecisionAnswerInput,
  ): Promise<BotDecisionAnswerOutcome> => {
    answers.push(request);
    const current = decisions.find(
      (decision) => decision.decisionId === request.decisionId,
    );
    if (
      current === undefined ||
      current.revision !== request.expectedRevision ||
      current.state !== 'open'
    )
      return Promise.resolve({ ok: false, reason: 'changed' });
    const answered: BotDecisionView = {
      ...current,
      state: 'answered',
      revision: current.revision + 1,
      closedAt: OPENED_AT,
      answers: [
        {
          answer: request.answer,
          answeredBy: 'person',
          answeredAt: OPENED_AT,
          revision: current.revision + 1,
          delivery: {
            userMessageId: `message-${answers.length}`,
            state: 'delivered',
            attempts: 1,
            deliveredAt: OPENED_AT,
          },
        },
      ],
    };
    decisions = decisions.map((decision) =>
      decision.decisionId === request.decisionId ? answered : decision,
    );
    for (const listener of listeners) listener();
    return Promise.resolve({
      ok: true,
      decision: answered,
      delivery: 'delivered',
    });
  };
  const client = (): BotsClient => {
    const unsupported = (): never => {
      throw new Error('Not used by the decision entry points.');
    };
    return {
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
  };
  const open = (decision: BotDecisionView): void => {
    decisions = [...decisions, decision];
    for (const listener of listeners) listener();
  };
  return { answers, client, open };
}

function MainWindowDots({ bots }: { readonly bots: BotsClient }): null {
  const byBot = useWaitingDecisionsByBot(bots);
  const worktrees = useWaitingDecisionWorktreeLinks(bots);
  document.body.dataset.botDot = String(byBot?.get(BOT) ?? 0);
  document.body.dataset.worktreeDot = String(
    worktrees !== null &&
      decisionLinksWorktree(worktrees, {
        projectId: PROJECT,
        worktreeId: WORKTREE,
        names: [],
      }),
  );
  return null;
}

async function settle(): Promise<void> {
  for (let round = 0; round < 5; round += 1)
    await act(async () => {
      await Promise.resolve();
    });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
  });
  await settle();
}

function within(root: HTMLElement, testId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function card(chat: HTMLElement, decisionId: string): HTMLElement | null {
  return chat.querySelector<HTMLElement>(
    `[data-testid="decision-chat-card"][data-decision-id="${decisionId}"]`,
  );
}

async function click(element: HTMLElement | null): Promise<void> {
  if (element === null) throw new Error('Missing element to click');
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
  await settle();
}

describe('A Bot decision answered from any entry point is answered everywhere (CAN-11075)', () => {
  let chatHost: HTMLElement;
  let mainHost: HTMLElement;
  let roots: Root[];
  const opened: string[] = [];

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T09:01:00.000Z') });
    chatHost = document.createElement('div');
    mainHost = document.createElement('div');
    document.body.append(chatHost, mainHost);
    roots = [];
    opened.length = 0;
  });

  afterEach(() => {
    for (const root of roots) act(() => root.unmount());
    chatHost.remove();
    mainHost.remove();
    jest.useRealTimers();
  });

  async function mount(daemon: FakeDaemon): Promise<void> {
    const chatBots = daemon.client();
    const mainBots = daemon.client();
    const chatRoot = createRoot(chatHost);
    const mainRoot = createRoot(mainHost);
    roots.push(chatRoot, mainRoot);
    await act(async () => {
      chatRoot.render(
        <>
          {[FIRST, SECOND].map((decisionId) => (
            <ConnectedDecisionChatCard
              key={decisionId}
              bots={chatBots}
              decisionId={decisionId}
              onOpen={(decision): void => {
                opened.push(decision.decisionId);
                requestDecisionFocus({ decisionId: decision.decisionId });
              }}
            />
          ))}
        </>,
      );
      mainRoot.render(
        <>
          <MainWindowDots bots={mainBots} />
          <DecisionsWaitingButton
            bots={mainBots}
            botId={BOT}
            onOpen={() => {}}
          />
          <DecisionsPage bots={mainBots} />
        </>,
      );
      await Promise.resolve();
    });
    await settle();
  }

  it('approves from the chat card once, after the undo hold, and every other entry point follows', async () => {
    const daemon = createDaemon([
      openDecision(FIRST, 'Review the decision card design'),
      openDecision(SECOND, 'Merge the sidebar dots change'),
    ]);
    await mount(daemon);

    expect(within(mainHost, 'decisions-waiting-chip')).not.toBeNull();
    expect(document.body.dataset.botDot).toBe('2');
    expect(document.body.dataset.worktreeDot).toBe('true');
    expect(within(mainHost, `decisions-row-${FIRST}`)).not.toBeNull();

    await click(
      within(card(chatHost, FIRST) ?? chatHost, 'decision-chat-card-approve'),
    );
    expect(
      within(card(chatHost, FIRST) ?? chatHost, 'decisions-undo'),
    ).not.toBeNull();
    expect(daemon.answers).toHaveLength(0);

    await advance(DECISION_UNDO_MS);
    expect(daemon.answers).toEqual([
      {
        botId: BOT,
        decisionId: FIRST,
        expectedRevision: 1,
        answer: { kind: 'approve_recommended' },
      },
    ]);
    const answeredCard = card(chatHost, FIRST);
    expect(answeredCard?.dataset.decisionState).toBe('answered');
    expect(
      within(answeredCard ?? chatHost, 'decision-chat-card-approve'),
    ).toBeNull();
    expect(document.body.dataset.botDot).toBe('1');
    expect(
      within(
        within(mainHost, 'decisions-section-waiting') ?? mainHost,
        `decisions-row-${FIRST}`,
      ),
    ).toBeNull();

    await click(within(mainHost, `decisions-row-${SECOND}`));
    await click(within(mainHost, 'decisions-answer-approve'));
    await advance(DECISION_UNDO_MS);
    expect(daemon.answers.map((entry) => entry.decisionId)).toEqual([
      FIRST,
      SECOND,
    ]);
    expect(card(chatHost, SECOND)?.dataset.decisionState).toBe('answered');
    expect(
      within(card(chatHost, SECOND) ?? chatHost, 'decision-chat-card-approve'),
    ).toBeNull();
    expect(within(mainHost, 'decisions-waiting-chip')).toBeNull();
    expect(document.body.dataset.botDot).toBe('0');
    expect(document.body.dataset.worktreeDot).toBe('false');
  });

  it('opens the decision the card names in the inbox', async () => {
    const daemon = createDaemon([
      openDecision(FIRST, 'Review the decision card design'),
      openDecision(SECOND, 'Merge the sidebar dots change'),
    ]);
    await mount(daemon);

    await click(
      within(card(chatHost, SECOND) ?? chatHost, 'decision-chat-card-open'),
    );
    expect(opened).toEqual([SECOND]);
    expect(within(mainHost, 'decisions-detail')?.textContent).toContain(
      'Merge the sidebar dots change',
    );
    expect(daemon.answers).toHaveLength(0);
  });

  it('selects a decision the inbox was asked to open before the store had it', async () => {
    const daemon = createDaemon([
      openDecision(FIRST, 'Review the decision card design'),
    ]);
    await mount(daemon);

    await act(async () => {
      requestDecisionFocus({ decisionId: SECOND });
      await Promise.resolve();
    });
    await settle();
    expect(within(mainHost, 'decisions-detail')).toBeNull();

    await act(async () => {
      daemon.open(openDecision(SECOND, 'Merge the sidebar dots change'));
      await Promise.resolve();
    });
    await settle();
    expect(within(mainHost, 'decisions-detail')?.textContent).toContain(
      'Merge the sidebar dots change',
    );
  });

  it('offers only Open on the card when it does not show the recommended picks', async () => {
    const single = openDecision(FIRST, 'Review the decision card design');
    const several = openDecision(SECOND, 'Pick the release plan');
    const daemon = createDaemon([
      single,
      {
        ...several,
        content: {
          ...several.content,
          questions: [
            ...several.content.questions,
            {
              id: 'when',
              prompt: 'When?',
              options: [
                { id: 'now', label: 'Now', recommended: true },
                { id: 'later', label: 'Later' },
              ],
            },
          ],
        },
      },
    ]);
    await mount(daemon);

    const severalCard = card(chatHost, SECOND) ?? chatHost;
    expect(within(severalCard, 'decision-chat-card-approve')).toBeNull();
    expect(within(severalCard, 'decision-chat-card-open')).not.toBeNull();
    expect(
      within(card(chatHost, FIRST) ?? chatHost, 'decision-chat-card-approve'),
    ).not.toBeNull();

    await click(within(severalCard, 'decision-chat-card-open'));
    expect(opened).toEqual([SECOND]);
    expect(daemon.answers).toHaveLength(0);
  });
});
