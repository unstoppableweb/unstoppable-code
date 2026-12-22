import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { BotIdSchema } from '../bots/record';
import { MEMORY_GRANTS } from './operations';

// Only relative memory keys cross the wire. The daemon derives the scope
// directory from its own root and checks the live Bot before committing.
const key = z
  .string()
  .min(1)
  .max(1000)
  .regex(
    /^(?![\s\S]*\.\.)(?:MEMORY\.md|(?:topics|inbox|(?:inbox|imported)\/\.consolidated)\/[^/\\]+\.md)$/,
  )
  .refine((value) => !value.includes('\0'));
const change = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('record'),
    fileKeys: z.array(key).min(1).max(1024),
  }),
  z.strictObject({ kind: z.literal('seed'), fileKey: key }),
]);
export type BotUsageChange = z.output<typeof change>;

export const CORE_MEMORY_BOT_USAGE_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.memory.entry.recordBotUsage': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      placement: 'core-only',
      version: 1,
      idempotency: 'none',
      requiredGrants: [MEMORY_GRANTS.write],
      params: z.strictObject({
        target: z.strictObject({ scope: z.literal('bot'), botId: BotIdSchema }),
        botGateGeneration: z.uuid(),
        change,
      }),
      result: z.strictObject({}),
      error: CanopyErrorPayloadSchema.extend({
        code: z.literal('core.memory.entry.notFound').optional(),
      }),
    }),
  });
