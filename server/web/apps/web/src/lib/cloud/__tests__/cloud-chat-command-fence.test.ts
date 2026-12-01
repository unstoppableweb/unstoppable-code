/**
 * @jest-environment node
 */
// CAN-6856: superseding a send the composer gave up on. The real
// `supersedeChatCommand` and `withChatSendFence` run over an in-memory chat
// and a Core that takes a fence and an acceptance under one session lock, as
// Agentic Core does, so each test can interleave a send and its supersede
// step by step.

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
  return {
    CoreApiError,
    getCoreFacade: () => {
      throw new Error('tests pass their own Core');
    },
  };
});

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  ChatCommandSupersedeLapsedError,
  ChatSendSupersededError,
  ChatSendSupersedePendingError,
  isCoreCommandFencedError,
  supersedeChatCommand,
  type ChatCommandFenceCore,
  type ChatCommandFenceStore,
} from '../cloud-chat-command-fence';
import { withChatSendFence, type SendFenceDb } from '../cloud-chat-send-fence';

const CHAT = '00000000-0000-4000-8000-0000000000c1';
const ACCOUNT = 'core-account-1';
const COMMAND = '00000000-0000-4000-8000-0000000000d1';

/** The chat's rows: its current session, the sessions it left, its fences. */
function chatRows(current: string) {
  const rows = {
    current,
    left: [] as string[],
    /** One row per supersede attempt, as the table keeps them. */
    fences: [] as {
      commandId: string;
      attemptId: string;
      superseded: boolean;
      lapsed: boolean;
    }[],
    /** Fence writes, Core fence calls and settles, in order. */
    events: [] as string[],
    /** A Core continue or a rebuild: one committed write, as the swap is. */
    move(to: string) {
      rows.left.push(rows.current);
      rows.current = to;
    },
    /** Every pending attempt's lease runs out. */
    lapse() {
      for (const fence of rows.fences)
        if (!fence.superseded) fence.lapsed = true;
    },
  };
  const attempt = (commandId: string, attemptId: string) =>
    rows.fences.find(
      (fence) => fence.commandId === commandId && fence.attemptId === attemptId,
    );
  const store: ChatCommandFenceStore = {
    async begin(_chat, commandId, attemptId) {
      rows.fences.push({
        commandId,
        attemptId,
        superseded: false,
        lapsed: false,
      });
      rows.events.push('fence');
      return true;
    },
    async renew(_chat, commandId, attemptId) {
      const fence = attempt(commandId, attemptId);
      // A lapsed or released lease is never revived.
      if (fence === undefined || fence.superseded || fence.lapsed) return false;
      rows.events.push('fence');
      return true;
    },
    async fenceState(_chat, commandId) {
      const mine = rows.fences.filter((fence) => fence.commandId === commandId);
      if (mine.some((fence) => fence.superseded)) return 'settled';
      return mine.some((fence) => !fence.lapsed) ? 'pending' : 'none';
    },
    async release(_chat, commandId, attemptId) {
      rows.fences = rows.fences.filter(
        (fence) =>
          fence.superseded ||
          fence.commandId !== commandId ||
          fence.attemptId !== attemptId,
      );
    },
    async settle(_chat, commandId, attemptId) {
      const fence = attempt(commandId, attemptId);
      if (fence === undefined || fence.superseded || fence.lapsed) return false;
      fence.superseded = true;
      rows.events.push('settle');
      return true;
    },
    async sessionIds() {
      return [rows.current, ...rows.left];
    },
  };
  return { rows, store };
}

/** The command's fence on the chat, as a send's check reads it. */
const stateOf = (store: ChatCommandFenceStore) =>
  store.fenceState(CHAT, COMMAND);

