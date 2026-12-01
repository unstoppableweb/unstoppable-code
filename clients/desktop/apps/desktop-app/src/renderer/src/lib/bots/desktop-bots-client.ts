import type {
  BotsArchiveProgress,
  BotsArchiveResult,
  BotsClient,
  BotsSnapshot,
  BotsWriteFailureReason,
  BotsWriteResult,
} from '@canopy/app-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  BotArchiveProgressResultSchema,
  BotArchiveResultSchema,
  BotListResultSchema,
  BotResultSchema,
  type BotOperationErrorReason,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  ensureLabsExperimentsSubscription,
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';

const UNAVAILABLE: BotsSnapshot = { status: 'unavailable' };

/**
 * The generic registry writes (create, update, pins, delete) need
 * `core.bots.write`, which no renderer holds: they are refused here, never
 * sent, and never written locally. Their callers are BOTS-26 and BOTS-27.
 */
const WRITE_UNAVAILABLE: BotsWriteResult = {
  ok: false,
  reason: 'unavailable',
};

/**
 * The registry's error codes, which cross the relay (its `details` do not),
 * as the reason each one carries.
 */
const REASON_BY_CODE: Readonly<Record<string, BotOperationErrorReason>> = {
  'core.bots.notFound': 'unknown_bot',
  'core.bots.revisionConflict': 'revision_conflict',
  'core.bots.nameConflict': 'name_conflict',
  'core.bots.invalidInput': 'invalid_input',
  'core.bots.unknownProject': 'unknown_project',
  'core.bots.defaultBotProtected': 'default_bot_protected',
  'core.bots.unavailable': 'experiment_off',
  'core.bots.storageFailed': 'storage_failed',
  'core.bots.archiveIncomplete': 'archive_incomplete',
  'core.bots.archiveInProgress': 'archive_in_progress',
};

/** Why a placement write failed, from its relay error. */
export function botsWriteFailureReason(
  error: CanopyErrorPayload,
): BotsWriteFailureReason {
  const byCode =
    error.code === undefined ? undefined : REASON_BY_CODE[error.code];
  // An unknown outcome is replayed once with the same key.
  if (error.retry.kind === 'same_idempotency_key') return 'offline';
  if (byCode !== undefined) return byCode;
  if (error.kind === 'invalid_argument') return 'invalid_input';
  return 'unavailable';
}

function botsExperimentEnabled(): boolean {
  ensureLabsExperimentsSubscription();
  return isLabsExperimentEnabled(
    useLabsExperimentsStore.getState().snapshot,
    BOTS_EXPERIMENT_ID,
  );
}

/**
 * The desktop's Bot registry over the renderer relay: `core.bots.list`, and
 * the person's sidebar placement writes `core.bots.placement.update` and
 * `.pins.set` (BOTS-08), which the main renderer reaches under the narrow
 * `core.bots.placement.write` grant, and Archive and Unarchive (BOTS-56)
 * under `core.bots.archive.write`. Never throws: reads answer
 * `unavailable` while the `bots` Labs experiment is off or when the read
 * fails, so shared UI renders as it does without Bots; writes answer a typed
 * failure and are never applied locally.
 */
