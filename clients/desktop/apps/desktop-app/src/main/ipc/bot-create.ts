import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  BotCreateFailureReason,
  BotCreateResponse,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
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

export const BOT_CREATE_MAX_INSTRUCTIONS_LENGTH = BOT_INSTRUCTIONS_MAX_LENGTH;

const PERSON_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-new-bot',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read, BOT_GRANTS.write],
};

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

export const BotCreateEntryRequestSchema = BotCreateRequestSchema.extend({
  glyph: BotGlyphWriteSchema.optional(),
});

const NewBotCreateRequestSchema = BotCreateEntryRequestSchema.extend({
  template: z
    .strictObject({
      id: z.string().min(1).max(64),
      version: z.number().int().min(1).max(1_000_000),
    })
    .optional(),
});

const REGISTRY_REASONS: readonly BotCreateFailureReason[] = [
  'name_conflict',
  'invalid_input',
  'unknown_project',
  'experiment_off',
];

export interface BotCreateDependencies {
  runtime: () => Pick<DesktopCanopyDispatcher, 'instruction' | 'query'>;
}

export interface NewBotCreateDependencies extends BotCreateDependencies {
  createTemplateRoutine?: CreateBotTemplateRoutine;
  resolveTemplate?: BotTemplateResolver;
}

export interface BotCreateHandlerDependencies extends NewBotCreateDependencies {
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
}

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

export async function createBotAsPerson(
  dependencies: NewBotCreateDependencies,
  request: BotCreateFields & {
    readonly template?: { readonly id: string; readonly version: number };
  },
): Promise<BotCreateResponse> {
  const { idempotencyKey, instructions, template, ...fields } = request;
  const resolve =
    dependencies.resolveTemplate ??
    ((ref): Promise<ReturnType<typeof bundledBotTemplate>> =>
      Promise.resolve(bundledBotTemplate(ref)));
  const resolved = template === undefined ? undefined : await resolve(template);
  if (template !== undefined && resolved === undefined)
    return { ok: false, reason: 'invalid_input' };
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
          (await installBotTemplateRoutines(
            dependencies.createTemplateRoutine ?? noTemplateRoutines,
            bot.botId,
            resolved.routines,
            idempotencyKey,
          )),
      };
}

const noTemplateRoutines: CreateBotTemplateRoutine = () =>
  Promise.resolve(false);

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

async function saveBotInstructionsAsPerson(
  dependencies: Pick<BotCreateDependencies, 'runtime'>,
  botId: BotId,
  instructions: string | undefined,
): Promise<boolean> {
  if (instructions === undefined) return true;
  try {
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
