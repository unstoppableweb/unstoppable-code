'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BotsClient,
  BotsSnapshot,
  BotsWriteFailureReason,
  BotsWriteResult,
} from '@canopy/app-core';
import type {
  BotPlacementPatch,
  BotRecord,
} from '@canopy/protocol/canopy-core/core';

/** The longest a row waits for its acknowledged revision after a write. */
export const BOTS_PENDING_FALLBACK_MS = 5_000;

export interface BotsSidebarActionsOptions {
  /** A write was refused or failed; the host says why. */
  readonly onWriteFailed?: (reason: BotsWriteFailureReason) => void;
  /** A write succeeded, so the host can clear an earlier failure. */
  readonly onWriteSucceeded?: () => void;
  /**
   * Archive from a row menu (BOTS-56): the host shows the confirmation and
   * the progress where it can. Omitted, rows offer no Archive.
   */
  readonly onArchive?: (bot: BotRecord) => void;
}

/**
 * The person's sidebar placement of a Bot (BOTS-08). `writable` is false
 * while the snapshot is not writable or the host offers no placement writes;
 * shared UI then renders read-only and every action is a no-op.
 */
export interface BotsSidebarActions {
  readonly writable: boolean;
  /**
   * Whether the host serves the person's placement writes
   * (`BotsClient.servesPlacement`): Pin to top, Pin to project, Hide from
   * sidebar and Hidden Bots. Shared UI omits those controls when false;
   * Settings and Archive follow `writable` and the host's own props.
   */
  readonly placementWritable: boolean;
  readonly setPinnedToTop: (bot: BotRecord, next: boolean) => void;
  /**
   * Hide from sidebar: hides the Bot's Bots section row only. The Bot keeps
   * running and is never deleted or archived; Archive is `archive`.
   */
  readonly hideFromSidebar: (bot: BotRecord) => void;
  /**
   * Archive (BOTS-56), which stops all of a custom Bot's activity first;
   * `null` when the host offers none here.
   */
  readonly archive: ((bot: BotRecord) => void) | null;
  /** Lists a hidden Bot in the Bots section again (Hidden Bots). */
  readonly showInSidebar: (bot: BotRecord, next: boolean) => void;
  /** Pins the Bot to a project, or unpins it, keeping other pins in order. */
  readonly togglePin: (bot: BotRecord, projectId: string) => void;
  readonly unpinFromProject: (bot: BotRecord, projectId: string) => void;
  /** Bots with a write in flight; their write controls are disabled. */
  readonly pendingBotIds: ReadonlySet<string>;
}

type KeyedWrite = (idempotencyKey: string) => Promise<BotsWriteResult>;

/**
 * Sidebar placement writes through the host's Bot registry
 * (`core.bots.placement.update` and `.pins.set`). One write per Bot at a
 * time: a second action on a pending Bot is ignored. Each action makes one
 * idempotency key and replays it once when the outcome is unknown
 * (`offline`). After a success the row stays pending until the snapshot
 * holds the acknowledged revision (or a fallback passes), so the next action
 * never sends the old revision. Never writes locally.
 */
