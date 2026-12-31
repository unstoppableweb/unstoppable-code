import type { AgentActionCall } from './surface/family';
import type { AgentActionToolResult } from './tools/definition';

export interface AgentActionReceiptAttempt {
  idempotencyKey: string;
  fingerprint: string;
  attemptId: string;
}

export interface AgentActionReceiptRecord extends AgentActionReceiptAttempt {
  result: AgentActionToolResult;
}

export type AgentActionReceiptClaim =
  | { status: 'committed'; result: AgentActionToolResult }
  | { status: 'claimed'; uncertain: boolean }
  | { status: 'in_progress' }
  | { status: 'conflict' };

export interface AgentActionReceiptStore<H> {
  claim(
    input: AgentActionReceiptAttempt,
    call: AgentActionCall<H>,
  ): Promise<AgentActionReceiptClaim>;
  record(
    input: AgentActionReceiptRecord,
    call: AgentActionCall<H>,
  ): Promise<void>;
  abandon(
    input: AgentActionReceiptAttempt,
    call: AgentActionCall<H>,
  ): Promise<void>;
  markUncertain(
    input: AgentActionReceiptAttempt,
    call: AgentActionCall<H>,
  ): Promise<void>;
}

const DEFAULT_MAX_RECEIPTS = 1000;

export function createInMemoryAgentActionReceipts<H>(
  options: { maxEntries?: number } = {},
): AgentActionReceiptStore<H> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_RECEIPTS;
  const results = new Map<
    string,
    { result: AgentActionToolResult; fingerprint: string }
  >();
  const claims = new Map<string, { attemptId: string; fingerprint: string }>();
  const uncertain = new Map<string, string>();
  const keep = <V>(map: Map<string, V>, key: string, value: V): void => {
    map.set(key, value);
    if (map.size > maxEntries) {
      const oldest = map.keys().next();
      if (!oldest.done) map.delete(oldest.value);
    }
  };
  const keyOf = (idempotencyKey: string, call: AgentActionCall<H>): string =>
    JSON.stringify([
      call.scope?.workspaceId ?? null,
      call.scope?.chatId ?? null,
      call.actorKey ?? null,
      idempotencyKey,
    ]);
  return {
    claim: (input, call): Promise<AgentActionReceiptClaim> => {
      const key = keyOf(input.idempotencyKey, call);
      const recorded = results.get(key);
      const held = recorded ?? claims.get(key);
      const uncertainFingerprint = uncertain.get(key);
      if (
        (held && held.fingerprint !== input.fingerprint) ||
        (uncertainFingerprint !== undefined &&
          uncertainFingerprint !== input.fingerprint)
      ) {
        return Promise.resolve({ status: 'conflict' });
      }
      if (recorded) {
        return Promise.resolve({
          status: 'committed',
          result: recorded.result,
        });
      }
      if (held) return Promise.resolve({ status: 'in_progress' });
      claims.set(key, {
        attemptId: input.attemptId,
        fingerprint: input.fingerprint,
      });
      return Promise.resolve({
        status: 'claimed',
        uncertain: uncertainFingerprint !== undefined,
      });
    },
    record: (input, call): Promise<void> => {
      const key = keyOf(input.idempotencyKey, call);
      claims.delete(key);
      uncertain.delete(key);
      if (results.has(key)) return Promise.resolve();
      keep(results, key, {
        result: { ...input.result },
        fingerprint: input.fingerprint,
      });
      return Promise.resolve();
    },
    abandon: (input, call): Promise<void> => {
      const key = keyOf(input.idempotencyKey, call);
      if (claims.get(key)?.attemptId === input.attemptId) claims.delete(key);
      return Promise.resolve();
    },
    markUncertain: (input, call): Promise<void> => {
      const key = keyOf(input.idempotencyKey, call);
      if (claims.get(key)?.attemptId === input.attemptId) claims.delete(key);
      if (!results.has(key)) keep(uncertain, key, input.fingerprint);
      return Promise.resolve();
    },
  };
}
