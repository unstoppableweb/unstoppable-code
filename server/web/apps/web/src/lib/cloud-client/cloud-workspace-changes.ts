// ---------------------------------------------------------------------------
// Cloud workspace change signals for the `/chat` projection.
//
// The owner's `cloud.workspace` realtime stream reports each chat created in
// one of their cloud workspaces, whoever created it (another tab or device,
// the API, or an agent action). A page holds one subscription; it reloads
// its projection, once per burst, only for chats it does not already hold,
// so the page's own creates, which it has patched in, never cost a rebuild.
// The same stream carries `cloud.attention`: a question or approval in one of
// their chats starting or ending (CAN-5656).
// ---------------------------------------------------------------------------

import {
  CoreCoworkRequestError,
  type CoreCoworkInvoker,
} from '@canopy/app-state/core-cowork';
import {
  CORE_CHAT_ATTENTION_CHANGED_EVENT,
  CORE_CHAT_ATTENTION_EVENT_FAMILY,
  CORE_WORKSPACE_CHANGED_EVENT,
  CORE_WORKSPACE_EVENT_FAMILY,
  CoreChatAttentionChangedPayloadSchema,
  type CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import type { CloudAttentionRealtimeSignal } from '@canopy/protocol/realtime';

import { backendApiUrl } from '@/lib/backend-api/base';
import { ACCOUNT_EVENTS_CURSOR_EPOCH } from '@/lib/web-core/account-event-cursor';
import {
  openResilientEventStream,
  type StreamEventSourceLike,
} from '@/lib/realtime/resilient-event-stream';
import { isUuid } from '@/lib/uuid';

/** The subset of `EventSource` the subscription uses; tests inject a stand-in. */
export type CloudWorkspaceEventSourceLike = StreamEventSourceLike;

/**
 * Asks the stream route for its status without keeping the stream: the HTTP
 * status, or `null` when no answer arrived.
 */
type CloudWorkspaceStreamProbe = (url: string) => Promise<number | null>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

interface WorkspaceSignal {
  readonly chatId: string | null;
  readonly sequence: number | null;
}

function parseSignal(data: unknown): WorkspaceSignal | null {
  const envelope = parseEnvelope(data, 'cloud.workspace');
  if (envelope === null) return null;
  const sequence = readSequence(envelope);
  const payload: unknown = envelope.payload;
  const chatId = isRecord(payload) ? payload.chatId : undefined;
  return {
    sequence,
    chatId:
      typeof chatId === 'string' && isUuid(chatId)
        ? chatId.toLowerCase()
        : null,
  };
}

function readSequence(envelope: Record<string, unknown>): number | null {
  return typeof envelope.sequence === 'number' &&
    Number.isSafeInteger(envelope.sequence) &&
    envelope.sequence >= 0
    ? envelope.sequence
    : null;
}

function parseEnvelope(
  data: unknown,
  type: string,
): Record<string, unknown> | null {
  if (typeof data !== 'string') return null;
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    return null;
  }
  return isRecord(envelope) && envelope.type === type ? envelope : null;
}

function parseAttention(
  envelope: Record<string, unknown>,
): CloudAttentionRealtimeSignal | null {
  const payload: unknown = envelope.payload;
  if (!isRecord(payload)) return null;
  const { workspaceId, chatId, interactionId, kind, state, expiresAt } =
    payload;
  if (
    typeof workspaceId !== 'string' ||
    typeof chatId !== 'string' ||
    !isUuid(chatId) ||
    typeof interactionId !== 'string' ||
    interactionId === '' ||
    (kind !== 'question' && kind !== 'approval') ||
    (state !== 'requested' && state !== 'resolved') ||
    (expiresAt !== null && typeof expiresAt !== 'string')
  )
    return null;
  return {
    workspaceId,
    chatId: chatId.toLowerCase(),
    interactionId,
    kind,
    state,
    expiresAt,
  };
}

/**
 * Subscribe to the session user's `cloud.workspace` stream, from `after` (the
 * position the page's projection was listed at) when it is known, so the
 * events since then are replayed first.
 *
 * The stream reopens from the last event it received after any interruption,
 * including an answer the browser gives up on, such as a load balancer's 503
 * during a pod restart (see `openResilientEventStream`). No session, no
 * access, or streams turned off (401, 403, 404) end it. A stream reopened
 * with no position to replay from cannot say what it missed, so it calls
 * `onResync` once it is open. Returns the unsubscribe.
 */