export function useBotsSidebarActions(
  bots: BotsClient | undefined,
  snapshot: BotsSnapshot,
  options?: BotsSidebarActionsOptions,
): BotsSidebarActions {
  const [pendingBotIds, setPendingBotIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const pending = useRef(new Set<string>());
  const awaiting = useRef(new Map<string, number>());
  const fallbacks = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mounted = useRef(false);
  const latestSnapshot = useRef(snapshot);
  latestSnapshot.current = snapshot;
  const onWriteFailed = useRef(options?.onWriteFailed);
  const onWriteSucceeded = useRef(options?.onWriteSucceeded);
  onWriteFailed.current = options?.onWriteFailed;
  onWriteSucceeded.current = options?.onWriteSucceeded;
  const onArchive = options?.onArchive;
  const archive = useMemo(
    () => (onArchive === undefined ? null : onArchive),
    [onArchive],
  );

  const publish = useCallback((): void => {
    if (mounted.current) setPendingBotIds(new Set(pending.current));
  }, []);

  const release = useCallback(
    (botId: string): void => {
      awaiting.current.delete(botId);
      const timer = fallbacks.current.get(botId);
      if (timer !== undefined) clearTimeout(timer);
      fallbacks.current.delete(botId);
      if (pending.current.delete(botId)) publish();
    },
    [publish],
  );

  useEffect(() => {
    mounted.current = true;
    const timers = fallbacks.current;
    return (): void => {
      mounted.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Release a row once the snapshot shows its acknowledged revision, or the
  // Bot is gone, or Bots became unavailable.
  useEffect(() => {
    for (const [botId, revision] of [...awaiting.current]) {
      if (snapshot.status !== 'ready') {
        release(botId);
        continue;
      }
      const shown = snapshot.bots.find((bot) => bot.botId === botId);
      if (shown === undefined || shown.revision >= revision) release(botId);
    }
  }, [snapshot, release]);

  const run = useCallback(
    async (bot: BotRecord, write: KeyedWrite): Promise<void> => {
      if (pending.current.has(bot.botId)) return;
      pending.current.add(bot.botId);
      publish();
      const idempotencyKey = globalThis.crypto.randomUUID();
      let result: BotsWriteResult;
      try {
        result = await write(idempotencyKey);
        if (!result.ok && result.reason === 'offline')
          result = await write(idempotencyKey);
      } catch {
        result = { ok: false, reason: 'unavailable' };
      }
      if (!result.ok) {
        release(bot.botId);
        onWriteFailed.current?.(result.reason);
        return;
      }
      onWriteSucceeded.current?.();
      const latest = latestSnapshot.current;
      const shown =
        latest.status === 'ready'
          ? latest.bots.find((row) => row.botId === bot.botId)
          : undefined;
      if (shown !== undefined && shown.revision >= result.bot.revision) {
        release(bot.botId);
        return;
      }
      awaiting.current.set(bot.botId, result.bot.revision);
      fallbacks.current.set(
        bot.botId,
        setTimeout((): void => release(bot.botId), BOTS_PENDING_FALLBACK_MS),
      );
    },
    [publish, release],
  );

  const writable =
    bots !== undefined && snapshot.status === 'ready' && snapshot.writable;
  const placementWritable = writable && bots?.servesPlacement === true;

  const patch = useCallback(
    (bot: BotRecord, value: BotPlacementPatch): void => {
      if (!placementWritable || bots === undefined) return;
      void run(bot, (idempotencyKey) =>
        bots.updatePlacement({
          botId: bot.botId,
          expectedRevision: bot.revision,
          patch: value,
          _meta: { idempotencyKey },
        }),
      );
    },
    [bots, run, placementWritable],
  );

  const setPins = useCallback(
    (bot: BotRecord, projectIds: string[]): void => {
      if (!placementWritable || bots === undefined) return;
      void run(bot, (idempotencyKey) =>
        bots.setPlacementPins({
          botId: bot.botId,
          expectedRevision: bot.revision,
          projectIds,
          _meta: { idempotencyKey },
        }),
      );
    },
    [bots, run, placementWritable],
  );

  const setPinnedToTop = useCallback(
    (bot: BotRecord, next: boolean): void => patch(bot, { pinnedToTop: next }),
    [patch],
  );
  const hideFromSidebar = useCallback(
    (bot: BotRecord): void => patch(bot, { showInSidebar: false }),
    [patch],
  );
  const showInSidebar = useCallback(
    (bot: BotRecord, next: boolean): void =>
      patch(bot, { showInSidebar: next }),
    [patch],
  );
  const unpinFromProject = useCallback(
    (bot: BotRecord, projectId: string): void =>
      setPins(
        bot,
        bot.pins.map((pin) => pin.projectId).filter((id) => id !== projectId),
      ),
    [setPins],
  );
  const togglePin = useCallback(
    (bot: BotRecord, projectId: string): void => {
      const ids = bot.pins.map((pin) => pin.projectId);
      setPins(
        bot,
        ids.includes(projectId)
          ? ids.filter((id) => id !== projectId)
          : [...ids, projectId],
      );
    },
    [setPins],
  );

  return useMemo(
    () => ({
      writable,
      placementWritable,
      setPinnedToTop,
      hideFromSidebar,
      archive,
      showInSidebar,
      togglePin,
      unpinFromProject,
      pendingBotIds,
    }),
    [
      archive,
      writable,
      placementWritable,
      setPinnedToTop,
      hideFromSidebar,
      showInSidebar,
      togglePin,
      unpinFromProject,
      pendingBotIds,
    ],
  );
}
