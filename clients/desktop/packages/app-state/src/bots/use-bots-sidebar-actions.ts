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

export const BOTS_PENDING_FALLBACK_MS = 5_000;

export interface BotsSidebarActionsOptions {
  readonly onWriteFailed?: (reason: BotsWriteFailureReason) => void;
  readonly onWriteSucceeded?: () => void;
  readonly onArchive?: (bot: BotRecord) => void;
}

export interface BotsSidebarActions {
  readonly writable: boolean;
  readonly placementWritable: boolean;
  readonly setPinnedToTop: (bot: BotRecord, next: boolean) => void;
  readonly hideFromSidebar: (bot: BotRecord) => void;
  readonly archive: ((bot: BotRecord) => void) | null;
  readonly showInSidebar: (bot: BotRecord, next: boolean) => void;
  readonly togglePin: (bot: BotRecord, projectId: string) => void;
  readonly unpinFromProject: (bot: BotRecord, projectId: string) => void;
  readonly pendingBotIds: ReadonlySet<string>;
}

type KeyedWrite = (idempotencyKey: string) => Promise<BotsWriteResult>;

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
