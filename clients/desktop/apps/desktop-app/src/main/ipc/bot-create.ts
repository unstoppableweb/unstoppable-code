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
import { CanopyOperationError } from '@canopy/core-runtime';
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

const createRequestSchema = z.strictObject({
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

/** Registry refusals the dialog shows as they are. */
const REGISTRY_REASONS: readonly BotCreateFailureReason[] = [
  'name_conflict',
  'invalid_input',
  'unknown_project',
  'experiment_off',
];

export interface BotCreateHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  runtime: () => Pick<DesktopCanopyDispatcher, 'instruction'>;
  readInstructions: (botId: BotId) => Promise<AppAdvisorClaudeMdLoadResponse>;
  saveInstructions: (
    botId: BotId,
    request: AppAdvisorClaudeMdSaveRequest,
  ) => Promise<unknown>;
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

export function createBotCreateHandler(
  dependencies: BotCreateHandlerDependencies,
): (event: IpcMainInvokeEvent, request: unknown) => Promise<BotCreateResponse> {
  /** Saves the person's text unless the home already holds it. */
  async function saveInstructions(
    botId: BotId,
    content: string,
  ): Promise<boolean> {
    try {
      const current = await dependencies.readInstructions(botId);
      if (current.content === content) return true;
      await dependencies.saveInstructions(botId, {
        content,
        revision: current.revision,
      });
      return true;
    } catch {
      return false;
    }
  }

  return async (event, request) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error('New Bot creates only in this computer’s app window.');
    const parsed = createRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid New Bot request.');
    if (!dependencies.isEnabled())
      return { ok: false, reason: 'experiment_off' };
    const { idempotencyKey, instructions, ...fields } = parsed.data;
    const metadata = { idempotencyKey: `bots.new:${idempotencyKey}` };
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
    const instructionsSaved =
      instructions === undefined
        ? true
        : await saveInstructions(bot.botId, instructions);
    return { ok: true, bot, instructionsSaved };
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
