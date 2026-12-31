import { z } from 'zod';

import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

/*
 * Delegated command output spools (CAN-9909) on core-daemon, their single
 * writer. While a delegated Codex run streams a command's output, Electron
 * main stages it in a spool and reads it back once when the command
 * completes. The daemon keeps one spool owner per delegated run generation,
 * under its own data root: a caller names the generation by a UUID it draws
 * and each spool by the command's key, never a path, and the daemon never
 * builds a path from either.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_AGENT_COMMAND_SPOOL_GRANTS = {
  host: 'core.agent.commandSpool.host',
} as const;

/**
 * UTF-16 code units in one append or one read page. JSON escapes a control
 * character as six bytes, so a page stays under 3 MiB on the wire, well
 * inside the transport's 8 MiB frame.
 */
export const CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK = 512 * 1024;

/** UTF-16 code units in a command key (the Codex item key). */
export const CORE_AGENT_COMMAND_SPOOL_MAX_KEY = 1024;

/**
 * A spool's read offset, in UTF-16 code units: far beyond any command output
 * a run keeps in memory, and a safe integer.
 */
export const CORE_AGENT_COMMAND_SPOOL_MAX_OFFSET = 2 ** 40;

/**
 * The run generation: a UUID Electron main draws for each delegated run's
 * spool owner, so two runs never share an owner or a directory.
 */
export const CoreAgentCommandSpoolGenerationSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * A command's key inside its generation. It only names an in-memory spool;
 * the daemon draws each spool's file name itself. Control characters are
 * refused so a key never prints as something else in a log.
 */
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
  /** The spool's whole length, so the caller knows when it has read it all. */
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
      // A live key answers its existing spool.
      idempotency: 'inherent',
      params: CoreAgentCommandSpoolAcquireParamsSchema,
      result: CoreAgentCommandSpoolAcquireResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.agent.commandSpool.append': defineCanopyInstruction({
      ...operation,
      // A replayed append would stage its text twice.
      idempotency: 'none',
      params: CoreAgentCommandSpoolAppendParamsSchema,
      result: CoreAgentCommandSpoolAppendResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CODES).optional(),
      }),
    }),
    'core.agent.commandSpool.read': defineCanopyInstruction({
      ...operation,
      // The first read finishes the spool; every page then reads the same text.
      idempotency: 'inherent',
      params: CoreAgentCommandSpoolReadParamsSchema,
      result: CoreAgentCommandSpoolReadResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.agent.commandSpool.discard': defineCanopyInstruction({
      ...operation,
      // Discarding a discarded spool succeeds.
      idempotency: 'inherent',
      params: CoreAgentCommandSpoolDiscardParamsSchema,
      result: CoreAgentCommandSpoolDiscardResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.agent.commandSpool.close': defineCanopyInstruction({
      ...operation,
      // Closing a closed or unknown generation succeeds.
      idempotency: 'inherent',
      params: CoreAgentCommandSpoolCloseParamsSchema,
      result: CoreAgentCommandSpoolCloseResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
  });
