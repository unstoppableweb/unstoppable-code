// The chat path's module graph loads Prisma; no test here reads it.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
/** The subscriber the realtime watch registers, for the wake test. */
const mockRegistered: { scopeKey: string; wake(): void }[] = [];
const mockListener = { fails: false };
jest.mock('@/lib/realtime/subscriber-registry', () => ({
  scopeKey: () => 'USER:7',
  registerSubscriber: async (subscriber: {
    scopeKey: string;
    wake(): void;
  }) => {
    // Joins the bucket before the listener setup that may fail, as the registry does.
    mockRegistered.push(subscriber);
    if (mockListener.fails) throw new Error('listener down');
  },
  deregisterSubscriber: (subscriber: { scopeKey: string; wake(): void }) =>
    void mockRegistered.splice(mockRegistered.indexOf(subscriber), 1),
}));

import {
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  CanopyEventSchema,
  CoreChatAttentionChangedPayloadSchema,
  CoreWorkspaceChangedPayloadSchema,
} from '@canopy/protocol/canopy-core';
import type { RealtimeEventType } from '@canopy/protocol/realtime';
import type { RealtimeRow } from '@/lib/realtime/sse-core';
import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork';
import {
  subscribeCloudWorkspaceChangesOverWebCore,
  type CloudWorkspaceWebCore,
} from '@/lib/cloud-client/cloud-workspace-changes';
import {
  ACCOUNT_EVENTS_CURSOR_EPOCH,
  accountEventFrames,
  accountEventItem,
  isAccountSubscription,
  openAccountEvents,
  REALTIME_ACCOUNT_EVENTS,
  type AccountEventSource,
} from '../account-events';
import { WEB_CORE_EVENT_HANDLERS } from '../events';
import { WebCoreError } from '../operations';
import { webCoreTestSession } from './outcome';

const SUBSCRIBE = CORE_TRANSPORT_STREAM_DEFINITIONS['core.events.subscribe'];
const FAMILIES = ['core.workspace', 'core.chat.attention'];
const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const OTHER_WORKSPACE = '22222222-2222-4222-8222-222222222222';
const CHAT = '33333333-3333-4333-8333-333333333333';

const row = (
  id: number,
  type: RealtimeEventType,
  payload: unknown,
): RealtimeRow => ({
  id,
  event_id: `event-${id}`,
  type,
  payload,
  occurred_at: new Date('2026-11-10T12:00:00Z'),
});

const attention = (state: 'requested' | 'resolved') => ({
  workspaceId: WORKSPACE,
  chatId: CHAT,
  interactionId: 'interaction-1',
  kind: 'question',
  state,
  expiresAt: state === 'requested' ? '2026-11-10T13:00:00.000Z' : null,
});