/** Agentic Core's per-session rule: a fence and an acceptance never both win. */
function fakeCore(
  options: {
    readonly withoutFences?: readonly string[];
    readonly events?: string[];
    /** Holds a session's fence call until released. */
    readonly hold?: { sessionId: string; until: Promise<void> };
  } = {},
) {
  const sessions = new Map<
    string,
    { accepted: Map<string, string>; fenced: Set<string> }
  >();
  const session = (id: string) => {
    let state = sessions.get(id);
    if (!state) {
      state = { accepted: new Map(), fenced: new Set() };
      sessions.set(id, state);
    }
    return state;
  };
  const core: ChatCommandFenceCore & {
    accept(sessionId: string, commandId: string): Promise<string>;
    accepted(sessionId: string): readonly string[];
  } = {
    async fenceConversationCommand(_account, sessionId, commandId) {
      if (options.hold?.sessionId === sessionId) await options.hold.until;
      options.events?.push(`core:${sessionId}`);
      if (options.withoutFences?.includes(sessionId))
        throw new CoreApiError(404, 'Cannot POST');
      const state = session(sessionId);
      const turnId = state.accepted.get(commandId);
      if (turnId !== undefined)
        return {
          outcome: 'applied',
          sessionId,
          turnId,
          messageId: `${turnId}-message`,
        };
      state.fenced.add(commandId);
      return { outcome: 'fenced', sessionId };
    },
    async accept(sessionId, commandId) {
      const state = session(sessionId);
      const turnId = state.accepted.get(commandId);
      if (turnId !== undefined) return turnId;
      if (state.fenced.has(commandId))
        throw new CoreApiError(
          409,
          'superseded',
          'CONVERSATION_COMMAND_FENCED',
        );
      const accepted = `turn-${sessionId}`;
      state.accepted.set(commandId, accepted);
      return accepted;
    },
    accepted(sessionId) {
      return [...session(sessionId).accepted.keys()];
    },
  };
  return core;
}

/** The send fence's admissions always succeed: no archive in these tests. */
const admissions: SendFenceDb = {
  $executeRaw: async () => 1,
  $queryRaw: async <T>() => [] as T,
};

/** A send of COMMAND posting to `session()` through the real send fence. */
function send(
  store: ChatCommandFenceStore,
  core: ReturnType<typeof fakeCore>,
  steps: {
    readonly beforePost?: () => Promise<void>;
    readonly session: () => string;
  },
) {
  return withChatSendFence(
    CHAT,
    (request) =>
      request(async () => {
        // After the fence check, in flight to Core.
        await steps.beforePost?.();
        return core.accept(steps.session(), COMMAND);
      }),
    admissions,
    { commandId: COMMAND, store },
  );
}

function supersede(store: ChatCommandFenceStore, core: ChatCommandFenceCore) {
  return supersedeChatCommand(
    { chatExternalId: CHAT, accountId: ACCOUNT, commandId: COMMAND },
    { store, core },
  );
}

