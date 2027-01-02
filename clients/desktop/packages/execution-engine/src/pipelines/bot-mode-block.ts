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
      if (stepBlock === undefined) return undefined;
      block ??= stepBlock;
      jobBlocked = true;
    }
    if (job.status === 'failure' && !jobBlocked) return undefined;
  }
  return block;
}
