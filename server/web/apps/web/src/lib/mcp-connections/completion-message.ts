export const MCP_OAUTH_FLOW_TTL_MS = 10 * 60_000;

export const MCP_CONNECTIONS_CHANNEL = 'canopy-mcp-connections';

const MESSAGE_TYPE = 'mcp-connection-complete';

const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export function isMcpSignInAttemptId(value: unknown): value is string {
  return typeof value === 'string' && ATTEMPT_ID_PATTERN.test(value);
}

interface McpConnectionCompletionAttempt {
  readonly attemptId?: string;
}

export type McpConnectionCompletion = McpConnectionCompletionAttempt &
  (
    | {
        readonly outcome: 'connected';
        readonly server: string;
      }
    | {
        readonly outcome: 'error';
        readonly server: string | null;
        readonly code: string;
      }
  );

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
