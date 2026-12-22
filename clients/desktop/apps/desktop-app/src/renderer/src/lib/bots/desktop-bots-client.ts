import type {
  BotCheckInsChange,
  BotMonitoredTask,
  BotMonitorStopOutcome,
  BotHeldTasksSnapshot,
  BotMonitorsSnapshot,
  BotsArchiveFailureReason,
  BotsArchiveProgress,
  BotsArchiveResult,
  BotsClient,
  BotsDeleteResult,
  BotsEditRequest,
  BotsNewBotRequest,
  BotsNewBotResult,
  BotsSnapshot,
  BotsWriteFailureReason,
  BotsWriteResult,
  BotWorkApplyOutcome,
  BotWorkPersonChange,
  BotWorkRead,
  OrchestratorSettingsDraftClient,
} from '@canopy/app-core';
import { BotsWriteRefusedError } from '@canopy/app-core';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { BotsApi } from '@canopy/desktop-shared/lib/bot-proposals';
import type { GmailTriggerStatusReply } from '@canopy/protocol/bots/gmail-trigger-status';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type {
  BotTriggerChange,
  BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  BotArchiveProgressResultSchema,
  BotArchiveResultSchema,
  BotHeldTasksListResultSchema,
  BotListResultSchema,
  BotMonitorStopResultSchema,
  BotMonitorsListResultSchema,
  BotResultSchema,
  type BotActiveHours,
  type BotOperationErrorReason,
  type BotSuggestionsPerDay,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import type { BotAvatarGenerateResponse } from '@canopy/protocol/bot-avatar-generation';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  ensureLabsExperimentsSubscription,
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { detectChatStoreSurface } from '@/stores/chat/surface';

/**
 * CAN-9946: the Generate tab's model call through main's window route.
 * Aborting `signal` cancels it in main. The SVG it returns is untrusted.
 */
export async function generateDesktopBotAvatar(
  description: string,
  signal: AbortSignal,
): Promise<BotAvatarGenerateResponse> {
  const bots = window.api?.bots;
  if (!bots) return { ok: false, reason: 'failed' };
  if (signal.aborted) return { ok: false, reason: 'cancelled' };
  const requestId = crypto.randomUUID();
  const cancel = (): void => {
    void bots.cancelGenerateAvatar({ requestId }).catch(reportClientAppError);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await bots.generateAvatar({ requestId, description });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/**
 * Saves a custom Bot's plugin selections through main's window route and
 * returns what main saved. A refusal (an unreadable settings file) rejects
 * with `BotsWriteRefusedError`, as a retention save does, so the picker can
 * say why and the error is reported like any other failed save.
 */
export async function saveDesktopBotPluginSelections(
  botId: string,
  pluginSelections: ChatTabPluginSelections,
): Promise<ChatTabPluginSelections> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const saved = await bots.saveSettings({
    botId,
    kind: 'plugins',
    pluginSelections,
  });
  if (saved.kind === 'refused') throw new BotsWriteRefusedError(saved.reason);
  if (saved.kind !== 'plugins')
    throw new Error('Unexpected Bot settings reply.');
  return saved.pluginSelections;
}

/**
 * CAN-10100: saves a custom Bot's Work at once through main's window route
 * and returns what main saved. A refusal rejects with `BotsWriteRefusedError`.
 */
export async function saveDesktopBotWorkAtOnce(
  botId: string,
  workAtOnce: 1 | 2 | 3,
): Promise<1 | 2 | 3> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const saved = await bots.saveSettings({
    botId,
    kind: 'workAtOnce',
    workAtOnce,
  });
  if (saved.kind === 'refused') throw new BotsWriteRefusedError(saved.reason);
  if (saved.kind !== 'workAtOnce')
    throw new Error('Unexpected Bot settings reply.');
  return saved.workAtOnce;
}

/**
 * CAN-10174: saves a custom Bot's Resume after usage limits through main's
 * window route and returns what main saved. Main then applies it to the
 * Bot's usage checks. A refusal rejects with `BotsWriteRefusedError`.
 */
export async function saveDesktopBotResumeAfterUsageLimits(
  botId: string,
  resumeAfterUsageLimits: boolean,
): Promise<boolean> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const saved = await bots.saveSettings({
    botId,
    kind: 'resumeAfterUsageLimits',
    resumeAfterUsageLimits,
  });
  if (saved.kind === 'refused') throw new BotsWriteRefusedError(saved.reason);
  if (saved.kind !== 'resumeAfterUsageLimits')
    throw new Error('Unexpected Bot settings reply.');
  return saved.resumeAfterUsageLimits;
}

