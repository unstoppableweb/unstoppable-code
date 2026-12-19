/**
 * CAN-10162 R5: whether a failed run failed only because a Bot's mode kept
 * a step from running, read from the steps' structured `bot_mode_block`
 * (never from their text). A run with any other failure is a genuine error,
 * so it reads as none: its surfaces keep the error rendering. Pure, and safe
 * for every host's interface.
 */
import {
  parseBotModeStepBlock,
  type BotModeStepBlock,
} from '@canopy/protocol/bots/bot-mode-step-block';
import type { ExecutionState, StepResult } from '../types/pipeline';

type BlockSource = Pick<ExecutionState, 'status' | 'error'> & {
  readonly jobs: Readonly<
    Record<
      string,
      {
        readonly status: string;
        readonly steps: Readonly<Record<string, StepResult>>;
      }
    >
  >;
  readonly job_groups?: Readonly<Record<string, { readonly error?: string }>>;
};

/**
 * The block of a run that failed only on one; else undefined. A job or
 * group that failed with no refused step behind it (a matrix that couldn't
 * expand, a read-only job's refused write) is a genuine error, so the whole
 * run is.
 */
export function executionBotModeBlock(
  state: BlockSource,
): BotModeStepBlock | undefined {
  if (state.status !== 'failure' || state.error !== undefined) return undefined;
  for (const group of Object.values(state.job_groups ?? {}))
    if (group.error !== undefined) return undefined;
  let block: BotModeStepBlock | undefined;
  for (const job of Object.values(state.jobs)) {
    let jobBlocked = false;
    for (const step of Object.values(job.steps)) {
      if (step.status !== 'failure') continue;
      const stepBlock = parseBotModeStepBlock(step.bot_mode_block);
      // A step that failed on its own makes the whole run a genuine error.
      if (stepBlock === undefined) return undefined;
      block ??= stepBlock;
      jobBlocked = true;
    }
    if (job.status === 'failure' && !jobBlocked) return undefined;
  }
  return block;
}
