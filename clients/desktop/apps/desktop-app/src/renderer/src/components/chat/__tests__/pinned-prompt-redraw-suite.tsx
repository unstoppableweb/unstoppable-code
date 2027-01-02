import { automationLibraryKey } from '@/lib/workflows/run-feed';
import { projectLibraryRows } from '@/lib/workflows/library-projection';
import { act, type ComponentProps, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import {
  getScheduledMessagesForChat,
  type ScheduledQueuedMessage,
} from '@/lib/worktreeSessionPromptAutomations';
import type { ChatMessage } from '@/stores/chatStore';
import type {
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import type * as ChatMessageItemModule from '../ChatMessageItem';
import { ChatMessageList } from '../ChatMessageList';
import { PinUserMessagesContext } from '../pin-user-messages-context';
import { QueuedMessageBubble } from '../QueuedMessageBubble';
import { scheduledMessageAsQueuedMessage } from '../scheduledMessageAsQueuedMessage';
import type * as TurnGroupRendererModule from '../TurnGroupRenderer';
import type { DisplayMessage, TurnGroup } from '../types';

export const mockTranscriptParts = { areReal: false };
const mockDrawnPrompts: string[] = [];
const mockTurns = new Map<string, TurnGroup>();

jest.mock('../ChatMessageItem', () => {
  const textOf = (message: DisplayMessage): string =>
    message.blocks
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
  return {
    ChatMessageItem: (
      props: ComponentProps<typeof ChatMessageItemModule.ChatMessageItem>,
    ): JSX.Element => {
      if (mockTranscriptParts.areReal) {
        const { ChatMessageItem } =
          jest.requireActual<typeof ChatMessageItemModule>(
            '../ChatMessageItem',
          );
        return <ChatMessageItem {...props} />;
      }
      mockDrawnPrompts.push(props.message.id);
      return <p>{textOf(props.message)}</p>;
    },
  };
});
jest.mock('../TurnGroupRenderer', () => ({
  TurnGroupRenderer: (
    props: ComponentProps<typeof TurnGroupRendererModule.TurnGroupRenderer>,
  ): JSX.Element => {
    if (mockTranscriptParts.areReal) {
      const { TurnGroupRenderer } = jest.requireActual<
        typeof TurnGroupRendererModule
      >('../TurnGroupRenderer');
      return <TurnGroupRenderer {...props} />;
    }
    const { group } = props;
    mockTurns.set(group.userMessage.id, group);
    return (
      <p>
        {group.assistantMessages
          .flatMap((message) => message.blocks)
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('')}
      </p>
    );
  },
}));

const TURNS = 4;
const LATEST = `u${TURNS}`;
const FINISHED = ['u1', 'u2', 'u3'];
const SETTLE_MS = 400;

function conversation(
  changed: Readonly<Record<string, string>> = {},
): ChatMessage[] {
  const say = (
    id: string,
    role: 'user' | 'assistant',
    timestamp: number,
  ): ChatMessage => ({
    id,
    role,
    timestamp,
    blocks: [{ type: 'text', text: changed[id] ?? `Text of ${id}.` }],
  });
  return Array.from({ length: TURNS }, (_, index) => index + 1).flatMap(
    (turn): ChatMessage[] => [
      say(`u${turn}`, 'user', turn * 1_000),
      say(`a${turn}`, 'assistant', turn * 1_000 + 10),
      {
        id: `t${turn}`,
        role: 'system',
        timestamp: turn * 1_000 + 20,
        blocks: [
          {
            type: 'turn_timer',
            startedAt: turn * 1_000,
            completedAt: turn === TURNS ? null : turn * 1_000 + 20,
          },
        ],
      },
    ],
  );
}

const DUE = '2026-12-26T09:00:00.000Z';
const schedule = (
  fields: Partial<ScheduledActivity> = {},
): ScheduledActivity => ({
  version: 1,
  id: 'schedule-1',
  name: 'Scheduled message',
  enabled: false,
  schedule: { kind: 'one_time', runAt: DUE, timezone: 'local' },
  action: {
    type: 'worktree_session_prompt',
    workspaceId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
    prompt: 'Check the build.',
    purpose: 'scheduled_send',
  },
  createdAt: DUE,
  updatedAt: DUE,
  failureCount: 1,
  ...fields,
});

const listed = (
  activity: ScheduledActivity,
  recentRuns: ScheduledActivityRun[] = [],
): ScheduledQueuedMessage[] =>
  getScheduledMessagesForChat({
    activities: [activity],
    workspaceId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
    recentRuns,
  });

const failedWith = (
  lastResult: Partial<NonNullable<ScheduledActivity['lastResult']>> = {},
): ScheduledActivity =>
  schedule({
    lastResult: { status: 'failure', completedAt: DUE, ...lastResult },
  });

const runningRun = (
  result?: ScheduledActivityRun['result'],
): ScheduledActivityRun => ({
  id: 'run-1',
  activityId: 'schedule-1',
  activityName: 'Scheduled message',
  scheduledFor: DUE,
  manual: false,
  status: 'running',
  startedAt: DUE,
  ...(result && { result }),
});

function registerUnsentScheduledMessages(): void {
  describe('scheduled messages that did not reach their chat (CAN-9908)', () => {
    let root: Root;
    let container: HTMLDivElement;
    const onSendNow = jest.fn();
    const onClear = jest.fn();
    const button = (name: string): HTMLButtonElement => {
      const found = container.querySelector<HTMLButtonElement>(
        `[data-testid="scheduled-message-${name}"]`,
      );
      if (!found) throw new Error(`Expected the ${name} button`);
      return found;
    };
    const show = ([message]: ScheduledQueuedMessage[]): void => {
      if (!message) throw new Error('Expected a listed message');
      act(() =>
        root.render(
          <QueuedMessageBubble
            index={0}
            message={scheduledMessageAsQueuedMessage(message)}
            scheduled={{
              automationId: message.automationId,
              activityName: message.activityName,
              scheduledAt: message.scheduledAt,
              turnRunning: true,
              onClear,
              onSendNow,
              unsent: message.unsent,
              waitingLabel: message.waitingLabel,
            }}
          />,
        ),
      );
    };
    beforeEach(() => {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });
    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      onSendNow.mockReset();
      onClear.mockReset();
    });

    it('show when a schedule waits for workflow capacity in the Library', () => {
      const waiting = schedule({
        enabled: true,
        nextRunAt: DUE,
        workflowLimitWait: { scheduledFor: DUE, since: DUE },
      });
      const rowOf = (activity: ScheduledActivity): string | undefined =>
        projectLibraryRows({
          activities: [activity],
          recentRuns: [],
          pipelines: [],
          disabledPipelineIds: new Set(),
          executions: [],
          sharedAutomations: [],
          now: Date.parse(DUE),
          nextRun: () => null,
          projectName: () => undefined,
          botName: () => undefined,
          chatTitle: () => undefined,
        }).find(({ key }) => key === automationLibraryKey(activity.id))
          ?.waitingLabel;
      expect(rowOf(waiting)).toBe('Waiting for other workflows to finish');
      expect(
        rowOf(schedule({ enabled: true, nextRunAt: DUE })),
      ).toBeUndefined();
    });

    it('stay listed with their text and the reason, and are sent only when the person asks', () => {
      const messages = listed(
        failedWith({
          message: 'The target chat is not available.',
          result: { delivery: 'not_sent' },
        }),
      );
      expect(messages).toMatchObject([
        { text: 'Check the build.', scheduledAt: DUE },
      ]);
      show(messages);
      expect(container.textContent).toContain('Check the build.');
      expect(container.textContent).toContain('Not sent');
      expect(container.textContent).toContain(
        'The target chat is not available.',
      );
      expect(onSendNow).not.toHaveBeenCalled();
      act(() => button('send-now').click());
      expect(onSendNow).toHaveBeenCalledTimes(1);
      expect(button('cancel-schedule').textContent).toBe('Remove');
      act(() => button('cancel-schedule').click());
      expect(onClear).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        'may have been sent',
        {
          message: 'The chat cannot be read now.',
          result: {
            delivery: 'unconfirmed' as const,
            attemptedMessageId: 'message-1',
          },
        },
        'May already be in the chat',
        'The chat cannot be read now.',
        'This message may already be in the chat. Sending it now could send a second copy.',
      ],
      [
        'failed before it was recorded what happened to them',
        {},
        'Not known if it was sent',
        'No reason was recorded.',
        'It is not known whether this message was sent when it was due. Sending it now could send a second copy.',
      ],
    ])(
      'that %s are never called unsent, and Send now warns of a second copy first',
      (_what, lastResult, status, reason, warning) => {
        show(listed(failedWith(lastResult)));
        expect(container.textContent).toContain('Check the build.');
        expect(container.textContent).toContain(status);
        expect(container.textContent).toContain(reason);
        const remove = button('cancel-schedule');
        expect(remove.textContent).toBe('Remove');
        for (const said of [
          container.textContent,
          remove.getAttribute('aria-label'),
        ])
          expect(said).not.toMatch(/not sent/i);
        act(() => button('send-now').click());
        expect(onSendNow).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain(warning);
        const confirm = document.querySelector<HTMLButtonElement>(
          '[data-testid="scheduled-message-send-now-confirm"]',
        );
        act(() => confirm?.click());
        expect(onSendNow).toHaveBeenCalledTimes(1);
      },
    );

    it('that an earlier run may have sent stay in doubt when a later one was refused', () => {
      const refused = failedWith({ result: { delivery: 'not_sent' } });
      const earlier = (
        status: 'failure' | 'success',
        result: ScheduledActivityRun['result'],
        startedAt = DUE,
      ): ScheduledActivityRun => ({
        ...runningRun(result),
        status,
        startedAt,
      });
      const doubted = earlier('failure', {
        delivery: 'unconfirmed',
        attemptedMessageId: 'message-1',
      });
      expect(listed(refused, [doubted])).toMatchObject([
        { unsent: { state: 'maybe_sent', attemptedMessageId: 'message-1' } },
      ]);
      expect(listed(refused, [earlier('failure', {})])).toMatchObject([
        { unsent: { state: 'unknown' } },
      ]);
      for (const runs of [
        [],
        [earlier('failure', { delivery: 'not_sent' })],
        [doubted, earlier('success', {}, '2026-12-26T10:00:00.000Z')],
      ])
        expect(listed(refused, runs)).toMatchObject([
          { unsent: { state: 'not_sent' } },
        ]);
    });

    it('that an earlier run may have sent stay in doubt once that run left the list of recent runs', () => {
      const refused = (
        unconfirmedSend?: NonNullable<
          ScheduledActivity['lastResult']
        >['unconfirmedSend'],
      ): ScheduledQueuedMessage[] =>
        listed(
          failedWith({
            result: { delivery: 'not_sent' },
            ...(unconfirmedSend && { unconfirmedSend }),
          }),
        );
      expect(refused()).toMatchObject([{ unsent: { state: 'not_sent' } }]);
      expect(refused({})).toMatchObject([{ unsent: { state: 'unknown' } }]);
      const doubted = refused({
        delivery: 'unconfirmed',
        attemptedMessageId: 'message-1',
      });
      expect(doubted).toMatchObject([
        { unsent: { state: 'maybe_sent', attemptedMessageId: 'message-1' } },
      ]);
      show(doubted);
      act(() => button('send-now').click());
      expect(onSendNow).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain(
        'Sending it now could send a second copy.',
      );
    });

    it('that were being sent when the app closed say their run is paused, and offer no second Send now', () => {
      const paused = {
        pipelineExecutionId: 'execution-1',
        delivery: 'paused' as const,
      };
      const [message] = listed(failedWith(), [runningRun(paused)]);
      expect(message?.unsent).toEqual({
        state: 'paused',
        runId: 'run-1',
        executionId: 'execution-1',
      });
      show(message ? [message] : []);
      expect(container.textContent).toContain('Resume the run');
      expect(button('send-now').disabled).toBe(true);
      expect(button('cancel-schedule').textContent).toBe('Cancel schedule');
    });

    it('show as sending while their run goes on, with no second Send now', () => {
      const [message] = listed(failedWith(), [runningRun()]);
      expect(message?.unsent).toEqual({ state: 'sending', runId: 'run-1' });
      show(message ? [message] : []);
      expect(container.textContent).toContain('Sending');
      expect(button('send-now').disabled).toBe(true);
    });

    it('leave the list once sent, when cancelled, or when a usage limit resume owns them', () => {
      const sent = { userMessageId: 'message-1' };
      const resume = failedWith();
      if (resume.action.type === 'worktree_session_prompt')
        resume.action.purpose = 'usage_limit_resume';
      expect(listed(failedWith({ status: 'success' }))).toEqual([]);
      expect(listed(failedWith({ result: sent }))).toEqual([]);
      expect(listed(failedWith(), [runningRun(sent)])).toEqual([]);
      expect(listed(schedule())).toEqual([]);
      expect(listed(resume)).toEqual([]);
    });
  });
}

