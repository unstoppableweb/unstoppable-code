import type * as ApprovalPendingRouteModule from '../../canopy-runtime/daemon-approval-pending-route';
import type * as ApprovalPendingHealthModule from '../../canopy-runtime/electron-daemon-health';
import type * as ApprovalPendingPlatformModule from '@canopy/core-platform';
import type { CoreApprovalPendingEventItem } from '@canopy/protocol/canopy-core';
import type * as InMemoryApprovalDaemonModule from '../../__tests__/helpers/in-memory-approval-daemon';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import type {
  ApprovalPromptDecision,
  ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals';
import { CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  APPROVAL_DAEMON_ACTIVE_REQUESTS,
  sharedApprovalDaemon,
} from '../../__tests__/helpers/in-memory-approval-daemon';
import {
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import { hostRendererInView } from '../../lib/renderer-surface';
import { createPendingRequest } from '../../mcp/pending-requests';
import {
  cancelApproval,
  dismissApproval,
  hasPendingApprovalForChat,
  hasPendingApprovalForSession,
  pendingApprovalRequests,
  registerApprovalSecretConsumer,
  rejectAllApprovalsForSession,
  resetPendingApprovalsForTests,
  resolveApproval,
  resolveApprovalFromMain,
  resolveApprovalSecretInput,
  subscribePendingApprovalChanges,
  syncApprovalPolicyToDaemon,
} from '../pending-approvals';
import { isApprovalPromptDecision } from '../approval-decision-validation';
import { registerWindowFilePathSuite } from '../../canopy-runtime/__tests__/window-file-path-suite';
import { registerApprovalReceiptSaveSuite } from './approval-receipt-save-suite';
import {
  ApprovalRequestEndedError,
  requestApprovalDecision,
} from '../prompt-bridge';
import {
  advanceApprovalAuthorityRevision,
  getApprovalAuthorityRevision,
} from '../rule-revisions';
import { describeDaemonRequestCards } from './daemon-request-cards-suite';
import { describeDaemonTurnRequests } from './daemon-turn-requests-suite';

const mockAppEvents = new EventEmitter();

jest.mock('electron', (): unknown => ({
  app: {
    on: (event: string, listener: () => void): void => {
      mockAppEvents.on(event, listener);
    },
    removeListener: (event: string, listener: () => void): void => {
      mockAppEvents.removeListener(event, listener);
    },
  },
  BrowserWindow: {},
}));

const mockAttention = { mark: jest.fn(), clear: jest.fn() };

jest.mock('../../observability/ingest', (): unknown => ({
  getExecutionObservabilityIngest: () => ({
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
    recordSessionDiagnostic: jest.fn(),
  }),
}));

jest.mock('../../services/attention-tracker', (): unknown => ({
  getAttentionTracker: () => mockAttention,
}));

jest.mock('../../lib/main-process-logging', (): unknown => ({
  logMainProcessWarn: jest.fn(),
}));

jest.mock('../../services/chat-state-service', (): unknown => ({
  getChatStateService: (): object => ({
    updateCompatibilityTab: (
      _scope: unknown,
      _chatId: string,
      _update: unknown,
      mutationId: string,
    ): Promise<unknown> =>
      mutationId.startsWith('approval-turn-timer')
        ? Promise.resolve({ updated: false })
        : Promise.reject(new Error('core-daemon owns the chat')),
  }),
}));

jest.mock(
  '../../canopy-runtime/daemon-approval-pending-route',
  (): unknown =>
    jest
      .requireActual<typeof InMemoryApprovalDaemonModule>(
        '../../__tests__/helpers/in-memory-approval-daemon',
      )
      .sharedApprovalDaemon().route,
);

const SESSION = 'session-1';
const IDENTITY = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const EVENT: Omit<ApprovalRequestEvent, 'requestId' | 'policyRevision'> = {
  ...IDENTITY,
  provider: 'claude',
  title: 'Run ls',
  details: { kind: 'tool', toolName: 'Bash' },
};
const ALLOW: ApprovalPromptDecision = { behavior: 'allow', scope: 'once' };
const DENY: ApprovalPromptDecision = { behavior: 'deny', scope: 'once' };

interface FakeWindow {
  isDestroyed(): boolean;
  destroy(): void;
  webContents: {
    id: number;
    isDestroyed(): boolean;
    isCrashed(): boolean;
    send: jest.Mock<void, [string, ...unknown[]]>;
    mainFrame: { detached: boolean; isDestroyed(): boolean };
    once(event: 'destroyed', listener: () => void): void;
    removeListener(event: 'destroyed', listener: () => void): void;
  };
}

let nextWindowId = 1;

function fakeWindow(): FakeWindow {
  const events = new EventEmitter();
  let destroyed = false;
  const window: FakeWindow = {
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
      events.emit('destroyed');
    },
    webContents: {
      id: nextWindowId++,
      isDestroyed: () => destroyed,
      isCrashed: () => false,
      send: jest.fn<void, [string, ...unknown[]]>(),
      mainFrame: { detached: false, isDestroyed: () => destroyed },
      once: (event, listener) => {
        events.once(event, listener);
      },
      removeListener: (event, listener) => {
        events.removeListener(event, listener);
      },
    },
  };
  return window;
}

function sent(window: FakeWindow, channel: string): unknown[] {
  return window.webContents.send.mock.calls
    .filter(([name]) => name === channel)
    .map(([, payload]): unknown => payload);
}

function requestsTo(window: FakeWindow): ApprovalRequestEvent[] {
  return sent(window, 'approval:request').filter(
    (payload): payload is ApprovalRequestEvent =>
      typeof payload === 'object' && payload !== null && 'requestId' in payload,
  );
}

function responder(
  window: FakeWindow,
  extra: object[] = [],
): {
  id: string;
  owners: object[];
} {
  return {
    id: `webcontents:${window.webContents.id}`,
    owners: [...extra, window.webContents],
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

let mainWindow: FakeWindow | null;

function open(
  getWindow: () => FakeWindow | null,
  options: {
    revalidate?: () => Promise<ApprovalRevalidation>;
    timeoutMs?: number;
    localWindowOnly?: boolean;
  } = {},
): Promise<Awaited<ReturnType<typeof requestApprovalDecision>>> {
  return requestApprovalDecision({
    sessionKey: SESSION,
    event: EVENT,
    getWindow,
    localWindowOnly: options.localWindowOnly,
    revalidate:
      options.revalidate ??
      ((): Promise<ApprovalRevalidation> => Promise.resolve('prompt')),
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  });
}

describe('desktop approvals through the core-daemon broker', () => {
  const daemon = sharedApprovalDaemon();

  beforeEach(() => {
    mainWindow = fakeWindow();
    mockAttention.mark.mockClear();
    mockAttention.clear.mockClear();
    resetDesktopChatWaitsForTest();
    setDesktopChatWaitPresence({
      getMainWindow: () => mainWindow,
      remoteControllerAttached: () => false,
    });
  });

  afterEach(async () => {
    resetPendingApprovalsForTests();
    daemon.disconnect();
    daemon.calls.length = 0;
    setDesktopChatWaitPresence(null);
    mockAppEvents.removeAllListeners();
    jest.useRealTimers();
    await flush();
  });

  it('projects broker approval changes into Tasks chat summaries', async () => {
    const statuses: boolean[] = [];
    const unsubscribe = subscribePendingApprovalChanges((identity) => {
      expect(identity).toEqual(IDENTITY);
      statuses.push(hasPendingApprovalForChat(identity));
    });
    const decision = open(() => mainWindow);
    await flush();
    expect(hasPendingApprovalForChat(IDENTITY)).toBe(true);
    expect(hasPendingApprovalForChat({ ...IDENTITY, chatId: 'other' })).toBe(
      false,
    );
    expect(statuses).toEqual([true]);
    rejectAllApprovalsForSession(SESSION);
    await expect(decision).rejects.toThrow();
    await flush();
    expect(statuses).toEqual([true, false]);
    unsubscribe();
    const next = open(() => mainWindow);
    await flush();
    rejectAllApprovalsForSession(SESSION);
    await expect(next).rejects.toThrow();
    expect(statuses).toEqual([true, false]);
  });

  it('opens with exactly the strict open params; the abort signal stays a call option', async () => {
    const decision = open(() => mainWindow);
    await flush();
    const openCall = daemon.calls.find(
      ({ op }) => op === 'core.approval.pending.open',
    );
    expect(openCall).toBeDefined();
    const schema =
      CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[
        'core.approval.pending.open'
      ].params;
    expect(schema.safeParse(openCall?.params).success).toBe(true);
    expect(Object.keys(openCall?.params ?? {}).sort()).toEqual([
      'delivery',
      'desktopOnly',
      'presentation',
      'requestId',
      'sessionKey',
      'timeoutMs',
    ]);
    expect(openCall?.params).toMatchObject({ delivery: 'events' });
    expect(
      schema.safeParse({ ...(openCall?.params ?? {}), signal: {} }).success,
    ).toBe(false);
    rejectAllApprovalsForSession(SESSION);
    await expect(decision).rejects.toThrow(ApprovalRequestEndedError);
  });

  it('a request delivered to one window is recovered and answered from the window that replaced it', async () => {
    const windowA = mainWindow;
    if (!windowA) throw new Error('no window');
    let current: FakeWindow | null = windowA;
    const decision = open(() => current);
    await flush();
    const [delivered] = requestsTo(windowA);
    expect(typeof delivered?.policyRevision).toBe('number');

    windowA.destroy();
    current = null;
    await flush();
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);

    const windowB = fakeWindow();
    current = windowB;
    mainWindow = windowB;
    const [recovered] = pendingApprovalRequests(responder(windowB).owners);
    expect(recovered?.requestId).toBe(delivered?.requestId);
    expect(pendingApprovalRequests(responder(windowA).owners)).toEqual([]);
    await expect(
      resolveApproval(
        delivered?.requestId ?? '',
        ALLOW,
        responder(windowB),
        IDENTITY,
        recovered?.policyRevision,
      ),
    ).resolves.toBe(true);
    await expect(decision).resolves.toMatchObject({
      kind: 'decision',
      by: 'client',
    });
    expect(sent(windowB, 'approval:cancelled')).toEqual([
      { requestId: delivered?.requestId },
    ]);
  });

  it('the renderer an App Advisor window hosts answers and recovers its cards', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const hostedView = fakeWindow().webContents;
    const unhost = hostRendererInView(
      window.webContents as unknown as WebContents,
      () => hostedView as unknown as WebContents,
    );
    try {
      const decision = open(() => window);
      await flush();
      const [card] = pendingApprovalRequests([hostedView]);
      expect(card).toBeDefined();
      expect(pendingApprovalRequests([window.webContents])).toEqual([]);
      await expect(
        resolveApproval(
          card?.requestId ?? '',
          ALLOW,
          { id: `webcontents:${hostedView.id}`, owners: [hostedView] },
          IDENTITY,
          card?.policyRevision,
        ),
      ).resolves.toBe(true);
      await expect(decision).resolves.toMatchObject({ kind: 'decision' });
    } finally {
      unhost();
    }
  });

  it('with no eligible client a new approval and a new question both fail at once', async () => {
    const window = mainWindow;
    mainWindow = null;

    await expect(open(() => window)).rejects.toThrow(
      new ApprovalRequestEndedError('approval_no_client'),
    );
    expect(window?.webContents.send).not.toHaveBeenCalled();
    expect(mockAttention.mark).not.toHaveBeenCalled();

    await expect(
      createPendingRequest('q1', SESSION, { scope: IDENTITY }),
    ).rejects.toThrow('ask_user_no_client');
  });

  it('an approval whose own window is absent is denied at once while another client is present', async () => {
    let settled = false;
    const decision = open(() => null);
    decision.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flush();

    expect(settled).toBe(true);
    await expect(decision).rejects.toThrow(
      new ApprovalRequestEndedError('approval_no_client'),
    );
    expect(hasPendingApprovalForSession(SESSION)).toBe(false);
    expect(mockAttention.mark).not.toHaveBeenCalled();
    expect(daemon.calls.map(({ op }) => op)).not.toContain(
      'core.approval.pending.open',
    );
  });

  it('an allow for a card the window never received is refused', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    window.webContents.mainFrame.detached = true;
    const decision = open(() => window);
    await flush();
    expect(requestsTo(window)).toEqual([]);
    const [view] = pendingApprovalRequests(responder(window).owners);
    if (!view) throw new Error('no pending request');

    await expect(
      resolveApproval(
        view.requestId,
        ALLOW,
        responder(window),
        IDENTITY,
        view.policyRevision,
      ),
    ).resolves.toBe(false);

    window.webContents.mainFrame.detached = false;
    await expect(
      resolveApproval(
        view.requestId,
        ALLOW,
        responder(window),
        IDENTITY,
        view.policyRevision,
      ),
    ).resolves.toBe(false);
    expect(requestsTo(window)).toHaveLength(1);
    await expect(
      resolveApproval(
        view.requestId,
        ALLOW,
        responder(window),
        IDENTITY,
        view.policyRevision,
      ),
    ).resolves.toBe(true);
    await expect(decision).resolves.toMatchObject({ kind: 'decision' });
  });

  it('an allow from an older revision is refused and the card is shown again', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = open(() => window);
    await flush();
    const [first] = requestsTo(window);
    const firstRevision = first?.policyRevision ?? -1;

    advanceApprovalAuthorityRevision();
    await flush();

    await expect(
      resolveApproval(
        first?.requestId ?? '',
        ALLOW,
        responder(window),
        IDENTITY,
        firstRevision,
      ),
    ).resolves.toBe(false);
    const latest = requestsTo(window).at(-1);
    expect(latest?.requestId).toBe(first?.requestId);
    expect(latest?.policyRevision ?? -1).toBeGreaterThan(firstRevision);
    await expect(
      resolveApproval(
        first?.requestId ?? '',
        ALLOW,
        responder(window),
        IDENTITY,
        latest?.policyRevision,
      ),
    ).resolves.toBe(true);
    await expect(decision).resolves.toMatchObject({ kind: 'decision' });
  });

  it('a deny rule saved while a card is up settles the request denied, and a later allow is refused', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    let verdict: ApprovalRevalidation = 'prompt';
    const decision = open(() => window, {
      revalidate: () => Promise.resolve(verdict),
    });
    await flush();
    const [delivered] = requestsTo(window);

    verdict = 'deny';
    advanceApprovalAuthorityRevision();
    const lateAllow = resolveApproval(
      delivered?.requestId ?? '',
      ALLOW,
      responder(window),
      IDENTITY,
      delivered?.policyRevision,
    );

    await expect(decision).resolves.toEqual({ kind: 'policy_denied' });
    await expect(lateAllow).resolves.toBe(false);
    expect(sent(window, 'approval:cancelled')).toEqual([
      { requestId: delivered?.requestId },
    ]);
    const revise = daemon.calls.find(
      ({ op }) => op === 'core.approval.pending.revise',
    );
    expect(revise?.params).toMatchObject({
      verdicts: [{ requestId: delivered?.requestId, result: 'deny' }],
    });
  });

  it('a deny rule saved while the daemon session is set up refuses the Allow, and the deny wins', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    let verdict: ApprovalRevalidation = 'prompt';
    const decision = open(() => window, {
      revalidate: () => Promise.resolve(verdict),
    });
    await flush();
    const [card] = requestsTo(window);
    daemon.beforeNextDispatch(() => {
      verdict = 'deny';
      advanceApprovalAuthorityRevision();
    });
    await expect(
      resolveApproval(
        card?.requestId ?? '',
        ALLOW,
        responder(window),
        IDENTITY,
        card?.policyRevision,
      ),
    ).resolves.toBe(false);
    expect(
      daemon.calls.filter(({ op }) => op === 'core.approval.pending.respond'),
    ).toEqual([]);
    await expect(decision).resolves.toEqual({ kind: 'policy_denied' });
  });

  it('a deny rule saved while the policy sync is in flight refuses the Allow, and the deny wins', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    let verdict: ApprovalRevalidation = 'prompt';
    let ruleSaved = false;
    const decision = open(() => window, {
      revalidate: () => {
        if (!ruleSaved) {
          ruleSaved = true;
          verdict = 'deny';
          advanceApprovalAuthorityRevision();
          return Promise.resolve('prompt');
        }
        return Promise.resolve(verdict);
      },
    });
    await flush();
    const [card] = requestsTo(window);
    advanceApprovalAuthorityRevision();
    await expect(
      resolveApproval(
        card?.requestId ?? '',
        ALLOW,
        responder(window),
        IDENTITY,
        card?.policyRevision,
      ),
    ).resolves.toBe(false);
    expect(ruleSaved).toBe(true);
    await expect(decision).resolves.toEqual({ kind: 'policy_denied' });
  });

  it('a deny reason over the protocol cap still settles, and main keeps the full reason', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = open(() => window);
    await flush();
    const [card] = requestsTo(window);
    const deny: ApprovalPromptDecision = {
      behavior: 'deny',
      scope: 'once',
      message: 'r'.repeat(5000),
      stopTurn: true,
    };
    await expect(
      resolveApproval(
        card?.requestId ?? '',
        deny,
        responder(window),
        IDENTITY,
        undefined,
      ),
    ).resolves.toBe(true);
    await expect(decision).resolves.toEqual({
      kind: 'decision',
      decision: deny,
      by: 'client',
    });
  });

  it('more than 64 pending approvals share one events stream, and answer and dismiss still settle', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const count = 80;
    const decisions = Array.from({ length: count }, (_, index) =>
      requestApprovalDecision({
        sessionKey: SESSION,
        event: { ...EVENT, chatId: `chat-${index}` },
        getWindow: () => window,
        revalidate: () => Promise.resolve('prompt'),
      }),
    );
    for (const decision of decisions) decision.catch(() => undefined);
    await flush();
    const cards = requestsTo(window);
    expect(new Set(cards.map(({ requestId }) => requestId)).size).toBe(count);
    expect(
      daemon.calls.filter(({ op }) => op === 'core.approval.pending.events'),
    ).toHaveLength(1);
    expect(count * 2).toBeGreaterThan(APPROVAL_DAEMON_ACTIVE_REQUESTS);

    const [first, second] = cards;
    if (!first || !second) throw new Error('missing cards');
    await expect(
      resolveApproval(
        first.requestId,
        ALLOW,
        responder(window),
        { ...IDENTITY, chatId: first.chatId },
        first.policyRevision,
      ),
    ).resolves.toBe(true);
    await expect(
      dismissApproval(second.requestId, responder(window), {
        ...IDENTITY,
        chatId: second.chatId,
      }),
    ).resolves.toBe(true);
    const settledFirst = decisions[cards.indexOf(first)];
    const settledSecond = decisions[cards.indexOf(second)];
    await expect(settledFirst).resolves.toMatchObject({
      kind: 'decision',
      decision: ALLOW,
    });
    await expect(settledSecond).resolves.toMatchObject({
      kind: 'decision',
      decision: DENY,
    });
    rejectAllApprovalsForSession(SESSION);
    await flush();
    expect(hasPendingApprovalForSession(SESSION)).toBe(false);
  });

  it('Always allow Bot changes (CAN-9953) is taken only at this computer, only on a card that offers it, and never reaches the daemon', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const always = { ...ALLOW, botAlwaysAllow: true as const };
    const bridge = {
      id: 'webcontents:bridge',
      owners: [{}, window.webContents],
      remote: true,
    };
    const plain = open(() => window);
    const offered = requestApprovalDecision({
      sessionKey: SESSION,
      event: { ...EVENT, offersBotAlwaysAllow: true },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
    });
    await flush();
    const [plainCard, offeredCard] = requestsTo(window);
    const answer = (
      card: ApprovalRequestEvent | undefined,
      by: typeof bridge | ReturnType<typeof responder>,
    ): Promise<boolean> =>
      resolveApproval(
        card?.requestId ?? '',
        always,
        by,
        IDENTITY,
        card?.policyRevision,
      );
    expect(offeredCard?.offersBotAlwaysAllow).toBe(true);
    await expect(answer(plainCard, responder(window))).resolves.toBe(false);
    await expect(answer(offeredCard, bridge)).resolves.toBe(false);
    await expect(answer(offeredCard, responder(window))).resolves.toBe(true);
    await expect(offered).resolves.toMatchObject({
      by: 'client',
      decision: always,
    });
    expect(JSON.stringify(daemon.calls)).not.toContain('lwaysAllow');
    expect(isApprovalPromptDecision(always)).toBe(true);
    for (const forged of [
      { behavior: 'deny', scope: 'once', botAlwaysAllow: true },
      {
        behavior: 'allow',
        scope: 'global',
        target: { kind: 'tool', toolName: 'x' },
        botAlwaysAllow: true,
      },
    ])
      expect(isApprovalPromptDecision(forged)).toBe(false);
    await expect(
      dismissApproval(plainCard?.requestId ?? '', responder(window), IDENTITY),
    ).resolves.toBe(true);
    await plain;
  });

  it('a description over the protocol cap still shows its full card', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const description = 'x'.repeat(10_000);
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: { ...EVENT, description },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
    });
    await flush();
    const [card] = requestsTo(window);
    expect(card?.description).toBe(description);
    const openCall = daemon.calls.find(
      ({ op }) => op === 'core.approval.pending.open',
    );
    const sent = JSON.stringify(openCall?.params ?? {});
    expect(sent.length).toBeLessThan(description.length);
    await expect(
      dismissApproval(card?.requestId ?? '', responder(window), IDENTITY),
    ).resolves.toBe(true);
    await expect(decision).resolves.toMatchObject({ kind: 'decision' });
  });

  it('a policy check that fails while a card is up ends the request as revalidation_failed', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    let fail = false;
    const decision = open(() => window, {
      revalidate: () =>
        fail
          ? Promise.reject(new Error('rules unreadable'))
          : Promise.resolve('prompt'),
    });
    await flush();
    fail = true;
    advanceApprovalAuthorityRevision();
    await expect(decision).resolves.toEqual({ kind: 'revalidation_failed' });
  });

  it('an answer to a request this process never opened changes nothing', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    await expect(
      resolveApproval('unknown', ALLOW, responder(window), IDENTITY, 0),
    ).resolves.toBe(false);

    const decision = open(() => window);
    await flush();
    const [delivered] = requestsTo(window);
    daemon.disconnect();
    await expect(decision).rejects.toThrow(ApprovalRequestEndedError);

    await expect(
      resolveApproval(
        delivered?.requestId ?? '',
        ALLOW,
        responder(window),
        IDENTITY,
        delivered?.policyRevision,
      ),
    ).resolves.toBe(false);
    expect(pendingApprovalRequests(responder(window).owners)).toEqual([]);
  });

  it('cancellation fans out to the window and settles the check denied', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = open(() => window);
    const question = createPendingRequest('q-open', SESSION, {
      scope: IDENTITY,
    });
    await flush();
    const [delivered] = requestsTo(window);

    rejectAllApprovalsForSession(SESSION, 'turn_cancelled');

    await expect(decision).rejects.toThrow(
      new ApprovalRequestEndedError('turn_cancelled'),
    );
    await flush();
    expect(sent(window, 'approval:cancelled')).toEqual([
      { requestId: delivered?.requestId },
    ]);
    expect(hasPendingApprovalForSession(SESSION)).toBe(false);
    let questionSettled = false;
    void question.then(
      () => {
        questionSettled = true;
      },
      () => {
        questionSettled = true;
      },
    );
    await flush();
    expect(questionSettled).toBe(false);
  });

  it('a mirrored Remote Control sender lists and answers, App Advisor windows stay local', async () => {
    const main = mainWindow;
    if (!main) throw new Error('no window');
    const advisor = fakeWindow();
    const bridgeSender = {};
    const owners = {
      id: 'webcontents:bridge',
      owners: [bridgeSender, main.webContents],
      remote: true,
    };

    const mainDecision = open(() => main);
    const advisorDecision = open(() => advisor);
    await flush();
    const [mainCard] = requestsTo(main);
    const [advisorCard] = requestsTo(advisor);

    expect(
      pendingApprovalRequests(owners.owners).map(({ requestId }) => requestId),
    ).toEqual([mainCard?.requestId]);
    await expect(
      resolveApproval(
        mainCard?.requestId ?? '',
        ALLOW,
        owners,
        IDENTITY,
        mainCard?.policyRevision,
      ),
    ).resolves.toBe(true);
    await expect(
      resolveApproval(
        advisorCard?.requestId ?? '',
        ALLOW,
        owners,
        IDENTITY,
        advisorCard?.policyRevision,
      ),
    ).resolves.toBe(false);
    await expect(mainDecision).resolves.toMatchObject({ kind: 'decision' });
    rejectAllApprovalsForSession(SESSION);
    await expect(advisorDecision).rejects.toThrow(ApprovalRequestEndedError);
  });

  it('a remote answer is not forwarded once its pairing ends during the await', async () => {
    const main = mainWindow;
    if (!main) throw new Error('no window');
    const decision = open(() => main);
    await flush();
    const [card] = requestsTo(main);
    let paired = true;
    advanceApprovalAuthorityRevision();
    const answer = resolveApproval(
      card?.requestId ?? '',
      ALLOW,
      {
        id: 'webcontents:bridge',
        owners: [{}, main.webContents],
        remote: true,
        stillAuthorized: () => paired,
      },
      IDENTITY,
      card?.policyRevision,
    );
    paired = false;
    await expect(answer).resolves.toBe(false);
    expect(
      daemon.calls.filter(({ op }) => op === 'core.approval.pending.respond'),
    ).toEqual([]);
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);
    rejectAllApprovalsForSession(SESSION);
    await expect(decision).rejects.toThrow(ApprovalRequestEndedError);
  });

  it('local-only requests reject mirrored answers without settling', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = open(() => window, { localWindowOnly: true });
    await flush();
    expect(
      daemon.calls.find(({ op }) => op === 'core.approval.pending.open')
        ?.params,
    ).toMatchObject({ desktopOnly: true });
    const [card] = requestsTo(window);
    const respond = (id: string, owners: object[]): Promise<boolean> =>
      resolveApproval(
        card?.requestId ?? '',
        ALLOW,
        { id, owners },
        IDENTITY,
        card?.policyRevision,
      );

    await expect(respond('bridge', [{}, window.webContents])).resolves.toBe(
      false,
    );
    expect(pendingApprovalRequests([{}, window.webContents])).toEqual([]);
    await expect(respond('local', [window.webContents])).resolves.toBe(true);
    await expect(decision).resolves.toMatchObject({
      kind: 'decision',
      by: 'client',
    });
  });

  it('a dismiss denies at any revision', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = open(() => window);
    await flush();

    const [delivered] = requestsTo(window);
    await expect(
      dismissApproval(delivered?.requestId ?? '', responder(window), IDENTITY),
    ).resolves.toBe(true);
    await expect(decision).resolves.toEqual({
      kind: 'decision',
      decision: DENY,
      by: 'client',
    });
  });

  it('a deny and stop sent after a deny settled the card answers false', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = open(() => window);
    await flush();
    const [delivered] = requestsTo(window);
    const answer = (stopTurn?: true): Promise<boolean> =>
      resolveApproval(
        delivered?.requestId ?? '',
        { ...DENY, ...(stopTurn && { stopTurn }) },
        responder(window),
        IDENTITY,
        delivered?.policyRevision,
      );

    await expect(answer()).resolves.toBe(true);
    await decision;
    await expect(answer(true)).resolves.toBe(false);
    await expect(answer()).resolves.toBe(true);
  });

  it('a remote controller cannot dismiss a non-chat approval', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: { ...EVENT, surface: 'non-chat' },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
    });
    await flush();
    const [card] = requestsTo(window);
    await expect(
      dismissApproval(
        card?.requestId ?? '',
        { id: 'bridge', owners: [{}, window.webContents], remote: true },
        IDENTITY,
      ),
    ).resolves.toBe(false);
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);
    await expect(
      dismissApproval(card?.requestId ?? '', responder(window), IDENTITY),
    ).resolves.toBe(true);
    await expect(decision).resolves.toMatchObject({ kind: 'decision' });
  });

  it('a session allow keeps its desktop file-write rule target', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const target = { kind: 'file-write' as const, path: 'src/**' };
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: {
        ...EVENT,
        details: { kind: 'file-write', path: 'src/a.ts' },
        suggestedTarget: target,
      },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
    });
    await flush();
    const [card] = requestsTo(window);
    expect(card?.suggestedTarget).toEqual(target);
    const allow: ApprovalPromptDecision = {
      behavior: 'allow',
      scope: 'session',
      target,
    };
    await expect(
      resolveApproval(
        card?.requestId ?? '',
        allow,
        responder(window),
        IDENTITY,
        card?.policyRevision,
      ),
    ).resolves.toBe(true);
    await expect(decision).resolves.toEqual({
      kind: 'decision',
      decision: allow,
      by: 'client',
    });
  });

  it('a secret is accepted only from the owning local window, at the card revision', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const other = fakeWindow();
    const consumed: string[] = [];
    const bindingId = '6f1d8f62-1c3e-4c8c-9a59-0b4d6b0f1a11';
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: {
        ...EVENT,
        secretInput: { kind: 'secret-input', bindingId, label: 'API key' },
      },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
      onRegistered: (id) => {
        registerApprovalSecretConsumer(id, (secret) => consumed.push(secret));
      },
    });
    await flush();
    const [card] = requestsTo(window);
    const submit = (
      owners: object[],
      policyRevision: number | undefined,
      remote = false,
    ): Promise<boolean> =>
      resolveApprovalSecretInput(
        {
          ...IDENTITY,
          requestId: card?.requestId ?? '',
          bindingId,
          secret: 'sk-test',
          policyRevision,
        },
        { id: 'sender', owners, remote },
      );

    await expect(
      submit([other.webContents], card?.policyRevision),
    ).resolves.toBe(false);
    await expect(
      submit([{}, window.webContents], card?.policyRevision, true),
    ).resolves.toBe(false);
    await expect(
      resolveApproval(
        card?.requestId ?? '',
        ALLOW,
        responder(window),
        IDENTITY,
        card?.policyRevision,
      ),
    ).resolves.toBe(false);

    advanceApprovalAuthorityRevision();
    await flush();
    await expect(
      submit([window.webContents], card?.policyRevision),
    ).resolves.toBe(false);
    expect(consumed).toEqual([]);
    const latest = requestsTo(window).at(-1);
    await expect(
      submit([window.webContents], latest?.policyRevision),
    ).resolves.toBe(true);
    await expect(decision).resolves.toMatchObject({
      kind: 'decision',
      decision: { behavior: 'allow' },
    });
    expect(consumed).toEqual(['sk-test']);
  });

  it('a mode-widening release is refused once a newer authority revision reached the daemon', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = open(() => window);
    await flush();
    const [card] = requestsTo(window);
    const decidedUnder = getApprovalAuthorityRevision();
    advanceApprovalAuthorityRevision();
    await expect(
      resolveApprovalFromMain(
        card?.requestId ?? '',
        SESSION,
        ALLOW,
        decidedUnder,
      ),
    ).resolves.toBe(false);
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);
    await expect(
      resolveApprovalFromMain(
        card?.requestId ?? '',
        SESSION,
        ALLOW,
        getApprovalAuthorityRevision(),
      ),
    ).resolves.toBe(true);
    await expect(decision).resolves.toEqual({
      kind: 'decision',
      decision: ALLOW,
      by: 'host',
    });
    expect(sent(window, 'approval:cancelled')).toEqual([]);
  });

  it('the caller deadline settles expired and denies', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'],
    });
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = open(() => window, { timeoutMs: 1000 });
    await flush();
    const [delivered] = requestsTo(window);

    jest.advanceTimersByTime(1000);

    await expect(decision).rejects.toThrow(
      new ApprovalRequestEndedError('approval_timeout'),
    );
    expect(sent(window, 'approval:cancelled')).toEqual([
      { requestId: delivered?.requestId },
    ]);
  });

  it('a revise deny arriving before its open still denies the request and blocks Allow', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    let verdict: ApprovalRevalidation = 'prompt';
    const gate = daemon.holdNextOpen();
    let openedId = '';
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: EVENT,
      getWindow: () => window,
      revalidate: () => Promise.resolve(verdict),
      onRegistered: (id) => {
        openedId = id;
      },
    });
    await gate.reached;
    expect(openedId).not.toBe('');

    verdict = 'deny';
    advanceApprovalAuthorityRevision();
    await syncApprovalPolicyToDaemon();

    gate.release();
    await expect(decision).resolves.toEqual({ kind: 'policy_denied' });
    expect(requestsTo(window)).toEqual([]);
    await expect(
      resolveApproval(openedId, ALLOW, responder(window), IDENTITY, 1),
    ).resolves.toBe(false);
    const listed = (
      await (
        daemon.route.listApprovalsPendingInDaemon as (params: {
          projectId: string;
          worktreeId: string;
          chatId: string | null;
        }) => Promise<{ pending: { requestId: string }[] }>
      )({ ...IDENTITY, chatId: null })
    ).pending;
    expect(listed).toEqual([]);
  });

  it('a cancel arriving before an events-mode open leaves no orphaned request in the broker', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const sibling = open(() => window);
    await flush();
    const [siblingCard] = requestsTo(window);
    if (!siblingCard) throw new Error('missing sibling card');

    const gate = daemon.holdNextOpen();
    let cancelledId = '';
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: { ...EVENT, chatId: 'chat-2' },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
      onRegistered: (id) => {
        cancelledId = id;
      },
    });
    await gate.reached;
    expect(cancelledId).not.toBe('');

    expect(cancelApproval(cancelledId, 'turn_cancelled')).toBe(true);
    await flush();

    gate.release();
    await expect(decision).rejects.toThrow(
      new ApprovalRequestEndedError('turn_cancelled'),
    );
    await flush();

    const listed = (
      await (
        daemon.route.listApprovalsPendingInDaemon as (params: {
          projectId: string;
          worktreeId: string;
          chatId: string | null;
        }) => Promise<{ pending: { requestId: string }[] }>
      )({ ...IDENTITY, chatId: null })
    ).pending;
    expect(listed.map(({ requestId }) => requestId)).toEqual([
      siblingCard.requestId,
    ]);

    rejectAllApprovalsForSession(SESSION);
    await expect(sibling).rejects.toThrow(ApprovalRequestEndedError);
  });

  it('strips host paths from agent-secret-use details on the daemon copy while keeping them on main cards', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const details = {
      kind: 'agent-secret-use' as const,
      tool: 'RunWithSecrets' as const,
      command: 'echo $SECRET',
      cwd: '/Users/alice/repo',
      path: '/Users/alice/repo/.env',
      secretNames: ['API_KEY'],
    };
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: { ...EVENT, details },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
    });
    await flush();
    const [card] = requestsTo(window);
    expect(card?.details).toEqual(details);
    const openCall = daemon.calls.find(
      ({ op }) => op === 'core.approval.pending.open',
    );
    expect(openCall?.params).toMatchObject({
      presentation: {
        details: {
          kind: 'agent-secret-use',
          tool: 'RunWithSecrets',
          command: 'echo $SECRET',
          secretNames: ['API_KEY'],
        },
      },
    });
    const wireJson = JSON.stringify(openCall?.params ?? {});
    expect(wireJson).not.toContain('/Users/alice/repo');

    rejectAllApprovalsForSession(SESSION);
    await expect(decision).rejects.toThrow(ApprovalRequestEndedError);
  });

  it('CAN-9907: names the file or folder of a secret use on the daemon copy when it is inside the worktree', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: {
        ...EVENT,
        details: {
          kind: 'agent-secret-use',
          tool: 'WriteSecretsFile',
          path: 'config/.env.local',
          cwd: 'packages/api',
          secretNames: ['API_KEY'],
        },
      },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
    });
    await flush();
    expect(
      daemon.calls.find(({ op }) => op === 'core.approval.pending.open')
        ?.params,
    ).toMatchObject({
      presentation: {
        details: {
          displayPath: 'config/.env.local',
          displayFolder: 'packages/api',
        },
      },
    });
    rejectAllApprovalsForSession(SESSION);
    await expect(decision).rejects.toThrow(ApprovalRequestEndedError);
  });

  it('sends schema-valid portable details without host paths for every details kind', async () => {
    const window = mainWindow;
    if (!window) throw new Error('no window');
    const variants: ApprovalRequestEvent['details'][] = [
      { kind: 'command', command: 'ls', cwd: '/Users/alice/repo', reason: 'r' },
      {
        kind: 'file-write',
        path: '/Users/alice/repo/a.ts',
        displayPath: 'a.ts',
        change: { kind: 'write', content: 'hi' },
      },
      { kind: 'mcp', server: 'gh', tool: 'list', paramsDisplay: '{}' },
      { kind: 'network', host: 'api.example.com' },
      {
        kind: 'tool',
        toolName: 'Read',
        path: '/Users/alice/repo/b.ts',
        displayPath: 'b.ts',
      },
      {
        kind: 'browser-upload',
        origin: 'https://example.com',
        files: [{ displayPath: 'doc.pdf', sizeBytes: 12 }],
      },
      {
        kind: 'browser-file-request',
        origin: 'https://example.com',
        purpose: 'avatar',
        multiple: false,
      },
      {
        kind: 'agent-secret-use',
        tool: 'WriteSecretsFile',
        cwd: '/Users/alice/repo',
        path: '/Users/alice/repo/.env',
        secretNames: ['TOKEN'],
      },
    ];
    for (const details of variants) {
      const decision = requestApprovalDecision({
        sessionKey: SESSION,
        event: { ...EVENT, details },
        getWindow: () => window,
        revalidate: () => Promise.resolve('prompt'),
      });
      await flush();
      rejectAllApprovalsForSession(SESSION);
      await expect(decision).rejects.toThrow(ApprovalRequestEndedError);
    }
    const openCalls = daemon.calls.filter(
      ({ op }) => op === 'core.approval.pending.open',
    );
    expect(openCalls).toHaveLength(variants.length);
    expect(JSON.stringify(openCalls)).not.toContain('/Users/alice/repo');
  });

  describe('while the host is chosen (CAN-9905)', () => {
    type HostChoice = () => Promise<unknown>;
    const route = daemon.route as { selectApprovalPendingHost: HostChoice };
    const chooseDaemon = route.selectApprovalPendingHost;
    let choose: (host: unknown) => void = () => undefined;

    function holdHostChoice(): void {
      route.selectApprovalPendingHost = (): Promise<unknown> =>
        new Promise((resolve) => {
          choose = resolve;
        });
    }

    afterEach(() => {
      route.selectApprovalPendingHost = chooseDaemon;
    });

    it('a session cancel reaches the request, and nothing opens', async () => {
      holdHostChoice();
      const decision = open(() => mainWindow);
      await flush();
      expect(hasPendingApprovalForSession(SESSION)).toBe(true);
      rejectAllApprovalsForSession(SESSION);
      choose(await chooseDaemon());
      await expect(decision).rejects.toThrow(ApprovalRequestEndedError);
      expect(hasPendingApprovalForSession(SESSION)).toBe(false);
      expect(daemon.calls).toEqual([]);
      if (!mainWindow) throw new Error('no window');
      expect(requestsTo(mainWindow)).toEqual([]);
    });

    it('a deny rule saved meanwhile is checked before the request waits', async () => {
      holdHostChoice();
      const revalidate = jest.fn((): Promise<ApprovalRevalidation> =>
        Promise.resolve('deny'),
      );
      const decision = open(() => mainWindow, { revalidate });
      await flush();
      advanceApprovalAuthorityRevision();
      choose(await chooseDaemon());
      await expect(decision).resolves.toEqual({ kind: 'policy_denied' });
      expect(revalidate).toHaveBeenCalled();
    });

    it('an owner handover moves later requests to the daemon; an open one settles where it opened', async () => {
      const window = mainWindow;
      if (!window) throw new Error('no window');
      const { getInProcessApprovalPendingHost } = jest.requireActual<{
        getInProcessApprovalPendingHost: () => unknown;
      }>('../in-process-approval-host');
      route.selectApprovalPendingHost = (): Promise<unknown> =>
        Promise.resolve(getInProcessApprovalPendingHost());
      const before = open(() => window);
      await flush();
      const [card] = requestsTo(window);
      if (!card) throw new Error('no card delivered');
      expect(daemon.calls).toEqual([]);

      route.selectApprovalPendingHost = chooseDaemon;
      const after = open(() => window);
      await flush();
      const opened = daemon.calls.filter(
        ({ op }) => op === 'core.approval.pending.open',
      );
      expect(opened).toHaveLength(1);
      expect(opened[0]?.params).not.toMatchObject({
        requestId: card.requestId,
      });

      await expect(
        resolveApproval(
          card.requestId,
          ALLOW,
          responder(window),
          IDENTITY,
          card.policyRevision,
        ),
      ).resolves.toBe(true);
      await expect(before).resolves.toMatchObject({
        kind: 'decision',
        by: 'client',
      });
      expect(
        daemon.calls.filter(
          ({ params }) =>
            typeof params === 'object' &&
            params !== null &&
            (params as { requestId?: string }).requestId === card.requestId,
        ),
      ).toEqual([]);
      expect(hasPendingApprovalForSession(SESSION)).toBe(true);

      rejectAllApprovalsForSession(SESSION);
      await expect(after).rejects.toThrow(ApprovalRequestEndedError);
      expect(
        daemon.calls.some(({ op }) => op === 'core.approval.pending.cancel'),
      ).toBe(true);
    });
  });
});

