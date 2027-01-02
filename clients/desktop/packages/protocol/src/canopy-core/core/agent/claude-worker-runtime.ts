import { z } from 'zod';

import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { utf8ByteLength } from '../ledger/text';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS = {
  host: 'core.agent.claudeWorkerRuntime.host',
} as const;

export const CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_FILES = 16;

export const CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_FILE_BYTES = 4 * 1024 * 1024;

export const CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_WRITE_BYTES = 8 * 1024 * 1024;

export const CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_PATH = 4096;

export const CoreAgentClaudeWorkerRuntimeIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

const SEGMENT = '[A-Za-z0-9][A-Za-z0-9._-]{0,127}';

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

function isPortableName(path: string): boolean {
  return path
    .split('/')
    .every(
      (segment) => !segment.endsWith('.') && !WINDOWS_DEVICE.test(segment),
    );
}

export const CoreAgentClaudeWorkerRuntimeFilePathSchema = z
  .string()
  .regex(new RegExp(`^(?:${SEGMENT}/)?${SEGMENT}$`))
  .refine(isPortableName, 'Claude worker runtime file name is not portable');

export const CoreAgentClaudeWorkerRuntimeFileSchema = z.strictObject({
  path: CoreAgentClaudeWorkerRuntimeFilePathSchema,
  content: z
    .string()
    .refine(
      (text) =>
        text.length <= CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_FILE_BYTES &&
        utf8ByteLength(text) <= CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_FILE_BYTES,
      'Claude worker runtime file exceeds 4 MiB',
    ),
  mode: z.enum(['private', 'executable']),
});
export type CoreAgentClaudeWorkerRuntimeFile = z.output<
  typeof CoreAgentClaudeWorkerRuntimeFileSchema
>;

function hasDistinctPaths(
  files: readonly CoreAgentClaudeWorkerRuntimeFile[],
): boolean {
  const paths = files.map((file) => file.path.toLowerCase());
  return (
    new Set(paths).size === paths.length &&
    !paths.some((path) => paths.some((other) => other.startsWith(`${path}/`)))
  );
}

function isWithinWriteBudget(
  files: readonly CoreAgentClaudeWorkerRuntimeFile[],
): boolean {
  let total = 0;
  for (const file of files) total += utf8ByteLength(file.content);
  return total <= CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_WRITE_BYTES;
}

const workerScope = {
  runtimeId: CoreAgentClaudeWorkerRuntimeIdSchema,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};

export const CoreAgentClaudeWorkerRuntimeCreateParamsSchema =
  z.strictObject(workerScope);
export type CoreAgentClaudeWorkerRuntimeCreateParams = z.output<
  typeof CoreAgentClaudeWorkerRuntimeCreateParamsSchema
>;
export const CoreAgentClaudeWorkerRuntimeCreateResultSchema = z.strictObject({
  runtimeDir: z.string().min(1).max(CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_PATH),
});
export type CoreAgentClaudeWorkerRuntimeCreateResult = z.output<
  typeof CoreAgentClaudeWorkerRuntimeCreateResultSchema
>;

export const CoreAgentClaudeWorkerRuntimeWriteParamsSchema = z.strictObject({
  ...workerScope,
  files: z
    .array(CoreAgentClaudeWorkerRuntimeFileSchema)
    .min(1)
    .max(CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_FILES)
    .refine(hasDistinctPaths, 'Claude worker runtime file paths repeat')
    .refine(isWithinWriteBudget, 'Claude worker runtime files exceed 8 MiB'),
});
export type CoreAgentClaudeWorkerRuntimeWriteParams = z.output<
  typeof CoreAgentClaudeWorkerRuntimeWriteParamsSchema
>;
export const CoreAgentClaudeWorkerRuntimeWriteResultSchema = z.strictObject({
  written: z.int().min(1).max(CORE_AGENT_CLAUDE_WORKER_RUNTIME_MAX_FILES),
});

export const CoreAgentClaudeWorkerRuntimeRemoveParamsSchema =
  z.strictObject(workerScope);
export type CoreAgentClaudeWorkerRuntimeRemoveParams = z.output<
  typeof CoreAgentClaudeWorkerRuntimeRemoveParamsSchema
>;
export const CoreAgentClaudeWorkerRuntimeRemoveResultSchema = z.strictObject(
  {},
);

const CODES = [
  'core.agent.claudeWorkerRuntime.unavailable',
  'core.agent.claudeWorkerRuntime.notFound',
] as const;

const operation = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS.host],
} as const;

export const CORE_AGENT_CLAUDE_WORKER_RUNTIME_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.claudeWorkerRuntime.create': defineCanopyInstruction({
      ...operation,
      idempotency: 'inherent',
      params: CoreAgentClaudeWorkerRuntimeCreateParamsSchema,
      result: CoreAgentClaudeWorkerRuntimeCreateResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.agent.claudeWorkerRuntime.write': defineCanopyInstruction({
      ...operation,
      idempotency: 'inherent',
      params: CoreAgentClaudeWorkerRuntimeWriteParamsSchema,
      result: CoreAgentClaudeWorkerRuntimeWriteResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.agent.claudeWorkerRuntime.remove': defineCanopyInstruction({
      ...operation,
      idempotency: 'inherent',
      params: CoreAgentClaudeWorkerRuntimeRemoveParamsSchema,
      result: CoreAgentClaudeWorkerRuntimeRemoveResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
  });
