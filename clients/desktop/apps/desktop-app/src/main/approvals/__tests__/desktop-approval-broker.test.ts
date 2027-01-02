import { standIn } from '@canopy/core-runtime/platform/testing';
import { EventEmitter } from 'node:events';
import type * as PlatformModule from '@canopy/core-platform';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals';
import type {
  ApprovalPromptDecision,
  ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import { CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import type { WebContents } from 'electron';
import type * as InMemoryApprovalDaemonModule from '../../__tests__/helpers/in-memory-approval-daemon';
import {
  APPROVAL_DAEMON_ACTIVE_REQUESTS,
  sharedApprovalDaemon,
} from '../../__tests__/helpers/in-memory-approval-daemon';
import type * as RouteModule from '../../canopy-runtime/daemon-approval-pending-route';
import type * as HealthModule from '../../canopy-runtime/electron-daemon-health';
import {
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import { registerWindowFilePathSuite } from '../../canopy-runtime/__tests__/window-file-path-suite';
import { hostRendererInView } from '../../lib/renderer-surface';
import { createPendingRequest } from '../../mcp/pending-requests';
import { isApprovalPromptDecision } from '../approval-decision-validation';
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
import {
  ApprovalRequestEndedError,
  requestApprovalDecision,
} from '../prompt-bridge';
import {
  advanceApprovalAuthorityRevision,
  getApprovalAuthorityRevision,
} from '../rule-revisions';
import { registerApprovalReceiptSaveSuite } from './approval-receipt-save-suite';
import { describeDaemonRequestCards } from './daemon-request-cards-suite';
import { describeDaemonTurnRequests } from './daemon-turn-requests-suite';

const mockAppEvents = new EventEmitter();
jest.mock('electron', (): unknown => ({
  app: {
    on: (event: string, listener: () => void) =>
      mockAppEvents.on(event, listener),
    removeListener: (event: string, listener: () => void) =>
      mockAppEvents.removeListener(event, listener),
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
        : Promise.reject(new Error('the service owns the chat')),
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
const ALLOW: ApprovalPromptDecision = { behavior: 'allow', scope: 'once' };
const DENY: ApprovalPromptDecision = { behavior: 'deny', scope: 'once' };
const OPEN = 'core.approval.pending.open';
const openParams = CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[OPEN].params;

type AskOptions = Parameters<typeof requestApprovalDecision>[0];
type Responder = Parameters<typeof resolveApproval>[2];

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
}

function fakeWindow(id: number): {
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
} {
  const events = new EventEmitter();
  let destroyed = false;
  const isDestroyed = (): boolean => destroyed;
  return {
    isDestroyed,
    destroy: () => {
      destroyed = true;
      events.emit('destroyed');
    },
    webContents: {
      id,
      isDestroyed,
      isCrashed: () => false,
      send: jest.fn<void, [string, ...unknown[]]>(),
      mainFrame: { detached: false, isDestroyed },
      once: (event, listener) => void events.once(event, listener),
      removeListener: (event, listener) =>
        void events.removeListener(event, listener),
    },
  };
}
type FakeWindow = ReturnType<typeof fakeWindow>;
const at = (to: FakeWindow): { id: string; owners: object[] } => ({
  id: `webcontents:${to.webContents.id}`,
  owners: [to.webContents],
});

function sent(to: FakeWindow, channel: string): unknown[] {
  return to.webContents.send.mock.calls
    .filter(([name]) => name === channel)
    .map(([, payload]) => payload);
}
const closedCards = (to: FakeWindow): unknown[] =>
  sent(to, 'approval:cancelled');
const cardsIn = (to: FakeWindow): ApprovalRequestEvent[] =>
  sent(to, 'approval:request').filter(
    (payload): payload is ApprovalRequestEvent =>
      typeof payload === 'object' && payload !== null && 'requestId' in payload,
  );
function cardIn(to: FakeWindow): ApprovalRequestEvent {
  const card = cardsIn(to).at(-1);
  if (!card) throw new Error('no card');
  return card;
}

describe('asking a person to approve', () => {
  const daemon = sharedApprovalDaemon();
  const route = daemon.route as {
    selectApprovalPendingHost: () => Promise<unknown>;
    listApprovalsPendingInDaemon: (params: object) => Promise<{
      pending: { requestId: string }[];
    }>;
  };
  const chooseDaemon = route.selectApprovalPendingHost;
  let window: FakeWindow;
  let mainWindow: FakeWindow | null;

  const mirrored = (
    to: FakeWindow,
  ): Responder & { owners: object[]; remote: true } => ({
    id: 'webcontents:bridge',
    owners: [{}, to.webContents],
    remote: true,
  });
  const ask = (
    options: Partial<Omit<AskOptions, 'event'>> = {},
    event: Partial<AskOptions['event']> = {},
  ): ReturnType<typeof requestApprovalDecision> => {
    const decision = requestApprovalDecision({
      sessionKey: SESSION,
      event: {
        ...IDENTITY,
        provider: 'claude',
        title: 'Run ls',
        details: { kind: 'tool', toolName: 'Bash' },
        ...event,
      },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
      ...options,
    });
    void decision.catch((error: unknown): void => {
      expect(error).toBeInstanceOf(ApprovalRequestEndedError);
    });
    return decision;
  };
  const answer = (
    card: ApprovalRequestEvent,
    by: Responder = at(window),
    decision = ALLOW,
  ): Promise<boolean> =>
    resolveApproval(
      card.requestId,
      decision,
      by,
      IDENTITY,
      card.policyRevision,
    );
  const dismiss = (
    card: ApprovalRequestEvent,
    by = at(window),
  ): Promise<boolean> => dismissApproval(card.requestId, by, IDENTITY);
  const calls = (operation: string): unknown[] =>
    daemon.calls
      .filter(({ op }) => op === operation)
      .map((call) => call.params);
  const waitingInDaemon = async (): Promise<string[]> =>
    (
      await route.listApprovalsPendingInDaemon({ ...IDENTITY, chatId: null })
    ).pending.map(({ requestId }) => requestId);

  beforeEach(() => {
    window = fakeWindow(1);
    mainWindow = window;
    mockAttention.mark.mockClear();
    resetDesktopChatWaitsForTest();
    setDesktopChatWaitPresence({
      getMainWindow: () => mainWindow,
      remoteControllerAttached: () => false,
    });
  });
  afterEach(async () => {
    route.selectApprovalPendingHost = chooseDaemon;
    resetPendingApprovalsForTests();
    daemon.disconnect();
    daemon.calls.length = 0;
    setDesktopChatWaitPresence(null);
    jest.useRealTimers();
    await flush();
  });

  it('marks the chat as waiting until the turn ends, then closes the card and denies', async () => {
    const waiting: boolean[] = [];
    const unsubscribe = subscribePendingApprovalChanges((identity) => {
      expect(identity).toEqual(IDENTITY);
      waiting.push(hasPendingApprovalForChat(identity));
    });
    const decision = ask();
    const question = jest.fn();
    createPendingRequest('q-open', SESSION, { scope: IDENTITY }).then(
      question,
      question,
    );
    await flush();
    expect(hasPendingApprovalForChat({ ...IDENTITY, chatId: 'other' })).toBe(
      false,
    );
    const { requestId } = cardIn(window);
    rejectAllApprovalsForSession(SESSION, 'turn_cancelled');
    await expect(decision).rejects.toThrow(
      new ApprovalRequestEndedError('turn_cancelled'),
    );
    await flush();
    expect(waiting).toEqual([true, false]);
    expect(closedCards(window)).toEqual([{ requestId }]);
    expect(hasPendingApprovalForSession(SESSION)).toBe(false);
    expect(question).not.toHaveBeenCalled();
    unsubscribe();
    void ask();
    await flush();
    expect(waiting).toEqual([true, false]);
  });

  it('shows the whole request here and sends the service a copy without paths on this computer', async () => {
    const folder = '/Users/alice/repo';
    const variants: ApprovalRequestEvent['details'][] = [
      { kind: 'command', command: 'ls', cwd: folder, reason: 'r' },
      {
        kind: 'file-write',
        path: `${folder}/a.ts`,
        displayPath: 'a.ts',
        change: { kind: 'write', content: 'hi' },
      },
      { kind: 'mcp', server: 'gh', tool: 'list', paramsDisplay: '{}' },
      { kind: 'network', host: 'api.example.com' },
      {
        kind: 'tool',
        toolName: 'Read',
        path: `${folder}/b.ts`,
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
        tool: 'RunWithSecrets',
        command: 'echo $SECRET',
        cwd: folder,
        path: `${folder}/.env`,
        secretNames: ['API_KEY'],
      },
      {
        kind: 'agent-secret-use',
        tool: 'WriteSecretsFile',
        path: 'config/.env.local',
        cwd: 'packages/api',
        secretNames: ['API_KEY'],
      },
    ];
    const description = 'x'.repeat(10_000);
    for (const details of variants) {
      void ask({}, { details, description });
      await flush();
      expect(cardIn(window)).toMatchObject({ details, description });
    }
    const opened = calls(OPEN);
    expect(opened).toHaveLength(variants.length);
    for (const params of opened) {
      expect(openParams.safeParse(params).success).toBe(true);
      expect(JSON.stringify(params).length).toBeLessThan(description.length);
    }
    expect(JSON.stringify(opened)).not.toContain(folder);
    expect(opened.slice(-2)).toMatchObject([
      {
        delivery: 'events',
        presentation: {
          details: {
            kind: 'agent-secret-use',
            tool: 'RunWithSecrets',
            command: 'echo $SECRET',
            secretNames: ['API_KEY'],
          },
        },
      },
      {
        presentation: {
          details: {
            displayPath: 'config/.env.local',
            displayFolder: 'packages/api',
          },
        },
      },
    ]);
  });

  it('can be answered in the window that replaced the first, or the view a window hosts', async () => {
    let current: FakeWindow | null = window;
    const decision = ask({ getWindow: () => current });
    await flush();
    const delivered = cardIn(window);
    window.destroy();
    current = null;
    await flush();
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);
    const replacement = fakeWindow(2);
    current = replacement;
    mainWindow = replacement;
    const [recovered] = pendingApprovalRequests([replacement.webContents]);
    if (!recovered) throw new Error('not recovered');
    expect(recovered.requestId).toBe(delivered.requestId);
    expect(pendingApprovalRequests([window.webContents])).toEqual([]);
    expect(await answer(recovered, at(replacement))).toBe(true);
    expect(await decision).toMatchObject({ kind: 'decision', by: 'client' });
    expect(closedCards(replacement)).toEqual([
      { requestId: delivered.requestId },
    ]);

    const view = fakeWindow(3);
    const unhost = hostRendererInView(
      standIn<WebContents>(replacement.webContents),
      () => standIn<WebContents>(view.webContents),
    );
    try {
      const hosted = ask({ getWindow: () => replacement });
      await flush();
      const [card] = pendingApprovalRequests([view.webContents]);
      if (!card) throw new Error('not hosted');
      expect(pendingApprovalRequests([replacement.webContents])).toEqual([]);
      expect(await answer(card, at(view))).toBe(true);
      expect(await hosted).toMatchObject({ kind: 'decision' });
    } finally {
      unhost();
    }
  });

  it('is denied at once when nobody could see it', async () => {
    const noClient = new ApprovalRequestEndedError('approval_no_client');
    await expect(ask({ getWindow: () => null })).rejects.toThrow(noClient);
    mainWindow = null;
    await expect(ask()).rejects.toThrow(noClient);
    await expect(
      createPendingRequest('q1', SESSION, { scope: IDENTITY }),
    ).rejects.toThrow('ask_user_no_client');
    expect(hasPendingApprovalForSession(SESSION)).toBe(false);
    expect(window.webContents.send).not.toHaveBeenCalled();
    expect(mockAttention.mark).not.toHaveBeenCalled();
    expect(calls(OPEN)).toEqual([]);
  });

  it('takes no Allow for a card the window never got, or one shown before the rules changed', async () => {
    window.webContents.mainFrame.detached = true;
    const decision = ask();
    await flush();
    expect(cardsIn(window)).toEqual([]);
    const [unseen] = pendingApprovalRequests([window.webContents]);
    if (!unseen) throw new Error('no pending request');
    expect(await answer(unseen)).toBe(false);
    window.webContents.mainFrame.detached = false;
    expect(await answer(unseen)).toBe(false);
    const shown = cardIn(window);

    advanceApprovalAuthorityRevision();
    await flush();
    expect(await answer(shown)).toBe(false);
    const latest = cardIn(window);
    expect(latest.requestId).toBe(shown.requestId);
    expect(latest.policyRevision).toBeGreaterThan(shown.policyRevision ?? 0);
    expect(await answer(latest)).toBe(true);
    expect(await decision).toMatchObject({ kind: 'decision', decision: ALLOW });
  });

  it.each([
    'before the Allow',
    'as the Allow is sent',
    'while the rules are being sent',
  ])('is denied by a deny rule saved %s', async (when) => {
    let verdict: ApprovalRevalidation = 'prompt';
    let saveDuringCheck = false;
    const saveDenyRule = (): void => {
      verdict = 'deny';
      advanceApprovalAuthorityRevision();
    };
    const decision = ask({
      revalidate: () => {
        const checked = verdict;
        if (saveDuringCheck) {
          saveDuringCheck = false;
          saveDenyRule();
        }
        return Promise.resolve(checked);
      },
    });
    await flush();
    const card = cardIn(window);
    if (when === 'before the Allow') saveDenyRule();
    else if (when === 'as the Allow is sent')
      daemon.beforeNextDispatch(saveDenyRule);
    else {
      saveDuringCheck = true;
      advanceApprovalAuthorityRevision();
    }
    expect(await answer(card)).toBe(false);
    expect(await decision).toEqual({ kind: 'policy_denied' });
    expect(closedCards(window)).toEqual([{ requestId: card.requestId }]);
    expect(calls('core.approval.pending.respond')).toEqual([]);
    if (when === 'before the Allow')
      expect(calls('core.approval.pending.revise')[0]).toMatchObject({
        verdicts: [{ requestId: card.requestId, result: 'deny' }],
      });
  });

  it('is denied by a rule saved before it even opened, and never shown', async () => {
    let verdict: ApprovalRevalidation = 'prompt';
    let requestId = '';
    const gate = daemon.holdNextOpen();
    const decision = ask({
      revalidate: () => Promise.resolve(verdict),
      onRegistered: (id) => {
        requestId = id;
      },
    });
    await gate.reached;
    verdict = 'deny';
    advanceApprovalAuthorityRevision();
    await syncApprovalPolicyToDaemon();
    gate.release();
    expect(await decision).toEqual({ kind: 'policy_denied' });
    expect(cardsIn(window)).toEqual([]);
    expect(
      await resolveApproval(requestId, ALLOW, at(window), IDENTITY, 1),
    ).toBe(false);
    expect(await waitingInDaemon()).toEqual([]);

    const chosen = Promise.withResolvers<unknown>();
    route.selectApprovalPendingHost = (): Promise<unknown> => chosen.promise;
    const early = ask({ revalidate: () => Promise.resolve('deny') });
    await flush();
    advanceApprovalAuthorityRevision();
    chosen.resolve(await chooseDaemon());
    expect(await early).toEqual({ kind: 'policy_denied' });
  });

  it('ends without an Allow when the rules cannot be read, time runs out or the service goes away', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'],
    });
    const late = ask({ timeoutMs: 1000 });
    await flush();
    const { requestId } = cardIn(window);
    jest.advanceTimersByTime(1000);
    await expect(late).rejects.toThrow(
      new ApprovalRequestEndedError('approval_timeout'),
    );
    expect(closedCards(window)).toEqual([{ requestId }]);

    let readable = true;
    const unreadable = ask({
      revalidate: () =>
        readable
          ? Promise.resolve('prompt')
          : Promise.reject(new Error('rules unreadable')),
    });
    await flush();
    readable = false;
    advanceApprovalAuthorityRevision();
    expect(await unreadable).toEqual({ kind: 'revalidation_failed' });

    const lost = ask();
    await flush();
    const card = cardIn(window);
    daemon.disconnect();
    await expect(lost).rejects.toThrow(ApprovalRequestEndedError);
    expect(await answer(card)).toBe(false);
    expect(await answer({ ...card, requestId: 'unknown' })).toBe(false);
    expect(pendingApprovalRequests([window.webContents])).toEqual([]);
  });

  it('leaves nothing waiting when the turn is stopped before it opened', async () => {
    const sibling = ask();
    await flush();
    const { requestId } = cardIn(window);
    const gate = daemon.holdNextOpen();
    let cancelled = '';
    const decision = ask(
      {
        onRegistered: (id) => {
          cancelled = id;
        },
      },
      { chatId: 'chat-2' },
    );
    await gate.reached;
    expect(cancelApproval(cancelled, 'turn_cancelled')).toBe(true);
    await flush();
    gate.release();
    await expect(decision).rejects.toThrow('turn_cancelled');
    await flush();
    expect(await waitingInDaemon()).toEqual([requestId]);
    rejectAllApprovalsForSession(SESSION);
    await expect(sibling).rejects.toThrow(ApprovalRequestEndedError);
    await flush();

    daemon.calls.length = 0;
    const chosen = Promise.withResolvers<unknown>();
    route.selectApprovalPendingHost = (): Promise<unknown> => chosen.promise;
    const early = ask();
    await flush();
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);
    rejectAllApprovalsForSession(SESSION);
    chosen.resolve(await chooseDaemon());
    await expect(early).rejects.toThrow(ApprovalRequestEndedError);
    expect(hasPendingApprovalForSession(SESSION)).toBe(false);
    expect(daemon.calls).toEqual([]);
  });

  it('gives the agent exactly the answer the person gave', async () => {
    const target = { kind: 'file-write' as const, path: 'src/**' };
    const answers: ApprovalPromptDecision[] = [
      { ...DENY, message: 'r'.repeat(5000), stopTurn: true },
      { behavior: 'allow', scope: 'session', target },
    ];
    for (const decision of answers) {
      const asked = ask(
        {},
        {
          details: { kind: 'file-write', path: 'src/a.ts' },
          suggestedTarget: target,
        },
      );
      await flush();
      const card = cardIn(window);
      expect(card.suggestedTarget).toEqual(target);
      expect(await answer(card, at(window), decision)).toBe(true);
      expect(await asked).toEqual({ kind: 'decision', decision, by: 'client' });
    }
    const dismissed = ask();
    await flush();
    expect(await dismiss(cardIn(window))).toBe(true);
    expect(await dismissed).toEqual({
      kind: 'decision',
      decision: DENY,
      by: 'client',
    });
  });

  it('says a Deny and stop came too late once a Deny was given', async () => {
    const decision = ask();
    await flush();
    const card = cardIn(window);
    expect(await answer(card, at(window), DENY)).toBe(true);
    await decision;
    const stop = { ...DENY, stopTurn: true as const };
    expect(await answer(card, at(window), stop)).toBe(false);
    expect(await answer(card, at(window), DENY)).toBe(true);
  });

  it('still settles each of many at once', async () => {
    const count = 80;
    expect(count * 2).toBeGreaterThan(APPROVAL_DAEMON_ACTIVE_REQUESTS);
    const decisions = Array.from({ length: count }, () => ask());
    await flush();
    const cards = cardsIn(window);
    expect(new Set(cards.map(({ requestId }) => requestId)).size).toBe(count);
    expect(calls('core.approval.pending.events')).toHaveLength(1);
    const [first, second] = cards;
    if (!first || !second) throw new Error('missing cards');
    expect(await answer(first)).toBe(true);
    expect(await dismiss(second)).toBe(true);
    expect(await Promise.all(decisions.slice(0, 2))).toMatchObject([
      { decision: ALLOW },
      { decision: DENY },
    ]);
    rejectAllApprovalsForSession(SESSION);
    await Promise.all(
      decisions
        .slice(2)
        .map((decision) =>
          expect(decision).rejects.toThrow(ApprovalRequestEndedError),
        ),
    );
    await flush();
    expect(hasPendingApprovalForSession(SESSION)).toBe(false);
  });

  it('can be answered from a paired device only where its window is mirrored and while it stays paired', async () => {
    const advisor = fakeWindow(2);
    const decision = ask();
    void ask({ getWindow: () => advisor });
    void ask({}, { surface: 'non-chat' });
    await flush();
    const cards = cardsIn(window);
    const card = cards.find(({ surface }) => surface === undefined);
    const notChat = cards.find(({ surface }) => surface === 'non-chat');
    if (!card || !notChat) throw new Error('missing cards');
    const remote = mirrored(window);
    const mirroredIds = pendingApprovalRequests(remote.owners).map(
      ({ requestId }) => requestId,
    );
    expect(mirroredIds).toContain(card.requestId);
    expect(mirroredIds).not.toContain(cardIn(advisor).requestId);
    expect(await answer(cardIn(advisor), remote)).toBe(false);
    expect(await dismiss(notChat, remote)).toBe(false);
    expect(await dismiss(notChat)).toBe(true);

    let paired = true;
    const answered = calls('core.approval.pending.respond').length;
    advanceApprovalAuthorityRevision();
    const unpaired = answer(card, {
      ...remote,
      stillAuthorized: () => paired,
    });
    paired = false;
    expect(await unpaired).toBe(false);
    expect(calls('core.approval.pending.respond')).toHaveLength(answered);
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);
    const latest = cardsIn(window)
      .filter(({ requestId }) => requestId === card.requestId)
      .at(-1);
    expect(await answer(latest ?? card, remote)).toBe(true);
    expect(await decision).toMatchObject({ kind: 'decision', by: 'client' });
  });

  it('can be answered only at this computer when it is local only', async () => {
    const decision = ask({ localWindowOnly: true });
    await flush();
    expect(calls(OPEN)).toMatchObject([{ desktopOnly: true }]);
    const card = cardIn(window);
    const { id, owners } = mirrored(window);
    expect(await answer(card, { id, owners })).toBe(false);
    expect(pendingApprovalRequests(owners)).toEqual([]);
    expect(await answer(card)).toBe(true);
    expect(await decision).toMatchObject({ kind: 'decision', by: 'client' });
  });

  it('takes Always allow Bot changes only here, on a card that offers it, and keeps it here', async () => {
    const always = { ...ALLOW, botAlwaysAllow: true as const };
    void ask();
    const offered = ask({}, { offersBotAlwaysAllow: true });
    await flush();
    const [plain, offer] = cardsIn(window);
    if (!plain || !offer) throw new Error('missing cards');
    expect(offer.offersBotAlwaysAllow).toBe(true);
    expect(await answer(plain, at(window), always)).toBe(false);
    expect(await answer(offer, mirrored(window), always)).toBe(false);
    expect(await answer(offer, at(window), always)).toBe(true);
    expect(await offered).toMatchObject({ by: 'client', decision: always });
    expect(JSON.stringify(daemon.calls)).not.toContain('lwaysAllow');
    expect(
      [
        always,
        { ...DENY, botAlwaysAllow: true },
        {
          ...always,
          scope: 'global',
          target: { kind: 'tool', toolName: 'x' },
        },
      ].map((decision) => isApprovalPromptDecision(decision)),
    ).toEqual([true, false, false]);
  });

  it('takes a typed secret only from its own window, on the latest card', async () => {
    const consumed: string[] = [];
    const bindingId = '6f1d8f62-1c3e-4c8c-9a59-0b4d6b0f1a11';
    const decision = ask(
      {
        onRegistered: (id) => {
          registerApprovalSecretConsumer(id, (secret) => consumed.push(secret));
        },
      },
      { secretInput: { kind: 'secret-input', bindingId, label: 'API key' } },
    );
    await flush();
    const card = cardIn(window);
    const type = (
      by: Responder,
      { requestId, policyRevision } = card,
    ): Promise<boolean> =>
      resolveApprovalSecretInput(
        {
          ...IDENTITY,
          requestId,
          bindingId,
          secret: 'sk-test',
          policyRevision,
        },
        by,
      );
    expect(await type(at(fakeWindow(2)))).toBe(false);
    expect(await type(mirrored(window))).toBe(false);
    expect(await answer(card)).toBe(false);
    advanceApprovalAuthorityRevision();
    await flush();
    expect(await type(at(window))).toBe(false);
    expect(consumed).toEqual([]);
    expect(await type(at(window), cardIn(window))).toBe(true);
    expect(await decision).toMatchObject({ decision: { behavior: 'allow' } });
    expect(consumed).toEqual(['sk-test']);
  });

  it('is released by a wider access mode only when no newer rule was saved', async () => {
    const decision = ask();
    await flush();
    const { requestId } = cardIn(window);
    const decidedUnder = getApprovalAuthorityRevision();
    advanceApprovalAuthorityRevision();
    const release = (revision: number): Promise<boolean> =>
      resolveApprovalFromMain(requestId, SESSION, ALLOW, revision);
    expect(await release(decidedUnder)).toBe(false);
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);
    expect(await release(getApprovalAuthorityRevision())).toBe(true);
    expect(await decision).toEqual({
      kind: 'decision',
      decision: ALLOW,
      by: 'host',
    });
  });

  it('settles where it opened when the background service takes over', async () => {
    const { getInProcessApprovalPendingHost } = jest.requireActual<{
      getInProcessApprovalPendingHost: () => unknown;
    }>('../in-process-approval-host');
    route.selectApprovalPendingHost = (): Promise<unknown> =>
      Promise.resolve(getInProcessApprovalPendingHost());
    const before = ask();
    await flush();
    const card = cardIn(window);
    expect(daemon.calls).toEqual([]);
    route.selectApprovalPendingHost = chooseDaemon;
    const after = ask();
    await flush();
    expect(calls(OPEN)).toHaveLength(1);
    expect(await answer(card)).toBe(true);
    expect(await before).toMatchObject({ kind: 'decision', by: 'client' });
    expect(JSON.stringify(daemon.calls)).not.toContain(card.requestId);
    expect(hasPendingApprovalForSession(SESSION)).toBe(true);
    rejectAllApprovalsForSession(SESSION);
    await expect(after).rejects.toThrow(ApprovalRequestEndedError);
    expect(calls('core.approval.pending.cancel').length).toBeGreaterThan(0);
  });
});