export function subscribeCloudWorkspaceChanges(options: {
  readonly after?: number;
  readonly onChatCreated: (chatExternalId: string) => void;
  /** A question or approval in one of the user's chats started or ended. */
  readonly onAttention?: (signal: CloudAttentionRealtimeSignal) => void;
  readonly onResync?: () => void;
  readonly eventSourceFactory?: (url: string) => CloudWorkspaceEventSourceLike;
  readonly probe?: CloudWorkspaceStreamProbe;
  /** Jitter source in [0, 1]; each pause is between half and all of its step. */
  readonly random?: () => number;
}): () => void {
  let position = options.after;
  const advance = (sequence: number | null): void => {
    if (sequence !== null && (position === undefined || sequence > position))
      position = sequence;
  };
  const { probe, onAttention } = options;
  const stream = openResilientEventStream({
    url: (from) =>
      backendApiUrl(
        `/cloud/workspaces/stream${from === undefined ? '' : `?after=${from}`}`,
      ),
    currentPosition: () =>
      position === undefined ? undefined : String(position),
    on: {
      'cloud.workspace': (event) => {
        const signal = parseSignal(event.data);
        if (signal === null) return;
        advance(signal.sequence);
        if (signal.chatId !== null) options.onChatCreated(signal.chatId);
      },
      'cloud.attention': (event) => {
        const envelope = parseEnvelope(event.data, 'cloud.attention');
        if (envelope === null) return;
        advance(readSequence(envelope));
        const signal = parseAttention(envelope);
        if (signal !== null) onAttention?.(signal);
      },
    },
    ...(options.onResync === undefined ? {} : { onResync: options.onResync }),
    ...(options.eventSourceFactory === undefined
      ? {}
      : { eventSourceFactory: options.eventSourceFactory }),
    ...(probe === undefined
      ? {}
      : {
          probe: async (url: string) => {
            const status = await probe(url);
            return status === null ? null : { status };
          },
        }),
    ...(options.random === undefined ? {} : { random: options.random }),
  });
  return (): void => stream.close();
}

/** The slice of the web core connection the subscription reads. */
export interface CloudWorkspaceWebCore {
  getSnapshot(): { readonly state: string; readonly generation: number };
  subscribe(listener: () => void): () => void;
  readonly invoker: Pick<CoreCoworkInvoker, 'openStream'>;
}

/** A pause between reopens on the same connection, so an ending stream never spins. */
const WEB_CORE_REOPEN_MS = 1_000;

/**
 * The same signals over the web core connection (CAN-6113), behind the
 * web-core flag: `core.events.subscribe` for the `core.workspace` and
 * `core.chat.attention` families, account-wide. Its cursor is the realtime
 * row id, so `after` resumes exactly as on the stream route. Each new
 * connection reopens from the last item; one that cannot say what it missed
 * (no position, or `snapshotRequired`) calls `onResync` once it is open.
 */