describe('superseding a cloud chat send (CAN-6856)', () => {
  it('fences every session the chat ran on, so the send applies nowhere and its receipt reads superseded', async () => {
    const { rows, store } = chatRows('session-1');
    rows.move('session-2');
    rows.move('session-3');
    const core = fakeCore();

    expect(await supersede(store, core)).toEqual({ outcome: 'superseded' });
    expect(await stateOf(store)).toBe('settled');
    // A send still preparing is refused at its check, before Core.
    await expect(
      send(store, core, { session: () => 'session-3' }),
    ).rejects.toBeInstanceOf(ChatSendSupersededError);
    // A send that got past the check to any session is refused by Core.
    for (const session of ['session-1', 'session-2', 'session-3']) {
      const refused = await core
        .accept(session, COMMAND)
        .catch((error: unknown) => error);
      expect(isCoreCommandFencedError(refused)).toBe(true);
    }
    // Repeating it answers the same.
    expect(await supersede(store, core)).toEqual({ outcome: 'superseded' });
  });

  it('reports a send Core accepted first as applied, and lifts the fence so its retry replays', async () => {
    const { rows, store } = chatRows('session-1');
    const core = fakeCore();
    await send(store, core, { session: () => 'session-1' });
    rows.move('session-2');

    expect(await supersede(store, core)).toEqual({
      outcome: 'applied',
      sessionId: 'session-1',
      turnId: 'turn-session-1',
      messageId: 'turn-session-1-message',
    });
    expect(await stateOf(store)).toBe('none');
    expect(await stateOf(store)).not.toBe('settled');
    // The send's own retry reaches Core again and replays its turn.
    expect(await send(store, core, { session: () => 'session-1' })).toBe(
      'turn-session-1',
    );
  });

  it('a send that continued and passed its check before the fence was written is fenced on the session it moved to', async () => {
    // The bad order: the send continues onto session-2 and checks the fence
    // before supersede writes it; supersede then writes the fence, reads the
    // lineage and fences it; only then does the send post.
    const { rows, store } = chatRows('session-1');
    const core = fakeCore();
    let superseded: Awaited<ReturnType<typeof supersede>> | undefined;
    const sending = send(store, core, {
      session: () => rows.current,
      beforePost: async () => {
        superseded = await supersede(store, core);
      },
    });
    // The send's continue, committed before its check (the invariant).
    rows.move('session-2');
    const refused = await sending.catch((error: unknown) => error);

    expect(superseded).toEqual({ outcome: 'superseded' });
    // Core refused it, and the settled fence makes that refusal definitive.
    expect(refused).toBeInstanceOf(ChatSendSupersededError);
    expect(core.accepted('session-1')).toEqual([]);
    expect(core.accepted('session-2')).toEqual([]);
  });

  it('a send whose check runs after the fence was written is refused before Core, whichever session it moved to', async () => {
    const { rows, store } = chatRows('session-1');
    const core = fakeCore();
    // The send continues onto session-2; supersede runs before its check.
    rows.move('session-2');
    expect(await supersede(store, core)).toEqual({ outcome: 'superseded' });
    // A session the chat moves to after supersede has no Core fence, so
    // only the chat's fence stands between the send and it.
    rows.move('session-3');
    await expect(
      send(store, core, { session: () => rows.current }),
    ).rejects.toBeInstanceOf(ChatSendSupersededError);
    expect(core.accepted('session-3')).toEqual([]);
  });

  it('fences a session the chat moved to while supersede was fencing', async () => {
    const { rows, store } = chatRows('session-1');
    const core = fakeCore();
    let moved = false;
    const fencing: ChatCommandFenceCore = {
      async fenceConversationCommand(account, sessionId, commandId) {
        const receipt = await core.fenceConversationCommand(
          account,
          sessionId,
          commandId,
        );
        // Another tab's continue lands between the first read and the re-read.
        if (!moved) {
          moved = true;
          rows.move('session-2');
        }
        return receipt;
      },
    };

    expect(await supersede(store, fencing)).toEqual({ outcome: 'superseded' });
    const refused = await core
      .accept('session-2', COMMAND)
      .catch((error: unknown) => error);
    expect(isCoreCommandFencedError(refused)).toBe(true);
  });

  it("can't fence on a Core without fences, and lifts the chat's fence so Send again works as before", async () => {
    const { rows, store } = chatRows('session-1');
    rows.move('session-2');
    const core = fakeCore({ withoutFences: ['session-1', 'session-2'] });

    expect(await supersede(store, core)).toEqual({
      outcome: 'unavailable',
      sessionId: 'session-2',
    });
    expect(await stateOf(store)).toBe('none');
    expect(await stateOf(store)).not.toBe('settled');
    // The original goes as it would have without supersede.
    expect(await send(store, core, { session: () => 'session-2' })).toBe(
      'turn-session-2',
    );
  });

  it('treats a session Core no longer has as one with nothing to fence', async () => {
    const { rows, store } = chatRows('session-1');
    rows.move('session-2');
    const core = fakeCore();
    const gone: ChatCommandFenceCore = {
      async fenceConversationCommand(account, sessionId, commandId) {
        if (sessionId === 'session-1')
          throw new CoreApiError(404, 'gone', 'NOT_FOUND');
        return core.fenceConversationCommand(account, sessionId, commandId);
      },
    };

    expect(await supersede(store, gone)).toEqual({ outcome: 'superseded' });
  });

  it('fails on any other Core error, lifting the chat fence it wrote', async () => {
    const { store } = chatRows('session-1');
    const failing: ChatCommandFenceCore = {
      async fenceConversationCommand() {
        throw new CoreApiError(503, 'unavailable');
      },
    };

    await expect(supersede(store, failing)).rejects.toMatchObject({
      status: 503,
    });
    expect(await stateOf(store)).toBe('none');
    expect(await stateOf(store)).not.toBe('settled');
  });

  it('never lifts a fence another supersede settled', async () => {
    const { store } = chatRows('session-1');
    const core = fakeCore();
    expect(await supersede(store, core)).toEqual({ outcome: 'superseded' });
    const failing: ChatCommandFenceCore = {
      async fenceConversationCommand() {
        throw new CoreApiError(503, 'unavailable');
      },
    };

    await expect(supersede(store, failing)).rejects.toMatchObject({
      status: 503,
    });
    expect(await stateOf(store)).toBe('settled');
    await expect(
      send(store, core, { session: () => 'session-1' }),
    ).rejects.toBeInstanceOf(ChatSendSupersededError);
  });
});

