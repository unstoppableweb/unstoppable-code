'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteControlSessionShellState } from './remote-control-types';

export const OPTIMISTIC_SIDEBAR_ORDER_TTL_MS = 30_000;

interface OrderOverride {
  readonly before: readonly string[];
  readonly after: readonly string[];
  readonly generation: number;
  readonly expiresAt: number;
}

function ids<T extends { readonly localId: string }>(
  items: readonly T[],
): string[] {
  return items.map((item) => item.localId);
}

function sameOrder(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

function movedOrder(
  order: readonly string[],
  activeId: string,
  overId: string,
): readonly string[] | null {
  const fromIndex = order.indexOf(activeId);
  const toIndex = order.indexOf(overId);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return null;
  const result = [...order];
  const [moved] = result.splice(fromIndex, 1);
  if (moved === undefined) return null;
  result.splice(toIndex, 0, moved);
  return result;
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
 * Keeps portal-only drag ordering stable while the desktop projection catches
 * up. Any snapshot that moves away from the pre-drop order reconciles the
 * override; a per-entry timeout prevents a lost projection from pinning it.
 */
export function useOptimisticSidebarOrder(
  snapshot: RemoteControlSessionShellState,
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
  readonly revertWorkspaceOrder: (generation: number) => void;
  readonly revertWorktreeOrder: (
    workspaceId: string,
    generation: number,
  ) => void;
} {
  const nextGeneration = useRef(0);
  const [workspaceOverride, setWorkspaceOverride] =
    useState<OrderOverride | null>(null);
  const [worktreeOverrides, setWorktreeOverrides] = useState<
    ReadonlyMap<string, OrderOverride>
  >(new Map());
  const snapshotWorkspaceOrder = useMemo(
    () => ids(snapshot.workspaces),
    [snapshot.workspaces],
  );
  const effectiveWorkspaceOverride =
    workspaceOverride &&
    sameOrder(snapshotWorkspaceOrder, workspaceOverride.before)
      ? workspaceOverride
      : null;
  const effectiveWorktreeOverrides = useMemo(
    () =>
      new Map(
        [...worktreeOverrides].filter(([workspaceId, override]) =>
          sameOrder(
            ids(
              snapshot.worktrees.filter(
                (worktree) => worktree.workspaceLocalId === workspaceId,
              ),
            ),
            override.before,
          ),
        ),
      ),
    [snapshot.worktrees, worktreeOverrides],
  );
  const renderedWorkspaceOrder =
    effectiveWorkspaceOverride?.after ?? snapshotWorkspaceOrder;

  useEffect(() => {
    if (!workspaceOverride) return;
    const timeout = window.setTimeout(
      () =>
        setWorkspaceOverride((current) =>
          current?.generation === workspaceOverride.generation ? null : current,
        ),
      Math.max(0, workspaceOverride.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [workspaceOverride]);

  useEffect(() => {
    if (!workspaceOverride || effectiveWorkspaceOverride) return;
    // Reconciliation is derived during render; defer state cleanup one task to
    // avoid a synchronous effect update/cascading render while that render is
    // being committed. The ineffective override is already excluded from UI.
    const reconciliation = window.setTimeout(
      () =>
        setWorkspaceOverride((current) =>
          current?.generation === workspaceOverride.generation ? null : current,
        ),
      0,
    );
    return () => window.clearTimeout(reconciliation);
  }, [effectiveWorkspaceOverride, workspaceOverride]);

  useEffect(() => {
    if (worktreeOverrides.size === 0) return;
    const expiresAt = Math.min(
      ...[...worktreeOverrides.values()].map((override) => override.expiresAt),
    );
    const timeout = window.setTimeout(
      () => {
        const now = Date.now();
        setWorktreeOverrides(
          (current) =>
            new Map(
              [...current].filter(([, override]) => override.expiresAt > now),
            ),
        );
      },
      Math.max(0, expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [worktreeOverrides]);

  useEffect(() => {
    if (effectiveWorktreeOverrides.size === worktreeOverrides.size) return;
    // As above, ineffective entries are already excluded from rendering; the
    // task only removes stale bookkeeping without a setState-in-effect cascade.
    const reconciliation = window.setTimeout(
      () => setWorktreeOverrides(effectiveWorktreeOverrides),
      0,
    );
    return () => window.clearTimeout(reconciliation);
  }, [effectiveWorktreeOverrides, worktreeOverrides]);

  const state = useMemo(() => {
    const workspaces = effectiveWorkspaceOverride
      ? applyOrder(snapshot.workspaces, effectiveWorkspaceOverride.after)
      : snapshot.workspaces;
    if (effectiveWorktreeOverrides.size === 0) {
      return workspaces === snapshot.workspaces
        ? snapshot
        : { ...snapshot, workspaces };
    }
    const worktrees = snapshot.worktrees.map((worktree) => {
      const override = effectiveWorktreeOverrides.get(
        worktree.workspaceLocalId,
      );
      if (!override) return worktree;
      const nextOrder = override.after.indexOf(worktree.localId);
      return nextOrder < 0 ? worktree : { ...worktree, order: nextOrder };
    });
    return { ...snapshot, workspaces, worktrees };
  }, [snapshot, effectiveWorkspaceOverride, effectiveWorktreeOverrides]);

  const renderedWorktreeOrders = useMemo(() => {
    const result = new Map<string, string[]>();
    for (const worktree of snapshot.worktrees) {
      const order = result.get(worktree.workspaceLocalId) ?? [];
      order.push(worktree.localId);
      result.set(worktree.workspaceLocalId, order);
    }
    for (const [workspaceId, override] of effectiveWorktreeOverrides) {
      result.set(workspaceId, [...override.after]);
    }
    return result;
  }, [effectiveWorktreeOverrides, snapshot.worktrees]);

  const reorderWorkspaces = useCallback(
    (activeId: string, overId: string): number | null => {
      const after = movedOrder(renderedWorkspaceOrder, activeId, overId);
      if (!after) return null;
      const generation = ++nextGeneration.current;
      setWorkspaceOverride({
        before: snapshotWorkspaceOrder,
        after,
        generation,
        expiresAt: Date.now() + OPTIMISTIC_SIDEBAR_ORDER_TTL_MS,
      });
      return generation;
    },
    [renderedWorkspaceOrder, snapshotWorkspaceOrder],
  );
  const reorderWorktrees = useCallback(
    (workspaceId: string, activeId: string, overId: string): number | null => {
      const rendered = renderedWorktreeOrders.get(workspaceId) ?? [];
      const after = movedOrder(rendered, activeId, overId);
      if (!after) return null;
      const generation = ++nextGeneration.current;
      const before = ids(
        snapshot.worktrees.filter(
          (worktree) => worktree.workspaceLocalId === workspaceId,
        ),
      );
      setWorktreeOverrides((current) =>
        new Map(current).set(workspaceId, {
          before,
          after,
          generation,
          expiresAt: Date.now() + OPTIMISTIC_SIDEBAR_ORDER_TTL_MS,
        }),
      );
      return generation;
    },
    [renderedWorktreeOrders, snapshot.worktrees],
  );

  return {
    state,
    reorderWorkspaces,
    reorderWorktrees,
    revertWorkspaceOrder: useCallback((generation: number): void => {
      setWorkspaceOverride((current) =>
        current?.generation === generation ? null : current,
      );
    }, []),
    revertWorktreeOrder: useCallback(
      (workspaceId: string, generation: number): void =>
        setWorktreeOverrides((current) => {
          if (current.get(workspaceId)?.generation !== generation) {
            return current;
          }
          const next = new Map(current);
          next.delete(workspaceId);
          return next;
        }),
      [],
    ),
  };
}
