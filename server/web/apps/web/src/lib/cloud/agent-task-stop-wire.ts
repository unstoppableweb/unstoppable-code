/**
 * Agentic Core's task stop contract (REG-3079): the per-task and stop-all
 * receipts, and the session capabilities that say whether either is offered.
 */
import { z } from 'zod';

export type CoreAgentTaskStopOutcome =
  | 'stopped'
  | 'already_finished'
  | 'session_ended';

export interface CoreAgentTaskStopReceipt {
  readonly taskId: string;
  readonly outcome: CoreAgentTaskStopOutcome;
}

export interface CoreAgentTaskStopAllReceipt {
  readonly stopped: readonly string[];
  readonly alreadyFinished: readonly string[];
  readonly sessionEnded: boolean;
}

/** Which stop routes Core offers for one session; absent means false. */
export interface CoreAgentTaskControls {
  readonly stop: boolean;
  readonly stopAll: boolean;
}

/** Core's error code for a live task the harness cannot stop. */
export const AGENT_TASK_NOT_STOPPABLE = 'AGENT_TASK_NOT_STOPPABLE';

export const NO_AGENT_TASK_CONTROLS: CoreAgentTaskControls = {
  stop: false,
  stopAll: false,
};

const stopReceiptSchema = z.object({
  '@type': z.literal('agent_task_stop_receipt'),
  taskId: z.string().min(1),
  outcome: z.enum(['stopped', 'already_finished', 'session_ended']),
});

const stopAllReceiptSchema = z.object({
  '@type': z.literal('agent_task_stop_all_receipt'),
  stopped: z.array(z.string().min(1)),
  alreadyFinished: z.array(z.string().min(1)),
  sessionEnded: z.boolean(),
});

const sessionCapabilitiesSchema = z.object({
  capabilities: z
    .object({
      agentTaskStop: z.boolean().optional().catch(undefined),
      agentTaskStopAll: z.boolean().optional().catch(undefined),
    })
    .nullish()
    .catch(null),
});

export function parseCoreAgentTaskStopReceipt(
  body: unknown,
): CoreAgentTaskStopReceipt | undefined {
  const parsed = stopReceiptSchema.safeParse(body);
  return parsed.success
    ? { taskId: parsed.data.taskId, outcome: parsed.data.outcome }
    : undefined;
}

export function parseCoreAgentTaskStopAllReceipt(
  body: unknown,
): CoreAgentTaskStopAllReceipt | undefined {
  const parsed = stopAllReceiptSchema.safeParse(body);
  return parsed.success
    ? {
        stopped: parsed.data.stopped,
        alreadyFinished: parsed.data.alreadyFinished,
        sessionEnded: parsed.data.sessionEnded,
      }
    : undefined;
}

/** The stop capabilities of a session detail read; tolerant of any shape. */
export function parseCoreAgentTaskControls(
  body: unknown,
): CoreAgentTaskControls {
  const parsed = sessionCapabilitiesSchema.safeParse(body);
  const capabilities = parsed.success ? parsed.data.capabilities : null;
  return {
    stop: capabilities?.agentTaskStop === true,
    stopAll: capabilities?.agentTaskStopAll === true,
  };
}