export function subscribeCloudWorkspaceChangesOverWebCore(options: {
  readonly connection: CloudWorkspaceWebCore;
  readonly after?: number;
  readonly onChatCreated: (chatExternalId: string) => void;
  readonly onAttention?: (signal: CloudAttentionRealtimeSignal) => void;
  readonly onResync?: () => void;
  readonly reopenDelayMs?: number;
}): () => void {
  const { connection } = options;
  let cursor: CanopyStreamCursor | null =
    options.after === undefined
      ? null
      : { daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH, sequence: options.after };
  let opened = false;
  /** The core could not replay from `cursor`: reopen from now and resync. */
  let lost = false;
  const loseIfSnapshotRequired = (code: unknown): void => {
    if (code !== 'core.events.snapshotRequired') return;
    cursor = null;
    lost = true;
  };
  let closed = false;
  let reading: number | null = null;
  let current: { close(): Promise<void> } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const dispatch = (event: unknown): void => {
    if (!isRecord(event) || !isRecord(event.scope)) return;
    const { workspaceId, chatId } = event.scope;
    if (typeof workspaceId !== 'string') return;
    const payload: unknown = event.payload;
    if (event.name === CORE_WORKSPACE_CHANGED_EVENT) {
      const created = isRecord(payload) ? payload.chatId : undefined;
      if (typeof created === 'string' && isUuid(created))
        options.onChatCreated(created.toLowerCase());
      return;
    }
    if (event.name !== CORE_CHAT_ATTENTION_CHANGED_EVENT) return;
    const parsed = CoreChatAttentionChangedPayloadSchema.safeParse(payload);
    if (typeof chatId !== 'string' || !isUuid(chatId) || !parsed.success)
      return;
    const { interactionId, kind, state, expiresAt } = parsed.data;
    options.onAttention?.({
      workspaceId,
      chatId: chatId.toLowerCase(),
      interactionId,
      kind,
      state,
      expiresAt,
    });
  };

  const read = async (generation: number): Promise<void> => {
    reading = generation;
    let stream: Awaited<
      ReturnType<CloudWorkspaceWebCore['invoker']['openStream']>
    > | null = null;
    try {
      stream = await connection.invoker.openStream('core.events.subscribe', {
        families: [
          CORE_WORKSPACE_EVENT_FAMILY,
          CORE_CHAT_ATTENTION_EVENT_FAMILY,
        ],
        scope: {},
        ...(cursor === null ? {} : { cursor }),
      });
      if (closed) return void stream.close();
      current = stream;
      if ((cursor === null && opened) || lost) options.onResync?.();
      opened = true;
      lost = false;
      for (;;) {
        const next = await stream.next();
        if (next.done || closed) break;
        const frame: unknown = next.value;
        if (!isRecord(frame)) continue;
        if (frame.kind === 'end') {
          if (isRecord(frame.error)) loseIfSnapshotRequired(frame.error.code);
          break;
        }
        if (frame.kind !== 'item' || !isRecord(frame.cursor)) continue;
        const { daemonEpoch, sequence } = frame.cursor;
        if (typeof daemonEpoch === 'string' && typeof sequence === 'number')
          cursor = { daemonEpoch, sequence };
        dispatch(frame.item);
      }
    } catch (error) {
      // The core refuses a cursor it cannot replay from when opening.
      if (error instanceof CoreCoworkRequestError)
        loseIfSnapshotRequired(error.payload.code);
      // Otherwise refused or dropped: the next connection (or the pause) reopens.
    } finally {
      if (current === stream) current = null;
    }
    if (closed) return;
    const snapshot = connection.getSnapshot();
    // Still the same live connection: the stream itself ended, so reopen
    // after a pause. A new connection reopens through `sync`.
    if (snapshot.state === 'online' && snapshot.generation === generation)
      timer = setTimeout(() => {
        timer = undefined;
        if (!closed) void read(generation);
      }, options.reopenDelayMs ?? WEB_CORE_REOPEN_MS);
  };

  const sync = (): void => {
    const { state, generation } = connection.getSnapshot();
    if (closed || state !== 'online' || reading === generation) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    void current?.close();
    void read(generation);
  };
  const unsubscribe = connection.subscribe(sync);
  sync();
  return (): void => {
    closed = true;
    unsubscribe();
    if (timer !== undefined) clearTimeout(timer);
    void current?.close();
  };
}

/**
 * Coalesces announced chats into at most one projection reload per burst.
 * A chat the projection already holds is dropped; while the page's own
 * create is still settling, the check waits, since its answer may not be
 * adopted yet.
 */
export function createCloudChatAnnouncementGate(options: {
  readonly isKnown: (chatExternalId: string) => boolean;
  readonly isSettling: () => boolean;
  readonly reload: () => void;
  readonly delayMs: number;
}): { announce(chatExternalId: string): void; dispose(): void } {
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const schedule = (): void => {
    if (timer === undefined && !disposed)
      timer = setTimeout(flush, options.delayMs);
  };
  function flush(): void {
    timer = undefined;
    if (disposed) return;
    for (const chatId of pending) {
      if (options.isKnown(chatId)) pending.delete(chatId);
    }
    if (pending.size === 0) return;
    if (options.isSettling()) {
      schedule();
      return;
    }
    pending.clear();
    options.reload();
  }
  return {
    announce: (chatExternalId): void => {
      if (disposed) return;
      pending.add(chatExternalId);
      schedule();
    },
    dispose: (): void => {
      disposed = true;
      pending.clear();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
