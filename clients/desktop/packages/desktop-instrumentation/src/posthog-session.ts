import type { PostHogSessionState } from '@canopy/execution-engine/types/observability';

/** PostHog bootstrap requires UUIDv7, with a timestamp no more than one
 * minute in the future. The browser owns idle and maximum-age rotation. */
export function isValidPostHogSessionId(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    return false;
  const timestamp = Number.parseInt(value.slice(0, 13).replace('-', ''), 16);
  const age = Date.now() - timestamp;
  return age >= -60_000;
}

export function isPostHogSessionState(
  value: unknown,
): value is PostHogSessionState {
  return (
    typeof value === 'object' &&
    value !== null &&
    'sessionId' in value &&
    isValidPostHogSessionId(value.sessionId) &&
    'revision' in value &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0
  );
}

export interface PostHogSessionStore {
  get(): PostHogSessionState;
  /** The current state if one was ever created or adopted; never creates one. */
  peek(): PostHogSessionState | undefined;
  /** Forgets any state; the next `get` starts a new session. */
  clear(): void;
  /**
   * Takes over a session another store already handed out: keeps its id and
   * never lets the revision go below one a reader may already hold.
   */
  carry(state: PostHogSessionState): PostHogSessionState;
  /** Synchronous compare-and-swap. Concurrent or delayed proposals receive the
   * winning state and cannot resurrect an old session. */
  adopt(proposal: PostHogSessionState): PostHogSessionState;
}

/** `crypto.randomUUID` is missing in some hosts (older globals, jsdom-style
 * test environments); fall back to `getRandomValues` before giving up. */
function randomUuid(): string {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.randomUUID === 'function')
    return webCrypto.randomUUID();
  if (typeof webCrypto?.getRandomValues !== 'function')
    throw new Error('No secure random source available for PostHog session id');
  const bytes = webCrypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10).join('')}`;
}

export function createPostHogSessionStore(): PostHogSessionStore {
  let session: PostHogSessionState | undefined;
  const get = (): PostHogSessionState => {
    if (!session) {
      // UUIDv7's first 48 bits are milliseconds; the remaining random bits and
      // RFC variant come from a cryptographically random UUID.
      const timestamp = Date.now().toString(16).padStart(12, '0');
      const random = randomUuid();
      session = {
        sessionId: `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${random.slice(15)}`,
        revision: 0,
      };
    }
    return { ...session };
  };
  return {
    get,
    peek: () => (session ? { ...session } : undefined),
    clear() {
      session = undefined;
    },
    carry(state) {
      if (!isPostHogSessionState(state))
        throw new Error('Invalid PostHog session proposal');
      const current = get();
      if (state.sessionId !== current.sessionId) {
        session = {
          sessionId: state.sessionId,
          revision: Math.max(state.revision, current.revision) + 1,
        };
      }
      return get();
    },
    adopt(proposal) {
      if (!isPostHogSessionState(proposal))
        throw new Error('Invalid PostHog session proposal');
      const current = get();
      if (
        proposal.revision === current.revision &&
        proposal.sessionId !== current.sessionId
      ) {
        session = {
          sessionId: proposal.sessionId,
          revision: current.revision + 1,
        };
      }
      return get();
    },
  };
}
