import { parseSseEvents } from '../plans/plan-realtime-subscription';

export const SHARED_WITH_ME_STREAM_PATH =
  '/api/v1/shared-containers/shared-with-me/stream';
const SIGNAL_EVENT = 'sharedcontainer.detail';

const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const STABLE_STREAM_MS = 30_000;
const MAX_PARTIAL_FRAME_CHARS = 64 * 1024;

export interface SharedWithMeSignalResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly body: ReadableStream<Uint8Array> | null;
}

export type SharedWithMeSignalFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<SharedWithMeSignalResponse>;

export interface SharedWithMeSignalOptions {
  readonly credentials: () => Promise<{ baseUrl: string; apiKey: string }>;
  readonly onSignal: () => void;
  readonly fetchImpl?: SharedWithMeSignalFetch;
  readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly log?: (message: string, details?: unknown) => void;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export function subscribeSharedWithMeSignals(
  options: SharedWithMeSignalOptions,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const fetchImpl: SharedWithMeSignalFetch = options.fetchImpl ?? fetch;
  const delay = options.delay ?? wait;
  const now = options.now ?? Date.now;
  let cursor: string | null = null;
  let delivered = false;

  const read = async (body: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = body.getReader();
    const cancel = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseEvents(buffer);
        buffer = parsed.remainder;
        if (buffer.length > MAX_PARTIAL_FRAME_CHARS)
          throw new Error('Shared with you stream frame too large');
        for (const event of parsed.events) {
          if (event.id !== null && /^[0-9]+$/.test(event.id)) cursor = event.id;
          delivered = true;
          if (event.event === SIGNAL_EVENT) options.onSignal();
        }
      }
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  };

  const run = async (): Promise<void> => {
    let retryMs = RETRY_FIRST_MS;
    let connectedBefore = false;
    while (!signal.aborted) {
      try {
        const credentials = await options.credentials();
        const response = await fetchImpl(
          `${credentials.baseUrl}${SHARED_WITH_ME_STREAM_PATH}`,
          {
            headers: {
              Accept: 'text/event-stream',
              Authorization: `Bearer ${credentials.apiKey}`,
              ...(cursor !== null && { 'Last-Event-ID': cursor }),
            },
            signal,
          },
        );
        if (!response.ok || !response.body) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error(
            `Shared with you stream unavailable (${response.status})`,
          );
        }
        if (connectedBefore && cursor === null) options.onSignal();
        connectedBefore = true;
        delivered = false;
        const openedAt = now();
        try {
          await read(response.body);
        } finally {
          if (delivered || now() - openedAt >= STABLE_STREAM_MS)
            retryMs = RETRY_FIRST_MS;
        }
      } catch (error) {
        if (signal.aborted) return;
        options.log?.('Shared with you stream dropped', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }
      if (signal.aborted) return;
      await delay(retryMs, signal);
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    }
  };

  void run();
  return (): void => controller.abort();
}
