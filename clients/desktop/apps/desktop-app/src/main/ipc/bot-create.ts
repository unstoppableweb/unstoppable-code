/**
 * The New Bot dialog's route (CAN-7405, BOTS-26): the person's own Create
 * from this computer's app window, to the Bot registry's one creation path.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; a Remote Control bridge, another frame or any other page is
 *   refused before anything is read or written. The channel is `blocked` for
 *   Remote Control, and no agent action, tool or CLI command maps to it.
 *   Agents propose Bots with `bots.propose`; only the person creates.
 * - The Bot is created by `core.bots.create` as the person, keyed by the
 *   dialog's idempotency key, so a replay after an unknown outcome returns
 *   the Bot already created and never makes a second one.
 * - Instructions the person edited are then saved into the new Bot's home
 *   (`AGENTS.md`). Without them, the home keeps the orchestration template
 *   that creation scaffolds. A save that fails leaves the Bot created and
 *   says so; replaying the same request saves them once.
 * - A template the dialog names (CAN-10491) is resolved before anything is
 *   written (CAN-10571: the verified curated catalog first, then the
 *   bundled list): an unknown key or a version other than the one resolved
 *   is `invalid_input`. Once the Bot exists, it records the template once
 *   (`templateSetupSaved`); the snapshot it stores comes from the resolver,
 *   never from the window. A replay records it at most once.
 * - Then the template's routines (CAN-10492) are added off and held, each
 *   under the dialog's key and its id, with content from the list only.
 *   `templateSetupSaved` covers them: true once every one has its record. A
 *   replay finds each one and adds only what is missing.
 * - Bots off: nothing is read or written.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  BotCreateFailureReason,
  BotCreateResponse,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  AppAdvisorClaudeMdLoadResponse,
  AppAdvisorClaudeMdSaveRequest,
} from '@canopy/desktop-shared/types';
import {
  BOT_GRANTS,
  BOT_PLACEMENT_MAX_PINS,
  BotDescriptionSchema,
  BotGlyphSchema,
  BotGlyphWriteSchema,
  BotNameSchema,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { BOT_INSTRUCTIONS_MAX_LENGTH } from '@canopy/agent-actions/families/bots/actions';
import type { BotTemplateProvenance } from '@canopy/protocol/bots/bot-templates';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  installBotTemplateRoutines,
  type CreateBotTemplateRoutine,
} from '../bots/bot-template-routines';
import {
  bundledBotTemplate,
  type BotTemplateResolver,
} from '../bots/curated-bot-template-catalog';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { registerIpcHandler } from './register';

/** Longest instructions the dialog may send, in characters. */
export const BOT_CREATE_MAX_INSTRUCTIONS_LENGTH = BOT_INSTRUCTIONS_MAX_LENGTH;

/**
 * The person at this computer, as for the proposal card's accept: the
 * registry's validation, receipts and visibility apply unchanged.
 */
const PERSON_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-new-bot',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read, BOT_GRANTS.write],
};

/** The dialog's request shape; extended with write-time glyph rules below. */
const BotCreateRequestSchema = z.strictObject({
  idempotencyKey: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
  name: BotNameSchema,
  description: BotDescriptionSchema.nullable(),
  glyph: BotGlyphSchema.optional(),
  pins: z.array(z.string().min(1).max(512)).max(BOT_PLACEMENT_MAX_PINS),
  instructions: z.string().max(BOT_CREATE_MAX_INSTRUCTIONS_LENGTH).optional(),
});
type BotCreateFields = z.output<typeof BotCreateRequestSchema>;

/**
 * The request as it first arrives from the dialog: its glyph meets the write
 * rule. The journal keeps the lenient schema above, so a migration journaled
 * before the rule still reads.
 */
export const BotCreateEntryRequestSchema = BotCreateRequestSchema.extend({
  glyph: BotGlyphWriteSchema.optional(),
});

/**
 * New Bot's own request: the entry request plus the template it starts from
 * (CAN-10491). Only the id's and version's shape is checked here;
 * `createBotAsPerson` checks them against the list and answers
 * `invalid_input` for one that isn't in it.
 */
const NewBotCreateRequestSchema = BotCreateEntryRequestSchema.extend({
  template: z
    .strictObject({
      id: z.string().min(1).max(64),
      version: z.number().int().min(1).max(1_000_000),
    })
    .optional(),
});

/** Registry refusals the dialog shows as they are. */
const REGISTRY_REASONS: readonly BotCreateFailureReason[] = [
  'name_conflict',
  'invalid_input',
  'unknown_project',
  'experiment_off',
];

/** What creating a Bot as the person reads and writes. */
export interface BotCreateDependencies {
  runtime: () => Pick<DesktopCanopyDispatcher, 'instruction' | 'query'>;
  readInstructions?: (botId: BotId) => Promise<AppAdvisorClaudeMdLoadResponse>;
  saveInstructions?: (
    botId: BotId,
    request: AppAdvisorClaudeMdSaveRequest,
  ) => Promise<unknown>;
}

/**
 * New Bot's own dependencies: also the template routines' create, and the
 * template resolver (the bundled list without one).
 */
export interface NewBotCreateDependencies extends BotCreateDependencies {
  createTemplateRoutine?: CreateBotTemplateRoutine;
  resolveTemplate?: BotTemplateResolver;
}

export interface BotCreateHandlerDependencies extends NewBotCreateDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
}

