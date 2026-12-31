/**
 * @jest-environment node
 */

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/agentic-core/core-facade', () => {
  class CoreApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string,
    ) {
      super(message);
    }
  }
  return { CoreApiError };
});

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  ChatCommandSupersedeLapsedError,
  ChatSendSupersededError,
  ChatSendSupersedePendingError,
  supersedeChatCommand,
  type ChatCommandFenceCore,
  type ChatCommandFenceStore,
} from '../cloud-chat-command-fence';
import { withChatSendFence } from '../cloud-chat-send-fence';

const CHAT = '00000000-0000-4000-8000-0000000000c1';
const COMMAND = '00000000-0000-4000-8000-0000000000d1';

type Fence = ChatCommandFenceCore['fenceConversationCommand'];

function world(...sessions: readonly string[]) {
  const ran = [...sessions];
  let fences: {
    commandId: string;
    attemptId: string;
    state: 'pending' | 'settled' | 'lapsed';
  }[] = [];
  const pending = (commandId: string, attemptId: string) =>
    fences.find(
      (fence) =>
        fence.commandId === commandId &&
        fence.attemptId === attemptId &&
        fence.state === 'pending',
    );
  const store: ChatCommandFenceStore = {
    async begin(_chat, commandId, attemptId) {
      fences.push({ commandId, attemptId, state: 'pending' });
      return true;
    },
    async renew(_chat, commandId, attemptId) {
      return pending(commandId, attemptId) !== undefined;
    },
    async fenceState(_chat, commandId) {
      const states = fences
        .filter((fence) => fence.commandId === commandId)
        .map((fence) => fence.state);
      if (states.includes('settled')) return 'settled';
      return states.includes('pending') ? 'pending' : 'none';
    },
    async release(_chat, commandId, attemptId) {
      fences = fences.filter(
        (fence) =>
          fence.state === 'settled' ||
          fence.commandId !== commandId ||
          fence.attemptId !== attemptId,
      );
    },
    async settle(_chat, commandId, attemptId) {
      const fence = pending(commandId, attemptId);
      if (fence === undefined) return false;
      fence.state = 'settled';
      return true;
    },
    async sessionIds() {
      return [...ran].reverse();
    },
  };
  const accepted = new Map<string, string>();
  const refused = new Set<string>();
  const key = (session: string, command: string) => `${session} ${command}`;
  const fence: Fence = async (_account, sessionId, commandId) => {
    const turnId = accepted.get(key(sessionId, commandId));
    if (turnId !== undefined)
      return { outcome: 'applied', sessionId, turnId, messageId: 'message-1' };
    refused.add(key(sessionId, commandId));
    return { outcome: 'fenced', sessionId };
  };
  const accept = async (sessionId: string, commandId = COMMAND) => {
    const replay = accepted.get(key(sessionId, commandId));
    if (replay !== undefined) return replay;
    if (refused.has(key(sessionId, commandId)))
      throw new CoreApiError(409, 'fenced', 'CONVERSATION_COMMAND_FENCED');
    accepted.set(key(sessionId, commandId), `turn on ${sessionId}`);
    return `turn on ${sessionId}`;
  };
  return {
    accept,
    accepted,
    fence,
    moveTo: (session: string) => ran.push(session),
    lapse: () => fences.forEach((held) => (held.state = 'lapsed')),
    supersede: (through: Fence = fence, commandId = COMMAND) =>
      supersedeChatCommand(
        { chatExternalId: CHAT, accountId: 'account-1', commandId },
        { store, core: { fenceConversationCommand: through } },
      ),
    send: (
      session: () => string,
      beforePost: () => Promise<unknown> = async () => undefined,
      commandId = COMMAND,
    ) =>
      withChatSendFence(
        CHAT,
        (request) =>
          request(async () => {
            await beforePost();
            return accept(session(), commandId);
          }),
        { $executeRaw: async () => 1, $queryRaw: () => Promise.reject() },
        { commandId, store },
      ),
  };
}

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const failing =
  (status: number, code?: string): Fence =>
  async () => {
    throw new CoreApiError(status, 'Core refused', code);
  };

