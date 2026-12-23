import type { z } from 'zod';
import {
  WorkerAgentTurnScopeSchema,
  WorkerAgentSubagentLaunchSchema,
} from './agent-turns';
import { subagentRunParamsSchema } from './agent-subagent-dispatch';

export const WorkerAgentSubagentRunParamsSchema = subagentRunParamsSchema(
  WorkerAgentTurnScopeSchema,
  WorkerAgentSubagentLaunchSchema,
);
export type WorkerAgentSubagentRunParams = z.output<
  typeof WorkerAgentSubagentRunParamsSchema
>;
