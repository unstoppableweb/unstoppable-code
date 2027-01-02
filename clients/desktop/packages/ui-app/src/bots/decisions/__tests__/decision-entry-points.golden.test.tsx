/** @jest-environment jsdom */
import { act, useRef, useState, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BotDecisionAnswerInput,
  BotDecisionAnswerOutcome,
  BotsClient,
} from '@canopy/app-core';
import type {
  BotDecisionView,
  BotWorkItem,
  BotWorkStatus,
} from '@canopy/protocol/canopy-core';
import { DECISION_UNDO_MS } from '../decisions-store';
import { requestDecisionFocus } from '../decision-focus';
import { ConnectedDecisionChatCard } from '../DecisionChatCard';
import { ConnectedDecisionChatPrompt } from '../DecisionChatPrompt';
import { DecisionsPage } from '../DecisionsPage';
import { DecisionsWaitingButton } from '../DecisionsWaitingButton';
import {
  useBotWorkDecisions,
  useWaitingDecisionWorktreeLinks,
  useWaitingDecisionsByBot,
} from '../decision-entry-hooks';
import { decisionLinksWorktree, type DecisionChat } from '../decisions-model';
import { BotWorkTab, botWorkNeedsYou } from '../../work';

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
const BLOCKED = 'work_01jfz8k3m4n5p6q7r8s9t0v1w2';
const UNLINKED = 'work_01jfz8k3m4n5p6q7r8s9t0v1w3';
const STOPPED = 'work_01jfz8k3m4n5p6q7r8s9t0v1w4';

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
  readonly withdraw: (decisionId: string, reason: string) => void;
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
      (current.state !== 'open' && current.state !== 'held')
    )
      return Promise.resolve({ ok: false, reason: 'changed' });
    const answered: BotDecisionView = {
      ...current,
      state: request.answer.kind === 'hold' ? 'held' : 'answered',
      revision: current.revision + 1,
      closedAt: request.answer.kind === 'hold' ? null : OPENED_AT,
      answers: [
        ...current.answers,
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
  const withdraw = (decisionId: string, withdrawReason: string): void => {
    decisions = decisions.map((decision) =>
      decision.decisionId === decisionId
        ? {
            ...decision,
            state: 'withdrawn',
            revision: decision.revision + 1,
            closedAt: OPENED_AT,
            withdrawReason,
          }
        : decision,
    );
    for (const listener of listeners) listener();
  };
  return { answers, client, open, withdraw };
}

function workItem(
  itemId: string,
  title: string,
  status: BotWorkStatus,
): BotWorkItem {
  return {
    itemId,
    title,
    status,
    summary: null,
    doneWhen: null,
    nextStep: null,
    repeats: false,
    nextCheckAt: null,
    missedChecks: 0,
    pausedBy: null,
    updates: [],
    links: [],
    origin: null,
    createdAt: OPENED_AT,
    updatedAt: OPENED_AT,
    closedAt: status === 'stopped' ? OPENED_AT : null,
    revision: 1,
  };
}

const WORK = [
  workItem(BLOCKED, 'Ship the sidebar change', 'needs_you'),
  workItem(UNLINKED, 'Follow up with design', 'needs_you'),
  workItem(STOPPED, 'Retire the old card', 'stopped'),
];

function WorkWindow({ bots }: { readonly bots: BotsClient }): JSX.Element {
  const [selected, setSelected] = useState<string | null>(null);
  const decisions = useBotWorkDecisions(bots, BOT);
  document.body.dataset.workDot = String(
    botWorkNeedsYou(WORK, decisions?.decisionWaits),
  );
  return (
    <BotWorkTab
      bots={bots}
      botId={BOT}
      record={{
        state: {
          status: 'ready',
          items: WORK,
          checkIns: {
            enabled: false,
            offerDismissed: false,
            activeHours: null,
          },
        },
        refresh: () => {},
      }}
      selectedItemId={selected}
      onSelectItem={setSelected}
      {...(decisions === null
        ? {}
        : {
            decisionWaits: decisions.decisionWaits,
            onOpenDecision: (itemId: string): void => {
              const decisionId = decisions.decisionIdFor(itemId);
              if (decisionId !== null) requestDecisionFocus({ decisionId });
            },
          })}
    />
  );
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

function Focusing({
  bots,
  chat,
}: {
  readonly bots: BotsClient;
  readonly chat: DecisionChat;
}): JSX.Element {
  const composer = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      <ConnectedDecisionChatPrompt
        bots={bots}
        chat={chat}
        onOpen={() => {}}
        focusComposer={() => composer.current?.focus()}
      />
      <textarea ref={composer} data-testid="composer" />
    </>
  );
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
    expect(within(mainHost, 'decisions-detail')?.textContent).not.toContain(
      'Merge the sidebar dots change',
    );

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

  it('shows blocked work as waiting, opens its one decision in the inbox, and links back, without answering in Work', async () => {
    const linked = openDecision(FIRST, 'Review the decision card design');
    const daemon = createDaemon([
      openDecision(SECOND, 'Merge the sidebar dots change'),
      {
        ...linked,
        content: {
          ...linked.content,
          links: { workItemIds: [BLOCKED] },
        },
      },
    ]);
    const openedWork: unknown[] = [];
    const workRoot = createRoot(chatHost);
    const inboxRoot = createRoot(mainHost);
    roots.push(workRoot, inboxRoot);
    const workBots = daemon.client();
    const inboxBots = daemon.client();
    await act(async () => {
      workRoot.render(<WorkWindow bots={workBots} />);
      inboxRoot.render(
        <DecisionsPage
          bots={inboxBots}
          onOpenWork={(target) => openedWork.push(target)}
        />,
      );
      await Promise.resolve();
    });
    await settle();

    const section = (key: 'open' | 'done'): string[] =>
      [
        ...(within(chatHost, `bot-work-section-${key}`)?.querySelectorAll(
          '[data-testid^="bot-work-row-"]',
        ) ?? []),
      ].map((row) => row.getAttribute('data-testid') ?? '');
    const waiting = (): string[] =>
      [...chatHost.querySelectorAll('[data-testid^="bot-work-decision-"]')].map(
        (link) => link.getAttribute('data-testid') ?? '',
      );
    const blockedRows = [`bot-work-row-${BLOCKED}`, `bot-work-row-${UNLINKED}`];
    const blockedLink = `bot-work-decision-${BLOCKED}`;
    expect(section('open')).toEqual(blockedRows);
    expect(section('done')).toEqual([`bot-work-row-${STOPPED}`]);
    expect(waiting()).toEqual([blockedLink]);
    expect(chatHost.textContent).not.toContain('decision card design');
    expect(document.body.dataset.workDot).toBe('true');

    await click(within(chatHost, blockedLink));
    const detail = (): string =>
      within(mainHost, 'decisions-detail')?.textContent ?? '';
    expect(detail()).toContain('Review the decision card design');
    expect(section('open')).toEqual(blockedRows);

    await click(within(mainHost, 'decisions-open-work'));
    expect(openedWork).toEqual([{ botId: BOT, itemId: BLOCKED }]);

    await click(within(mainHost, 'decisions-answer-hold'));
    await advance(DECISION_UNDO_MS);
    expect(waiting()).toEqual([blockedLink]);
    expect(document.body.dataset.workDot).toBe('false');

    await click(within(chatHost, blockedLink));
    await click(within(mainHost, 'decisions-answer-approve'));
    await advance(DECISION_UNDO_MS);
    expect(daemon.answers.map(({ answer }) => answer.kind)).toEqual([
      'hold',
      'approve_recommended',
    ]);
    expect(waiting()).toEqual([]);
    expect(section('open')).toEqual(blockedRows);
  });
});

