/**
 * @jest-environment node
 */
// CAN-6856: superseding a send on a Core deployed before send fences, the
// case every Send again meets until that deploy. The real Core facade talks
// to a stubbed fetch that answers as such a Core does: Nest's stock 404 for
// the unknown fence route, Core's own NOT_FOUND for a session it no longer
// has, and its fence receipts once the route exists.

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { createCoreFacade } from '@/lib/agentic-core/core-facade';
import {
  supersedeChatCommand,
  type ChatCommandFenceStore,
} from '../cloud-chat-command-fence';
import { withChatSendFence, type SendFenceDb } from '../cloud-chat-send-fence';

const BASE = 'http://core.test';
const ACCOUNT = 'core-account-1';
const CHAT = '00000000-0000-4000-8000-0000000000c1';
const ORIGINAL = '00000000-0000-4000-8000-0000000000d1';
const AGAIN = '00000000-0000-4000-8000-0000000000d2';

const core = createCoreFacade({
  baseUrl: BASE,
  authToken: 'token',
  cloudAgentId: 'agent',
});

type CoreAnswer = { readonly status: number; readonly body: unknown };

/** Today's Core: no fence route, so Nest answers its stock 404. */
const routeMissing = (path: string): CoreAnswer => ({
  status: 404,
  body: {
    message: `Cannot POST ${path}`,
    error: 'Not Found',
    statusCode: 404,
  },
});
/** Core's own answer for a session it no longer has. */
const sessionGone: CoreAnswer = {
  status: 404,
  body: { code: 'NOT_FOUND', message: 'Agent session not found' },
};
const fenced = (sessionId: string, clientRequestId: string): CoreAnswer => ({
  status: 200,
  body: { protocolVersion: 2, sessionId, clientRequestId, outcome: 'fenced' },
});

const fencePath = (sessionId: string) =>
  `/context-accounts/${ACCOUNT}/agent-sessions/${sessionId}/conversation/fences`;

/** Stubs fetch with `answer` for each fence request, recording them. */
function stubCore(answer: (sessionId: string, body: unknown) => CoreAnswer) {
  const requests: { sessionId: string; body: unknown }[] = [];
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (url, init): Promise<Response> => {
      const path = new URL(String(url)).pathname;
      const match = /\/agent-sessions\/([^/]+)\/conversation\/fences$/.exec(
        path,
      );
      if (match === null || init?.method !== 'POST')
        throw new Error(`unexpected Core request ${init?.method} ${path}`);
      const sessionId = decodeURIComponent(match[1] ?? '');
      const body: unknown = JSON.parse(String(init.body));
      requests.push({ sessionId, body });
      const reply = answer(sessionId, body);
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'content-type': 'application/json' },
      });
    });
  return requests;
}

/** One chat on `sessions` (current first), with its fence rows. */
function chat(sessions: readonly string[]) {
  const fences: {
    commandId: string;
    attemptId: string;
    superseded: boolean;
  }[] = [];
  const of = (commandId: string) =>
    fences.filter((fence) => fence.commandId === commandId);
  const store: ChatCommandFenceStore = {
    async begin(_chat, commandId, attemptId) {
      fences.push({ commandId, attemptId, superseded: false });
      return true;
    },
    async renew(_chat, commandId, attemptId) {
      return of(commandId).some(
        (fence) => fence.attemptId === attemptId && !fence.superseded,
      );
    },
    async fenceState(_chat, commandId) {
      const mine = of(commandId);
      if (mine.some((fence) => fence.superseded)) return 'settled';
      return mine.length > 0 ? 'pending' : 'none';
    },
    async release(_chat, commandId, attemptId) {
      const index = fences.findIndex(
        (fence) =>
          fence.commandId === commandId &&
          fence.attemptId === attemptId &&
          !fence.superseded,
      );
      if (index >= 0) fences.splice(index, 1);
    },
    async settle(_chat, commandId, attemptId) {
      const fence = of(commandId).find(
        (each) => each.attemptId === attemptId && !each.superseded,
      );
      if (fence === undefined) return false;
      fence.superseded = true;
      return true;
    },
    async sessionIds() {
      return sessions;
    },
  };
  return { store, fences };
}

