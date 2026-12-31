import { z } from 'zod';
import { InstalledItemRefSchema } from '../../../installed-items';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../../errors';
import { CORE_CHAT_SELECTIONS_INSTRUCTION_DEFINITIONS } from './selection-rewrite';

export * from './selection-rewrite';

const id = z
  .string()
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const workspace = z.strictObject({ workspaceId: id });
const migration = workspace.extend({ legacyId: id, chatId: id });
const selection = workspace.extend({
  chatId: id,
  removal: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('marketplace'),
      marketplaceId: z.string().min(1).max(512),
    }),
    z.strictObject({ kind: z.literal('item'), ref: InstalledItemRefSchema }),
  ]),
});

export type ChatHistoryWorkspace = z.output<typeof workspace>;
export type ChatHistoryMigration = z.output<typeof migration>;
export type ChatHistorySelection = z.output<typeof selection>;

const write = {
  plane: 'core',
  domain: 'chat',
  version: 1,
  placement: 'core-only',
  idempotency: 'keyed',
  requiredGrants: ['core.chat.write'],
  error: CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.chat.history.writeFailed',
        'core.chat.history.idempotencyKeyReused',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  }),
} as const;

export const CORE_CHAT_HISTORY_OWN_WRITE_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.history.migrate': defineCanopyInstruction({
      ...write,
      params: migration,
      result: z.strictObject({ complete: z.boolean() }),
    }),
    'core.chat.history.prune': defineCanopyInstruction({
      ...write,
      params: workspace,
      result: z.strictObject({ removed: z.number().int().nonnegative() }),
    }),
    'core.chat.history.scaffold': defineCanopyInstruction({
      ...write,
      params: workspace,
      result: z.strictObject({ ready: z.literal(true) }),
    }),
    'core.chat.history.selections.prune': defineCanopyInstruction({
      ...write,
      params: selection,
      result: z.strictObject({ changed: z.boolean() }),
    }),
  });

export const CORE_CHAT_HISTORY_WRITE_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    ...CORE_CHAT_HISTORY_OWN_WRITE_DEFINITIONS,
    ...CORE_CHAT_SELECTIONS_INSTRUCTION_DEFINITIONS,
  });
