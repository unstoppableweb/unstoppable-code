import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether an inline result is an error; undefined when there is no result.
 * Older desktops send it as JSON text, which they truncate when it is long.
 */
function inlineResultError(result: unknown): boolean | undefined {
  if (typeof result === 'string') {
    try {
      const parsed: unknown = JSON.parse(result);
      return isRecord(parsed) && parsed.isError === true;
    } catch {
      // shortcut: a truncated error result reads as complete; only text sent by older desktops is affected.
      return false;
    }
  }
  return isRecord(result) ? result.isError === true : undefined;
}

/**
 * Each message's `tool_use` parts, with `status` taken from the call's result:
 * inline on the part when the result is in the same message, otherwise a
 * separate `tool_result` part in a later message of the same page. A call
 * without a result in the page stays `running`.
 */
export function remoteControlToolCalls(
  messages: readonly { readonly parts?: readonly RemoteControlChatPart[] }[],
): Readonly<Record<string, unknown>>[][] {
  const separateResults = new Map<string, boolean>();
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (
        part.kind === 'tool_result' &&
        isRecord(part.data) &&
        typeof part.data.toolUseId === 'string'
      ) {
        separateResults.set(part.data.toolUseId, part.data.isError === true);
      }
    }
  }
  return messages.map((message) =>
    (message.parts ?? []).flatMap((part) => {
      if (part.kind !== 'tool_use' || !isRecord(part.data)) return [];
      const data = part.data;
      const isError =
        inlineResultError(data.result) ??
        (typeof data.toolUseId === 'string'
          ? separateResults.get(data.toolUseId)
          : undefined);
      const status =
        isError === undefined ? 'running' : isError ? 'failed' : 'complete';
      return [{ ...data, status }];
    }),
  );
}