/**
 * CAN-10499: saves a custom Bot's Answer Telegram messages through main's
 * window route and returns what main saved. A refusal rejects with
 * `BotsWriteRefusedError`.
 */
export async function saveDesktopBotAnswersTelegram(
  botId: string,
  answersTelegram: boolean,
): Promise<boolean> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const saved = await bots.saveSettings({
    botId,
    kind: 'answersTelegram',
    answersTelegram,
  });
  if (saved.kind === 'refused') throw new BotsWriteRefusedError(saved.reason);
  if (saved.kind !== 'answersTelegram')
    throw new Error('Unexpected Bot settings reply.');
  return saved.answersTelegram;
}

/**
 * A Bot's check-in settings through main's window route: check-ins on or
 * off or Not now, active hours, and suggestions per day. The Orchestrator
 * takes them too. A refusal rejects with `BotsWriteRefusedError`.
 */
export async function saveDesktopBotCheckInSetting(
  request:
    | {
        readonly botId: string;
        readonly kind: 'checkIns';
        readonly enabled?: boolean;
        readonly dismissOffer?: true;
        readonly surface?: 'chat_card' | 'item' | 'settings';
      }
    | {
        readonly botId: string;
        readonly kind: 'activeHours';
        readonly activeHours: BotActiveHours | null;
      }
    | {
        readonly botId: string;
        readonly kind: 'suggestionsPerDay';
        readonly suggestionsPerDay: BotSuggestionsPerDay;
      },
): Promise<void> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const saved = await bots.saveSettings(request);
  if (saved.kind === 'refused') throw new BotsWriteRefusedError(saved.reason);
  if (saved.kind !== request.kind)
    throw new Error('Unexpected Bot settings reply.');
}

function botWorkEnabled(): boolean {
  return useFeatureFlagsStore
    .getState()
    .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key);
}

/**
 * CAN-10216: one change to a custom Bot's triggers through main's window
 * route; resolves to every trigger as saved. A refusal rejects with
 * `BotsWriteRefusedError`.
 */
export async function saveDesktopBotTriggerChange(
  botId: string,
  change: BotTriggerChange,
): Promise<BotTriggerSettings> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const saved = await bots.saveSettings({ botId, kind: 'triggers', change });
  if (saved.kind === 'refused') throw new BotsWriteRefusedError(saved.reason);
  if (saved.kind !== 'triggers')
    throw new Error('Unexpected Bot settings reply.');
  return saved.triggers;
}

/**
 * CAN-10151: saves a custom Bot's own mode (`null` is "use default") through
 * main's window route and returns what main saved. Main refuses any value
 * that is not a mode. A refusal rejects with `BotsWriteRefusedError`.
 */
export async function saveDesktopBotMode(
  botId: string,
  botMode: BotMode | null,
): Promise<BotMode | null> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const saved = await bots.saveSettings({ botId, kind: 'botMode', botMode });
  if (saved.kind === 'refused') throw new BotsWriteRefusedError(saved.reason);
  if (saved.kind !== 'botMode')
    throw new Error('Unexpected Bot settings reply.');
  return saved.botMode;
}

/**
 * CAN-10161: records that the one-time Autopilot card showed in a custom
 * Bot's chat. `true` only when this call recorded it first; the card shows
 * only then. A refusal rejects with `BotsWriteRefusedError`.
 */
export async function recordDesktopBotModeIntroSeen(
  botId: string,
): Promise<boolean> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const saved = await bots.saveSettings({ botId, kind: 'botModeIntroSeen' });
  if (saved.kind === 'refused') throw new BotsWriteRefusedError(saved.reason);
  if (saved.kind !== 'botModeIntroSeen')
    throw new Error('Unexpected Bot settings reply.');
  return saved.recorded;
}

/**
 * A custom Bot's instructions and chat retention through main's window
 * route (`bots:settings:*`, CAN-7405), shaped as the Orchestrator's settings
 * draft client so Bot settings reuse the same draft. Failures reject, as the
 * Orchestrator's do, and the draft shows them.
 */
