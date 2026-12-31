import type { SubagentNode, SubagentStatus } from '@canopy/agent-transcript';
import type { ManagedDelegationTreeEntry } from '@canopy/desktop-shared/types';
import type { AgentDelegationSnapshot } from '@canopy/protocol/delegation';
import { SUBAGENT_QUEUE_HELD_BY_STOP_LABEL } from '@canopy/ui-shared';
import {
  getSubagentComposerDraft,
  subagentDraftKey,
  useSubagentComposerStore,
  useSubagentMessageQueue,
  type SubagentMessageQueueActions,
  type SubagentMessageRequest,
  type SubagentMessageResult,
  type SubagentQueuedDraft,
} from '@canopy/ui-app/subagents';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  requestManagedDelegationStop,
  requestManagedDelegationStopAll,
} from '@/components/chat/managed-delegation-stop';
import { stopSubagent } from '../subagent-commands';
import {
  buildDesktopSubagentTreeInput,
  subagentTreeInputFingerprint,
} from '../subagent-tree-input';
import {
  acquireSubagentTree,
  getSubagentTreeSnapshot,
  resetSubagentTreeStoreForTests,
} from '../subagent-tree-store';

const SCOPE = { projectId: 'project-9909', worktreeId: 'worktree-9909' };
const ROOT = 'chat-9909';
const DELEGATE = 'delegate';
const INNER = 'inner-delegate';
const OTHER = 'other-delegate';
const KEY = subagentDraftKey(ROOT, DELEGATE);
const TARGET = { ...SCOPE, chatId: ROOT };

const node = (
  status: SubagentStatus,
  control?: AgentDelegationSnapshot['control'],
): SubagentNode => ({
  id: DELEGATE,
  kind: 'managed',
  parentId: null,
  depth: 1,
  title: 'Review',
  status,
  childIds: [],
  liveDescendantCount: 0,
  approvalPending: false,
  runs: [{ runGeneration: 1 }],
  ...(control && {
    snapshot: {
      delegationId: DELEGATE,
      status: 'completed',
      outputTruncated: false,
      control,
    },
  }),
});

const entry = (
  delegationId: string,
  snapshot: Partial<AgentDelegationSnapshot> = {},
): ManagedDelegationTreeEntry => ({
  snapshot: {
    delegationId,
    status: 'completed',
    outputTruncated: false,
    ...snapshot,
  },
  description: delegationId,
  prompt: 'Review the diff.',
  executionMode: 'background',
  runGeneration: 1,
  sequence: 1,
  createdAt: 1,
  parentHarnessId: 'codex',
});

const STOPS: readonly (readonly [string, () => Promise<unknown>])[] = [
  [
    'Stop in the subagents panel',
    () => stopSubagent(SCOPE, ROOT, { id: DELEGATE, kind: 'managed' }),
  ],
  [
    'Stop on the card or in the tray',
    () => requestManagedDelegationStop(TARGET, DELEGATE),
  ],
  ['Stop all', () => requestManagedDelegationStopAll(TARGET)],
];

