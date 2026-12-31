import { useCallback, useEffect, useRef, useState } from 'react';
import { offerLifecycleJournalQuarantine } from '@canopy/app-state';
import { extractIpcErrorMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import type { SidebarBatchUnitLabel } from '@canopy/ui-shared/components';

export type { SidebarBatchUnitLabel } from '@canopy/ui-shared/components';

export type SidebarBatchRemovalMode = 'archive' | 'delete';

export interface SidebarBatchRemovalOptions {
  readonly mode: SidebarBatchRemovalMode;
  readonly deleteBranch?: boolean;
  readonly expectedBranchName?: string;
  readonly onRowHidden?: () => void;
}

export interface SidebarBatchTarget {
  readonly key: string;
  readonly branchName?: string;
}

export type RemoveRowInBatch<T extends SidebarBatchTarget> = (
  target: T,
  options: SidebarBatchRemovalOptions,
) => Promise<void>;

export type SidebarBatchRemovalPhase = 'confirm' | 'running' | 'results';

export interface SidebarBatchRemovalUiState {
  readonly open: boolean;
  readonly mode: SidebarBatchRemovalMode;
  readonly count: number;
  readonly phase: SidebarBatchRemovalPhase;
}

export type SidebarBatchItemStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'failed'
  | 'skipped';

export interface SidebarBatchItem<T extends SidebarBatchTarget> {
  readonly batchId: string;
  readonly mode: SidebarBatchRemovalMode;
  readonly target: T;
  readonly status: SidebarBatchItemStatus;
  readonly reason?: string;
  readonly dropped?: true;
  readonly cleanup?: 'running' | 'succeeded' | 'failed';
  readonly retired?: true;
}

export interface SidebarBatchResult<T extends SidebarBatchTarget> {
  readonly items: readonly SidebarBatchItem<T>[];
  readonly allSucceeded: boolean;
  readonly remainingKeys: readonly string[];
}

export function orderSidebarBatchTargets<T extends SidebarBatchTarget>(
  targets: readonly T[],
  activeKey: string | undefined,
): T[] {
  if (activeKey === undefined) return [...targets];
  return [
    ...targets.filter((target) => target.key !== activeKey),
    ...targets.filter((target) => target.key === activeKey),
  ];
}

export function sidebarBatchFailureReason(
  error: unknown,
  mode: SidebarBatchRemovalMode,
  unit: SidebarBatchUnitLabel,
): string {
  if (error instanceof Error && error.message.trim() !== '') {
    return extractIpcErrorMessage(error);
  }
  if (typeof error === 'string' && error.trim() !== '') {
    return extractIpcErrorMessage(error);
  }
  return mode === 'archive'
    ? `Couldn't archive this ${unit.singular}`
    : `Couldn't delete this ${unit.singular}`;
}

export interface SidebarBatchRemovalStart<T extends SidebarBatchTarget> {
  readonly batchId: string;
  readonly targets: readonly T[];
  readonly options: SidebarBatchRemovalOptions;
  readonly activeKey?: string;
  readonly unit: SidebarBatchUnitLabel;
}

export interface SidebarRemovalQueueState<T extends SidebarBatchTarget> {
  readonly items: readonly SidebarBatchItem<T>[];
  readonly running: boolean;
  readonly stopRequested: boolean;
}

export interface SidebarRemovalQueue<T extends SidebarBatchTarget> {
  readonly state: () => SidebarRemovalQueueState<T>;
  readonly enqueue: (
    input: SidebarBatchRemovalStart<T>,
  ) => Promise<SidebarBatchResult<T>>;
  readonly stop: () => void;
  readonly reset: () => void;
  readonly dismissRetired: (batchId: string) => void;
}

export interface CreateSidebarRemovalQueueInput<T extends SidebarBatchTarget> {
  readonly remove: (target: T) => RemoveRowInBatch<T> | undefined;
  readonly blockedReasonFor: (target: T) => string | undefined;
  readonly onChange?: (state: SidebarRemovalQueueState<T>) => void;
}

type RemovalOutcome =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'succeeded' }
  | { readonly kind: 'failed'; readonly error: unknown };

interface QueuedBatch<T extends SidebarBatchTarget> {
  readonly batchId: string;
  readonly options: SidebarBatchRemovalOptions;
  readonly unit: SidebarBatchUnitLabel;
  readonly resolve: (result: SidebarBatchResult<T>) => void;
}

export const isSidebarBatchItemOpen = <T extends SidebarBatchTarget>(
  item: SidebarBatchItem<T>,
): boolean =>
  (item.status === 'pending' && item.dropped !== true) ||
  item.status === 'running';