// The invariant that makes lifting a fence safe; see the header of
// cloud-chat-command-fence.ts.
describe('the supersede invariant (CAN-6856)', () => {
  it('(1) answers superseded only after every session, read after the fence and read again, refused it in Core', async () => {
    const { rows, store } = chatRows('session-1');
    rows.move('session-2');
    const core = fakeCore({ events: rows.events });

    expect(await supersede(store, core)).toEqual({ outcome: 'superseded' });
    // The fence first, renewed before each Core call, and the settle last.
    expect(rows.events).toEqual([
      'fence',
      'fence',
      'core:session-2',
      'fence',
      'core:session-1',
      'settle',
    ]);
  });

  it('(1) never settles once a session reports the send applied', async () => {
    const { rows, store } = chatRows('session-1');
    const core = fakeCore({ events: rows.events });
    await core.accept('session-1', COMMAND);

    expect(await supersede(store, core)).toMatchObject({ outcome: 'applied' });
    expect(rows.events).not.toContain('settle');
    expect(await stateOf(store)).toBe('none');
  });

  it('(1) never answers superseded once its lease lapsed mid-run, even though a later step would renew it', async () => {
    const { rows, store } = chatRows('session-1');
    rows.move('session-2');
    const core = fakeCore();
    let lapsed = false;
    const lapsing: ChatCommandFenceCore = {
      async fenceConversationCommand(account, sessionId, commandId) {
        const receipt = await core.fenceConversationCommand(
          account,
          sessionId,
          commandId,
        );
        // The lease runs out after the first session, before the second's
        // renewal: a send may have passed meanwhile.
        if (!lapsed) {
          lapsed = true;
          rows.lapse();
        }
        return receipt;
      },
    };

    await expect(supersede(store, lapsing)).rejects.toBeInstanceOf(
      ChatCommandSupersedeLapsedError,
    );
    expect(await stateOf(store)).toBe('none');
    expect(rows.events).not.toContain('settle');
  });

  it('(2) refuses a send only while a supersede runs or once it settled', async () => {
    const { rows, store } = chatRows('session-1');
    const core = fakeCore();
    // Pending: a supersede is running.
    await store.begin(CHAT, COMMAND, 'attempt-1');
    await expect(
      send(store, core, { session: () => 'session-1' }),
    ).rejects.toBeInstanceOf(ChatSendSupersedePendingError);
    // Lapsed: its supersede died, so the fence no longer refuses, and the
    // lease is never renewed again.
    rows.lapse();
    expect(await stateOf(store)).toBe('none');
    expect(await store.renew(CHAT, COMMAND, 'attempt-1')).toBe(false);
    expect(await send(store, core, { session: () => 'session-1' })).toBe(
      'turn-session-1',
    );
  });

  it('(3) tells a retry arriving mid-supersede to retry, never that it was refused, and it replays once supersede finds it applied', async () => {
    const { rows, store } = chatRows('session-1');
    rows.move('session-2');
    let release!: () => void;
    const core = fakeCore({
      hold: {
        sessionId: 'session-1',
        until: new Promise<void>((resolve) => {
          release = resolve;
        }),
      },
    });
    // Core accepted the original on session-1 before the user gave up.
    await core.accept('session-1', COMMAND);
    const superseding = supersede(store, core);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await stateOf(store)).toBe('pending');

    // The original's retry, while supersede waits on session-1's fence.
    const retry = await send(store, core, { session: () => 'session-1' }).catch(
      (error: unknown) => error,
    );
    expect(retry).toBeInstanceOf(ChatSendSupersedePendingError);
    expect(retry).not.toBeInstanceOf(ChatSendSupersededError);

    release();
    expect(await superseding).toMatchObject({ outcome: 'applied' });
    expect(await send(store, core, { session: () => 'session-1' })).toBe(
      'turn-session-1',
    );
  });

  it("(3) answers Core's fenced refusal as retryable unless the chat's fence settled", async () => {
    const { rows, store } = chatRows('session-1');
    rows.move('session-2');
    // A mixed Core: session-1 fences, session-2 has no route, so supersede
    // can't settle and lifts the chat's fence, leaving Core's on session-1.
    const core = fakeCore({ withoutFences: ['session-2'] });
    expect(await supersede(store, core)).toMatchObject({
      outcome: 'unavailable',
    });
    expect(await stateOf(store)).toBe('none');
    const refused = await send(store, core, {
      session: () => 'session-1',
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ChatSendSupersedePendingError);

    // Once a supersede settles, Core's refusal is definitive.
    const settled = chatRows('session-1');
    const fencing = fakeCore();
    expect(await supersede(settled.store, fencing)).toEqual({
      outcome: 'superseded',
    });
    const definitive = await fencing
      .accept('session-1', COMMAND)
      .catch((error: unknown) => error);
    expect(isCoreCommandFencedError(definitive)).toBe(true);
    await expect(
      withChatSendFence(
        CHAT,
        (request) => request(() => fencing.accept('session-1', COMMAND)),
        admissions,
        { commandId: COMMAND, store: settled.store },
      ),
    ).rejects.toBeInstanceOf(ChatSendSupersededError);
  });

  it('(1) and (2) hold across concurrent supersedes of one command: one failing never lifts the fence the other holds', async () => {
    const { rows, store } = chatRows('session-1');
    rows.move('session-2');
    let release!: () => void;
    const core = fakeCore({
      hold: {
        sessionId: 'session-1',
        until: new Promise<void>((resolve) => {
          release = resolve;
        }),
      },
    });
    const failing: ChatCommandFenceCore = {
      async fenceConversationCommand() {
        throw new CoreApiError(504, 'timed out');
      },
    };
    // B fences session-2 and waits on session-1; A, a retry of the same
    // supersede, fails on its first Core call meanwhile.
    const second = supersede(store, core);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(supersede(store, failing)).rejects.toMatchObject({
      status: 504,
    });
    // A lifted only its own fence: B's still refuses the original.
    expect(await stateOf(store)).toBe('pending');
    await expect(
      send(store, core, { session: () => 'session-2' }),
    ).rejects.toBeInstanceOf(ChatSendSupersedePendingError);

    release();
    expect(await second).toEqual({ outcome: 'superseded' });
    expect(await stateOf(store)).toBe('settled');
    await expect(
      send(store, core, { session: () => 'session-2' }),
    ).rejects.toBeInstanceOf(ChatSendSupersededError);
  });

  it('(1) fences Core under the id as given and lowercased, so a mixed-case owner send is refused whichever form it posted', async () => {
    const { rows, store } = chatRows('session-1');
    const core = fakeCore();
    const MIXED = '00000000-0000-4000-8000-0000000000AB';
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached: Promise<void>[] = [];
    // An owner's REST send keeps the id as given; the web core send
    // lowercases it. Both pass their checks before the fence is written,
    // then post once supersede is done.
    const sends = [MIXED, MIXED.toLowerCase()].map((id) => {
      let arrived!: () => void;
      reached.push(
        new Promise<void>((resolve) => {
          arrived = resolve;
        }),
      );
      return withChatSendFence(
        CHAT,
        (request) =>
          request(async () => {
            arrived();
            await released;
            return core.accept('session-1', id);
          }),
        admissions,
        { commandId: id, store },
      ).catch((error: unknown) => error);
    });
    await Promise.all(reached);
    const superseding = supersedeChatCommand(
      { chatExternalId: CHAT, accountId: ACCOUNT, commandId: MIXED },
      { store, core },
    );
    await superseding;
    release();

    expect(await superseding).toEqual({ outcome: 'superseded' });
    for (const refused of await Promise.all(sends))
      expect(refused).toBeInstanceOf(ChatSendSupersededError);
    expect(core.accepted('session-1')).toEqual([]);
    expect(rows.events).toContain('settle');
  });
});
