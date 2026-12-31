import { create } from 'zustand';
import {
  DELEGATION_TRANSCRIPT_CHAT_LOG,
  type AgentDelegationSnapshot,
  type AgentDelegationTranscript,
  type AgentDelegationTranscriptItem,
} from '@canopy/protocol/delegation';
import type { ManagedDelegationProgress } from '@canopy/ui-app';
import { isWebCoreScope } from '@/lib/chat-authority';

export const DELEGATION_TRANSCRIPT_RUN_LIMIT = 48;

export interface DelegationTranscriptSource {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly archivedContainerId?: string;
  readonly standaloneHistory?: boolean;
}

export interface DelegationRunEntry {
  readonly live?: AgentDelegationTranscript;
  readonly streamProgress?: ManagedDelegationProgress & {
    readonly sequence: number;
    readonly arrivalStamp: number;
  };
  readonly streamHydrated?: {
    readonly progress: ManagedDelegationProgress;
    readonly requestArrivalStamp: number;
  };
  readonly hydrated?: {
    readonly snapshot: AgentDelegationSnapshot;
    readonly revision: number;
  };
  readonly snapshotRequested?: boolean;
  readonly partial?: boolean;
  readonly logged?: readonly AgentDelegationTranscriptItem[];
  readonly loading?: boolean;
  readonly failed?: boolean;
}

interface DelegationTranscriptState {
  runs: Readonly<Record<string, DelegationRunEntry>>;
  order: readonly string[];
  applyLive: (
    target: Pick<
      DelegationTranscriptSource,
      'projectId' | 'worktreeId' | 'chatId'
    >,
    transcript: AgentDelegationTranscript,
  ) => void;
  load: (
    source: DelegationTranscriptSource,
    run: { delegationId: string; runGeneration: number },
  ) => void;
  hydrateCurrent: (
    source: DelegationTranscriptSource,
    run: {
      delegationId: string;
      runGeneration: number;
      transcriptStore?: string;
    },
  ) => void;
  reset: () => void;
}

export function delegationRunKey(
  source: Pick<
    DelegationTranscriptSource,
    'projectId' | 'worktreeId' | 'chatId'
  > &
    Partial<
      Pick<
        DelegationTranscriptSource,
        'archivedContainerId' | 'standaloneHistory'
      >
    >,
  run: { delegationId: string; runGeneration: number },
): string {
  const copy = source.archivedContainerId
    ? `archive:${source.archivedContainerId}`
    : source.standaloneHistory
      ? 'history'
      : 'live';
  return `${copy}/${source.projectId}/${source.worktreeId}/${source.chatId}/${run.delegationId}:${String(run.runGeneration)}`;
}