const admissions: SendFenceDb = {
  $executeRaw: async () => 1,
  $queryRaw: async <T>() => [] as T,
};

/** A send of `commandId` through the real send fence; true once it posted. */
async function sends(store: ChatCommandFenceStore, commandId: string) {
  let posted = false;
  await withChatSendFence(
    CHAT,
    (request) =>
      request(async () => {
        posted = true;
      }),
    admissions,
    { commandId, store },
  );
  return posted;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('superseding a send on a Core without send fences (CAN-6856)', () => {
  it("answers can't fence and leaves Send again exactly as it is today", async () => {
    const requests = stubCore((sessionId) =>
      routeMissing(fencePath(sessionId)),
    );
    const { store, fences } = chat(['session-2', 'session-1']);

    expect(
      await supersedeChatCommand(
        { chatExternalId: CHAT, accountId: ACCOUNT, commandId: ORIGINAL },
        { store, core },
      ),
    ).toEqual({ outcome: 'unavailable', sessionId: 'session-2' });
    // It asked each session's Core once, with the command as sent.
    expect(requests).toEqual([
      { sessionId: 'session-2', body: { clientRequestId: ORIGINAL } },
      { sessionId: 'session-1', body: { clientRequestId: ORIGINAL } },
    ]);
    // Nothing is left behind: no fence refuses the original or reads it as
    // superseded, so its retry replays if Core took it.
    expect(fences).toEqual([]);
    expect(await store.fenceState(CHAT, ORIGINAL)).toBe('none');
    expect(await sends(store, ORIGINAL)).toBe(true);
    // Send again's own command goes as before.
    expect(await sends(store, AGAIN)).toBe(true);
  });

  it("reads Core's NOT_FOUND as a session with nothing to fence, never as a missing route", async () => {
    stubCore((sessionId, body) =>
      sessionId === 'session-1'
        ? sessionGone
        : fenced(
            sessionId,
            (body as { clientRequestId: string }).clientRequestId,
          ),
    );
    const { store } = chat(['session-2', 'session-1']);

    expect(
      await supersedeChatCommand(
        { chatExternalId: CHAT, accountId: ACCOUNT, commandId: ORIGINAL },
        { store, core },
      ),
    ).toEqual({ outcome: 'superseded' });
    expect(await sends(store, ORIGINAL).catch(() => false)).toBe(false);
  });

  it("can't fence when only an earlier session's Core lacks the route", async () => {
    stubCore((sessionId, body) =>
      sessionId === 'session-1'
        ? routeMissing(fencePath(sessionId))
        : fenced(
            sessionId,
            (body as { clientRequestId: string }).clientRequestId,
          ),
    );
    const { store, fences } = chat(['session-2', 'session-1']);

    expect(
      await supersedeChatCommand(
        { chatExternalId: CHAT, accountId: ACCOUNT, commandId: ORIGINAL },
        { store, core },
      ),
    ).toEqual({ outcome: 'unavailable', sessionId: 'session-1' });
    expect(fences).toEqual([]);
  });

  it('fails on a receipt for another command, leaving nothing fenced', async () => {
    stubCore((sessionId) => fenced(sessionId, AGAIN));
    const { store, fences } = chat(['session-1']);

    await expect(
      supersedeChatCommand(
        { chatExternalId: CHAT, accountId: ACCOUNT, commandId: ORIGINAL },
        { store, core },
      ),
    ).rejects.toMatchObject({ status: 502 });
    expect(fences).toEqual([]);
    expect(await sends(store, ORIGINAL)).toBe(true);
  });

  it('supersedes once the route exists, with the same calls', async () => {
    stubCore((sessionId, body) =>
      fenced(sessionId, (body as { clientRequestId: string }).clientRequestId),
    );
    const { store } = chat(['session-2', 'session-1']);

    expect(
      await supersedeChatCommand(
        { chatExternalId: CHAT, accountId: ACCOUNT, commandId: ORIGINAL },
        { store, core },
      ),
    ).toEqual({ outcome: 'superseded' });
    expect(await store.fenceState(CHAT, ORIGINAL)).toBe('settled');
    await expect(sends(store, ORIGINAL)).rejects.toThrow(
      'replaced by a later send',
    );
    expect(await sends(store, AGAIN)).toBe(true);
  });
});