function batchResult<T extends SidebarBatchTarget>(
  items: readonly SidebarBatchItem<T>[],
  batchId: string,
): SidebarBatchResult<T> {
  const own = items.filter((item) => item.batchId === batchId);
  return {
    items: own,
    allSucceeded: own.every((item) => item.status === 'done'),
    remainingKeys: own
      .filter((item) => item.status !== 'done')
      .map((item) => item.target.key),
  };
}

export function createSidebarRemovalQueue<T extends SidebarBatchTarget>({
  remove,
  blockedReasonFor,
  onChange,
}: CreateSidebarRemovalQueueInput<T>): SidebarRemovalQueue<T> {
  let items: readonly SidebarBatchItem<T>[] = [];
  let batches: readonly QueuedBatch<T>[] = [];
  let running = false;
  let stopRequested = false;
  const state = (): SidebarRemovalQueueState<T> => ({
    items,
    running,
    stopRequested,
  });
  const emit = (): void => onChange?.(state());
  const update = (
    item: SidebarBatchItem<T>,
    patch: Partial<Pick<SidebarBatchItem<T>, 'status' | 'reason' | 'cleanup'>>,
  ): void => {
    items = items.map((current) =>
      current.batchId === item.batchId && current.target.key === item.target.key
        ? { ...current, ...patch }
        : current,
    );
    emit();
  };
  const nextPending = (): SidebarBatchItem<T> | undefined =>
    items.find(
      (item) => item.status === 'pending' && isSidebarBatchItemOpen(item),
    );
  const settleBatches = (all: boolean): void => {
    const open: QueuedBatch<T>[] = [];
    for (const batch of batches) {
      const hasOpen = items.some(
        (item) =>
          item.batchId === batch.batchId && isSidebarBatchItemOpen(item),
      );
      if (hasOpen && !all) open.push(batch);
      else batch.resolve(batchResult(items, batch.batchId));
    }
    batches = open;
  };

  const drain = async (): Promise<void> => {
    running = true;
    emit();
    for (let item = nextPending(); item !== undefined; item = nextPending()) {
      const { target, batchId } = item;
      const hostRemove = remove(target);
      if (stopRequested || hostRemove === undefined) break;
      const batch = batches.find((queued) => queued.batchId === batchId);
      if (batch === undefined) {
        update(item, {
          status: 'failed',
          reason: sidebarBatchFailureReason(undefined, item.mode, {
            singular: 'row',
            plural: 'rows',
          }),
        });
        continue;
      }
      const { options, unit } = batch;
      try {
        const blockedReason = blockedReasonFor(target);
        if (blockedReason !== undefined) {
          update(item, { status: 'skipped', reason: blockedReason });
        } else {
          update(item, { status: 'running' });
          let markHidden = (): void => undefined;
          const hidden = new Promise<RemovalOutcome>((resolve) => {
            markHidden = (): void => resolve({ kind: 'hidden' });
          });
          const settled = hostRemove(target, {
            ...options,
            ...(target.branchName === undefined
              ? {}
              : { expectedBranchName: target.branchName }),
            onRowHidden: () => markHidden(),
          }).then(
            (): RemovalOutcome => ({ kind: 'succeeded' }),
            (error: unknown): RemovalOutcome => ({ kind: 'failed', error }),
          );
          const outcome = await Promise.race([settled, hidden]);
          if (outcome.kind === 'failed') throw outcome.error;
          if (outcome.kind === 'succeeded') {
            update(item, { status: 'done' });
          } else {
            update(item, { status: 'done', cleanup: 'running' });
            void settled.then((late) => {
              if (late.kind === 'failed') {
                offerLifecycleJournalQuarantine(late.error);
                update(item, {
                  status: 'failed',
                  cleanup: 'failed',
                  reason: sidebarBatchFailureReason(
                    late.error,
                    options.mode,
                    unit,
                  ),
                });
              } else {
                update(item, { cleanup: 'succeeded' });
                items = items.filter(
                  (current) =>
                    current.retired !== true || current.cleanup !== 'succeeded',
                );
                emit();
              }
            });
          }
        }
      } catch (error) {
        offerLifecycleJournalQuarantine(error);
        update(item, {
          status: 'failed',
          reason: sidebarBatchFailureReason(error, options.mode, unit),
        });
      }
      settleBatches(false);
    }
    running = false;
    stopRequested = false;
    items = items.map((item) =>
      item.status === 'pending' ? { ...item, dropped: true } : item,
    );
    settleBatches(true);
    emit();
  };

  return {
    state,
    enqueue: ({ batchId, targets, options, activeKey, unit }) =>
      new Promise<SidebarBatchResult<T>>((resolve) => {
        const queued = new Set(
          items.filter(isSidebarBatchItemOpen).map((item) => item.target.key),
        );
        const fresh = orderSidebarBatchTargets(targets, activeKey).filter(
          (target) => !queued.has(target.key),
        );
        if (fresh.length === 0) {
          resolve({ items: [], allSucceeded: true, remainingKeys: [] });
          return;
        }
        items = [
          ...items,
          ...fresh.map((target): SidebarBatchItem<T> => ({
            batchId,
            mode: options.mode,
            target,
            status: 'pending',
          })),
        ];
        batches = [...batches, { batchId, options, unit, resolve }];
        emit();
        if (!running) void drain();
      }),
    stop: (): void => {
      if (!running || stopRequested) return;
      stopRequested = true;
      emit();
    },
    reset: (): void => {
      if (running) return;
      items = items
        .filter(
          (item) =>
            item.cleanup === 'running' ||
            (item.retired === true && item.status === 'failed'),
        )
        .map((item) => ({ ...item, retired: true }));
      emit();
    },
    dismissRetired: (batchId): void => {
      items = items.filter(
        (item) =>
          item.retired !== true ||
          item.batchId !== batchId ||
          item.cleanup === 'running',
      );
      emit();
    },
  };
}

