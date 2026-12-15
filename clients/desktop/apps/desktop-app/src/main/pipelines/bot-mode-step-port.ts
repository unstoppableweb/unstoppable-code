/*
 * CAN-10162 R5: the desktop owner's answer to "may this step of a run Bots
 * started run now", for the in-process executor and for a daemon run this
 * app owns. The decision itself is the Bot mode gate's (`botModeStepRefusal`).
 */
import type { PipelineBotModeStepPort } from '@canopy/execution-engine/node/pipelines/executor/types';
import type { WorkerPipelineBotModeStep } from '@canopy/protocol/canopy-core';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';

export type BotModeStepAnswer =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly message: string };

/**
 * Decides one step. `executionContext` is the run's stored owner context;
 * one that does not parse is the Read-only floor, never "no owner".
 */
export async function answerBotModeStep(
  step: WorkerPipelineBotModeStep,
  origins: unknown,
  executionContext: string | undefined,
): Promise<BotModeStepAnswer> {
  const { botModeStepRefusal } = await import('../app-advisor/bot-mode-gate');
  const owner =
    executionContext === undefined
      ? null
      : (parseWorkspaceContext(executionContext) ?? 'unreadable');
  const refusal = await botModeStepRefusal(step, origins, owner);
  return refusal === null
    ? { allowed: true }
    : { allowed: false, message: refusal.error.message };
}

/** The in-process executor's step port. */
export function createDesktopBotModeStepPort(): PipelineBotModeStepPort {
  return {
    admit: (request) =>
      answerBotModeStep(
        request.step,
        request.origins,
        request.executionContext,
      ),
  };
}
