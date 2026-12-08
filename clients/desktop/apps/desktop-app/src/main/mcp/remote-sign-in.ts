import type {
  McpSignInCallbackParams,
  McpSignInCallbackResult,
  McpSignInOpenParams,
} from '@canopy/protocol/remote-control';
import { isSensitivePipelineInputName } from '@canopy/protocol/remote-control/shell';
import { MCP_OAUTH_CALLBACK_TTL_MS } from './oauth-attempts';

/**
 * The computer controlling this one, for an MCP sign-in started from its
 * window (CAN-7788): it opens the sign-in page in its own browser and catches
 * the redirect on its own loopback port, then sends the code back here. The
 * PKCE verifier and the tokens never leave this computer.
 */
export interface McpRemoteSignInTarget {
  readonly controllerDeviceId: string;
  /** The session that started the sign-in; only it may complete it. */
  readonly session: object;
  /** Opens the page there and catches its redirect. */
  open(page: Omit<McpSignInOpenParams, 'startId'>): Promise<void>;
  /** Stops catching the redirect there. */
  end(state: string): void;
  /** Called once when that session closes. */
  onClosed(listener: () => void): () => void;
}

/** Who sent a sign-in callback over Remote Control. */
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

/** The controlling computer behind a remote window's call; null otherwise. */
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
  /** Set once its callback is taken; a second one is refused. */
  exchanging: boolean;
}

const attempts = new Map<string, RemoteAttempt>();

/** A forced re-sign-in over a working one is refused from another computer. */
export const MCP_REMOTE_FORCED_SIGN_IN_REFUSED =
  'This server is already signed in on that computer. To sign in again, clear its sign-in first or do it on that computer.';

/** What another computer is told when this one's token exchange fails. */
export const MCP_REMOTE_SIGN_IN_FAILED =
  "Sign-in didn't finish. Check this server's sign-in on that computer.";

/** Refused before a sign-in page goes to another computer (CAN-7788). */
export const MCP_REMOTE_SIGN_IN_CREDENTIALS =
  "This server's address includes credentials; sign in on that computer.";

/**
 * Query keys that hold a secret, compared lowercase with `-` and `_` removed:
 * any key containing one of these, ending in `key`, or equal to one of the
 * exact ones.
 */
const CREDENTIAL_PARTS = [
  'secret',
  'token',
  'password',
  'passwd',
  'apikey',
  'credential',
  'privatekey',
  'jwt',
  'bearer',
];
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  'code',
  'key',
  'pwd',
  'session',
  'sessionid',
  'sid',
  'sig',
  'signature',
  'auth',
  'authorization',
]);

/** OIDC's `session_state` names no secret; the repo vocabulary's `session` would. */
const RELAYED_OAUTH_KEYS: ReadonlySet<string> = new Set(['session_state']);

function isCredentialKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[-_]/g, '');
  return (
    // The repo's credential-name vocabulary, which splits camelCase itself.
    (!RELAYED_OAUTH_KEYS.has(key.toLowerCase()) &&
      (isSensitivePipelineInputName(key) ||
        isSensitivePipelineInputName(key.toLowerCase()))) ||
    CREDENTIAL_KEYS.has(name) ||
    name.endsWith('key') ||
    CREDENTIAL_PARTS.some((part) => name.includes(part))
  );
}

/** Hosted MCP servers' per-user secret path, `/s/<key>/`. */
const SECRET_PATH = /\/s\/[^/]+\//;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * A secret path, or a segment of 32+ token characters that isn't a UUID,
 * each segment decoded once. A malformed escape, or one left after decoding
 * (double encoding), counts as hiding one.
 */
function pathCarriesCredentials(path: string): boolean {
  let parts: string[];
  try {
    parts = path
      .split('/')
      .flatMap((part) => decodeURIComponent(part).split('/'));
  } catch {
    return true;
  }
  return (
    SECRET_PATH.test(parts.join('/')) ||
    parts.some(
      (part) =>
        /%[\da-f]{2}/i.test(part) ||
        (/^[\w-]{32,}$/.test(part) && !UUID.test(part)),
    )
  );
}

/**
 * Whether a sign-in page, or the resource URL it names, carries userinfo, a
 * fragment, a credential-shaped path or a credential query key. The OAuth parameters themselves never
 * match.
 */
export function signInPageCarriesCredentials(page: URL): boolean {
  const urls = [page];
  const resource = page.searchParams.get('resource');
  if (resource && URL.canParse(resource)) urls.push(new URL(resource));
  return urls.some(
    (url) =>
      url.username !== '' ||
      url.password !== '' ||
      url.hash !== '' ||
      pathCarriesCredentials(url.pathname) ||
      Array.from(url.searchParams.keys()).some(isCredentialKey),
  );
}

/** Fixed copy: it says nothing about which check failed. */
export const MCP_REMOTE_SIGN_IN_NOT_WAITING =
  'This computer is not waiting for that sign-in.';

/**
 * Waits for the callback of the sign-in `state`, which only `target`'s
 * session may send. The attempt ends after `ttlMs`, when that session
 * closes, or when the returned function is called; `onEnded` runs once for
 * the first two. Nothing is kept once it ends.
 */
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

/**
 * A callback a controller caught for an MCP sign-in. Accepted once, and only
 * from the device and session that started it, before it expires; the host
 * then exchanges the code with the verifier it kept.
 */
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
  // Taken once, but still watched: the session closing or the deadline
  // passing during the exchange ends the sign-in, so nothing is saved.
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
