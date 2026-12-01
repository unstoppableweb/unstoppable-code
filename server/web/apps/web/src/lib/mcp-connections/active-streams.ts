// Per-instance, reset on restart, matching consumeMcpRateLimit's lifecycle.
const MAX_ACTIVE_STREAMS = 8;
const MAX_ACTIVE_STREAMS_PER_USER = 32;
const MAX_STREAM_LIFETIME_MS = 30 * 60 * 1000;
const activeStreams = new Map<string, number>();
const activeUserStreams = new Map<string, number>();

interface McpStreamSlot {
  signal: AbortSignal;
  release(): void;
  trackBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
}

export function acquireMcpStream(
  key: string,
  userKey: string,
  requestSignal: AbortSignal,
): McpStreamSlot | null {
  const count = activeStreams.get(key) ?? 0;
  const userCount = activeUserStreams.get(userKey) ?? 0;
  if (count >= MAX_ACTIVE_STREAMS || userCount >= MAX_ACTIVE_STREAMS_PER_USER)
    return null;
  activeStreams.set(key, count + 1);
  activeUserStreams.set(userKey, userCount + 1);
  const upstream = new AbortController();
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    requestSignal.removeEventListener('abort', release);
    const remaining = (activeStreams.get(key) ?? 1) - 1;
    if (remaining === 0) activeStreams.delete(key);
    else activeStreams.set(key, remaining);
    const userRemaining = (activeUserStreams.get(userKey) ?? 1) - 1;
    if (userRemaining === 0) activeUserStreams.delete(userKey);
    else activeUserStreams.set(userKey, userRemaining);
    upstream.abort();
  };
  const timer = setTimeout(release, MAX_STREAM_LIFETIME_MS);
  timer.unref();
  requestSignal.addEventListener('abort', release, { once: true });
  if (requestSignal.aborted) release();

  return {
    signal: upstream.signal,
    release,
    trackBody(body): ReadableStream<Uint8Array> {
      const reader = body.getReader();
      let onAbort: () => void = (): void => {};
      const finish = (): void => {
        upstream.signal.removeEventListener('abort', onAbort);
        release();
      };
      return new ReadableStream<Uint8Array>({
        start(controller): void {
          onAbort = (): void => {
            void reader.cancel().catch((): void => {});
            // Next skips AbortError when piping the response, so a client
            // disconnect or lifetime expiry doesn't surface as "failed to pipe
            // response".
            controller.error(
              new DOMException('MCP upstream stream aborted', 'AbortError'),
            );
            finish();
          };
          upstream.signal.addEventListener('abort', onAbort, { once: true });
          if (upstream.signal.aborted) onAbort();
        },
        async pull(controller): Promise<void> {
          try {
            const { done, value } = await reader.read();
            if (upstream.signal.aborted) return;
            if (done) {
              finish();
              controller.close();
            } else {
              controller.enqueue(value);
            }
          } catch (error) {
            if (upstream.signal.aborted) return;
            finish();
            controller.error(error);
          }
        },
        async cancel(reason: unknown): Promise<void> {
          finish();
          await reader.cancel(reason);
        },
      });
    },
  };
}
