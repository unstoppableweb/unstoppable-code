/**
 * The message an MCP sign-in's completion page posts back to the tab that
 * started it (REG-3030). The OAuth callback answers with a small page that
 * posts `{ server, outcome, attemptId }` on {@link MCP_CONNECTIONS_CHANNEL}
 * and closes itself; every same-origin tab listening on the channel refreshes
 * its MCP catalog at once, so a row leaves its waiting sign-in state
 * without the tab having to regain focus. Only the tab that minted the
 * attempt id acts on a failure; one without an id is acted on by every tab
 * still waiting on a sign-in it started. Browser-safe: the callback route
 * embeds the message in its page and the portal parses it.
 */

/** Same-origin `BroadcastChannel` name the completion page posts on. */
export const MCP_OAUTH_FLOW_TTL_MS = 10 * 60_000;

export const MCP_CONNECTIONS_CHANNEL = 'canopy-mcp-connections';

/** Message type, so unrelated traffic on the channel is ignored. */
const MESSAGE_TYPE = 'mcp-connection-complete';

/**
 * The shape of a sign-in attempt id: the opaque, random id a tab sends with
 * each connection start and the flow carries back, so only that tab acts on
 * the outcome (REG-3030).
 */
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export function isMcpSignInAttemptId(value: unknown): value is string {
  return typeof value === 'string' && ATTEMPT_ID_PATTERN.test(value);
}

interface McpConnectionCompletionAttempt {
  /**
   * The id the starting tab sent with the connection start, when the flow
   * carried one: absent for a flow started before attempt ids, and for a
   * failure the callback could not tie to a flow.
   */
  readonly attemptId?: string;
}

export type McpConnectionCompletion = McpConnectionCompletionAttempt &
  (
    | {
        readonly outcome: 'connected';
        /** The connection's server key. */
        readonly server: string;
      }
    | {
        readonly outcome: 'error';
        /** The server the flow belonged to, when the callback could verify it. */
        readonly server: string | null;
        /** The broker's code, e.g. `access_denied`. */
        readonly code: string;
      }
  );

/** The wire form posted on the channel. */
export interface McpConnectionCompletionMessage {
  readonly type: typeof MESSAGE_TYPE;
  readonly outcome: McpConnectionCompletion['outcome'];
  readonly server: string | null;
  readonly code?: string;
  readonly attemptId?: string;
}

const CODE_PATTERN = /^[a-z0-9_-]{1,64}$/i;
const MAX_SERVER_KEY_LENGTH = 256;

function serverKey(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_SERVER_KEY_LENGTH
    ? value
    : null;
}

export function mcpConnectionCompletionMessage(
  completion: McpConnectionCompletion,
): McpConnectionCompletionMessage {
  const attempt =
    completion.attemptId === undefined
      ? {}
      : { attemptId: completion.attemptId };
  return completion.outcome === 'connected'
    ? {
        type: MESSAGE_TYPE,
        outcome: 'connected',
        server: completion.server,
        ...attempt,
      }
    : {
        type: MESSAGE_TYPE,
        outcome: 'error',
        server: completion.server,
        code: completion.code,
        ...attempt,
      };
}

/**
 * A completion read off the channel, or null for anything else. The channel
 * is same-origin, but its data is still treated as untrusted: only a
 * code-shaped error, a bounded server key and an id-shaped attempt get
 * through.
 */
export function parseMcpConnectionCompletion(
  value: unknown,
): McpConnectionCompletion | null {
  if (typeof value !== 'object' || value === null) return null;
  const message: {
    type?: unknown;
    outcome?: unknown;
    server?: unknown;
    code?: unknown;
    attemptId?: unknown;
  } = value;
  if (message.type !== MESSAGE_TYPE) return null;
  const server = serverKey(message.server);
  const attempt = isMcpSignInAttemptId(message.attemptId)
    ? { attemptId: message.attemptId }
    : {};
  if (message.outcome === 'connected')
    return server === null
      ? null
      : { outcome: 'connected', server, ...attempt };
  if (message.outcome !== 'error') return null;
  return {
    outcome: 'error',
    server,
    code:
      typeof message.code === 'string' && CODE_PATTERN.test(message.code)
        ? message.code
        : 'callback_failed',
    ...attempt,
  };
}
