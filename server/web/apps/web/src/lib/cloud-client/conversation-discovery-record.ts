export interface ConversationDiscoveryAnswer {
  readonly sessionId: string;
  readonly protocolVersion: 1 | 2;
}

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

export function clearConversationDiscoveryRecords(): void {
  settled.clear();
  pending.clear();
}
