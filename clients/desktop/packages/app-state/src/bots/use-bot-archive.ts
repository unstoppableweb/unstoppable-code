'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BotsArchiveFailureReason,
  BotsArchiveProgress,
  BotsClient,
  BotsSnapshot,
  BotsWriteFailureReason,
} from '@canopy/app-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type {
  BotArchiveStep,
  BotRecord,
} from '@canopy/protocol/canopy-core/core';

export const BOT_ARCHIVE_REFRESH_MS = 1_000;

export const BOT_ARCHIVE_MAX_REFRESHES = 240;

export type BotArchiveOutcome =
  | { readonly ok: true; readonly bot: BotRecord }
  | {
      readonly ok: false;
      readonly reason: BotsArchiveFailureReason;
      readonly message: string | null;
      readonly steps: readonly BotArchiveStep[] | null;
    };

export interface RunBotArchiveOptions {
  readonly stopSharing?: boolean;
  readonly onSteps: (steps: readonly BotArchiveStep[]) => void;
  readonly wait?: (ms: number) => Promise<void>;
  readonly refreshMs?: number;
  readonly maxRefreshes?: number;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function runBotArchive(
  bots: BotsClient,
  botId: BotId,
  options: RunBotArchiveOptions,
): Promise<BotArchiveOutcome> {
  const wait = options.wait ?? sleep;
  const refreshMs = options.refreshMs ?? BOT_ARCHIVE_REFRESH_MS;
  const maxRefreshes = options.maxRefreshes ?? BOT_ARCHIVE_MAX_REFRESHES;
  let steps: readonly BotArchiveStep[] | null = null;
  let refreshes = 0;
  const refresh = async (): Promise<BotsArchiveProgress> => {
    refreshes += 1;
    let progress: BotsArchiveProgress;
    try {
      progress = await bots.archiveProgress({ botId });
    } catch {
      progress = { status: 'unavailable' };
    }
    if (progress.status === 'running') {
      steps = progress.steps;
      options.onSteps(progress.steps);
    }
    return progress;
  };

  let settled = false;
  const reply = bots
    .archive(
      options.stopSharing === undefined
        ? { botId }
        : { botId, stopSharing: options.stopSharing },
    )
    .catch(() => ({
      ok: false as const,
      reason: 'offline' as const,
      message: null,
    }))
    .finally(() => {
      settled = true;
    });
  while (!settled && refreshes < maxRefreshes) {
    await Promise.race([reply, wait(refreshMs)]);
    if (settled) break;
    await refresh();
  }
  const result = await reply;
  if (result.ok) return { ok: true, bot: result.bot };
  if (result.reason !== 'offline')
    return {
      ok: false,
      reason: result.reason,
      message: result.message,
      steps,
    };

  while (refreshes < maxRefreshes) {
    const progress = await refresh();
    if (progress.status === 'idle') break;
    await wait(refreshMs);
  }
  try {
    const snapshot = await bots.list();
    const bot =
      snapshot.status === 'ready'
        ? snapshot.bots.find((row) => row.botId === botId)
        : undefined;
    if (bot?.archive?.state === 'archived') return { ok: true, bot };
  } catch {}
  return { ok: false, reason: 'offline', message: null, steps };
}

export type BotArchiveView =
  | { readonly phase: 'confirm'; readonly bot: BotRecord }
  | {
      readonly phase: 'running';
      readonly bot: BotRecord;
      readonly steps: readonly BotArchiveStep[] | null;
    }
  | {
      readonly phase: 'failed';
      readonly bot: BotRecord;
      readonly steps: readonly BotArchiveStep[] | null;
      readonly reason: BotsArchiveFailureReason;
      readonly message: string | null;
    };

export type BotArchiveNote =
  | { readonly kind: 'archived'; readonly botId: string }
  | { readonly kind: 'unarchived'; readonly botId: string }
  | {
      readonly kind: 'unarchive_failed';
      readonly botId: string;
      readonly reason: BotsWriteFailureReason;
      readonly message: string | null;
    };

export interface BotArchiveControls {
  readonly available: boolean;
  readonly view: BotArchiveView | null;
  readonly note: BotArchiveNote | null;
  readonly request: (bot: BotRecord) => void;
  readonly confirm: (stopSharing?: boolean) => void;
  readonly close: () => void;
  readonly unarchive: (bot: BotRecord) => void;
  readonly unarchivingBotIds: ReadonlySet<string>;
  readonly dismissNote: () => void;
}

export function canArchiveBot(bot: BotRecord): boolean {
  return (
    bot.kind === 'custom' && bot.deletedAt === null && bot.archive === undefined
  );
}

export function useBotArchive(
  bots: BotsClient | undefined,
  snapshot: BotsSnapshot,
): BotArchiveControls {
  const [view, setView] = useState<BotArchiveView | null>(null);
  const [note, setNote] = useState<BotArchiveNote | null>(null);
  const [unarchivingBotIds, setUnarchiving] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const mounted = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const unarchiving = useRef(new Set<string>());

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const available =
    bots !== undefined && snapshot.status === 'ready' && snapshot.writable;

  const request = useCallback(
    (bot: BotRecord): void => {
      if (!available || !canArchiveBot(bot)) return;
      if (viewRef.current?.phase === 'running') return;
      setView({ phase: 'confirm', bot });
    },
    [available],
  );

  const confirm = useCallback(
    (stopSharing?: boolean): void => {
      const current = viewRef.current;
      if (bots === undefined || current === null) return;
      if (current.phase === 'running') return;
      const { bot } = current;
      const running: BotArchiveView = { phase: 'running', bot, steps: null };
      viewRef.current = running;
      setView(running);
      void runBotArchive(bots, bot.botId, {
        ...(stopSharing === undefined ? {} : { stopSharing }),
        onSteps: (steps) => {
          if (!mounted.current) return;
          setView((prev) =>
            prev?.phase === 'running' && prev.bot.botId === bot.botId
              ? { ...prev, steps }
              : prev,
          );
        },
      }).then((outcome) => {
        if (!mounted.current) return;
        if (outcome.ok) {
          setView(null);
          setNote({ kind: 'archived', botId: bot.botId });
          return;
        }
        setView({
          phase: 'failed',
          bot,
          steps: outcome.steps,
          reason: outcome.reason,
          message: outcome.message,
        });
      });
    },
    [bots],
  );

  const close = useCallback((): void => {
    if (viewRef.current?.phase === 'running') return;
    setView(null);
  }, []);

  const unarchive = useCallback(
    (bot: BotRecord): void => {
      if (!available || bots === undefined) return;
      if (unarchiving.current.has(bot.botId)) return;
      unarchiving.current.add(bot.botId);
      setUnarchiving(new Set(unarchiving.current));
      const settle = (next: BotArchiveNote): void => {
        unarchiving.current.delete(bot.botId);
        if (!mounted.current) return;
        setUnarchiving(new Set(unarchiving.current));
        setNote(next);
      };
      const attempt = (): ReturnType<BotsClient['unarchive']> =>
        bots.unarchive({ botId: bot.botId });
      void attempt()
        .then((result) =>
          !result.ok && result.reason === 'offline' ? attempt() : result,
        )
        .catch(() => ({
          ok: false as const,
          reason: 'offline' as const,
          message: null,
        }))
        .then((result) =>
          settle(
            result.ok
              ? { kind: 'unarchived', botId: bot.botId }
              : {
                  kind: 'unarchive_failed',
                  botId: bot.botId,
                  reason:
                    result.reason === 'sharing_not_stopped' ||
                    result.reason === 'share_unconfirmed'
                      ? 'unavailable'
                      : result.reason,
                  message: result.message,
                },
          ),
        );
    },
    [available, bots],
  );

  const dismissNote = useCallback((): void => setNote(null), []);

  return useMemo(
    () => ({
      available,
      view,
      note,
      request,
      confirm,
      close,
      unarchive,
      unarchivingBotIds,
      dismissNote,
    }),
    [
      available,
      view,
      note,
      request,
      confirm,
      close,
      unarchive,
      unarchivingBotIds,
      dismissNote,
    ],
  );
}

export function useBotArchiveRequest(
  archive: BotArchiveControls,
  snapshot: BotsSnapshot,
  requestedBotId: string | null,
  clearRequest: () => void,
): void {
  const { request } = archive;
  useEffect(() => {
    if (requestedBotId === null || snapshot.status !== 'ready') return;
    clearRequest();
    const bot = snapshot.bots.find((row) => row.botId === requestedBotId);
    if (bot !== undefined && canArchiveBot(bot)) request(bot);
  }, [clearRequest, request, requestedBotId, snapshot]);
}
