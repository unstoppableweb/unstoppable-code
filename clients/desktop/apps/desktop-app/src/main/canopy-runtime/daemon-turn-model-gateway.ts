import type { WorkerAgentTurnModelGatewayRequest } from '@canopy/protocol/canopy-core';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import { isModelGatewayRefusal } from '../lib/model-gateway-refusal';
import { assertTurnModelGatewayRoute } from '../lib/model-gateway-turn';

export async function modelGatewayRefusalForDaemonTurn({
  projectId,
  worktreeId,
  chatId,
  provider,
  model,
}: WorkerAgentTurnModelGatewayRequest): Promise<string | null> {
  try {
    await assertTurnModelGatewayRoute(
      model,
      provider,
      () =>
        resolveAiCreditsScopeOwner({
          kind: 'work',
          projectId,
          worktreeId,
          chatId,
        }),
      'before-save',
    );
    return null;
  } catch (error) {
    if (isModelGatewayRefusal(error)) return error.message.slice(0, 1_024);
    throw error;
  }
}
