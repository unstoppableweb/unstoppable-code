import {
  runConversationHostConformance,
  type ConversationConformanceHost,
} from '@canopy/app-state/conversation/conformance';
import type { ConversationPresentationView } from '../../conversation-host-binding';
import {
  V2_REQUEST_ID,
  V2_SESSION_ID,
  V2_TURN_ID,
  V2_USER_MESSAGE_ID,
  v2Message,
  v2Turn,
} from '../../transport/fixtures/conversation-v2';
import type {
  ConversationMessage,
  ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import { projectConversationV2Presentation } from '../presentation';
import { initialConversationV2State } from '../reducer';
import type { ConversationV2State } from '../types';

// Web host fixture: the real v2 engine state and presentation projection
// over the Core v2 wire fixture, read by the shared bridge.

const SOURCE_KEY = 'turn-source-1';

const routing = {
  identity: {
    accountKey: 'web-account',
    authGeneration: 'web-auth-1',
    localChatId: 'cloud:chat-1',
    externalChatId: 'chat-1',
    workspaceLocalId: 'cloud:workspace-1',
    worktreeLocalId: 'cloud:worktree-1',
  },
  draft: '',
};

function turn(status: ConversationTurn['status']): ConversationTurn {
  return {
    ...v2Turn,
    status,
    inferenceRunId: 'inference-1',
    startedAt: '2026-10-29T12:00:00.000Z',
    ...(status === 'RUNNING'
      ? {}
      : { completedAt: '2026-10-29T12:01:00.000Z' }),
  };
}

function userMessage(prompt: string): ConversationMessage {
  return {
    ...v2Message,
    artifacts: [],
    id: V2_USER_MESSAGE_ID,
    clientRequestId: V2_REQUEST_ID,
    content: prompt,
    turnId: V2_TURN_ID,
  };
}

function assistantMessage(
  content: string,
  contentBlocks?: unknown[],
): ConversationMessage {
  return {
    ...v2Message,
    artifacts: [],
    id: 'assistant-1',
    seq: 2,
    role: 'ASSISTANT',
    clientRequestId: undefined,
    content,
    sourceKey: SOURCE_KEY,
    turnId: V2_TURN_ID,
    ...(contentBlocks === undefined ? {} : { contentBlocks }),
  };
}

function createWebHost(): ConversationConformanceHost {
  const listeners = new Set<() => void>();
  let state: ConversationV2State = {
    ...initialConversationV2State({
      chatId: routing.identity.externalChatId,
      sessionId: V2_SESSION_ID,
      protocolVersion: 2,
      adapter: 'conversation-v2',
      bindingGeneration: 1,
    }),
    status: 'ready',
  };
  let view: ConversationPresentationView = projectConversationV2Presentation(
    state,
    routing,
  );
  const publish = (next: Partial<ConversationV2State>): void => {
    state = { ...state, ...next };
    view = projectConversationV2Presentation(state, routing);
    listeners.forEach((listener) => listener());
  };
  let user: ConversationMessage | null = null;

  return {
    source: {
      open: () => Promise.resolve(),
      close: () => undefined,
      getSnapshot: () => view,
      subscribe(listener): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    startTurn(prompt): void {
      user = userMessage(prompt);
      publish({
        sessionStatus: 'RUNNING',
        messages: [user],
        turns: [turn('RUNNING')],
      });
    },
    reply(text): void {
      publish({
        messages: [...(user === null ? [] : [user]), assistantMessage(text)],
      });
    },
    askUser(question): void {
      publish({
        messages: [
          ...(user === null ? [] : [user]),
          assistantMessage('', [
            {
              type: 'tool_call',
              toolCallId: 'ask-1',
              toolName: 'AskUserQuestion',
            },
          ]),
        ],
        toolActivity: [
          {
            kind: 'call',
            call: {
              sourceKey: SOURCE_KEY,
              toolCallId: 'ask-1',
              toolName: 'AskUserQuestion',
              input: JSON.stringify({ questions: [{ question }] }),
            },
          },
        ],
      });
    },
    endTurn(outcome): void {
      publish({
        sessionStatus: outcome === 'failed' ? 'FAILED' : 'COMPLETED',
        turns: [turn(outcome === 'failed' ? 'FAILED' : 'COMPLETED')],
      });
    },
    revoke(): void {
      publish({ status: 'revoked' });
    },
  };
}

runConversationHostConformance({ describe, it }, 'web host', () =>
  createWebHost(),
);

describe('web host reply text (CAN-6372)', () => {
  it('keeps each text part of a reply apart, as Core flattens them', () => {
    // A GPT (Codex) reply Core stored as three text parts, verbatim from
    // staging: the parts are separate messages, not one stream.
    const view = projectConversationV2Presentation(
      {
        ...initialConversationV2State({
          chatId: routing.identity.externalChatId,
          sessionId: V2_SESSION_ID,
          protocolVersion: 2,
          adapter: 'conversation-v2',
          bindingGeneration: 1,
        }),
        status: 'ready',
        sessionStatus: 'COMPLETED',
        turns: [turn('COMPLETED')],
        messages: [
          userMessage('Ask me Tea or Coffee.'),
          assistantMessage(
            'Quick preference check:Tea or Coffee?\n- Tea\n- CoffeePlease choose Tea or Coffee above.',
            [
              { type: 'text', text: 'Quick preference check:' },
              { type: 'text', text: 'Tea or Coffee?\n- Tea\n- Coffee' },
              { type: 'text', text: 'Please choose Tea or Coffee above.' },
            ],
          ),
        ],
      },
      routing,
    );
    // The reply's own message, without the turn's timer row.
    const reply = view.transcript
      .flatMap((row) => row.projected)
      .filter((message) => message.localMessageId.startsWith('assistant-1:'))
      .map((message) => message.content);
    expect(reply).toEqual([
      'Quick preference check:\n\nTea or Coffee?\n- Tea\n- Coffee\n\nPlease choose Tea or Coffee above.',
    ]);
  });
});
