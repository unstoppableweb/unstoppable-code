import { readWorkStartToolCall } from '../work-start-tool-call';

// A message a Bot hands to an existing chat gets the same inline work card
// as a new chat (CAN-8936). The card reads the send's AcceptedInputReceipt:
// the target chat's canonical address, and started with messageId or queued
// with queuedMessageId.

const NAMESPACE = 'canopy';
const DISPATCH = `mcp__${NAMESPACE}__DispatchAction`;

function call(
  action: Record<string, unknown>,
  receipt: unknown,
): ReturnType<typeof readWorkStartToolCall> {
  return readWorkStartToolCall(
    DISPATCH,
    JSON.stringify({ action }),
    { output: JSON.stringify(receipt), isError: false },
    NAMESPACE,
  );
}

const PROJECT_SEND = {
  type: 'projects.send_message',
  projectId: 'project-1',
  taskId: 'fossa',
  chatId: 'chat-from-input',
  text: 'Please review the latest changes.\nThen open a PR.',
};

const BOT_SEND = {
  type: 'bots.send_message',
  botId: 'bot-1',
  taskId: 'entry-1',
  chatId: 'primary',
  text: 'Summarize what changed today.',
};

describe('a message sent to an existing chat shows a work card', () => {
  it('projects.send_message started: the chat the receipt names, titled from the message', () => {
    const work = call(PROJECT_SEND, {
      ok: true,
      result: {
        address: {
          projectId: 'project-1',
          taskId: 'worktree-uuid-1',
          chatId: 'chat-1',
        },
        acceptedAt: '2026-12-03T10:00:00.000Z',
        disposition: 'started',
        messageId: 'message-1',
        watcherReceipts: [],
      },
    });
    expect(work).toMatchObject({
      kind: 'chat',
      actionType: 'projects.send_message',
      title: 'Please review the latest changes.',
      projectId: 'project-1',
      botId: null,
      taskId: 'worktree-uuid-1',
      chatId: 'chat-1',
      receiptStatus: 'started',
    });
  });

  it('projects.send_message queued: shows as queued', () => {
    const work = call(PROJECT_SEND, {
      address: {
        projectId: 'project-1',
        taskId: 'worktree-uuid-1',
        chatId: 'chat-1',
      },
      acceptedAt: '2026-12-03T10:00:00.000Z',
      disposition: 'queued',
      queuedMessageId: 'queue-row-1',
      watcherReceipts: [],
    });
    expect(work).toMatchObject({
      kind: 'chat',
      projectId: 'project-1',
      taskId: 'worktree-uuid-1',
      chatId: 'chat-1',
      receiptStatus: 'queued',
    });
  });

  it("bots.send_message started: the Bot's chat the receipt resolved", () => {
    const work = call(BOT_SEND, {
      ok: true,
      result: {
        address: { botId: 'bot-1', taskId: 'home', chatId: 'primary-tab-1' },
        acceptedAt: '2026-12-03T10:00:00.000Z',
        disposition: 'started',
        messageId: 'message-2',
        watcherReceipts: [],
      },
    });
    expect(work).toMatchObject({
      kind: 'chat',
      actionType: 'bots.send_message',
      title: 'Summarize what changed today.',
      botId: 'bot-1',
      taskId: 'home',
      chatId: 'primary-tab-1',
      receiptStatus: 'started',
    });
  });

  it('bots.send_message queued: shows as queued', () => {
    const work = call(
      { ...BOT_SEND, chatId: 'chat-2' },
      {
        ok: true,
        result: {
          address: { botId: 'bot-1', taskId: 'entry-1', chatId: 'chat-2' },
          acceptedAt: '2026-12-03T10:00:00.000Z',
          disposition: 'queued',
          queuedMessageId: 'queue-row-2',
          watcherReceipts: [],
        },
      },
    );
    expect(work).toMatchObject({
      kind: 'chat',
      botId: 'bot-1',
      taskId: 'entry-1',
      chatId: 'chat-2',
      receiptStatus: 'queued',
    });
  });

  it('a refused send shows no card', () => {
    expect(
      readWorkStartToolCall(
        DISPATCH,
        JSON.stringify({ action: PROJECT_SEND }),
        { output: 'Self-send is rejected.', isError: true },
        NAMESPACE,
      ),
    ).toBeNull();
  });
});
