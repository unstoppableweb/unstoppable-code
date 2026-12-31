import {
  GITHUB_STAR_PROMPT_THRESHOLD,
  isGitHubStarPromptRecordRetired,
  mergeGitHubStarPromptRecords,
  type GitHubStarPromptRecord,
} from '@canopy/protocol/onboarding';
import { createStore, type StoreApi } from 'zustand';

export interface GitHubStarPromptLoadResult {
  record: GitHubStarPromptRecord;
  persisted: boolean;
}

export interface GitHubStarPromptPersistence {
  load(): Promise<GitHubStarPromptLoadResult>;
  save(record: GitHubStarPromptRecord): Promise<GitHubStarPromptRecord>;
  onError?: (error: unknown, operation: GitHubStarPromptOperation) => void;
  now?: () => Date;
}

export type GitHubStarPromptOperation =
  | 'hydrate'
  | 'sent'
  | 'shown'
  | 'dismissed'
  | 'starred';

export type GitHubStarPromptStatus = 'loading' | 'ready' | 'error';

type Timestamped = 'shown' | 'dismissed' | 'starred';

type PendingWrite =
  | {
      kind: 'sent';
      promptsSent: number | null;
    }
  | { kind: Timestamped; at: string };

export interface GitHubStarPromptState {
  status: GitHubStarPromptStatus;
  record: GitHubStarPromptRecord | null;
  suppressed: boolean;
  hydrate: () => Promise<void>;
  noteTurnSent: () => Promise<boolean>;
  markShown: () => Promise<boolean>;
  markDismissed: () => Promise<boolean>;
  markStarred: () => Promise<boolean>;
  reconcile: (record: GitHubStarPromptRecord) => void;
}

export type GitHubStarPromptStore = StoreApi<GitHubStarPromptState>;

export function isGitHubStarPromptRetired(
  state: GitHubStarPromptState,
): boolean {
  return (
    state.suppressed ||
    (state.record !== null && isGitHubStarPromptRecordRetired(state.record))
  );
}

export function isGitHubStarPromptAvailable(
  state: GitHubStarPromptState,
): boolean {
  return (
    state.status === 'ready' &&
    state.record !== null &&
    state.record.promptsSent >= GITHUB_STAR_PROMPT_THRESHOLD &&
    !isGitHubStarPromptRetired(state)
  );
}

const FIELD: Record<Timestamped, 'shownAt' | 'dismissedAt' | 'starredAt'> = {
  shown: 'shownAt',
  dismissed: 'dismissedAt',
  starred: 'starredAt',
};

export function createGitHubStarPromptStore(
  persistence: GitHubStarPromptPersistence,
): GitHubStarPromptStore {
  const now = persistence.now ?? ((): Date => new Date());
  let queue: Promise<unknown> = Promise.resolve();
  let pending: PendingWrite[] = [];

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation);
    queue = result.catch(() => undefined);
    return result;
  }

  function report(error: unknown, operation: GitHubStarPromptOperation): void {
    persistence.onError?.(error, operation);
  }

  function pendingCount(): number {
    let count = 0;
    for (const entry of pending) {
      if (entry.kind === 'sent' && entry.promptsSent !== null) {
        count = Math.max(count, entry.promptsSent);
      }
    }
    return count;
  }

  const store = createStore<GitHubStarPromptState>()((
    set,
    get,
  ): GitHubStarPromptState => {
    function acknowledge(
      stored: GitHubStarPromptRecord,
      status?: GitHubStarPromptStatus,
    ): void {
      const current = get().record;
      set({
        ...(status === undefined ? {} : { status }),
        record:
          current === null
            ? stored
            : mergeGitHubStarPromptRecords(current, stored),
      });
    }

    async function save(
      entry: PendingWrite,
      record: GitHubStarPromptRecord,
    ): Promise<boolean> {
      try {
        acknowledge(await persistence.save(record));
        return true;
      } catch (error) {
        pending.push(entry);
        report(error, entry.kind);
        return false;
      }
    }

    async function write(entry: PendingWrite): Promise<boolean> {
      const { status, record } = get();
      if (
        status === 'error' &&
        entry.kind === 'sent' &&
        entry.promptsSent === null
      )
        return false;
      if (status !== 'ready' || record === null) {
        pending.push(entry);
        return false;
      }
      if (entry.kind === 'sent') {
        if (entry.promptsSent !== null) {
          if (record.promptsSent >= entry.promptsSent) return false;
          return save(entry, { ...record, promptsSent: entry.promptsSent });
        }
        const counted = Math.max(record.promptsSent, pendingCount());
        if (
          get().suppressed ||
          isGitHubStarPromptRecordRetired(record) ||
          counted >= GITHUB_STAR_PROMPT_THRESHOLD
        ) {
          return false;
        }
        return save(
          { kind: 'sent', promptsSent: counted + 1 },
          { ...record, promptsSent: counted + 1 },
        );
      }
      const field = FIELD[entry.kind];
      if (entry.kind === 'shown' && record[field] !== undefined) return false;
      return save(entry, { ...record, [field]: entry.at });
    }

    async function flushPending(): Promise<void> {
      const retry = pending;
      pending = [];
      for (const entry of retry) await write(entry);
    }

    function run(entry: PendingWrite): Promise<boolean> {
      return enqueue(async () => {
        await flushPending();
        return write(entry);
      });
    }

    function retire(kind: 'dismissed' | 'starred'): Promise<boolean> {
      set({ suppressed: true });
      return run({ kind, at: now().toISOString() });
    }

    return {
      status: 'loading',
      record: null,
      suppressed: false,
      hydrate: (): Promise<void> =>
        enqueue(async () => {
          let loaded: GitHubStarPromptLoadResult;
          try {
            loaded = await persistence.load();
          } catch (error) {
            set({ status: 'error' });
            report(error, 'hydrate');
            return;
          }
          acknowledge(loaded.record, 'ready');
          if (!loaded.persisted) {
            try {
              acknowledge(await persistence.save(loaded.record));
            } catch (error) {
              report(error, 'hydrate');
            }
          }
          await flushPending();
        }),
      noteTurnSent: (): Promise<boolean> =>
        run({ kind: 'sent', promptsSent: null }),
      markShown: (): Promise<boolean> => {
        if (get().record?.shownAt !== undefined) return Promise.resolve(false);
        return run({ kind: 'shown', at: now().toISOString() });
      },
      markDismissed: (): Promise<boolean> => retire('dismissed'),
      markStarred: (): Promise<boolean> => retire('starred'),
      reconcile: (incoming): void => {
        const current = get().record;
        set({
          record:
            current === null
              ? { ...incoming }
              : mergeGitHubStarPromptRecords(current, incoming),
        });
      },
    };
  });

  return store;
}
