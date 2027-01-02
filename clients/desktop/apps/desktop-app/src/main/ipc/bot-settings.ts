import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { BotModeSchema, type BotMode } from '@canopy/protocol/bots/bot-mode';
import { BotTriggerChangeSchema } from '@canopy/protocol/bots/bot-triggers';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  BotAlwaysAllowView,
  BotDeleteFailureReason,
  BotModeInForceView,
  BotModeLimitView,
  BotPausedView,
  BotDeleteResponse,
  BotEditFailureReason,
  BotEditResponse,
  BotSettingsSaveResponse,
  BotSettingsView,
  BotCheckInsView,
  BotTriggersView,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import { normalizeArchiveRetentionDays } from '@canopy/protocol/archive-retention';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  AppAdvisorClaudeMdLoadResponse,
  AppAdvisorClaudeMdSaveRequest,
  AppAdvisorClaudeMdSaveResponse,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import {
  BOT_GRANTS,
  BOT_PLACEMENT_MAX_PINS,
  BotActiveHoursSchema,
  BotDescriptionSchema,
  BotGlyphSchema,
  BotIdSchema,
  BotNameSchema,
  BotSuggestionsPerDaySchema,
  type BotRecord,
  type BotUpdateParams,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { isWritableBotGlyph } from '@canopy/protocol/bot-glyph';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  BotDefinitionVersionError,
  BotSettingsUnreadableError,
  type BotSettingsFile,
  type BotSettingsPatch,
} from '../bots/bot-settings';
import type { BotModeChangeRecorder } from '../bots/bot-mode-change-row';
import { notifyBotWorkWritten } from '../bots/registry-change-events';
import { recordBotCheckInsUpdate } from '../bots/work-telemetry';
import type { BotPauseService } from '../bots/bot-pause';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { BOT_CREATE_MAX_INSTRUCTIONS_LENGTH } from './bot-create';
import { registerIpcHandler } from './register';

const SETTINGS_UNREADABLE = {
  kind: 'refused',
  reason: 'settings_unreadable',
} as const satisfies BotSettingsSaveResponse;

const PERSON_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-bot-settings',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read, BOT_GRANTS.write, BOT_GRANTS.archiveWrite],
};

type BotMovePatch = Required<Pick<BotUpdateParams['patch'], 'ownerScope'>> &
  Pick<BotUpdateParams['patch'], 'unpin'>;

const customBotId = BotIdSchema.refine((id) => id !== APP_ADVISOR_BOT_ID);

const idempotencyKey = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

const editRequestSchema = z.strictObject({
  botId: BotIdSchema,
  expectedRevision: z.number().int().nonnegative(),
  idempotencyKey,
  name: BotNameSchema.optional(),
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotGlyphSchema.optional(),
  pins: z
    .array(z.string().min(1).max(512))
    .max(BOT_PLACEMENT_MAX_PINS)
    .optional(),
  ownerScope: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('personal') }),
      z.strictObject({
        kind: z.literal('organization'),
        organizationId: z.string().min(1).max(128),
      }),
    ])
    .optional(),
});

const deleteRequestSchema = z.strictObject({ botId: BotIdSchema });

const loadRequestSchema = z.strictObject({ botId: customBotId });

const alwaysAllowLoadSchema = z.strictObject({
  kind: z.literal('always_allow'),
});

const pausedLoadSchema = z.strictObject({ kind: z.literal('paused') });

const modeLimitLoadSchema = z.strictObject({
  kind: z.literal('mode_limit'),
  botId: BotIdSchema,
});

const modeInForceLoadSchema = z.strictObject({
  kind: z.literal('mode_in_force'),
  botId: BotIdSchema,
});

const checkInsLoadSchema = z.strictObject({
  kind: z.literal('check_ins'),
  botId: BotIdSchema,
});

const triggersLoadSchema = z.strictObject({
  kind: z.literal('triggers'),
  botId: BotIdSchema,
});

const retentionDays = z
  .number()
  .int()
  .min(1)
  .max(MAX_ARCHIVE_RETENTION_DAYS)
  .nullable()
  .optional();

const saveRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    botId: customBotId,
    kind: z.literal('instructions'),
    content: z.string().max(BOT_CREATE_MAX_INSTRUCTIONS_LENGTH),
    revision: z.string().max(512),
  }),
  z.strictObject({
    botId: customBotId,
    kind: z.literal('retention'),
    archiveRetentionDays: retentionDays,
    autoArchiveDays: retentionDays,
  }),
  z.strictObject({
    botId: customBotId,
    kind: z.literal('plugins'),
    pluginSelections: z.unknown(),
  }),
  z.strictObject({
    botId: customBotId,
    kind: z.literal('workAtOnce'),
    workAtOnce: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  }),
  z
    .strictObject({
      botId: BotIdSchema,
      kind: z.literal('botMode'),
      botMode: BotModeSchema.nullable(),
    })
    .refine(
      (request) =>
        request.botId !== APP_ADVISOR_BOT_ID || request.botMode !== null,
    ),
  z.strictObject({
    botId: customBotId,
    kind: z.literal('resumeAfterUsageLimits'),
    resumeAfterUsageLimits: z.boolean(),
  }),
  z.strictObject({
    botId: customBotId,
    kind: z.literal('answersTelegram'),
    answersTelegram: z.boolean(),
  }),
  z.strictObject({
    botId: customBotId,
    kind: z.literal('botModeIntroSeen'),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('checkIns'),
    enabled: z.boolean().optional(),
    dismissOffer: z.literal(true).optional(),
    surface: z.enum(['chat_card', 'item', 'settings']).optional(),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('activeHours'),
    activeHours: BotActiveHoursSchema.nullable(),
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('suggestionsPerDay'),
    suggestionsPerDay: BotSuggestionsPerDaySchema,
  }),
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('triggers'),
    change: BotTriggerChangeSchema,
  }),
  z.strictObject({
    botId: customBotId,
    kind: z.enum(['pause', 'resume']),
  }),
  alwaysAllowLoadSchema.extend({ enabled: z.boolean() }),
]);

const EDIT_REASONS: readonly BotEditFailureReason[] = [
  'unknown_bot',
  'revision_conflict',
  'name_conflict',
  'invalid_input',
  'unknown_project',
  'default_bot_protected',
  'experiment_off',
];

const DELETE_REASONS: readonly BotDeleteFailureReason[] = [
  'unknown_bot',
  'revision_conflict',
  'default_bot_protected',
  'archive_incomplete',
  'archive_in_progress',
  'experiment_off',
  'turns_running',
  'tasks_incomplete',
  'sharing_not_stopped',
  'share_unconfirmed',
];

export interface BotSettingsHandlerDependencies {
  botPauses?: () => Promise<Pick<BotPauseService, 'pause' | 'resume' | 'list'>>;
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  runtime: () => Pick<DesktopCanopyDispatcher, 'instruction' | 'query'>;
  readInstructions?: (botId: BotId) => Promise<AppAdvisorClaudeMdLoadResponse>;
  saveInstructions?: (
    botId: BotId,
    request: AppAdvisorClaudeMdSaveRequest,
  ) => Promise<AppAdvisorClaudeMdSaveResponse>;
  readSettings?: (botId: BotId) => Promise<BotSettingsFile>;
  updateSettings?: (
    botId: BotId,
    patch: BotSettingsPatch,
  ) => Promise<BotSettingsFile>;
  isTriggersEnabled?: () => boolean;
  readAlwaysAllow: () => Promise<boolean>;
  setAlwaysAllow: (enabled: boolean) => Promise<void>;
  isBotModesEnabled?: () => boolean;
  isModeLimitKnown?: (botId: BotId) => Promise<boolean>;
  readModeInForce?: (botId: BotId) => Promise<BotModeInForceView>;
  recordBotModeChange?: BotModeChangeRecorder;
  scopeBotMove?: (
    bot: BotRecord,
    target: WorkspaceContext,
    retryKey: string,
  ) => Promise<BotMovePatch>;
  orchestratorBotMode?: {
    readonly read: () => Promise<BotMode | undefined>;
    readonly save: (mode: BotMode) => Promise<BotMode | undefined>;
  };
}

