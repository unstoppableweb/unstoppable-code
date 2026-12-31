import { z } from 'zod';

const TextSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value);
const PositiveIntegerSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const DecimalSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/)
  .refine((value) => value.length < 20 || value <= '18446744073709551615');

export const CanopyRuntimeDescriptorSchema = z.object({
  version: z.literal(1),
  pid: PositiveIntegerSchema,
  startIdentity: TextSchema,
  endpoint: z.object({ kind: z.enum(['socket', 'pipe']), path: TextSchema }),
  protocolRange: z
    .object({ min: PositiveIntegerSchema, max: PositiveIntegerSchema })
    .refine(({ min, max }) => min <= max),
  buildVersion: TextSchema,
  secureStorageLayout: TextSchema.optional(),
  tokenRef: TextSchema,
  socketIdentity: z
    .object({ device: DecimalSchema, inode: DecimalSchema })
    .optional(),
  lifetime: z.literal('service').optional(),
});

export type CanopyRuntimeDescriptor = z.output<
  typeof CanopyRuntimeDescriptorSchema
>;
