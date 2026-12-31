import { z } from 'zod';
import { boundedRecord } from './bounded-record';

export const WORKER_PIPELINE_PAUSE_ANSWER_MAX_LENGTH = 1_000_000;
export const WORKER_PIPELINE_PAUSE_ANSWERS_MAX_ENTRIES = 256;

export function workerPipelineAnswersSchema(): z.ZodRecord<
  z.ZodString,
  z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean]>
> {
  return boundedRecord(
    z.record(
      z.string().min(1).max(256),
      z.union([
        z.string().max(WORKER_PIPELINE_PAUSE_ANSWER_MAX_LENGTH),
        z.number(),
        z.boolean(),
      ]),
    ),
    WORKER_PIPELINE_PAUSE_ANSWERS_MAX_ENTRIES,
    'Too many answers.',
  );
}
