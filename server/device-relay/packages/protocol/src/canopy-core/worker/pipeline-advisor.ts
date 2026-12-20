import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import { CanopyErrorPayloadSchema } from '../errors';
import { CorePipelineAdvisorSnapshotSchema } from '../core/pipeline/execution-reads';
import { WorkerAgentHostWorkOwnerSchema } from './agent-host-requests';
import { WORKER_PIPELINE_GRANTS } from './pipeline';

/*
 * `worker.pipeline.advisor.run` (CAN-9910 run-advisor S1): one Workflow
 * Advisor turn for a run, on demand. core-daemon owns and writes the run's
 * advisor snapshot. It loads the stored run, writes the `starting` snapshot
 * and answers with it, then runs the turn on its own helper host and writes
 * each later state. The caller reads those writes with
 * `core.pipeline.execution.advisor.get`. The model, thinking level and
 * prompts come from the daemon's own preferences and the stored run. A turn
 * the daemon is already running answers with its current snapshot and starts
 * nothing.
 *
 * Only the daemon's proven owner, the Electron main that spawned it, holds
 * `worker.pipeline.host`; the renderer relay never passes it on. That owner
 * resolves the run's work owner from the stored run's execution context, as
 * its own watcher does, and the daemon binds the model policy and route to
 * that owner, never to live navigation.
 *
 * The daemon resolves helper routes over its owner channel, which answers
 * proxy, gateway and AI Credits routes `unavailable` (CAN-9909 QR-4). Such a
 * turn ends `failed` with a fixed message, and no credential reaches the
 * daemon's helper runs.
 */

export const WORKER_PIPELINE_ADVISOR_ERROR_CODES = [
  /** No stored run with this id. */
  'worker.pipeline.executionNotFound',
  /** The daemon composes no helper host, or cannot write the snapshot. */
  'worker.pipeline.advisorUnavailable',
] as const;

export const WorkerPipelineAdvisorRunParamsSchema = z.strictObject({
  executionId: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z0-9_-]+$/),
  /** The run's work owner, resolved by the proven peer from the stored run. */
  workOwner: WorkerAgentHostWorkOwnerSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const WorkerPipelineAdvisorRunResultSchema = z.strictObject({
  snapshot: CorePipelineAdvisorSnapshotSchema,
  /** False when a turn was already running and this request started none. */
  started: z.boolean(),
});

export const WorkerPipelineAdvisorRunErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_PIPELINE_ADVISOR_ERROR_CODES).optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  });

export type WorkerPipelineAdvisorRunParams = z.output<
  typeof WorkerPipelineAdvisorRunParamsSchema
>;
export type WorkerPipelineAdvisorRunResult = z.output<
  typeof WorkerPipelineAdvisorRunResultSchema
>;

export const WORKER_PIPELINE_ADVISOR_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.pipeline.advisor.run': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineAdvisorRunParamsSchema,
      result: WorkerPipelineAdvisorRunResultSchema,
      error: WorkerPipelineAdvisorRunErrorSchema,
      // A resend starts a second turn once the first ended: never resent.
      idempotency: 'none',
      // The proven owner alone: the request names the run's work owner.
      requiredGrants: [WORKER_PIPELINE_GRANTS.host],
    }),
  });
