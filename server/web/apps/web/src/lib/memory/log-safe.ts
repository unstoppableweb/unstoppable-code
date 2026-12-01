const ERROR_MAX_CHARS = 2_000;

/**
 * Cap-and-stringify an unknown error into a bounded, safe log message.
 * Shared by the enqueue path and the worker so no call site dumps a raw error
 * object (or unbounded, possibly transcript-derived, content) into logs.
 */
export function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    ERROR_MAX_CHARS,
  );
}
