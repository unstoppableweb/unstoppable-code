/**
 * Bot settings' routes for a custom Bot (CAN-7405, BOTS-26): the person's own
 * edit, delete and settings read and save from this computer's app window.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; a Remote Control bridge, another frame or any other page is
 *   refused before anything is read or written. Every channel is `blocked`
 *   for Remote Control, and no agent action, tool or CLI command maps to
 *   them. Agents propose Bot changes with `bots.propose`; only the person
 *   edits or deletes.
 * - Edits run `core.bots.update` and `core.bots.pins.set` as the person, at
 *   the revision the dialog shows: an edit made elsewhere meanwhile is
 *   refused, never overwritten.
 * - Delete runs the Bot deletion owner (BOTS-27, `bots/deletion`): refused
 *   while the Bot has a running chat; otherwise it stops everything else the
 *   Bot is doing (the BOTS-56 archive), turns off its schedules with a
 *   visible reason, moves its Tasks to Archived and deleted and writes the
 *   tombstone. A step that fails leaves the Bot active or archived, never
 *   half-deleted, and a retry finishes the job.
 * - CAN-9953: the same two settings channels read and set Always allow Bot
 *   changes, the one switch for every Bot, under the same checks.
 * - The default Bot is never deleted or read here, and its only edit is its
 *   avatar (CAN-10020): its name is fixed (D3), and its other settings keep
 *   their Orchestrator routes. Its own Bot mode is saved here like any
 *   Bot's, into the `appAdvisorBotMode` preference (CAN-10427).
 * - CAN-10204: a Bot mode save, with the Bot modes switch on, leaves the
 *   "Mode changed to … by you" row in the Bot's Primary chat before it is
 *   acknowledged (`bots/bot-mode-change-row.ts`). Mode saves of one Bot run
 *   one at a time, so rows land in the order the modes were saved.
 * - Bots off: nothing is read or written.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { BotModeSchema, type BotMode } from '@canopy/protocol/bots/bot-mode';
import { BotTriggerChangeSchema } from '@canopy/protocol/bots/bot-triggers';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  BotAlwaysAllowView,
  BotDeleteFailureReason,
  BotPausedView,
  BotDeleteResponse,
  BotEditFailureReason,
  BotEditResponse,
  BotSettingsSaveResponse,
  BotSettingsView,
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

/**
 * The person at this computer, as for New Bot: the registry's validation,
 * receipts and visibility apply unchanged. Archive needs its own grant.
 */
const PERSON_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-bot-settings',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read, BOT_GRANTS.write, BOT_GRANTS.archiveWrite],
};

/** CAN-10684: a move's one patch: always a scope, unpins only when any. */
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
  /**
   * CAN-10684: move the Bot here (Move to…, or confirming where it belongs).
   * Alone: no other field rides with it. Main stamps the basis, lower-cases
   * the organization and unpins the projects outside it.
   */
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

/** CAN-9953: the person's one switch for every Bot, so no Bot is named. */
const alwaysAllowLoadSchema = z.strictObject({
  kind: z.literal('always_allow'),
});

/** CAN-10682: which Bots are paused (Hide and pause), for every Bot. */
const pausedLoadSchema = z.strictObject({ kind: z.literal('paused') });

/** CAN-10646: any live Bot's triggers, the default Bot's included. */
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
  // CAN-10100: only 1, 2 or 3; anything else is an invalid request.
  z.strictObject({
    botId: customBotId,
    kind: z.literal('workAtOnce'),
    workAtOnce: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  }),
  // CAN-10151: one Bot mode, or `null` for "use default"; nothing else.
  // CAN-10427: the one kind the Orchestrator has too, with a mode only: its
  // picker never sends "use default", and its stored mode is never cleared.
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
  // CAN-10174: Resume after usage limits; a boolean only.
  z.strictObject({
    botId: customBotId,
    kind: z.literal('resumeAfterUsageLimits'),
    resumeAfterUsageLimits: z.boolean(),
  }),
  // CAN-10495: Answer Telegram messages; a boolean only.
  z.strictObject({
    botId: customBotId,
    kind: z.literal('answersTelegram'),
    answersTelegram: z.boolean(),
  }),
  // CAN-10161: the one-time Autopilot card showed; main stamps the time.
  z.strictObject({
    botId: customBotId,
    kind: z.literal('botModeIntroSeen'),
  }),
  // Check-in settings; the Orchestrator has these too. Main stamps Not now.
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('checkIns'),
    enabled: z.boolean().optional(),
    dismissOffer: z.literal(true).optional(),
    /** Where the person changed it, for telemetry only. */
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
  // CAN-10216: one change to the Bot's triggers. CAN-10646: the default Bot
  // has triggers too; `core.bots.settings.save` decides which kinds it takes.
  z.strictObject({
    botId: BotIdSchema,
    kind: z.literal('triggers'),
    change: BotTriggerChangeSchema,
  }),
  // CAN-10682: pause or resume a custom Bot's routines and triggers.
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
  /** CAN-10682: main's Bot pauses; the app's own when omitted (tests inject). */
  botPauses?: () => Promise<Pick<BotPauseService, 'pause' | 'resume' | 'list'>>;
  /** True only for the live main frame of this computer's own app window. */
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
  /**
   * CAN-10216: the Bot triggers release switch. A triggers save is refused
   * unless it answers true; absent, it is off.
   */
  isTriggersEnabled?: () => boolean;
  /** CAN-9953: the proposal service's Always allow switch. */
  readAlwaysAllow: () => Promise<boolean>;
  setAlwaysAllow: (enabled: boolean) => Promise<void>;
  /** CAN-10204: true while the Bot modes switch is on. */
  isBotModesEnabled?: () => boolean;
  /** CAN-10204: the "Mode changed" row after a mode save. */
  recordBotModeChange?: BotModeChangeRecorder;
  /** CAN-10684: a move's one patch (`scopeBotMove`); tests inject it. */
  scopeBotMove?: (
    bot: BotRecord,
    target: WorkspaceContext,
    retryKey: string,
  ) => Promise<BotMovePatch>;
  /**
   * CAN-10427: the Orchestrator's own mode, kept outside any Bot settings
   * file. Absent, its mode save is refused.
   */
  orchestratorBotMode?: {
    readonly read: () => Promise<BotMode | undefined>;
    readonly save: (mode: BotMode) => Promise<BotMode | undefined>;
  };
}

