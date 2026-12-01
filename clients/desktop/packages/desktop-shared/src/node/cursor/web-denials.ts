import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The pinned CLI assigns web permission requests a query id, separate from
// the streamed invocation id. Only use this identity to correlate rejections.
function webDenialRequestKey(
  request: RequestPermissionRequest,
): string | undefined {
  const { kind, title, toolCallId, status } = request.toolCall;
  if (
    status !== 'pending' ||
    typeof title !== 'string' ||
    !request.options.some(
      (option) =>
        option.kind === 'reject_once' && option.optionId === 'reject-once',
    )
  )
    return undefined;
  if (
    kind === 'fetch' &&
    toolCallId.startsWith('web_fetch_') &&
    title.startsWith('Fetch ') &&
    title.length > 6
  )
    return title;
  if (
    kind === 'search' &&
    toolCallId.startsWith('web_search_') &&
    title.startsWith('Web search: ') &&
    title.length > 12
  )
    return title;
  return undefined;
}

function webDenialCompletionKey(
  kind: string | undefined,
  title: string | undefined,
  input: unknown,
): string | undefined {
  if (!isRecord(input) || Object.keys(input).length !== 1) return undefined;
  if (
    kind === 'fetch' &&
    typeof input.url === 'string' &&
    title === `Web Fetch: ${input.url}`
  )
    return `Fetch ${input.url}`;
  if (
    kind === 'search' &&
    typeof input.searchTerm === 'string' &&
    title === `Web Search: "${input.searchTerm}"`
  )
    return `Web search: ${input.searchTerm}`;
  return undefined;
}

/** One per turn. Negative results never enter the driver's approval cache. */
export class CursorWebDenials {
  private readonly pending = new Map<string, number>();
  private readonly reported = new Map<string, string>();

  start(toolCallId: string): void {
    this.reported.delete(toolCallId);
  }

  record(request: RequestPermissionRequest): void {
    const key = webDenialRequestKey(request);
    if (key === undefined) return;
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
  }

  consume(
    toolCallId: string,
    kind: string | undefined,
    title: string,
    input: unknown,
    output: unknown,
  ): boolean {
    const key = webDenialCompletionKey(kind, title, input);
    if (key === undefined) return false;

    if (
      !isRecord(output) ||
      Object.keys(output).length !== 2 ||
      output.rejected !== true ||
      output.reason !== 'User rejected'
    )
      return false;
    const repeated = this.reported.get(toolCallId) === key;
    if (!repeated) {
      const remaining = this.pending.get(key) ?? 0;
      if (remaining === 0) return false;
      if (remaining === 1) this.pending.delete(key);
      else this.pending.set(key, remaining - 1);
    }

    this.reported.set(toolCallId, key);
    return true;
  }
}