export function createDesktopBotsClient(): BotsClient {
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  /**
   * Bots whose archive outcome is unknown: the relay deadline passed (or the
   * request failed) while main may still stop their activity. The snapshot
   * read at that moment shows them `archiving`, so the progress read that
   * finds the archive over re-reads it once for every Bots surface.
   */
  const unsettledArchives = new Set<string>();

  const placementWrite = async (
    method: 'core.bots.placement.update' | 'core.bots.placement.pins.set',
    params: Record<string, unknown>,
  ): Promise<BotsWriteResult> => {
    const relay = window.canopyCore;
    if (!relay || !botsExperimentEnabled())
      return { ok: false, reason: 'unavailable' };
    try {
      const reply = await relay.invoke({ kind: 'request', method, params });
      if (!reply.ok) {
        const reason = botsWriteFailureReason(reply.error);
        // A stale revision or a Bot that is gone means this window's snapshot
        // is behind main: re-read it so a retry sends the current revision.
        if (reason === 'revision_conflict' || reason === 'unknown_bot')
          notify();
        return { ok: false, reason };
      }
      const parsed = BotResultSchema.safeParse(reply.value);
      if (!parsed.success) {
        reportClientAppError(parsed.error);
        return { ok: false, reason: 'unavailable' };
      }
      // The registry has no change stream on the relay: a write this window
      // made re-reads the snapshot every Bots surface shares.
      notify();
      return { ok: true, bot: parsed.data.bot };
    } catch (error) {
      reportClientAppError(error);
      return { ok: false, reason: 'offline' };
    }
  };

  /**
   * Archive and Unarchive (BOTS-56), under `core.bots.archive.write`. Both
   * converge, so a failure keeps the registry's sentence and the caller
   * decides. A passed relay deadline is `offline`: the archive may still run
   * in main, and its progress read says when it ends.
   */
  const archiveWrite = async (
    method: 'core.bots.archive' | 'core.bots.unarchive',
    botId: string,
  ): Promise<BotsArchiveResult> => {
    const relay = window.canopyCore;
    if (!relay || !botsExperimentEnabled())
      return { ok: false, reason: 'unavailable', message: null };
    try {
      const reply = await relay.invoke({
        kind: 'request',
        method,
        params: { botId },
      });
      // The Bot's archive state changed or may have: re-read the snapshot.
      notify();
      if (!reply.ok) {
        const reason =
          reply.error.kind === 'deadline_exceeded'
            ? 'offline'
            : botsWriteFailureReason(reply.error);
        if (method === 'core.bots.archive') {
          if (reason === 'offline') unsettledArchives.add(botId);
          else unsettledArchives.delete(botId);
        }
        const known =
          reason === 'archive_incomplete' || reason === 'archive_in_progress';
        return {
          ok: false,
          reason,
          message: known ? reply.error.message : null,
        };
      }
      const parsed = (
        method === 'core.bots.archive'
          ? BotArchiveResultSchema
          : BotResultSchema
      ).safeParse(reply.value);
      if (!parsed.success) {
        reportClientAppError(parsed.error);
        return { ok: false, reason: 'unavailable', message: null };
      }
      if (method === 'core.bots.archive') unsettledArchives.delete(botId);
      return { ok: true, bot: parsed.data.bot };
    } catch (error) {
      reportClientAppError(error);
      if (method === 'core.bots.archive') unsettledArchives.add(botId);
      notify();
      return { ok: false, reason: 'offline', message: null };
    }
  };

  return {
    list: async (): Promise<BotsSnapshot> => {
      const relay = window.canopyCore;
      if (!relay || !botsExperimentEnabled()) return UNAVAILABLE;
      try {
        const reply = await relay.invoke({
          kind: 'request',
          method: 'core.bots.list',
          params: {},
        });
        if (!reply.ok) {
          reportClientAppError(reply.error);
          return UNAVAILABLE;
        }
        const parsed = BotListResultSchema.safeParse(reply.value);
        if (!parsed.success) {
          reportClientAppError(parsed.error);
          return UNAVAILABLE;
        }
        return { status: 'ready', bots: parsed.data.bots, writable: true };
      } catch (error) {
        reportClientAppError(error);
        return UNAVAILABLE;
      }
    },
    create: () => Promise.resolve(WRITE_UNAVAILABLE),
    update: () => Promise.resolve(WRITE_UNAVAILABLE),
    setPins: () => Promise.resolve(WRITE_UNAVAILABLE),
    updatePlacement: (params) =>
      placementWrite('core.bots.placement.update', { ...params }),
    setPlacementPins: (params) =>
      placementWrite('core.bots.placement.pins.set', { ...params }),
    delete: () => Promise.resolve(WRITE_UNAVAILABLE),
    archive: (params) => archiveWrite('core.bots.archive', params.botId),
    unarchive: (params) => archiveWrite('core.bots.unarchive', params.botId),
    archiveProgress: async (params): Promise<BotsArchiveProgress> => {
      const relay = window.canopyCore;
      if (!relay || !botsExperimentEnabled()) return { status: 'unavailable' };
      try {
        const reply = await relay.invoke({
          kind: 'request',
          method: 'core.bots.archive.progress',
          params: { botId: params.botId },
        });
        if (!reply.ok) return { status: 'unavailable' };
        const parsed = BotArchiveProgressResultSchema.safeParse(reply.value);
        if (!parsed.success) {
          reportClientAppError(parsed.error);
          return { status: 'unavailable' };
        }
        if (parsed.data.steps !== null)
          return { status: 'running', steps: parsed.data.steps };
        // An archive whose outcome was unknown has ended: publish where the
        // Bot settled (archived, or active again) to every Bots surface.
        if (unsettledArchives.delete(params.botId)) notify();
        return { status: 'idle' };
      } catch (error) {
        reportClientAppError(error);
        return { status: 'unavailable' };
      }
    },
    subscribe: (listener) => {
      // Re-read after this window's own writes, after main commits any
      // registry change (the proposal card, an agent action), when the
      // experiment turns on or off, and when the window is focused or shown.
      listeners.add(listener);
      const unsubscribeChanged = window.api?.bots?.onChanged(listener);
      let enabled = botsExperimentEnabled();
      const unsubscribeLabs = useLabsExperimentsStore.subscribe((state) => {
        const next = isLabsExperimentEnabled(
          state.snapshot,
          BOTS_EXPERIMENT_ID,
        );
        if (next === enabled) return;
        enabled = next;
        listener();
      });
      const onFocus = (): void => {
        listener();
      };
      const onVisibility = (): void => {
        if (document.visibilityState === 'visible') listener();
      };
      window.addEventListener('focus', onFocus);
      document.addEventListener('visibilitychange', onVisibility);
      return (): void => {
        listeners.delete(listener);
        unsubscribeChanged?.();
        unsubscribeLabs();
        window.removeEventListener('focus', onFocus);
        document.removeEventListener('visibilitychange', onVisibility);
      };
    },
  };
}
