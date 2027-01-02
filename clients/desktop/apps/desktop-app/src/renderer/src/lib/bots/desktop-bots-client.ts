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
  BotDecisionAnswerInput,
  BotDecisionAnswerOutcome,
  BotDecisionArtifactInput,
  BotDecisionArtifactRead,
  BotDecisionsRead,
  BotWorkPersonChange,
  BotWorkRead,
  BotSignInNotice,
  BotSignInResolution,
  BotSignInResolveOutcome,
  BotSignInsRead,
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
import { trackProductEvent } from '@canopy/ui-app/product-events';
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
  isLabsExperimentKnownOff,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { detectChatStoreSurface } from '@/stores/chat/surface';

const createdBotsTracked = new Set<string>();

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

function botDecisionsEnabled(): boolean {
  return useFeatureFlagsStore
    .getState()
    .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key);
}

function botWorkEnabled(): boolean {
  return useFeatureFlagsStore
    .getState()
    .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key);
}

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
const FAILED: BotsSnapshot = { status: 'failed' };

const WRITE_UNAVAILABLE: BotsWriteResult = {
  ok: false,
  reason: 'unavailable',
};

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

const ARCHIVE_SHARE_REASON_BY_CODE: Readonly<
  Partial<Record<string, 'sharing_not_stopped' | 'share_unconfirmed'>>
> = {
  'core.bots.sharingNotStopped': 'sharing_not_stopped',
  'core.bots.shareUnconfirmed': 'share_unconfirmed',
};

export function botsWriteFailureReason(
  error: CanopyErrorPayload,
): BotsWriteFailureReason {
  const byCode =
    error.code === undefined ? undefined : REASON_BY_CODE[error.code];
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

function botsExperimentKnownOff(): boolean {
  return isLabsExperimentKnownOff(
    useLabsExperimentsStore.getState().snapshot,
    BOTS_EXPERIMENT_ID,
  );
}

export function createDesktopBotsClient(): BotsClient {
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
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
        if (reason === 'revision_conflict' || reason === 'unknown_bot')
          notify();
        return { ok: false, reason };
      }
      const parsed = BotResultSchema.safeParse(reply.value);
      if (!parsed.success) {
        reportClientAppError(parsed.error);
        return { ok: false, reason: 'unavailable' };
      }
      notify();
      return { ok: true, bot: parsed.data.bot };
    } catch (error) {
      reportClientAppError(error);
      return { ok: false, reason: 'offline' };
    }
  };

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
      if (method === 'core.bots.archive') {
        unsettledArchives.delete(botId);
        trackProductEvent('Bot archived', {
          stop_sharing: stopSharing === true,
        });
      }
      return { ok: true, bot: parsed.data.bot };
    } catch (error) {
      reportClientAppError(error);
      if (method === 'core.bots.archive') unsettledArchives.add(botId);
      notify();
      return { ok: false, reason: 'offline', message: null };
    }
  };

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
        if (!createdBotsTracked.has(request.idempotencyKey)) {
          createdBotsTracked.add(request.idempotencyKey);
          trackProductEvent('Bot created', {
            from_template: request.template !== undefined,
            template_id: request.template?.id ?? 'none',
            pin_count: request.pins.length,
            instructions_saved: reply.instructionsSaved,
          });
        }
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
    botDecisions: async (): Promise<BotDecisionsRead | null> => {
      const route = window.api?.botDecisions;
      if (!route || !botDecisionsEnabled()) return { status: 'unsupported' };
      if (!botsExperimentEnabled())
        return botsExperimentKnownOff() ? { status: 'unsupported' } : null;
      try {
        const reply = await route.list();
        return reply.kind === 'ok'
          ? { status: 'ok', decisions: reply.decisions }
          : null;
      } catch (error) {
        reportClientAppError(error);
        return null;
      }
    },
    answerBotDecision: async (
      request: BotDecisionAnswerInput,
    ): Promise<BotDecisionAnswerOutcome> => {
      const route = window.api?.botDecisions;
      if (!route) return { ok: false, reason: 'failed' };
      try {
        const reply = await route.answer(request);
        if (reply.kind === 'ok')
          return {
            ok: true,
            decision: reply.decision,
            delivery: reply.delivery,
          };
        if (reply.kind === 'outcome_unknown')
          return { ok: false, reason: 'unknown' };
        if (reply.kind === 'refused')
          return {
            ok: false,
            reason: reply.reason === 'invalid_answer' ? 'refused' : 'changed',
          };
        return { ok: false, reason: 'failed' };
      } catch (error) {
        reportClientAppError(error);
        return { ok: false, reason: 'failed' };
      }
    },
    readBotDecisionArtifact: async (
      request: BotDecisionArtifactInput,
    ): Promise<BotDecisionArtifactRead> => {
      const route = window.api?.botDecisions;
      if (!route) return { status: 'unreadable', reason: 'failed' };
      try {
        const reply = await route.readArtifact(request);
        if (reply.kind === 'ok')
          return {
            status: 'ok',
            format: reply.format,
            content: reply.content,
          };
        if (reply.kind === 'unreadable')
          return { status: 'unreadable', reason: reply.reason };
        return { status: 'unreadable', reason: 'failed' };
      } catch (error) {
        reportClientAppError(error);
        return { status: 'unreadable', reason: 'failed' };
      }
    },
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
    botSignIns: async (botId: string): Promise<BotSignInsRead | null> => {
      const route = window.api?.botSignIns;
      if (!route || !botsExperimentEnabled()) return { status: 'unsupported' };
      try {
        const reply = await route.list({ botId });
        return reply.kind === 'ok'
          ? {
              status: 'ok',
              items: reply.items.map((item) => ({
                itemId: item.itemId,
                botId: item.botId,
                origin: item.origin,
                lastAt: item.lastAt,
                runTitle: item.runTitle,
              })),
            }
          : null;
      } catch (error) {
        reportClientAppError(error);
        return null;
      }
    },
    resolveBotSignIn: async (
      notice: BotSignInNotice,
      resolution: BotSignInResolution,
    ): Promise<BotSignInResolveOutcome> => {
      const route = window.api?.botSignIns;
      if (!route) return 'failed';
      try {
        const reply = await route.resolve({
          botId: notice.botId,
          itemId: notice.itemId,
          resolution,
        });
        return reply.kind === 'ok' ? reply.result : 'failed';
      } catch (error) {
        reportClientAppError(error);
        return 'failed';
      }
    },
    openBotSignIn: (notice: BotSignInNotice): void => {
      void import('./open-bot-sign-in').then(
        (module) => module.openBotSignIn(notice),
        reportClientAppError,
      );
    },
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
      listeners.add(listener);
      const unsubscribeChanged = window.api?.bots?.onChanged(listener);
      let enabled = botsExperimentEnabled();
      let knownOff = botsExperimentKnownOff();
      const unsubscribeLabs = useLabsExperimentsStore.subscribe(() => {
        const nextEnabled = botsExperimentEnabled();
        const nextKnownOff = botsExperimentKnownOff();
        if (nextEnabled === enabled && nextKnownOff === knownOff) return;
        enabled = nextEnabled;
        knownOff = nextKnownOff;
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
