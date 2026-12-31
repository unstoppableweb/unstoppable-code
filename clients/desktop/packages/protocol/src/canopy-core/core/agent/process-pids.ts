import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/*
 * The PID registries of the Claude CLIs and Codex app-servers Electron main
 * spawns (CAN-9909), on core-daemon, their single writer. Main lists the
 * records its previous run left, reaps its own orphans, and replaces its own
 * slice with the processes it runs now. The records are typed and bounded:
 * a caller never sends file text, a path or another owner's slice.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_AGENT_PROCESS_PIDS_GRANTS = {
  host: 'core.agent.processPids.host',
} as const;

export const CORE_AGENT_PROCESS_PID_REGISTRIES = [
  'claude_cli',
  'codex_app_server',
] as const;

/** The registries' own startup sweep bound. */
export const CORE_AGENT_PROCESS_PIDS_MAX = 1_024;

const PID = z
  .number()
  .int()
  .positive()
  .max(2 ** 32 - 1);
const TEXT = z.string().min(1).max(4_096);
const ID = z.string().min(1).max(512);

/**
 * One Claude CLI: its PID, the wall-clock time taken just before the spawn
 * and argv[0]. Argv beyond argv[0] carries bearer tokens and is never sent.
 */
export const CoreAgentClaudeProcessRecordSchema = z.strictObject({
  pid: PID,
  startedAtMs: z.number().finite().nonnegative(),
  executable: TEXT,
  sessionKey: ID.optional(),
  sessionInstanceId: ID.optional(),
  delegationId: ID.optional(),
});
export type CoreAgentClaudeProcessRecord = z.output<
  typeof CoreAgentClaudeProcessRecordSchema
>;

const ClaudeProcesses = z
  .array(CoreAgentClaudeProcessRecordSchema)
  .max(CORE_AGENT_PROCESS_PIDS_MAX);
const AppServerPids = z.array(PID).max(CORE_AGENT_PROCESS_PIDS_MAX);

export const CoreAgentProcessPidsListParamsSchema = z.strictObject({
  registry: z.enum(CORE_AGENT_PROCESS_PID_REGISTRIES),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreAgentProcessPidsListParams = z.output<
  typeof CoreAgentProcessPidsListParamsSchema
>;

/** Electron main's slice; `recordedAtMs` is null when it never recorded one. */
export const CoreAgentProcessPidsListResultSchema = z.discriminatedUnion(
  'registry',
  [
    z.strictObject({
      registry: z.literal('claude_cli'),
      processes: ClaudeProcesses,
      recordedAtMs: z.number().finite().nullable(),
    }),
    z.strictObject({
      registry: z.literal('codex_app_server'),
      pids: AppServerPids,
      recordedAtMs: z.number().finite().nullable(),
    }),
  ],
);
export type CoreAgentProcessPidsListResult = z.output<
  typeof CoreAgentProcessPidsListResultSchema
>;

export const CoreAgentProcessPidsReplaceParamsSchema = z.discriminatedUnion(
  'registry',
  [
    z.strictObject({
      registry: z.literal('claude_cli'),
      processes: ClaudeProcesses,
      _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
    }),
    z.strictObject({
      registry: z.literal('codex_app_server'),
      pids: AppServerPids,
      _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
    }),
  ],
);
export type CoreAgentProcessPidsReplaceParams = z.output<
  typeof CoreAgentProcessPidsReplaceParamsSchema
>;

export const CoreAgentProcessPidsReplaceResultSchema = z.strictObject({
  recordedAtMs: z.number().finite(),
});

const PROCESS_PIDS_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.agent.processPids.unavailable',
]);

export const CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.agent.processPids.list': defineCanopyQuery({
      plane: 'core',
      domain: 'agent',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_PROCESS_PIDS_GRANTS.host],
      params: CoreAgentProcessPidsListParamsSchema,
      result: CoreAgentProcessPidsListResultSchema,
      error: PROCESS_PIDS_ERROR_SCHEMA,
    }),
  });

export const CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.processPids.replace': defineCanopyInstruction({
      plane: 'core',
      domain: 'agent',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_PROCESS_PIDS_GRANTS.host],
      params: CoreAgentProcessPidsReplaceParamsSchema,
      result: CoreAgentProcessPidsReplaceResultSchema,
      error: PROCESS_PIDS_ERROR_SCHEMA,
    }),
  });