function mergeItems(
  base: readonly AgentDelegationTranscriptItem[],
  updates: readonly AgentDelegationTranscriptItem[],
): AgentDelegationTranscriptItem[] {
  const byId = new Map(base.map((item) => [item.id, item]));
  for (const item of updates) byId.set(item.id, item);
  return Array.from(byId.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

const heldRuns = new Map<string, number>();

function isStreamBackedDelegation(
  transcriptStore: string | undefined,
): boolean {
  return (
    transcriptStore !== undefined &&
    transcriptStore !== DELEGATION_TRANSCRIPT_CHAT_LOG
  );
}

let arrivalCounter = 0;

function nextArrivalStamp(): number {
  arrivalCounter += 1;
  return arrivalCounter;
}

function progressFromSnapshot(
  snapshot: AgentDelegationSnapshot,
  runGeneration: number,
): ManagedDelegationProgress {
  return {
    runGeneration,
    status: snapshot.status,
    ...(snapshot.phase === undefined ? {} : { phase: snapshot.phase }),
    ...(snapshot.queue === undefined ? {} : { queue: snapshot.queue }),
    ...(snapshot.approvalPending === undefined
      ? {}
      : { approvalPending: snapshot.approvalPending }),
  };
}

export function holdDelegationRun(key: string): () => void {
  heldRuns.set(key, (heldRuns.get(key) ?? 0) + 1);
  return () => {
    const count = (heldRuns.get(key) ?? 1) - 1;
    if (count > 0) heldRuns.set(key, count);
    else heldRuns.delete(key);
  };
}

function touch(
  state: Pick<DelegationTranscriptState, 'runs' | 'order'>,
  key: string,
  entry: DelegationRunEntry,
): Pick<DelegationTranscriptState, 'runs' | 'order'> {
  const order = [...state.order.filter((candidate) => candidate !== key), key];
  const runs: Record<string, DelegationRunEntry> = {
    ...state.runs,
    [key]: entry,
  };
  for (
    let index = 0;
    order.length > DELEGATION_TRANSCRIPT_RUN_LIMIT && index < order.length;
  ) {
    const candidate = order[index];
    if (candidate === undefined || heldRuns.has(candidate)) {
      index += 1;
      continue;
    }
    order.splice(index, 1);
    delete runs[candidate];
  }
  return { runs, order };
}

export const useDelegationTranscriptStore = create<DelegationTranscriptState>(
  (set, get) => ({
    runs: {},
    order: [],
    applyLive: (target, transcript): void => {
      if (isStreamBackedDelegation(transcript.transcriptStore)) {
        if (
          transcript.snapshot.delegationId !== transcript.delegationId ||
          (transcript.snapshot.runGeneration !== undefined &&
            transcript.snapshot.runGeneration !== transcript.runGeneration)
        )
          return;
        const key = delegationRunKey(target, transcript);
        const arrivalStamp = nextArrivalStamp();
        set((state) => {
          const entry = state.runs[key];
          const previous = entry?.streamProgress;
          if (previous && previous.sequence >= transcript.sequence)
            return state;
          return touch(state, key, {
            ...entry,
            streamProgress: {
              ...progressFromSnapshot(
                transcript.snapshot,
                transcript.runGeneration,
              ),
              sequence: transcript.sequence,
              arrivalStamp,
            },
          });
        });
        return;
      }
      if (transcript.transcriptStore !== DELEGATION_TRANSCRIPT_CHAT_LOG) return;
      const key = delegationRunKey(target, transcript);
      let readLog = false;
      set((state) => {
        const entry = state.runs[key];
        const previous = entry?.live;
        if (
          previous &&
          (previous.sequence > transcript.sequence ||
            (previous.sequence === transcript.sequence &&
              transcript.transcriptMode === 'patch'))
        )
          return state;
        if (transcript.transcriptMode !== 'patch')
          return touch(state, key, {
            ...entry,
            live: transcript,
            partial: false,
          });
        const base = previous?.transcript ?? entry?.logged;
        readLog = base === undefined;
        return touch(state, key, {
          ...entry,
          live: {
            ...transcript,
            transcript: mergeItems(base ?? [], transcript.transcript),
          },
          partial: entry?.partial === true || base === undefined,
        });
      });
      if (readLog) get().load(target, transcript);
    },
    hydrateCurrent: (source, run): void => {
      if (source.archivedContainerId || source.standaloneHistory) return;
      if (isWebCoreScope(source.projectId)) return;
      const key = delegationRunKey(source, run);
      const streamBacked = isStreamBackedDelegation(run.transcriptStore);
      const entry = get().runs[key];
      if (entry?.snapshotRequested || (!streamBacked && entry?.live)) return;
      set((state) =>
        touch(state, key, { ...state.runs[key], snapshotRequested: true }),
      );
      void Promise.resolve()
        .then(() => {
          const requestArrivalStamp = nextArrivalStamp();
          return window.api.managedDelegation
            .transcriptPage({
              projectId: source.projectId,
              worktreeId: source.worktreeId,
              chatId: source.chatId,
              delegationId: run.delegationId,
              runGeneration: run.runGeneration,
            })
            .then((result) => ({ result, requestArrivalStamp }));
        })
        .then(
          ({ result, requestArrivalStamp }) => {
            if (
              !result.ok ||
              result.runGeneration !== run.runGeneration ||
              result.snapshot.delegationId !== run.delegationId ||
              (result.snapshot.runGeneration !== undefined &&
                result.snapshot.runGeneration !== run.runGeneration)
            )
              return;
            set((state) => {
              const current = state.runs[key];
              if (
                streamBacked &&
                current?.streamProgress &&
                current.streamProgress.arrivalStamp > requestArrivalStamp
              )
                return state;
              if (
                !current ||
                (!streamBacked && current.live) ||
                (current.hydrated &&
                  current.hydrated.revision >= result.revision)
              )
                return state;
              if (streamBacked)
                return touch(state, key, {
                  ...current,
                  streamHydrated: {
                    progress: progressFromSnapshot(
                      result.snapshot,
                      run.runGeneration,
                    ),
                    requestArrivalStamp,
                  },
                });
              return touch(state, key, {
                ...current,
                hydrated: {
                  snapshot: result.snapshot,
                  revision: result.revision,
                },
              });
            });
          },
          () => undefined,
        );
    },
    load: (source, run): void => {
      if (isWebCoreScope(source.projectId)) return;
      const key = delegationRunKey(source, run);
      const entry = get().runs[key];
      if (
        entry &&
        (entry.logged || entry.loading || (entry.live && !entry.partial))
      )
        return;
      set((state) => touch(state, key, { ...state.runs[key], loading: true }));
      const settle = (next: DelegationRunEntry): void => {
        set((state) => {
          const current = state.runs[key];
          if (current?.live) {
            if (!current.partial || !next.logged)
              return touch(state, key, { ...current, loading: false });
            return touch(state, key, {
              ...current,
              logged: next.logged,
              loading: false,
              partial: false,
              live: {
                ...current.live,
                transcript: mergeItems(next.logged, current.live.transcript),
              },
            });
          }
          return touch(state, key, { ...current, ...next, loading: false });
        });
      };
      void window.api.managedDelegation
        .transcript({
          projectId: source.projectId,
          worktreeId: source.worktreeId,
          chatId: source.chatId,
          delegationId: run.delegationId,
          runGeneration: run.runGeneration,
          ...(source.archivedContainerId
            ? { archivedContainerId: source.archivedContainerId }
            : {}),
          ...(source.standaloneHistory ? { standaloneHistory: true } : {}),
        })
        .then(
          (result) => {
            settle(result.ok ? { logged: result.items } : { failed: true });
          },
          () => {
            settle({ failed: true });
          },
        );
    },
    reset: (): void => {
      set({ runs: {}, order: [] });
    },
  }),
);
