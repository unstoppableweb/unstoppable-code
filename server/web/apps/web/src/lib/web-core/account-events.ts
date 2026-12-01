// ---------------------------------------------------------------------------
// Account-wide events over the web core (CAN-6113, CAN-6111):
// `core.events.subscribe` for the `core.workspace` and `core.chat.attention`
// families, the web core form of `/api/cloud/workspaces/stream`.
//
// Items are the caller's own realtime rows (their USER bucket, as the stream
// route reads it): `cloud.workspace` becomes `core.workspace.changed` and
// `cloud.attention` becomes `core.chat.attention.changed`. The cursor is the
// row id under its own epoch, so a page that listed its projection at a
// realtime cursor resumes from that same id. Rows are kept until their
// account or organization is purged, so a resume never needs a snapshot;
// only a cursor of another epoch does. A cursorless open starts at the head.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CHAT_ATTENTION_CHANGED_EVENT,
  CORE_CHAT_ATTENTION_EVENT_FAMILY,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  CORE_WORKSPACE_CHANGED_EVENT,
  CORE_WORKSPACE_EVENT_FAMILY,
  CoreChatAttentionChangedPayloadSchema,
  type CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import type { RealtimeEventType } from '@canopy/protocol/realtime';
import type { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import type { RealtimeRow } from '@/lib/realtime/sse-core';
import { ACCOUNT_EVENTS_CURSOR_EPOCH } from '@/lib/web-core/account-event-cursor';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  refuse,
  unservedScope,
  type WebCoreStreamFrame,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';

const log = loggerFor('web-core');

const SUBSCRIBE = CORE_TRANSPORT_STREAM_DEFINITIONS['core.events.subscribe'];
type SubscribeParams = z.output<typeof SUBSCRIBE.params>;
type Item = Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;

export { ACCOUNT_EVENTS_CURSOR_EPOCH };
const DEFAULT_MAX_IN_FLIGHT = 256;
const PAGE = 100;
/** A missed NOTIFY still arrives within this, as the stream route's catch-up. */
const POLL_MS = 25_000;

/** Each served family (or one of its event names) and the rows it reads. */
const FAMILY_TYPES: ReadonlyMap<string, RealtimeEventType> = new Map([
  [CORE_WORKSPACE_EVENT_FAMILY, 'cloud.workspace'],
  [CORE_WORKSPACE_CHANGED_EVENT, 'cloud.workspace'],
  [CORE_CHAT_ATTENTION_EVENT_FAMILY, 'cloud.attention'],
  [CORE_CHAT_ATTENTION_CHANGED_EVENT, 'cloud.attention'],
]);

/** Whether every requested family is one this source serves. */
export function isAccountSubscription(families: readonly string[]): boolean {
  return families.every((family) => FAMILY_TYPES.has(family));
}

/** The caller's realtime rows; tests inject a stand-in. */
export interface AccountEventSource {
  /** The newest row id of `types` in the user's bucket, or 0. */
  head(userId: number, types: readonly RealtimeEventType[]): Promise<number>;
  /** Up to `limit` rows of `types` after `after`, in id order. */
  rows(
    userId: number,
    types: readonly RealtimeEventType[],
    after: number,
    limit: number,
  ): Promise<readonly RealtimeRow[]>;
  /** Wakes `next` on the user's next realtime row (or a poll). */
  watch(userId: number): {
    next(signal: AbortSignal): Promise<void>;
    close(): void;
  };
}

const at = (sequence: number): CanopyStreamCursor => ({
  daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH,
  sequence,
});

function typesOf(families: readonly string[]): RealtimeEventType[] {
  const types = new Set<RealtimeEventType>();
  for (const family of families) {
    const type = FAMILY_TYPES.get(family);
    if (type !== undefined) types.add(type);
  }
  return [...types];
}

function workspaceScope(
  session: WebCoreSession,
  scope: SubscribeParams['scope'],
): string | null {
  const refusal = unservedScope(session, scope, ['workspaceId']);
  if (refusal) throw refusal;
  return scope?.workspaceId ?? null;
}

export async function openAccountEvents(
  source: AccountEventSource,
  session: WebCoreSession,
  params: SubscribeParams,
): Promise<WebCoreStreamStart> {
  workspaceScope(session, params.scope);
  const maxInFlight = params.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const cursor = params.cursor ?? null;
  if (cursor === null) {
    // From now, as the stream route's first connect does.
    const head = await source.head(session.user.id, typesOf(params.families));
    return { from: at(head), acceptedCursor: null, maxInFlight };
  }
  if (cursor.daemonEpoch !== ACCOUNT_EVENTS_CURSOR_EPOCH)
    throw refuse(
      'failed_precondition',
      'The cursor is from another core epoch.',
      {
        code: 'core.events.snapshotRequired',
        retry: { kind: 'after_refresh', resource: 'core.workspace.list' },
      },
    );
  if (!Number.isSafeInteger(cursor.sequence))
    throw refuse('invalid_argument', 'The cursor sequence is out of range.');
  return { from: cursor, acceptedCursor: cursor, maxInFlight };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The row as a catalog item, or null for a row this stream cannot read. */
export function accountEventItem(row: RealtimeRow): Item | null {
  const { payload } = row;
  if (!isRecord(payload)) return null;
  const { workspaceId, chatId } = payload;
  if (typeof workspaceId !== 'string' || workspaceId === '') return null;
  const cursor = at(row.id);
  const occurredAt = row.occurred_at.toISOString();
  const item = (
    name: string,
    scope: Readonly<Record<string, string>>,
    body: Readonly<Record<string, string | null>>,
  ): Item => ({
    kind: 'item',
    cursor,
    itemId: row.event_id,
    occurredAt,
    item: {
      cursor,
      eventId: row.event_id,
      name,
      scope,
      occurredAt,
      payload: body,
    },
  });
  if (row.type === 'cloud.workspace')
    return item(
      CORE_WORKSPACE_CHANGED_EVENT,
      { workspaceId },
      typeof chatId === 'string' && chatId !== '' ? { chatId } : {},
    );
  if (
    row.type !== 'cloud.attention' ||
    typeof chatId !== 'string' ||
    chatId === ''
  )
    return null;
  const parsed = CoreChatAttentionChangedPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  const { interactionId, kind, state, expiresAt } = parsed.data;
  return item(
    CORE_CHAT_ATTENTION_CHANGED_EVENT,
    { workspaceId, chatId },
    { interactionId, kind, state, expiresAt },
  );
}

export async function* accountEventFrames(
  source: AccountEventSource,
  context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
  },
): AsyncGenerator<WebCoreStreamFrame> {
  const stored = SUBSCRIBE.params.safeParse(context.params);
  if (!stored.success)
    throw refuse('internal', 'The subscription params are unreadable.');
  const workspaceId = workspaceScope(context.session, stored.data.scope);
  const types = typesOf(stored.data.families);
  const userId = context.session.user.id;
  let last = context.from.sequence;
  // Registered before the first read, so a row committed in between wakes it.
  const watch = source.watch(userId);
  try {
    while (!context.signal.aborted) {
      const rows = await source.rows(userId, types, last, PAGE);
      for (const row of rows) {
        if (context.signal.aborted) return;
        last = row.id;
        if (
          workspaceId !== null &&
          isRecord(row.payload) &&
          row.payload.workspaceId !== workspaceId
        )
          continue;
        const item = accountEventItem(row);
        if (item === null)
          log.warn('web core account event unreadable', { type: row.type });
        else yield item;
      }
      if (rows.length < PAGE) await watch.next(context.signal);
    }
  } finally {
    watch.close();
  }
}

/** The user's own realtime bucket, as `/api/cloud/workspaces/stream` reads it. */
const ownerScope = (userId: number) =>
  ({ kind: 'owner', ownerType: 'USER', ownerUserId: userId }) as const;

/** The realtime table, with Prisma loaded only when a stream runs. */
export const REALTIME_ACCOUNT_EVENTS: AccountEventSource = {
  head: async (userId, types) =>
    (await import('@/lib/realtime/sse-core')).readRealtimeHeadSequence(
      ownerScope(userId),
      { type: types },
    ),
  rows: async (userId, types, after, limit) =>
    (await import('@/lib/realtime/sse-core')).readRowsSince(
      ownerScope(userId),
      after,
      limit,
      { type: types },
    ),
  watch(userId) {
    let woken = false;
    let wake: (() => void) | null = null;
    const subscriber = {
      scopeKey: '',
      wake: (): void => {
        woken = true;
        wake?.();
      },
    };
    let closed = false;
    const registry = import('@/lib/realtime/subscriber-registry');
    const registered = registry.then(async (module) => {
      subscriber.scopeKey = module.scopeKey(ownerScope(userId));
      if (!closed) await module.registerSubscriber(subscriber);
      // A row committed while registering sent its NOTIFY to no one.
      subscriber.wake();
    });
    // Without a subscriber (a full bucket) the poll still delivers.
    registered.catch((error: unknown) =>
      log.warn('web core account events poll only', { error }),
    );
    return {
      next: (signal) =>
        new Promise<void>((resolve) => {
          // A latched wake (registration latches one) returns before any timer.
          if (woken || signal.aborted) {
            woken = false;
            return resolve();
          }
          const done = (): void => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            wake = null;
            woken = false;
            resolve();
          };
          const timer = setTimeout(done, POLL_MS);
          wake = done;
          signal.addEventListener('abort', done, { once: true });
        }),
      close: () => {
        closed = true;
        // Also after a failed registration, which may have joined the bucket.
        void registered
          .catch(() => undefined)
          .then(() => registry)
          .then((module) => module.deregisterSubscriber(subscriber))
          .catch(() => undefined);
      },
    };
  },
};