export interface SidebarBatchRemoval<T extends SidebarBatchTarget> {
  readonly items: readonly SidebarBatchItem<T>[];
  readonly running: boolean;
  readonly stopRequested: boolean;
  readonly enqueue: (
    input: SidebarBatchRemovalStart<T>,
  ) => Promise<SidebarBatchResult<T> | undefined>;
  readonly stop: () => void;
  readonly reset: () => void;
  readonly dismissRetired: (batchId: string) => void;
}

export interface UseSidebarBatchRemovalInput<T extends SidebarBatchTarget> {
  readonly removeFor: (target: T) => RemoveRowInBatch<T> | undefined;
  readonly canRemove: boolean;
  readonly blockedReasonFor: (target: T) => string | undefined;
}

function idleQueueState<
  T extends SidebarBatchTarget,
>(): SidebarRemovalQueueState<T> {
  return { items: [], running: false, stopRequested: false };
}

export function useSidebarBatchRemoval<T extends SidebarBatchTarget>({
  removeFor,
  canRemove,
  blockedReasonFor,
}: UseSidebarBatchRemovalInput<T>): SidebarBatchRemoval<T> {
  const [state, setState] =
    useState<SidebarRemovalQueueState<T>>(idleQueueState);
  const mountedRef = useRef(true);
  const removeForRef = useRef(removeFor);
  const canRemoveRef = useRef(canRemove);
  const blockedReasonForRef = useRef(blockedReasonFor);
  removeForRef.current = removeFor;
  canRemoveRef.current = canRemove;
  blockedReasonForRef.current = blockedReasonFor;
  const queueRef = useRef<SidebarRemovalQueue<T> | null>(null);
  if (queueRef.current === null) {
    queueRef.current = createSidebarRemovalQueue<T>({
      remove: (target) =>
        mountedRef.current ? removeForRef.current(target) : undefined,
      blockedReasonFor: (target) => blockedReasonForRef.current(target),
      onChange: (next) => {
        if (mountedRef.current) setState(next);
      },
    });
  }
  const queue = queueRef.current;

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      queue.stop();
    };
  }, [queue]);

  const enqueue = useCallback(
    async (
      input: SidebarBatchRemovalStart<T>,
    ): Promise<SidebarBatchResult<T> | undefined> =>
      canRemoveRef.current ? queue.enqueue(input) : undefined,
    [queue],
  );

  return {
    ...state,
    enqueue,
    stop: queue.stop,
    reset: queue.reset,
    dismissRetired: queue.dismissRetired,
  };
}

export interface WorktreeBatchTarget extends SidebarBatchTarget {
  readonly key: string;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

export type WorktreeBatchRemovalMode = SidebarBatchRemovalMode;
export type WorktreeBatchRemovalOptions = SidebarBatchRemovalOptions;
export type WorktreeBatchRemovalUiState = SidebarBatchRemovalUiState;
export type WorktreeBatchItem = SidebarBatchItem<WorktreeBatchTarget>;

export type RemoveWorktreeInBatch = (
  workspaceLocalId: string,
  worktreeLocalId: string,
  options: SidebarBatchRemovalOptions,
) => Promise<void>;

export interface WorktreeBatchLocalWork {
  readonly insertions?: number;
  readonly deletions?: number;
  readonly uncommitted?: boolean;
  readonly unpushed?: boolean;
}

export interface WorktreeBatchRemovalFacts {
  readonly localWork?: WorktreeBatchLocalWork;
  readonly isFolderMissing?: boolean;
  readonly blockedReason?: string;
}

export type GetWorktreeBatchRemovalFacts = (
  workspaceLocalId: string,
  worktreeLocalId: string,
) => WorktreeBatchRemovalFacts | undefined;
