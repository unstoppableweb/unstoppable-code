'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  INSTALLED_ITEM_COMPANION_NOT_REMOVED,
  type InstalledItemMutationResult,
  type InstalledItemSnapshot,
  type InstalledItemStatus,
  type InstalledItemTarget,
  type InstalledItemUninstallTarget,
  type UninstallInstalledItemRequest,
} from '@canopy/protocol/installed-items';
import {
  deviceServerDeletedWithIncompleteCleanup,
  findInstalledItem,
  installedItemTargetKey,
  type InstalledItemMutationOutcome,
  type InstalledItemSnapshotState,
  type InstalledItemStatusController,
  type InstalledItemStatusSource,
} from './installed-item-status';

const READ_FAILED = 'Status could not be loaded. Refresh to try again.';
const LOADING: InstalledItemSnapshotState = { kind: 'loading' };
const NO_PENDING_KEYS: ReadonlySet<string> = new Set();
const MUTATION_UNCONFIRMED =
  'The change is not confirmed. Refresh the status or try again.';
const RETIRED_PICKER_OUTCOME: InstalledItemMutationOutcome = {
  ok: false,
  notices: [],
};

function mutationOutcome(
  result: InstalledItemMutationResult,
  target: InstalledItemTarget,
): InstalledItemMutationOutcome {
  const item = findInstalledItem(result.snapshot, target);
  const notices = item?.notices ?? [];
  if (result.success && result.errors.length === 0)
    return { ok: true, notices };
  // The item went; only copies its Add linked stay (CAN-9832).
  const key = installedItemTargetKey(target);
  if (
    result.removed.some((each) => installedItemTargetKey(each) === key) &&
    result.errors.every(
      (error) => error.code === INSTALLED_ITEM_COMPANION_NOT_REMOVED,
    )
  )
    return { ok: true, notices, copiesNotRemoved: result.errors.length };
  const message = [
    ...new Set(
      result.errors
        .map((error) => error.message)
        .filter((text) => text.length > 0),
    ),
  ].join(' ');
  return {
    ok: false,
    message: message.length > 0 ? message : MUTATION_UNCONFIRMED,
    notices,
    ...(deviceServerDeletedWithIncompleteCleanup(result, target)
      ? { cleanupIncomplete: true }
      : {}),
  };
}

/**
 * Loads the host's installed-item snapshot, refetches on host change events,
 * and refetches after mutations. Only the latest read may publish state, so a
 * slow earlier read never overwrites a newer one. Mutation responses may
 * arrive out of order, so their snapshots never replace authoritative reads.
 * Pass `null` with a reason on hosts that cannot manage status.
 */