describe('pending approval route selection (CAN-9909)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  let mockLatched = false;
  let mockPlatform = 'darwin';
  let mockSpawned = false;
  let route: typeof ApprovalPendingRouteModule;
  let health: typeof ApprovalPendingHealthModule;
  let platform: typeof ApprovalPendingPlatformModule;
  const MOCKED = ['../../canopy-runtime/electron-daemon-access'] as const;
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> =>
        Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' }),
      peekElectronDaemonHost: (): unknown => ({
        owner: { hasSpawned: (): boolean => mockSpawned },
      }),
    }));
    await jest.isolateModulesAsync(async () => {
      health = await import('../../canopy-runtime/electron-daemon-health');
      platform = await import('@canopy/core-platform');
      route = jest.requireActual<typeof ApprovalPendingRouteModule>(
        '../../canopy-runtime/daemon-approval-pending-route',
      );
    });
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    mockSpawned = false;
    spies.push(
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => mockLatched,
      } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(
          () =>
            mockPlatform as ReturnType<
              typeof platform.hostPlatformOperatingSystem
            >,
        ),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });

  function approvalSessionPool({ broker = true } = {}): {
    readonly sessions: { peer: boolean; close: jest.Mock }[];
    readonly instruction: jest.Mock;
  } {
    const sessions: { peer: boolean; close: jest.Mock }[] = [];
    const live = new Map<string, unknown>();
    const instruction = jest.fn(() => Promise.resolve({ state: 'expired' }));
    mockGet.mockImplementation((caller) => {
      const lane = (caller as { clientInstanceId: string }).clientInstanceId;
      const cached = live.get(lane);
      if (cached !== undefined) return Promise.resolve(cached as never);
      const peer = mockSpawned;
      const record = {
        peer,
        close: jest.fn(() => {
          if (live.get(lane) === session) live.delete(lane);
          return Promise.resolve();
        }),
      };
      const session = {
        client: {
          instruction,
          signal: new AbortController().signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              peer &&
              broker &&
              name.startsWith('core.approval.pending.') &&
              (kind === 'streams') ===
                (name === 'core.approval.pending.events'),
          },
        },
        close: record.close,
      };
      sessions.push(record);
      live.set(lane, session);
      return Promise.resolve(session);
    });
    return { sessions, instruction };
  }

  it('selects every platform; the host choice checks the manifest', () => {
    expect(route.DAEMON_APPROVAL_PENDING_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'])(
    'opens approvals on the daemon on %s for the proven launching peer',
    async (os) => {
      mockPlatform = os;
      mockSpawned = true;
      const pool = approvalSessionPool();
      await expect(route.selectApprovalPendingHost()).resolves.toBe(
        route.DAEMON_APPROVAL_PENDING_HOST,
      );
      expect(pool.sessions.map(({ peer }) => peer)).toEqual([true, true]);
      expect(
        pool.sessions.every(({ close }) => close.mock.calls.length === 0),
      ).toBe(true);
    },
  );

  it('keeps a Windows desktop that only attached in process, and sends nothing', async () => {
    mockPlatform = 'win32';
    const pool = approvalSessionPool();
    const host = await route.selectApprovalPendingHost();
    expect(host.kind).toBe('in-process');
    expect(pool.sessions).toHaveLength(2);
    expect(
      pool.sessions.every(({ close }) => close.mock.calls.length === 0),
    ).toBe(true);
    expect(pool.instruction).not.toHaveBeenCalled();
  });

  it('opens approvals in process while the daemon is latched or unreachable', async () => {
    mockSpawned = true;
    mockLatched = true;
    await expect(route.selectApprovalPendingHost()).resolves.toMatchObject({
      kind: 'in-process',
    });
    expect(mockGet).not.toHaveBeenCalled();
    mockLatched = false;
    mockGet.mockRejectedValue(new Error('unreachable'));
    await expect(route.selectApprovalPendingHost()).resolves.toMatchObject({
      kind: 'in-process',
    });
  });

  it('after an owner handover, later requests open on the daemon and an open one settles in process', async () => {
    mockPlatform = 'win32';
    const pool = approvalSessionPool();
    const before = await route.selectApprovalPendingHost();
    expect(before.kind).toBe('in-process');
    const ids = {
      projectId: 'handover-ws',
      worktreeId: 'handover-wt',
      chatId: 'handover-chat',
    };
    const events: CoreApprovalPendingEventItem[] = [];
    const unsubscribe = await before.openEvents({
      ...ids,
      onEvent: (event) => events.push(event),
    });
    try {
      const settled = before.open({
        requestId: 'handover-request',
        presentation: {
          ...ids,
          provider: 'claude',
          title: 'Run ls',
          details: { kind: 'tool', toolName: 'Bash' },
        },
        sessionKey: 'handover-session',
        timeoutMs: null,
      });
      for (let i = 0; i < 50 && events.length === 0; i += 1)
        await new Promise((resolve) => setImmediate(resolve));
      const [delivered] = events;
      if (delivered?.kind !== 'deliver') throw new Error('no card delivered');

      mockSpawned = true;
      await expect(route.selectApprovalPendingHost()).resolves.toBe(
        route.DAEMON_APPROVAL_PENDING_HOST,
      );
      expect(pool.sessions.map(({ peer }) => peer)).toEqual([
        false,
        false,
        true,
        true,
      ]);
      expect(pool.sessions.map(({ close }) => close.mock.calls.length)).toEqual(
        [1, 1, 0, 0],
      );
      await expect(route.selectApprovalPendingHost()).resolves.toBe(
        route.DAEMON_APPROVAL_PENDING_HOST,
      );
      expect(pool.sessions).toHaveLength(4);

      await expect(
        before.respond({
          requestId: 'handover-request',
          ...ids,
          decision: { behavior: 'allow', scope: 'once' },
          policyRevision: delivered.policyRevision,
          _meta: { idempotencyKey: 'handover-answer' },
        }),
      ).resolves.toEqual({ settled: true });
      await expect(settled).resolves.toMatchObject({
        state: 'allowed',
        by: 'client',
      });
      expect(pool.instruction).not.toHaveBeenCalled();
      await expect(before.list(ids)).resolves.toEqual({ pending: [] });
    } finally {
      unsubscribe();
    }
  });

  it('keeps a peer whose daemon offers no broker in process, after one reconnect per lane', async () => {
    mockSpawned = true;
    const pool = approvalSessionPool({ broker: false });
    await expect(route.selectApprovalPendingHost()).resolves.toMatchObject({
      kind: 'in-process',
    });
    expect(pool.sessions.map(({ close }) => close.mock.calls.length)).toEqual([
      1, 1, 0, 0,
    ]);
    await expect(route.selectApprovalPendingHost()).resolves.toMatchObject({
      kind: 'in-process',
    });
    await expect(route.selectApprovalPendingHost()).resolves.toMatchObject({
      kind: 'in-process',
    });
    expect(pool.sessions).toHaveLength(4);
    expect(pool.sessions.map(({ close }) => close.mock.calls.length)).toEqual([
      1, 1, 0, 0,
    ]);
    expect(pool.instruction).not.toHaveBeenCalled();
  });

  it('the daemon route sends exactly the strict open params and keeps the abort signal a call option', async () => {
    const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
      () => Promise.resolve({ state: 'expired' }),
    );
    mockGet.mockResolvedValue({
      client: { instruction, signal: new AbortController().signal },
    });
    const abort = new AbortController();
    const params = {
      requestId: 'route-request',
      presentation: {
        projectId: 'p',
        worktreeId: 'w',
        chatId: 'c',
        provider: 'claude',
        title: 'Run ls',
        details: { kind: 'tool' as const, toolName: 'Bash' },
      },
      sessionKey: 'route-session',
      timeoutMs: null,
    };
    await expect(
      route.openApprovalInDaemon({ ...params, signal: abort.signal }),
    ).resolves.toEqual({ state: 'expired' });
    expect(instruction).toHaveBeenCalledTimes(1);
    const [op, wire, options] = instruction.mock.calls[0] ?? [];
    expect(op).toBe('core.approval.pending.open');
    expect(wire).toEqual(params);
    expect(
      CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[
        'core.approval.pending.open'
      ].params.safeParse(wire).success,
    ).toBe(true);
    expect(options).toEqual({ signal: abort.signal });
  });

  it('the daemon route says who may see a card only to a daemon that reads it', async () => {
    const params = {
      requestId: 'route-request',
      presentation: {
        projectId: 'p',
        worktreeId: 'w',
        chatId: 'c',
        provider: 'claude',
        title: 'Run ls',
        details: { kind: 'tool' as const, toolName: 'Bash' },
      },
      sessionKey: 'route-session',
      timeoutMs: null,
    };
    for (const [revision, sent] of [
      [undefined, {}],
      [2, { desktopOnly: true }],
    ] as const) {
      const instruction = jest.fn<Promise<unknown>, [string, unknown]>(() =>
        Promise.resolve({ state: 'expired' }),
      );
      mockGet.mockResolvedValue({
        client: {
          instruction,
          signal: new AbortController().signal,
          manifest: {
            schemaRevisions: new Map(
              revision === undefined
                ? []
                : [['core.approval.pending.open', revision]],
            ),
          },
        },
      });
      await route.openApprovalInDaemon({ ...params, desktopOnly: true });
      expect(instruction.mock.calls[0]?.[1]).toEqual({ ...params, ...sent });
    }
  });

  it('CAN-9907: the daemon route sends and asks for the file of a secret use only where the daemon knows it', async () => {
    const chat = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
    const older = {
      kind: 'agent-secret-use' as const,
      tool: 'WriteSecretsFile' as const,
      secretNames: ['API_KEY'],
    };
    const newer = { ...older, displayPath: '.env.local' };
    for (const knows of [false, true]) {
      const sent: unknown[] = [];
      const answer =
        (reply: object) =>
        (_op: string, params: unknown): Promise<unknown> => {
          sent.push(params);
          return Promise.resolve(reply);
        };
      mockGet.mockResolvedValue({
        client: {
          instruction: answer({ state: 'expired' }),
          query: answer({ pending: [] }),
          openStream: answer({
            onFrame: () => (): void => undefined,
            close: (): void => undefined,
          }),
          signal: new AbortController().signal,
          manifest: {
            schemaRevisions: new Map([
              ['core.approval.pending.open', knows ? 3 : 2],
              ['core.approval.pending.list', knows ? 3 : 2],
              ...(knows
                ? ([['core.approval.pending.events', 2]] as const)
                : []),
            ]),
          },
        },
      });
      await route.openApprovalInDaemon({
        requestId: 'r1',
        presentation: {
          ...chat,
          provider: 'claude',
          title: 'Write a secrets file?',
          details: newer,
        },
        sessionKey: 's1',
        timeoutMs: null,
      });
      await route.listApprovalsPendingInDaemon(chat);
      await route.listEveryApprovalPendingInDaemon({ forPairedDevice: false });
      await route.subscribeApprovalEventsFromDaemon({
        ...chat,
        onEvent: () => undefined,
      });
      expect(sent[0]).toHaveProperty(
        'presentation.details',
        knows ? newer : older,
      );
      expect(sent).toHaveLength(4);
      for (const params of sent.slice(1))
        if (knows) expect(params).toMatchObject({ secretPlaces: true });
        else expect(params).not.toHaveProperty('secretPlaces');
    }
  });

  it('the daemon route asks for every open request only from a daemon that lists them (CAN-9909)', async () => {
    const every = { projectId: null, worktreeId: null, chatId: null };
    for (const [revision, forPairedDevice, listed, sent] of [
      [undefined, true, null, []],
      [2, false, [], [every]],
      [2, true, [], [{ ...every, forPairedDevice: true }]],
    ] as const) {
      const query = jest.fn<Promise<unknown>, [string, unknown]>(() =>
        Promise.resolve({ pending: [] }),
      );
      mockGet.mockResolvedValue({
        client: {
          query,
          signal: new AbortController().signal,
          manifest: {
            schemaRevisions: new Map(
              revision === undefined
                ? []
                : [['core.approval.pending.list', revision]],
            ),
          },
        },
      });
      await expect(
        route.listEveryApprovalPendingInDaemon({ forPairedDevice }),
      ).resolves.toEqual(listed);
      expect(query.mock.calls.map(([, params]) => params)).toEqual(sent);
    }
  });

  it('the daemon route drops an answer whose responder lapsed while its session was set up', async () => {
    const instruction = jest.fn(() => Promise.resolve({ settled: true }));
    mockGet.mockResolvedValue({
      client: { instruction, signal: new AbortController().signal },
    });
    let eligible = true;
    const answer = route.respondApprovalInDaemon(
      {
        requestId: 'route-request',
        projectId: 'p',
        worktreeId: 'w',
        chatId: 'c',
        decision: { behavior: 'allow', scope: 'once' },
        policyRevision: 0,
        _meta: { idempotencyKey: 'route-key' },
      },
      () => eligible,
    );
    eligible = false;
    await expect(answer).rejects.toBeInstanceOf(
      route.ApprovalResponderIneligibleError,
    );
    expect(instruction).not.toHaveBeenCalled();
  });

  it('sends open, revise, cancel and respond on the same control connection and keeps events on its own lane', async () => {
    const instruction = jest.fn(() => Promise.resolve({ state: 'open' }));
    const openStream = jest.fn(() =>
      Promise.resolve({
        onFrame: () => (): void => undefined,
        close: (): void => undefined,
      }),
    );
    mockGet.mockResolvedValue({
      client: {
        instruction,
        openStream,
        signal: new AbortController().signal,
        manifest: { schemaRevisions: new Map() },
      },
    });
    const base = {
      projectId: 'p',
      worktreeId: 'w',
      chatId: 'c',
    };
    await route.openApprovalInDaemon({
      requestId: 'r1',
      presentation: {
        ...base,
        provider: 'claude',
        title: 'Run ls',
        details: { kind: 'tool', toolName: 'Bash' },
      },
      sessionKey: 's1',
      timeoutMs: null,
      delivery: 'events',
    });
    await route.reviseApprovalPolicyInDaemon({
      verdicts: [{ requestId: 'r1', result: 'deny' }],
      authorityRevision: 1,
    });
    await route.cancelApprovalInDaemon('r1', 'turn_cancelled');
    await route.respondApprovalInDaemon({
      requestId: 'r1',
      ...base,
      decision: { behavior: 'deny', scope: 'once' },
      policyRevision: 0,
      _meta: { idempotencyKey: 'k1' },
    });
    const unsub = await route.subscribeApprovalEventsFromDaemon({
      ...base,
      chatId: null,
      onEvent: () => undefined,
    });
    unsub();

    const clients = mockGet.mock.calls.map(
      ([caller]) => (caller as { clientInstanceId?: string }).clientInstanceId,
    );
    expect(clients).toEqual([
      'electron-main:approval-host',
      'electron-main:approval-host',
      'electron-main:approval-host',
      'electron-main:approval-host',
      'electron-main:approval-events',
    ]);
  });
});

describeDaemonRequestCards({
  daemon: sharedApprovalDaemon(),
  fakeWindow,
  sent,
  requestsTo,
  responder,
  flush,
  windowCreated: () => {
    mockAppEvents.emit('browser-window-created');
  },
  setClientWindow: (window) => {
    setDesktopChatWaitPresence(
      window === null
        ? null
        : { getMainWindow: (): FakeWindow | null => window },
    );
  },
  attention: mockAttention,
});

describeDaemonTurnRequests({
  daemon: sharedApprovalDaemon(),
  fakeWindow,
  requestsTo,
  responder,
  flush,
  setClientWindow: (window) => {
    setDesktopChatWaitPresence(
      window && {
        getMainWindow: (): FakeWindow => window,
        remoteControllerAttached: (): boolean => false,
      },
    );
  },
  attention: mockAttention,
});

registerApprovalReceiptSaveSuite();

registerWindowFilePathSuite();