export function createDesktopBotSettingsDraftClient(
  botId: string,
): OrchestratorSettingsDraftClient {
  const route = (): NonNullable<typeof window.api>['bots'] => {
    const bots = window.api?.bots;
    if (!bots) throw new Error('Bot settings are not available here.');
    return bots;
  };
  return {
    loadInstructions: async () =>
      (await route().loadSettings({ botId })).instructions,
    loadRetention: async () => {
      const settings = await route().loadSettings({ botId });
      return {
        archiveRetentionDays: settings.archiveRetentionDays,
        autoArchiveDays: settings.autoArchiveDays,
      };
    },
    saveInstructions: async (draft) => {
      const saved = await route().saveSettings({
        botId,
        kind: 'instructions',
        content: draft.content,
        revision: draft.revision,
      });
      if (saved.kind !== 'instructions')
        throw new Error('Unexpected Bot settings reply.');
      return saved.revision;
    },
    saveRetention: async (patch) => {
      const saved = await route().saveSettings({
        botId,
        kind: 'retention',
        ...(patch.archiveRetentionDays === undefined
          ? {}
          : { archiveRetentionDays: patch.archiveRetentionDays }),
        ...(patch.autoArchiveDays === undefined
          ? {}
          : { autoArchiveDays: patch.autoArchiveDays }),
      });
      if (saved.kind === 'refused')
        throw new BotsWriteRefusedError(saved.reason);
      if (saved.kind !== 'retention')
        throw new Error('Unexpected Bot settings reply.');
      return {
        archiveRetentionDays: saved.archiveRetentionDays,
        autoArchiveDays: saved.autoArchiveDays,
      };
    },
  };
}

const UNAVAILABLE: BotsSnapshot = { status: 'unavailable' };
/** Bots are on but the registry read failed; see `BotsSnapshot`. */
const FAILED: BotsSnapshot = { status: 'failed' };

/**
 * The generic registry writes (create, update, pins, delete) need
 * `core.bots.write`, which no renderer holds: they are refused here, never
 * sent, and never written locally. The person's New Bot goes through main's
 * window route instead (`newBot`, CAN-7405), and so do Bot settings' edit and
 * delete (`editBot`, `deleteBot`).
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

/** CAN-9988: an archive whose share main couldn't stop. */
const ARCHIVE_SHARE_REASON_BY_CODE: Readonly<
  Partial<Record<string, 'sharing_not_stopped' | 'share_unconfirmed'>>
