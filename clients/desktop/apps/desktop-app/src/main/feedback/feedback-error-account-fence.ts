import { createHash } from 'node:crypto';

type Identity = string | null | undefined;

const MAX_CHANGES = 64;

export interface FeedbackErrorAccountFence {
  observeRead(apiKey: string | null): void;
  observeUnreadable(): void;
  observe(apiKey: string | null): void;
  admit<T extends { error?: unknown; telemetry?: unknown }>(
    request: T,
    filingApiKey: string | null | undefined,
  ): T;
}

function identityOf(apiKey: string | null): Identity {
  return apiKey === null
    ? null
    : createHash('sha256').update(apiKey).digest('hex');
}

function readOccurredAt(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const occurredAt: unknown = Reflect.get(error, 'occurredAt');
  return typeof occurredAt === 'number' &&
    Number.isSafeInteger(occurredAt) &&
    occurredAt >= 0
    ? occurredAt
    : undefined;
}

export function createFeedbackErrorAccountFence(): FeedbackErrorAccountFence {
  let initial: Identity;
  let readFailed = false;
  let initialProvisional = false;
  const changes: { at: number; identity: Identity }[] = [];
  let forgottenThrough = Number.NEGATIVE_INFINITY;

  function identityAt(time = Number.POSITIVE_INFINITY): Identity {
    if (time <= forgottenThrough) return undefined;
    let identity = initial;
    for (const change of changes) {
      if (change.at >= time) break;
      identity = change.identity;
    }
    return identity;
  }

  return {
    observeRead(apiKey): void {
      if (changes.length === 0 && initial === undefined) {
        initial = identityOf(apiKey);
        initialProvisional = readFailed;
      }
    },
    observeUnreadable(): void {
      readFailed = true;
    },
    observe(apiKey): void {
      if (initialProvisional && changes.length === 0) initial = undefined;
      initialProvisional = false;
      const identity = identityOf(apiKey);
      if (identity === identityAt()) return;
      changes.push({ at: Date.now(), identity });
      if (changes.length > MAX_CHANGES) {
        const dropped = changes.shift();
        if (dropped) {
          initial = dropped.identity;
          forgottenThrough = dropped.at;
        }
      }
    },
    admit(request, filingApiKey) {
      if (request.error === undefined) return request;
      const occurredAt = readOccurredAt(request.error);
      const seenBy =
        occurredAt === undefined ? undefined : identityAt(occurredAt);
      const filing =
        filingApiKey === undefined ? undefined : identityOf(filingApiKey);
      if (
        filing !== undefined &&
        filing === identityAt() &&
        (seenBy === null || (seenBy !== undefined && seenBy === filing))
      )
        return request;
      const admitted = { ...request };
      delete admitted.error;
      delete admitted.telemetry;
      return admitted;
    },
  };
}
