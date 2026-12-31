import { z } from 'zod';

import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_AGENT_COMMAND_SPOOL_GRANTS = {
  host: 'core.agent.commandSpool.host',
} as const;

export const CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK = 512 * 1024;

export const CORE_AGENT_COMMAND_SPOOL_MAX_KEY = 1024;

export const CORE_AGENT_COMMAND_SPOOL_MAX_OFFSET = 2 ** 40;

export const CoreAgentCommandSpoolGenerationSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const CoreAgentCommandSpoolKeySchema = z
  .string()
  .min(1)
  .max(CORE_AGENT_COMMAND_SPOOL_MAX_KEY)
  // eslint-disable-next-line no-control-regex -- the refusal is the point.
  .regex(/^[^\u0000-\u001f\u007f]+$/);

const generationScope = {
  generation: CoreAgentCommandSpoolGenerationSchema,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};
const spoolScope = { ...generationScope, key: CoreAgentCommandSpoolKeySchema };

export const CoreAgentCommandSpoolAcquireParamsSchema =
  z.strictObject(spoolScope);
export type CoreAgentCommandSpoolAcquireParams = z.output<
  typeof CoreAgentCommandSpoolAcquireParamsSchema
>;
export const CoreAgentCommandSpoolAcquireResultSchema = z.strictObject({});

export const CoreAgentCommandSpoolAppendParamsSchema = z.strictObject({
  ...spoolScope,
  text: z.string().min(1).max(CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK),
});
export type CoreAgentCommandSpoolAppendParams = z.output<
  typeof CoreAgentCommandSpoolAppendParamsSchema
>;
export const CoreAgentCommandSpoolAppendResultSchema = z.strictObject({});

export const CoreAgentCommandSpoolReadParamsSchema = z.strictObject({
  ...spoolScope,
  offset: z.int().min(0).max(CORE_AGENT_COMMAND_SPOOL_MAX_OFFSET),
});
export type CoreAgentCommandSpoolReadParams = z.output<
  typeof CoreAgentCommandSpoolReadParamsSchema
>;
export const CoreAgentCommandSpoolReadResultSchema = z.strictObject({
  text: z.string().max(CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK),
  length: z.int().min(0).max(CORE_AGENT_COMMAND_SPOOL_MAX_OFFSET),
});
export type CoreAgentCommandSpoolReadResult = z.output<
  typeof CoreAgentCommandSpoolReadResultSchema
>;

export const CoreAgentCommandSpoolDiscardParamsSchema =
  z.strictObject(spoolScope);
export type CoreAgentCommandSpoolDiscardParams = z.output<
  typeof CoreAgentCommandSpoolDiscardParamsSchema
>;
export const CoreAgentCommandSpoolDiscardResultSchema = z.strictObject({});

export const CoreAgentCommandSpoolCloseParamsSchema =
  z.strictObject(generationScope);
export type CoreAgentCommandSpoolCloseParams = z.output<
  typeof CoreAgentCommandSpoolCloseParamsSchema
>;
export const CoreAgentCommandSpoolCloseResultSchema = z.strictObject({});

const CODES = [
  'core.agent.commandSpool.unavailable',
  'core.agent.commandSpool.notFound',
] as const;

const operation = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_AGENT_COMMAND_SPOOL_GRANTS.host],
} as const;

export const CORE_AGENT_COMMAND_SPOOL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.commandSpool.acquire': defineCanopyInstruction({
      ...operation,
      idempotency: 'inherent',
      params: CoreAgentCommandSpoolAcquireParamsSchema,
      result: CoreAgentCommandSpoolAcquireResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.agent.commandSpool.append': defineCanopyInstruction({
      ...operation,
      idempotency: 'none',
      params: CoreAgentCommandSpoolAppendParamsSchema,
      result: CoreAgentCommandSpoolAppendResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CODES).optional(),
      }),
    }),
    'core.agent.commandSpool.read': defineCanopyInstruction({
      ...operation,
      idempotency: 'inherent',
      params: CoreAgentCommandSpoolReadParamsSchema,
      result: CoreAgentCommandSpoolReadResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.agent.commandSpool.discard': defineCanopyInstruction({
      ...operation,
      idempotency: 'inherent',
      params: CoreAgentCommandSpoolDiscardParamsSchema,
      result: CoreAgentCommandSpoolDiscardResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.agent.commandSpool.close': defineCanopyInstruction({
      ...operation,
      idempotency: 'inherent',
      params: CoreAgentCommandSpoolCloseParamsSchema,
      result: CoreAgentCommandSpoolCloseResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
  });