describe('replacing a cloud chat message that may not have been sent', () => {
  it('refuses the message on every session the chat ran on, and again when asked twice', async () => {
    const chat = world('session-1', 'session-2', 'session-3');

    expect(await chat.supersede()).toEqual({ outcome: 'superseded' });
    await expect(chat.send(() => 'session-3')).rejects.toBeInstanceOf(
      ChatSendSupersededError,
    );
    for (const session of ['session-1', 'session-2', 'session-3'])
      await expect(chat.accept(session)).rejects.toMatchObject({ status: 409 });
    expect(await chat.supersede()).toEqual({ outcome: 'superseded' });
  });

  it('says the message was sent when an earlier session took it, and a retry gets that same turn', async () => {
    const chat = world('session-1');
    await chat.send(() => 'session-1');
    chat.moveTo('session-2');

    expect(await chat.supersede()).toEqual({
      outcome: 'applied',
      sessionId: 'session-1',
      turnId: 'turn on session-1',
      messageId: 'message-1',
    });
    expect(await chat.send(() => 'session-1')).toBe('turn on session-1');
  });

  it('stops a message already on its way to the session the chat just moved to', async () => {
    const chat = world('session-1');
    const sending = chat.send(() => 'session-2', chat.supersede);
    chat.moveTo('session-2');

    await expect(sending).rejects.toBeInstanceOf(ChatSendSupersededError);
    expect(chat.accepted.size).toBe(0);
  });

  it('also covers a session the chat moves to while the message is being replaced', async () => {
    const chat = world('session-1');
    const moving: Fence = async (account, session, command) => {
      if (session === 'session-1') chat.moveTo('session-2');
      return chat.fence(account, session, command);
    };

    expect(await chat.supersede(moving)).toEqual({ outcome: 'superseded' });
    await expect(chat.accept('session-2')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('says it cannot tell when a session’s Core is too old to refuse, and lets the message be sent', async () => {
    const chat = world('session-1', 'session-2');
    const old: Fence = (account, session, command) =>
      session === 'session-2'
        ? failing(404)(account, session, command)
        : chat.fence(account, session, command);

    expect(await chat.supersede(old)).toEqual({
      outcome: 'unavailable',
      sessionId: 'session-2',
    });
    await expect(chat.send(() => 'session-1')).rejects.toBeInstanceOf(
      ChatSendSupersedePendingError,
    );
    expect(await chat.send(() => 'session-2')).toBe('turn on session-2');
  });

  it.each(['NOT_FOUND', 'AGENT_SESSION_NOT_FOUND'])(
    'counts a session Core deleted (%s) as one that cannot take the message',
    async (code) => {
      expect(await world('session-1').supersede(failing(404, code))).toEqual({
        outcome: 'superseded',
      });
    },
  );

  it('fails when Core does, leaving the message sendable unless it was already replaced', async () => {
    const chat = world('session-1');
    await expect(chat.supersede(failing(503))).rejects.toMatchObject({
      status: 503,
    });
    expect(await chat.send(() => 'session-1')).toBe('turn on session-1');

    const replaced = world('session-1');
    await replaced.supersede();
    await expect(replaced.supersede(failing(503))).rejects.toMatchObject({
      status: 503,
    });
    await expect(replaced.send(() => 'session-1')).rejects.toBeInstanceOf(
      ChatSendSupersededError,
    );
  });

  it.each([
    ['between sessions', ['session-1', 'session-2']],
    ['after the last one', ['session-1']],
  ])(
    'never says a message was replaced once its hold ran out %s',
    async (_when, sessions) => {
      const chat = world(...sessions);
      const slow: Fence = async (...call) => {
        const receipt = await chat.fence(...call);
        chat.lapse();
        return receipt;
      };

      await expect(chat.supersede(slow)).rejects.toBeInstanceOf(
        ChatCommandSupersedeLapsedError,
      );
      await expect(chat.send(() => 'session-3')).resolves.toBe(
        'turn on session-3',
      );
    },
  );

  it('asks a retry to wait while the message is being replaced, then gives it the turn that was found', async () => {
    const chat = world('session-1', 'session-2');
    await chat.accept('session-1');
    const { open, opened } = gate();
    const superseding = chat.supersede(async (...call) => {
      await opened;
      return chat.fence(...call);
    });
    await expect(chat.send(() => 'session-1')).rejects.toBeInstanceOf(
      ChatSendSupersedePendingError,
    );

    open();
    expect(await superseding).toMatchObject({ outcome: 'applied' });
    expect(await chat.send(() => 'session-1')).toBe('turn on session-1');
  });

  it('keeps the message held when one of two replacements fails', async () => {
    const chat = world('session-1');
    const { open, opened } = gate();
    const second = chat.supersede(async (...call) => {
      await opened;
      return chat.fence(...call);
    });
    await expect(chat.supersede(failing(504))).rejects.toMatchObject({
      status: 504,
    });
    await expect(chat.send(() => 'session-1')).rejects.toBeInstanceOf(
      ChatSendSupersedePendingError,
    );

    open();
    expect(await second).toEqual({ outcome: 'superseded' });
  });

  it('stops the message whichever letter case its id was sent in', async () => {
    const chat = world('session-1');
    const mixed = '00000000-0000-4000-8000-0000000000AB';
    const { open, opened } = gate();
    const sends = [mixed, mixed.toLowerCase()].map((id) =>
      expect(
        chat.send(
          () => 'session-1',
          () => opened,
          id,
        ),
      ).rejects.toBeInstanceOf(ChatSendSupersededError),
    );
    await new Promise((resolve) => setImmediate(resolve));
    await chat.supersede(chat.fence, mixed);
    open();

    await Promise.all(sends);
    expect(chat.accepted.size).toBe(0);
  });
});
