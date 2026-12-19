'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { moveInOrder } from '@canopy/app-state';
import type { RemoteControlSessionShellState } from './remote-control-types';

export const OPTIMISTIC_SIDEBAR_ORDER_TTL_MS = 30_000;
/**
 * How long an acknowledged move may wait for the desktop's projection to
 * show it before the overview is requested again.
 */
export const OPTIMISTIC_SIDEBAR_ORDER_PROJECTION_MS = 1_500;

const WORKSPACES = 'workspaces';

/**
 * One drop: its row goes right before `before`, or last without one. A slot
 * named by its neighbor replays the same over an order that already has it,
 * so a later drop never undoes an earlier one.
 */
interface OrderMove {
  readonly generation: number;
  /** `workspaces`, or the workspace whose rows move. */
  readonly scope: string;
  readonly itemId: string;
  readonly before?: string;
  readonly expiresAt: number;
  readonly acknowledged: boolean;
  /**
   * The scope's snapshot order when the overview was requested again for
   * this acknowledged move; the next different one settles it either way.
   */
  readonly refreshedAt?: readonly string[];
}

function sameOrder(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

function byOrder<
  T extends { readonly localId: string; readonly order?: number },
>(items: readonly T[]): string[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort(
      (left, right) =>
        (left.item.order ?? left.index) - (right.item.order ?? right.index) ||
        left.index - right.index,
    )
    .map(({ item }) => item.localId);
}

function replay(order: readonly string[], move: OrderMove): string[] {
  if (!order.includes(move.itemId)) return [...order];
  if (move.before !== undefined && !order.includes(move.before))
    return [...order];
  const rest = order.filter((id) => id !== move.itemId);
  const index =
    move.before === undefined ? rest.length : rest.indexOf(move.before);
  rest.splice(index, 0, move.itemId);
  return rest;
}

/** The snapshot already places the row where the move put it. */
function shows(order: readonly string[], move: OrderMove): boolean {
  const index = order.indexOf(move.itemId);
  return (
    index >= 0 &&
    (move.before === undefined
      ? index === order.length - 1
      : order[index + 1] === move.before)
  );
}

/** Preserve snapshot topology while making the existing persisted-order sort
 * render the optimistic arrangement. */
function applyOrder<T extends { readonly localId: string }>(
  items: readonly T[],
  order: readonly string[],
): T[] {
  const orderById = new Map(order.map((id, index) => [id, index]));
  return items.map((item) => {
    const nextOrder = orderById.get(item.localId);
    return nextOrder === undefined ? item : { ...item, order: nextOrder };
  });
}

/**
 * Keeps portal drag ordering stable while the desktop projection catches up.
 * Each drop is queued and replayed over every snapshot until the desktop has
 * acknowledged it and a snapshot shows it. A rejected drop leaves only its
 * own entry. An acknowledged drop no projection shows asks `onUnprojected`
 * once, and the next snapshot after that settles it; a per-entry timeout
 * keeps a lost projection from pinning one.
 */
export function useOptimisticSidebarOrder(
  snapshot: RemoteControlSessionShellState,
  onUnprojected?: () => void,
): {
  readonly state: RemoteControlSessionShellState;
  readonly reorderWorkspaces: (
    activeId: string,
    overId: string,
  ) => number | null;
  readonly reorderWorktrees: (
    workspaceId: string,
    activeId: string,
    overId: string,
  ) => number | null;
  readonly acknowledgeWorkspaceOrder: (generation: number) => void;
  readonly acknowledgeWorktreeOrder: (
    workspaceId: string,
    generation: number,
  ) => void;
  readonly revertWorkspaceOrder: (generation: number) => void;
  readonly revertWorktreeOrder: (
    workspaceId: string,
    generation: number,
  ) => void;
} {
  const nextGeneration = useRef(0);
  const [moves, setMoves] = useState<readonly OrderMove[]>([]);
  const snapshotOrders = useMemo(() => {
    const orders = new Map<string, string[]>([
      [WORKSPACES, byOrder(snapshot.workspaces)],
    ]);
    const rows = new Map<string, RemoteControlSessionShellState['worktrees']>();
    for (const worktree of snapshot.worktrees) {
      const list = rows.get(worktree.workspaceLocalId) ?? [];
      list.push(worktree);
      rows.set(worktree.workspaceLocalId, list);
    }
    for (const [workspaceId, list] of rows)
      orders.set(workspaceId, byOrder(list));
    return orders;
  }, [snapshot.workspaces, snapshot.worktrees]);
  const latestOrders = useRef(snapshotOrders);
  useEffect(() => {
    latestOrders.current = snapshotOrders;
  });
  const live = useMemo(() => {
    // The desktop applies a scope's moves in order, so a snapshot showing an
    // acknowledged move shows every acknowledged move before it too.
    const shownThrough = new Map<string, number>();
    moves.forEach((move, index) => {
      if (
        move.acknowledged &&
        shows(snapshotOrders.get(move.scope) ?? [], move)
      )
        shownThrough.set(move.scope, index);
    });
    return moves.filter((move, index) => {
      if (!move.acknowledged) return true;
      if (index <= (shownThrough.get(move.scope) ?? -1)) return false;
      const order = snapshotOrders.get(move.scope) ?? [];
      return (
        move.refreshedAt === undefined || sameOrder(order, move.refreshedAt)
      );
    });
  }, [moves, snapshotOrders]);
  const rendered = useMemo(() => {
    const orders = new Map<string, readonly string[]>();
    for (const move of live) {
      const base = orders.get(move.scope) ?? snapshotOrders.get(move.scope);
      if (base) orders.set(move.scope, replay(base, move));
    }
    return orders;
  }, [live, snapshotOrders]);

  useEffect(() => {
    if (live.length === moves.length) return;
    // Settled moves are already left out of the render; the task only drops
    // their bookkeeping without a setState-in-effect cascade.
    const settled = new Set(
      moves.filter((move) => !live.includes(move)).map((m) => m.generation),
    );
    const reconciliation = window.setTimeout(
      () =>
        setMoves((current) =>
          current.filter((move) => !settled.has(move.generation)),
        ),
      0,
    );
    return () => window.clearTimeout(reconciliation);
  }, [live, moves]);

  useEffect(() => {
    if (moves.length === 0) return;
    const expiresAt = Math.min(...moves.map((move) => move.expiresAt));
    const timeout = window.setTimeout(
      () => {
        const now = Date.now();
        setMoves((current) => current.filter((move) => move.expiresAt > now));
      },
      Math.max(0, expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [moves]);

  const unprojected = useRef(onUnprojected);
  useEffect(() => {
    unprojected.current = onUnprojected;
  });
  const waiting = live.some(
    (move) => move.acknowledged && move.refreshedAt === undefined,
  );
  useEffect(() => {
    if (!waiting) return;
    const timeout = window.setTimeout(() => {
      setMoves((queued) =>
        queued.map((move) =>
          move.acknowledged && move.refreshedAt === undefined
            ? {
                ...move,
                refreshedAt: latestOrders.current.get(move.scope) ?? [],
              }
            : move,
        ),
      );
      unprojected.current?.();
    }, OPTIMISTIC_SIDEBAR_ORDER_PROJECTION_MS);
    return () => window.clearTimeout(timeout);
  }, [waiting]);

  const state = useMemo(() => {
    if (rendered.size === 0) return snapshot;
    const workspaceOrder = rendered.get(WORKSPACES);
    const workspaces = workspaceOrder
      ? applyOrder(snapshot.workspaces, workspaceOrder)
      : snapshot.workspaces;
    const worktrees = snapshot.worktrees.map((worktree) => {
      const order = rendered.get(worktree.workspaceLocalId);
      const nextOrder = order?.indexOf(worktree.localId) ?? -1;
      return nextOrder < 0 || nextOrder === worktree.order
        ? worktree
        : { ...worktree, order: nextOrder };
    });
    return { ...snapshot, workspaces, worktrees };
  }, [snapshot, rendered]);

  const enqueue = useCallback(
    (scope: string, activeId: string, overId: string): number | null => {
      const current = rendered.get(scope) ?? snapshotOrders.get(scope) ?? [];
      const after = moveInOrder(current, activeId, overId);
      if (!after) return null;
      const generation = ++nextGeneration.current;
      const before = after[after.indexOf(activeId) + 1];
      setMoves((queued) => [
        ...queued,
        {
          generation,
          scope,
          itemId: activeId,
          ...(before === undefined ? {} : { before }),
          expiresAt: Date.now() + OPTIMISTIC_SIDEBAR_ORDER_TTL_MS,
          acknowledged: false,
        },
      ]);
      return generation;
    },
    [rendered, snapshotOrders],
  );
  const acknowledge = useCallback(
    (scope: string, generation: number): void =>
      setMoves((queued) =>
        queued.map((move) =>
          move.generation === generation && move.scope === scope
            ? { ...move, acknowledged: true }
            : move,
        ),
      ),
    [],
  );
  const revert = useCallback(
    (scope: string, generation: number): void =>
      setMoves((queued) =>
        queued.filter(
          (move) => move.generation !== generation || move.scope !== scope,
        ),
      ),
    [],
  );

  return {
    state,
    reorderWorkspaces: useCallback(
      (activeId: string, overId: string) =>
        enqueue(WORKSPACES, activeId, overId),
      [enqueue],
    ),
    reorderWorktrees: enqueue,
    acknowledgeWorkspaceOrder: useCallback(
      (generation: number) => acknowledge(WORKSPACES, generation),
      [acknowledge],
    ),
    acknowledgeWorktreeOrder: acknowledge,
    revertWorkspaceOrder: useCallback(
      (generation: number) => revert(WORKSPACES, generation),
      [revert],
    ),
    revertWorktreeOrder: revert,
  };
}
