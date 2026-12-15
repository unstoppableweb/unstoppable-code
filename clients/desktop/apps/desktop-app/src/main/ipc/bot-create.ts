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
import type { BotId } from '@canopy/protocol/chat-targets';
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

export interface BotCreateHandlerDependencies extends BotCreateDependencies {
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
  dependencies: BotCreateDependencies,
  request: BotCreateFields,
  keyScope: 'bots.new' | 'bots.import' = 'bots.new',
): Promise<BotCreateResponse> {
  const { idempotencyKey, instructions, ...fields } = request;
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
  return {
    ok: true,
    bot,
    instructionsSaved: await saveBotInstructionsAsPerson(
      dependencies,
      bot.botId,
      instructions,
    ),
  };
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
    const parsed = BotCreateEntryRequestSchema.safeParse(request);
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
