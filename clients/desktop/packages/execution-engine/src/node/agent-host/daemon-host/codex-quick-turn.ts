import {
  noteQuickTurnModel,
  quickTurnSpeed,
} from '@canopy/core-runtime/node/chat/quick-turn';
import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import {
  codexServiceTierForSpeed,
  type CodexServiceTier,
} from '../../../lib/codex-model-config';

export interface CodexQuickTurn {
  readonly model: string | undefined;
  readonly serviceTierForTurn?: CodexServiceTier;
}

export function codexQuickTurn(
  { turnRunId }: Pick<WorkerAgentTurnRunParams, 'turnRunId'>,
  { model: { quick, speed } }: Pick<WorkerAgentTurnLaunch, 'model'>,
  mayChangeModel: boolean,
): CodexQuickTurn {
  const model = (mayChangeModel && quick?.model) || undefined;
  if (model !== undefined) noteQuickTurnModel(turnRunId, model);
  return {
    model,
    ...(quick?.fast && {
      serviceTierForTurn: codexServiceTierForSpeed(
        quickTurnSpeed(speed ?? 'standard'),
      ),
    }),
  };
}