export function registerPinnedPromptRedrawSuite(): void {
  registerUnsentScheduledMessages();
  describe('pinned prompts of a long chat (CAN-9913)', () => {
    let root: Root;
    let container: HTMLDivElement;
    let api: PropertyDescriptor | undefined;
    let before: ReadonlyMap<string, TurnGroup>;

    const show = (messages: ChatMessage[]): void =>
      act(() =>
        root.render(
          <CanopyClientProvider client={ipcCanopyClient}>
            <PinUserMessagesContext.Provider value={true}>
              <ChatMessageList
                chatId="chat-9913"
                messages={messages}
                queuedMessages={[]}
                detachedFromWorkspace
              />
            </PinUserMessagesContext.Provider>
          </CanopyClientProvider>,
        ),
      );
    const settle = (): Promise<void> =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      });
    const finishedDrawn = (): string[] => [
      ...new Set(mockDrawnPrompts.filter((id) => id !== LATEST)),
    ];
    const newTurns = (): string[] =>
      FINISHED.filter((id) => mockTurns.get(id) !== before.get(id));

    beforeEach(async () => {
      api = Object.getOwnPropertyDescriptor(window, 'api');
      const bridge = (name = ''): object =>
        new Proxy(() => undefined, {
          get: (_target, key): unknown =>
            key === 'then' ? undefined : bridge(String(key)),
          apply: (): unknown =>
            /^(on[A-Z]|subscribe)/.test(name)
              ? (): void => undefined
              : new Promise(() => undefined),
        });
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: bridge(),
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      show(conversation());
      await settle();
      expect(new Set(mockDrawnPrompts)).toEqual(new Set([...FINISHED, LATEST]));
      expect([...mockTurns.keys()].sort()).toEqual([...FINISHED, LATEST]);
      before = new Map(mockTurns);
      mockDrawnPrompts.length = 0;
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
      mockDrawnPrompts.length = 0;
      mockTurns.clear();
    });

    it('show an edited prompt, and redraw only that one', async () => {
      show(conversation({ u2: 'An edited prompt.' }));
      await settle();
      expect(container.textContent).toContain('An edited prompt.');
      expect(container.textContent).not.toContain('Text of u2.');
      expect(finishedDrawn()).toEqual(['u2']);
      expect(newTurns()).toEqual(['u2']);
    });
  });
}