> = {
  'core.bots.sharingNotStopped': 'sharing_not_stopped',
  'core.bots.shareUnconfirmed': 'share_unconfirmed',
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
 * under `core.bots.archive.write`, and the Bot monitor listing and Stop
 * monitoring (BOTS-21) under `core.bots.monitors.write`. Never throws: reads answer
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
    stopSharing?: boolean,
  ): Promise<BotsArchiveResult> => {
    const relay = window.canopyCore;
    if (!relay || !botsExperimentEnabled())
      return { ok: false, reason: 'unavailable', message: null };
    try {
      const reply = await relay.invoke({
        kind: 'request',
        method,
        params: stopSharing === undefined ? { botId } : { botId, stopSharing },
      });
      // The Bot's archive state changed or may have: re-read the snapshot.
      notify();
      if (!reply.ok) {
        const reason: BotsArchiveFailureReason =
          reply.error.kind === 'deadline_exceeded'
            ? 'offline'
            : (ARCHIVE_SHARE_REASON_BY_CODE[reply.error.code ?? ''] ??
              botsWriteFailureReason(reply.error));
        if (method === 'core.bots.archive') {
          if (reason === 'offline') unsettledArchives.add(botId);
          else unsettledArchives.delete(botId);
        }
        // Main's own sentences: fixed words, never a cloud error.
        const known =
          reason === 'archive_incomplete' ||
          reason === 'archive_in_progress' ||
          reason === 'sharing_not_stopped' ||
          reason === 'share_unconfirmed';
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

  /** CAN-10506: main's Gmail status read or check now; never rejects. */
  const gmailStatus =
    (run: (bots: BotsApi) => Promise<GmailTriggerStatusReply>) =>
    async (): Promise<GmailTriggerStatusReply> => {
      const bots = window.api?.bots;
      if (!bots) return { state: 'unavailable' };
      try {
        return await run(bots);
      } catch (error) {
        reportClientAppError(error);
        return { state: 'unavailable' };
      }
    };

  return {
    gmailTriggerStatus: gmailStatus((bots) => bots.gmailTriggerStatus()),
    checkGmailTriggers: gmailStatus((bots) => bots.checkGmailTriggers()),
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
          return FAILED;
        }
        const parsed = BotListResultSchema.safeParse(reply.value);
        if (!parsed.success) {
          reportClientAppError(parsed.error);
          return FAILED;
        }
        return { status: 'ready', bots: parsed.data.bots, writable: true };
      } catch (error) {
        reportClientAppError(error);
        return FAILED;
      }
    },
    create: () => Promise.resolve(WRITE_UNAVAILABLE),
    newBot: async (request: BotsNewBotRequest): Promise<BotsNewBotResult> => {
      const route = window.api?.bots;
      if (!route || !botsExperimentEnabled())
        return { ok: false, reason: 'unavailable' };
      try {
        const reply = await route.create({
          idempotencyKey: request.idempotencyKey,
          name: request.name,
          description: request.description,
          ...(request.glyph === undefined ? {} : { glyph: request.glyph }),
          pins: [...request.pins],
          ...(request.instructions === undefined
            ? {}
            : { instructions: request.instructions }),
          ...(request.template === undefined
            ? {}
            : {
                template: {
                  id: request.template.id,
                  version: request.template.version,
                },
              }),
        });
        if (!reply.ok) return { ok: false, reason: reply.reason };
        // Main tells every window after the commit (`bots:changed`); this
        // window re-reads at once too.
        notify();
        return {
          ok: true,
          bot: reply.bot,
          instructionsSaved: reply.instructionsSaved,
          ...(reply.templateSetupSaved === undefined
            ? {}
            : { templateSetupSaved: reply.templateSetupSaved }),
        };
      } catch (error) {
        reportClientAppError(error);
        return { ok: false, reason: 'offline' };
      }
    },
    editBot: async (request: BotsEditRequest): Promise<BotsWriteResult> => {
      const route = window.api?.bots;
      if (!route || !botsExperimentEnabled())
        return { ok: false, reason: 'unavailable' };
      try {
        const reply = await route.edit({
          botId: request.botId,
          expectedRevision: request.expectedRevision,
          idempotencyKey: request.idempotencyKey,
          ...(request.name === undefined ? {} : { name: request.name }),
          ...(request.description === undefined
            ? {}
            : { description: request.description }),
          ...(request.glyph === undefined ? {} : { glyph: request.glyph }),
          ...(request.pins === undefined ? {} : { pins: [...request.pins] }),
          ...(request.ownerScope === undefined
            ? {}
            : { ownerScope: request.ownerScope }),
        });
        // Part of an edit may have landed even when another part failed:
        // re-read the snapshot either way, so a retry sends what's left.
        notify();
        return reply.ok
          ? { ok: true, bot: reply.bot }
          : { ok: false, reason: reply.reason };
      } catch (error) {
        reportClientAppError(error);
        notify();
        return { ok: false, reason: 'offline' };
      }
    },
    deleteBot: async (botId: string): Promise<BotsDeleteResult> => {
      const route = window.api?.bots;
      if (!route || !botsExperimentEnabled())
        return { ok: false, reason: 'unavailable', message: null };
      try {
        const reply = await route.delete({ botId });
        notify();
        return reply.ok
          ? { ok: true, bot: reply.bot }
          : { ok: false, reason: reply.reason, message: reply.message };
      } catch (error) {
        reportClientAppError(error);
        notify();
        return { ok: false, reason: 'offline', message: null };
      }
    },
    botSettings: (botId: string): OrchestratorSettingsDraftClient =>
      createDesktopBotSettingsDraftClient(botId),
    update: () => Promise.resolve(WRITE_UNAVAILABLE),
    setPins: () => Promise.resolve(WRITE_UNAVAILABLE),
    servesPlacement: true,
    updatePlacement: (params) =>
      placementWrite('core.bots.placement.update', { ...params }),
    setPlacementPins: (params) =>
      placementWrite('core.bots.placement.pins.set', { ...params }),
    delete: () => Promise.resolve(WRITE_UNAVAILABLE),
    archive: (params) =>
      archiveWrite('core.bots.archive', params.botId, params.stopSharing),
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
    monitors: async (): Promise<BotMonitorsSnapshot> => {
      const relay = window.canopyCore;
      if (!relay || !botsExperimentEnabled()) return { status: 'unavailable' };
      try {
        const reply = await relay.invoke({
          kind: 'request',
          method: 'core.bots.monitors.list',
          params: {},
        });
        // Only a host without monitors (Bots off in main) has none to show;
        // any other refusal is a failed read, never an empty list.
        if (!reply.ok)
          return reply.error.kind === 'capability_unavailable'
            ? { status: 'unavailable' }
            : { status: 'failed' };
        const parsed = BotMonitorsListResultSchema.safeParse(reply.value);
        if (!parsed.success) {
          reportClientAppError(parsed.error);
          return { status: 'failed' };
        }
        return { status: 'ready', monitors: parsed.data.monitors };
      } catch (error) {
        reportClientAppError(error);
        return { status: 'failed' };
      }
    },
    heldTasks: async (): Promise<BotHeldTasksSnapshot> => {
      const relay = window.canopyCore;
      if (!relay || !botsExperimentEnabled()) return { status: 'unavailable' };
      try {
        const reply = await relay.invoke({
          kind: 'request',
          method: 'core.bots.heldTasks.list',
          params: {},
        });
        // Bots off in main shows nothing; any other refusal is a failed
        // read, which shows nothing too, never a stale list (CAN-10290).
        if (!reply.ok)
          return reply.error.kind === 'capability_unavailable'
            ? { status: 'unavailable' }
            : { status: 'failed' };
        const parsed = BotHeldTasksListResultSchema.safeParse(reply.value);
        if (!parsed.success) {
          reportClientAppError(parsed.error);
          return { status: 'failed' };
        }
        return { status: 'ready', tasks: parsed.data.tasks };
      } catch (error) {
        reportClientAppError(error);
        return { status: 'failed' };
      }
    },
    stopMonitor: async (params): Promise<BotMonitorStopOutcome> => {
      const relay = window.canopyCore;
      if (!relay || !botsExperimentEnabled())
        return { ok: false, reason: 'unavailable' };
      try {
        const reply = await relay.invoke({
          kind: 'request',
          method: 'core.bots.monitors.stop',
          params: {
            botId: params.botId,
            projectId: params.projectId,
            taskId: params.taskId,
          },
        });
        if (!reply.ok)
          return {
            ok: false,
            reason:
              reply.error.kind === 'deadline_exceeded'
                ? 'offline'
                : botsWriteFailureReason(reply.error),
          };
        const parsed = BotMonitorStopResultSchema.safeParse(reply.value);
        if (!parsed.success) {
          reportClientAppError(parsed.error);
          return { ok: false, reason: 'unavailable' };
        }
        return { ok: true, state: parsed.data.state };
      } catch (error) {
        reportClientAppError(error);
        return { ok: false, reason: 'offline' };
      }
    },
    // A Bot's Work panel: main's window route over core.bots.work.*.
    botWork: async (botId: string): Promise<BotWorkRead | null> => {
      const route = window.api?.botWork;
      if (!route || !botsExperimentEnabled() || !botWorkEnabled())
        return { status: 'unsupported' };
      try {
        const reply = await route.list({ botId });
        return reply.kind === 'ok'
          ? {
              status: 'ok',
              items: reply.items,
              checkIns: {
                enabled: reply.checkIns.enabled,
                offerDismissed: reply.checkIns.offerDismissed,
                activeHours: reply.checkIns.activeHours,
              },
            }
          : null;
      } catch (error) {
        reportClientAppError(error);
        return null;
      }
    },
    applyBotWork: async (
      botId: string,
      change: BotWorkPersonChange,
    ): Promise<BotWorkApplyOutcome> => {
      const route = window.api?.botWork;
      if (!route) return { ok: false, reason: 'failed' };
      try {
        const reply = await route.apply({ botId, change });
        if (reply.kind === 'ok') return { ok: true };
        if (
          reply.kind === 'outcome_unknown' ||
          (reply.kind === 'refused' &&
            (reply.reason === 'revision_conflict' ||
              reply.reason === 'item_not_found'))
        )
          return { ok: false, reason: 'changed' };
        return { ok: false, reason: 'failed' };
      } catch (error) {
        reportClientAppError(error);
        return { ok: false, reason: 'failed' };
      }
    },
    setBotCheckIns: async (
      botId: string,
      change: BotCheckInsChange,
    ): Promise<boolean> => {
      try {
        await saveDesktopBotCheckInSetting({
          botId,
          kind: 'checkIns',
          ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
          ...(change.dismissOffer === true ? { dismissOffer: true } : {}),
          ...(change.surface === undefined ? {} : { surface: change.surface }),
        });
        return true;
      } catch (error) {
        reportClientAppError(error);
        return false;
      }
    },
    // The Bot window cannot show a project's task, so its listings offer
    // no Open (CAN-8332). Loaded on first use: it reaches the chat stores.
    ...(detectChatStoreSurface() === 'app-advisor'
      ? {}
      : {
          openMonitoredTask: (task: BotMonitoredTask): void => {
            void import('./open-monitored-task').then(
              (module) => module.openMonitoredTask(task),
              reportClientAppError,
            );
          },
        }),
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
