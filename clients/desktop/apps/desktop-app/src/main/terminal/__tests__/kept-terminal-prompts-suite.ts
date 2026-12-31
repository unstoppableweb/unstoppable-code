import { normalizeInAppNotifications } from '@canopy/core-runtime/node/preferences/domain/record-normalizers';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { CREDIT_HELD_PRESS_REFUSALS } from '@canopy/desktop-shared/lib/ai-credits-funding';
import type {
  ClaudeTerminalLaunchErrorPayload,
  ClaudeTerminalLaunchRequest,
  ClaudeTerminalRuntimeState,
  ClaudeTerminalScheduledPromptEvent,
} from '@canopy/desktop-shared/types';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { JSDOM } from 'jsdom';
import type { ReactElement } from 'react';
import type * as IpcRejectionModule from '../../ipc/app-error-rejection';
import type * as PreloadBridgeModule from '../../../preload/claude-terminal-bridge';
import type * as PreloadErrorsModule from '../../../preload/ipc-app-errors';
import type * as ChatStoreModule from '../../../renderer/src/stores/chatStore';
import type * as TerminalStoreModule from '../../../renderer/src/stores/claudeTerminalStore';
import type * as ToastStoreModule from '../../../renderer/src/stores/toastStore';
import type {
  ChatTab,
  QueuedChatMessage,
} from '../../../renderer/src/stores/chat/types';

const TARGET = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
const KEY = 'p/w';
const PROMPT = 'input-1';
const CLEAR = ['clear-0', 'clear-1', 'clear-2'];
const GUARDED = ['guarded-0', 'guarded-1', 'guarded-2'];

type Refusal = 'unavailable' | 'conflict' | 'already_exists' | 'withdrawn';

const REASONS = {
  unavailable: /tried again/,
  conflict: /unsent text\. Run now/,
};

function mainError(refusal: Refusal): Error {
  if (refusal === 'withdrawn')
    return new Error(
      'The agent that sent this message can no longer reach this chat.',
    );
  return new CanopyOperationError({
    kind: refusal,
    message: `Main said ${refusal}.`,
    retry: { kind: refusal === 'already_exists' ? 'never' : 'same_request' },
  });
}

interface WriteRequest {
  readonly data: string;
  readonly idempotencyKey?: string;
}

interface Window {
  readonly written: () => string[];
  readonly refuse: (step: string, refusal: Refusal | null) => void;
  readonly tab: () => ChatTab;
  readonly update: (change: Partial<ChatTab>) => void;
  readonly refuseOpening: (
    refusal?: ClaudeTerminalLaunchErrorPayload | Error,
  ) => void;
  readonly openEmpty: () => void;
  readonly openInAuto: (submitsPrompt?: boolean) => void;
  readonly ready: () => void;
  readonly startTurn: (owner: 'terminal' | 'core-daemon') => void;
  readonly withdraw: () => void;
  readonly sendForPerson: (text: string) => Promise<void>;
  readonly sendForAgent: (text: string) => Promise<unknown>;
  readonly toasts: () => string[];
  readonly forced: () => unknown[];
  readonly refuseForce: (error: Error) => void;
  readonly draw: (view: 'canopy' | 'bubble' | 'terminal') => Promise<{
    readonly text: () => string;
    readonly button: () => HTMLButtonElement | null;
    readonly press: () => Promise<void>;
    readonly close: () => Promise<void>;
  }>;
  readonly handOver: (
    event?: Partial<ClaudeTerminalScheduledPromptEvent>,
  ) => Promise<void>;
  readonly when: (step: string, act: () => void) => void;
  readonly account: (state: 'unreadable' | 'readable' | 'signed in') => void;
  readonly turn: (state: 'idle' | 'running') => void;
  readonly pasted: () => string[];
  readonly runNow: () => void;
  readonly endTurn: () => void;
  readonly view: (phase: 'refreshing' | 'live') => void;
  readonly savedDrafts: () => Promise<string>;
  readonly pass: (ms: number) => Promise<void>;
}

const LIMIT: ClaudeTerminalLaunchErrorPayload = {
  code: 'terminal_limit',
  message: 'Close a terminal and try again',
};

const other: QueuedChatMessage = { text: 'queued by the person' };