function refusal<Reason extends string>(
  error: unknown,
  known: readonly Reason[],
): { reason: Reason | 'storage_failed' | 'offline'; message: string | null } {
  if (!(error instanceof CanopyOperationError))
    return { reason: 'offline', message: null };
  if (error.payload.retry.kind === 'same_idempotency_key')
    return { reason: 'offline', message: null };
  const details: unknown = error.payload.details;
  const reason =
    typeof details === 'object' && details !== null && 'reason' in details
      ? details.reason
      : undefined;
  const match = known.find((candidate) => candidate === reason);
  return match === undefined
    ? { reason: 'storage_failed', message: null }
    : { reason: match, message: error.payload.message };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export interface BotSettingsHandlers {
  edit: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotEditResponse>;
  remove: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotDeleteResponse>;
  load: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<
    | BotSettingsView
    | BotAlwaysAllowView
    | BotPausedView
    | BotCheckInsView
    | BotTriggersView
    | BotModeLimitView
    | BotModeInForceView
  >;
  save: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotSettingsSaveResponse>;
}

export function createBotSettingsHandlers(
  dependencies: BotSettingsHandlerDependencies,
): BotSettingsHandlers {
  const botPauses =
    dependencies.botPauses ??
    (async (): Promise<Pick<BotPauseService, 'pause' | 'resume' | 'list'>> =>
      (await import('../bots/bot-pause')).getBotPauseService());
  const admit = (event: IpcMainInvokeEvent): void => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Bot settings change only in this computer’s app window.',
      );
  };
  const requireEnabled = (): void => {
    if (!dependencies.isEnabled()) throw new Error("Bots aren't available.");
  };

  const move = async (
    botId: BotId,
    expectedRevision: number,
    key: string,
    target: WorkspaceContext,
  ): Promise<BotEditResponse> => {
    if (botId === APP_ADVISOR_BOT_ID)
      return { ok: false, reason: 'default_bot_protected' };
    const runtime = dependencies.runtime();
    try {
      const { bot: current } = await runtime.query(
        'core.bots.get',
        { botId },
        { caller: PERSON_CALLER },
      );
      if (current.kind === 'default')
        return { ok: false, reason: 'default_bot_protected' };
      const metadata = { idempotencyKey: `bots.settings:${key}:move` };
      const scopeMove =
        dependencies.scopeBotMove ??
        (async (
          bot: BotRecord,
          to: WorkspaceContext,
          retryKey: string,
        ): Promise<BotMovePatch> =>
          (await import('../bots/bot-owner-scope')).scopeBotMove(
            bot,
            to,
            retryKey,
          ));
      const patch = await scopeMove(
        current,
        target,
        `${PERSON_CALLER.principalId}\0${metadata.idempotencyKey}`,
      );
      const { bot } = await runtime.instruction(
        'core.bots.update',
        { botId, expectedRevision, patch, _meta: metadata },
        { caller: PERSON_CALLER, metadata },
      );
      return { ok: true, bot };
    } catch (error) {
      return { ok: false, reason: refusal(error, EDIT_REASONS).reason };
    }
  };

  const edit: BotSettingsHandlers['edit'] = async (event, request) => {
    admit(event);
    const parsed = editRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot settings request.');
    if (!dependencies.isEnabled())
      return { ok: false, reason: 'experiment_off' };
    const { botId, expectedRevision, pins, ownerScope, ...fields } =
      parsed.data;
    if (ownerScope !== undefined) {
      const alone =
        pins === undefined &&
        fields.name === undefined &&
        fields.description === undefined &&
        fields.glyph === undefined;
      return alone
        ? move(botId, expectedRevision, fields.idempotencyKey, ownerScope)
        : { ok: false, reason: 'invalid_input' };
    }
    const runtime = dependencies.runtime();
    const patch = {
      ...(fields.name === undefined ? {} : { name: fields.name }),
      ...(fields.description === undefined
        ? {}
        : { description: fields.description }),
      ...(fields.glyph === undefined ? {} : { glyph: fields.glyph }),
    };
    let bot: BotRecord | null = null;
    let revision = expectedRevision;
    try {
      const glyph = fields.glyph;
      if (glyph !== undefined && !isWritableBotGlyph(glyph)) {
        const { bot: current } = await runtime.query(
          'core.bots.get',
          { botId },
          { caller: PERSON_CALLER },
        );
        if (current.revision !== expectedRevision)
          return { ok: false, reason: 'revision_conflict' };
        const keepsStoredEmoji =
          current.glyph.kind === 'emoji' &&
          glyph.kind === 'emoji' &&
          current.glyph.emoji === glyph.emoji;
        if (!keepsStoredEmoji) return { ok: false, reason: 'invalid_input' };
      }
      if (Object.keys(patch).length > 0) {
        const metadata = {
          idempotencyKey: `bots.settings:${fields.idempotencyKey}:update`,
        };
        ({ bot } = await runtime.instruction(
          'core.bots.update',
          { botId, expectedRevision: revision, patch, _meta: metadata },
          { caller: PERSON_CALLER, metadata },
        ));
        revision = bot.revision;
      }
      if (
        pins !== undefined &&
        (bot === null ||
          !sameIds(
            bot.pins.map((pin) => pin.projectId),
            pins,
          ))
      ) {
        const metadata = {
          idempotencyKey: `bots.settings:${fields.idempotencyKey}:pins`,
        };
        ({ bot } = await runtime.instruction(
          'core.bots.pins.set',
          {
            botId,
            expectedRevision: revision,
            projectIds: pins,
            _meta: metadata,
          },
          { caller: PERSON_CALLER, metadata },
        ));
      }
    } catch (error) {
      return { ok: false, reason: refusal(error, EDIT_REASONS).reason };
    }
    if (bot === null) return { ok: false, reason: 'invalid_input' };
    return { ok: true, bot };
  };

  const remove: BotSettingsHandlers['remove'] = async (event, request) => {
    admit(event);
    const parsed = deleteRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot delete request.');
    if (!dependencies.isEnabled())
      return { ok: false, reason: 'experiment_off', message: null };
    const { botId } = parsed.data;
    if (botId === APP_ADVISOR_BOT_ID)
      return { ok: false, reason: 'default_bot_protected', message: null };
    const runtime = dependencies.runtime();
    try {
      const { bot: current } = await runtime.query(
        'core.bots.get',
        { botId },
        { caller: PERSON_CALLER },
      );
      const metadata = {
        idempotencyKey: `bots.delete:${botId}:${current.revision}`,
      };
      const { bot } = await runtime.instruction(
        'core.bots.delete',
        { botId, expectedRevision: current.revision, _meta: metadata },
        { caller: PERSON_CALLER, metadata },
      );
      return { ok: true, bot };
    } catch (error) {
      return { ok: false, ...refusal(error, DELETE_REASONS) };
    }
  };

  const load: BotSettingsHandlers['load'] = async (event, request) => {
    admit(event);
    if (alwaysAllowLoadSchema.safeParse(request).success) {
      requireEnabled();
      return { enabled: await dependencies.readAlwaysAllow() };
    }
    if (pausedLoadSchema.safeParse(request).success) {
      requireEnabled();
      return { paused: await (await botPauses()).list() };
    }
    const modeLimit = modeLimitLoadSchema.safeParse(request);
    if (modeLimit.success) {
      requireEnabled();
      const isKnown =
        dependencies.isModeLimitKnown ??
        (await import('../bots/bot-owner-scope')).isBotModeLimitKnown;
      return { known: await isKnown(modeLimit.data.botId) };
    }
    const modeInForce = modeInForceLoadSchema.safeParse(request);
    if (modeInForce.success) {
      requireEnabled();
      const read =
        dependencies.readModeInForce ??
        (await import('../lib/daemon-bots-route')).getBotModeInDaemon;
      return { mode: (await read(modeInForce.data.botId)).mode };
    }
    const checkIns = checkInsLoadSchema.safeParse(request);
    if (checkIns.success) {
      requireEnabled();
      return dependencies
        .runtime()
        .query(
          'core.bots.checkIns.get',
          { botId: checkIns.data.botId },
          { caller: PERSON_CALLER },
        );
    }
    const triggers = triggersLoadSchema.safeParse(request);
    if (triggers.success) {
      requireEnabled();
      return dependencies
        .runtime()
        .query(
          'core.bots.triggers.get',
          { botId: triggers.data.botId },
          { caller: PERSON_CALLER },
        );
    }
    const parsed = loadRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot settings request.');
    requireEnabled();
    const botId: BotId = parsed.data.botId;
    if (dependencies.readInstructions && dependencies.readSettings) {
      const [instructions, settings] = await Promise.all([
        dependencies.readInstructions(botId),
        dependencies.readSettings(botId),
      ]);
      return {
        instructions: {
          content: instructions.content,
          revision: instructions.revision,
        },
        archiveRetentionDays: normalizeArchiveRetentionDays(
          settings.archiveRetentionDays,
        ),
        autoArchiveDays: settings.autoArchiveDays,
        pluginSelections: settings.definition.pluginSelections,
        workAtOnce: settings.workAtOnce,
        botMode: settings.botMode,
        botModeIntroSeenAt: settings.botModeIntroSeenAt,
        resumeAfterUsageLimits: settings.resumeAfterUsageLimits,
        triggers: settings.triggers,
        answersTelegram: settings.answersTelegram,
        createdFromTemplate: settings.createdFromTemplate,
        checkIns: settings.checkIns,
        activeHours: settings.activeHours,
        suggestionsPerDay: settings.suggestionsPerDay,
      };
    }
    const settings = await dependencies
      .runtime()
      .query('core.bots.settings.get', { botId }, { caller: PERSON_CALLER });
    return {
      instructions: settings.instructions,
      archiveRetentionDays: settings.archiveRetentionDays,
      autoArchiveDays: settings.autoArchiveDays,
      pluginSelections: settings.pluginSelections,
      workAtOnce: settings.workAtOnce,
      botMode: settings.botMode,
      botModeIntroSeenAt: settings.botModeIntroSeenAt,
      resumeAfterUsageLimits: settings.resumeAfterUsageLimits,
      triggers: settings.triggers,
      answersTelegram: settings.answersTelegram,
      createdFromTemplate: settings.createdFromTemplate,
      checkIns: settings.checkIns,
      activeHours: settings.activeHours,
      suggestionsPerDay: settings.suggestionsPerDay,
    };
  };

  const updateReadableSettings = async (
    botId: BotId,
    patch: BotSettingsPatch,
  ): Promise<BotSettingsFile | null> => {
    if (!dependencies.updateSettings) return null;
    try {
      return await dependencies.updateSettings(botId, patch);
    } catch (error: unknown) {
      if (error instanceof BotSettingsUnreadableError) return null;
      throw error;
    }
  };

  const saveCheckInSetting = async (
    next: Extract<
      z.output<typeof saveRequestSchema>,
      { kind: 'checkIns' | 'activeHours' | 'suggestionsPerDay' }
    >,
  ): Promise<BotSettingsSaveResponse> => {
    const botId: BotId = next.botId;
    const patch: BotSettingsPatch =
      next.kind === 'checkIns'
        ? {
            checkInsChange: {
              ...(next.enabled === undefined ? {} : { enabled: next.enabled }),
              ...(next.dismissOffer === true ? { dismissOffer: true } : {}),
            },
          }
        : next.kind === 'activeHours'
          ? { activeHours: next.activeHours }
          : { suggestionsPerDay: next.suggestionsPerDay };
    const answer = (
      settings: Pick<
        BotSettingsFile,
        'checkIns' | 'activeHours' | 'suggestionsPerDay'
      >,
    ): BotSettingsSaveResponse =>
      next.kind === 'checkIns'
        ? { kind: 'checkIns', checkIns: settings.checkIns }
        : next.kind === 'activeHours'
          ? { kind: 'activeHours', activeHours: settings.activeHours }
          : {
              kind: 'suggestionsPerDay',
              suggestionsPerDay: settings.suggestionsPerDay,
            };
    if (dependencies.updateSettings) {
      const saved = await updateReadableSettings(botId, patch);
      return saved === null ? SETTINGS_UNREADABLE : answer(saved);
    }
    const saved = await dependencies.runtime().instruction(
      'core.bots.settings.save',
      next.kind === 'checkIns'
        ? {
            botId,
            kind: 'checkIns',
            ...(next.enabled === undefined ? {} : { enabled: next.enabled }),
            ...(next.dismissOffer === true ? { dismissOffer: true } : {}),
          }
        : next.kind === 'activeHours'
          ? { botId, kind: 'activeHours', activeHours: next.activeHours }
          : {
              botId,
              kind: 'suggestionsPerDay',
              suggestionsPerDay: next.suggestionsPerDay,
            },
      { caller: PERSON_CALLER },
    );
    if (saved.kind === 'refused') {
      if (saved.reason === 'unsupported_definition_version') {
        throw new BotDefinitionVersionError(undefined);
      }
      return SETTINGS_UNREADABLE;
    }
    if (saved.kind === 'checkIns')
      return { kind: 'checkIns', checkIns: saved.checkIns };
    if (saved.kind === 'activeHours')
      return { kind: 'activeHours', activeHours: saved.activeHours };
    if (saved.kind === 'suggestionsPerDay')
      return {
        kind: 'suggestionsPerDay',
        suggestionsPerDay: saved.suggestionsPerDay,
      };
    return SETTINGS_UNREADABLE;
  };

  const saveBotMode = async (
    botId: BotId,
    botMode: BotMode | null,
  ): Promise<BotSettingsSaveResponse> => {
    if (botId === APP_ADVISOR_BOT_ID) {
      const orchestrator = dependencies.orchestratorBotMode;
      if (!orchestrator || botMode === null)
        throw new Error('Invalid Bot settings request.');
      return {
        kind: 'botMode',
        botMode: (await orchestrator.save(botMode)) ?? null,
      };
    }
    if (dependencies.updateSettings) {
      const saved = await updateReadableSettings(botId, { botMode });
      if (saved === null) return SETTINGS_UNREADABLE;
      return { kind: 'botMode', botMode: saved.botMode };
    }
    const saved = await dependencies
      .runtime()
      .instruction(
        'core.bots.settings.save',
        { botId, kind: 'botMode', botMode },
        { caller: PERSON_CALLER },
      );
    if (saved.kind === 'refused') {
      if (saved.reason === 'unsupported_definition_version') {
        throw new BotDefinitionVersionError(undefined);
      }
      return SETTINGS_UNREADABLE;
    }
    if (saved.kind === 'botMode') {
      return { kind: 'botMode', botMode: saved.botMode };
    }
    return SETTINGS_UNREADABLE;
  };

  const modeSaves = new Map<BotId, Promise<void>>();
  const serializeModeSave = <T>(
    botId: BotId,
    run: () => Promise<T>,
  ): Promise<T> => {
    const previous = modeSaves.get(botId) ?? Promise.resolve();
    const current = previous.then(run, run);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    modeSaves.set(botId, settled);
    void settled.then(() => {
      if (modeSaves.get(botId) === settled) modeSaves.delete(botId);
    });
    return current;
  };

  const readStoredBotMode = async (
    botId: BotId,
  ): Promise<BotMode | null | undefined> => {
    try {
      if (botId === APP_ADVISOR_BOT_ID) {
        const orchestrator = dependencies.orchestratorBotMode;
        return orchestrator ? ((await orchestrator.read()) ?? null) : undefined;
      }
      if (dependencies.readSettings)
        return (await dependencies.readSettings(botId)).botMode;
      const settings = await dependencies
        .runtime()
        .query('core.bots.settings.get', { botId }, { caller: PERSON_CALLER });
      return settings.botMode;
    } catch {
      return undefined;
    }
  };

  const save: BotSettingsHandlers['save'] = async (event, request) => {
    admit(event);
    const parsed = saveRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot settings request.');
    requireEnabled();
    const next = parsed.data;
    if (next.kind === 'always_allow') {
      await dependencies.setAlwaysAllow(next.enabled);
      return {
        kind: 'always_allow',
        enabled: await dependencies.readAlwaysAllow(),
      };
    }
    const botId: BotId = next.botId;
    switch (next.kind) {
      case 'pause':
      case 'resume': {
        const pauses = await botPauses();
        await (next.kind === 'pause'
          ? pauses.pause(botId)
          : pauses.resume(botId));
        return { kind: 'paused', paused: await pauses.list() };
      }
      case 'instructions':
        if (dependencies.saveInstructions) {
          return {
            kind: 'instructions',
            revision: await dependencies.saveInstructions(botId, {
              content: next.content,
              revision: next.revision,
            }),
          };
        }
        {
          const saved = await dependencies.runtime().instruction(
            'core.bots.settings.save',
            {
              botId,
              kind: 'instructions',
              content: next.content,
              revision: next.revision,
            },
            { caller: PERSON_CALLER },
          );
          if (saved.kind === 'instructions') {
            return { kind: 'instructions', revision: saved.revision };
          }
          return SETTINGS_UNREADABLE;
        }
      case 'retention': {
        if (dependencies.updateSettings) {
          const saved = await updateReadableSettings(botId, {
            ...(next.archiveRetentionDays === undefined
              ? {}
              : { archiveRetentionDays: next.archiveRetentionDays }),
            ...(next.autoArchiveDays === undefined
              ? {}
              : { autoArchiveDays: next.autoArchiveDays }),
          });
          if (saved === null) return SETTINGS_UNREADABLE;
          return {
            kind: 'retention',
            archiveRetentionDays: normalizeArchiveRetentionDays(
              saved.archiveRetentionDays,
            ),
            autoArchiveDays: saved.autoArchiveDays,
          };
        }
        const saved = await dependencies.runtime().instruction(
          'core.bots.settings.save',
          {
            botId,
            kind: 'retention',
            ...(next.archiveRetentionDays === undefined
              ? {}
              : { archiveRetentionDays: next.archiveRetentionDays }),
            ...(next.autoArchiveDays === undefined
              ? {}
              : { autoArchiveDays: next.autoArchiveDays }),
          },
          { caller: PERSON_CALLER },
        );
        if (saved.kind === 'refused') {
          if (saved.reason === 'unsupported_definition_version') {
            throw new BotDefinitionVersionError(undefined);
          }
          return SETTINGS_UNREADABLE;
        }
        if (saved.kind === 'retention') {
          return {
            kind: 'retention',
            archiveRetentionDays: saved.archiveRetentionDays,
            autoArchiveDays: saved.autoArchiveDays,
          };
        }
        return SETTINGS_UNREADABLE;
      }
      case 'plugins': {
        const pluginSelections: ChatTabPluginSelections =
          normalizePluginSelections(next.pluginSelections);
        if (dependencies.updateSettings) {
          const saved = await updateReadableSettings(botId, {
            pluginSelections,
          });
          if (saved === null) return SETTINGS_UNREADABLE;
          return {
            kind: 'plugins',
            pluginSelections: saved.definition.pluginSelections,
          };
        }
        const saved = await dependencies.runtime().instruction(
          'core.bots.settings.save',
          {
            botId,
            kind: 'plugins',
            pluginSelections,
          },
          { caller: PERSON_CALLER },
        );
        if (saved.kind === 'refused') {
          if (saved.reason === 'unsupported_definition_version') {
            throw new BotDefinitionVersionError(undefined);
          }
          return SETTINGS_UNREADABLE;
        }
        if (saved.kind === 'plugins') {
          return {
            kind: 'plugins',
            pluginSelections: saved.pluginSelections,
          };
        }
        return SETTINGS_UNREADABLE;
      }
      case 'workAtOnce': {
        if (dependencies.updateSettings) {
          const saved = await updateReadableSettings(botId, {
            workAtOnce: next.workAtOnce,
          });
          if (saved === null) return SETTINGS_UNREADABLE;
          return { kind: 'workAtOnce', workAtOnce: saved.workAtOnce };
        }
        const saved = await dependencies
          .runtime()
          .instruction(
            'core.bots.settings.save',
            { botId, kind: 'workAtOnce', workAtOnce: next.workAtOnce },
            { caller: PERSON_CALLER },
          );
        if (saved.kind === 'refused') {
          if (saved.reason === 'unsupported_definition_version') {
            throw new BotDefinitionVersionError(undefined);
          }
          return SETTINGS_UNREADABLE;
        }
        if (saved.kind === 'workAtOnce') {
          return { kind: 'workAtOnce', workAtOnce: saved.workAtOnce };
        }
        return SETTINGS_UNREADABLE;
      }
      case 'resumeAfterUsageLimits': {
        if (dependencies.updateSettings) {
          const saved = await updateReadableSettings(botId, {
            resumeAfterUsageLimits: next.resumeAfterUsageLimits,
          });
          if (saved === null) return SETTINGS_UNREADABLE;
          return {
            kind: 'resumeAfterUsageLimits',
            resumeAfterUsageLimits: saved.resumeAfterUsageLimits,
          };
        }
        const saved = await dependencies.runtime().instruction(
          'core.bots.settings.save',
          {
            botId,
            kind: 'resumeAfterUsageLimits',
            resumeAfterUsageLimits: next.resumeAfterUsageLimits,
          },
          { caller: PERSON_CALLER },
        );
        if (saved.kind === 'refused') {
          if (saved.reason === 'unsupported_definition_version') {
            throw new BotDefinitionVersionError(undefined);
          }
          return SETTINGS_UNREADABLE;
        }
        if (saved.kind === 'resumeAfterUsageLimits') {
          return {
            kind: 'resumeAfterUsageLimits',
            resumeAfterUsageLimits: saved.resumeAfterUsageLimits,
          };
        }
        return SETTINGS_UNREADABLE;
      }
      case 'answersTelegram': {
        if (dependencies.updateSettings) {
          const saved = await updateReadableSettings(botId, {
            answersTelegram: next.answersTelegram,
          });
          if (saved === null) return SETTINGS_UNREADABLE;
          return {
            kind: 'answersTelegram',
            answersTelegram: saved.answersTelegram,
          };
        }
        const saved = await dependencies.runtime().instruction(
          'core.bots.settings.save',
          {
            botId,
            kind: 'answersTelegram',
            answersTelegram: next.answersTelegram,
          },
          { caller: PERSON_CALLER },
        );
        if (saved.kind === 'refused') {
          if (saved.reason === 'unsupported_definition_version') {
            throw new BotDefinitionVersionError(undefined);
          }
          return SETTINGS_UNREADABLE;
        }
        if (saved.kind === 'answersTelegram') {
          return {
            kind: 'answersTelegram',
            answersTelegram: saved.answersTelegram,
          };
        }
        return SETTINGS_UNREADABLE;
      }
      case 'checkIns':
      case 'activeHours':
      case 'suggestionsPerDay':
        return saveCheckInSetting(next).then((saved) => {
          if (saved.kind === next.kind) {
            notifyBotWorkWritten();
            if (next.kind === 'checkIns' && next.enabled !== undefined)
              recordBotCheckInsUpdate(
                next.botId,
                next.enabled,
                next.surface ?? 'settings',
              );
          }
          return saved;
        });
      case 'botMode':
        return serializeModeSave(botId, async () => {
          const record = dependencies.recordBotModeChange;
          if (!record || dependencies.isBotModesEnabled?.() !== true)
            return saveBotMode(botId, next.botMode);
          const before = await readStoredBotMode(botId);
          const saved = await saveBotMode(botId, next.botMode);
          if (saved.kind !== 'botMode') return saved;
          try {
            const outcome = await record(botId, before, saved.botMode);
            if (outcome === 'no-primary' || outcome === 'chat-not-found')
              logMainProcessWarn(
                `[bots] A Bot mode change has no row in its chat (${outcome})`,
              );
          } catch (error: unknown) {
            logMainProcessWarn(
              '[bots] Could not record a Bot mode change in its chat',
              error,
            );
          }
          return saved;
        });
      case 'triggers': {
        if (dependencies.isTriggersEnabled?.() !== true)
          throw new Error('Bot triggers are turned off.');
        if (dependencies.updateSettings) {
          const saved = await updateReadableSettings(botId, {
            triggersChange: next.change,
          });
          if (saved === null) return SETTINGS_UNREADABLE;
          return { kind: 'triggers', triggers: saved.triggers };
        }
        const saved = await dependencies
          .runtime()
          .instruction(
            'core.bots.settings.save',
            { botId, kind: 'triggers', change: next.change },
            { caller: PERSON_CALLER },
          );
        if (saved.kind === 'refused') {
          if (saved.reason === 'unsupported_definition_version') {
            throw new BotDefinitionVersionError(undefined);
          }
          return SETTINGS_UNREADABLE;
        }
        if (saved.kind === 'triggers') {
          return { kind: 'triggers', triggers: saved.triggers };
        }
        return SETTINGS_UNREADABLE;
      }
      case 'botModeIntroSeen': {
        const { readSettings, updateSettings } = dependencies;
        if (readSettings && updateSettings) {
          const stamp = new Date().toISOString();
          const before = (await readSettings(botId)).botModeIntroSeenAt;
          const saved = await updateReadableSettings(botId, {
            botModeIntroSeenAt: stamp,
          });
          if (saved === null) return SETTINGS_UNREADABLE;
          return {
            kind: 'botModeIntroSeen',
            botModeIntroSeenAt: saved.botModeIntroSeenAt ?? stamp,
            recorded: before === null,
          };
        }
        const saved = await dependencies
          .runtime()
          .instruction(
            'core.bots.settings.save',
            { botId, kind: 'botModeIntroSeen' },
            { caller: PERSON_CALLER },
          );
        if (saved.kind === 'refused') {
          if (saved.reason === 'unsupported_definition_version') {
            throw new BotDefinitionVersionError(undefined);
          }
          return SETTINGS_UNREADABLE;
        }
        if (saved.kind === 'botModeIntroSeen') {
          return {
            kind: 'botModeIntroSeen',
            botModeIntroSeenAt: saved.botModeIntroSeenAt,
            recorded: saved.recorded,
          };
        }
        return SETTINGS_UNREADABLE;
      }
    }
  };

  return { edit, remove, load, save };
}

export function registerBotSettingsHandlers(
  dependencies: BotSettingsHandlerDependencies,
): void {
  const handlers = createBotSettingsHandlers(dependencies);
  registerIpcHandler<[unknown], BotEditResponse>(
    IPC_CHANNELS.botsEdit,
    (event, request) => handlers.edit(event, request),
  );
  registerIpcHandler<[unknown], BotDeleteResponse>(
    IPC_CHANNELS.botsDelete,
    (event, request) => handlers.remove(event, request),
  );
  registerIpcHandler<
    [unknown],
    | BotSettingsView
    | BotAlwaysAllowView
    | BotPausedView
    | BotCheckInsView
    | BotTriggersView
    | BotModeLimitView
    | BotModeInForceView
  >(IPC_CHANNELS.botsSettingsLoad, (event, request) =>
    handlers.load(event, request),
  );
  registerIpcHandler<[unknown], BotSettingsSaveResponse>(
    IPC_CHANNELS.botsSettingsSave,
    (event, request) => handlers.save(event, request),
  );
}
