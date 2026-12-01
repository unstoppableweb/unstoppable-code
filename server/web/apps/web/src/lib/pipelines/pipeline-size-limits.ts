/**
 * Size limits for pipeline definitions saved and shared through the web API.
 *
 * Kept dependency-free so `next.config.ts` can import it: that file is loaded
 * before the `@canopy/*` aliases it configures are in effect.
 */

const MIB = 1024 * 1024;

/** Largest pipeline YAML the web API accepts, in UTF-8 bytes. */
export const MAX_PIPELINE_SIZE_BYTES = 10 * MIB;

/**
 * The most a pipeline create or update route reads before returning a 413.
 *
 * The desktop sends pipeline YAML inside a JSON envelope built with
 * `JSON.stringify`. That escaping at most doubles content the API accepts:
 * line feed, carriage return, tab, quote, and backslash each become two bytes,
 * a lone surrogate becomes six bytes for its three UTF-8 bytes, and writes
 * reject every other control character. The extra MiB covers the envelope's
 * other fields. A client that escapes all non-ASCII (`\uXXXX`) can exceed 2x
 * and should send UTF-8 instead.
 */
export const MAX_PIPELINE_REQUEST_BODY_BYTES =
  2 * MAX_PIPELINE_SIZE_BYTES + MIB;

/**
 * `experimental.proxyClientMaxBodySize` in `next.config.ts`. Past it, the
 * proxy silently ends the body. It sits one MiB (more than one chunk) above
 * {@link MAX_PIPELINE_REQUEST_BODY_BYTES}, so an oversized chunked body still
 * reaches the route over that cap and gets the 413 rather than arriving
 * truncated.
 */
export const MAX_PROXY_REQUEST_BODY_BYTES =
  MAX_PIPELINE_REQUEST_BODY_BYTES + MIB;

/**
 * User-facing sizes say `MB` for binary megabytes, matching the rest of the
 * product's byte copy (`docs/ux-writing.md`, Numbers and Time).
 */
function formatMegabytes(bytes: number): string {
  return `${String(bytes / MIB)}MB`;
}

/**
 * Rounds to one decimal, but never down to the limit or below it: a pipeline
 * one byte over a 10MB limit reads as 10.1MB, not 10.0MB.
 */
function formatOversizedMegabytes(bytes: number): string {
  const tenths = Math.max(
    Math.round((bytes / MIB) * 10),
    Math.floor((MAX_PIPELINE_SIZE_BYTES / MIB) * 10) + 1,
  );
  return `${(tenths / 10).toFixed(1)}MB`;
}

/** Error copy for pipeline YAML over {@link MAX_PIPELINE_SIZE_BYTES}. */
export function pipelineTooLargeMessage(sizeBytes: number): string {
  const limit = formatMegabytes(MAX_PIPELINE_SIZE_BYTES);
  return `This workflow is ${formatOversizedMegabytes(sizeBytes)}, over the ${limit} limit. Reduce it to ${limit} or smaller.`;
}

/**
 * Error copy for a request body over {@link MAX_PIPELINE_REQUEST_BODY_BYTES},
 * which only a pipeline over the content limit can produce.
 */
export function pipelineRequestTooLargeMessage(): string {
  const limit = formatMegabytes(MAX_PIPELINE_SIZE_BYTES);
  return `This workflow is over the ${limit} limit. Reduce it to ${limit} or smaller.`;
}

/**
 * How much of a pipeline a public profile page shows, in characters (SQL
 * `left()` counts characters, so up to 4 MiB of multibyte UTF-8). Every
 * pipeline saved before the 10 MiB limit (at most 1 MiB) is shown whole.
 */
export const PUBLIC_PIPELINE_PREVIEW_CHARS = MIB;

/** Last line of a public profile preview that stops before the end. */
export function pipelinePreviewNote(totalBytes: number): string {
  return `# Showing the start of this ${(Math.ceil((totalBytes / MIB) * 10) / 10).toFixed(1)}MB workflow.`;
}