/** Rows the source holds, read after the cursor; `wake` releases a waiter. */
function source(initial: RealtimeRow[]): AccountEventSource & {
  readonly reads: { types: readonly RealtimeEventType[]; after: number }[];
  add(next: RealtimeRow): void;
} {
  const rows = [...initial];
  const reads: { types: readonly RealtimeEventType[]; after: number }[] = [];
  let wake: (() => void) | null = null;
  // Latched, as the realtime watch is: a row added before the wait wakes it.
  let woken = false;
  return {
    reads,
    add(next) {
      rows.push(next);
      woken = true;
      wake?.();
    },
    head: async (_userId, types) =>
      Math.max(
        0,
        ...rows.filter((r) => types.includes(r.type)).map((r) => r.id),
      ),
    rows: async (_userId, types, after, limit) => {
      reads.push({ types, after });
      return rows
        .filter((r) => r.id > after && types.includes(r.type))
        .slice(0, limit);
    },
    watch: () => ({
      next: (signal) =>
        new Promise<void>((resolve) => {
          if (woken || signal.aborted) {
            woken = false;
            return resolve();
          }
          wake = () => {
            woken = false;
            resolve();
          };
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      close: () => undefined,
    }),
  };
}

const params = (extra: Record<string, unknown> = {}) =>
  SUBSCRIBE.params.parse({ families: FAMILIES, ...extra });

async function take(
  generator: AsyncGenerator<unknown>,
  count: number,
): Promise<unknown[]> {
  const out: unknown[] = [];
  while (out.length < count) {
    const next = await generator.next();
    if (next.done) break;
    out.push(next.value);
  }
  return out;
}

describe('core.events.subscribe account families on the web core (CAN-6113, CAN-6111)', () => {
  it('serves only the workspace and attention families, alone or together', () => {
    expect(isAccountSubscription(['core.workspace'])).toBe(true);
    expect(isAccountSubscription(['core.chat.attention.changed'])).toBe(true);
    expect(isAccountSubscription(FAMILIES)).toBe(true);
    expect(isAccountSubscription(['core.chat'])).toBe(false);
    expect(isAccountSubscription(['core.workspace', 'core.chat'])).toBe(false);
  });

  it('opens at the head without a cursor, resumes a cursor of its epoch and asks for a snapshot on another', async () => {
    const session = webCoreTestSession(7);
    const held = source([
      row(4, 'cloud.workspace', { workspaceId: WORKSPACE, chatId: CHAT }),
    ]);
    await expect(openAccountEvents(held, session, params())).resolves.toEqual({
      from: { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: 4 },
      acceptedCursor: null,
      maxInFlight: 256,
    });
    const cursor = { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: 2 };
    await expect(
      openAccountEvents(held, session, params({ cursor })),
    ).resolves.toMatchObject({ from: cursor, acceptedCursor: cursor });
    await expect(
      openAccountEvents(
        held,
        session,
        params({ cursor: { daemonEpoch: 'web-core-cursor-1', sequence: 2 } }),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.events.snapshotRequired',
      },
    });
    await expect(
      openAccountEvents(held, session, params({ scope: { chatId: CHAT } })),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
  });

  it("maps the caller's realtime rows to catalog events, in order, then waits for the next", async () => {
    const held = source([
      row(1, 'cloud.workspace', { workspaceId: WORKSPACE, chatId: CHAT }),
      row(2, 'cloud.attention', attention('requested')),
      row(3, 'cloud.attention', { workspaceId: WORKSPACE, chatId: CHAT }),
    ]);
    const controller = new AbortController();
    const frames = accountEventFrames(held, {
      session: webCoreTestSession(7),
      params: params(),
      from: { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: 0 },
      signal: controller.signal,
    });
    const [changed, requested] = await take(frames, 2);
    expect(changed).toMatchObject({
      kind: 'item',
      cursor: { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: 1 },
      item: {
        name: 'core.workspace.changed',
        scope: { workspaceId: WORKSPACE },
        payload: { chatId: CHAT },
      },
    });
    expect(requested).toMatchObject({
      cursor: { sequence: 2 },
      item: {
        name: 'core.chat.attention.changed',
        scope: { workspaceId: WORKSPACE, chatId: CHAT },
        payload: {
          interactionId: 'interaction-1',
          kind: 'question',
          state: 'requested',
          expiresAt: '2026-11-10T13:00:00.000Z',
        },
      },
    });
    // Every item is a catalog event with a payload its schema reads.
    for (const frame of [changed, requested]) {
      const event = CanopyEventSchema.parse(Reflect.get(Object(frame), 'item'));
      const schema =
        event.name === 'core.workspace.changed'
          ? CoreWorkspaceChangedPayloadSchema
          : CoreChatAttentionChangedPayloadSchema;
      expect(schema.safeParse(event.payload).success).toBe(true);
    }
    // Row 3 is unreadable and skipped; the stream then waits for a new row.
    const later = frames.next();
    held.add(row(5, 'cloud.attention', attention('resolved')));
    await expect(later).resolves.toMatchObject({
      value: {
        cursor: { sequence: 5 },
        item: { payload: { state: 'resolved', expiresAt: null } },
      },
    });
    expect(held.reads.at(-1)).toEqual({
      types: ['cloud.workspace', 'cloud.attention'],
      after: 3,
    });
    controller.abort();
    await expect(frames.next()).resolves.toMatchObject({ done: true });
  });

  it('reads only the requested family and the scoped project', async () => {
    const held = source([
      row(1, 'cloud.attention', {
        ...attention('requested'),
        workspaceId: OTHER_WORKSPACE,
      }),
      row(2, 'cloud.attention', attention('requested')),
    ]);
    const controller = new AbortController();
    const frames = accountEventFrames(held, {
      session: webCoreTestSession(7),
      params: params({
        families: ['core.chat.attention'],
        scope: { workspaceId: WORKSPACE },
      }),
      from: { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: 0 },
      signal: controller.signal,
    });
    await expect(take(frames, 1)).resolves.toMatchObject([
      { cursor: { sequence: 2 } },
    ]);
    expect(held.reads[0]?.types).toEqual(['cloud.attention']);
    controller.abort();
  });

  it('leaves a chat subscription on the chat path, which refuses a mix of families', async () => {
    await expect(
      WEB_CORE_EVENT_HANDLERS.open(
        { chat: async () => null },
        webCoreTestSession(7),
        params({
          families: ['core.chat', 'core.workspace'],
          scope: { workspaceId: WORKSPACE, worktreeId: 'w', chatId: CHAT },
        }),
      ),
    ).rejects.toBeInstanceOf(WebCoreError);
  });

  it('the browser reads them over the web core: resumes from the listed cursor, reopens on a new connection, resyncs on snapshotRequired', async () => {
    const opens: Record<string, unknown>[] = [];
    /** Each open's frames, pushed by the test; `end` closes it. */
    const streams: { push(value: unknown): void; end(): void }[] = [];
    const listeners = new Set<() => void>();
    let snapshot = { state: 'online', generation: 1 };
    let refuseNext = false;
    const connection: CloudWorkspaceWebCore = {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      invoker: {
        openStream: async (_method, params) => {
          opens.push(params);
          if (refuseNext) {
            refuseNext = false;
            // The server's own refusal of a cursor it cannot replay from,
            // as the connection rejects the open with it.
            const refusal: unknown = await openAccountEvents(
              source([]),
              webCoreTestSession(7),
              SUBSCRIBE.params.parse({
                families: FAMILIES,
                cursor: { daemonEpoch: 'web-core-realtime-0', sequence: 43 },
              }),
            ).catch((error: unknown) => error);
            if (!(refusal instanceof WebCoreError)) throw refusal;
            throw new CoreCoworkRequestError(refusal.payload);
          }
          const queue: unknown[] = [];
          let waiter:
            | ((value: { done: boolean; value?: unknown }) => void)
            | null = null;
          let ended = false;
          const deliver = (): void => {
            if (!waiter) return;
            const value = queue.shift();
            if (value !== undefined) waiter({ done: false, value });
            else if (ended) waiter({ done: true });
            else return;
            waiter = null;
          };
          streams.push({
            push: (value) => {
              queue.push(value);
              deliver();
            },
            end: () => {
              ended = true;
              deliver();
            },
          });
          return {
            next: () =>
              new Promise((resolve) => {
                waiter = (value) =>
                  resolve(
                    value.done
                      ? { done: true }
                      : { done: false, value: value.value },
                  );
                deliver();
              }),
            close: async () => undefined,
          };
        },
      },
    };
    const created: string[] = [];
    const alerts: unknown[] = [];
    let resyncs = 0;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const close = subscribeCloudWorkspaceChangesOverWebCore({
      connection,
      after: 41,
      onChatCreated: (chatId) => created.push(chatId),
      onAttention: (signal) => alerts.push(signal),
      onResync: () => (resyncs += 1),
      reopenDelayMs: 0,
    });
    await settle();
    expect(opens[0]).toEqual({
      families: ['core.workspace', 'core.chat.attention'],
      scope: {},
      cursor: { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: 41 },
    });
    // What the server sends for these rows, as the client receives it.
    for (const r of [
      row(42, 'cloud.workspace', {
        workspaceId: WORKSPACE,
        chatId: CHAT.toUpperCase(),
      }),
      row(43, 'cloud.attention', attention('requested')),
    ]) {
      const frame = accountEventItem(r);
      streams[0]?.push({
        kind: 'item',
        cursor: frame?.cursor,
        item: frame?.item,
      });
    }
    await settle();
    expect(created).toEqual([CHAT]);
    expect(alerts).toEqual([
      {
        workspaceId: WORKSPACE,
        chatId: CHAT,
        interactionId: 'interaction-1',
        kind: 'question',
        state: 'requested',
        expiresAt: '2026-11-10T13:00:00.000Z',
      },
    ]);
    // The connection drops; the next one reopens after the last item.
    snapshot = { state: 'offline', generation: 1 };
    streams[0]?.end();
    await settle();
    snapshot = { state: 'online', generation: 2 };
    listeners.forEach((listener) => listener());
    await settle();
    expect(opens[1]).toMatchObject({
      cursor: { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: 43 },
    });
    expect(resyncs).toBe(0);
    // The next connection's open is refused: the core cannot replay from
    // there. Reopen from now, and the page reads again.
    refuseNext = true;
    snapshot = { state: 'offline', generation: 2 };
    streams[1]?.end();
    await settle();
    snapshot = { state: 'online', generation: 3 };
    listeners.forEach((listener) => listener());
    await settle();
    await settle();
    await settle();
    expect(opens[2]).toMatchObject({
      cursor: { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: 43 },
    });
    expect(opens[3]).not.toHaveProperty('cursor');
    expect(resyncs).toBe(1);
    close();
  });

  it("wakes on the owner's NOTIFY once registered, and deregisters on close", async () => {
    const watch = REALTIME_ACCOUNT_EVENTS.watch(7);
    const signal = new AbortController().signal;
    // The catch-up after registration: a row committed meanwhile is read.
    await watch.next(signal);
    expect(mockRegistered).toHaveLength(1);
    const waiting = watch.next(signal);
    mockRegistered[0]?.wake();
    await waiting;
    watch.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockRegistered).toHaveLength(0);
  });

  it('returns at once when registration woke it before the wait', async () => {
    const watch = REALTIME_ACCOUNT_EVENTS.watch(7);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockRegistered).toHaveLength(1);
    await watch.next(new AbortController().signal);
    watch.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockRegistered).toHaveLength(0);
  });

  it('deregisters on close after a failed registration', async () => {
    mockListener.fails = true;
    try {
      const watch = REALTIME_ACCOUNT_EVENTS.watch(7);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockRegistered).toHaveLength(1);
      watch.close();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockRegistered).toHaveLength(0);
    } finally {
      mockListener.fails = false;
    }
  });
});