describe('A decision is asked and answered in the chat that waits for it (CAN-11505)', () => {
  const LINKED: DecisionChat = {
    projectId: PROJECT,
    worktreeId: WORKTREE,
    chatId: 'worktree-chat',
    names: [],
  };
  const OPENER: DecisionChat = {
    projectId: 'bots',
    worktreeId: 'home',
    chatId: 'chat-1',
    names: [],
  };
  const windows: { readonly host: HTMLElement; readonly root: Root }[] = [];

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T09:01:00.000Z') });
  });

  afterEach(() => {
    for (const { host, root } of windows.splice(0)) {
      act(() => root.unmount());
      host.remove();
    }
    jest.useRealTimers();
  });

  async function show(element: JSX.Element): Promise<HTMLElement> {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    windows.push({ host, root });
    await act(async () => {
      root.render(element);
      await Promise.resolve();
    });
    await settle();
    return host;
  }

  function leave(host: HTMLElement): void {
    const at = windows.findIndex((shown) => shown.host === host);
    const [left] = windows.splice(at, 1);
    act(() => left?.root.unmount());
    host.remove();
  }

  const chat = (bots: BotsClient, where: DecisionChat): JSX.Element => (
    <>
      <ConnectedDecisionChatPrompt bots={bots} chat={where} onOpen={() => {}} />
      <textarea data-testid="composer" />
    </>
  );

  const asked = (host: HTMLElement): string | null =>
    within(host, 'decision-chat-prompt')?.dataset.decisionId ?? null;
  const results = (host: HTMLElement): (string | undefined)[] =>
    [
      ...host.querySelectorAll<HTMLElement>(
        '[data-testid="decision-chat-result"]',
      ),
    ].map((row) => row.dataset.decisionState);
  const picked = (host: HTMLElement): string | undefined =>
    [...host.querySelectorAll('input')]
      .find((input) => input.checked)
      ?.closest('[data-testid]')
      ?.getAttribute('data-testid') ?? undefined;

  async function note(host: HTMLElement, text: string): Promise<void> {
    const field = within(host, 'decisions-answer-note');
    if (!(field instanceof HTMLTextAreaElement))
      throw new Error('Expected the note field');
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });
  }

  it('asks in the linked chat and the Bot chat only, survives leaving and reloading, and sends one answer that closes it everywhere', async () => {
    const daemon = createDaemon([openDecision(FIRST, 'Give the app access')]);
    const mainWindow = daemon.client();
    const inbox = await show(<DecisionsPage bots={mainWindow} />);
    const opener = await show(chat(daemon.client(), OPENER));
    const other = await show(
      chat(mainWindow, { ...LINKED, worktreeId: 'another-worktree' }),
    );
    let linked = await show(chat(mainWindow, LINKED));
    expect(asked(linked)).toBe(FIRST);
    expect(asked(opener)).toBe(FIRST);
    expect(asked(other)).toBeNull();

    await click(within(linked, 'decisions-option-pick-b'));
    await note(linked, 'Only the test vault');
    leave(linked);
    linked = await show(chat(mainWindow, LINKED));
    const drafted = picked(linked);
    expect(drafted).toBe('decisions-option-pick-b');
    expect(picked(inbox)).toBe(drafted);
    const reloaded = await show(chat(daemon.client(), LINKED));
    expect(asked(reloaded)).toBe(FIRST);

    await click(within(linked, 'decisions-answer-approve-changes'));
    expect(asked(linked)).toBeNull();
    expect(within(linked, 'decisions-undo')).not.toBeNull();
    expect(daemon.answers).toHaveLength(0);
    await advance(DECISION_UNDO_MS);
    expect(daemon.answers).toEqual([
      {
        botId: BOT,
        decisionId: FIRST,
        expectedRevision: 1,
        answer: {
          kind: 'approve_with_changes',
          picks: [{ questionId: 'pick', optionId: 'b' }],
          note: 'Only the test vault',
        },
      },
    ]);
    for (const host of [linked, opener, reloaded]) {
      expect(asked(host)).toBeNull();
      expect(results(host)).toEqual(['answered']);
      expect(host.textContent).toContain('Only the test vault');
      expect(within(host, 'decisions-answer-bar')).toBeNull();
    }
    expect(within(inbox, 'decisions-section-waiting')).toBeNull();
    await advance(DECISION_UNDO_MS * 2);
    expect(daemon.answers).toHaveLength(1);
  });

  it('drops a question answered in the inbox or withdrawn, and refuses the slower of two answers', async () => {
    const third = 'bot_decision_33333333-3333-4333-8333-333333333333';
    const daemon = createDaemon([
      openDecision(FIRST, 'Give the app access'),
      {
        ...openDecision(SECOND, 'Merge the change'),
        openedAt: '2026-12-25T09:00:10.000Z',
      },
      {
        ...openDecision(third, 'Pick the follow-up'),
        openedAt: '2026-12-25T09:00:20.000Z',
      },
    ]);
    const inbox = await show(<DecisionsPage bots={daemon.client()} />);
    const linked = await show(chat(daemon.client(), LINKED));
    expect(asked(linked)).toBe(FIRST);

    await click(within(inbox, `decisions-row-${FIRST}`));
    await click(within(inbox, 'decisions-answer-approve'));
    await advance(DECISION_UNDO_MS);
    expect(asked(linked)).toBe(SECOND);
    expect(results(linked)).toEqual(['answered']);

    await click(within(inbox, `decisions-row-${SECOND}`));
    await click(within(inbox, 'decisions-answer-approve'));
    await advance(1_000);
    await click(within(linked, 'decisions-answer-hold'));
    await advance(DECISION_UNDO_MS);
    expect(
      daemon.answers.map(({ decisionId, answer }) => [decisionId, answer.kind]),
    ).toEqual([
      [FIRST, 'approve_recommended'],
      [SECOND, 'approve_recommended'],
      [SECOND, 'hold'],
    ]);
    expect(asked(linked)).toBe(third);
    expect(linked.textContent).toContain('changed before your answer was sent');
    expect(within(linked, 'decision-chat-result-retry')).toBeNull();

    await act(async () => {
      daemon.withdraw(third, 'The plan changed');
      await Promise.resolve();
    });
    await settle();
    expect(asked(linked)).toBeNull();
    expect(within(linked, 'decisions-answer-bar')).toBeNull();
    expect(linked.textContent).toContain('The plan changed');

    for (const dismiss of linked.querySelectorAll<HTMLElement>(
      '[data-testid="decision-chat-result-dismiss"]',
    ))
      await click(dismiss);
    expect(results(linked)).toEqual([]);
  });

  it('leaves the message being typed alone, hands focus back after an answer, and opens a question with an unsent note instead of approving it from the card', async () => {
    const daemon = createDaemon([]);
    const bots = daemon.client();
    const host = await show(<Focusing bots={bots} chat={LINKED} />);
    const composer = within(host, 'composer');
    composer?.focus();
    await act(async () => {
      daemon.open(openDecision(FIRST, 'Give the app access'));
      await Promise.resolve();
    });
    await advance(200);
    expect(asked(host)).toBe(FIRST);
    expect(document.activeElement).toBe(composer);
    expect(
      within(host, 'decision-chat-prompt-announcer')?.textContent,
    ).toContain('Give the app access');

    const approve = within(host, 'decisions-answer-approve');
    approve?.focus();
    await click(approve);
    expect(document.activeElement).toBe(composer);
    const sendNow = within(host, 'decisions-send-now');
    sendNow?.focus();
    await click(sendNow);
    expect(document.activeElement).toBe(composer);

    await act(async () => {
      daemon.open(openDecision(SECOND, 'Merge the change'));
      await Promise.resolve();
    });
    await settle();
    await note(host, 'After the review');
    const opened: string[] = [];
    const card = await show(
      <ConnectedDecisionChatCard
        bots={bots}
        decisionId={SECOND}
        onOpen={({ decisionId }) => opened.push(decisionId)}
      />,
    );
    await click(within(card, 'decision-chat-card-approve'));
    expect(opened).toEqual([SECOND]);
    await advance(DECISION_UNDO_MS);
    expect(daemon.answers).toHaveLength(1);
    await click(within(host, 'decisions-answer-approve'));
    await advance(DECISION_UNDO_MS);
    expect(daemon.answers.map(({ answer }) => answer)).toEqual([
      { kind: 'approve_recommended' },
      { kind: 'approve_recommended', note: 'After the review' },
    ]);
  });
});
