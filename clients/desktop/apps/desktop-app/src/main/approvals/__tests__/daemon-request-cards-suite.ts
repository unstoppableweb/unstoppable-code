import type {
  ApprovalPromptDecision,
  ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import type {
  CoreApprovalPendingOpenResult,
  CoreApprovalPendingPresentation,
} from '@canopy/protocol/canopy-core';
import type { InMemoryApprovalDaemon } from '../../__tests__/helpers/in-memory-approval-daemon';
import {
  noteDaemonChatChange,
  noteDaemonChatConnected,
  setDaemonChatActivityListener,
} from '../../canopy-runtime/daemon-chat-activity';
import { createChatEventsRoute } from '../../canopy-runtime/daemon-chat-events-route';
import { getWindowOfChat, setBotWindowResolver } from '../../lib/chat-window';
import { setMainWindowResolver } from '../../lib/main-window-focus';
import { setOutboundMessageGate } from '../../lib/web-contents-send';
import type { SendableBrowserWindow } from '../../lib/window-send';
import {
  createMainWindowPushSource,
  openMainWebContents,
} from '../../remote-control/host/main-window-pushes';
import {
  createDaemonRequestCards,
  type DaemonRequestCards,
} from '../daemon-request-cards';
import { listOpenApprovals } from '../open-approvals';
import {
  hasPendingApprovalForChat,
  pendingApprovalRequests,
  rejectAllApprovalsForSession,
  resetPendingApprovalsForTests,
  resolveApproval,
} from '../pending-approvals';
import { requestApprovalDecision } from '../prompt-bridge';

interface TestWindow extends SendableBrowserWindow {
  destroy(): void;
}

interface Harness<Window extends TestWindow> {
  readonly daemon: InMemoryApprovalDaemon;
  readonly fakeWindow: () => Window;
  readonly sent: (window: Window, channel: string) => unknown[];
  readonly requestsTo: (window: Window) => ApprovalRequestEvent[];
  readonly responder: (window: Window) => { id: string; owners: object[] };
  readonly flush: () => Promise<void>;
  readonly windowCreated: () => void;
  readonly setClientWindow: (window: Window | null) => void;
  readonly attention: { readonly mark: jest.Mock; readonly clear: jest.Mock };
}

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const CHAT = { ...SCOPE, chatId: 'chat-1' };
const ALLOW: ApprovalPromptDecision = { behavior: 'allow', scope: 'once' };
const DENY: ApprovalPromptDecision = { behavior: 'deny', scope: 'once' };
const RULE_SCOPES = ['session', 'project', 'global'] as const;
const RULE_TARGET = {
  kind: 'mcp',
  server: 'tracker',
  tool: 'create_issue',
} as const;
const HELD_MS = 60_000;

const CARD: CoreApprovalPendingPresentation = {
  ...CHAT,
  surface: 'chat',
  provider: 'claude',
  title: 'Create an issue',
  details: { kind: 'mcp', server: 'tracker', tool: 'create_issue' },
  suggestedTarget: { kind: 'mcp', server: 'tracker', tool: 'create_issue' },
  toolUseId: 'tool-1',
};

const attachSettles = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 150));

