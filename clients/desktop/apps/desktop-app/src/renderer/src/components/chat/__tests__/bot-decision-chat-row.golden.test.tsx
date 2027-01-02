/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QuestionPrompt } from '@canopy/ui-shared/components/chat/QuestionPrompt';
import { LABS_EXPERIMENTS } from '@canopy/desktop-shared/lib/labs-experiments';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';
import { useChatStore } from '@/stores/chatStore';
import { useBotDecisionRows } from '../bot-decision-rows';
import {
  useComposerQuestionPrompt,
  type ComposerPendingQuestion,
  type ComposerQuestionDelivery,
} from '../useComposerQuestionPrompt';
import {
  segmentCleanSteps,
  type CleanStepSegment,
  type KeepsOwnRow,
} from '../tool-step-groups';
import type { DisplayMessage } from '../types';
import { registerAgentSettingsNoticeSuite } from './agent-settings-notice-suite';
import { registerClaudeProjectServersSuite } from './claude-project-servers-suite';
import { registerMissingPicksSuite } from './missing-picks-suite';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const DECISION_ID = 'bot_decision_11111111-1111-4111-8111-111111111111';

const turn: DisplayMessage = {
  id: 'assistant-1',
  role: 'assistant',
  timestamp: Date.parse('2026-12-25T09:00:00.000Z'),
  blocks: [
    {
      type: 'tool_use',
      toolUseId: 'tool-read',
      toolName: 'Read',
      input: JSON.stringify({ file_path: 'README.md' }),
      result: { output: 'readme', isError: false },
    },
    {
      type: 'tool_use',
      toolUseId: 'tool-decision',
      toolName: 'mcp__canopy_app_advisor__DispatchAction',
      input: JSON.stringify({
        action: { type: 'bots.decision.open', decision: { title: 'Card' } },
      }),
      result: {
        output: JSON.stringify({
          ok: true,
          result: { decision: { decisionId: DECISION_ID } },
        }),
        isError: false,
      },
    },
    { type: 'text', text: 'The card design is waiting for you in Decisions.' },
  ],
};

function setBots(decisionsOn: boolean): void {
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
      [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]: decisionsOn,
    },
  });
}

function rowsOf(): KeepsOwnRow | undefined {
  let captured: KeepsOwnRow | undefined;
  function Probe(): null {
    captured = useBotDecisionRows(undefined);
    return null;
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(<Probe />));
  act(() => root.unmount());
  return captured;
}

function layout(segments: readonly CleanStepSegment[]): string[] {
  return segments.map((segment) =>
    segment.kind === 'steps'
      ? `steps:${segment.steps.map((step) => (step.type === 'tool_use' ? step.toolUseId : step.type)).join(',')}`
      : `row:${segment.message.blocks.map((block) => (block.type === 'tool_use' ? block.toolUseId : block.type)).join(',')}`,
  );
}

describe('A decision a Bot opens shows in the chat, outside the folded work (CAN-11075)', () => {
  it('keeps the opened decision on its own row while other tool calls fold', () => {
    setBots(true);
    expect(layout(segmentCleanSteps([turn], rowsOf()))).toEqual([
      'steps:tool-read',
      'row:tool-decision,text',
    ]);
  });

  it('folds it with the other work when Bot decisions are off', () => {
    setBots(false);
    expect(layout(segmentCleanSteps([turn], rowsOf()))).toEqual([
      'steps:tool-read,tool-decision',
      'row:text',
    ]);
  });
});

const WHY =
  "This Bot can't take the answer now. Answer again when nothing else runs or waits in this chat.";
const ASKED = {
  requestId: 'bot-question-1',
  questions: [{ id: 'q', question: 'Which branch?', options: [] }],
};
const CAN_ANSWER = { chatQuestionAnswer: true, chatSecretAnswers: true };

function Composer({
  asked,
  live,
  delivery,
}: {
  readonly asked: ComposerPendingQuestion;
  readonly live: ReadonlySet<string>;
  readonly delivery?: ComposerQuestionDelivery;
}): React.JSX.Element {
  const { prompt, retry, ...rest } = useComposerQuestionPrompt(
    asked,
    () => undefined,
    delivery,
    live,
    'app-advisor',
    CAN_ANSWER,
  );
  return (
    <QuestionPrompt
      prompt={prompt}
      busy={rest.busy}
      errorKind={rest.errorKind}
      errorReason={rest.errorReason}
      disconnected={rest.disconnected}
      plainTextQuestion={rest.plainTextQuestion}
      onRetry={retry}
      onClose={() => undefined}
      takeText={() => ''}
    >
      <button data-testid="send" onClick={() => prompt.send('Use main')} />
    </QuestionPrompt>
  );
}

