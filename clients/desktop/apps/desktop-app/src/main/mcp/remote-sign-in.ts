import type {
  McpSignInCallbackParams,
  McpSignInCallbackResult,
  McpSignInOpenParams,
} from '@canopy/protocol/remote-control';
import { MCP_OAUTH_CALLBACK_TTL_MS } from './oauth-attempts';

export interface McpRemoteSignInTarget {
  readonly controllerDeviceId: string;
  readonly session: object;
  open(page: Omit<McpSignInOpenParams, 'startId'>): Promise<void>;
  end(state: string): void;
  onClosed(listener: () => void): () => void;
}

export interface McpRemoteSignInCaller {
  readonly controllerDeviceId: string;
  readonly session: object;
}

export type McpRemoteSignInProvider = (
  sender: { id: number },
  startId: string,
) => McpRemoteSignInTarget | null;

let provider: McpRemoteSignInProvider | null = null;

export function setMcpRemoteSignInProvider(
  next: McpRemoteSignInProvider | null,
): void {
  provider = next;
}

export function mcpRemoteSignInFor(
  sender: { id: number },
  startId: string,
): McpRemoteSignInTarget | null {
  return provider?.(sender, startId) ?? null;
}

interface RemoteAttempt {
  readonly target: McpRemoteSignInTarget;
  readonly expiresAt: number;
  readonly complete: (url: URL) => Promise<McpSignInCallbackResult>;
  readonly stopWatching: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
  exchanging: boolean;
}

const attempts = new Map<string, RemoteAttempt>();

export const MCP_REMOTE_SIGN_IN_NOT_WAITING =
  'This computer is not waiting for that sign-in.';

export function registerRemoteMcpSignIn(
  state: string,
  target: McpRemoteSignInTarget,
  handlers: {
    complete: (url: URL) => Promise<McpSignInCallbackResult>;
    onEnded: () => void;
  },
  ttlMs: number = MCP_OAUTH_CALLBACK_TTL_MS,
): () => void {
  const previous = attempts.get(state);
  if (previous) {
    attempts.delete(state);
    clearTimeout(previous.timer);
    previous.stopWatching();
  }
  const drop = (): boolean => {
    const attempt = attempts.get(state);
    if (attempt?.target !== target) return false;
    attempts.delete(state);
    clearTimeout(attempt.timer);
    attempt.stopWatching();
    return true;
  };
  const timer = setTimeout(() => {
    if (drop()) handlers.onEnded();
  }, ttlMs);
  timer.unref?.();
  let stopWatching = (): void => undefined;
  attempts.set(state, {
    target,
    expiresAt: Date.now() + ttlMs,
    complete: handlers.complete,
    stopWatching: () => stopWatching(),
    timer,
    exchanging: false,
  });
  stopWatching = target.onClosed(() => {
    if (drop()) handlers.onEnded();
  });
  return (): void => {
    drop();
  };
}

export async function completeRemoteMcpSignIn(
  from: McpRemoteSignInCaller,
  callback: McpSignInCallbackParams,
): Promise<McpSignInCallbackResult> {
  const attempt = attempts.get(callback.state);
  if (
    !attempt ||
    attempt.target.controllerDeviceId !== from.controllerDeviceId ||
    attempt.target.session !== from.session ||
    attempt.exchanging ||
    Date.now() > attempt.expiresAt
  )
    return { success: false, message: MCP_REMOTE_SIGN_IN_NOT_WAITING };
  attempt.exchanging = true;
  const url = new URL('http://127.0.0.1/oauth/callback');
  url.searchParams.set('state', callback.state);
  if (callback.code !== null) url.searchParams.set('code', callback.code);
  if (callback.error !== null) url.searchParams.set('error', callback.error);
  if (callback.errorDescription !== null)
    url.searchParams.set('error_description', callback.errorDescription);
  if (callback.iss !== null) url.searchParams.set('iss', callback.iss);
  const result = await attempt.complete(url).finally(() => {
    if (attempts.get(callback.state) !== attempt) return;
    attempts.delete(callback.state);
    clearTimeout(attempt.timer);
    attempt.stopWatching();
  });
  return { success: result.success, message: result.message.slice(0, 1024) };
}