/** A core refusal is definite; anything else may have written. */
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
    BotSettingsView | BotAlwaysAllowView | BotPausedView | BotTriggersView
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

  /**
   * CAN-10684 rules H and J: ONE `core.bots.update` writes the Bot's new
   * scope and unpins its projects outside it, at the revision the person's
   * dialog showed. The adapter re-checks the organization is still theirs;
   * the store fences the revision and replays a keyed retry.
   */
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
    // The default Bot's avatar (CAN-10020), name (CAN-10062) and pinned
    // projects (CAN-10646) are edited here. Its description is the
    // Orchestrator settings' (`core.appAdvisor.settings.save`).
    if (botId === APP_ADVISOR_BOT_ID && fields.description !== undefined)
      return { ok: false, reason: 'default_bot_protected' };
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
        // A new emoji must be one emoji. A color change keeps the Bot's
        // stored emoji from before that rule, which is not a new one.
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
      // At the revision as it is now: the dialog sends no revision, and an
      // earlier delete that stopped midway left the Bot archived.
      const { bot: current } = await runtime.query(
        'core.bots.get',
        { botId },
        { caller: PERSON_CALLER },
      );
      // BOTS-27: `core.bots.delete` runs the one delete owner: refused while
      // a turn runs, otherwise it stops everything else, archives the Tasks
      // and writes the tombstone.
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

  // CAN-9525: an unreadable settings file is a refusal Bot settings can
  // name, not an unknown failure. Nothing was written.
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

  /**
   * A check-in setting (check-ins, active hours, suggestions per day), for a
   * custom Bot or the Orchestrator. Nothing a Bot session reads changes.
   */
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
      // The request schema already refuses `null` for the Orchestrator.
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

  // CAN-10204: one mode save per Bot at a time, from the read before it to
  // its row. In-process order only: nothing is stored or compared across
  // restarts.
  const modeSaves = new Map<BotId, Promise<void>>();
  const serializeModeSave = <T>(
    botId: BotId,
    run: () => Promise<T>,
  ): Promise<T> => {
    const previous = modeSaves.get(botId) ?? Promise.resolve();
    // A failed save never blocks the next one.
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

  /** The stored override before a save; `undefined` when unreadable. */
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
        // Idempotent: a double-click or a retry after a lost reply is safe.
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
          // The Work panel and the chat's check-in card show these.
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
        // Every mode save of a Bot queues, so one made while Bot modes turn
        // off never overtakes a recorded one; the switch is read in turn.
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
            // The mode is saved and the window must show it. The row stays
            // missing until a later save writes one (R2 in the design).
            logMainProcessWarn(
              '[bots] Could not record a Bot mode change in its chat',
              error,
            );
          }
          return saved;
        });
      case 'triggers': {
        // The release switch is checked here, at main's window route,
        // before anything is written (CAN-10216).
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
        // The injected readers (tests) read, then write; production goes
        // through the runtime, which decides under the settings lock.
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
    BotSettingsView | BotAlwaysAllowView | BotPausedView | BotTriggersView
  >(IPC_CHANNELS.botsSettingsLoad, (event, request) =>
    handlers.load(event, request),
  );
  registerIpcHandler<[unknown], BotSettingsSaveResponse>(
    IPC_CHANNELS.botsSettingsSave,
    (event, request) => handlers.save(event, request),
  );
}
