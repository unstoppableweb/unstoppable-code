import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../errors';

/*
 * `worker.agent.subagent.interrupt` (CAN-9909): interrupt a provider-native
 * subagent (Claude Code Task agent or Codex native subagent) on the worker
 * plane. Granted exclusively to the launching desktop's proven peer
 * (`worker.agent.interact`), lease-bound, and never to windows, CLI, or token
 * clients.
 */

export const WORKER_AGENT_SUBAGENT_CONTROL_GRANTS = {
  interact: 'worker.agent.interact',
} as const;

export const WORKER_AGENT_SUBAGENT_CONTROL_ERROR_CODES = [
  'worker.agent.invalidRequest',
  'worker.agent.ownerUnavailable',
  'worker.agent.runtimeError',
] as const;

export const WorkerAgentSubagentControlErrorCodeSchema = z.enum(
  WORKER_AGENT_SUBAGENT_CONTROL_ERROR_CODES,
);

const id = z.string().min(1).max(512);
const anchorId = z.string().min(1).max(256);
const keyedMeta = CanopyRequestMetadataSchema.extend({ idempotencyKey: id });

export const WorkerAgentSubagentInterruptParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
  subagentKind: z.enum(['claude-native', 'codex-native']),
  subagentId: anchorId,
  _meta: keyedMeta,
});

export const WorkerAgentSubagentInterruptResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.object({
      ok: z.literal(true),
    }),
    z.object({
      ok: z.literal(false),
      code: z.enum(['unsupported', 'not_running', 'not_found', 'failed']),
      error: z.string(),
    }),
  ],
);

export const WorkerAgentSubagentControlErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: WorkerAgentSubagentControlErrorCodeSchema.optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export type WorkerAgentSubagentInterruptParams = z.infer<
  typeof WorkerAgentSubagentInterruptParamsSchema
>;
export type WorkerAgentSubagentInterruptResult = z.infer<
  typeof WorkerAgentSubagentInterruptResultSchema
>;

export const WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.subagent.interrupt': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_AGENT_SUBAGENT_CONTROL_GRANTS.interact],
      params: WorkerAgentSubagentInterruptParamsSchema,
      result: WorkerAgentSubagentInterruptResultSchema,
      error: WorkerAgentSubagentControlErrorSchema,
    }),
  });
