// ---------------------------------------------------------------------------
// One browser `EventSource` subscription that outlives the answers the
// browser gives up on.
//
// `EventSource` resumes a dropped connection by itself, but it closes for
// good on any answer other than a stream: the load balancer's 503 while a pod
// restarts, a 429 from the subscriber cap, a 502 from a proxy. Every realtime
// stream in the web app subscribes through `openResilientEventStream`, which
// then asks the route for its status with growing pauses and opens a new
// stream from the last position once the route answers with one again.
// ---------------------------------------------------------------------------

/** What a stream delivers to a listener: a `MessageEvent` in the browser. */
export interface StreamMessage {
  readonly data?: unknown;
  readonly lastEventId?: string;
}

/** The subset of `EventSource` a stream uses; tests inject a stand-in. */
export interface StreamEventSourceLike {
  addEventListener(
    type: string,
    listener: (event: StreamMessage) => void,
  ): void;
  close(): void;
  readonly readyState: number;
}

/** The route's answer to a status probe. */
export interface StreamProbeAnswer {
  readonly status: number;
  /** How long the route asked callers to wait, from its `Retry-After`. */
  readonly retryAfterMs?: number;
}

/**
 * Asks the stream route for its status without keeping the stream; `null`
 * when no answer arrived. The signal aborts when the probe is abandoned.
 */
export type StreamProbe = (
  url: string,
  signal: AbortSignal,
) => Promise<StreamProbeAnswer | null>;

/**
 * - `connecting`: the first stream is opening.
 * - `open`: a stream is open.
 * - `reconnecting`: the stream dropped; the browser or this module is
 *   opening a new one.
 * - `refused`: the route said no session, no access, or streams are off
 *   (401, 403, 404), or the browser has no `EventSource`. Nothing more opens.
 */
export type ResilientEventStreamState =
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'refused';

export interface ResilientEventStreamOptions {
  /** The stream URL for an open from `position`, `undefined` when there is none. */
  readonly url: (position: string | undefined) => string;
  /** Where the first stream starts. */
  readonly position?: string;
  /**
   * The position to reopen from, for a consumer that keeps its own. By
   * default a stream reopens from the last event id it received, as the
   * browser does when it resumes a dropped connection.
   */
  readonly currentPosition?: () => string | undefined;
  /** A listener for each named event the consumer reads. */
  readonly on: Readonly<Record<string, (event: StreamMessage) => void>>;
  /**
   * Each time a stream opens. `reopened` is true once the subscription has
   * been interrupted, so the consumer can catch up on what a replay cannot
   * cover.
   */
  readonly onOpen?: (reopened: boolean) => void;
  readonly onStateChange?: (state: ResilientEventStreamState) => void;
  /**
   * When the route refuses a reopen, with its status (401, 403 or 404), just
   * before the state turns `refused`.
   */
  readonly onRefused?: (status: number) => void;
  /**
   * Once a stream this module reopened with no position is open. It cannot
   * replay what was missed, so the consumer's owner should reload.
   */
  readonly onResync?: () => void;
  readonly eventSourceFactory?: (url: string) => StreamEventSourceLike;
  readonly probe?: StreamProbe;
  /** Jitter source in [0, 1]; each pause is between half and all of its step. */
  readonly random?: () => number;
}

export interface ResilientEventStream {
  readonly state: ResilientEventStreamState;
  /** Close the stream and stop reconnecting. Idempotent. */
  close(): void;
}

const EVENT_SOURCE_OPEN = 1;
const EVENT_SOURCE_CLOSED = 2;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const RETRY_AFTER_MAX_MS = 10 * 60_000;
/** No session (401), no access (403), or realtime streams off (404). */
const PROBE_TIMEOUT_MS = 10_000;
const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

function createBrowserEventSource(url: string): StreamEventSourceLike {
  // The session cookie must travel once the backend is a separate origin.
  return new EventSource(url, { withCredentials: true });
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}

/**
 * Ask a stream route for its status: open it, read the answer's status and
 * `Retry-After`, and abort before any of the stream is read.
 */
