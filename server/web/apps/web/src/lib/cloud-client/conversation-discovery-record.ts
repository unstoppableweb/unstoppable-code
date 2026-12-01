/**
 * Conversation protocol answers the page has already asked for.
 *
 * Two readers discover every listed chat on `/chat`: the conversation host
 * binding (one per chat, at mount) and the bootstrap transcript fan-out (to
 * skip `/messages` for v2 chats). Each used to send its own
 * `conversation/discovery`, so every chat was discovered twice and a returning
 * user's first screen waited behind both rounds.
 *
 * A session's protocol version is fixed when Core creates the session, so a
 * recorded answer stays true for as long as the chat still names that session.
 * Readers therefore match on the session id: a chat that moved to a new
 * session (Continue) never reuses its old answer. The binding keeps sending
 * its own request, because it also reads the actor and share metadata that can
 * change; only the transcript fan-out, which needs the protocol version alone,
 * reuses an answer. Records are scoped to the account and auth generation.
 */

export interface ConversationDiscoveryAnswer {
  readonly sessionId: string;
  readonly protocolVersion: 1 | 2;
}

/** Bounds memory; a session's protocol never changes within it. */
const RECORD_MAX_AGE_MS = 5 * 60_000;

interface SettledRecord {
  readonly answer: ConversationDiscoveryAnswer;
  readonly recordedAtMs: number;
}

const settled = new Map<string, SettledRecord>();
const pending = new Map<string, Promise<ConversationDiscoveryAnswer | null>>();

function recordKey(scope: string, chatId: string): string {
  return `${scope}\u001f${chatId}`;
}

/** The account scope records are keyed under. */
export function conversationDiscoveryScope(
  accountKey: string,
  authGeneration: string,
): string {
  return JSON.stringify([accountKey, authGeneration]);
}

function prune(now: number): void {
  for (const [key, record] of settled) {
    if (now - record.recordedAtMs > RECORD_MAX_AGE_MS) settled.delete(key);
  }
}

/**
 * Track one discovery request. Resolve the returned settle function with the
 * answer, or `null` when the request failed; the first call wins.
 */
export function trackConversationDiscovery(
  scope: string,
  chatId: string,
): (answer: ConversationDiscoveryAnswer | null) => void {
  const key = recordKey(scope, chatId);
  let resolveRequest: (
    answer: ConversationDiscoveryAnswer | null,
  ) => void = () => undefined;
  const request = new Promise<ConversationDiscoveryAnswer | null>((resolve) => {
    resolveRequest = resolve;
  });
  pending.set(key, request);
  let done = false;
  return (answer) => {
    if (done) return;
    done = true;
    if (pending.get(key) === request) pending.delete(key);
    if (answer !== null) {
      const now = Date.now();
      prune(now);
      settled.set(key, { answer, recordedAtMs: now });
    }
    resolveRequest(answer);
  };
}

/**
 * The protocol version already discovered for `chatId` on `sessionId`, waiting
 * for a request still in flight. `undefined` when nothing matching is known,
 * and the caller must discover it itself.
 */
export async function knownConversationProtocol(
  scope: string,
  chatId: string,
  sessionId: string,
): Promise<1 | 2 | undefined> {
  const key = recordKey(scope, chatId);
  const inflight = pending.get(key);
  if (inflight !== undefined) {
    const answer = await inflight;
    if (answer?.sessionId === sessionId) return answer.protocolVersion;
  }
  const record = settled.get(key);
  if (
    record === undefined ||
    record.answer.sessionId !== sessionId ||
    Date.now() - record.recordedAtMs > RECORD_MAX_AGE_MS
  ) {
    return undefined;
  }
  return record.answer.protocolVersion;
}

/** Forget every record (sign-out, tests). */
export function clearConversationDiscoveryRecords(): void {
  settled.clear();
  pending.clear();
}