export function registerSubagentStopQueueSuite(): void {
  describe("a Stop and the messages in a delegate's message box (CAN-9909)", () => {
    let root: Root;
    let container: HTMLDivElement;
    let api: PropertyDescriptor | undefined;
    let actions: SubagentMessageQueueActions;
    let sent: SubagentMessageRequest[];
    let answer: () => Promise<SubagentMessageResult>;
    let answerStop: () => Promise<{ ok: true }>;
    let entries: ManagedDelegationTreeEntry[];
    let releaseTree: (() => void) | undefined;

    const send = (
      request: SubagentMessageRequest,
    ): Promise<SubagentMessageResult> => {
      sent.push(request);
      return answer();
    };
    const operationId = (): string => `operation-${String(sent.length + 1)}`;

    function Box({ shown }: { readonly shown: SubagentNode }): null {
      actions = useSubagentMessageQueue({
        key: KEY,
        node: shown,
        onMessageSubagent: send,
        createOperationId: operationId,
      });
      return null;
    }

    const step = (change: () => void): Promise<void> =>
      act(async () => {
        change();
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      });
    const show = (
      status: SubagentStatus,
      control?: AgentDelegationSnapshot['control'],
    ): Promise<void> =>
      step(() => root.render(<Box shown={node(status, control)} />));
    const queue = (key = KEY): readonly SubagentQueuedDraft[] =>
      getSubagentComposerDraft(key).queue;
    const texts = (): (string | undefined)[] =>
      sent.map(({ message }) => message);
    const heldTexts = (): string[] =>
      queue()
        .filter(
          ({ state, error }) =>
            state === 'failed' && error === SUBAGENT_QUEUE_HELD_BY_STOP_LABEL,
        )
        .map(({ text }) => text);
    const firstId = (): string => {
      const [first] = queue();
      if (!first) throw new Error('The message box is empty.');
      return first.id;
    };

    beforeEach(() => {
      sent = [];
      entries = [];
      releaseTree = undefined;
      answer = (): Promise<SubagentMessageResult> =>
        Promise.resolve({ ok: true });
      answerStop = (): Promise<{ ok: true }> => Promise.resolve({ ok: true });
      useSubagentComposerStore.setState({ drafts: {} });
      resetSubagentTreeStoreForTests();
      api = Object.getOwnPropertyDescriptor(window, 'api');
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          managedDelegation: {
            stop: () => answerStop(),
            stopAll: () => answerStop(),
            tree: () => Promise.resolve({ ok: true, entries }),
          },
        },
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      releaseTree?.();
      resetSubagentTreeStoreForTests();
      useSubagentComposerStore.setState({ drafts: {} });
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
    });

    it.each(STOPS)(
      '%s keeps a queued message in the box when the run ends as completed, and only the person sends it',
      async (_name, stop) => {
        await show('running');
        await step(() => actions.submit('And the tests?'));
        const stopped = Promise.withResolvers<{ ok: true }>();
        const atStop: string[][] = [];
        answerStop = (): Promise<{ ok: true }> => {
          atStop.push(heldTexts());
          return stopped.promise;
        };
        let pressed: Promise<unknown> = Promise.resolve();
        await step(() => {
          pressed = stop();
        });
        expect(atStop).toEqual([['And the tests?']]);
        await show('completed');
        expect(sent).toEqual([]);
        await step(() => stopped.resolve({ ok: true }));
        await pressed;
        await show('completed');
        expect(sent).toEqual([]);
        expect(heldTexts()).toEqual(['And the tests?']);

        await step(() => actions.retryDraft(firstId()));
        expect(sent).toMatchObject([
          { operation: 'follow_up', message: 'And the tests?' },
        ]);
        expect(queue()).toEqual([]);
        await show('running');
        await show('completed');
        expect(sent).toHaveLength(1);
      },
    );

    it.each(['queued', 'typed'] as const)(
      'a %s message that goes out just before the Stop and finds the delegate busy is not sent again by itself',
      async (kind) => {
        const busy = Promise.withResolvers<SubagentMessageResult>();
        answer = (): Promise<SubagentMessageResult> => busy.promise;
        if (kind === 'queued') {
          await show('running');
          await step(() => actions.submit('And the tests?'));
          await show('completed');
        } else {
          await show('completed');
          await step(() => actions.submit('And the tests?'));
        }
        expect(texts()).toEqual(['And the tests?']);
        await step(() => {
          void requestManagedDelegationStop(TARGET, DELEGATE);
        });
        await step(() =>
          busy.resolve({ ok: false, code: 'busy', error: 'Wait.' }),
        );
        await show('running');
        await show('completed');
        expect(sent).toHaveLength(1);
        expect(heldTexts()).toEqual(['And the tests?']);
      },
    );

    it('a queued message whose interrupt is under way at the Stop stays in the box', async () => {
      await show('running');
      await step(() => actions.submit('And the tests?'));
      const interrupted = Promise.withResolvers<SubagentMessageResult>();
      answer = (): Promise<SubagentMessageResult> => interrupted.promise;
      await step(() => actions.interruptDraft(firstId()));
      await step(() => {
        void requestManagedDelegationStop(TARGET, DELEGATE);
      });
      await step(() => interrupted.resolve({ ok: true }));
      await show('completed');
      expect(sent.map(({ operation }) => operation)).toEqual(['interrupt']);
      expect(heldTexts()).toEqual(['And the tests?']);
    });

    it('Interrupt on a message that a Stop held sends it once the delegate has ended', async () => {
      await show('running');
      await step(() => actions.submit('And the tests?'));
      await step(() => {
        void requestManagedDelegationStop(TARGET, DELEGATE);
      });
      await show('completed');
      expect(heldTexts()).toEqual(['And the tests?']);
      await step(() => actions.interruptDraft(firstId()));
      expect(sent).toMatchObject([
        { operation: 'follow_up', message: 'And the tests?' },
      ]);
      expect(queue()).toEqual([]);
    });

    it('Try again after a refused interrupt sends the message once the delegate has ended', async () => {
      await show('running');
      await step(() => actions.submit('And the tests?'));
      answer = (): Promise<SubagentMessageResult> =>
        Promise.resolve({
          ok: false,
          code: 'invalid_request',
          error: 'Only a preparing or running child can be interrupted.',
        });
      await step(() => actions.interruptDraft(firstId()));
      await show('completed');
      expect(sent.map(({ operation }) => operation)).toEqual(['interrupt']);
      answer = (): Promise<SubagentMessageResult> =>
        Promise.resolve({ ok: true });
      await step(() => actions.retryDraft(firstId()));
      expect(sent.slice(1)).toMatchObject([
        { operation: 'follow_up', message: 'And the tests?' },
      ]);
      expect(queue()).toEqual([]);
    });

    it('an interrupt that found the delegate busy sends its message once the delegate has ended', async () => {
      await show('running');
      await step(() => actions.submit('And the tests?'));
      answer = (): Promise<SubagentMessageResult> =>
        Promise.resolve({ ok: false, code: 'busy', error: 'Wait.' });
      await step(() => actions.interruptDraft(firstId()));
      answer = (): Promise<SubagentMessageResult> =>
        Promise.resolve({ ok: true });
      await show('completed');
      expect(sent.map(({ operation }) => operation)).toEqual([
        'interrupt',
        'follow_up',
      ]);
      expect(queue()).toEqual([]);
    });

    it('a message written after the Stop goes out, and the older one waits for the person', async () => {
      await show('running');
      await step(() => actions.submit('And the tests?'));
      await step(() => {
        void requestManagedDelegationStop(TARGET, DELEGATE);
      });
      await step(() => actions.submit('And the docs?'));
      expect(sent).toEqual([]);
      await show('completed');
      expect(texts()).toEqual(['And the docs?']);
      await show('running');
      await show('completed');
      await step(() => actions.submit('And the changelog?'));
      expect(texts()).toEqual(['And the docs?', 'And the changelog?']);
      expect(heldTexts()).toEqual(['And the tests?']);
    });

    it('a Stop also holds the messages for the delegates below it, and no others', async () => {
      entries = [
        entry(DELEGATE),
        entry(INNER, { parentDelegationId: DELEGATE }),
        entry(OTHER),
      ];
      await step(() => {
        releaseTree = acquireSubagentTree(SCOPE, ROOT);
      });
      expect(getSubagentTreeSnapshot(SCOPE, ROOT).tree?.nodes.size).toBe(3);
      for (const id of [INNER, OTHER])
        useSubagentComposerStore
          .getState()
          .enqueueDraft(subagentDraftKey(ROOT, id), 'And the tests?');
      await requestManagedDelegationStop(TARGET, DELEGATE);
      expect(queue(subagentDraftKey(ROOT, INNER))).toMatchObject([
        { state: 'failed', error: SUBAGENT_QUEUE_HELD_BY_STOP_LABEL },
      ]);
      expect(queue(subagentDraftKey(ROOT, OTHER))).toMatchObject([
        { state: 'queued' },
      ]);
    });

    it('the box waits no longer for an accepted message whose command failed', async () => {
      await show('completed');
      await step(() => actions.submit('And the tests?'));
      await step(() => actions.submit('And the docs?'));
      const control = {
        operationId: 'operation-1',
        operation: 'follow_up',
      } as const;
      await show('completed', { ...control, status: 'accepted' });
      expect(texts()).toEqual(['And the tests?']);
      await show('completed', { ...control, status: 'failed' });
      expect(texts()).toEqual(['And the tests?', 'And the docs?']);
      expect(queue()).toEqual([]);
    });

    it("the subagent tree changes when only a delegate's command fails", () => {
      const fingerprint = (status: 'accepted' | 'failed'): string =>
        subagentTreeInputFingerprint(
          buildDesktopSubagentTreeInput({
            root: { id: ROOT, title: 'Chat' },
            managedEntries: [
              entry(DELEGATE, {
                control: {
                  operationId: 'operation-1',
                  operation: 'follow_up',
                  status,
                },
              }),
            ],
            loaded: { managed: [], claudeNative: [], codexNative: [] },
          }),
        );
      expect(fingerprint('failed')).not.toBe(fingerprint('accepted'));
    });
  });
}