/** A core refusal is definite; anything else may have written. */
function failureReason(error: unknown): BotCreateFailureReason {
  if (!(error instanceof CanopyOperationError)) return 'offline';
  if (error.payload.retry.kind === 'same_idempotency_key') return 'offline';
  const details: unknown = error.payload.details;
  const reason =
    typeof details === 'object' && details !== null && 'reason' in details
      ? details.reason
      : undefined;
  return (
    REGISTRY_REASONS.find((candidate) => candidate === reason) ??
    'storage_failed'
  );
}

/**
 * Creates the Bot as the person under `<keyScope>:<key>`, then saves its
 * instructions once. A replay of the same request after an unknown outcome
 * returns the Bot already created and saves what is still missing.
 * `keyScope` keeps one entry point's idempotency keys apart from another's:
 * the shared Bot importer creates under `bots.import` (CAN-9527).
 */
export async function createBotAsPerson(
  dependencies: NewBotCreateDependencies,
  request: BotCreateFields & {
    readonly template?: { readonly id: string; readonly version: number };
  },
  keyScope: 'bots.new' | 'bots.import' = 'bots.new',
): Promise<BotCreateResponse> {
  const { idempotencyKey, instructions, template, ...fields } = request;
  // CAN-10491: refused before anything is written. CAN-10567: main is the
  // one resolver; core and the routines get what it resolved.
  const resolve =
    dependencies.resolveTemplate ??
    ((ref): Promise<ReturnType<typeof bundledBotTemplate>> =>
      Promise.resolve(bundledBotTemplate(ref)));
  const resolved = template === undefined ? undefined : await resolve(template);
  if (template !== undefined && resolved === undefined)
    return { ok: false, reason: 'invalid_input' };
  const metadata = { idempotencyKey: `${keyScope}:${idempotencyKey}` };
  let bot: BotRecord;
  try {
    ({ bot } = await dependencies.runtime().instruction(
      'core.bots.create',
      {
        name: fields.name,
        description: fields.description,
        ...(fields.glyph === undefined ? {} : { glyph: fields.glyph }),
        pins: fields.pins,
        _meta: metadata,
      },
      { caller: PERSON_CALLER, metadata },
    ));
  } catch (error) {
    return { ok: false, reason: failureReason(error) };
  }
  const instructionsSaved = await saveBotInstructionsAsPerson(
    dependencies,
    bot.botId,
    instructions,
  );
  return resolved === undefined
    ? { ok: true, bot, instructionsSaved }
    : {
        ok: true,
        bot,
        instructionsSaved,
        templateSetupSaved:
          (await recordBotTemplateAsPerson(
            dependencies,
            bot.botId,
            resolved.snapshot,
          )) &&
          // Only on a Bot that records this template.
          (await installBotTemplateRoutines(
            dependencies.createTemplateRoutine ?? noTemplateRoutines,
            bot.botId,
            resolved.routines,
            idempotencyKey,
          )),
      };
}

/** Without a routine create, no template routine can be added. */
const noTemplateRoutines: CreateBotTemplateRoutine = () =>
  Promise.resolve(false);

/**
 * CAN-10491: records the template the new Bot came from. True only when the
 * Bot records exactly that template afterwards: a Bot that already records
 * another one keeps it (write-once), which answers false.
 */
async function recordBotTemplateAsPerson(
  dependencies: Pick<BotCreateDependencies, 'runtime'>,
  botId: BotId,
  template: BotTemplateProvenance,
): Promise<boolean> {
  try {
    const saved = await dependencies
      .runtime()
      .instruction(
        'core.bots.settings.save',
        { botId, kind: 'templateProvenance', template },
        { caller: PERSON_CALLER },
      );
    return (
      saved.kind === 'templateProvenance' &&
      saved.createdFromTemplate?.id === template.id &&
      saved.createdFromTemplate.version === template.version
    );
  } catch {
    return false;
  }
}

/** Saves the person's text unless the home already holds it; false on failure. */
async function saveBotInstructionsAsPerson(
  dependencies: Pick<
    BotCreateDependencies,
    'readInstructions' | 'saveInstructions'
  > & { readonly runtime?: BotCreateDependencies['runtime'] },
  botId: BotId,
  instructions: string | undefined,
): Promise<boolean> {
  if (instructions === undefined) return true;
  try {
    if (dependencies.readInstructions && dependencies.saveInstructions) {
      const current = await dependencies.readInstructions(botId);
      if (current.content !== instructions)
        await dependencies.saveInstructions(botId, {
          content: instructions,
          revision: current.revision,
        });
      return true;
    }
    if (!dependencies.runtime) return false;
    const runtime = dependencies.runtime();
    const current = await runtime.query(
      'core.bots.settings.get',
      { botId },
      { caller: PERSON_CALLER },
    );
    if (current.instructions.content !== instructions) {
      await runtime.instruction(
        'core.bots.settings.save',
        {
          botId,
          kind: 'instructions',
          content: instructions,
          revision: current.instructions.revision,
        },
        { caller: PERSON_CALLER },
      );
    }
    return true;
  } catch {
    return false;
  }
}

export function createBotCreateHandler(
  dependencies: BotCreateHandlerDependencies,
): (event: IpcMainInvokeEvent, request: unknown) => Promise<BotCreateResponse> {
  return async (event, request) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error('New Bot creates only in this computer’s app window.');
    const parsed = NewBotCreateRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid New Bot request.');
    if (!dependencies.isEnabled())
      return { ok: false, reason: 'experiment_off' };
    return createBotAsPerson(dependencies, parsed.data);
  };
}

export function registerBotCreateHandler(
  dependencies: BotCreateHandlerDependencies,
): void {
  const handler = createBotCreateHandler(dependencies);
  registerIpcHandler<[unknown], BotCreateResponse>(
    IPC_CHANNELS.botsCreate,
    (event, request) => handler(event, request),
  );
}