export async function probeEventStream(
  url: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = (
    input,
    init,
  ) => fetch(input, init),
  signal?: AbortSignal,
): Promise<StreamProbeAnswer | null> {
  const controller = new AbortController();
  const abandon = (): void => controller.abort();
  if (signal?.aborted) return null;
  signal?.addEventListener('abort', abandon, { once: true });
  try {
    const response = await fetchImpl(url, {
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
    return retryAfterMs === undefined
      ? { status: response.status }
      : { status: response.status, retryAfterMs };
  } catch {
    return null;
  } finally {
    signal?.removeEventListener('abort', abandon);
    controller.abort();
  }
}

function abandoned(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener('abort', () => resolve(null), { once: true });
  });
}

/**
 * Subscribe to an SSE route. A dropped connection is left to the browser,
 * which resumes it with `Last-Event-ID`. A stream the browser closed is
 * replaced: the route is asked for its status after 1 s, doubling to 60 s,
 * each pause between half and all of its step and never shorter than the
 * route's `Retry-After`, and a new stream opens from the last position once
 * the route answers 2xx. 401, 403 and 404 end the subscription; any other
 * answer, or none within 10 s, is retried. Closing aborts a pending probe.
 */
export function openResilientEventStream(
  options: ResilientEventStreamOptions,
): ResilientEventStream {
  let state: ResilientEventStreamState = 'connecting';
  if (
    options.eventSourceFactory === undefined &&
    typeof EventSource === 'undefined'
  ) {
    return { state: 'refused', close: () => undefined };
  }
  const factory = options.eventSourceFactory ?? createBrowserEventSource;
  const probe =
    options.probe ??
    ((url, signal) => probeEventStream(url, undefined, signal));
  const random = options.random ?? Math.random;
  let lastEventId = options.position;
  let failures = 0;
  let opened = 0;
  let everOpened = false;
  let resyncOnOpen = false;
  let closed = false;
  let source: StreamEventSourceLike | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let probing: AbortController | undefined;

  const position = (): string | undefined =>
    options.currentPosition === undefined
      ? lastEventId
      : options.currentPosition();

  const setState = (next: ResilientEventStreamState): void => {
    if (closed || state === next) return;
    state = next;
    options.onStateChange?.(next);
  };

  const scheduleRetry = (retryAfterMs = 0): void => {
    const step = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures);
    failures += 1;
    const delay = Math.max(
      step * (0.5 + 0.5 * random()),
      Math.min(retryAfterMs, RETRY_AFTER_MAX_MS),
    );
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void retry();
    }, delay);
  };

  async function retry(): Promise<void> {
    if (closed) return;
    const controller = new AbortController();
    probing = controller;
    const deadline = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    let answer: StreamProbeAnswer | null;
    try {
      answer = await Promise.race([
        probe(options.url(position()), controller.signal),
        abandoned(controller.signal),
      ]);
    } finally {
      clearTimeout(deadline);
      if (probing === controller) probing = undefined;
    }
    if (closed) return;
    if (answer !== null && REFUSED_STATUSES.has(answer.status)) {
      options.onRefused?.(answer.status);
      setState('refused');
      closed = true;
      return;
    }
    if (answer !== null && answer.status >= 200 && answer.status < 300) open();
    else scheduleRetry(answer?.retryAfterMs);
  }

  function open(): void {
    const from = position();
    if (from === undefined && opened > 0) resyncOnOpen = true;
    opened += 1;
    const current = factory(options.url(from));
    source = current;
    const isCurrent = (): boolean => !closed && source === current;
    current.addEventListener('open', () => {
      if (!isCurrent()) return;
      failures = 0;
      const reopened = everOpened || opened > 1;
      everOpened = true;
      setState('open');
      options.onOpen?.(reopened);
      if (!resyncOnOpen) return;
      resyncOnOpen = false;
      options.onResync?.();
    });
    for (const [type, listener] of Object.entries(options.on)) {
      current.addEventListener(type, (event) => {
        if (!isCurrent()) return;
        if (typeof event.lastEventId === 'string' && event.lastEventId !== '')
          lastEventId = event.lastEventId;
        listener(event);
      });
    }
    current.addEventListener('error', () => {
      if (!isCurrent() || current.readyState === EVENT_SOURCE_OPEN) return;
      setState('reconnecting');
      if (current.readyState !== EVENT_SOURCE_CLOSED) return;
      current.close();
      scheduleRetry();
    });
  }

  open();
  return {
    get state() {
      return state;
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
      probing?.abort();
      probing = undefined;
      source?.close();
    },
  };
}