async function withWindow(
  run: (window: Window) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
  });
  const domGlobals: string[] = [];
  const installDom = (): void => {
    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (key in globalThis) continue;
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: Reflect.get(dom.window, key),
      });
      domGlobals.push(key);
    }
  };
  jest.doMock('../../ipc/app-error-policy', () => ({
    ipcShowsRawErrorDetail: (): boolean => false,
  }));
  jest.doMock('../../../renderer/src/components/terminal/TerminalPane', () => ({
    TerminalPane: (): null => null,
  }));
  try {
    await jest.isolateModulesAsync(async () => {
      const { toIpcRejection }: typeof IpcRejectionModule =
        await import('../../ipc/app-error-rejection');
      installDom();
      const preload: typeof PreloadErrorsModule =
        await import('../../../preload/ipc-app-errors');
      const steps: string[] = [];
      const forced: unknown[] = [];
      let forceRefusal: Error | undefined;
      const refusals = new Map<string, Refusal>();
      let isClosed = false;
      let accountReadable = true;
      let turnState: 'idle' | 'running' = 'idle';
      let readyForInput = true;
      let submitsPrompt = false;
      let tellState: (state: ClaudeTerminalRuntimeState) => void = () =>
        undefined;
      const stops: (() => void)[] = [];
      const arrivals = new Map<string, () => void>();
      const arrive = (step: string): void => {
        const act = arrivals.get(step);
        arrivals.delete(step);
        act?.();
      };
      const live = (): ClaudeTerminalRuntimeState & typeof TARGET => ({
        ...TARGET,
        terminalId: 'pty',
        sessionKey: 'sess',
        turnState,
        readyForInput,
      });
      const rejectInWindow = (channel: string, thrown: unknown): never => {
        const sent = toIpcRejection(channel, thrown);
        try {
          preload.restoreIpcAppError(
            new Error(
              `Error invoking remote method '${channel}': ${String(sent)}`,
            ),
          );
        } catch (error: unknown) {
          throw new Error((error as Error).message);
        }
        throw new Error('The refusal was not passed on.');
      };
      const pasted: string[] = [];
      const write = ({
        data,
        idempotencyKey,
      }: WriteRequest): Promise<string> => {
        const step = idempotencyKey?.slice(`${PROMPT}-`.length) ?? 'unkeyed';
        arrive(step);
        const refusal = refusals.get(step);
        if (refusal)
          return Promise.resolve().then(() =>
            rejectInWindow('terminal:write', mainError(refusal)),
          );
        steps.push(step);
        if (step === 'paste') pasted.push(data);
        return Promise.resolve('written');
      };
      let opening: ClaudeTerminalLaunchErrorPayload | Error | null = LIMIT;
      const { createClaudeTerminalBridge }: typeof PreloadBridgeModule =
        await import('../../../preload/claude-terminal-bridge');
      const launchBridge = createClaudeTerminalBridge({
        invoke: (channel) =>
          opening instanceof Error
            ? Promise.resolve().then(() => rejectInWindow(channel, opening))
            : Promise.resolve(
                opening
                  ? { ok: false, error: opening }
                  : {
                      terminalId: 'pty',
                      sessionKey: 'sess',
                      state: live(),
                      initialPromptSubmitted: submitsPrompt,
                    },
              ),
        on: () => undefined,
        removeListener: () => undefined,
      });
      const { useFeatureFlagsStore } =
        await import('../../../renderer/src/stores/featureFlagsStore');
      useFeatureFlagsStore.setState({ isEnabled: () => true });
      const {
        useChatStore,
        initializeClaudeTerminalChatSync,
      }: typeof ChatStoreModule =
        await import('../../../renderer/src/stores/chatStore');
      const {
        useClaudeTerminalStore,
        initClaudeTerminalSubscriptions,
      }: typeof TerminalStoreModule =
        await import('../../../renderer/src/stores/claudeTerminalStore');
      const { useToastStore }: typeof ToastStoreModule =
        await import('../../../renderer/src/stores/toastStore');
      const { refreshInAppNotificationPrefs } =
        await import('../../../renderer/src/lib/osNotifications');
      refreshInAppNotificationPrefs(
        normalizeInAppNotifications(undefined, undefined),
      );
      const { useWorkspaceContextStore } =
        await import('../../../renderer/src/stores/workspaceContextStore');
      useWorkspaceContextStore.setState({ identityGeneration: 0 });
      Reflect.set(dom.window, 'api', {
        workspaceContext: {
          get: () =>
            accountReadable
              ? Promise.resolve({
                  context: { kind: 'personal' },
                  revision: 0,
                  organizations: [],
                  identityGeneration: 0,
                  messageOwner: 'guest:g',
                })
              : Promise.reject(new Error('No identity.')),
        },
        chat: {
          cancel: () => Promise.resolve({}),
          cancelQueuedMessage: () => Promise.resolve({}),
          command: () => Promise.resolve({ outcome: 'applied' }),
          forceQueuedMessage: (request: unknown): Promise<void> => {
            forced.push(request);
            return forceRefusal
              ? Promise.resolve().then(() =>
                  rejectInWindow('chat:queue-force', forceRefusal),
                )
              : Promise.resolve();
          },
          flushScope: () => {
            arrive('flush');
            return Promise.resolve();
          },
        },
        terminal: { write },
        claudeTerminal: {
          launch: (request: ClaudeTerminalLaunchRequest) => {
            arrive('launch');
            steps.push('launch');
            return launchBridge.launch(request).catch((error: unknown) => {
              throw new Error((error as Error).message);
            });
          },
          getState: () => Promise.resolve(isClosed ? undefined : live()),
          onStateChanged: (tell: typeof tellState) => {
            tellState = tell;
            return (): void => undefined;
          },
          onSyncCompleted: () => (): void => undefined,
          onError: () => (): void => undefined,
        },
      });
      Reflect.set(dom.window, 'appErrors', {
        resolveOperationFailure: preload.resolveIpcOperationFailure,
      });
      useClaudeTerminalStore.setState({
        byChat: { 'p/w/c': { ...live(), launchStatus: 'ready' } as never },
      });
      const setTab = (tab: ChatTab): void =>
        useChatStore.setState((state) => ({
          worktreeChats: {
            ...state.worktreeChats,
            [KEY]: { activeTabId: 'c', tabs: [tab] },
          },
        }));
      const tab = (): ChatTab => {
        const found = useChatStore.getState().worktreeChats[KEY]?.tabs[0];
        if (!found) throw new Error('The chat is gone.');
        return found;
      };
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
      });
      setTab({
        id: 'c',
        title: 'Terminal chat',
        createdAt: '2026-12-21T00:00:00.000Z',
        providerType: 'claude',
        interfaceMode: 'claude-code',
        status: 'idle',
        error: null,
        messages: [
          {
            id: 'earlier',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'Earlier.' }],
          },
        ],
        queuedMessages: [other],
      } as unknown as ChatTab);
      const pass = async (ms: number): Promise<void> => {
        await jest.advanceTimersByTimeAsync(ms);
      };
      try {
        const window: Window = {
          written: () => steps.splice(0),
          forced: () => forced.splice(0),
          refuseForce: (error) => {
            forceRefusal = error;
          },
          toasts: () =>
            useToastStore
              .getState()
              .notifications.map(({ message }) => message),
          refuse: (step, refusal) => {
            if (refusal) refusals.set(step, refusal);
            else refusals.delete(step);
          },
          tab,
          update: (change) => setTab({ ...tab(), ...change }),
          draw: async (view) => {
            const { act, createElement } = await import('react');
            const { createRoot } = await import('react-dom/client');
            const { document } = dom.window;
            const container = document.createElement('div');
            document.body.append(container);
            const root = createRoot(container);
            const acted = async (step: () => void): Promise<void> => {
              Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
              try {
                await act(async () => {
                  step();
                  await pass(1_000);
                });
              } finally {
                Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
              }
            };
            const element = await (async (): Promise<ReactElement> => {
              if (view === 'terminal') {
                useChatStore.setState({
                  ensureClaudeTerminal: () => Promise.resolve(undefined),
                });
                const { ClaudeCodeTerminalExperience } =
                  await import('../../../renderer/src/components/chat/ClaudeCodeTerminalExperience');
                return createElement(ClaudeCodeTerminalExperience, TARGET);
              }
              const { QueuedMessageCompactRow } =
                await import('../../../renderer/src/components/chat/QueuedMessageCompactRow');
              const { queuedRowForceAction } =
                await import('../../../renderer/src/stores/chat/queue-mirror');
              const { localTurnActivity } =
                await import('../../../renderer/src/stores/chat/turn-activity');
              const { waitsForCreditsOnly } =
                await import('@canopy/ui-shared/lib/queued-message-force');
              const [message] = tab().queuedMessages;
              const forceKind = queuedRowForceAction(
                message,
                localTurnActivity(tab(), Date.now()),
              );
              const canForce = !waitsForCreditsOnly(message);
              const onForce = (index: number): void =>
                useChatStore
                  .getState()
                  .forceQueuedMessage(index, TARGET, { releaseHold: true });
              if (view === 'bubble') {
                const { QueuedMessageBubble } =
                  await import('../../../renderer/src/components/chat/QueuedMessageBubble');
                return createElement(QueuedMessageBubble, {
                  message,
                  index: 0,
                  canForce,
                  turnPhase: message.turnPhase,
                  ...(forceKind === 'retry' && { onRetry: onForce }),
                });
              }
              return createElement(QueuedMessageCompactRow, {
                message,
                index: 0,
                canForce,
                forceKind,
                ...(forceKind && { onForce }),
              });
            })();
            await acted(() => root.render(element));
            const button = (): HTMLButtonElement | null =>
              container.querySelector<HTMLButtonElement>(
                '[data-testid="queued-message-retry"]',
              );
            return {
              text: () => container.textContent ?? '',
              button,
              press: async () => {
                const target = button();
                if (!target) throw new Error('There is no button.');
                await acted(() => target.click());
              },
              close: async () => {
                await acted(() => root.unmount());
                container.remove();
              },
            };
          },
          refuseOpening: (refusal = LIMIT) => {
            opening = refusal;
            isClosed = true;
            useClaudeTerminalStore.setState({ byChat: {} });
          },
          openEmpty: () => {
            opening = null;
            isClosed = true;
            useClaudeTerminalStore.setState({ byChat: {} });
          },
          openInAuto: (submits = false) => {
            opening = null;
            isClosed = true;
            readyForInput = false;
            submitsPrompt = submits;
            useClaudeTerminalStore.setState({ byChat: {} });
            setTab({ ...tab(), interfaceMode: 'auto', queuedMessages: [] });
            stops.push(
              initializeClaudeTerminalChatSync(),
              initClaudeTerminalSubscriptions(),
            );
          },
          ready: () => {
            isClosed = false;
            readyForInput = true;
            tellState(live());
          },
          startTurn: (owner) => {
            if (owner === 'terminal') {
              turnState = 'running';
              readyForInput = true;
            } else
              useChatStore.setState({
                runtimeByChatId: {
                  c: { status: 'streaming', queuedMessageIds: [] },
                },
              });
          },
          withdraw: () => useChatStore.getState().clearQueuedMessage(0, TARGET),
          sendForPerson: async (text) => {
            const { CustomEvent } = globalThis;
            Reflect.set(globalThis, 'CustomEvent', dom.window.CustomEvent);
            try {
              await Promise.all([
                useChatStore
                  .getState()
                  .sendMessage(text, undefined, TARGET, 'typed'),
                pass(1_000),
              ]);
            } finally {
              Reflect.set(globalThis, 'CustomEvent', CustomEvent);
            }
          },
          sendForAgent: async (text) => {
            const sent = useChatStore
              .getState()
              .sendMessage(text, undefined, TARGET, 'typed', {
                initiationSource: 'automation',
                throwOnDispatchFailure: true,
                awaitTerminalLaunch: true,
              });
            const settled = sent.then(
              () => undefined,
              (error: unknown) => error,
            );
            await pass(1_000);
            return settled;
          },
          when: (step, act) => {
            arrivals.set(step, act);
          },
          account: (state) => {
            accountReadable = state !== 'unreadable';
            if (state === 'signed in')
              useWorkspaceContextStore.getState().applyBroadcast({
                context: { kind: 'personal' },
                revision: 0,
                organizations: [],
                identityGeneration: 1,
                messageOwner: 'account:a',
                reason: 'account-change',
              });
            else
              useWorkspaceContextStore.setState({
                identityGeneration: null,
                messageOwner: 'guest:g',
              });
          },
          turn: (state) => {
            turnState = state;
          },
          pasted: () => pasted.splice(0),
          runNow: () =>
            useChatStore
              .getState()
              .forceQueuedMessage(0, TARGET, { releaseHold: true }),
          endTurn: () =>
            useChatStore.getState().handleChatEvent({
              ...TARGET,
              data: { type: 'result', subtype: 'success', is_error: false },
            }),
          view: (phase) =>
            useChatStore.setState({
              chatStateSync: { [KEY]: { phase, revision: 1 } },
            }),
          savedDrafts: async () => {
            const { receiveChatDraftTexts } =
              await import('../../../renderer/src/lib/chatDraftInbox');
            const { usePendingReturns } =
              await import('../../../renderer/src/stores/chat/local-refusal');
            receiveChatDraftTexts();
            return JSON.stringify([
              usePendingReturns.getState().entries,
              Object.entries(dom.window.localStorage),
            ]);
          },
          handOver: async (event = {}) => {
            useChatStore.getState().handleScheduledTerminalPrompt({
              ...TARGET,
              userMessageId: PROMPT,
              acceptedInputId: PROMPT,
              text: 'Run the nightly check',
              automationName: 'Nightly',
              ...event,
            });
            await pass(1_000);
          },
          pass,
        };
        await run(window);
      } finally {
        for (const stop of stops) stop();
        jest.useRealTimers();
      }
    });
  } finally {
    jest.dontMock('../../ipc/app-error-policy');
    jest.dontMock('../../../renderer/src/components/terminal/TerminalPane');
    for (const key of domGlobals) Reflect.deleteProperty(globalThis, key);
    dom.window.close();
  }
}

