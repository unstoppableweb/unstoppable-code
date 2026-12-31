import {
  mergePlanModeHintRecords,
  type PlanModeHintRecord,
} from '@canopy/protocol/onboarding';
import { createStore, type StoreApi } from 'zustand';

export interface PlanModeHintLoadResult {
  record: PlanModeHintRecord;
  persisted: boolean;
}

export interface PlanModeHintPersistence {
  load(): Promise<PlanModeHintLoadResult>;
  save(record: PlanModeHintRecord): Promise<PlanModeHintRecord>;
  onError?: (error: unknown, operation: PlanModeHintOperation) => void;
  now?: () => Date;
}

export type PlanModeHintOperation =
  | 'hydrate'
  | 'shown'
  | 'dismissed'
  | 'tried'
  | 'reset';

export type PlanModeHintStatus = 'loading' | 'ready' | 'error';

type Timestamped = 'shown' | 'dismissed' | 'tried';

interface PendingWrite {
  kind: Timestamped;
  at: string;
  generation: number | null;
}

export interface PlanModeHintState {
  status: PlanModeHintStatus;
  record: PlanModeHintRecord | null;
  suppressed: boolean;
  hydrate: () => Promise<void>;
  markShown: () => Promise<boolean>;
  markDismissed: () => Promise<boolean>;
  markTried: () => Promise<boolean>;
  reset: () => Promise<boolean>;
  reconcile: (record: PlanModeHintRecord) => void;
}

export type PlanModeHintStore = StoreApi<PlanModeHintState>;

export function isPlanModeHintRetired(state: PlanModeHintState): boolean {
  return (
    state.suppressed ||
    state.record?.dismissedAt !== undefined ||
    state.record?.triedAt !== undefined
  );
}

export function isPlanModeHintAvailable(state: PlanModeHintState): boolean {
  return state.status === 'ready' && !isPlanModeHintRetired(state);
}

const FIELD: Record<Timestamped, 'shownAt' | 'dismissedAt' | 'triedAt'> = {
  shown: 'shownAt',
  dismissed: 'dismissedAt',
  tried: 'triedAt',
};

export function createPlanModeHintStore(
  persistence: PlanModeHintPersistence,
): PlanModeHintStore {
  const now = persistence.now ?? ((): Date => new Date());
  let queue: Promise<unknown> = Promise.resolve();
  let pending: PendingWrite[] = [];

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation);
    queue = result.catch(() => undefined);
    return result;
  }

  function report(error: unknown, operation: PlanModeHintOperation): void {
    persistence.onError?.(error, operation);
  }

  const store = createStore<PlanModeHintState>()((
    set,
    get,
  ): PlanModeHintState => {
    function acknowledge(
      stored: PlanModeHintRecord,
      status?: PlanModeHintStatus,
    ): void {
      const current = get().record;
      set({
        ...(status === undefined ? {} : { status }),
        record:
          current === null ? stored : mergePlanModeHintRecords(current, stored),
        ...(current !== null && stored.generation > current.generation
          ? { suppressed: false }
          : {}),
      });
    }

    async function write(entry: PendingWrite): Promise<boolean> {
      const record = get().record;
      if (get().status !== 'ready' || record === null) {
        pending.push(entry);
        return false;
      }
      const generation = entry.generation ?? record.generation;
      if (generation < record.generation) return false;
      try {
        const stored = await persistence.save({
          version: 1,
          generation,
          [FIELD[entry.kind]]: entry.at,
        });
        acknowledge(stored);
        return stored.generation === generation;
      } catch (error) {
        pending.push({ ...entry, generation });
        report(error, entry.kind);
        return false;
      }
    }

    async function flushPending(): Promise<void> {
      const retry = pending;
      pending = [];
      for (const entry of retry) await write(entry);
    }

    function action(kind: Timestamped): Promise<boolean> {
      const at = now().toISOString();
      if (kind !== 'shown') set({ suppressed: true });
      const entry: PendingWrite = {
        kind,
        at,
        generation: get().record?.generation ?? null,
      };
      return enqueue(async () => {
        await flushPending();
        return write(entry);
      });
    }

    return {
      status: 'loading',
      record: null,
      suppressed: false,
      hydrate: (): Promise<void> =>
        enqueue(async () => {
          let loaded: PlanModeHintLoadResult;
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
      markShown: (): Promise<boolean> => action('shown'),
      markDismissed: (): Promise<boolean> => action('dismissed'),
      markTried: (): Promise<boolean> => action('tried'),
      reset: (): Promise<boolean> =>
        enqueue(async () => {
          const record = get().record;
          if (get().status !== 'ready' || record === null) return false;
          try {
            const stored = await persistence.save({
              version: 1,
              generation: record.generation + 1,
            });
            pending = [];
            const current = get().record;
            set({
              record:
                current === null
                  ? stored
                  : mergePlanModeHintRecords(current, stored),
              suppressed: false,
            });
            return true;
          } catch (error) {
            report(error, 'reset');
            return false;
          }
        }),
      reconcile: (incoming): void => {
        const current = get().record;
        if (current === null) {
          set({ record: { ...incoming } });
          return;
        }
        if (incoming.generation > current.generation) {
          pending = [];
          set({ record: { ...incoming }, suppressed: false });
          return;
        }
        set({ record: mergePlanModeHintRecords(current, incoming) });
      },
    };
  });

  return store;
}
