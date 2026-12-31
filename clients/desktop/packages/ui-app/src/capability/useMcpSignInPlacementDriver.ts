import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  mcpSignInPlacementStep,
  settleMcpSignInPlacementClaim,
  type McpSignInPlacement,
  type McpSignInPlacementObserved,
  type McpSignInPlacementPort,
  type McpSignInPlacementStore,
} from './mcp-sign-in-placement';

/** The host's view for {@link useMcpSignInPlacementDriver}. */
export interface McpSignInPlacementHost extends McpSignInPlacementPort {
  readonly observed: Omit<McpSignInPlacementObserved, 'now'>;
  /** A claim landed: the host reads its projects again. */
  readonly onPlaced?: () => void;
}

const NO_RECORDS: readonly McpSignInPlacement[] = [];
/** The server renders no record: they live in the tab. */
function noRecords(): readonly McpSignInPlacement[] {
  return NO_RECORDS;
}

export function useMcpSignInPlacements(
  store: McpSignInPlacementStore,
): readonly McpSignInPlacement[] {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, noRecords);
}

/**
 * Steps every waiting record against what the page sees, mounted once on
 * the page that lists the person's accounts. Before a claim it reads the
 * scope afresh: another signed-in account ends the record, and the record
 * is stepped again on what the page sees after that read, then taken once.
 */
export function useMcpSignInPlacementDriver(
  store: McpSignInPlacementStore,
  host: McpSignInPlacementHost | null,
): void {
  const records = useMcpSignInPlacements(store);
  const hostRef = useRef(host);
  hostRef.current = host;
  const running = useRef(new Set<string>());
  const { accountKey, scopeKey, accounts } = host?.observed ?? {};
  useEffect(() => {
    const current = hostRef.current;
    if (current === null) return;
    const observe = (): McpSignInPlacementObserved | null =>
      hostRef.current === null
        ? null
        : { ...hostRef.current.observed, now: Date.now() };
    const settle = async (
      taken: McpSignInPlacement,
      connectionId: string,
    ): Promise<void> => {
      const outcome = await settleMcpSignInPlacementClaim(
        taken,
        connectionId,
        current,
      );
      // Nothing could be read: it stays claiming, sent again under its key
      // the next time this page steps it.
      if (outcome === null) return;
      store.end(taken.attemptId, outcome);
      if (outcome === 'placed') hostRef.current?.onPlaced?.();
    };
    for (const record of records) {
      if (running.current.has(record.attemptId)) continue;
      // A send cut off by a reload, or left undecided with nothing to read,
      // goes again under its key: it was admitted, and the read after it
      // decides.
      if (record.state === 'claiming' && record.connectionId !== undefined) {
        const { connectionId } = record;
        running.current.add(record.attemptId);
        void settle(record, connectionId).finally(() =>
          running.current.delete(record.attemptId),
        );
        continue;
      }
      const seen = observe();
      if (seen === null) return;
      const step = mcpSignInPlacementStep(record, seen);
      if (step.kind === 'end') store.end(record.attemptId, step.outcome);
      if (step.kind !== 'claim') continue;
      running.current.add(record.attemptId);
      void (async (): Promise<void> => {
        try {
          const fresh = await current
            .read({ serverKey: record.serverKey, scopeKey: record.scopeKey })
            .catch(() => null);
          if (fresh === null) return;
          if (fresh.accountKey !== record.accountKey) {
            store.end(record.attemptId, null);
            return;
          }
          const latest = store
            .getSnapshot()
            .find((item) => item.attemptId === record.attemptId);
          const again = observe();
          if (latest === undefined || again === null) return;
          const recheck = mcpSignInPlacementStep(latest, {
            ...again,
            accountKey: fresh.accountKey,
          });
          if (recheck.kind === 'end') {
            store.end(record.attemptId, recheck.outcome);
            return;
          }
          if (recheck.kind !== 'claim') return;
          const taken = store.take(record.attemptId, recheck.connectionId);
          if (taken === null) return;
          await settle(taken, recheck.connectionId);
        } finally {
          running.current.delete(record.attemptId);
        }
      })();
    }
  }, [records, store, accountKey, scopeKey, accounts]);
}
