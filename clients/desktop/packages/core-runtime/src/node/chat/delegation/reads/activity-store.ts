/** Aggregated live and queued delegate counts for one root chat session. */
export interface DelegationActivityEntry {
  readonly sessionKey: string;
  /** Slot holders: starting or running. */
  readonly live: number;
  /** Waiting for a slot. */
  readonly queued: number;
}

/** Chat-shaped projection of a delegation activity entry. */
export interface DelegationChatActivity {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly live: number;
  readonly queued: number;
}

export type DelegationActivityListener = (
  entry: DelegationActivityEntry,
) => void;

/** The chat a delegation session key names, or null for another key shape. */
export function parseDelegationSessionKey(
  sessionKey: string,
): { projectId: string; worktreeId: string; chatId: string } | null {
  const parts = sessionKey.split('/');
  if (parts.length !== 3) return null;
  const [projectId, worktreeId, chatId] = parts;
  if (!projectId || !worktreeId || !chatId) return null;
  return { projectId, worktreeId, chatId };
}

export function toDelegationChatActivity(
  entry: DelegationActivityEntry,
): DelegationChatActivity | null {
  const chat = parseDelegationSessionKey(entry.sessionKey);
  if (!chat) return null;
  return { ...chat, live: entry.live, queued: entry.queued };
}

/**
 * In-memory live/queued delegation counts aggregated per root chat, with
 * change subscriptions for `core.managedDelegation.activity.events`.
 */
export class DelegationActivityStore {
  private readonly counts = new Map<
    string,
    { sessionKey: string; count: number; queued: number }
  >();
  private readonly listeners = new Set<DelegationActivityListener>();

  private aggregate(sessionKey: string): DelegationActivityEntry {
    let live = 0;
    let queued = 0;
    for (const entry of Array.from(this.counts.values())) {
      if (entry.sessionKey === sessionKey) {
        live += entry.count;
        queued += entry.queued;
      }
    }
    return { sessionKey, live, queued };
  }

  private notify(entry: DelegationActivityEntry): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(entry);
      } catch {
        // A failing observer must not break activity updates.
      }
    }
  }

  public setActivity(
    owner: string,
    sessionKey: string,
    count: number,
    queued = 0,
  ): void {
    const previousKey = this.counts.get(owner)?.sessionKey;
    const affected =
      previousKey !== undefined && previousKey !== sessionKey
        ? [previousKey, sessionKey]
        : [sessionKey];
    const before = new Map(
      affected.map((key): [string, DelegationActivityEntry] => [
        key,
        this.aggregate(key),
      ]),
    );
    if (count > 0 || queued > 0)
      this.counts.set(owner, { sessionKey, count, queued });
    else this.counts.delete(owner);
    for (const key of affected) {
      const after = this.aggregate(key);
      const prior = before.get(key);
      if (
        prior === undefined ||
        prior.live !== after.live ||
        prior.queued !== after.queued
      ) {
        this.notify(after);
      }
    }
  }

  /** Every root chat with live or queued delegates, aggregated across owners. */
  public list(): DelegationActivityEntry[] {
    const sessionKeys = new Set<string>();
    for (const entry of Array.from(this.counts.values())) {
      if (entry.count + entry.queued > 0) sessionKeys.add(entry.sessionKey);
    }
    return Array.from(sessionKeys, (key) => this.aggregate(key));
  }

  public listChatActivity(): DelegationChatActivity[] {
    return this.list().flatMap((entry) => {
      const chat = toDelegationChatActivity(entry);
      return chat ? [chat] : [];
    });
  }

  public activeCount(sessionKey?: string): number {
    let total = 0;
    for (const entry of Array.from(this.counts.values())) {
      if (!sessionKey || entry.sessionKey === sessionKey) total += entry.count;
    }
    return total;
  }

  public subscribe(listener: DelegationActivityListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }
}
