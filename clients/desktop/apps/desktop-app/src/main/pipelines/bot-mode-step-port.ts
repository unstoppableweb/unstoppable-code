import type { PipelineBotModeStepPort } from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  isBotModeStepBlockReason,
  type BotModeStepBlock,
} from '@canopy/protocol/bots/bot-mode-step-block';
import type { WorkerPipelineBotModeStep } from '@canopy/protocol/canopy-core';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';

export type BotModeStepAnswer =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly message: string;
      readonly block?: BotModeStepBlock;
    };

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
  if (refusal === null) return { allowed: true };
  const { reason, mode, actionClass, botId, message } = refusal.error;
  return {
    allowed: false,
    message,
    ...(isBotModeStepBlockReason(reason)
      ? {
          block: {
            reason,
            mode,
            botId: botId ?? null,
            actionClass,
          },
        }
      : {}),
  };
}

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
