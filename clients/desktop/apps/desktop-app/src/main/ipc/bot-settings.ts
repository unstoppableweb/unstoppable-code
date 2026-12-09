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
 * - The default Bot is never edited, deleted or read here: its name is fixed
 *   (D3) and its settings keep their Orchestrator routes.
 * - Bots off: nothing is read or written.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { CanopyOperationError } from '@canopy/core-runtime';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  BOT_PROPOSAL_STANDING_SCOPES,
  type BotDeleteFailureReason,
  type BotDeleteResponse,
  type BotEditFailureReason,
  type BotEditResponse,
  type BotProposalStandingScope,
  type BotSettingsSaveResponse,
  type BotSettingsView,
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
  BotDescriptionSchema,
  BotGlyphSchema,
  BotIdSchema,
  BotNameSchema,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  BotSettingsUnreadableError,
  type BotSettingsFile,
  type BotSettingsPatch,
} from '../bots/bot-settings';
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
});

const deleteRequestSchema = z.strictObject({ botId: BotIdSchema });

const loadRequestSchema = z.strictObject({ botId: customBotId });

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
  // CAN-8702: only off. The standing choice is turned on only by the
  // person's Apply with "Don't ask again" on a proposal card.
  z.strictObject({
    botId: customBotId,
    kind: z.literal('proposal_auto_apply'),
    // CAN-8925: one kind of change at a time.
    scope: z.enum(BOT_PROPOSAL_STANDING_SCOPES),
    enabled: z.literal(false),
  }),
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
];

export interface BotSettingsHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  runtime: () => Pick<DesktopCanopyDispatcher, 'instruction' | 'query'>;
  readInstructions: (botId: BotId) => Promise<AppAdvisorClaudeMdLoadResponse>;
  saveInstructions: (
    botId: BotId,
    request: AppAdvisorClaudeMdSaveRequest,
  ) => Promise<AppAdvisorClaudeMdSaveResponse>;
  readSettings: (botId: BotId) => Promise<BotSettingsFile>;
  updateSettings: (
    botId: BotId,
    patch: BotSettingsPatch,
  ) => Promise<BotSettingsFile>;
  /**
   * CAN-8702, CAN-8925: the proposal service's standing choice for this
   * kind of change to this Bot.
   */
  readProposalAutoApply: (
    botId: BotId,
    scope: BotProposalStandingScope,
  ) => Promise<boolean>;
  revokeProposalAutoApply: (
    botId: BotId,
    scope: BotProposalStandingScope,
  ) => Promise<void>;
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
  ) => Promise<BotSettingsView>;
  save: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotSettingsSaveResponse>;
}

export function createBotSettingsHandlers(
  dependencies: BotSettingsHandlerDependencies,
): BotSettingsHandlers {
  const admit = (event: IpcMainInvokeEvent): void => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Bot settings change only in this computer’s app window.',
      );
  };
  const requireEnabled = (): void => {
    if (!dependencies.isEnabled())
      throw new Error('Bots are turned off in Labs.');
  };

  const edit: BotSettingsHandlers['edit'] = async (event, request) => {
    admit(event);
    const parsed = editRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot settings request.');
    if (!dependencies.isEnabled())
      return { ok: false, reason: 'experiment_off' };
    const { botId, expectedRevision, pins, ...fields } = parsed.data;
    if (botId === APP_ADVISOR_BOT_ID)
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
    const parsed = loadRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot settings request.');
    requireEnabled();
    const botId: BotId = parsed.data.botId;
    const [instructions, settings, placement, instructionsChoice, details] =
      await Promise.all([
        dependencies.readInstructions(botId),
        dependencies.readSettings(botId),
        dependencies.readProposalAutoApply(botId, 'placement'),
        dependencies.readProposalAutoApply(botId, 'instructions'),
        dependencies.readProposalAutoApply(botId, 'details'),
      ]);
    return {
      instructions: {
        content: instructions.content,
        revision: instructions.revision,
      },
      // A Bot without its own retention keeps archived chats for the
      // default number of days; say so, so the settings don't open edited.
      archiveRetentionDays: normalizeArchiveRetentionDays(
        settings.archiveRetentionDays,
      ),
      autoArchiveDays: settings.autoArchiveDays,
      pluginSelections: settings.definition.pluginSelections,
      proposalAutoApply: {
        placement,
        instructions: instructionsChoice,
        details,
      },
    };
  };

  // CAN-9525: an unreadable settings file is a refusal Bot settings can
  // name, not an unknown failure. Nothing was written.
  const updateReadableSettings = async (
    botId: BotId,
    patch: BotSettingsPatch,
  ): Promise<BotSettingsFile | null> => {
    try {
      return await dependencies.updateSettings(botId, patch);
    } catch (error: unknown) {
      if (error instanceof BotSettingsUnreadableError) return null;
      throw error;
    }
  };

  const save: BotSettingsHandlers['save'] = async (event, request) => {
    admit(event);
    const parsed = saveRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot settings request.');
    requireEnabled();
    const next = parsed.data;
    const botId: BotId = next.botId;
    switch (next.kind) {
      case 'instructions':
        return {
          kind: 'instructions',
          revision: await dependencies.saveInstructions(botId, {
            content: next.content,
            revision: next.revision,
          }),
        };
      case 'retention': {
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
      case 'plugins': {
        const pluginSelections: ChatTabPluginSelections =
          normalizePluginSelections(next.pluginSelections);
        const saved = await updateReadableSettings(botId, {
          pluginSelections,
        });
        if (saved === null) return SETTINGS_UNREADABLE;
        return {
          kind: 'plugins',
          pluginSelections: saved.definition.pluginSelections,
        };
      }
      case 'proposal_auto_apply':
        await dependencies.revokeProposalAutoApply(botId, next.scope);
        return {
          kind: 'proposal_auto_apply',
          scope: next.scope,
          enabled: await dependencies.readProposalAutoApply(botId, next.scope),
        };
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
  registerIpcHandler<[unknown], BotSettingsView>(
    IPC_CHANNELS.botsSettingsLoad,
    (event, request) => handlers.load(event, request),
  );
  registerIpcHandler<[unknown], BotSettingsSaveResponse>(
    IPC_CHANNELS.botsSettingsSave,
    (event, request) => handlers.save(event, request),
  );
}