describe('where approvals wait', () => {
  const mockGet = jest.fn<Promise<unknown>, [{ clientInstanceId: string }]>();
  let mockSpawned = false;
  let latched = false;
  let os: ReturnType<typeof PlatformModule.hostPlatformOperatingSystem>;
  let route: typeof RouteModule;
  const spies: jest.SpyInstance[] = [];
  const ids = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
  const request = {
    requestId: 'r1',
    presentation: {
      ...ids,
      provider: 'claude',
      title: 'Run ls',
      details: { kind: 'tool' as const, toolName: 'Bash' },
    },
    sessionKey: 's1',
    timeoutMs: null,
  };
  const denied = {
    requestId: 'r1',
    ...ids,
    decision: { behavior: 'deny' as const, scope: 'once' as const },
    policyRevision: 0,
    _meta: { idempotencyKey: 'k1' },
  };

  beforeAll(async () => {
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonConnections: (): { get: typeof mockGet } => ({
        get: mockGet,
      }),
      getElectronDaemonFilesContext: (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> =>
        Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' }),
      peekElectronDaemonHost: (): { owner: { hasSpawned: () => boolean } } => ({
        owner: { hasSpawned: (): boolean => mockSpawned },
      }),
    }));
    await jest.isolateModulesAsync(async () => {
      const health: typeof HealthModule =
        await import('../../canopy-runtime/electron-daemon-health');
      const platform: typeof PlatformModule =
        await import('@canopy/core-platform');
      route = jest.requireActual<typeof RouteModule>(
        '../../canopy-runtime/daemon-approval-pending-route',
      );
      spies.push(
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue(
          standIn<ReturnType<typeof health.getElectronDaemonHealth>>({
            setConsumerEnabled: () => undefined,
            isLatched: () => latched,
          }),
        ),
        jest
          .spyOn(platform, 'hostPlatformOperatingSystem')
          .mockImplementation(() => os),
      );
    });
  });
  beforeEach(() => {
    mockGet.mockReset();
    mockSpawned = false;
    latched = false;
    os = 'darwin';
  });
  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
    jest.dontMock('../../canopy-runtime/electron-daemon-access');
  });

  function connections(broker = true): {
    closed: () => boolean[];
    instruction: jest.Mock;
  } {
    const sessions: { closed: boolean }[] = [];
    const live = new Map<string, unknown>();
    const instruction = jest.fn(() => Promise.resolve({ state: 'expired' }));
    mockGet.mockImplementation(({ clientInstanceId: lane }) => {
      const cached = live.get(lane);
      if (cached !== undefined) return Promise.resolve(cached);
      const trusted = mockSpawned;
      const record = { closed: false };
      sessions.push(record);
      const session = {
        client: {
          instruction,
          signal: new AbortController().signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              trusted &&
              broker &&
              name.startsWith('core.approval.pending.') &&
              (kind === 'streams') ===
                (name === 'core.approval.pending.events'),
          },
        },
        close: (): Promise<void> => {
          record.closed = true;
          if (live.get(lane) === session) live.delete(lane);
          return Promise.resolve();
        },
      };
      live.set(lane, session);
      return Promise.resolve(session);
    });
    return { closed: () => sessions.map(({ closed }) => closed), instruction };
  }
  const chosen = async (): Promise<string> =>
    (await route.selectApprovalPendingHost()).kind;

  it('is the background service this app started, on every platform, once it has', async () => {
    for (os of ['darwin', 'linux', 'win32'] as const) {
      mockSpawned = false;
      const pool = connections();
      if (os === 'win32') {
        expect(await chosen()).toBe('in-process');
        expect(pool.closed()).toEqual([false, false]);
      }
      const attached = pool.closed().map(() => true);
      mockSpawned = true;
      for (let again = 0; again < 2; again += 1)
        expect(await route.selectApprovalPendingHost()).toBe(
          route.DAEMON_APPROVAL_PENDING_HOST,
        );
      expect(pool.closed()).toEqual([...attached, false, false]);
      expect(pool.instruction).not.toHaveBeenCalled();
    }
  });

  it('is this app when the service failed, cannot be reached or does not offer approvals', async () => {
    mockSpawned = true;
    latched = true;
    expect(await chosen()).toBe('in-process');
    expect(mockGet).not.toHaveBeenCalled();
    latched = false;
    mockGet.mockRejectedValue(new Error('unreachable'));
    expect(await chosen()).toBe('in-process');
    const pool = connections(false);
    for (let again = 0; again < 3; again += 1)
      expect(await chosen()).toBe('in-process');
    expect(pool.closed()).toEqual([true, true, false, false]);
    expect(pool.instruction).not.toHaveBeenCalled();
  });

  it('receives open, rule changes, cancel and answers in order on one connection, and who may see a card if it reads that', async () => {
    const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
      () => Promise.resolve({ state: 'open' }),
    );
    const connect = (revisions: [string, number][]): void => {
      mockGet.mockResolvedValue({
        client: {
          instruction,
          openStream: () =>
            Promise.resolve({
              onFrame: () => (): undefined => undefined,
              close: () => undefined,
            }),
          signal: new AbortController().signal,
          manifest: { schemaRevisions: new Map(revisions) },
        },
      });
    };
    connect([]);
    const { signal } = new AbortController();
    await route.openApprovalInDaemon({ ...request, desktopOnly: true, signal });
    expect(instruction.mock.calls).toEqual([[OPEN, request, { signal }]]);
    expect(openParams.safeParse(request).success).toBe(true);
    await route.reviseApprovalPolicyInDaemon({
      verdicts: [{ requestId: 'r1', result: 'deny' }],
      authorityRevision: 1,
    });
    await route.cancelApprovalInDaemon('r1', 'turn_cancelled');
    await route.respondApprovalInDaemon(denied);
    const unsubscribe = await route.subscribeApprovalEventsFromDaemon({
      ...ids,
      chatId: null,
      onEvent: () => undefined,
    });
    unsubscribe();
    expect(
      mockGet.mock.calls.map(([caller]) => caller.clientInstanceId),
    ).toEqual([
      ...Array.from({ length: 4 }, () => 'electron-main:approval-host'),
      'electron-main:approval-events',
    ]);
    connect([[OPEN, 2]]);
    await route.openApprovalInDaemon({ ...request, desktopOnly: true });
    expect(instruction.mock.lastCall?.[1]).toEqual({
      ...request,
      desktopOnly: true,
    });
  });

  it('lists every open request only from a service that can, saying when a paired device asks', async () => {
    const every = { projectId: null, worktreeId: null, chatId: null };
    for (const [revisions, forPairedDevice, listed, asked] of [
      [[], true, null, []],
      [[['core.approval.pending.list', 2]], false, [], [every]],
      [
        [['core.approval.pending.list', 2]],
        true,
        [],
        [{ ...every, forPairedDevice: true }],
      ],
    ] as const) {
      const query = jest.fn<Promise<unknown>, [string, unknown]>(() =>
        Promise.resolve({ pending: [] }),
      );
      mockGet.mockResolvedValue({
        client: {
          query,
          signal: new AbortController().signal,
          manifest: { schemaRevisions: new Map(revisions) },
        },
      });
      expect(
        await route.listEveryApprovalPendingInDaemon({ forPairedDevice }),
      ).toEqual(listed);
      expect(query.mock.calls.map(([, params]) => params)).toEqual(asked);
    }
  });

  it.each([true, false])(
    'names the file of a secret only to a service that reads it (%s)',
    async (reads) => {
      const older = {
        kind: 'agent-secret-use' as const,
        tool: 'WriteSecretsFile' as const,
        secretNames: ['API_KEY'],
      };
      const details = { ...older, displayPath: '.env.local' };
      const sent: unknown[] = [];
      const replies =
        (reply: object) =>
        (_operation: string, params: unknown): Promise<object> => {
          sent.push(params);
          return Promise.resolve(reply);
        };
      mockGet.mockResolvedValue({
        client: {
          instruction: replies({ state: 'expired' }),
          query: replies({ pending: [] }),
          openStream: replies({
            onFrame: () => (): undefined => undefined,
            close: () => undefined,
          }),
          signal: new AbortController().signal,
          manifest: {
            schemaRevisions: new Map([
              [OPEN, reads ? 3 : 2],
              ['core.approval.pending.list', reads ? 3 : 2],
              ['core.approval.pending.events', reads ? 2 : 1],
            ]),
          },
        },
      });
      await route.openApprovalInDaemon({
        ...request,
        presentation: { ...request.presentation, details },
      });
      await route.listApprovalsPendingInDaemon(ids);
      await route.listEveryApprovalPendingInDaemon({ forPairedDevice: false });
      const unsubscribe = await route.subscribeApprovalEventsFromDaemon({
        ...ids,
        onEvent: () => undefined,
      });
      unsubscribe();
      const [opened, ...asked] = sent;
      expect(opened).toHaveProperty(
        'presentation.details',
        reads ? details : older,
      );
      expect(asked).toHaveLength(3);
      for (const params of asked)
        if (reads) expect(params).toHaveProperty('secretPlaces', true);
        else expect(params).not.toHaveProperty('secretPlaces');
    },
  );

  it('gets no answer from someone who lost the right to give it meanwhile', async () => {
    const pool = connections();
    let eligible = true;
    const answer = route.respondApprovalInDaemon(
      { ...denied, decision: { behavior: 'allow', scope: 'once' } },
      () => eligible,
    );
    eligible = false;
    await expect(answer).rejects.toBeInstanceOf(
      route.ApprovalResponderIneligibleError,
    );
    expect(pool.instruction).not.toHaveBeenCalled();
  });
});

let nextWindowId = 100;
const harness = {
  daemon: sharedApprovalDaemon(),
  fakeWindow: (): FakeWindow => fakeWindow((nextWindowId += 1)),
  requestsTo: cardsIn,
  responder: at,
  flush,
  setClientWindow: (window: FakeWindow | null): void =>
    setDesktopChatWaitPresence(
      window && { getMainWindow: (): FakeWindow => window },
    ),
  attention: mockAttention,
};
describeDaemonRequestCards({
  ...harness,
  sent,
  windowCreated: () => {
    mockAppEvents.emit('browser-window-created');
  },
});
describeDaemonTurnRequests(harness);
registerApprovalReceiptSaveSuite();
registerWindowFilePathSuite();
