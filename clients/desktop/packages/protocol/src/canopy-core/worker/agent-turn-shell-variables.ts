import { z } from 'zod';
import { boundedRecord } from '../bounded-record';

export const WORKER_AGENT_TURN_SHELL_EXTRA_NAMES_MAX = 64;
export const WORKER_AGENT_TURN_SHELL_VALUE_MAX = 32_768;
export const WORKER_AGENT_TURN_SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const id = z.string().min(1).max(512);
const name = z.string().regex(WORKER_AGENT_TURN_SHELL_NAME);
const values = boundedRecord(
  z.record(name, z.string().max(WORKER_AGENT_TURN_SHELL_VALUE_MAX)),
  WORKER_AGENT_TURN_SHELL_EXTRA_NAMES_MAX,
);

export const WorkerAgentTurnShellVariablesRequestSchema = z.strictObject({
  kind: z.literal('owner.turn.shellVariables'),
  projectId: id,
  worktreeId: id,
  chatId: id,
  mcpServerNames: z
    .array(name)
    .max(WORKER_AGENT_TURN_SHELL_EXTRA_NAMES_MAX)
    .optional(),
});
export type WorkerAgentTurnShellVariablesRequest = z.output<
  typeof WorkerAgentTurnShellVariablesRequestSchema
>;

export const WorkerAgentTurnShellVariablesSchema = z.strictObject({
  variables: values,
  forMcpServers: values,
  unusable: z.array(name).max(WORKER_AGENT_TURN_SHELL_EXTRA_NAMES_MAX),
});
export type WorkerAgentTurnShellVariables = z.output<
  typeof WorkerAgentTurnShellVariablesSchema
>;