export function describeDaemonRequestCards<Window extends TestWindow>(
  harness: Harness<Window>,
): void {
  const { daemon, flush, requestsTo, responder, sent } = harness;

  describe('approval requests the daemon opened itself (CAN-10760)', () => {
    let window: Window | null;
    let cards: DaemonRequestCards;
    let settlements: Map<string, CoreApprovalPendingOpenResult>;

    const currentWindow = (): Window => {
      if (!window) throw new Error('no window');
      return window;
    };

    function hold(
      requestId: string,
      options: {
        signal?: AbortSignal;
        chat?: typeof CHAT;
        card?: Partial<CoreApprovalPendingPresentation>;
      } = {},
    ): void {
      void daemon
        .openFromTurn({
          requestId,
          presentation: { ...CARD, ...options.chat, ...options.card },
          timeoutMs: HELD_MS,
          ...(options.signal && { signal: options.signal }),
        })
        .then((settlement) => settlements.set(requestId, settlement));
    }

    function paired(
      target: Window,
      stillAuthorized: () => boolean = () => true,
    ): {
      id: string;
      owners: object[];
      remote: true;
      stillAuthorized: () => boolean;
    } {
      return {
        id: 'webcontents:bridge',
        owners: [{}, ...responder(target).owners],
        remote: true,
        stillAuthorized,
      };
    }

    const respondsSent = (): number =>
      daemon.calls.filter(({ op }) => op === 'core.approval.pending.respond')
        .length;

    function mirror(getMainWebContents: () => object | null): {
      readonly pushed: (channel: string) => unknown[];
      readonly channels: () => string[];
      readonly stop: () => void;
    } {
      const mirrored = jest.fn<void, [string, ReadonlyArray<unknown>]>();
      const stop = createMainWindowPushSource(getMainWebContents).subscribe(
        mirrored,
        { terminalOutput: false },
      );
      return {
        pushed: (channel) =>
          mirrored.mock.calls
            .filter(([name]) => name === channel)
            .map(([, args]): unknown => args[0]),
        channels: () => mirrored.mock.calls.map(([channel]) => channel),
        stop,
      };
    }

    async function until(condition: () => boolean): Promise<void> {
      const deadline = Date.now() + 3_000;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error('condition never held');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    beforeEach(() => {
      window = harness.fakeWindow();
      harness.setClientWindow(window);
      harness.attention.mark.mockClear();
      harness.attention.clear.mockClear();
      settlements = new Map();
      cards = createDaemonRequestCards({
        getWindow: () => window,
        listScopes: () => Promise.resolve([SCOPE]),
        retryMinMs: 10,
      });
      setDaemonChatActivityListener(cards);
    });

    afterEach(async () => {
      setDaemonChatActivityListener(null);
      cards.dispose();
      resetPendingApprovalsForTests();
      harness.setClientWindow(null);
      daemon.disconnect();
      daemon.setListsEveryScope(true);
      daemon.calls.length = 0;
      await flush();
    });

    it("main's chat events from the daemon report the connection and each changed worktree to the cards", async () => {
      const connected = jest.fn();
      const changed = jest.fn();
      setDaemonChatActivityListener({ connected, changed });
      connected.mockClear();
      await createChatEventsRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        queueRefresh: { read: () => Promise.resolve(null), send: jest.fn() },
        retryBanner: jest.fn(),
        daemon: {
          open: (_params, { onFrame }, attempt) => {
            attempt.markReached();
            onFrame({
              kind: 'item',
              cursor: { daemonEpoch: 'epoch', sequence: 1 },
              item: {
                schemaVersion: 1,
                eventId: 'event-1',
                occurredAt: '2026-12-21T00:00:00.000Z',
                ...SCOPE,
                baseRevision: 1,
                revision: 2,
                changes: [{ type: 'tab.removed', tabId: 'tab-1' }],
              },
            });
            return Promise.resolve({ close: () => undefined });
          },
        },
      }).open(
        { scope: 'all' },
        {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main-chat-push',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.chat.read'],
          },
          requestId: 'push',
          metadata: {},
          signal: new AbortController().signal,
        },
        {
          emit: () => null,
          emitAt: (cursor) => cursor,
          end: () => undefined,
          endAt: () => undefined,
        },
        () => undefined,
      );
      expect(connected).toHaveBeenCalledTimes(1);
      expect(changed.mock.calls).toEqual([[SCOPE]]);
    });

    it('a lost connection takes the card down without an answer, and a reconnect shows it again', async () => {
      hold('held-1');
      noteDaemonChatConnected();
      await flush();
      const target = currentWindow();
      expect(requestsTo(target)).toHaveLength(1);

      daemon.dropConnection();
      expect(sent(target, 'approval:cancelled')).toEqual([
        { requestId: 'held-1' },
      ]);
      expect(settlements.size).toBe(0);

      await until(() => requestsTo(target).length === 2);
      expect(settlements.size).toBe(0);
      expect(harness.attention.mark).toHaveBeenCalledTimes(1);
      expect(harness.attention.clear).not.toHaveBeenCalled();
      expect(daemon.calls.map(({ op }) => op)).not.toEqual(
        expect.arrayContaining(['core.approval.pending.dismiss']),
      );
      await attachSettles();
      await expect(
        resolveApproval('held-1', ALLOW, responder(target), CHAT, 0),
      ).resolves.toBe(true);
      await flush();
      expect(settlements.get('held-1')).toMatchObject({ state: 'allowed' });
    });

    it('a card the outbound gate held back takes no Allow until it was shown', async () => {
      const target = currentWindow();
      const openGate = setOutboundMessageGate(() => true);
      hold('held-1');
      noteDaemonChatConnected();
      await flush();
      await attachSettles();
      expect(requestsTo(target)).toEqual([]);
      openGate();
      const allow = (): Promise<boolean> =>
        resolveApproval('held-1', ALLOW, responder(target), CHAT, 0);
      await expect(allow()).resolves.toBe(false);
      expect(requestsTo(target)).toHaveLength(1);
      await expect(allow()).resolves.toBe(true);
    });

    describe('CAN-9905: a Bot chat, which has a page of its own', () => {
      const BOT = { ...CHAT, projectId: 'app-advisor' };
      let botPage: Window | null;
      const answer = (from: Window): Promise<boolean> =>
        resolveApproval('held-1', ALLOW, responder(from), BOT, 0);

      beforeEach(() => {
        botPage = harness.fakeWindow();
        setMainWindowResolver(() => window as never);
        setBotWindowResolver(() => botPage as never);
        cards.dispose();
        cards = createDaemonRequestCards({
          getWindow: () => window,
          getWindowOfChat,
          listScopes: () => Promise.resolve([SCOPE]),
          retryMinMs: 10,
        });
        setDaemonChatActivityListener(cards);
      });
      afterEach(() => {
        setMainWindowResolver(() => null);
        setBotWindowResolver(() => null);
      });

      it('shows the card there and takes its answer from there only', async () => {
        if (!botPage) throw new Error('no page');
        hold('held-1', { chat: BOT });
        noteDaemonChatConnected();
        await flush();
        expect(requestsTo(botPage).map((card) => card.requestId)).toEqual([
          'held-1',
        ]);
        expect(requestsTo(currentWindow())).toEqual([]);
        await attachSettles();
        await expect(answer(currentWindow())).resolves.toBe(false);
        await expect(answer(botPage)).resolves.toBe(true);
        await flush();
        expect(settlements.get('held-1')).toMatchObject({ state: 'allowed' });
        expect(sent(botPage, 'approval:cancelled')).toEqual([
          { requestId: 'held-1' },
        ]);
        expect(sent(currentWindow(), 'approval:cancelled')).toEqual([]);
      });

      it('shows it in the main window while that page is closed, and lists it for the page once it opens', async () => {
        const page = botPage;
        if (!page) throw new Error('no page');
        botPage = null;
        hold('held-1', { chat: BOT });
        noteDaemonChatConnected();
        await flush();
        expect(requestsTo(currentWindow())).toHaveLength(1);
        await attachSettles();
        botPage = page;
        await expect(
          listOpenApprovals({
            cards,
            owners: () => responder(page).owners,
            forPairedDevice: false,
          }),
        ).resolves.toMatchObject([{ requestId: 'held-1' }]);
        await expect(answer(page)).resolves.toBe(true);
        await flush();
        for (const shown of [page, currentWindow()])
          expect(sent(shown, 'approval:cancelled')).toEqual([
            { requestId: 'held-1' },
          ]);
      });

      it("keeps a project chat's card in the main window", async () => {
        if (!botPage) throw new Error('no page');
        hold('held-1');
        noteDaemonChatConnected();
        await flush();
        expect(requestsTo(currentWindow())).toHaveLength(1);
        expect(requestsTo(botPage)).toEqual([]);
      });
    });

    it('removes the card when the turn stops and the daemon withdraws the request', async () => {
      const turn = new AbortController();
      hold('held-1', { signal: turn.signal });
      noteDaemonChatConnected();
      await flush();
      const target = currentWindow();
      expect(requestsTo(target)).toHaveLength(1);

      turn.abort();
      await flush();
      expect(settlements.get('held-1')).toMatchObject({ state: 'cancelled' });
      expect(sent(target, 'approval:cancelled')).toEqual([
        { requestId: 'held-1' },
      ]);
      expect(pendingApprovalRequests(responder(target).owners)).toEqual([]);
      expect(harness.attention.clear).toHaveBeenCalledTimes(1);
      await expect(
        resolveApproval('held-1', ALLOW, responder(target), CHAT, 0),
      ).resolves.toBe(false);
    });

    it("sends the window's answer to the daemon, and refuses another chat, an unpaired sender or a rule nobody offered", async () => {
      hold('held-1');
      noteDaemonChatConnected();
      await flush();
      await attachSettles();
      const target = currentWindow();
      const answer = (
        decision: ApprovalPromptDecision,
        chat: typeof CHAT = CHAT,
        from: { id: string; owners: object[]; remote?: boolean } = responder(
          target,
        ),
      ): Promise<boolean> => resolveApproval('held-1', decision, from, chat, 0);

      await expect(answer(ALLOW, { ...CHAT, chatId: 'other' })).resolves.toBe(
        false,
      );
      await expect(
        answer(ALLOW, CHAT, { id: 'bridge', owners: [{}], remote: true }),
      ).resolves.toBe(false);
      for (const scope of RULE_SCOPES)
        for (const other of [
          { ...RULE_TARGET, tool: 'delete_issue' },
          undefined,
        ])
          await expect(
            answer({
              behavior: 'allow',
              scope,
              ...(other && { target: other }),
            }),
          ).resolves.toBe(false);
      expect(settlements.size).toBe(0);
      expect(respondsSent()).toBe(0);

      await expect(
        answer({ behavior: 'deny', scope: 'once', message: 'Not this one.' }),
      ).resolves.toBe(true);
      await flush();
      expect(settlements.get('held-1')).toMatchObject({
        state: 'denied',
        by: 'client',
        decision: { behavior: 'deny', message: 'Not this one.' },
      });
      expect(sent(target, 'approval:cancelled')).toEqual([
        { requestId: 'held-1' },
      ]);
    });

    it('CAN-9907: a card for secrets names the file, or the folder a command runs in', async () => {
      const secretNames = ['API_KEY'];
      hold('held-1', {
        card: {
          suggestedTarget: undefined,
          details: {
            kind: 'agent-secret-use',
            tool: 'WriteSecretsFile',
            displayPath: 'config/.env.local',
            secretNames,
          },
        },
      });
      hold('held-2', {
        card: {
          suggestedTarget: undefined,
          details: {
            kind: 'agent-secret-use',
            tool: 'RunWithSecrets',
            command: 'deploy',
            displayFolder: 'packages/\u202eipa',
            secretNames,
          },
        },
      });
      noteDaemonChatConnected();
      await flush();
      expect(requestsTo(currentWindow()).map(({ details }) => details)).toEqual(
        [
          {
            kind: 'agent-secret-use',
            tool: 'WriteSecretsFile',
            path: 'config/.env.local',
            secretNames,
          },
          {
            kind: 'agent-secret-use',
            tool: 'RunWithSecrets',
            command: 'deploy',
            cwd: 'packages/\\u202eipa',
            secretNames,
          },
        ],
      );
    });

    it('CAN-11243: a card shows the words the daemon sends with it, such as who started the turn', async () => {
      const description =
        'A paired browser started this turn. Claude wants to give a secret to this command';
      hold('held-1', { card: { description } });
      noteDaemonChatConnected();
      await flush();
      expect(requestsTo(currentWindow())).toMatchObject([{ description }]);
    });

    describe('a rule the daemon offers (CAN-9907)', () => {
      const FILE_RULE = {
        kind: 'file-write',
        rootId: SCOPE.worktreeId,
        relativePattern: 'src/a.ts',
      } as const;

      it.each(
        [
          [RULE_TARGET, RULE_TARGET],
          [FILE_RULE, { kind: 'file-write', path: 'src/a.ts' }],
        ].flatMap(([offered, shown]) =>
          RULE_SCOPES.map((scope) => [scope, offered, shown] as const),
        ) as [
          (typeof RULE_SCOPES)[number],
          NonNullable<CoreApprovalPendingPresentation['suggestedTarget']>,
          NonNullable<ApprovalPromptDecision['target']>,
        ][],
      )(
        'is on the card, and a %s answer brings the daemon exactly %j back',
        async (scope, offered, shown) => {
          hold('held-1', { card: { suggestedTarget: offered } });
          noteDaemonChatConnected();
          await flush();
          await attachSettles();
          const target = currentWindow();
          expect(requestsTo(target)).toMatchObject([
            { suggestedTarget: shown },
          ]);
          await expect(
            resolveApproval(
              'held-1',
              { behavior: 'allow', scope, target: shown },
              responder(target),
              CHAT,
              0,
            ),
          ).resolves.toBe(true);
          await flush();
          expect(settlements.get('held-1')).toMatchObject({
            state: 'allowed',
            decision: { behavior: 'allow', scope, target: offered },
          });
        },
      );

      it('is not on a card the daemon sent without one, which takes a once answer only', async () => {
        hold('held-1', {
          card: {
            suggestedTarget: undefined,
            details: {
              kind: 'tool',
              toolName: 'Read',
              displayPath: '/outside/notes.md',
            },
          },
        });
        noteDaemonChatConnected();
        await flush();
        await attachSettles();
        const target = currentWindow();
        const [card] = requestsTo(target);
        expect(card).not.toHaveProperty('suggestedTarget');
        expect(card?.details).toMatchObject({ path: '/outside/notes.md' });
        const answer = (decision: ApprovalPromptDecision): Promise<boolean> =>
          resolveApproval('held-1', decision, responder(target), CHAT, 0);
        for (const scope of RULE_SCOPES)
          await expect(
            answer({
              behavior: 'allow',
              scope,
              target: { kind: 'tool', toolName: 'Read' },
            }),
          ).resolves.toBe(false);
        await expect(answer(ALLOW)).resolves.toBe(true);
      });
    });

    describe('from a paired desktop (CAN-10760 row 269)', () => {
      it.each([
        ['allow once', ALLOW, { state: 'allowed', by: 'client' }],
        [
          'deny once',
          { ...DENY, message: 'Not from here.' },
          {
            state: 'denied',
            by: 'client',
            decision: { behavior: 'deny', message: 'Not from here.' },
          },
        ],
      ] as const)(
        'lists the open request when it connects, and its %s reaches the daemon',
        async (_name, decision, settlement) => {
          hold('held-1');
          noteDaemonChatConnected();
          await flush();
          await attachSettles();
          const target = currentWindow();
          const desktop = paired(target);

          const [card] = requestsTo(target);
          expect(pendingApprovalRequests(desktop.owners)).toEqual([card]);

          await expect(
            resolveApproval('held-1', decision, desktop, CHAT, 0),
          ).resolves.toBe(true);
          await flush();
          expect(settlements.get('held-1')).toMatchObject(settlement);
          expect(sent(target, 'approval:cancelled')).toEqual([
            { requestId: 'held-1' },
          ]);
          expect(pendingApprovalRequests(desktop.owners)).toEqual([]);
        },
      );

      it('refuses a session, project or global answer: the card is this one call only', async () => {
        hold('held-1');
        noteDaemonChatConnected();
        await flush();
        await attachSettles();
        const desktop = paired(currentWindow());
        for (const scope of RULE_SCOPES)
          for (const behavior of ['allow', 'deny'] as const)
            for (const target of [RULE_TARGET, undefined])
              await expect(
                resolveApproval(
                  'held-1',
                  { behavior, scope, ...(target && { target }) },
                  desktop,
                  CHAT,
                  0,
                ),
              ).resolves.toBe(false);
        await expect(
          resolveApproval(
            'held-1',
            { ...ALLOW, botAlwaysAllow: true },
            desktop,
            CHAT,
            0,
          ),
        ).resolves.toBe(false);
        expect(respondsSent()).toBe(0);
        expect(settlements.size).toBe(0);
        expect(pendingApprovalRequests(desktop.owners)).toHaveLength(1);
      });

      it('refuses an unpaired desktop, and one unpaired before its answer goes out', async () => {
        hold('held-1');
        noteDaemonChatConnected();
        await flush();
        await attachSettles();
        const target = currentWindow();

        const unpaired = {
          id: 'webcontents:bridge',
          owners: [{}],
          remote: true,
        };
        expect(pendingApprovalRequests(unpaired.owners)).toEqual([]);
        for (const decision of [ALLOW, DENY])
          await expect(
            resolveApproval('held-1', decision, unpaired, CHAT, 0),
          ).resolves.toBe(false);

        for (const decision of [ALLOW, DENY])
          await expect(
            resolveApproval(
              'held-1',
              decision,
              paired(target, () => false),
              CHAT,
              0,
            ),
          ).resolves.toBe(false);

        for (const decision of [ALLOW, DENY]) {
          let pairingHolds = true;
          const answer = resolveApproval(
            'held-1',
            decision,
            paired(target, () => pairingHolds),
            CHAT,
            0,
          );
          pairingHolds = false;
          await expect(answer).resolves.toBe(false);
        }
        expect(respondsSent()).toBe(0);
        expect(settlements.size).toBe(0);

        await expect(
          resolveApproval('held-1', DENY, paired(target), CHAT, 0),
        ).resolves.toBe(true);
        await flush();
        expect(settlements.get('held-1')).toMatchObject({ state: 'denied' });
      });

      it('settles once when both computers answer, and takes no later answer', async () => {
        const target = currentWindow();
        const desktop = paired(target);
        noteDaemonChatConnected();
        noteDaemonChatChange(SCOPE);
        await flush();
        const here = responder(target);
        for (const [requestId, first, second] of [
          ['held-1', here, desktop],
          ['held-2', desktop, here],
        ] as const) {
          hold(requestId);
          await flush();
          await attachSettles();
          await expect(
            Promise.all([
              resolveApproval(requestId, DENY, first, CHAT, 0),
              resolveApproval(requestId, ALLOW, second, CHAT, 0),
            ]),
          ).resolves.toEqual([true, false]);
          await flush();
          expect(settlements.get(requestId)).toMatchObject({ state: 'denied' });
          await expect(
            resolveApproval(requestId, ALLOW, second, CHAT, 0),
          ).resolves.toBe(false);
        }
      });

      it('refuses an allow of a card from before a policy change, and shows the new card', async () => {
        const target = currentWindow();
        const { pushed, stop } = mirror(() => target.webContents);
        try {
          hold('held-1');
          noteDaemonChatConnected();
          await flush();
          await attachSettles();
          await daemon.revisePolicy();
          await flush();
          expect(pushed('approval:request')).toMatchObject([
            { requestId: 'held-1', policyRevision: 0 },
            { requestId: 'held-1', policyRevision: 1 },
          ]);
          const allowAt = (revision: number | undefined): Promise<boolean> =>
            resolveApproval('held-1', ALLOW, paired(target), CHAT, revision);
          await expect(allowAt(0)).resolves.toBe(false);
          await expect(allowAt(undefined)).resolves.toBe(false);
          expect(settlements.size).toBe(0);
          await expect(allowAt(1)).resolves.toBe(true);
          await flush();
          expect(settlements.get('held-1')).toMatchObject({ state: 'allowed' });
        } finally {
          stop();
        }
      });
    });

    it('a daemon restart takes the card down for good, and the next request shows', async () => {
      hold('held-1');
      noteDaemonChatConnected();
      await flush();
      const target = currentWindow();
      expect(requestsTo(target)).toHaveLength(1);

      daemon.disconnect();
      expect(sent(target, 'approval:cancelled')).toEqual([
        { requestId: 'held-1' },
      ]);
      expect(pendingApprovalRequests(responder(target).owners)).toEqual([]);
      const streams = (): number =>
        daemon.calls.filter(({ op }) => op === 'core.approval.pending.events')
          .length;
      await until(() => streams() === 2);
      await attachSettles();
      expect(harness.attention.clear).toHaveBeenCalledTimes(1);
      expect(requestsTo(target)).toHaveLength(1);
      await expect(
        resolveApproval('held-1', ALLOW, responder(target), CHAT, 0),
      ).resolves.toBe(false);

      hold('held-2');
      await flush();
      expect(requestsTo(target).map((card) => card.requestId)).toEqual([
        'held-1',
        'held-2',
      ]);
    });

    it('sends the card and its removal to paired desktops too, as main sends its own', async () => {
      const target = currentWindow();
      const { channels, pushed, stop } = mirror(() => target.webContents);
      try {
        const turn = new AbortController();
        hold('held-1', { signal: turn.signal });
        noteDaemonChatConnected();
        await flush();
        turn.abort();
        await flush();
        expect(requestsTo(target)).toHaveLength(1);
        expect(sent(target, 'approval:cancelled')).toHaveLength(1);
        expect(pushed('approval:request')).toEqual(requestsTo(target));
        expect(pushed('approval:cancelled')).toEqual([{ requestId: 'held-1' }]);
        expect(channels()).toEqual(['approval:request', 'approval:cancelled']);

        const own = requestApprovalDecision({
          sessionKey: 'session-1',
          event: {
            ...CHAT,
            provider: 'claude',
            title: 'Run ls',
            details: { kind: 'tool', toolName: 'Bash' },
          },
          getWindow: () => target,
          revalidate: () => Promise.resolve('prompt'),
        });
        await flush();
        rejectAllApprovalsForSession('session-1');
        await expect(own).rejects.toThrow();
        await flush();
        expect(channels()).toEqual([
          'approval:request',
          'approval:cancelled',
          'approval:request',
          'approval:cancelled',
        ]);
      } finally {
        stop();
      }
    });

    it("sends nothing to a remote controller's bridge, nor through it to paired desktops", async () => {
      cards.dispose();
      cards = createDaemonRequestCards({
        getWindow: () => window,
        listScopes: () => Promise.resolve([SCOPE]),
        retryMinMs: 10,
        isBridge: () => true,
      });
      setDaemonChatActivityListener(cards);
      const { channels, stop } = mirror(() => currentWindow().webContents);
      try {
        const turn = new AbortController();
        hold('held-1', { signal: turn.signal });
        noteDaemonChatConnected();
        await flush();
        turn.abort();
        await flush();
        expect(currentWindow().webContents.send).not.toHaveBeenCalled();
        expect(channels()).toEqual([]);
      } finally {
        stop();
      }
    });

    describe('with the window closed', () => {
      const { mark } = harness.attention;

      async function closeWindow(): Promise<void> {
        currentWindow().destroy();
        window = null;
        await flush();
      }

      async function openWindow(): Promise<Window> {
        const next = harness.fakeWindow();
        window = next;
        harness.windowCreated();
        await flush();
        return next;
      }

      const shownIn = (target: Window): string[] =>
        requestsTo(target).map((card) => card.requestId);

      it('takes the card off a paired desktop and takes no answer from it, until the next window', async () => {
        const { pushed, stop } = mirror(() => openMainWebContents(window));
        try {
          const turn = new AbortController();
          hold('held-1', { signal: turn.signal });
          noteDaemonChatConnected();
          await flush();
          await attachSettles();
          const closed = currentWindow();
          const desktop = paired(closed);
          expect(pushed('approval:request')).toEqual(requestsTo(closed));

          await closeWindow();
          expect(pushed('approval:cancelled')).toEqual([
            { requestId: 'held-1' },
          ]);
          hold('held-2');
          await flush();
          expect(mark).toHaveBeenCalledTimes(2);
          expect(pushed('approval:request')).toHaveLength(1);
          expect(pendingApprovalRequests(desktop.owners)).toEqual([]);
          for (const requestId of ['held-1', 'held-2'])
            for (const decision of [ALLOW, DENY])
              await expect(
                resolveApproval(requestId, decision, desktop, CHAT, 0),
              ).resolves.toBe(false);
          expect(respondsSent()).toBe(0);
          expect(settlements.size).toBe(0);

          turn.abort();
          await until(() => settlements.has('held-1'));
          await flush();
          expect(sent(closed, 'approval:cancelled')).toEqual([]);
          const next = await openWindow();
          await attachSettles();
          expect(shownIn(next)).toEqual(['held-2']);
          expect(pushed('approval:request').slice(1)).toEqual(requestsTo(next));
          await expect(
            resolveApproval('held-2', DENY, paired(next), CHAT, 0),
          ).resolves.toBe(true);
          await flush();
          expect(settlements.get('held-2')).toMatchObject({ state: 'denied' });
        } finally {
          stop();
        }
      });

      it('takes the card off a paired desktop when the page goes before its window', async () => {
        const closing = currentWindow();
        const { pushed, stop } = mirror(() =>
          openMainWebContents({
            isDestroyed: () => false,
            webContents: closing.webContents,
          }),
        );
        try {
          hold('held-1');
          noteDaemonChatConnected();
          await flush();
          expect(pushed('approval:request')).toHaveLength(1);
          closing.destroy();
          await flush();
          expect(pushed('approval:cancelled')).toEqual([
            { requestId: 'held-1' },
          ]);
          expect(settlements.size).toBe(0);
        } finally {
          stop();
        }
      });
    });

    describe('the list of every open request (CAN-9909)', () => {
      const ELSEWHERE = {
        projectId: 'project-2',
        worktreeId: 'worktree-2',
        chatId: 'chat-2',
      };
      const WORKFLOW = {
        projectId: 'pipeline-editor',
        worktreeId: 'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
        chatId: 'chat-3',
      };
      const listFor = (
        target: Window,
        forPairedDevice = false,
        waitMs?: number,
      ): Promise<ApprovalRequestEvent[]> =>
        listOpenApprovals({
          cards,
          ...(waitMs !== undefined && { waitMs }),
          owners: () =>
            forPairedDevice ? paired(target).owners : responder(target).owners,
          forPairedDevice,
        });
      const idsOf = (listed: readonly ApprovalRequestEvent[]): string[] =>
        listed.map(({ requestId }) => requestId).sort();
      const openOwn = (): ReturnType<typeof requestApprovalDecision> => {
        const own = requestApprovalDecision({
          sessionKey: 'session-1',
          event: {
            ...CHAT,
            provider: 'claude',
            title: 'Run ls',
            details: { kind: 'tool', toolName: 'Bash' },
          },
          getWindow: () => window,
          revalidate: () => Promise.resolve('prompt'),
        });
        own.catch(() => undefined);
        return own;
      };

      it('finds a request in a worktree nothing here follows, shows it once, and its answer reaches the daemon', async () => {
        hold('held-1', { chat: ELSEWHERE });
        await flush();
        const target = currentWindow();
        expect(requestsTo(target)).toEqual([]);

        const lists = await Promise.all([
          listFor(target),
          listFor(target, true),
        ]);
        expect(lists.map(idsOf)).toEqual([['held-1'], ['held-1']]);
        await attachSettles();
        expect(idsOf(await listFor(target))).toEqual(['held-1']);
        expect(requestsTo(target)).toEqual(lists[0]);
        expect(harness.attention.mark).toHaveBeenCalledTimes(1);

        await expect(
          resolveApproval('held-1', ALLOW, responder(target), ELSEWHERE, 0),
        ).resolves.toBe(true);
        await flush();
        expect(settlements.get('held-1')).toMatchObject({ state: 'allowed' });
        await expect(listFor(target)).resolves.toEqual([]);
      });

      it('shows on connect a request in a worktree the workspace list does not name', async () => {
        hold('held-1', { chat: ELSEWHERE });
        noteDaemonChatConnected();
        await flush();
        expect(requestsTo(currentWindow()).map((c) => c.requestId)).toEqual([
          'held-1',
        ]);
      });

      it("lists main's own requests and the daemon's once each, and a workflow assistant's to this window only", async () => {
        const own = openOwn();
        hold('held-1');
        hold('held-2', { chat: WORKFLOW });
        await flush();
        const target = currentWindow();
        const [ownCard] = requestsTo(target);
        const ownId = ownCard?.requestId ?? '';
        await expect(listFor(target).then(idsOf)).resolves.toEqual(
          [ownId, 'held-1', 'held-2'].sort(),
        );
        await expect(listFor(target, true).then(idsOf)).resolves.toEqual(
          [ownId, 'held-1'].sort(),
        );

        const { owners } = responder(target);
        expect(
          idsOf(
            pendingApprovalRequests(owners, {
              shownWhenAsked: new Set([ownId, 'held-1']),
              revisions: new Map([['held-1', 3]]),
            }),
          ),
        ).toEqual(['held-1', 'held-2']);
        rejectAllApprovalsForSession('session-1');
        await expect(own).rejects.toThrow();
        await expect(listFor(target, true).then(idsOf)).resolves.toEqual([
          'held-1',
        ]);
      });

      it('keeps one card for a request when the list is read right after the connection drops', async () => {
        hold('held-1');
        noteDaemonChatConnected();
        await flush();
        const target = currentWindow();
        daemon.dropConnection();
        expect(pendingApprovalRequests(responder(target).owners)).toEqual([]);

        expect(idsOf(await listFor(target))).toEqual(['held-1']);
        await attachSettles();
        expect(idsOf(await listFor(target))).toEqual(['held-1']);
        expect(requestsTo(target)).toHaveLength(2);
        expect(sent(target, 'approval:cancelled')).toHaveLength(1);
        expect(harness.attention.mark).toHaveBeenCalledTimes(1);
      });

      it('leaves out a request that ends while the list is on its way', async () => {
        const turn = new AbortController();
        hold('held-1', { signal: turn.signal });
        noteDaemonChatConnected();
        await flush();
        const target = currentWindow();
        expect(requestsTo(target)).toHaveLength(1);
        daemon.afterNextFullList(async () => {
          turn.abort();
          await flush();
        });
        await expect(listFor(target)).resolves.toEqual([]);
        expect(requestsTo(target)).toHaveLength(1);
        expect(hasPendingApprovalForChat(CHAT)).toBe(false);
      });

      it('takes down a card whose request ended before its worktree was followed', async () => {
        const turn = new AbortController();
        hold('held-1', { signal: turn.signal });
        await flush();
        const target = currentWindow();
        daemon.afterNextFullList(async () => {
          turn.abort();
          await flush();
        });
        await listFor(target);
        await flush();
        await expect(listFor(target)).resolves.toEqual([]);
        expect(sent(target, 'approval:cancelled')).toEqual([
          { requestId: 'held-1' },
        ]);
        expect(harness.attention.clear).toHaveBeenCalledTimes(1);
      });

      it('keeps a request main opens while the list is on its way', async () => {
        const target = currentWindow();
        daemon.afterNextFullList(async () => {
          openOwn().catch(() => undefined);
          await flush();
        });
        const listed = await listFor(target);
        expect(listed).toHaveLength(1);
        expect(listed).toEqual(requestsTo(target));
        rejectAllApprovalsForSession('session-1');
        await flush();
      });

      it('answers with the cards it shows when the daemon is slow, and shows a card the late answer brings', async () => {
        hold('held-1');
        noteDaemonChatConnected();
        await flush();
        hold('held-2', { chat: ELSEWHERE });
        const target = currentWindow();
        let release: () => void = () => undefined;
        daemon.afterNextFullList(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        expect(idsOf(await listFor(target, false, 20))).toEqual(['held-1']);
        expect(requestsTo(target)).toHaveLength(1);
        release();
        await flush();
        expect(requestsTo(target).map((c) => c.requestId)).toEqual([
          'held-1',
          'held-2',
        ]);
      });

      it("with a daemon that lists one worktree at a time, still lists each request once, and a workflow assistant's to this window only", async () => {
        daemon.setListsEveryScope(false);
        hold('held-1');
        noteDaemonChatConnected();
        await flush();
        const target = currentWindow();
        expect(idsOf(await listFor(target))).toEqual(['held-1']);
        expect(requestsTo(target)).toHaveLength(1);
        noteDaemonChatChange(WORKFLOW);
        hold('held-2', { chat: WORKFLOW });
        await flush();
        expect(idsOf(await listFor(target))).toEqual(['held-1', 'held-2']);
        expect(idsOf(await listFor(target, true))).toEqual(['held-1']);
        expect(requestsTo(target)).toHaveLength(2);
      });
    });
  });
}