const queuedIds = (tab: ChatTab): (string | undefined)[] =>
  tab.queuedMessages.map(
    ({ dispatchOptions }) => dispatchOptions?.acceptedInputId,
  );

export function registerKeptTerminalPromptsGolden(): void {
  describe('CAN-9905: a message to a chat whose terminal main refuses to open', () => {
    it.each(['auto', 'claude-code'] as const)(
      'stays in the queue of an %s chat, which shows why',
      async (interfaceMode) => {
        await withWindow(async (window) => {
          window.refuseOpening();
          window.update({ interfaceMode, queuedMessages: [] });
          await window.handOver();
          expect(queuedIds(window.tab())).toEqual([PROMPT]);
          expect(window.tab().queuedMessages[0]?.reason).toBe(
            'Close a terminal and try again',
          );
          const drawn = await window.draw(
            interfaceMode === 'auto' ? 'canopy' : 'terminal',
          );
          expect(drawn.text()).toContain('Close a terminal and try again');
          await drawn.close();
        });
      },
      60_000,
    );

    it("shows in the queue of an auto chat why core-daemon can't start its terminal", async () => {
      await withWindow(async (window) => {
        const message = "The background service isn't running. Try again.";
        window.refuseOpening({ code: 'cannot_start', message });
        window.update({ interfaceMode: 'auto', queuedMessages: [] });
        await window.handOver();
        expect(queuedIds(window.tab())).toEqual([PROMPT]);
        expect(window.tab().queuedMessages[0]?.reason).toBe(message);
        const drawn = await window.draw('canopy');
        expect(drawn.text()).toContain(message);
        await drawn.close();
      });
    }, 60_000);

    it('stays in the queue with the reason of a refusal worded for it, and without the text of any other error', async () => {
      const message = 'Couldn\'t find the "Reports" folder.';
      const shown: unknown[] = [];
      for (const refusal of [
        { code: 'cannot_start' as const, message },
        new Error("EACCES: permission denied, stat '/private/folder'"),
        new Error(message),
        { code: 'claude_not_authenticated' as const, message },
      ])
        await withWindow(async (window) => {
          window.refuseOpening(refusal);
          window.update({ interfaceMode: 'auto', queuedMessages: [] });
          await window.handOver();
          expect(queuedIds(window.tab())).toEqual([PROMPT]);
          shown.push(window.tab().queuedMessages[0]?.reason ?? 'no reason');
        });
      expect(shown).toEqual([message, 'no reason', 'no reason', 'no reason']);
    }, 60_000);

    it('goes back to an agent with the reason, and leaves no copy that could be sent twice', async () => {
      await withWindow(async (window) => {
        window.refuseOpening();
        window.update({ interfaceMode: 'auto', queuedMessages: [] });
        await expect(
          window.sendForAgent('Start the review'),
        ).resolves.toMatchObject({ message: 'Close a terminal and try again' });
        expect(window.tab().queuedMessages).toEqual([]);
      });
    }, 60_000);
  });

  describe('CAN-9905: a stored prompt a stable build could not write to an idle terminal', () => {
    it.each([
      ['submit', 'unavailable', ['paste', 'undo-0', 'undo-1', 'undo-2']],
      ['paste', 'conflict', []],
    ] as const)(
      'goes back to the head of the queue after a refused %s (%s), and is sent by itself once main takes it',
      async (step, refusal, afterClear) => {
        await withWindow(async (window) => {
          window.refuse(step, refusal);
          await window.handOver();
          expect(window.written()).toEqual([...CLEAR, ...afterClear]);
          expect(queuedIds(window.tab())).toEqual([PROMPT, undefined]);
          expect(window.tab()).toMatchObject({ status: 'idle', error: null });
          expect(window.tab().messages).toHaveLength(1);
          expect(window.tab().queuedMessages[0]?.reason).toMatch(
            REASONS[refusal],
          );
          await window.pass(6_000);
          expect(window.written()).toEqual([...GUARDED, ...afterClear]);
          expect(queuedIds(window.tab())).toEqual([PROMPT, undefined]);
          window.refuse(step, null);
          await window.pass(11_000);
          expect(window.written()).toEqual([...GUARDED, 'paste', 'submit']);
          expect(queuedIds(window.tab())).toEqual([undefined]);
          await window.pass(120_000);
          expect(window.written()).toEqual([]);
        });
      },
      60_000,
    );

    it('drops a prompt the terminal already ran without an error, and does not try a withdrawn one again', async () => {
      await withWindow(async (window) => {
        window.refuse('paste', 'already_exists');
        await window.handOver();
        expect(queuedIds(window.tab())).toEqual([undefined]);
        expect(window.tab()).toMatchObject({ status: 'idle', error: null });
        window.refuse('paste', 'withdrawn');
        await window.handOver();
        expect(queuedIds(window.tab())).toEqual([undefined]);
        expect(window.tab().status).toBe('error');
        window.written();
        await window.pass(60_000);
        expect(window.written()).toEqual([]);
      });
    }, 60_000);
  });

  describe('CAN-9909: a message held because credits ran out', () => {
    it.each(['canopy', 'bubble'] as const)(
      'offers Try again in the %s view when only a press sends it, and the press reaches the queue once',
      async (view) => {
        await withWindow(async (window) => {
          const { hostQueueViewsToQueuedMessages } =
            await import('../../../renderer/src/stores/chat/queue-mirror');
          const hold = (heldUntilRetry: boolean): void =>
            window.update({
              queuedMessages: hostQueueViewsToQueuedMessages([
                {
                  id: 'q-1',
                  text: 'The next message',
                  origin: 'desktop',
                  enqueuedAtMs: 1,
                  turnPhase: 'idle',
                  retryable: true,
                  retryBlockedReason: 'insufficient_credits',
                  ...(heldUntilRetry && { heldUntilRetry: true as const }),
                },
              ]),
            });
          hold(false);
          const waiting = await window.draw(view);
          expect(waiting.text()).toContain('The next message');
          expect(waiting.button()).toBeNull();
          await waiting.close();

          hold(true);
          const held = await window.draw(view);
          const button = held.button();
          expect(button?.textContent).toBe('Try again');
          expect(button?.getAttribute('aria-disabled')).toBeNull();
          await held.press();
          expect(window.forced()).toEqual([{ ...TARGET, entryId: 'q-1' }]);
          expect(window.toasts()).toEqual([]);
          for (const reason of Object.values(CREDIT_HELD_PRESS_REFUSALS)) {
            window.refuseForce(
              classifyError(new Error(reason), 'input.not_accepted'),
            );
            await held.press();
            expect(window.toasts()).toContain(reason);
          }
          expect(window.tab().queuedMessages).toHaveLength(1);
          await held.close();
        });
      },
      60_000,
    );
  });

  describe('CAN-9905: a stored prompt the window refuses on its first hand-over', () => {
    const WITHDRAWN = {
      inputDelivery: {
        version: 1,
        epoch: 0,
        rows: [
          {
            id: PROMPT,
            state: 'sending',
            currentAttemptId: PROMPT,
            attempts: [{ id: PROMPT, withdrawnAt: 1 }],
          },
        ],
      } as unknown as ChatTab['inputDelivery'],
    };

    const agentSent: ClaudeTerminalScheduledPromptEvent['agentSent'] = {
      sender: {
        kind: 'project',
        projectType: 'code',
        projectId: 'p',
        taskId: 'w',
        chatId: 'sender',
      },
      chatTitle: 'Sender',
      projectLabel: 'Project',
    };

    const keepForGuest = async (window: Window): Promise<void> => {
      window.account('unreadable');
      await window.handOver();
      expect(queuedIds(window.tab())).toContain(PROMPT);
      window.account('readable');
    };

    const expectGone = async (window: Window): Promise<void> => {
      expect(queuedIds(window.tab())).not.toContain(PROMPT);
      expect(window.tab()).toMatchObject({ status: 'idle', error: null });
      expect(await window.savedDrafts()).not.toContain('Run the nightly check');
      await window.pass(60_000);
      expect(window.written()).toEqual([]);
    };

    it("keeps a schedule's prompt while the account cannot be read, and an agent's while the chat refreshes, and sends each once", async () => {
      await withWindow(async (window) => {
        window.account('unreadable');
        await window.handOver();
        await window.pass(6_000);
        expect(window.written()).toEqual([]);
        expect(queuedIds(window.tab())).toEqual([PROMPT, undefined]);
        expect(window.tab().queuedMessages[0]?.reason).toMatch(
          REASONS.unavailable,
        );
        window.account('readable');
        await window.pass(6_000);
        expect(window.written()).toEqual([...GUARDED, 'paste', 'submit']);
        await window.pass(120_000);
        expect(window.written()).toEqual([]);
        expect(queuedIds(window.tab())).toEqual([undefined]);
      });
      await withWindow(async (window) => {
        window.view('refreshing');
        await window.handOver({ automationName: undefined, agentSent });
        await window.pass(15_000);
        expect(window.written()).toEqual([]);
        expect(window.tab().queuedMessages[0]).toMatchObject({ agentSent });
        window.view('live');
        await window.pass(6_000);
        expect(window.written()).toEqual([...GUARDED, 'paste', 'submit']);
        await window.pass(120_000);
        expect(window.written()).toEqual([]);
        expect(queuedIds(window.tab())).toEqual([undefined]);
      });
    }, 60_000);

    it.each([
      ['Run now', 'runNow'],
      ['the end of a turn', 'endTurn'],
    ] as const)(
      'keeps a prompt that %s takes from the queue before it can be sent',
      async (_name, take) => {
        await withWindow(async (window) => {
          window.account('unreadable');
          await window.handOver();
          window[take]();
          expect(queuedIds(window.tab())).toEqual([undefined]);
          await window.pass(1_000);
          expect(queuedIds(window.tab())).toEqual([PROMPT, undefined]);
          expect(window.written()).toEqual([]);
          window.account('readable');
          await window.pass(30_000);
          expect(window.written()).toEqual([...GUARDED, 'paste', 'submit']);
          await window.pass(120_000);
          expect(window.written()).toEqual([]);
          expect(queuedIds(window.tab())).toEqual([undefined]);
        });
      },
      60_000,
    );

    it.each([
      ['Run now', 'runNow'],
      ['the end of a turn', 'endTurn'],
    ] as const)(
      "keeps a prompt's files with it, and the person's in the composer, when %s takes it from the queue",
      async (_name, take) => {
        await withWindow(async (window) => {
          const attached = [
            { filename: 'mine.png', absolutePath: '/files/mine.png' },
          ];
          window.account('unreadable');
          await window.handOver({ attachmentPaths: ['/files/kept.png'] });
          window.update({ pendingAttachments: attached });
          window[take]();
          await window.pass(1_000);
          expect(window.tab().pendingAttachments).toEqual(attached);
          expect(window.tab().queuedMessages[0]?.attachmentPaths).toEqual([
            '/files/kept.png',
          ]);
          window.account('readable');
          window[take]();
          await window.pass(60_000);
          const pasted = window.pasted();
          expect(pasted).toHaveLength(1);
          expect(pasted[0]).toContain('/files/kept.png');
          expect(pasted[0]).not.toContain('/files/mine.png');
          expect(window.tab().pendingAttachments).toEqual(attached);
          expect(queuedIds(window.tab())).toEqual([undefined]);
        });
      },
      60_000,
    );

    it('does not bring back a prompt that was withdrawn during a retry', async () => {
      await withWindow(async (window) => {
        window.view('refreshing');
        await window.handOver();
        await window.pass(15_000);
        expect(queuedIds(window.tab())).toEqual([PROMPT, undefined]);
        await window.pass(5_000);
        expect(queuedIds(window.tab())).toEqual([undefined]);
        window.update(WITHDRAWN);
        await window.pass(15_000);
        window.view('live');
        await expectGone(window);
      });
    }, 60_000);

    it('does not send a kept prompt under another account, or put it in the drafts of a guest who signs in', async () => {
      await withWindow(async (window) => {
        await keepForGuest(window);
        window.refuse('paste', 'conflict');
        await window.pass(6_000);
        expect(window.written()).toEqual(GUARDED);
        expect(queuedIds(window.tab())).toEqual([PROMPT, undefined]);
        window.account('signed in');
        window.refuse('paste', null);
        await expectGone(window);
      });
    }, 60_000);

    it.each(['is busy', 'refuses it'] as const)(
      'does not send a prompt under another account when the terminal %s on the first hand-over',
      async (first) => {
        await withWindow(async (window) => {
          window.account('readable');
          window.update({ queuedMessages: [] });
          if (first === 'is busy') window.turn('running');
          else window.refuse('paste', 'conflict');
          await window.handOver();
          expect(window.written()).toEqual(first === 'is busy' ? [] : CLEAR);
          expect(queuedIds(window.tab())).toEqual([PROMPT]);
          window.account('signed in');
          window.turn('idle');
          window.refuse('paste', null);
          window.endTurn();
          await window.pass(60_000);
          expect(window.written()).toEqual([]);
          await expectGone(window);
        });
      },
      60_000,
    );

    it('takes back what a first hand-over pasted when the account changes', async () => {
      await withWindow(async (window) => {
        window.account('readable');
        window.when('paste', () => window.account('signed in'));
        await window.handOver();
        expect(window.written()).toEqual([...CLEAR, 'paste', ...GUARDED]);
        await expectGone(window);
      });
    }, 60_000);

    it("does not show a chat as running when the account changes while its terminal opens, and keeps the person's text", async () => {
      await withWindow(async (window) => {
        window.account('readable');
        window.update({ queuedMessages: [] });
        window.openEmpty();
        window.when('launch', () => window.account('signed in'));
        await window.sendForPerson('Typed by the guest');
        expect(window.written()).toEqual(['launch']);
        expect(window.tab().queuedMessages).toEqual([]);
        expect(window.tab()).toMatchObject({ status: 'idle', error: null });
        expect(await window.savedDrafts()).toContain('Typed by the guest');
      });
    }, 60_000);

    const signIn = (window: Window): void => window.account('signed in');
    const withdraw = (window: Window): void => window.withdraw();
    const leaveHook = (window: Window): void => {
      window.update({
        queuedMessages: [
          { text: 'A waiting hook', queuedHookQueueId: 'hook' },
          ...window.tab().queuedMessages,
        ],
      });
      window.account('signed in');
    };
    const nothing = (): void => undefined;
    const toSend = (window: Window): QueuedChatMessage[] =>
      window
        .tab()
        .queuedMessages.filter(
          ({ queuedHookQueueId }) => queuedHookQueueId === undefined,
        );
    const schedule = (window: Window): Promise<void> => window.handOver();
    const agent = (window: Window): Promise<void> =>
      window.handOver({ automationName: undefined, agentSent });
    const person = (window: Window): Promise<void> =>
      window.sendForPerson('Typed by the guest');
    const plan = (window: Window): Promise<void> =>
      window.handOver({ terminalPlanImplementation: true });

    it.each([
      ['the account changes for a schedule', schedule, signIn, null],
      ['the account changes for an agent', agent, signIn, null],
      ['the account changes for a person', person, signIn, null],
      ['the account changes and a hook waits', schedule, leaveHook, null],
      ["a schedule's message is withdrawn", schedule, withdraw, null],
      ["a person's message is removed", person, withdraw, null],
      ['an open terminal cannot take a plan', plan, nothing, null],
      ['a turn runs in its terminal', schedule, signIn, 'terminal'],
      ['a turn runs in core-daemon', schedule, signIn, 'core-daemon'],
      ['a turn runs after a withdrawal', schedule, withdraw, 'terminal'],
    ] as const)(
      'shows a chat whose terminal opens with nothing to send as running only while a turn runs: %s',
      async (_name, send, leave, turn) => {
        await withWindow(async (window) => {
          window.account('readable');
          window.openInAuto();
          window.when('launch', () => {
            leave(window);
            if (turn) window.startTurn(turn);
          });
          await send(window);
          expect(window.written()).toEqual(['launch']);
          expect(toSend(window)).toEqual([]);
          expect(window.tab().status).toBe(turn ? 'streaming' : 'idle');
        });
      },
      60_000,
    );

    it.each([
      ['the account changed for a schedule', schedule, signIn, null],
      ['the account changed for an agent', agent, signIn, null],
      ['the account changed for a person', person, signIn, null],
      ["a schedule's message was withdrawn", schedule, withdraw, null],
      ['only a hook waits', schedule, leaveHook, null],
      ['core-daemon runs a turn', schedule, withdraw, 'core-daemon'],
      [
        'core-daemon runs a turn and a hook waits',
        schedule,
        leaveHook,
        'core-daemon',
      ],
    ] as const)(
      'shows a chat whose terminal is ready with nothing to send as running only while a turn runs: %s',
      async (_name, send, leave, turn) => {
        await withWindow(async (window) => {
          window.account('readable');
          window.openInAuto();
          await send(window);
          expect(window.written()).toEqual(['launch']);
          expect(window.tab().queuedMessages).toHaveLength(1);
          leave(window);
          await window.pass(0);
          expect(toSend(window)).toEqual([]);
          if (turn) window.startTurn(turn);
          window.ready();
          await window.pass(1_000);
          expect(window.written()).toEqual([]);
          expect(window.tab().status).toBe(turn ? 'streaming' : 'idle');
        });
      },
      60_000,
    );

    it.each([
      ['still waits', false, [...CLEAR, 'paste', 'submit']],
      ['opened the terminal', true, []],
    ] as const)(
      'keeps showing a chat as running when its terminal is ready and the message %s',
      async (_name, submits, written) => {
        await withWindow(async (window) => {
          window.account('readable');
          window.openInAuto(submits);
          await window.handOver();
          expect(window.written()).toEqual(['launch']);
          window.ready();
          await window.pass(1_000);
          expect(window.written()).toEqual(written);
          expect(window.tab().queuedMessages).toEqual([]);
          expect(window.tab().status).toBe('streaming');
        });
      },
      60_000,
    );

    it.each([
      ['its input box is cleared', 'guarded-2', GUARDED],
      ['it is pasted', 'paste', [...GUARDED, 'paste', ...CLEAR]],
      ['its terminal is opened', 'flush', []],
    ])(
      'does not submit a kept prompt when the account changes while %s',
      async (_name, step, written) => {
        await withWindow(async (window) => {
          await keepForGuest(window);
          window.update({
            queuedMessages: window.tab().queuedMessages.slice(0, 1),
          });
          if (step === 'flush') {
            window.refuseOpening();
            window.update({ claudeTerminal: { terminalId: 'pty' } as never });
          }
          const change = jest.fn(() => window.account('signed in'));
          window.when(step, change);
          await window.pass(6_000);
          expect(change).toHaveBeenCalledTimes(1);
          expect(window.written()).toEqual(written);
          await expectGone(window);
        });
      },
      60_000,
    );
  });
}