export function useInstalledItemStatuses(
  source: InstalledItemStatusSource | null,
  unsupportedReason = 'Status is unavailable here.',
): InstalledItemStatusController {
  const [state, setState] = useState<InstalledItemSnapshotState>(
    source
      ? { kind: 'loading' }
      : { kind: 'unsupported', reason: unsupportedReason },
  );
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // The source whose read `state` and `pendingKeys` describe. The reset for a
  // new source lands in an effect, so the render that swaps sources (another
  // scope, computer or connection) would otherwise still show the old rows.
  const [stateSource, setStateSource] = useState(source);
  const currentRead = useRef<{
    readonly outcome: Promise<InstalledItemSnapshot | null>;
    readonly finish: (
      result:
        | InstalledItemSnapshot
        | null
        | PromiseLike<InstalledItemSnapshot | null>,
    ) => void;
  } | null>(null);
  const sourceGenerationRef = useRef(0);
  const pendingRef = useRef(new Set<string>());

  const activeSource = useRef<InstalledItemStatusSource | null>(null);
  const startRead = useCallback(() => {
    if (!source || activeSource.current !== source) return null;

    let finish: NonNullable<typeof currentRead.current>['finish'] = () =>
      undefined;
    const outcome = new Promise<InstalledItemSnapshot | null>((resolve) => {
      finish = resolve;
    });
    const read = { outcome, finish };
    const previous = currentRead.current;
    currentRead.current = read;
    // Adopt the successor only if this read had not published yet. A read
    // that already published keeps its outcome even if the reporter hasn't
    // resumed by the time an independent refresh starts.
    previous?.finish(outcome);
    void (async (): Promise<void> => {
      try {
        const snapshot = await source.listStatus();
        if (currentRead.current !== read) return;
        setState({ kind: 'ready', snapshot });
        finish(snapshot);
      } catch (error) {
        if (currentRead.current !== read) return;
        const reason = source.unsupportedReason?.(error) ?? null;
        setState(
          reason === null
            ? { kind: 'error', message: READ_FAILED }
            : { kind: 'unsupported', reason },
        );
        finish(null);
      }
    })();
    return read;
  }, [source]);
  const refreshAndReport = useCallback(async (): Promise<boolean> => {
    const generation = sourceGenerationRef.current;
    const read = startRead();
    if (read === null) return false;
    const snapshot = await read.outcome;
    return generation === sourceGenerationRef.current && snapshot !== null;
  }, [startRead]);
  const refresh = useCallback((): void => {
    startRead();
  }, [startRead]);

  useEffect(() => {
    sourceGenerationRef.current += 1;
    pendingRef.current = new Set();
    setPendingKeys(new Set());
    setStateSource(source);
    if (!source) {
      setState({ kind: 'unsupported', reason: unsupportedReason });
      return undefined;
    }
    activeSource.current = source;
    setState({ kind: 'loading' });
    refresh();
    const unsubscribe = source.subscribe?.(refreshAndReport);
    return (): void => {
      activeSource.current = null;
      // Invalidate in-flight reads for a source that is going away.
      const read = currentRead.current;
      currentRead.current = null;
      sourceGenerationRef.current += 1;
      read?.finish(null);
      unsubscribe?.();
    };
  }, [source, unsupportedReason, refresh, refreshAndReport]);

  const run = useCallback(
    async (
      target: InstalledItemTarget,
      mutate: (
        current: InstalledItemStatusSource,
      ) => Promise<InstalledItemMutationResult>,
      confirmStatus = false,
    ): Promise<InstalledItemMutationOutcome> => {
      if (!source)
        return { ok: false, message: unsupportedReason, notices: [] };
      const key = installedItemTargetKey(target);
      const generation = sourceGenerationRef.current;
      // One mutation per item: a repeated click is ignored, not queued.
      if (pendingRef.current.has(key))
        return { ok: false, message: MUTATION_UNCONFIRMED, notices: [] };
      pendingRef.current.add(key);
      setPendingKeys(new Set(pendingRef.current));
      try {
        const result = await mutate(source);
        const outcome = mutationOutcome(result, target);
        if (generation !== sourceGenerationRef.current)
          return confirmStatus ? RETIRED_PICKER_OUTCOME : outcome;
        const read = startRead();
        if (!confirmStatus || !outcome.ok || read === null) return outcome;
        const snapshot = await read.outcome;
        if (generation !== sourceGenerationRef.current)
          return RETIRED_PICKER_OUTCOME;
        const effectiveStatus =
          snapshot && findInstalledItem(snapshot, target)?.status;
        return effectiveStatus ? { ...outcome, effectiveStatus } : outcome;
      } catch (error) {
        if (generation === sourceGenerationRef.current) startRead();
        else if (confirmStatus) return RETIRED_PICKER_OUTCOME;
        // Fixed copy: a caught message can quote paths. The caught error
        // stays on a non-enumerable `cause` for local debugging.
        const outcome: InstalledItemMutationOutcome = {
          ok: false,
          message: MUTATION_UNCONFIRMED,
          notices: [],
        };
        Object.defineProperty(outcome, 'cause', {
          value: error,
          enumerable: false,
        });
        return outcome;
      } finally {
        if (generation === sourceGenerationRef.current) {
          pendingRef.current.delete(key);
          setPendingKeys(new Set(pendingRef.current));
        }
      }
    },
    [source, unsupportedReason, startRead],
  );

  const setStatus = useCallback(
    (target: InstalledItemTarget, status: InstalledItemStatus) =>
      run(target, (current) => current.setStatus({ target, status }), true),
    [run],
  );
  const uninstall = useCallback(
    (
      target: InstalledItemUninstallTarget,
      companions?: UninstallInstalledItemRequest['companions'],
    ) =>
      run(target, (current) =>
        current.uninstall(
          companions !== undefined && companions.length > 0
            ? { target, companions }
            : { target },
        ),
      ),
    [run],
  );

  const unsupported = useMemo<InstalledItemSnapshotState>(
    () => ({ kind: 'unsupported', reason: unsupportedReason }),
    [unsupportedReason],
  );
  const current = stateSource === source;
  return {
    state: current ? state : source ? LOADING : unsupported,
    pendingKeys: current ? pendingKeys : NO_PENDING_KEYS,
    refresh,
    refreshAndReport,
    setStatus,
    uninstall,
  };
}