describe('An answer a Bot cannot take now (CAN-9905)', () => {
  it('leaves the question open, says why, and sends the same answer again, also after the chat was left', async () => {
    const answers: unknown[] = [];
    let refused = true;
    const before = useChatStore.getState();
    useChatStore.setState({
      pendingQuestions: {
        [ASKED.requestId]: {
          ...ASKED,
          projectId: 'app-advisor',
          worktreeId: 'work',
          chatId: 'chat',
          delivery: 'async',
        } as never,
      },
      dispatchChatCommand: (_scope, command, options) => {
        answers.push(Reflect.get(command, 'answers'));
        options?.onResult?.({
          commandId: 'cmd',
          revision: 1,
          outcome: refused ? 'rejected' : 'applied',
          ...(refused && { reason: WHY }),
        });
        return Promise.resolve(refused ? 'rejected' : 'accepted');
      },
    });
    const live = new Set([ASKED.requestId]);
    const host = document.createElement('div');
    document.body.append(host);
    const part = (name: string): HTMLElement | null =>
      host.querySelector(`[data-testid="${name}"]`);
    const press = (name: string): Promise<void> =>
      act(async () => {
        part(name)?.click();
        await Promise.resolve();
      });
    const open = (): Root => {
      const root = createRoot(host);
      act(() => root.render(<Composer asked={ASKED} live={live} />));
      return root;
    };
    let root = open();
    try {
      await press('send');
      expect(part('chat-question-notice')?.textContent).toContain(WHY);
      expect(host.textContent).toContain('Which branch?');
      act(() => root.unmount());
      root = open();
      expect(part('chat-question-notice')?.textContent).toContain(WHY);
      refused = false;
      await press('chat-question-retry');
      expect(part('chat-question-notice')).toBeNull();
      expect(answers).toEqual([
        [
          {
            questionId: 'q',
            question: 'Which branch?',
            selectedOptions: [],
            freeformText: 'Use main',
          },
        ],
        [
          {
            questionId: 'q',
            question: 'Which branch?',
            selectedOptions: [],
            freeformText: 'Use main',
          },
        ],
      ]);
    } finally {
      act(() => root.unmount());
      host.remove();
      useChatStore.setState(before, true);
    }
  });

  const secretQuestion = (requestId: string): ComposerPendingQuestion => ({
    requestId,
    questions: [
      { id: 'q', question: 'Which token?', options: [], secret: true },
    ],
  });
  interface Chat {
    readonly sent: unknown[];
    readonly part: (name: string) => HTMLElement | null;
    readonly press: (name: string) => Promise<void>;
    readonly type: (text: string) => void;
    readonly show: (live?: ReadonlySet<string>) => void;
    readonly close: () => void;
  }
  const openChats: Chat[] = [];
  const secretChat = (
    requestId: string,
    answer: () => Promise<unknown>,
  ): Chat => {
    const host = document.createElement('div');
    document.body.append(host);
    const asked = secretQuestion(requestId);
    const sent: unknown[] = [];
    const delivery: ComposerQuestionDelivery = {
      answer: (_id, answers) => {
        sent.push(answers);
        return answer();
      },
      dismiss: () => Promise.resolve(),
    };
    let root: Root | undefined;
    const part = (name: string): HTMLElement | null =>
      host.querySelector(`[data-testid="${name}"]`);
    const chat: Chat = {
      sent,
      part,
      press: (name) =>
        act(async () => {
          part(name)?.click();
          await Promise.resolve();
        }),
      type: (text) => {
        const field = part('chat-question-field');
        if (!(field instanceof HTMLInputElement))
          throw new Error('Expected the secret field');
        act(() => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
          )?.set?.call(field, text);
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
      },
      show: (live = new Set([requestId])) => {
        root ??= createRoot(host);
        const shown = root;
        act(() =>
          shown.render(
            <Composer asked={asked} live={live} delivery={delivery} />,
          ),
        );
      },
      close: () => {
        const shown = root;
        root = undefined;
        act(() => shown?.unmount());
      },
    };
    openChats.push(chat);
    chat.show();
    return chat;
  };
  afterEach(() => {
    openChats.splice(0).forEach(({ close }) => close());
    document.body.replaceChildren();
  });

  it('forgets a secret answer that fails after its chat was closed', async () => {
    let fail = (): void => undefined;
    const chat = secretChat(
      'secret-late',
      () =>
        new Promise((_resolve, reject) => {
          fail = (): void => reject(new Error('Not sent.'));
        }),
    );
    chat.type('hunter2');
    await chat.press('send');
    expect(chat.sent).toHaveLength(1);
    chat.close();
    await act(async () => {
      fail();
      await Promise.resolve();
    });
    chat.show();
    expect(chat.part('chat-question-field')).not.toBeNull();
    expect(chat.part('chat-question-notice')).toBeNull();
    expect(chat.part('chat-question-retry')).toBeNull();
  });

  it("keeps a chat's failed secret answer while another chat opens, changes and closes beside it", async () => {
    const refused = (): Promise<never> =>
      Promise.reject(new Error('Not sent.'));
    const first = secretChat('secret-first', refused);
    first.type('hunter2');
    await first.press('send');
    expect(first.part('chat-question-retry')).not.toBeNull();
    const second = secretChat('secret-second', refused);
    expect(first.part('chat-question-retry')).not.toBeNull();
    second.show(new Set(['secret-second', 'secret-later']));
    second.close();
    await first.press('chat-question-retry');
    expect(first.sent).toHaveLength(2);
    expect(first.sent[1]).toEqual(first.sent[0]);
    expect(first.sent[0]).toMatchObject([{ freeformText: 'hunter2' }]);
    expect(first.part('chat-question-retry')).not.toBeNull();
    first.close();
    first.show();
    expect(first.part('chat-question-retry')).toBeNull();
  });
});

registerMissingPicksSuite();
registerAgentSettingsNoticeSuite();
registerClaudeProjectServersSuite();
