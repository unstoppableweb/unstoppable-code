import { z } from 'zod';
import { boundedRecord } from '../bounded-record';
import {
  WORKER_AGENT_TURN_SHELL_NAME,
  WORKER_AGENT_TURN_SHELL_VALUE_MAX,
} from './agent-turn-shell-variables';

export const WORKER_AGENT_OPENCODE_SIGN_IN_NAMES_MAX = 64;
const WORKER_AGENT_OPENCODE_SIGN_IN_VARIABLES_MAX = 512;

const name = z.string().regex(WORKER_AGENT_TURN_SHELL_NAME);

export const WorkerAgentOpenCodeSignInRequestSchema = z.strictObject({
  kind: z.literal('owner.openCode.signIn'),
  names: z.array(name).max(WORKER_AGENT_OPENCODE_SIGN_IN_NAMES_MAX).optional(),
});
export type WorkerAgentOpenCodeSignInRequest = z.output<
  typeof WorkerAgentOpenCodeSignInRequestSchema
>;

export const WorkerAgentOpenCodeSignInVariablesSchema = boundedRecord(
  z.record(name, z.string().max(WORKER_AGENT_TURN_SHELL_VALUE_MAX)),
  WORKER_AGENT_OPENCODE_SIGN_IN_VARIABLES_MAX,
);
